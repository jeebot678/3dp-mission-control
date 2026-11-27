/**
 * Daily backup of the SQLite databases + business state.
 *
 * What's in the bundle:
 *   - catalog.db   (full consistent snapshot via `sqlite3 .backup`).
 *                  Contains every table: order_ledger, order_items,
 *                  products, listings, parts, parts_list, product_parts,
 *                  platform_listings, listings, qb_transaction_tags,
 *                  royalty_contracts, design_jobs, design_job_attachments,
 *                  inbox_*, print_jobs_log, printer_state_log, kv_store.
 *                  In other words: every persistent business record we
 *                  own — orders, customers, addresses, items, costs,
 *                  catalog, royalties — is in here.
 *   - users.db     (consistent snapshot, then DELETE FROM sessions + VACUUM
 *                  so session tokens never leave the host)
 *   - state-inventory.json (state.json filtered to {inventory,
 *                  sparePartsStock}. Orders are NOT here because they live
 *                  in catalog.db's order_ledger now — keeping them out of
 *                  this file avoids duplicating the ledger snapshot.)
 *
 * What's NOT in the bundle: tokens.json (OAuth refresh tokens, deliberately
 * never backed up — re-auth is cheap), pirateship cookies, ebay debug dumps.
 *
 * Pipeline: snapshot → tar → zstd → upload to Drive → prune to last 10.
 * Schedule: daily at 03:00 local. Retention: 10 daily snapshots.
 *
 * Uses the same Drive folder as the volume backup, distinguished by the
 * `mission-control-db-` filename prefix. Each stream's prune scopes to its own
 * prefix so they never delete each other's files.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { PassThrough } = require('stream');
const { validateSchedule, nextScheduledAt } = require('./schedule-utils');

const DATA_DIR = process.env.PRINTGEEK_DATA_DIR || path.join(__dirname, 'data');
const MANIFEST_PATH = path.join(DATA_DIR, 'db-backups.json');
const LOG_DIR = path.join(DATA_DIR, 'backup-logs');

const DRIVE_FOLDER_ID = process.env.BACKUP_DRIVE_FOLDER_ID || '';
const NAME_PREFIX = 'mission-control-db-';
// Best-effort secondary copy on a separate physical volume. See backups.js
// for the same pattern on the volume stream — local mirror is purely
// additive; failures here don't fail the run.
const LOCAL_MIRROR_DIR = process.env.BACKUP_LOCAL_MIRROR_DIR || '';
const DEFAULT_RETAIN_COUNT = 10;
const MAX_MANIFEST_RUNS = 50;

const PYTHON = path.join(__dirname, '.venv', 'bin', 'python3');
const SCRIPT = path.join(__dirname, 'backups.py');

const CATALOG_DB = path.join(DATA_DIR, 'catalog.db');
const USERS_DB = path.join(DATA_DIR, 'users.db');
const STATE_JSON = path.join(DATA_DIR, 'state.json');

// Default schedule used only on first init (or when migrating an old
// manifest that predates the schedule field). Daily at 03:00.
const DEFAULT_SCHEDULE = { daysOfWeek: [0, 1, 2, 3, 4, 5, 6], hour: 3, minute: 0 };

// Resolved absolute paths of the live DBs. Used by `assertNotASourceDb()` to
// refuse any mutating SQL aimed at the production files. There is no
// legitimate reason for this module to ever write to these paths — only the
// live server does that, via better-sqlite3.
const SOURCE_DB_PATHS = [CATALOG_DB, USERS_DB].map(p => path.resolve(p));

function assertNotASourceDb(dbPath) {
  if (SOURCE_DB_PATHS.includes(path.resolve(dbPath))) {
    throw new Error(`SAFETY: refusing to mutate a live source DB: ${dbPath}`);
  }
}

function assertSafeToDelete(p, requirePrefix) {
  // Refuse rmSync/unlink against any path that isn't inside the OS tmpdir.
  // Defensive: every path in this module is constructed under os.tmpdir(),
  // but a future refactor could break that invariant — fail loud instead of
  // silently nuking, e.g., a real data dir.
  const tmp = path.resolve(os.tmpdir());
  const resolved = path.resolve(p);
  if (resolved === tmp || !resolved.startsWith(tmp + path.sep)) {
    throw new Error(`SAFETY: path is outside tmpdir, refusing to delete: ${p}`);
  }
  if (requirePrefix && !path.basename(resolved).startsWith(requirePrefix)) {
    throw new Error(`SAFETY: path basename doesn't start with "${requirePrefix}", refusing to delete: ${p}`);
  }
}

let manifest = { enabled: false, nextScheduledAt: null, runs: [] };
let currentRun = null;
let currentRestore = null;
let scheduleTimer = null;
let logger = (m) => console.log(m);
let notifications = null;

function init({ log, notifications: notif } = {}) {
  if (typeof log === 'function') logger = log;
  notifications = notif || null;
  loadManifest();
  if (!manifest.schedule) manifest.schedule = DEFAULT_SCHEDULE;
  if (typeof manifest.retainCount !== 'number') manifest.retainCount = DEFAULT_RETAIN_COUNT;
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const computedNext = nextScheduledAt(Date.now(), manifest.schedule);
  if (!manifest.nextScheduledAt
      || (computedNext && new Date(manifest.nextScheduledAt).getTime() > new Date(computedNext).getTime())) {
    manifest.nextScheduledAt = computedNext;
  }
  saveManifest();
  if (scheduleTimer) clearInterval(scheduleTimer);
  scheduleTimer = setInterval(tick, 60 * 1000);
  logger(`db-backups: initialized. Next scheduled run: ${manifest.nextScheduledAt}`);
}

function loadManifest() {
  try {
    const raw = fs.readFileSync(MANIFEST_PATH, 'utf8');
    manifest = JSON.parse(raw);
    if (!Array.isArray(manifest.runs)) manifest.runs = [];
    if (typeof manifest.enabled !== 'boolean') manifest.enabled = false;
  } catch {
    manifest = { enabled: false, nextScheduledAt: null, runs: [] };
  }
  for (const r of manifest.runs) {
    if (r.status === 'running') {
      r.status = 'failed';
      r.error = (r.error ? r.error + '; ' : '') + 'server restarted mid-run';
      r.finishedAt = r.finishedAt || new Date().toISOString();
    }
  }
}

function saveManifest() {
  try {
    fs.mkdirSync(path.dirname(MANIFEST_PATH), { recursive: true });
    fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2));
  } catch (e) {
    logger(`db-backups: manifest save failed: ${e.message}`);
  }
}

function tick() {
  if (!manifest.enabled || currentRun) return;
  const now = Date.now();
  if (!manifest.nextScheduledAt) {
    manifest.nextScheduledAt = nextScheduledAt(now, manifest.schedule);
    saveManifest();
    return;
  }
  if (now >= new Date(manifest.nextScheduledAt).getTime()) {
    startRun({ trigger: 'scheduled' });
  }
}

function makeRunId() {
  return new Date().toISOString().replace(/:/g, '-').replace(/\.\d+Z$/, 'Z');
}

function startRun({ trigger, triggeredBy }) {
  if (!DRIVE_FOLDER_ID) throw new Error('Set BACKUP_DRIVE_FOLDER_ID before running a database backup.');
  if (currentRun) return { alreadyRunning: true, id: currentRun.id };
  const id = makeRunId();
  const run = {
    id,
    trigger,
    triggeredBy: triggeredBy || null,
    status: 'running',
    phase: 'starting',
    progressPct: 0,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    compressedBytes: null,
    driveFileId: null,
    driveFileName: null,
    error: null,
  };
  currentRun = run;
  manifest.runs.unshift(run);
  if (manifest.runs.length > MAX_MANIFEST_RUNS) manifest.runs.length = MAX_MANIFEST_RUNS;
  saveManifest();
  emitToast({
    type: 'db_backup_started',
    severity: 'info',
    title: 'Database backup started',
    body: `${trigger === 'manual' ? 'Manual' : 'Scheduled'} DB backup`,
    dedupKey: 'db-backup-status',
  });
  execRun(run).catch(e => logger(`db-backups: execRun crashed: ${e.message}`));
  return { alreadyRunning: false, id };
}

async function execRun(run) {
  const logPath = path.join(LOG_DIR, `db-${run.id}.log`);
  const logStream = fs.createWriteStream(logPath, { flags: 'a' });
  const logLine = (line) => {
    const stamp = new Date().toISOString();
    logStream.write(`[${stamp}] ${line}\n`);
  };
  // Stage in /tmp — DB snapshots are small (< 10MB), the server runs as root
  // so /tmp is writable, and a daemon restart cleans it up implicitly.
  const stagingDir = path.join(os.tmpdir(), `printgeek-db-${run.id}`);
  let stagedFile = null;
  try {
    logLine(`Starting db backup ${run.id} (trigger=${run.trigger}, by=${run.triggeredBy || 'system'})`);
    fs.mkdirSync(stagingDir, { recursive: true });
    // Local staging filename is for our own bookkeeping; the Drive slot
    // (and that name) is determined at upload time by the rotation.
    stagedFile = path.join(os.tmpdir(), `mission-control-db-${run.id}.tar.zst`);

    // --- snapshot -------------------------------------------------------
    setPhase(run, 'snapshot', 0);
    const catalogCopy = path.join(stagingDir, 'catalog.db');
    const usersCopy = path.join(stagingDir, 'users.db');
    const statePath = path.join(stagingDir, 'state-inventory.json');

    // Pre-backup: force WAL → main on each source. Without this, a snapshot
    // can capture an incomplete view if WAL frames aren't visible to a
    // fresh sqlite3 reader (we hit this once — see comment on
    // sqliteCheckpointSource). PASSIVE never blocks the live server.
    //
    // Then `.backup` inherits the source's journal_mode=WAL into the
    // snapshot header. Converting the COPY to DELETE mode produces a single
    // self-contained .db file (no -wal/-shm sidecars needed at restore).
    // Without that conversion, integrity_check with -readonly fails on a
    // WAL-headed copy because it can't create the -wal sidecar.
    logLine(`Pre-backup checkpoint: catalog.db`);
    await sqliteCheckpointSource(CATALOG_DB, logLine);
    logLine(`Snapshotting catalog.db → ${catalogCopy}`);
    await sqliteBackup(CATALOG_DB, catalogCopy, logLine);
    await sqliteExec(catalogCopy, 'PRAGMA journal_mode=DELETE;', logLine);
    await sqliteIntegrityCheck(catalogCopy, logLine);

    logLine(`Pre-backup checkpoint: users.db`);
    await sqliteCheckpointSource(USERS_DB, logLine);
    logLine(`Snapshotting users.db → ${usersCopy} (sessions table will be scrubbed)`);
    await sqliteBackup(USERS_DB, usersCopy, logLine);
    await sqliteExec(
      usersCopy,
      'PRAGMA journal_mode=DELETE; DELETE FROM sessions; VACUUM;',
      logLine,
    );
    logLine(`Scrubbed sessions table from users.db copy`);
    await sqliteIntegrityCheck(usersCopy, logLine);

    logLine(`Filtering state.json → state-inventory.json (inventory + sparePartsStock only)`);
    writeFilteredState(STATE_JSON, statePath);

    // --- compress -------------------------------------------------------
    setPhase(run, 'compress', 0);
    logLine(`Phase: compress → ${stagedFile}`);
    const sourceBytes = await measureSize(stagingDir);
    if (sourceBytes > 0) logLine(`Staging size (uncompressed): ${formatBytes(sourceBytes)}`);
    await runCompress(stagingDir, stagedFile, sourceBytes, (pct) => {
      run.progressPct = pct;
    }, logLine);
    const compressedSize = fs.statSync(stagedFile).size;
    run.compressedBytes = compressedSize;
    logLine(`Compressed size: ${formatBytes(compressedSize)}`);

    // --- upload ---------------------------------------------------------
    // Rotates into the oldest slot under NAME_PREFIX. The slot's name
    // becomes our run.driveFileName so the UI shows which slot got it.
    setPhase(run, 'upload', 0);
    logLine(`Phase: upload (rotating into oldest ${NAME_PREFIX}* slot)`);
    const uploaded = await runUpload(stagedFile, run.id, (pct) => {
      run.progressPct = pct;
    }, logLine);
    run.driveFileId = uploaded.id;
    run.driveFileName = uploaded.name;
    logLine(`Uploaded into slot ${uploaded.name} (id=${uploaded.id}) size=${formatBytes(parseInt(uploaded.size || '0', 10))}`);

    // --- mirror to local volume ----------------------------------------
    setPhase(run, 'mirror', 0);
    logLine(`Phase: mirror → ${LOCAL_MIRROR_DIR}`);
    await mirrorToLocalVolume(stagedFile, uploaded.name, manifest.retainCount, (pct) => {
      run.progressPct = pct;
    }, logLine);

    // --- prune ----------------------------------------------------------
    // No-op under slot rotation. Retention = slot pool size; next run
    // overwrites the oldest. Phase kept so log sequencing doesn't change.
    setPhase(run, 'prune', 100);
    logLine(`Prune: noop (retention via slot rotation)`);

    // --- cleanup --------------------------------------------------------
    setPhase(run, 'cleanup', 0);
    cleanupStaging(stagingDir, stagedFile, logLine);

    run.status = 'success';
    run.phase = 'done';
    run.progressPct = 100;
    run.finishedAt = new Date().toISOString();
    saveManifest();
    logLine(`Done.`);
    emitToast({
      type: 'db_backup_completed',
      severity: 'success',
      title: 'Database backup complete',
      body: `${formatBytes(compressedSize)} uploaded`,
      dedupKey: 'db-backup-status',
    });
  } catch (e) {
    run.status = 'failed';
    run.error = e.message;
    run.finishedAt = new Date().toISOString();
    saveManifest();
    try { logLine(`ERROR: ${e.message}`); } catch {}
    cleanupStaging(stagingDir, stagedFile, logLine);
    emitToast({
      type: 'db_backup_failed',
      severity: 'error',
      title: 'Database backup failed',
      body: e.message.slice(0, 160),
      dedupKey: 'db-backup-status',
    });
  } finally {
    logStream.end();
    currentRun = null;
    manifest.nextScheduledAt = nextScheduledAt(Date.now(), manifest.schedule);
    saveManifest();
  }
}

function setPhase(run, phase, pct) {
  run.phase = phase;
  run.progressPct = pct;
  saveManifest();
}

function cleanupStaging(stagingDir, stagedFile, logLine) {
  try {
    if (stagedFile) {
      assertSafeToDelete(stagedFile, 'mission-control-db-');
      if (fs.existsSync(stagedFile)) fs.unlinkSync(stagedFile);
    }
    if (stagingDir) {
      assertSafeToDelete(stagingDir, 'printgeek-db-');
      if (fs.existsSync(stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true });
    }
    logLine(`Removed local staging`);
  } catch (e) {
    logLine(`Local cleanup failed (non-fatal): ${e.message}`);
  }
}

// PASSIVE WAL checkpoint on the live source DB. Required before .backup so
// the snapshot definitely captures all committed data. SQLite's Online
// Backup API is supposed to see WAL data, but we observed an incident where
// short-lived `sqlite3 -readonly` readers saw 0 rows in a table that had
// 665 rows in WAL — suggesting that under some SHM/WAL states, readers fall
// back to a main-file-only view. Forcing PASSIVE checkpoint removes that
// risk by relocating WAL frames into main. PASSIVE never blocks readers or
// writers and never changes data semantics — it only moves bytes within
// the DB's storage layout.
//
// Note: this is a *write* against the live source. It's the only place this
// module writes to a source DB, and it's semantically safe (data identity
// preserved). Running as root means we can write regardless of file owner.
function sqliteCheckpointSource(src, logLine) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(src)) return reject(new Error(`source db missing: ${src}`));
    // No -readonly: PASSIVE checkpoint requires write access.
    const proc = spawn('sqlite3', [src, 'PRAGMA wal_checkpoint(PASSIVE);']);
    let stdoutBuf = '';
    let stderrBuf = '';
    proc.stdout.on('data', d => { stdoutBuf += d.toString(); });
    proc.stderr.on('data', d => { stderrBuf += d.toString(); });
    proc.on('error', reject);
    proc.on('close', code => {
      if (stderrBuf.trim()) logLine(`checkpoint stderr: ${stderrBuf.trim()}`);
      if (code !== 0) {
        // Soft-fail: don't abort the backup. .backup can still proceed and
        // SHOULD see WAL data per SQLite docs. Surface the failure in the
        // log so we know if this guard wasn't applied.
        logLine(`pre-backup checkpoint failed (non-fatal, exit ${code})`);
      } else {
        logLine(`pre-backup checkpoint ok: ${stdoutBuf.trim() || '(no output)'} for ${path.basename(src)}`);
      }
      resolve();
    });
  });
}

// SQLite's Online Backup API (.backup) takes a consistent snapshot while
// the source DB is being read/written. The source is opened with -readonly
// so even if .backup had a bug we couldn't write to it. The dot-command is
// piped through stdin so path quoting isn't our problem.
function sqliteBackup(src, dest, logLine) {
  return new Promise((resolve, reject) => {
    if (path.resolve(src) === path.resolve(dest)) {
      return reject(new Error(`SAFETY: refusing to backup db onto itself: ${src}`));
    }
    if (!fs.existsSync(src)) return reject(new Error(`source db missing: ${src}`));
    const proc = spawn('sqlite3', ['-readonly', src]);
    let stderrBuf = '';
    proc.stderr.on('data', d => { stderrBuf += d.toString(); });
    proc.on('error', reject);
    proc.on('close', code => {
      if (stderrBuf.trim()) logLine(`sqlite3 backup: ${stderrBuf.trim()}`);
      if (code !== 0) return reject(new Error(`sqlite3 backup exited ${code}: ${stderrBuf.slice(-200)}`));
      // Sanity-check the snapshot before declaring success: a SQLite DB is
      // at minimum one 4 KiB page; anything smaller is junk.
      try {
        const stat = fs.statSync(dest);
        if (stat.size < 4096) {
          return reject(new Error(`snapshot too small (${stat.size} bytes), aborting: ${dest}`));
        }
      } catch (e) {
        return reject(new Error(`snapshot missing after .backup: ${dest}: ${e.message}`));
      }
      resolve();
    });
    proc.stdin.end(`.backup ${dest}\n`);
  });
}

// Runs SQL with side effects (DELETE/VACUUM) against a *copy*. Hard-rejects
// any path that resolves to one of the live source DBs so a future bug
// can't accidentally vacuum production.
function sqliteExec(dbPath, sql, logLine) {
  return new Promise((resolve, reject) => {
    try { assertNotASourceDb(dbPath); }
    catch (e) { return reject(e); }
    const proc = spawn('sqlite3', [dbPath, sql]);
    let stderrBuf = '';
    proc.stderr.on('data', d => { stderrBuf += d.toString(); });
    proc.on('error', reject);
    proc.on('close', code => {
      if (stderrBuf.trim()) logLine(`sqlite3 exec: ${stderrBuf.trim()}`);
      if (code !== 0) return reject(new Error(`sqlite3 exec exited ${code}: ${stderrBuf.slice(-200)}`));
      resolve();
    });
  });
}

// Verifies a DB file is internally consistent. Run on every snapshot copy
// before bundling so we never upload a corrupted backup. Read-only — safe
// to run on anything, but in practice we only call it on copies.
function sqliteIntegrityCheck(dbPath, logLine) {
  return new Promise((resolve, reject) => {
    const proc = spawn('sqlite3', ['-readonly', dbPath, 'PRAGMA integrity_check;']);
    let stdoutBuf = '';
    let stderrBuf = '';
    proc.stdout.on('data', d => { stdoutBuf += d.toString(); });
    proc.stderr.on('data', d => { stderrBuf += d.toString(); });
    proc.on('error', reject);
    proc.on('close', code => {
      if (code !== 0) return reject(new Error(`integrity_check exited ${code}: ${stderrBuf.slice(-200)}`));
      const result = stdoutBuf.trim();
      if (result !== 'ok') {
        return reject(new Error(`integrity_check failed for ${path.basename(dbPath)}: ${result.slice(0, 300)}`));
      }
      logLine(`integrity_check ok: ${path.basename(dbPath)}`);
      resolve();
    });
  });
}

// Reads state.json, keeps only inventory-related keys, writes the filtered
// document. Orders, printJobs, and lastSync are deliberately omitted from
// THIS file: orders + their kanban state live in catalog.db (order_ledger /
// order_items) and are captured by the catalog.db snapshot, lastSync moved
// to kv_store (also in catalog.db), and printJobs is transient runtime
// cache. Including them here would duplicate ledger data unnecessarily.
function writeFilteredState(src, dest) {
  if (!fs.existsSync(src)) {
    throw new Error(`state.json missing: ${src}`);
  }
  const raw = fs.readFileSync(src, 'utf8');
  const full = JSON.parse(raw);
  const filtered = {
    inventory: full.inventory || [],
    sparePartsStock: full.sparePartsStock || {},
    _backupNote: 'orders + lastSync are in catalog.db (order_ledger / kv_store); printJobs is transient. See db-backup.js.',
    _backupAt: new Date().toISOString(),
  };
  fs.writeFileSync(dest, JSON.stringify(filtered, null, 2));
}

function measureSize(source) {
  return new Promise((resolve) => {
    const proc = spawn('du', ['-sk', source]);
    let out = '';
    proc.stdout.on('data', d => { out += d.toString(); });
    proc.on('close', () => {
      const m = /^(\d+)/.exec(out.trim());
      resolve(m ? parseInt(m[1], 10) * 1024 : 0);
    });
    proc.on('error', () => resolve(0));
  });
}

// Mirror the staged tarball to the local backup volume under the same
// slot name Drive used. Prune to retainCount by mtime so the local copy
// pool size matches Drive's. All errors are non-fatal.
function mirrorToLocalVolume(stagedFile, slotName, retainCount, onProgress, logLine) {
  return new Promise((resolve) => {
    if (!fs.existsSync(LOCAL_MIRROR_DIR)) {
      logLine(`Local mirror: ${LOCAL_MIRROR_DIR} not mounted, skipping`);
      return resolve(null);
    }
    const destPath = path.join(LOCAL_MIRROR_DIR, slotName);
    const tmpPath = destPath + '.partial';
    let totalBytes = 0;
    try { totalBytes = fs.statSync(stagedFile).size; } catch {}
    let copied = 0;
    let ticker = null;
    if (totalBytes > 0 && onProgress) {
      ticker = setInterval(() => {
        onProgress(Math.min(99, Math.floor(copied / totalBytes * 100)));
      }, 500);
    }
    const src = fs.createReadStream(stagedFile);
    const dst = fs.createWriteStream(tmpPath);
    src.on('data', chunk => { copied += chunk.length; });
    const fail = (err) => {
      if (ticker) clearInterval(ticker);
      try { fs.unlinkSync(tmpPath); } catch {}
      logLine(`Local mirror failed (non-fatal): ${err.message}`);
      resolve(null);
    };
    src.on('error', fail);
    dst.on('error', fail);
    dst.on('close', () => {
      if (ticker) clearInterval(ticker);
      try {
        fs.renameSync(tmpPath, destPath);
        logLine(`Local mirror: copied to ${destPath}`);
        pruneLocalMirror(retainCount, logLine);
      } catch (e) {
        logLine(`Local mirror finalize failed (non-fatal): ${e.message}`);
      }
      resolve(destPath);
    });
    src.pipe(dst);
  });
}

function pruneLocalMirror(retainCount, logLine) {
  let entries;
  try {
    entries = fs.readdirSync(LOCAL_MIRROR_DIR)
      .filter(name => name.startsWith(NAME_PREFIX) && !name.startsWith('._'))
      .map(name => {
        const p = path.join(LOCAL_MIRROR_DIR, name);
        return { name, path: p, mtime: fs.statSync(p).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
  } catch (e) {
    logLine(`Local mirror prune list failed (non-fatal): ${e.message}`);
    return;
  }
  if (entries.length <= retainCount) return;
  for (const f of entries.slice(retainCount)) {
    try {
      fs.unlinkSync(f.path);
      logLine(`Local mirror: pruned ${f.name}`);
    } catch (e) {
      logLine(`Local mirror: prune failed for ${f.name}: ${e.message}`);
    }
  }
}

function runCompress(sourceDir, dest, totalBytes, onProgress, logLine) {
  return new Promise((resolve, reject) => {
    const tar = spawn('tar', ['-cf', '-', '-C', path.dirname(sourceDir), path.basename(sourceDir)]);
    const zstd = spawn('zstd', ['-19', '-T0', '-q', '-o', dest]);

    const counter = new PassThrough();
    let bytesIn = 0;
    counter.on('data', chunk => { bytesIn += chunk.length; });
    tar.stdout.pipe(counter).pipe(zstd.stdin);

    const ticker = (totalBytes > 0 && onProgress)
      ? setInterval(() => {
          onProgress(Math.min(99, Math.floor(bytesIn / totalBytes * 100)));
        }, 500)
      : null;

    let tarErr = '';
    let zstdErr = '';
    tar.stderr.on('data', d => { tarErr += d.toString(); });
    zstd.stderr.on('data', d => { zstdErr += d.toString(); });

    let tarCode = null;
    let zstdCode = null;
    let settled = false;
    const finish = () => {
      if (settled) return;
      if (tarCode === null || zstdCode === null) return;
      settled = true;
      if (ticker) clearInterval(ticker);
      const tarTail = tarErr.trim().split('\n').slice(-5).join(' | ');
      const zstdTail = zstdErr.trim().split('\n').slice(-5).join(' | ');
      if (tarTail) logLine(`tar stderr: ${tarTail}`);
      if (zstdTail) logLine(`zstd stderr: ${zstdTail}`);
      if (tarCode > 1) return reject(new Error(`tar exited ${tarCode}`));
      if (zstdCode !== 0) return reject(new Error(`zstd exited ${zstdCode}`));
      resolve();
    };
    tar.on('error', e => { tarCode = -1; logLine(`tar spawn error: ${e.message}`); finish(); });
    zstd.on('error', e => { zstdCode = -1; logLine(`zstd spawn error: ${e.message}`); finish(); });
    tar.on('close', code => { tarCode = code; finish(); });
    zstd.on('close', code => { zstdCode = code; finish(); });
  });
}

function runUpload(file, runId, onProgress, logLine) {
  return new Promise((resolve, reject) => {
    const proc = spawn(PYTHON, [
      SCRIPT, 'upload',
      '--file', file,
      '--folder', DRIVE_FOLDER_ID,
      '--name-prefix', NAME_PREFIX,
      '--description', `db backup ${runId}`,
    ]);
    let stdout = '';
    let stderrBuf = '';
    proc.stdout.on('data', d => { stdout += d.toString(); });
    proc.stderr.on('data', d => {
      const text = d.toString();
      stderrBuf += text;
      for (const raw of text.split('\n')) {
        const line = raw.trim();
        if (!line) continue;
        const m = /^progress (\d+)/.exec(line);
        if (m) onProgress(parseInt(m[1], 10));
        else logLine(`upload: ${line}`);
      }
    });
    proc.on('error', reject);
    proc.on('close', code => {
      if (code !== 0) {
        return reject(new Error(`upload exited ${code}: ${stderrBuf.trim().slice(-300) || stdout.trim().slice(-300)}`));
      }
      try {
        const last = stdout.trim().split('\n').pop();
        const result = JSON.parse(last);
        if (result.error) return reject(new Error(result.error));
        resolve(result);
      } catch (e) {
        reject(new Error(`upload parse failed: ${e.message}: ${stdout.slice(0, 300)}`));
      }
    });
  });
}

function listDriveBackups() {
  return new Promise((resolve, reject) => {
    const proc = spawn(PYTHON, [
      SCRIPT, 'list',
      '--folder', DRIVE_FOLDER_ID,
      '--name-prefix', NAME_PREFIX,
    ]);
    let stdout = '';
    let stderrBuf = '';
    proc.stdout.on('data', d => { stdout += d.toString(); });
    proc.stderr.on('data', d => { stderrBuf += d.toString(); });
    proc.on('error', reject);
    proc.on('close', code => {
      if (code !== 0) return reject(new Error(`list exited ${code}: ${stderrBuf.slice(-200)}`));
      try {
        const result = JSON.parse(stdout.trim());
        if (result.error) return reject(new Error(result.error));
        resolve(result);
      } catch (e) {
        reject(new Error(`list parse failed: ${e.message}`));
      }
    });
  });
}

function runDriveCmd(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(PYTHON, [SCRIPT, ...args]);
    let stdout = '';
    let stderrBuf = '';
    proc.stdout.on('data', d => { stdout += d.toString(); });
    proc.stderr.on('data', d => { stderrBuf += d.toString(); });
    proc.on('error', reject);
    proc.on('close', code => {
      let parsed = null;
      try { parsed = JSON.parse(stdout.trim() || '{}'); } catch {}
      if (parsed && parsed.error) {
        return reject(new Error(`${args[0]} (${args.slice(1).join(' ')}): ${parsed.error}`));
      }
      if (code !== 0) {
        const tail = (stderrBuf.trim() || stdout.trim() || '(no output)').slice(-300);
        return reject(new Error(`${args[0]} exited ${code}: ${tail}`));
      }
      if (!parsed) return reject(new Error(`${args[0]} returned non-JSON output: ${stdout.slice(0, 300)}`));
      resolve(parsed);
    });
  });
}

function getStatus() {
  return {
    enabled: manifest.enabled,
    schedule: manifest.schedule,
    nextScheduledAt: manifest.nextScheduledAt,
    driveFolderId: DRIVE_FOLDER_ID,
    namePrefix: NAME_PREFIX,
    retainCount: manifest.retainCount,
    currentRun: currentRun ? { ...currentRun } : null,
    currentRestore: currentRestore ? { ...currentRestore } : null,
    runs: manifest.runs.slice(0, 20),
  };
}

function setSchedule(input) {
  const schedule = validateSchedule(input);
  manifest.schedule = schedule;
  manifest.enabled = false;
  manifest.nextScheduledAt = nextScheduledAt(Date.now(), schedule);
  saveManifest();
  logger(`db-backups: schedule updated → ${JSON.stringify(schedule)}; next ${manifest.nextScheduledAt}`);
  return { schedule, nextScheduledAt: manifest.nextScheduledAt };
}

const RETAIN_MIN = 1;
const RETAIN_MAX = 50;

async function setRetainCount(target) {
  if (!Number.isInteger(target) || target < RETAIN_MIN || target > RETAIN_MAX) {
    throw new Error(`retainCount must be an integer between ${RETAIN_MIN} and ${RETAIN_MAX}`);
  }
  if (currentRun || currentRestore) {
    throw new Error('cannot resize slot pool while a backup or restore is in progress');
  }

  const slots = (await listDriveBackups())
    .filter(f => (f.name || '').startsWith(NAME_PREFIX))
    .sort((a, b) => (a.modifiedTime || '').localeCompare(b.modifiedTime || ''));
  const previous = slots.length;

  const created = [];
  const deleted = [];

  if (target > previous) {
    const usedNames = new Set(slots.map(s => s.name));
    let idx = 1;
    for (let i = 0; i < target - previous; i++) {
      let name;
      do {
        name = `${NAME_PREFIX}slot-${String(idx).padStart(2, '0')}.tar.zst`;
        idx++;
        if (idx > RETAIN_MAX * 2) throw new Error('could not find a free slot index');
      } while (usedNames.has(name));
      usedNames.add(name);
      logger(`db-backups: creating placeholder slot ${name}`);
      const result = await runDriveCmd([
        'create-slot',
        '--folder', DRIVE_FOLDER_ID,
        '--name', name,
        '--description', 'placeholder slot',
      ]);
      created.push({ id: result.id, name: result.name });
    }
  } else if (target < previous) {
    const toDelete = slots.slice(0, previous - target);
    for (const slot of toDelete) {
      // See comment in backups.js setRetainCount: trash via SA so we
      // bypass the Editor-can't-trash limitation on Shared Drives.
      logger(`db-backups: trashing slot ${slot.name} (id=${slot.id}) via SA`);
      await runDriveCmd(['--auth', 'sa', 'trash', '--file-id', slot.id]);
      deleted.push({ id: slot.id, name: slot.name });
    }
  }

  manifest.retainCount = target;
  saveManifest();
  logger(`db-backups: retainCount set to ${target} (was ${previous}). created=${created.length} deleted=${deleted.length}`);
  return { retainCount: target, previous, created, deleted };
}

function getRunById(id) {
  return manifest.runs.find(r => r.id === id) || null;
}

function tailLog(id, maxBytes = 64 * 1024) {
  const logPath = path.join(LOG_DIR, `db-${id}.log`);
  try {
    const stat = fs.statSync(logPath);
    const start = Math.max(0, stat.size - maxBytes);
    const fd = fs.openSync(logPath, 'r');
    try {
      const buf = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      return { content: buf.toString('utf8'), size: stat.size, truncated: start > 0 };
    } finally {
      fs.closeSync(fd);
    }
  } catch (e) {
    return { content: '', size: 0, truncated: false, error: e.message };
  }
}

function setEnabled(enabled) {
  manifest.enabled = !!enabled;
  saveManifest();
  return manifest.enabled;
}

function runNow({ user } = {}) {
  return startRun({ trigger: 'manual', triggeredBy: user || null });
}

// ---------------------------------------------------------------------------
// Restore
// ---------------------------------------------------------------------------

function restoreFromSlot({ fileId, slotName, user } = {}) {
  if (!fileId) throw new Error('fileId required');
  if (currentRestore) return { alreadyRunning: true, id: currentRestore.id };
  if (currentRun) {
    throw new Error('refusing to restore while a backup run is in flight');
  }
  const id = makeRunId();
  const restore = {
    id,
    fileId,
    slotName: slotName || null,
    triggeredBy: user || null,
    status: 'running',
    phase: 'starting',
    progressPct: 0,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
    willRestart: true,
  };
  currentRestore = restore;
  emitToast({
    type: 'db_restore_started',
    severity: 'warning',
    title: 'Database restore started',
    body: `Restoring from ${slotName || fileId}. Server will restart when done.`,
    dedupKey: 'db-restore-status',
  });
  execRestore(restore).catch(e => logger(`db-restore: execRestore crashed: ${e.message}`));
  return { alreadyRunning: false, id };
}

async function execRestore(restore) {
  const logPath = path.join(LOG_DIR, `db-restore-${restore.id}.log`);
  const logStream = fs.createWriteStream(logPath, { flags: 'a' });
  const logLine = (line) => {
    logStream.write(`[${new Date().toISOString()}] ${line}\n`);
  };

  const stagingDir = path.join(os.tmpdir(), `printgeek-db-restore-${restore.id}`);
  const tarball = path.join(os.tmpdir(), `db-restore-${restore.id}.tar.zst`);

  try {
    logLine(`Starting db restore ${restore.id} from fileId=${restore.fileId} slot=${restore.slotName}`);
    fs.mkdirSync(stagingDir, { recursive: true });

    // 1. Download
    setRestorePhase(restore, 'download');
    logLine(`Phase: download → ${tarball}`);
    const meta = await downloadSlot(restore.fileId, tarball, (pct) => {
      restore.progressPct = pct;
    }, logLine);
    logLine(`Downloaded ${meta.name} (${meta.size} bytes)`);

    // 2. Extract — DB tarball has a top-level `printgeek-db-<runid>/` dir;
    // strip it so {catalog.db, users.db, state-inventory.json} land directly
    // in stagingDir.
    setRestorePhase(restore, 'extract');
    logLine(`Phase: extract → ${stagingDir} (--strip-components=1)`);
    await runExtract(tarball, stagingDir, 1, logLine);
    const newCatalog = path.join(stagingDir, 'catalog.db');
    const newUsers = path.join(stagingDir, 'users.db');
    const newState = path.join(stagingDir, 'state-inventory.json');
    for (const p of [newCatalog, newUsers, newState]) {
      if (!fs.existsSync(p)) {
        throw new Error(`snapshot is missing expected file: ${path.basename(p)}`);
      }
    }

    // 3. Validate the snapshot DBs before we touch live files. If the
    // snapshot is corrupt we abort here, leaving live data untouched.
    setRestorePhase(restore, 'validate');
    await sqliteIntegrityCheck(newCatalog, logLine);
    await sqliteIntegrityCheck(newUsers, logLine);

    // 4. Snapshot current live DBs into data/pre-restore-<id>/ so a botched
    // restore is recoverable. Copies are non-destructive — the live server
    // keeps writing to the originals during this step.
    setRestorePhase(restore, 'safety-snapshot');
    const safetyDir = path.join(DATA_DIR, `pre-restore-${restore.id}`);
    fs.mkdirSync(safetyDir, { recursive: true });
    const sidecars = [
      'catalog.db', 'catalog.db-wal', 'catalog.db-shm',
      'users.db', 'users.db-wal', 'users.db-shm',
      'state.json',
    ];
    for (const f of sidecars) {
      const src = path.join(DATA_DIR, f);
      if (fs.existsSync(src)) fs.copyFileSync(src, path.join(safetyDir, f));
    }
    logLine(`Safety snapshot: ${safetyDir}`);

    // 5. Swap. We're about to mutate live files; from here on the live
    // server's open SQLite handles will be reading from now-replaced files
    // (the OS keeps the old inode alive via the FD until close), which is
    // why we exit at the end so the LaunchDaemon restarts cleanly.
    setRestorePhase(restore, 'swap');
    fs.copyFileSync(newCatalog, CATALOG_DB);
    fs.copyFileSync(newUsers, USERS_DB);
    // Snapshot is journal_mode=DELETE — no sidecars needed. Remove any
    // stale -wal/-shm so the new server doesn't try to interpret them.
    for (const sidecar of [
      'catalog.db-wal', 'catalog.db-shm',
      'users.db-wal', 'users.db-shm',
    ]) {
      const p = path.join(DATA_DIR, sidecar);
      if (fs.existsSync(p)) {
        try { fs.unlinkSync(p); } catch (e) { logLine(`couldn't remove ${sidecar}: ${e.message}`); }
      }
    }
    logLine(`Swapped catalog.db and users.db; removed stale WAL/SHM sidecars`);

    // 6. Merge state-inventory.json into the live state.json, preserving
    // orders / printJobs / lastSync (which the backup deliberately
    // excluded).
    setRestorePhase(restore, 'merge-state');
    const live = JSON.parse(fs.readFileSync(STATE_JSON, 'utf8'));
    const fromBackup = JSON.parse(fs.readFileSync(newState, 'utf8'));
    live.inventory = fromBackup.inventory || [];
    live.sparePartsStock = fromBackup.sparePartsStock || {};
    const tmp = STATE_JSON + '.tmp.' + process.pid + '.' + Date.now();
    fs.writeFileSync(tmp, JSON.stringify(live, null, 2));
    fs.renameSync(tmp, STATE_JSON);
    logLine(`Merged state.json (inventory + sparePartsStock from backup; orders preserved)`);

    restore.status = 'success';
    restore.phase = 'restart-pending';
    restore.progressPct = 100;
    restore.finishedAt = new Date().toISOString();
    logLine(`Restore complete. Exiting in 1500 ms so LaunchDaemon can restart with restored data.`);

    // 7. Cleanup staging while we still have the chance.
    cleanupStaging(stagingDir, tarball, logLine);
    logStream.end();

    emitToast({
      type: 'db_restore_completed',
      severity: 'success',
      title: 'Database restore complete',
      body: 'Server will restart momentarily to load the restored data.',
      dedupKey: 'db-restore-status',
    });

    // Give the HTTP response loop a beat to flush, then exit.
    setTimeout(() => { try { process.exit(0); } catch {} }, 1500);
  } catch (e) {
    restore.status = 'failed';
    restore.error = e.message;
    restore.finishedAt = new Date().toISOString();
    try { logLine(`ERROR: ${e.message}`); } catch {}
    cleanupStaging(stagingDir, tarball, logLine);
    logStream.end();
    emitToast({
      type: 'db_restore_failed',
      severity: 'error',
      title: 'Database restore failed',
      body: e.message.slice(0, 160),
      dedupKey: 'db-restore-status',
    });
    currentRestore = null;
  }
}

function setRestorePhase(restore, phase) {
  restore.phase = phase;
}

function downloadSlot(fileId, dest, onProgress, logLine) {
  return new Promise((resolve, reject) => {
    const proc = spawn(PYTHON, [
      SCRIPT, 'download',
      '--file-id', fileId,
      '--out', dest,
    ]);
    let stdout = '';
    let stderrBuf = '';
    proc.stdout.on('data', d => { stdout += d.toString(); });
    proc.stderr.on('data', d => {
      const text = d.toString();
      stderrBuf += text;
      for (const raw of text.split('\n')) {
        const line = raw.trim();
        if (!line) continue;
        const m = /^progress (\d+)/.exec(line);
        if (m) onProgress(parseInt(m[1], 10));
        else logLine(`download: ${line}`);
      }
    });
    proc.on('error', reject);
    proc.on('close', code => {
      if (code !== 0) {
        return reject(new Error(`download exited ${code}: ${stderrBuf.trim().slice(-300)}`));
      }
      try {
        const last = stdout.trim().split('\n').pop();
        resolve(JSON.parse(last));
      } catch (e) {
        reject(new Error(`download parse failed: ${e.message}`));
      }
    });
  });
}

// Pipes `zstd -dc tarball` into `tar -xf - -C destDir [--strip-components=N]`.
// Avoids relying on `tar --zstd` (libarchive-version dependent on macOS).
function runExtract(tarball, destDir, stripComponents, logLine) {
  return new Promise((resolve, reject) => {
    const tarArgs = ['-xf', '-', '-C', destDir];
    if (stripComponents > 0) tarArgs.push(`--strip-components=${stripComponents}`);
    const zstd = spawn('zstd', ['-dc', tarball]);
    const tar = spawn('tar', tarArgs);
    zstd.stdout.pipe(tar.stdin);

    let zstdErr = '';
    let tarErr = '';
    zstd.stderr.on('data', d => { zstdErr += d.toString(); });
    tar.stderr.on('data', d => { tarErr += d.toString(); });

    let zstdCode = null;
    let tarCode = null;
    let settled = false;
    const finish = () => {
      if (settled || zstdCode === null || tarCode === null) return;
      settled = true;
      if (zstdErr.trim()) logLine(`zstd: ${zstdErr.trim().slice(-300)}`);
      if (tarErr.trim()) logLine(`tar: ${tarErr.trim().slice(-300)}`);
      if (zstdCode !== 0) return reject(new Error(`zstd exited ${zstdCode}`));
      if (tarCode > 1) return reject(new Error(`tar exited ${tarCode}`));
      resolve();
    };
    zstd.on('error', e => { zstdCode = -1; logLine(`zstd spawn error: ${e.message}`); finish(); });
    tar.on('error', e => { tarCode = -1; logLine(`tar spawn error: ${e.message}`); finish(); });
    zstd.on('close', code => { zstdCode = code; finish(); });
    tar.on('close', code => { tarCode = code; finish(); });
  });
}

function emitToast(payload) {
  if (!notifications) return;
  try { notifications.emit(payload); } catch (e) { logger(`db-backups: notify failed: ${e.message}`); }
}

function formatBytes(n) {
  if (!n || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1);
  return `${(n / Math.pow(1024, i)).toFixed(2)} ${units[i]}`;
}

module.exports = {
  init,
  getStatus,
  getRunById,
  tailLog,
  setEnabled,
  setSchedule,
  setRetainCount,
  runNow,
  restoreFromSlot,
  listDriveBackups,
};

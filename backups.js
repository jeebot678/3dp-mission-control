/**
 * Biweekly backup of the configured backup volume to a Google Drive folder.
 *
 * Pipeline per run: tar → zstd -19 --long=27 → staged on the source volume
 * (boot disk only has ~17 GB free, source volume has ~400 GB) → resumable
 * upload to Drive via backups.py → prune folder to last RETAIN_COUNT files.
 *
 * Schedule: minute-resolution tick. Fires when local time has crossed the
 * persisted nextScheduledAt (Mondays and Fridays at 03:00). After every run
 * we recompute nextScheduledAt so a long-running job can't double-trigger
 * the same slot.
 *
 * Concurrency: one run at a time. A scheduled tick during an in-flight run
 * is a no-op; the missed slot rolls forward to the next Monday/Friday.
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { PassThrough } = require('stream');
const { validateSchedule, nextScheduledAt } = require('./schedule-utils');

const DATA_DIR = process.env.PRINTGEEK_DATA_DIR || path.join(__dirname, 'data');
const MANIFEST_PATH = path.join(DATA_DIR, 'backups.json');
const LOG_DIR = path.join(DATA_DIR, 'backup-logs');

const SOURCE_PATH = process.env.BACKUP_SOURCE_PATH || '';
const STAGING_DIR = path.join(SOURCE_PATH, '.mc-backup-staging');
const DRIVE_FOLDER_ID = process.env.BACKUP_DRIVE_FOLDER_ID || '';
// Secondary copy lives on a separate physical volume. Skipped silently if
// not mounted — Drive is the primary; local mirror is best-effort.
const LOCAL_MIRROR_DIR = process.env.BACKUP_LOCAL_MIRROR_DIR || '';
const DEFAULT_RETAIN_COUNT = 6;
const MAX_MANIFEST_RUNS = 50;
// Volume backups rotate through user-owned placeholder slots named
// `mission-control-vol-slot-XX.tar.zst` in the same Drive folder as the db
// stream. Each run finds the oldest slot by modifiedTime and
// `files.update()`s it. Rotation is the retention — nothing is ever
// deleted by the rotation itself. The slot pool size is configurable via
// setRetainCount(), which creates/deletes placeholder files to match.
const NAME_PREFIX = 'mission-control-vol-';

// Default schedule used only on first init (or when migrating an old
// manifest that predates the schedule field). Mon=1, Fri=5.
const DEFAULT_SCHEDULE = { daysOfWeek: [1, 5], hour: 3, minute: 0 };

const PYTHON = path.join(__dirname, '.venv', 'bin', 'python3');
const SCRIPT = path.join(__dirname, 'backups.py');

const TAR_EXCLUDES = [
  '.DS_Store', '._*', '.Trashes', '.fseventsd', '.Spotlight-V100',
  '.TemporaryItems', '.DocumentRevisions-V100', '.mc-backup-staging',
];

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
  // Migrate manifests that predate the `schedule` field — fill in the
  // module's historical hardcoded schedule so behavior is unchanged.
  if (!manifest.schedule) manifest.schedule = DEFAULT_SCHEDULE;
  if (typeof manifest.retainCount !== 'number') manifest.retainCount = DEFAULT_RETAIN_COUNT;
  fs.mkdirSync(LOG_DIR, { recursive: true });
  // Pull a persisted next-time back if the current schedule has a sooner slot
  // (e.g., schedule was narrowed). A persisted time in the past is left
  // alone so tick() fires the missed run.
  const computedNext = nextScheduledAt(Date.now(), manifest.schedule);
  if (!manifest.nextScheduledAt
      || (computedNext && new Date(manifest.nextScheduledAt).getTime() > new Date(computedNext).getTime())) {
    manifest.nextScheduledAt = computedNext;
  }
  saveManifest();
  if (scheduleTimer) clearInterval(scheduleTimer);
  scheduleTimer = setInterval(tick, 60 * 1000);
  logger(`backups: initialized. Next scheduled run: ${manifest.nextScheduledAt}`);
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
  // A run still flagged "running" on boot is from a server that died mid-job.
  // Mark it failed so the UI doesn't show a phantom in-flight run.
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
    logger(`backups: manifest save failed: ${e.message}`);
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
  // 2026-04-29T03-00-00Z — sortable, filesystem-safe.
  return new Date().toISOString().replace(/:/g, '-').replace(/\.\d+Z$/, 'Z');
}

function startRun({ trigger, triggeredBy }) {
  if (!SOURCE_PATH || !DRIVE_FOLDER_ID) throw new Error('Set BACKUP_SOURCE_PATH and BACKUP_DRIVE_FOLDER_ID before running a backup.');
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
    sourcePath: SOURCE_PATH,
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
    type: 'backup_started',
    severity: 'info',
    title: 'Backup started',
    body: `${trigger === 'manual' ? 'Manual' : 'Scheduled'} backup of ${SOURCE_PATH}`,
    dedupKey: 'backup-status',
  });
  // Fire-and-forget; execRun handles its own errors and clears currentRun.
  execRun(run).catch(e => logger(`backups: execRun crashed: ${e.message}`));
  return { alreadyRunning: false, id };
}

async function execRun(run) {
  const logPath = path.join(LOG_DIR, `${run.id}.log`);
  const logStream = fs.createWriteStream(logPath, { flags: 'a' });
  const logLine = (line) => {
    const stamp = new Date().toISOString();
    logStream.write(`[${stamp}] ${line}\n`);
  };
  let stagedFile = null;
  try {
    logLine(`Starting backup ${run.id} (trigger=${run.trigger}, by=${run.triggeredBy || 'system'})`);
    fs.mkdirSync(STAGING_DIR, { recursive: true });
    // Local staging filename is for our own bookkeeping; the Drive slot it
    // lands in (and that name) is determined at upload time by the rotation.
    stagedFile = path.join(STAGING_DIR, `mission-control-vol-${run.id}.tar.zst`);

    // --- compress -------------------------------------------------------
    setPhase(run, 'compress', 0);
    logLine(`Phase: compress → ${stagedFile}`);
    logLine(`tar excludes: ${TAR_EXCLUDES.join(' ')}`);
    const sourceBytes = await measureSize(SOURCE_PATH);
    if (sourceBytes > 0) logLine(`Source size (uncompressed est): ${formatBytes(sourceBytes)}`);
    await runCompress(SOURCE_PATH, stagedFile, sourceBytes, (pct) => {
      run.progressPct = pct;
    }, logLine);
    const compressedSize = fs.statSync(stagedFile).size;
    run.compressedBytes = compressedSize;
    logLine(`Compressed size: ${formatBytes(compressedSize)}`);

    // --- upload ---------------------------------------------------------
    // Rotates into the oldest slot under NAME_PREFIX. The slot's name (as
    // returned by Drive) becomes our run.driveFileName so the UI shows
    // exactly which slot received this backup.
    setPhase(run, 'upload', 0);
    logLine(`Phase: upload (rotating into oldest ${NAME_PREFIX}* slot)`);
    const uploaded = await runUpload(stagedFile, run.id, (pct) => {
      run.progressPct = pct;
      // Don't saveManifest on every progress tick — too much I/O.
    }, logLine);
    run.driveFileId = uploaded.id;
    run.driveFileName = uploaded.name;
    logLine(`Uploaded into slot ${uploaded.name} (id=${uploaded.id}) size=${formatBytes(parseInt(uploaded.size || '0', 10))}`);

    // --- mirror to local volume ----------------------------------------
    // Best-effort copy of the same staged tarball to /Volumes/backups
    // under the same slot name Drive landed it in. Pruned to retainCount
    // by mtime. Failures here don't fail the run.
    setPhase(run, 'mirror', 0);
    logLine(`Phase: mirror → ${LOCAL_MIRROR_DIR}`);
    await mirrorToLocalVolume(stagedFile, uploaded.name, manifest.retainCount, (pct) => {
      run.progressPct = pct;
    }, logLine);

    // --- prune ----------------------------------------------------------
    // No-op under slot rotation. Retention is the slot pool size; the next
    // run overwrites the oldest. Phase kept so the UI/log sequencing
    // doesn't change.
    setPhase(run, 'prune', 100);
    logLine(`Prune: noop (retention via slot rotation)`);

    // --- cleanup --------------------------------------------------------
    setPhase(run, 'cleanup', 0);
    try {
      fs.unlinkSync(stagedFile);
      logLine(`Removed local staging file`);
    } catch (e) {
      logLine(`Local cleanup failed (non-fatal): ${e.message}`);
    }

    run.status = 'success';
    run.phase = 'done';
    run.progressPct = 100;
    run.finishedAt = new Date().toISOString();
    saveManifest();
    logLine(`Done.`);
    emitToast({
      type: 'backup_completed',
      severity: 'success',
      title: 'Backup complete',
      body: `${formatBytes(compressedSize)} uploaded`,
      dedupKey: 'backup-status',
    });
  } catch (e) {
    run.status = 'failed';
    run.error = e.message;
    run.finishedAt = new Date().toISOString();
    saveManifest();
    try { logLine(`ERROR: ${e.message}`); } catch {}
    // Best-effort cleanup of partial staging file so we don't leak space.
    if (stagedFile) {
      try { fs.unlinkSync(stagedFile); } catch {}
    }
    emitToast({
      type: 'backup_failed',
      severity: 'error',
      title: 'Backup failed',
      body: e.message.slice(0, 160),
      dedupKey: 'backup-status',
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

// Copies the staged tarball to the local mirror volume under the same slot
// name Drive used. After the copy, prunes any matching files beyond
// retainCount by mtime so the local copy never holds more snapshots than
// Drive does. All failures (volume unmounted, write error, prune error)
// are logged and swallowed — Drive is authoritative.
function mirrorToLocalVolume(stagedFile, slotName, retainCount, onProgress, logLine) {
  return new Promise((resolve) => {
    if (!fs.existsSync(LOCAL_MIRROR_DIR)) {
      logLine(`Local mirror: ${LOCAL_MIRROR_DIR} not mounted, skipping`);
      return resolve(null);
    }
    const destPath = path.join(LOCAL_MIRROR_DIR, slotName);
    // Write to a sibling temp file then atomically rename, so a crash
    // mid-copy can't leave a half-written file under the slot name.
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
      .sort((a, b) => b.mtime - a.mtime); // newest first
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

// `du -sk` is a fast probe of total uncompressed bytes. The result includes
// excluded paths (BSD du has no --exclude), so progress will trail reality
// slightly on volumes with big excluded dirs — acceptable for a soft bar
// that's clamped to 99% until tar/zstd actually finish.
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

function runCompress(source, dest, totalBytes, onProgress, logLine) {
  return new Promise((resolve, reject) => {
    const tarArgs = [];
    for (const x of TAR_EXCLUDES) tarArgs.push(`--exclude=${x}`);
    tarArgs.push('-cf', '-', '-C', path.dirname(source), path.basename(source));

    const tar = spawn('tar', tarArgs);
    const zstd = spawn('zstd', ['-19', '--long=27', '-T0', '-q', '-o', dest]);

    // PassThrough between tar and zstd lets us count uncompressed bytes
    // flowing through. Backpressure is preserved by the chained .pipe()s.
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
      // BSD tar exit codes: 0=ok, 1=warning (file vanished/changed mid-read), 2=fatal.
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
      '--description', `volume backup ${runId}`,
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
      // backups.py writes its structured error to stdout (`{"error": "..."}`)
      // and only emits to stderr for low-level failures (interpreter crash,
      // import errors). Always try stdout JSON first so the user sees the
      // real Drive error, not "exited 1: " with empty stderr.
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
    sourcePath: SOURCE_PATH,
    driveFolderId: DRIVE_FOLDER_ID,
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
  logger(`backups: schedule updated → ${JSON.stringify(schedule)}; next ${manifest.nextScheduledAt}`);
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
    // Grow: create (target - previous) placeholders. Pick the lowest unused
    // 2-digit slot index so naming stays human-friendly. backups.py backdates
    // modifiedTime to epoch so new slots get filled before existing ones.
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
      logger(`backups: creating placeholder slot ${name}`);
      const result = await runDriveCmd([
        'create-slot',
        '--folder', DRIVE_FOLDER_ID,
        '--name', name,
        '--description', 'placeholder slot',
      ]);
      created.push({ id: result.id, name: result.name });
    }
  } else if (target < previous) {
    // Shrink: delete oldest (previous - target). Caller is responsible for
    // confirming with the user before invoking this — we don't second-guess.
    const toDelete = slots.slice(0, previous - target);
    for (const slot of toDelete) {
      // Trash, not delete: hard-delete requires ownership; trash only needs
      // Edit but on Shared Drives even Editor lacks the trash capability —
      // returns 403 insufficientFilePermissions. Force the service account
      // here: the SA typically has Manager / Content-manager role on the
      // backup folder so it can trash files the OAuth user can't. Falls
      // back loudly with the Drive error if the SA also can't.
      logger(`backups: trashing slot ${slot.name} (id=${slot.id}) via SA`);
      await runDriveCmd(['--auth', 'sa', 'trash', '--file-id', slot.id]);
      deleted.push({ id: slot.id, name: slot.name });
    }
  }

  manifest.retainCount = target;
  saveManifest();
  logger(`backups: retainCount set to ${target} (was ${previous}). created=${created.length} deleted=${deleted.length}`);
  return { retainCount: target, previous, created, deleted };
}

function getRunById(id) {
  return manifest.runs.find(r => r.id === id) || null;
}

function tailLog(id, maxBytes = 64 * 1024) {
  const logPath = path.join(LOG_DIR, `${id}.log`);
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
  if (!fs.existsSync(SOURCE_PATH)) {
    // Match the user's exact wording requirement: hard fail when the volume
    // isn't mounted, before downloading anything.
    throw new Error(`failed to find volume attached at ${SOURCE_PATH}`);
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
    willRestart: false,
  };
  currentRestore = restore;
  emitToast({
    type: 'volume_restore_started',
    severity: 'warning',
    title: 'Volume restore started',
    body: `Restoring from ${slotName || fileId} to ${SOURCE_PATH}`,
    dedupKey: 'volume-restore-status',
  });
  execRestore(restore).catch(e => logger(`volume-restore: execRestore crashed: ${e.message}`));
  return { alreadyRunning: false, id };
}

async function execRestore(restore) {
  const logPath = path.join(LOG_DIR, `restore-${restore.id}.log`);
  const logStream = fs.createWriteStream(logPath, { flags: 'a' });
  const logLine = (line) => {
    logStream.write(`[${new Date().toISOString()}] ${line}\n`);
  };

  // Stage on the source volume itself (boot disk has limited free space).
  const tarball = path.join(STAGING_DIR, `restore-${restore.id}.tar.zst`);

  try {
    logLine(`Starting volume restore ${restore.id} from fileId=${restore.fileId} slot=${restore.slotName}`);
    if (!fs.existsSync(SOURCE_PATH)) {
      throw new Error(`failed to find volume attached at ${SOURCE_PATH}`);
    }
    fs.mkdirSync(STAGING_DIR, { recursive: true });

    // 1. Download
    setRestorePhase(restore, 'download');
    logLine(`Phase: download → ${tarball}`);
    const meta = await downloadSlot(restore.fileId, tarball, (pct) => {
      restore.progressPct = pct;
    }, logLine);
    logLine(`Downloaded ${meta.name} (${meta.size} bytes)`);

    // 2. Extract on top of /Volumes. The tarball has `<source-directory>/...` as its
    // top-level entry, so extracting at /Volumes places everything back at
    // the configured backup volume/... — files in the tarball overwrite same-named
    // files on the volume; files on the volume not in the tarball are left
    // alone (default tar behavior, which matches the requested semantics).
    setRestorePhase(restore, 'extract');
    logLine(`Phase: extract → ${path.dirname(SOURCE_PATH)} (overwrites same-named files)`);
    await runExtract(tarball, path.dirname(SOURCE_PATH), 0, logLine);
    logLine(`Extracted volume snapshot back to ${SOURCE_PATH}`);

    // 3. Cleanup staging.
    setRestorePhase(restore, 'cleanup');
    try { if (fs.existsSync(tarball)) fs.unlinkSync(tarball); } catch (e) {
      logLine(`Local cleanup failed (non-fatal): ${e.message}`);
    }

    restore.status = 'success';
    restore.phase = 'done';
    restore.progressPct = 100;
    restore.finishedAt = new Date().toISOString();
    logLine(`Done.`);
    logStream.end();
    emitToast({
      type: 'volume_restore_completed',
      severity: 'success',
      title: 'Volume restore complete',
      body: `Restored from ${restore.slotName || restore.fileId}`,
      dedupKey: 'volume-restore-status',
    });
  } catch (e) {
    restore.status = 'failed';
    restore.error = e.message;
    restore.finishedAt = new Date().toISOString();
    try { logLine(`ERROR: ${e.message}`); } catch {}
    try { if (fs.existsSync(tarball)) fs.unlinkSync(tarball); } catch {}
    logStream.end();
    emitToast({
      type: 'volume_restore_failed',
      severity: 'error',
      title: 'Volume restore failed',
      body: e.message.slice(0, 160),
      dedupKey: 'volume-restore-status',
    });
  } finally {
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

// `zstd -dc | tar -xf -` — same shape as the compress pipeline in reverse,
// avoiding any reliance on `tar --zstd` (libarchive-version dependent on macOS).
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
  try { notifications.emit(payload); } catch (e) { logger(`backups: notify failed: ${e.message}`); }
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

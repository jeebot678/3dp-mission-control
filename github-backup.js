/**
 * Daily auto-commit + push of the backend repo to GitHub.
 *
 * Pipeline per run:
 *   1. git add -A
 *   2. if nothing staged → skip commit
 *      else            → git commit -m "auto-backup: {ISO}"
 *   3. if local is already at remote → skip push
 *      else                          → git push origin main
 *
 * Author identity is set per-invocation via `-c user.name=… -c user.email=…`
 * because the LaunchDaemon runs as root, which doesn't pick up the operator's
 * `~/.gitconfig`. The remote stays HTTPS (origin), so push auth requires
 * either an SSH remote with a deploy key or a credential helper readable by
 * root. See README/setup notes — this module surfaces auth failures via the
 * run log; it does not configure auth for you.
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { validateSchedule, nextScheduledAt } = require('./schedule-utils');

const DATA_DIR = process.env.PRINTGEEK_DATA_DIR || path.join(__dirname, 'data');
const MANIFEST_PATH = path.join(DATA_DIR, 'github-backups.json');
const LOG_DIR = path.join(DATA_DIR, 'backup-logs');

const REPO_DIR = __dirname;
const BRANCH = 'main';
const REMOTE = 'origin';
const COMMIT_NAME = process.env.GIT_BACKUP_AUTHOR_NAME || 'Mission Control';
const COMMIT_EMAIL = process.env.GIT_BACKUP_AUTHOR_EMAIL || 'mission-control@localhost';
const MAX_MANIFEST_RUNS = 50;

// Default schedule used only on first init or for legacy manifests.
// Daily at 03:00.
const DEFAULT_SCHEDULE = { daysOfWeek: [0, 1, 2, 3, 4, 5, 6], hour: 3, minute: 0 };

let manifest = { enabled: false, nextScheduledAt: null, runs: [] };
let currentRun = null;
let scheduleTimer = null;
let logger = (m) => console.log(m);
let notifications = null;

function init({ log, notifications: notif } = {}) {
  if (typeof log === 'function') logger = log;
  notifications = notif || null;
  loadManifest();
  if (!manifest.schedule) manifest.schedule = DEFAULT_SCHEDULE;
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const computedNext = nextScheduledAt(Date.now(), manifest.schedule);
  if (!manifest.nextScheduledAt
      || (computedNext && new Date(manifest.nextScheduledAt).getTime() > new Date(computedNext).getTime())) {
    manifest.nextScheduledAt = computedNext;
  }
  saveManifest();
  if (scheduleTimer) clearInterval(scheduleTimer);
  scheduleTimer = setInterval(tick, 60 * 1000);
  logger(`github-backups: initialized. Next scheduled run: ${manifest.nextScheduledAt}`);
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
    logger(`github-backups: manifest save failed: ${e.message}`);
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
  if (currentRun) return { alreadyRunning: true, id: currentRun.id };
  const id = makeRunId();
  const run = {
    id,
    trigger,
    triggeredBy: triggeredBy || null,
    status: 'running',
    phase: 'starting',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    committed: false,
    pushed: false,
    commitSha: null,
    filesChanged: 0,
    error: null,
  };
  currentRun = run;
  manifest.runs.unshift(run);
  if (manifest.runs.length > MAX_MANIFEST_RUNS) manifest.runs.length = MAX_MANIFEST_RUNS;
  saveManifest();
  emitToast({
    type: 'github_backup_started',
    severity: 'info',
    title: 'GitHub backup started',
    body: `${trigger === 'manual' ? 'Manual' : 'Scheduled'} push to ${REMOTE}/${BRANCH}`,
    dedupKey: 'github-backup-status',
  });
  execRun(run).catch(e => logger(`github-backups: execRun crashed: ${e.message}`));
  return { alreadyRunning: false, id };
}

async function execRun(run) {
  const logPath = path.join(LOG_DIR, `gh-${run.id}.log`);
  const logStream = fs.createWriteStream(logPath, { flags: 'a' });
  const logLine = (line) => {
    const stamp = new Date().toISOString();
    logStream.write(`[${stamp}] ${line}\n`);
  };
  try {
    logLine(`Starting github backup ${run.id} (trigger=${run.trigger}, by=${run.triggeredBy || 'system'})`);

    setPhase(run, 'stage');
    await git(['add', '-A'], logLine);

    // status --porcelain returns empty when nothing is staged.
    const status = await gitOutput(['status', '--porcelain'], logLine);
    const dirtyLines = status.trim().split('\n').filter(Boolean);
    run.filesChanged = dirtyLines.length;

    if (dirtyLines.length === 0) {
      logLine('No working-tree changes. Skipping commit.');
    } else {
      setPhase(run, 'commit');
      const message = `auto-backup: ${run.startedAt}`;
      logLine(`Committing ${dirtyLines.length} file change(s): "${message}"`);
      await git([
        '-c', `user.name=${COMMIT_NAME}`,
        '-c', `user.email=${COMMIT_EMAIL}`,
        'commit', '-m', message,
      ], logLine);
      run.committed = true;
      run.commitSha = (await gitOutput(['rev-parse', 'HEAD'], logLine)).trim();
      logLine(`Committed: ${run.commitSha}`);
    }

    // Even if no commit was made this run, there may be earlier local commits
    // not yet pushed (e.g., manual commits on the host). Push if local is
    // ahead of the remote.
    setPhase(run, 'check-remote');
    await git(['fetch', REMOTE, BRANCH], logLine);
    const aheadStr = (await gitOutput(['rev-list', '--count', `${REMOTE}/${BRANCH}..HEAD`], logLine)).trim();
    const ahead = parseInt(aheadStr, 10) || 0;
    if (ahead === 0) {
      logLine(`Local is at ${REMOTE}/${BRANCH}. Nothing to push.`);
    } else {
      setPhase(run, 'push');
      logLine(`Local is ${ahead} commit(s) ahead of ${REMOTE}/${BRANCH}. Pushing.`);
      await git(['push', REMOTE, BRANCH], logLine);
      run.pushed = true;
      logLine(`Push complete.`);
    }

    run.status = 'success';
    run.phase = 'done';
    run.finishedAt = new Date().toISOString();
    saveManifest();
    logLine(`Done. committed=${run.committed} pushed=${run.pushed}`);
    if (run.committed || run.pushed) {
      emitToast({
        type: 'github_backup_completed',
        severity: 'success',
        title: 'GitHub backup complete',
        body: run.pushed
          ? (run.committed ? `Committed + pushed to ${REMOTE}/${BRANCH}` : `Pushed to ${REMOTE}/${BRANCH}`)
          : `Committed locally; remote already up to date`,
        dedupKey: 'github-backup-status',
      });
    }
  } catch (e) {
    run.status = 'failed';
    run.error = e.message;
    run.finishedAt = new Date().toISOString();
    saveManifest();
    try { logLine(`ERROR: ${e.message}`); } catch {}
    emitToast({
      type: 'github_backup_failed',
      severity: 'error',
      title: 'GitHub backup failed',
      body: e.message.slice(0, 160),
      dedupKey: 'github-backup-status',
    });
  } finally {
    logStream.end();
    currentRun = null;
    manifest.nextScheduledAt = nextScheduledAt(Date.now(), manifest.schedule);
    saveManifest();
  }
}

function setPhase(run, phase) {
  run.phase = phase;
  saveManifest();
}

// `-c safe.directory=…` neutralizes git's "dubious ownership" check. The
// LaunchDaemon runs as root, but the repo is owned by the operator, and git's
// 2.35+ default refuses to operate on a repo whose owner doesn't match the
// caller. Setting it per-invocation avoids polluting root's ~/.gitconfig.
const GIT_BASE = ['-c', `safe.directory=${REPO_DIR}`, '-C', REPO_DIR];

function git(args, logLine) {
  return new Promise((resolve, reject) => {
    const proc = spawn('git', [...GIT_BASE, ...args]);
    let stdoutBuf = '';
    let stderrBuf = '';
    proc.stdout.on('data', d => { stdoutBuf += d.toString(); });
    proc.stderr.on('data', d => { stderrBuf += d.toString(); });
    proc.on('error', reject);
    proc.on('close', code => {
      const tail = (stdoutBuf + stderrBuf).trim().split('\n').slice(-10).map(l => `git: ${l}`).join('\n');
      if (tail) logLine(tail);
      if (code !== 0) {
        return reject(new Error(`git ${args[0]} exited ${code}: ${(stderrBuf || stdoutBuf).trim().slice(-300)}`));
      }
      resolve();
    });
  });
}

// Same as git() but returns stdout. Used for queries (status, rev-parse, rev-list).
function gitOutput(args, logLine) {
  return new Promise((resolve, reject) => {
    const proc = spawn('git', [...GIT_BASE, ...args]);
    let stdoutBuf = '';
    let stderrBuf = '';
    proc.stdout.on('data', d => { stdoutBuf += d.toString(); });
    proc.stderr.on('data', d => { stderrBuf += d.toString(); });
    proc.on('error', reject);
    proc.on('close', code => {
      if (code !== 0) {
        return reject(new Error(`git ${args[0]} exited ${code}: ${stderrBuf.trim().slice(-300)}`));
      }
      resolve(stdoutBuf);
    });
  });
}

function getStatus() {
  return {
    enabled: manifest.enabled,
    schedule: manifest.schedule,
    nextScheduledAt: manifest.nextScheduledAt,
    repoDir: REPO_DIR,
    branch: BRANCH,
    remote: REMOTE,
    currentRun: currentRun ? { ...currentRun } : null,
    runs: manifest.runs.slice(0, 20),
  };
}

function setSchedule(input) {
  const schedule = validateSchedule(input);
  manifest.schedule = schedule;
  manifest.enabled = false;
  manifest.nextScheduledAt = nextScheduledAt(Date.now(), schedule);
  saveManifest();
  logger(`github-backups: schedule updated → ${JSON.stringify(schedule)}; next ${manifest.nextScheduledAt}`);
  return { schedule, nextScheduledAt: manifest.nextScheduledAt };
}

function getRunById(id) {
  return manifest.runs.find(r => r.id === id) || null;
}

function tailLog(id, maxBytes = 64 * 1024) {
  const logPath = path.join(LOG_DIR, `gh-${id}.log`);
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

function emitToast(payload) {
  if (!notifications) return;
  try { notifications.emit(payload); } catch (e) { logger(`github-backups: notify failed: ${e.message}`); }
}

module.exports = {
  init,
  getStatus,
  getRunById,
  tailLog,
  setEnabled,
  setSchedule,
  runNow,
};

/**
 * Persistent print-job queue for the PrintPi relay (and any other printer
 * routed through printpi-client). Every job is written to disk before any
 * send attempt, so daemon crashes, power loss, and relay outages never
 * lose a packing slip — the job survives until it actually prints.
 *
 * Layout under DATA_DIR:
 *   print-queue/<id>.pdf       — raw PDF bytes for each pending job
 *   print-queue.json           — { version, jobs: [...] } in FIFO order
 *
 * Per-job state machine:
 *   pending       — queued, not yet sent to CUPS
 *   submitting    — lp call in flight; if we crash here we don't know if
 *                   CUPS got the bytes (recovery heuristic handles this)
 *   submitted     — CUPS accepted the job; cupsJobId is set; waiting for
 *                   the printer to finish so we can verify completion
 *   needs-review  — recovery heuristic couldn't decide; manual intervention
 *                   (don't auto-retry — could double-print)
 *
 * Duplicate-print protection:
 *   On a clean cycle, we capture the CUPS job id at submit and only drop
 *   the manifest entry once CUPS reports the job in a terminal state. A
 *   crash between submit-success and id-capture is the failure mode we
 *   recover via the heuristic in recoverStuckSubmits(): we list CUPS jobs
 *   created since attemptStartedAt and, if exactly one new id appeared on
 *   the queue we were targeting, claim it as ours. Ambiguous cases get
 *   parked in needs-review so the operator can decide.
 *
 * Completion verification:
 *   Submitted jobs are polled via printPi.getCupsJobState. We drop the
 *   manifest entry only when CUPS reports `completed` (or `unknown` —
 *   meaning rolled out of the job-history window, which is best-treated
 *   as "completed long ago"). We log the CUPS Alerts string so the
 *   operator can tell whether each slip succeeded or was canceled.
 *
 * Single-writer convention:
 *   All manifest writes go through saveManifest() — same convention as
 *   tokens.json. Don't add a parallel writer.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const printPi = require('./printpi-client');

const DATA_DIR = process.env.PRINTGEEK_DATA_DIR || path.join(__dirname, 'data');
const QUEUE_DIR = path.join(DATA_DIR, 'print-queue');
const QUEUE_FILE = path.join(DATA_DIR, 'print-queue.json');

const POLL_INTERVAL_MS = 60 * 1000;
// Window around attemptStartedAt used by the crash-recovery heuristic. CUPS
// timestamps are second-resolution and lp can take a moment under load, so a
// few seconds either side is reasonable.
const RECOVERY_WINDOW_MS = 30 * 1000;

const STATE_PENDING      = 'pending';
const STATE_SUBMITTING   = 'submitting';
const STATE_SUBMITTED    = 'submitted';
const STATE_NEEDS_REVIEW = 'needs-review';

let logFn = (...a) => console.log('[print-queue]', ...a);
function setLogger(fn) { if (typeof fn === 'function') logFn = fn; }

// Optional callback invoked when a job reaches a CUPS-terminal state (just
// before we drop the manifest entry). Receives (job, terminal) where
// `terminal = { state: 'completed'|'unknown', alert: <CUPS Alerts string> }`.
// `alert === 'job-completed-successfully'` is the strict success signal —
// use that to flip downstream "actually printed" flags. Other terminals
// (canceled, aborted) mean CUPS dropped the job without printing it.
let onCompleteHook = null;
function setOnComplete(fn) { onCompleteHook = (typeof fn === 'function') ? fn : null; }

let manifest = { version: 2, jobs: [] };
let workerTimer = null;
let processing = false;

function ensureDirs() {
  if (!fs.existsSync(QUEUE_DIR)) fs.mkdirSync(QUEUE_DIR, { recursive: true });
}

function loadManifest() {
  ensureDirs();
  try {
    const raw = fs.readFileSync(QUEUE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    manifest = {
      version: parsed.version || 2,
      jobs: Array.isArray(parsed.jobs) ? parsed.jobs : [],
    };
    // Forward-compat: old manifests don't have `state`. Treat missing as
    // pending so they re-flow through the new state machine.
    for (const j of manifest.jobs) {
      if (!j.state) j.state = STATE_PENDING;
      if (j.cupsJobId === undefined) j.cupsJobId = null;
    }
  } catch {
    manifest = { version: 2, jobs: [] };
    saveManifest();
  }
}

function saveManifest() {
  ensureDirs();
  // Atomic write — write to .tmp then rename so a crash mid-write never
  // leaves print-queue.json half-written.
  const tmp = QUEUE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2));
  fs.renameSync(tmp, QUEUE_FILE);
}

function newJobId() {
  return Date.now() + '_' + crypto.randomBytes(4).toString('hex');
}

function pdfPathFor(job) {
  return path.join(QUEUE_DIR, job.pdfFile);
}

function dropJob(idx) {
  const [job] = manifest.jobs.splice(idx, 1);
  saveManifest();
  if (job && job.pdfFile) {
    try { fs.unlinkSync(pdfPathFor(job)); } catch {}
  }
}

/**
 * Add a job to the queue and kick the worker. Returns the job id.
 * Throws synchronously on bad input — callers should catch.
 */
function enqueue({ printer, pdfBuffer, label, metadata }) {
  if (!printer || typeof printer !== 'string') {
    throw new Error('enqueue: printer name required');
  }
  if (!Buffer.isBuffer(pdfBuffer)) {
    throw new Error('enqueue: pdfBuffer must be a Buffer');
  }
  ensureDirs();
  const id = newJobId();
  const pdfFile = id + '.pdf';
  // PDF first; if this throws we never put a half-job into the manifest.
  fs.writeFileSync(path.join(QUEUE_DIR, pdfFile), pdfBuffer);
  manifest.jobs.push({
    id,
    createdAt: new Date().toISOString(),
    printer,
    pdfFile,
    label: label || '',
    // Free-form correlation data for callers (e.g. packing-slip uses this
    // to attach orderIds so the completion hook knows which orders to mark
    // as actually-printed). Persisted with the job so it survives restarts.
    metadata: metadata && typeof metadata === 'object' ? metadata : null,
    state: STATE_PENDING,
    cupsJobId: null,
    attempts: 0,
    attemptStartedAt: null,
    lastAttemptAt: null,
    lastError: null,
    completedAt: null,
    completionAlert: null,
  });
  saveManifest();
  logFn(`enqueued ${id} (${printer}, ${pdfBuffer.length}B${label ? ', ' + label : ''}) — ${manifest.jobs.length} pending`);
  setImmediate(() => { processOnce().catch(() => {}); });
  return id;
}

/**
 * Boot-time recovery: any job left in `submitting` state means we crashed
 * between `lp` exiting and us writing the captured cupsJobId. The bytes
 * may or may not have reached CUPS. We list CUPS jobs that appeared on
 * this printer's queue around attemptStartedAt and try to match.
 *
 *   1 candidate within RECOVERY_WINDOW_MS  → claim it, mark `submitted`.
 *   0 candidates                            → roll back to `pending`, retry.
 *   >1 candidates                           → too risky, mark `needs-review`.
 */
async function recoverStuckSubmits() {
  const stuck = manifest.jobs.filter(j => j.state === STATE_SUBMITTING);
  if (stuck.length === 0) return;
  // Group by printer so we only list each queue once.
  const byPrinter = new Map();
  for (const j of stuck) {
    if (!byPrinter.has(j.printer)) byPrinter.set(j.printer, []);
    byPrinter.get(j.printer).push(j);
  }
  for (const [printer, jobs] of byPrinter.entries()) {
    let recent = [];
    try {
      recent = await printPi.listRecentCupsJobs(printer);
    } catch (e) {
      logFn(`recovery: lpstat failed for ${printer}: ${e.message}`);
      continue;
    }
    // claimed CUPS job ids — never assign the same one to two manifest entries
    const claimed = new Set(manifest.jobs
      .map(j => j.cupsJobId)
      .filter(Boolean));
    for (const j of jobs) {
      const t = Date.parse(j.attemptStartedAt || '');
      if (Number.isNaN(t)) {
        j.state = STATE_NEEDS_REVIEW;
        j.lastError = 'crashed during submit; no attemptStartedAt to match';
        logFn(`recovery: ${j.id} parked needs-review (no timestamp)`);
        continue;
      }
      const matches = recent.filter(r =>
        Math.abs(r.ts - t) <= RECOVERY_WINDOW_MS && !claimed.has(r.cupsJobId)
      );
      if (matches.length === 1) {
        j.cupsJobId = matches[0].cupsJobId;
        j.state = STATE_SUBMITTED;
        claimed.add(matches[0].cupsJobId);
        logFn(`recovery: ${j.id} matched CUPS ${j.cupsJobId} by timestamp; will verify completion`);
      } else if (matches.length === 0) {
        j.state = STATE_PENDING;
        j.lastError = 'crash during submit; no CUPS job matched, will retry';
        logFn(`recovery: ${j.id} found no CUPS match; rolled back to pending`);
      } else {
        j.state = STATE_NEEDS_REVIEW;
        j.lastError = `crash during submit; ${matches.length} CUPS candidates — manual review needed`;
        logFn(`recovery: ${j.id} parked needs-review (${matches.length} candidates: ${matches.map(m => m.cupsJobId).join(', ')})`);
      }
    }
  }
  saveManifest();
}

/**
 * Walk the queue head-first. For each job:
 *   - pending     → submit (two-phase: write `submitting` first, then call
 *                   lp, then write `submitted` + cupsJobId).
 *   - submitted   → poll CUPS for completion; drop on terminal state.
 *   - needs-review → skip silently (operator-only).
 *
 * Stops the sweep on first submit failure so we don't hammer a down relay.
 * Submitted-job polling continues across the whole queue since each lookup
 * is cheap and independent.
 */
async function processOnce() {
  if (processing) return;
  if (manifest.jobs.length === 0) return;
  processing = true;
  try {
    let i = 0;
    while (i < manifest.jobs.length) {
      const job = manifest.jobs[i];

      if (job.state === STATE_NEEDS_REVIEW) {
        i++;
        continue;
      }

      if (job.state === STATE_SUBMITTED && job.cupsJobId) {
        let res;
        try {
          res = await printPi.getCupsJobState(job.printer, job.cupsJobId);
        } catch (e) {
          logFn(`job ${job.id} state lookup failed: ${e.message}`);
          i++;
          continue;
        }
        if (res.state === 'completed' || res.state === 'unknown') {
          job.completedAt = new Date().toISOString();
          job.completionAlert = res.alert || (res.state === 'unknown' ? 'rolled-out-of-history' : null);
          logFn(`job ${job.id} (CUPS ${job.cupsJobId}) terminal: ${job.completionAlert || 'completed'}`);
          await fireOnComplete(job, res);
          dropJob(i);
          continue;
        }
        // active → still printing; check again next sweep
        i++;
        continue;
      }

      if (job.state === STATE_SUBMITTING) {
        // Should have been resolved by recoverStuckSubmits at start(); if
        // we hit one here mid-run something else is wrong. Park it.
        job.state = STATE_NEEDS_REVIEW;
        job.lastError = 'unexpected state submitting outside boot recovery';
        saveManifest();
        i++;
        continue;
      }

      // STATE_PENDING (or legacy entry with missing state) → submit.
      const pdfPath = pdfPathFor(job);
      let pdfBuffer;
      try {
        pdfBuffer = fs.readFileSync(pdfPath);
      } catch (e) {
        logFn(`job ${job.id} pdf missing (${e.message}); dropping`);
        dropJob(i);
        continue;
      }

      // Two-phase commit: persist `submitting` + attemptStartedAt BEFORE
      // calling lp. If we crash between here and the success-path write,
      // recoverStuckSubmits() will reconcile against CUPS on next boot.
      job.state = STATE_SUBMITTING;
      job.attempts++;
      job.attemptStartedAt = new Date().toISOString();
      job.lastAttemptAt = job.attemptStartedAt;
      saveManifest();

      try {
        const result = await printPi.printPdf(job.printer, pdfBuffer, { title: job.id });
        job.cupsJobId = (result && result.cupsJobId) || null;
        job.state = STATE_SUBMITTED;
        job.lastError = null;
        saveManifest();
        if (job.cupsJobId) {
          logFn(`job ${job.id} submitted as CUPS ${job.cupsJobId} on attempt ${job.attempts}`);
        } else {
          // No CUPS id (HTTP relay path): can't verify completion. Treat as
          // done — best we can do without an idempotent ack from the relay.
          logFn(`job ${job.id} sent via ${result?.via || 'unknown'} (no cupsJobId; can't verify completion)`);
          // Fire the hook with a synthesized "successful" terminal so
          // downstream stamps still happen — the relay returned 2xx, which
          // is the best success signal that path can give us.
          await fireOnComplete(job, { state: 'completed', alert: 'http-relay-2xx' });
          dropJob(i);
          continue;
        }
        // re-check this slot to see if CUPS already considers it complete
        continue;
      } catch (e) {
        // Submit threw. The bytes might have made it to CUPS anyway (e.g.
        // a network blip after lp accepted the data). Run the same matching
        // heuristic recovery uses, on this single job, before deciding.
        const claimed = await tryClaimRecentCupsJob(job);
        if (claimed) {
          logFn(`job ${job.id} attempt ${job.attempts} surfaced an error but matched CUPS ${claimed}; treating as submitted`);
          job.cupsJobId = claimed;
          job.state = STATE_SUBMITTED;
          job.lastError = null;
          saveManifest();
          continue;
        }
        // Definitely didn't reach CUPS — roll back so the next sweep retries.
        job.state = STATE_PENDING;
        job.lastError = e.message;
        saveManifest();
        logFn(`job ${job.id} attempt ${job.attempts} failed: ${e.message}`);
        // Stop the sweep: subsequent jobs would hit the same down printer.
        break;
      }
    }
  } finally {
    processing = false;
  }
}

// Invoke the completion hook, never letting it crash the worker. Hook is
// awaited so callers can persist state (e.g. saveState) before we drop
// the manifest entry.
async function fireOnComplete(job, terminal) {
  if (!onCompleteHook) return;
  try {
    await onCompleteHook(job, terminal);
  } catch (e) {
    logFn(`onComplete hook threw for job ${job.id}: ${e.message}`);
  }
}

// Single-job version of the recovery heuristic. Used when an in-flight
// submit throws — the error doesn't always mean CUPS rejected the bytes.
async function tryClaimRecentCupsJob(job) {
  const t = Date.parse(job.attemptStartedAt || '');
  if (Number.isNaN(t)) return null;
  let recent = [];
  try {
    recent = await printPi.listRecentCupsJobs(job.printer);
  } catch {
    return null;
  }
  const claimed = new Set(manifest.jobs.map(j => j.cupsJobId).filter(Boolean));
  const matches = recent.filter(r =>
    Math.abs(r.ts - t) <= RECOVERY_WINDOW_MS && !claimed.has(r.cupsJobId)
  );
  return matches.length === 1 ? matches[0].cupsJobId : null;
}

/**
 * Start the periodic worker. Idempotent — second call no-ops. Performs
 * boot recovery for stuck `submitting` jobs, then a sweep so any pending
 * or already-submitted jobs from a previous boot get processed without
 * waiting POLL_INTERVAL_MS.
 */
function start() {
  loadManifest();
  if (workerTimer) return;
  setImmediate(async () => {
    try {
      await recoverStuckSubmits();
      await processOnce();
    } catch (e) {
      logFn(`startup recovery error: ${e.message}`);
    }
  });
  workerTimer = setInterval(() => {
    processOnce().catch(() => {});
  }, POLL_INTERVAL_MS);
  if (workerTimer.unref) workerTimer.unref();
  logFn(`started — ${manifest.jobs.length} job(s) on disk`);
}

function stop() {
  if (workerTimer) clearInterval(workerTimer);
  workerTimer = null;
}

function list() {
  return manifest.jobs.map(j => ({ ...j }));
}

module.exports = { enqueue, processOnce, start, stop, list, setLogger, setOnComplete };

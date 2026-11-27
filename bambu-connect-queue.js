// FIFO single-worker job queue for Bambu Connect operations.
//
// All UI-driven operations (print sends, AMS settings changes, filament
// load/unload) MUST flow through here. Only one runs at a time — the
// Bambu Connect renderer has a single modal/page state and concurrent
// drivers would race for clicks.
//
// In-memory only. If the server restarts mid-job, the in-flight job is
// lost and the caller's promise rejects. Persistence isn't worth the
// complexity for operations that complete in 10–60 seconds; a crash mid-
// job is rare and the dashboard surfaces the failed status so the
// operator can retry.
//
// Reads of printer state (telemetry, AMS snapshot, etc.) do NOT need to
// go through this queue — they happen via MQTT in lan-printer.js and
// don't touch the Bambu Connect UI at all.

const { EventEmitter } = require('events');

const HISTORY_MAX = 50;

let queue = [];
let running = null;
let history = [];
let nextId = 1;

const events = new EventEmitter();
events.setMaxListeners(50);

function _publicJob(j) {
  return {
    id: j.id,
    kind: j.kind,
    label: j.label,
    status: j.status,
    params: j.params,
    queuedAt: j.queuedAt,
    startedAt: j.startedAt || null,
    completedAt: j.completedAt || null,
    durationMs: (j.startedAt && j.completedAt) ? j.completedAt - j.startedAt : null,
    result: j.result || null,
    error: j.error || null,
  };
}

/**
 * Enqueue a Bambu Connect operation.
 *
 * @param {object} opts
 * @param {string} opts.kind   Short kind identifier — 'print', 'ams-set', 'ams-load', 'ams-unload'.
 * @param {string} opts.label  Human-readable label for dashboards / logs.
 * @param {object} [opts.params]  Echo of caller's params, surfaced via status().
 * @param {() => Promise<any>} opts.fn  The actual work. Resolves with the job result, rejects on failure.
 *
 * @returns {{ id: string, promise: Promise<any> }} Job id (for dashboard correlation) and
 *   the eventual result/error promise. The promise resolves only after the job runs in turn.
 */
function enqueue({ kind, label, params, fn }) {
  if (typeof fn !== 'function') throw new Error('enqueue: fn required');
  const job = {
    id: String(nextId++),
    kind: kind || 'job',
    label: label || kind || 'job',
    params: params || null,
    fn,
    status: 'queued',
    queuedAt: Date.now(),
  };
  const promise = new Promise((resolve, reject) => {
    job.resolve = resolve;
    job.reject = reject;
  });
  // Defensively attach a no-op catch so that callers who forget (or who
  // race the rejection — the job may resolve/reject before the caller
  // attaches its own handler) don't crash the Node process with an
  // unhandled rejection. Callers that DO want to see failures still get
  // the rejection through the returned promise; this no-op catch sits
  // alongside and only suppresses the unhandled-rejection warning.
  promise.catch(() => { /* swallow for unhandled-rejection safety */ });
  queue.push(job);
  events.emit('queued', _publicJob(job));
  setImmediate(_drain);
  return { id: job.id, promise };
}

async function _drain() {
  if (running) return;
  const job = queue.shift();
  if (!job) return;
  running = job;
  job.status = 'running';
  job.startedAt = Date.now();
  events.emit('start', _publicJob(job));
  try {
    const result = await job.fn();
    job.completedAt = Date.now();
    job.status = 'succeeded';
    job.result = result == null ? null : (typeof result === 'object' ? result : { value: result });
    events.emit('success', _publicJob(job));
    job.resolve(result);
  } catch (e) {
    job.completedAt = Date.now();
    job.status = 'failed';
    job.error = String(e && e.message || e);
    events.emit('failure', _publicJob(job));
    job.reject(e);
  } finally {
    history.unshift(_publicJob(job));
    if (history.length > HISTORY_MAX) history.length = HISTORY_MAX;
    running = null;
    setImmediate(_drain);
  }
}

function status() {
  return {
    running: running ? _publicJob(running) : null,
    queued: queue.map(_publicJob),
    history,
  };
}

function size() {
  return { running: running ? 1 : 0, queued: queue.length };
}

module.exports = { enqueue, status, size, events };

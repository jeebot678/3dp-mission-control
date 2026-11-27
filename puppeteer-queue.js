// FIFO single-worker queue for the shared Chrome instance at CDP :18800.
//
// Everything that drives the shared Chrome via puppeteer.connect() —
// pirateship-browser, usps-pickup-browser, packing-slip-printer — must
// route through here. Concurrent drivers race for page state (clicks,
// navigations, dialog dismissals) and silently corrupt each other.
//
// Bambu Connect has its own queue (bambu-connect-queue.js) because it
// talks to a separate Electron app over a pipe transport, not the shared
// Chrome. Don't merge them — different process, different failure modes.
//
// In-memory only. A crash mid-job loses the in-flight work and the
// caller's promise rejects. Acceptable: every queued op is short
// (seconds to a minute) and the caller can retry.

let running = null;
const queue = [];

function size() {
  return { running: running ? 1 : 0, queued: queue.length };
}

// Wrap a Puppeteer-driving function so it runs serially against the
// shared Chrome. Resolves with fn's return value; rejects if fn throws.
// `label` is for log lines only.
function enqueue({ label, fn }) {
  if (typeof fn !== 'function') throw new Error('puppeteer-queue.enqueue: fn required');
  return new Promise((resolve, reject) => {
    queue.push({ label: label || 'puppeteer-job', fn, resolve, reject });
    setImmediate(drain);
  });
}

async function drain() {
  if (running) return;
  const job = queue.shift();
  if (!job) return;
  running = job;
  try {
    const result = await job.fn();
    job.resolve(result);
  } catch (e) {
    job.reject(e);
  } finally {
    running = null;
    setImmediate(drain);
  }
}

module.exports = { enqueue, size };

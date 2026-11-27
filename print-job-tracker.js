// Print job tracker.
//
// When the user clicks Print in the modal, the server registers a job here
// carrying the (orderId, itemIndex, partId, count) credits that should land
// when the printer reports FINISH. We correlate to the physical printer by
// (printerName, normalized subtask_name), which lan-printer.js broadcasts on
// its 'status' event stream.
//
// Persistence lives in data/state.json under state.printJobs so a restart
// mid-print doesn't drop pending credits.

const fs = require('fs');
const path = require('path');
const spareParts = require('./spare-parts-stock');

const DATA_DIR = process.env.PRINTGEEK_DATA_DIR || path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

// Bambu gcode_state vocabulary we care about. PREPARE/RUNNING mean "in flight",
// FINISH is the happy terminal, FAILED is the unhappy one. Everything else
// (IDLE before a RUNNING sighting, PAUSE, etc.) is ambiguous — we only act on
// clear terminal transitions.
const RUNNING_STATES = new Set(['PREPARE', 'RUNNING', 'SLICING', 'PAUSE']);
const FINISH_STATES = new Set(['FINISH', 'FINISHED']);
const FAILED_STATES = new Set(['FAILED', 'ERROR']);

let lanPrinter = null;
let bambuCloudStatus = null;
let logFn = (...a) => console.log('[print-job-tracker]', ...a);

// Subtask normalization. Bambu's MQTT escapes bracket characters in the
// subtask_name it reports back: a file named "Foo[Sliced][Plate1].gcode.3mf"
// becomes "Foo_Sliced__Plate1_" on the wire (each `[X]` → `_X_`). The
// dashboard registers jobs using the dashboard's view of the filename
// (brackets intact), so we have to apply the same escaping on both ends
// before comparing. Idempotent — already-escaped names pass through
// unchanged.
function normalizeSubtask(name) {
  if (!name) return '';
  return String(name)
    .replace(/\.gcode\.3mf$/i, '')
    .replace(/\.3mf$/i, '')
    .replace(/\[/g, '_')
    .replace(/\]/g, '_')
    .trim();
}

// Printer-name normalization. The same physical printer is referenced under
// multiple names across the system: cloud display name with spaces
// ("P1S - 2"), LAN config name ("P1S-2"), and now ATL-/WI- prefixed names
// after the 2026-05-11 roster rename ("SITE-P1S-2"). Historical printJobs
// were registered under the OLD names but the events now arrive under the
// NEW ones. Strict equality on j.printerName === evt.printerName broke
// every match. Normalizing through a common form (lowercase, no site
// prefix, no spaces/dashes) sidesteps the whole mess.
function normalizePrinterName(name) {
  if (!name) return '';
  return String(name).toLowerCase()
    .replace(/^(atl|wi)-/, '')
    .replace(/[\s_-]+/g, '');
}

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function persistState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function ensurePrintJobs(state) {
  if (!Array.isArray(state.printJobs)) state.printJobs = [];
  return state.printJobs;
}

function findOrderItem(state, orderId, itemIndex) {
  for (const platform of ['etsy', 'ebay', 'medusa']) {
    const orders = state.orders?.[platform] || [];
    const order = orders.find(o => o.id === orderId);
    if (order) {
      const item = order.items?.[itemIndex];
      return { order, item, platform };
    }
  }
  return { order: null, item: null, platform: null };
}

function ensurePartsProgress(item) {
  if (!item.partsProgress || typeof item.partsProgress !== 'object') {
    item.partsProgress = {};
  }
  return item.partsProgress;
}

function ensurePartRow(partsProgress, partId, needed) {
  if (!partsProgress[partId] || typeof partsProgress[partId] !== 'object') {
    partsProgress[partId] = { needed: needed || 0, printing: 0, printed: 0 };
  } else {
    // Only raise `needed` — never lower it automatically; users may edit BOMs
    // but we shouldn't retroactively erase progress.
    if (needed && partsProgress[partId].needed < needed) {
      partsProgress[partId].needed = needed;
    }
    if (typeof partsProgress[partId].printing !== 'number') partsProgress[partId].printing = 0;
    if (typeof partsProgress[partId].printed !== 'number') partsProgress[partId].printed = 0;
  }
  return partsProgress[partId];
}

// Find an active (pending or running) tracker job that would duplicate the
// caller's intended send. Used by /api/send-to-printer to deduplicate
// double-clicks and quick retries — without this, two near-simultaneous
// POSTs both fire BC click-throughs and both register tracker jobs that
// later double-credit on FINISH.
//
// "Duplicate" means: same physical printer (via normalized name), same
// file (via normalized subtask name), same plate number, AND the same
// (orderId, itemIndex) credit context. Reprint mode skips dedup because
// reprints intentionally have null orderId — they're operator-driven
// hardware replacements where double-firing is its own problem.
function findActiveDuplicate({ printerName, fileName, plate, orderId, itemIndex }) {
  if (!orderId || itemIndex == null) return null;  // no credit context, no dedup
  const state = loadState();
  if (!state) return null;
  const wantPrinter = normalizePrinterName(printerName);
  const wantSubtask = normalizeSubtask(fileName);
  const wantPlate = Number(plate) || 1;
  for (const j of (state.printJobs || [])) {
    if (j.status !== 'pending' && j.status !== 'running') continue;
    if (normalizePrinterName(j.printerName) !== wantPrinter) continue;
    if (normalizeSubtask(j.subtaskName) !== wantSubtask) continue;
    if ((Number(j.plate) || 1) !== wantPlate) continue;
    const c = (j.credits || []).find((c) => c.orderId === orderId && c.itemIndex === itemIndex);
    if (c) return j;
  }
  return null;
}

// Seed partsProgress.needed from a BOM snapshot × item.quantity. Safe to call
// repeatedly — only ever raises needed, never wipes printed.
function initPartsProgress(orderId, itemIndex, bom, itemQty) {
  const state = loadState();
  if (!state) return null;
  const { item } = findOrderItem(state, orderId, itemIndex);
  if (!item) return null;
  const progress = ensurePartsProgress(item);
  const qty = Number(itemQty || item.quantity || 1) || 1;
  for (const p of (bom || [])) {
    if (!p?.part_id) continue;
    const per = Number(p.quantity || 1) || 1;
    ensurePartRow(progress, p.part_id, per * qty);
  }
  persistState(state);
  return progress;
}

function register({ printerName, fileName, plate, credits, startedAt }) {
  if (!printerName || !fileName) throw new Error('printerName + fileName required');
  const state = loadState();
  if (!state) throw new Error('state.json unavailable');
  const jobs = ensurePrintJobs(state);

  const job = {
    id: `pj_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    printerName,
    fileName,
    subtaskName: normalizeSubtask(fileName),
    plate: Number(plate) || 1,
    credits: (credits || []).map(c => ({
      orderId: c.orderId,
      itemIndex: c.itemIndex,
      parts: (c.parts || []).map(p => ({ partId: p.partId, count: Number(p.count) || 0 })),
    })),
    status: 'pending',
    seenRunning: false,
    startedAt: startedAt || Date.now(),
    finishedAt: null,
  };

  // Reserve the units on each item's partsProgress.printing so the UI can
  // immediately render "printing" pills without waiting for MQTT RUNNING.
  for (const credit of job.credits) {
    const { item } = findOrderItem(state, credit.orderId, credit.itemIndex);
    if (!item) continue;
    const progress = ensurePartsProgress(item);
    for (const p of credit.parts) {
      const row = ensurePartRow(progress, p.partId, 0);
      row.printing += p.count;
    }
  }

  jobs.push(job);
  persistState(state);
  logFn(`registered ${job.id} → ${printerName} subtask="${job.subtaskName}" credits=${job.credits.length}`);
  return job;
}

// Pull metadata for a partId out of the item's cached printJob. Used when
// overflow from a bulk plate lands in spare-parts stock — we prefer the
// catalog-resolved name/color/material over bare partId labels.
function partMetaFromItem(item, partId) {
  const parts = item?.printJob?.parts || [];
  const row = parts.find(p => p.part_id === partId);
  if (!row) return { name: partId, color: null, material: null };
  let color = row.color || null;
  // 'multi:["Red","Yellow"]' collapses to a joined label for display.
  if (color && color.startsWith('multi:')) {
    try { color = JSON.parse(color.slice(6)).join(' / '); } catch {}
  }
  return {
    name: row.name || partId,
    color,
    material: row.material || null,
  };
}

// Move a job from running → awaiting-confirmation WITHOUT applying credit.
// partsProgress.printing stays as-is so the UI can still show "awaiting" pills
// distinct from "needed". The user then confirms via confirmJob().
function transitionToAwaiting(job) {
  if (job.status === 'succeeded' || job.status === 'failed') return false;
  if (job.status === 'awaiting-confirmation') return false;
  job.status = 'awaiting-confirmation';
  job.awaitingSince = Date.now();
  return true;
}

// Roll order.printStatus + order.printedItems forward when a credit lands.
// Mirrors server.js's promoteOrderStatus but kept module-local so the tracker
// stays free of cross-module wiring (the next /api/orders/print-status hit or
// sync reconciles ledger rows). Promotion only flows new → in-progress →
// printed; shipped/cancelled orders are left alone.
function promoteOrderStatusInPlace(order) {
  if (!order) return;
  if (order.printStatus === 'shipped' || order.printStatus === 'cancelled') return;
  if (!Array.isArray(order.printedItems)) order.printedItems = [];
  const items = order.items || [];

  for (let i = 0; i < items.length; i++) {
    const pp = items[i]?.partsProgress || {};
    const rows = Object.values(pp);
    const allDone = rows.length > 0 && rows.every(r => {
      const needed = Number(r?.needed) || 0;
      const printed = Number(r?.printed) || 0;
      return needed > 0 && printed >= needed;
    });
    if (allDone && !order.printedItems.includes(i)) {
      order.printedItems.push(i);
    }
  }
  order.printedItems.sort((a, b) => a - b);

  const anyActivity = items.some(it => {
    const pp = it?.partsProgress || {};
    return Object.values(pp).some(r =>
      (Number(r?.printed) || 0) > 0 || (Number(r?.printing) || 0) > 0
    );
  });
  if (anyActivity && (!order.printStatus || order.printStatus === 'new')) {
    order.printStatus = 'in-progress';
    order.updatedAt = new Date().toISOString();
  }
  if (items.length > 0
      && order.printedItems.length >= items.length
      && order.printStatus !== 'printed') {
    order.printStatus = 'printed';
    order.updatedAt = new Date().toISOString();
  }
}

// Apply a confirmation outcome. 'succeeded' credits printed counts (capped at
// needed) and ships overflow to spare-parts stock. 'failed' just decrements
// printing without crediting anything. Either way, printing is cleared.
// 'printer-failed' is the automatic FAILED variant — same math as failed.
function applyOutcome(state, job, outcome) {
  if (job.status === 'succeeded' || job.status === 'failed') return false;
  job.status = outcome === 'printer-failed' ? 'failed' : outcome;
  job.finishedAt = Date.now();
  try {
    const telemetry = require('./telemetry');
    telemetry.logJobResolved(job.id, job.status, job.finishedAt);
  } catch (e) {
    logFn(`telemetry logJobResolved failed: ${e.message}`);
  }
  const touchedOrders = new Set();
  for (const credit of job.credits) {
    const { order, item } = findOrderItem(state, credit.orderId, credit.itemIndex);
    if (!item) continue;
    if (order) touchedOrders.add(order);
    const progress = ensurePartsProgress(item);
    for (const p of credit.parts) {
      const row = ensurePartRow(progress, p.partId, 0);
      row.printing = Math.max(0, row.printing - p.count);
      if (outcome !== 'succeeded') continue;
      // Cap printed at needed so the item's "done" line is exact. Everything
      // beyond the item's need is overflow that goes to spare-parts stock
      // (in-place mutation; caller persists the shared state below).
      const room = Math.max(0, (Number(row.needed) || 0) - (Number(row.printed) || 0));
      const toItem = Math.min(p.count, room);
      const overflow = p.count - toItem;
      if (toItem > 0) row.printed += toItem;
      if (overflow > 0) {
        const meta = partMetaFromItem(item, p.partId);
        spareParts.addStockInPlace(state, p.partId, overflow, meta, {
          jobId: job.id,
          printerName: job.printerName,
          plate: job.plate,
          orderId: credit.orderId,
          itemIndex: credit.itemIndex,
        });
      }
    }
  }
  // Once credits have landed, roll printStatus + printedItems forward so the
  // board's tab membership stays in sync with parts progress without waiting
  // for an explicit /api/orders/print-status call.
  for (const order of touchedOrders) promoteOrderStatusInPlace(order);
  return true;
}

// Handle a status transition from lan-printer OR bambu-cloud-status.
// Both emitters use the same payload shape so we treat them identically.
function handleStatus(evt) {
  const { printerName, gcodeState, prevGcodeState, subtaskName, prevSubtaskName } = evt;
  const state = loadState();
  if (!state) return;
  const jobs = ensurePrintJobs(state);

  // Match via normalized forms so the same physical printer is recognized
  // regardless of which name the job was registered under (P1S-2,
  // "P1S - 2", "SITE-P1S-2" all collapse to "p1s2"). Same idea for subtask
  // — re-normalize stored values on read to absorb Bambu's MQTT bracket
  // escaping retroactively.
  const evtPrinter = normalizePrinterName(printerName);
  const evtSubtaskNew = normalizeSubtask(subtaskName);
  const evtSubtaskPrev = normalizeSubtask(prevSubtaskName);
  const candidates = jobs.filter(j => {
    if (j.status !== 'pending' && j.status !== 'running') return false;
    if (normalizePrinterName(j.printerName) !== evtPrinter) return false;
    const storedSubtask = normalizeSubtask(j.subtaskName);
    return storedSubtask === evtSubtaskNew || storedSubtask === evtSubtaskPrev;
  });
  if (candidates.length === 0) return;

  // Process only the NEWEST candidate. Belt-and-suspenders against the
  // server-side dedup at /api/send-to-printer — if a duplicate ever
  // slipped through (race, manual API call, etc.), crediting all matches
  // in the loop would multiply printed counts. We resolve only the
  // youngest pending/running job; older duplicates stay pending forever
  // and the operator can clean them up via cancelJob if surfaced.
  candidates.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  if (candidates.length > 1) {
    logFn(`handleStatus: ${candidates.length} candidate jobs for ${printerName} subtask=${evtSubtaskNew}; resolving only newest ${candidates[0].id}, leaving older ${candidates.slice(1).map(j => j.id).join(',')} stranded`);
  }
  const winners = [candidates[0]];

  let mutated = false;
  for (const job of winners) {
    // Promote pending → running the first time we see a RUNNING-ish state.
    if (job.status === 'pending' && RUNNING_STATES.has(gcodeState)) {
      job.status = 'running';
      job.seenRunning = true;
      mutated = true;
      logFn(`${job.id}: running on ${printerName}`);
    }
    // FINISH: auto-credit as succeeded. The printer's gcode_state is the
    // authoritative signal — if the operator observes a physical quality
    // failure (warp, adhesion, stringing) after the fact, they can still
    // POST /api/print-jobs/:id/confirm with outcome=failed manually to
    // back out the credit. We removed the "Did this print succeed?" banner
    // because the human-in-the-loop step was adding friction with no
    // detection value the printer doesn't already provide.
    const storedSubtask = normalizeSubtask(job.subtaskName);
    if (FINISH_STATES.has(gcodeState) && (storedSubtask === evtSubtaskNew || job.seenRunning)) {
      if (applyOutcome(state, job, 'succeeded')) {
        mutated = true;
        logFn(`${job.id}: FINISH — auto-credited as succeeded`);
      }
    } else if (FAILED_STATES.has(gcodeState)) {
      // Printer-reported FAILED is authoritative — no need to ask.
      if (applyOutcome(state, job, 'printer-failed')) {
        mutated = true;
        logFn(`${job.id}: FAILED (printer-reported)`);
      }
    }
  }

  if (mutated) persistState(state);
}

// Active = anything not yet terminal. Includes awaiting-confirmation so the
// orders UI can render the confirm prompt for the corresponding item.
function getActiveJobs() {
  const state = loadState();
  if (!state) return [];
  return (state.printJobs || []).filter(j =>
    j.status === 'pending' || j.status === 'running' || j.status === 'awaiting-confirmation'
  );
}

function getAllJobs() {
  const state = loadState();
  if (!state) return [];
  return state.printJobs || [];
}

// User-driven confirmation. 'succeeded' credits partsProgress + inventory;
// 'failed' clears printing without crediting. Also usable to manually resolve
// jobs the printer never reached a clean terminal state on (pause + remove,
// lost connection, etc.).
function confirmJob(jobId, outcome) {
  if (outcome !== 'succeeded' && outcome !== 'failed') {
    throw new Error(`invalid outcome ${outcome}`);
  }
  const state = loadState();
  if (!state) return null;
  const job = (state.printJobs || []).find(j => j.id === jobId);
  if (!job) return null;
  if (applyOutcome(state, job, outcome)) persistState(state);
  return job;
}

// Sweep pending/running jobs older than the staleness window and mark them
// 'failed' so they stop occupying partsProgress.printing reservations.
// Runs at tracker init (daemon startup). The 6-hour window is generous —
// the longest real print on this farm is ~12h for big lifesize parts —
// so it only catches truly orphaned jobs: ones where the daemon was killed
// mid-flow, or BC never saw FINISH because the printer was offline. The
// operator can always manually re-fire if a real long-running job got
// caught in the net.
const STALE_AGE_MS = 6 * 60 * 60 * 1000;

function sweepStaleJobs() {
  const state = loadState();
  if (!state) return 0;
  const jobs = state.printJobs || [];
  const now = Date.now();
  let swept = 0;
  for (const j of jobs) {
    if (j.status !== 'pending' && j.status !== 'running') continue;
    const startedAt = j.startedAt || 0;
    if (now - startedAt < STALE_AGE_MS) continue;
    // Use applyOutcome so partsProgress.printing reservations get cleared
    // and the order's printStatus doesn't get stuck in-progress forever.
    // 'failed' outcome doesn't credit printed counts — just releases the
    // reservation.
    if (applyOutcome(state, j, 'failed')) {
      swept++;
      j.stalenessSweepedAt = new Date().toISOString();
      logFn(`stale-sweep: ${j.id} (status=${j.status}, age=${Math.round((now - startedAt) / 3600000)}h) on ${j.printerName} → failed`);
    }
  }
  if (swept > 0) persistState(state);
  return swept;
}

function initialize(opts = {}) {
  lanPrinter = opts.lanPrinter || null;
  bambuCloudStatus = opts.bambuCloudStatus || null;
  if (opts.log) logFn = opts.log;
  let sources = 0;
  if (lanPrinter?.events) {
    lanPrinter.events.on('status', (evt) => {
      try { handleStatus(evt); } catch (e) { logFn('handleStatus(lan) error:', e.message); }
    });
    sources++;
  }
  if (bambuCloudStatus?.events) {
    // Cloud is the authoritative source post-roster-rename because most
    // P1S units are LAN-MQTT-unreachable through the Pi proxy right now.
    // Subscribing to both is safe — handleStatus is idempotent against
    // duplicate transitions (matches by event delta, not absolute state).
    bambuCloudStatus.events.on('status', (evt) => {
      try { handleStatus(evt); } catch (e) { logFn('handleStatus(cloud) error:', e.message); }
    });
    sources++;
  }
  if (sources === 0) {
    logFn('no event sources — tracker runs in registration-only mode');
  } else {
    logFn(`subscribed to ${sources} event source(s) (lan=${!!lanPrinter?.events}, cloud=${!!bambuCloudStatus?.events})`);
  }

  // One-shot stale-job sweep on startup. If the daemon was killed mid-send
  // (last send registered a job but BC didn't get to start the print, or
  // got to start but we never received FINISH), the job sits as pending or
  // running with stale partsProgress.printing reservations. 6h is the
  // upper bound for any normal print; anything older is reliably broken.
  try {
    const n = sweepStaleJobs();
    if (n > 0) logFn(`stale-sweep on startup: ${n} job(s) released`);
  } catch (e) {
    logFn(`stale-sweep failed: ${e.message}`);
  }
}

module.exports = {
  initialize,
  register,
  findActiveDuplicate,
  initPartsProgress,
  confirmJob,
  getActiveJobs,
  getAllJobs,
};

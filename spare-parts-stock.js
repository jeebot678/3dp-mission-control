// Spare parts stock.
//
// Bulk plates routinely print more copies of a part than a single order needs
// (e.g., 3× Portal Cube Body on a plate when the order only needs 1). Those
// extras land here, keyed by catalog part_id, so the next order that calls
// for the same part can pre-credit from stock instead of re-printing.
//
// Storage lives in data/state.json under state.sparePartsStock. Every
// mutation writes through so a restart never loses inventory.

const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.PRINTGEEK_DATA_DIR || path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

const HISTORY_CAP = 50;  // keep a short audit trail per part; older entries evict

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

function ensureStock(state) {
  if (!state.sparePartsStock || typeof state.sparePartsStock !== 'object') {
    state.sparePartsStock = {};
  }
  return state.sparePartsStock;
}

function ensurePartRow(stock, partId, meta) {
  if (!stock[partId]) {
    stock[partId] = {
      count: 0,
      name: meta?.name || partId,
      color: meta?.color || null,
      material: meta?.material || null,
      firstStockedAt: null,
      updatedAt: null,
      history: [],
    };
  } else {
    // Fill in missing metadata as we learn it from fresh credits.
    if (meta?.name && !stock[partId].name) stock[partId].name = meta.name;
    if (meta?.color && !stock[partId].color) stock[partId].color = meta.color;
    if (meta?.material && !stock[partId].material) stock[partId].material = meta.material;
  }
  return stock[partId];
}

function pushHistory(row, delta, reason, extras) {
  row.history.push({
    ts: Date.now(),
    delta,
    reason,
    ...(extras || {}),
  });
  if (row.history.length > HISTORY_CAP) {
    row.history.splice(0, row.history.length - HISTORY_CAP);
  }
}

// Add units of a part to stock. Called from print-job-tracker when a plate
// prints more of a part than the credited item needed. Standalone — loads
// and persists state.json. Use addStockInPlace when the caller is already
// holding an in-memory state object it plans to write.
function addStock(partId, count, meta, source) {
  if (!partId || !count || count <= 0) return null;
  const state = loadState();
  if (!state) return null;
  const row = addStockInPlace(state, partId, count, meta, source);
  persistState(state);
  return row;
}

// Mutates the passed state — no file I/O. The caller is responsible for
// persisting. Used when we're in the middle of another mutation cycle (the
// tracker's resolveJob) and a load/persist pair here would get overwritten
// by the caller's own persistState.
function addStockInPlace(state, partId, count, meta, source) {
  if (!partId || !count || count <= 0) return null;
  const stock = ensureStock(state);
  const row = ensurePartRow(stock, partId, meta);
  const now = Date.now();
  row.count += count;
  if (!row.firstStockedAt) row.firstStockedAt = now;
  row.updatedAt = now;
  pushHistory(row, +count, 'overflow', source || {});
  return row;
}

// Consume up to `count` units of a part from stock. Returns the amount
// actually consumed (may be less than requested if stock is lower).
function consumeStock(partId, count, reason, source) {
  if (!partId || !count || count <= 0) return 0;
  const state = loadState();
  if (!state) return 0;
  const take = consumeStockInPlace(state, partId, count, reason, source);
  if (take > 0) persistState(state);
  return take;
}

function consumeStockInPlace(state, partId, count, reason, source) {
  if (!partId || !count || count <= 0) return 0;
  const stock = ensureStock(state);
  const row = stock[partId];
  if (!row || row.count <= 0) return 0;
  const take = Math.min(row.count, count);
  row.count -= take;
  row.updatedAt = Date.now();
  pushHistory(row, -take, reason || 'consumed', source || {});
  return take;
}

function getStock(partId) {
  const state = loadState();
  if (!state) return null;
  return state.sparePartsStock?.[partId] || null;
}

function getAll() {
  const state = loadState();
  if (!state) return [];
  const stock = state.sparePartsStock || {};
  return Object.entries(stock).map(([partId, row]) => ({
    partId,
    count: row.count || 0,
    name: row.name || partId,
    color: row.color || null,
    material: row.material || null,
    firstStockedAt: row.firstStockedAt || null,
    updatedAt: row.updatedAt || null,
  })).sort((a, b) => a.name.localeCompare(b.name));
}

// Apply a signed delta (positive adds, negative consumes). Stock never goes
// below zero — a negative delta larger than current count consumes what's
// there and stops. Returns the updated row, or null if the part doesn't
// exist and the delta is zero/negative.
function adjustStock(partId, delta, reason, source) {
  if (!partId || !Number.isFinite(delta) || delta === 0) return null;
  const state = loadState();
  if (!state) return null;
  const stock = ensureStock(state);
  if (delta > 0) {
    const row = ensurePartRow(stock, partId, {});
    const now = Date.now();
    row.count += delta;
    if (!row.firstStockedAt) row.firstStockedAt = now;
    row.updatedAt = now;
    pushHistory(row, +delta, reason || 'manual-add', source || {});
    persistState(state);
    return row;
  }
  const row = stock[partId];
  if (!row) return null;
  const take = Math.min(row.count, -delta);
  if (take > 0) {
    row.count -= take;
    row.updatedAt = Date.now();
    pushHistory(row, -take, reason || 'manual-remove', source || {});
    persistState(state);
  }
  return row;
}

// Overwrite name/color/material (undefined keys are ignored). Logs a history
// entry listing which fields changed. Returns the row, or null if not found.
function updateMeta(partId, meta) {
  if (!partId || !meta) return null;
  const state = loadState();
  if (!state) return null;
  const stock = ensureStock(state);
  const row = stock[partId];
  if (!row) return null;
  const changes = {};
  for (const k of ['name', 'color', 'material']) {
    if (meta[k] === undefined) continue;
    const next = meta[k] === '' ? null : meta[k];
    if (next !== row[k]) {
      changes[k] = { from: row[k] || null, to: next };
      row[k] = next;
    }
  }
  if (Object.keys(changes).length === 0) return row;
  row.updatedAt = Date.now();
  pushHistory(row, 0, 'meta-update', { changes });
  persistState(state);
  return row;
}

// Remove the row entirely — used by the UI's Delete action.
function deletePart(partId) {
  if (!partId) return null;
  const state = loadState();
  if (!state) return null;
  const stock = ensureStock(state);
  const row = stock[partId];
  if (!row) return null;
  delete stock[partId];
  persistState(state);
  return { partId, ...row };
}

module.exports = {
  addStock,
  addStockInPlace,
  consumeStock,
  consumeStockInPlace,
  getStock,
  getAll,
  adjustStock,
  updateMeta,
  deletePart,
};

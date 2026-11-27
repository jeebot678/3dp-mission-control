/**
 * Send to Printer Modal
 *
 * SKU-driven: walks the catalog → BOM → 3MF plates and ranks available
 * printers by AMS color coverage. Reuses window.printersData (kept fresh
 * by printers.js polling) instead of pinging the relay each open.
 */

let sendToPrinterData = {
  sku: '',
  productTitle: '',
  product: null,
  parts: [],
  relatedParts: {},
  plates: [],
  fileName: '',
  // Order context — carries through to the send payload so the tracker knows
  // who to credit when the printer reports FINISH. null when modal was opened
  // outside the order context (e.g., directly from a product page).
  orderId: null,
  itemIndex: null,
  itemQty: 1,
  partsProgress: {},  // { partId: { needed, printing, printed } }
  // Reprint mode: opened from the Printed tab to send a fresh copy of a part
  // already credited as done. Suppresses the post-send "in-progress" flip,
  // skips credit context (no overflow into spare-parts), and hides the
  // "Mark Printed" controls (they'd be no-ops on already-done parts).
  reprintMode: false,
};

let selectedPlate = null;
let selectedPrinter = null;
let selectedPartCode = null;  // part_id of the BOM part the user clicked
// Selected AMS slots, keyed by "printerName:unit:slot". Cleared when the
// chosen printer changes — slots only make sense within one printer.
let selectedSlots = new Set();

// Multi-item queue for the modal. Populated when the bulk "Send to Printer"
// button on the orders board fires; the user steps through each item and
// fires a real print for each (or skips it). queueIndex < 0 means the modal
// is in single-item mode (opened ad-hoc from a card / inline panel) and the
// queue widget stays hidden.
//   queue:   [{ orderId, itemIndex, sku, productTitle, started }]
//   started: true once a plate has actually been sent for this entry. The
//            first send is what flips the item into 'in-progress' on the
//            board — see executeSendToPrinter().
let modalQueue = [];
let queueIndex = -1;

// ---------- Color matching ----------
// Source of truth for colors is the `parts_list` filament inventory. A part's
// stored color name maps 1:1 to a filament's `color` column; we look up the
// associated `hex` and use it directly. No fuzzy matching — only colors we
// actually stock can be referenced.
let filamentByName = null;   // lowercased color name → hex (e.g. "red" → "#FF0000")
let filamentByHex  = null;   // normalized hex (lowercase, no '#') → color name
let filamentLoadingPromise = null;

async function loadFilamentColors() {
  if (filamentByName) return;
  if (filamentLoadingPromise) return filamentLoadingPromise;
  filamentLoadingPromise = (async () => {
    try {
      const res = await fetch('/api/catalog/parts_list');
      const data = await res.json();
      const rows = (data.rows || []).filter(r => r.category === '3d_filament' && r.color && r.hex);
      filamentByName = new Map();
      filamentByHex = new Map();
      for (const r of rows) {
        const name = r.color.toLowerCase().trim();
        const hex = r.hex.replace('#', '').toLowerCase();
        if (!filamentByName.has(name)) filamentByName.set(name, '#' + hex);
        if (!filamentByHex.has(hex)) filamentByHex.set(hex, r.color);
      }
    } catch (e) {
      console.error('Failed to load filament colors:', e);
      filamentByName = new Map();
      filamentByHex = new Map();
    }
  })();
  return filamentLoadingPromise;
}

function paletteHex(name) {
  const key = (name || '').toLowerCase().trim();
  if (!filamentByName) return '#444';
  return filamentByName.get(key) || '#444';
}

function nearestPaletteName(hex) {
  if (!filamentByHex || !hex) return null;
  return filamentByHex.get(hex.replace('#', '').toLowerCase().slice(0, 6)) || null;
}

function hexToRgb(hex) {
  if (!hex) return null;
  const h = hex.replace('#', '').slice(0, 6);
  if (h.length < 6) return null;
  const n = parseInt(h, 16);
  if (Number.isNaN(n)) return null;
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

function colorDistance(hexA, hexB) {
  const a = hexToRgb(hexA), b = hexToRgb(hexB);
  if (!a || !b) return Infinity;
  return (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;
}

// A color is "gray-ish" when R, G, and B are close to each other, regardless
// of overall brightness. Black, white, and every gray in between qualify.
function isGrayish(hex) {
  const rgb = hexToRgb(hex);
  if (!rgb) return false;
  return Math.max(...rgb) - Math.min(...rgb) < 20;
}

// Hue (0–360°) of an RGB triple. Saturation is returned alongside so callers
// can decide whether the hue is meaningful (fully desaturated colors — grays
// — have an undefined hue).
function rgbToHueSat(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0));
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return { h: h * 60, s, l };
}

// Returns true when two colors are close enough that the user shouldn't be
// warned about the pairing. Extends the gray-matches-gray idea to all hues:
// any two shades of the same hue match (red↔pink, light-blue↔blue, etc.).
// A wrong-hue pairing (red↔green) still flags. A gray paired with a saturated
// color also flags — those are genuinely wrong.
function colorsMatchWellEnough(hexA, hexB) {
  const rgbA = hexToRgb(hexA), rgbB = hexToRgb(hexB);
  if (!rgbA || !rgbB) return false;
  const grayA = isGrayish(hexA), grayB = isGrayish(hexB);
  if (grayA && grayB) return true;           // any gray ↔ any gray
  if (grayA !== grayB) return false;         // gray ↔ saturated = real mismatch
  const { h: hA } = rgbToHueSat(...rgbA);
  const { h: hB } = rgbToHueSat(...rgbB);
  // Circular hue distance (0–180°). 40° tolerates shade/saturation shifts
  // within a single color family (red/pink, blue/cyan) but rejects hue jumps
  // (red→orange is ~60°, red→green is ~120°).
  const dh = Math.min(Math.abs(hA - hB), 360 - Math.abs(hA - hB));
  return dh < 40;
}

// Produce a single CSS background that slices a swatch diagonally into one
// segment per color. One color → solid; many → equal diagonal stripes.
function multiColorBackground(colorNames) {
  if (!colorNames || colorNames.length === 0) return '#444';
  if (colorNames.length === 1) return paletteHex(colorNames[0]);
  const hexes = colorNames.map(paletteHex);
  const step = 100 / hexes.length;
  const stops = [];
  hexes.forEach((hex, i) => {
    const start = (i * step).toFixed(2);
    const end = ((i + 1) * step).toFixed(2);
    stops.push(`${hex} ${start}%`, `${hex} ${end}%`);
  });
  return `linear-gradient(135deg, ${stops.join(', ')})`;
}

// Parse a part.color value: plain string, or "multi:[\"A\",\"B\"]" → array of names
function partColors(part) {
  const c = part.color;
  if (!c) return [];
  if (c.startsWith('multi:')) {
    try { return JSON.parse(c.slice(6)); } catch { return []; }
  }
  return [c];
}

// ---------- Printer state ----------
function getPrinters() {
  return Array.isArray(window.printersData) ? window.printersData : [];
}

function getPrinterByName(name) {
  return getPrinters().find(p => p.name === name) || null;
}

function printerSlotColors(printer) {
  const trays = printer?.ams?.ams?.flatMap(u => u.tray || []) || [];
  return trays
    .filter(t => t.tray_type && t.tray_color)
    .map(t => ({ name: nearestPaletteName(t.tray_color), hex: '#' + t.tray_color.slice(0,6), type: t.tray_type }));
}

// Flatten a printer's AMS into tray rows with stable keys. Includes empty
// slots so the UI can still render them, but they won't be eligible for
// filament matching (no hex).
function getPrinterTrays(printer) {
  if (!printer?.ams?.ams) return [];
  return printer.ams.ams.flatMap((unit, ai) =>
    (unit.tray || []).map((t, ti) => ({
      unit: ai,
      slot: ti,
      key: `${printer.name}:${ai}:${ti}`,
      hex: t.tray_color ? '#' + t.tray_color.slice(0, 6) : null,
      name: t.tray_color ? nearestPaletteName(t.tray_color) : null,
      type: t.tray_type || '',
      empty: !t.tray_type,
    }))
  );
}

function isIdle(p) {
  return p.connected && ['IDLE', 'FINISH', 'FAILED'].includes(p.gcode_state);
}

// ---------- Filament → AMS slot matching ----------
// Return the filaments used on the currently selected plate, sorted by id.
function getSelectedPlateFilaments() {
  if (!selectedPlate) return [];
  const plate = sendToPrinterData.plates.find(p => p.number === selectedPlate);
  return (plate?.filaments || []).slice().sort((a, b) => a.id - b.id);
}

// Count of distinct (color, material) pairs in a filament list. This caps the
// number of AMS slots a user can select — slotting more than this buys nothing
// since duplicate filaments share a single source tray.
function uniqueFilamentKeys(filaments) {
  const seen = new Set();
  for (const f of filaments || []) {
    seen.add(`${(f.color || '').toLowerCase()}|${(f.type || '').toLowerCase()}`);
  }
  return seen;
}
function uniqueFilamentCount(filaments) {
  return uniqueFilamentKeys(filaments).size;
}
function maxSelectableSlotsForSelectedPlate() {
  return uniqueFilamentCount(getSelectedPlateFilaments());
}

// Greedy color-distance match: first assign each unique (color, type) to
// the closest remaining clicked slot, then expand that mapping to every
// filament. Duplicate filaments share a single source tray — which is
// what the AMS slot cap is built around.
function computeAmsMapping() {
  const filaments = getSelectedPlateFilaments();
  if (filaments.length === 0 || !selectedPrinter) return null;

  const printer = getPrinterByName(selectedPrinter);
  if (!printer) return null;
  const trays = getPrinterTrays(printer);
  const byKey = Object.fromEntries(trays.map(t => [t.key, t]));

  // Only trays the user has actually clicked on THIS printer are candidates.
  const picked = [...selectedSlots]
    .map(k => byKey[k])
    .filter(t => t && !t.empty && t.hex);

  // Bucket filaments by (color, type) — each bucket gets one tray assignment.
  const buckets = new Map();
  for (const f of filaments) {
    const k = `${(f.color || '').toLowerCase()}|${(f.type || '').toLowerCase()}`;
    if (!buckets.has(k)) buckets.set(k, { color: f.color, type: f.type, filaments: [] });
    buckets.get(k).filaments.push(f);
  }

  const available = picked.slice();
  const bucketTray = new Map();  // bucket key → { tray, distance }
  const bucketDist = new Map();
  for (const [k, b] of buckets) {
    let bestIdx = -1, bestDist = Infinity;
    for (let i = 0; i < available.length; i++) {
      const d = colorDistance(b.color, available[i].hex);
      if (d < bestDist) { bestDist = d; bestIdx = i; }
    }
    if (bestIdx >= 0) {
      bucketTray.set(k, available.splice(bestIdx, 1)[0]);
      bucketDist.set(k, bestDist);
    }
  }

  const assignments = filaments.map(f => {
    const k = `${(f.color || '').toLowerCase()}|${(f.type || '').toLowerCase()}`;
    const tray = bucketTray.get(k) || null;
    const distance = tray ? (bucketDist.get(k) ?? Infinity) : Infinity;
    return { filamentId: f.id, filamentColor: f.color, tray, distance };
  });

  return { assignments, filamentCount: filaments.length };
}

// Score a printer by how many distinct required colors it has loaded.
function rankPrinter(printer, requiredColors) {
  const slots = printerSlotColors(printer);
  const have = new Set(slots.map(s => s.name).filter(Boolean));
  const matched = [...requiredColors].filter(c => have.has(c.toLowerCase()));
  return { matched, total: requiredColors.size };
}

// ---------- Stage → human label ----------
// Stage names come from find_sliced_print_file.py via SSE. Map to short
// progress copy so the modal shows real progress instead of a static spinner.
const STAGE_LABELS = {
  drive_lookup: 'Finding print files…',
  load_sliced: 'Loading sliced 3MF…',
  load_unsliced: 'Loading model file…',
  parse_unsliced: 'Parsing plate contents…',
  parse_sliced: 'Parsing plate metadata…',
  merge: 'Finalizing print jobs…',
};

// ---------- Shared in-flight resolutions keyed by SKU + bedType ----------
// Double-clicks, or a modal reopened before the first resolve finishes,
// share a single EventSource + stage broadcaster. Cleared on finish.
// Keyed by `${sku}|${bedType}` because supertak vs textured are genuinely
// different sliced files — each gets its own resolution.
const pendingResolutions = new Map();

function streamPrintJobs(sku, onStage, bedType = 'supertak') {
  const key = `${sku}|${bedType}`;
  let pending = pendingResolutions.get(key);
  if (!pending) {
    const stageListeners = new Set();
    const broadcast = (name) => {
      for (const cb of stageListeners) { try { cb(name); } catch {} }
    };
    const promise = new Promise((resolve, reject) => {
      const url = `/api/print-jobs/${encodeURIComponent(sku)}/stream?bedType=${encodeURIComponent(bedType)}`;
      const es = new EventSource(url);
      let done = false;
      const finish = (fn, arg) => {
        if (done) return;
        done = true;
        try { es.close(); } catch {}
        pendingResolutions.delete(key);
        fn(arg);
      };
      es.addEventListener('stage', (ev) => {
        try {
          const d = JSON.parse(ev.data);
          if (d.stage) broadcast(d.stage);
        } catch {}
      });
      es.addEventListener('result', (ev) => {
        try { finish(resolve, JSON.parse(ev.data)); }
        catch (e) { finish(reject, e); }
      });
      es.addEventListener('error', (ev) => {
        // EventSource fires native 'error' events (no data) on network drops.
        // Server-sent `error` events carry a JSON payload — prefer that.
        if (ev && ev.data) {
          try {
            const d = JSON.parse(ev.data);
            finish(reject, new Error(d.message || 'Stream error'));
            return;
          } catch {}
        }
        if (es.readyState === EventSource.CLOSED) {
          finish(reject, new Error('Connection to server closed unexpectedly'));
        }
      });
      es.addEventListener('done', () => {
        if (!done) finish(reject, new Error('Stream ended without a result'));
      });
    });
    pending = { promise, stageListeners };
    pendingResolutions.set(key, pending);
  }
  if (typeof onStage === 'function') pending.stageListeners.add(onStage);
  const cleanup = () => {
    if (typeof onStage === 'function') pending.stageListeners.delete(onStage);
  };
  return pending.promise.then(
    (v) => { cleanup(); return v; },
    (e) => { cleanup(); throw e; },
  );
}

function stpEscapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// Convert a single server response (`{product, parts, file, ...}` for a
// single product, or `{bundle: true, product, components: [...]}` for a
// bundle) into one entry in sendToPrinterData.items[]. An item carries
// 1+ "units" — each unit is one concrete product to print, with its own
// BOM and sliced file. A single-product item has units.length === 1; a
// bundle item has one unit per component.
function dataToItem(data, itemIndex, orderItem) {
  const itemQty = orderItem ? (Number(orderItem.quantity) || 1) : 1;
  if (data && data.bundle) {
    return {
      itemIndex,
      orderItem: orderItem || null,
      isBundle: true,
      bundleProduct: data.product,
      units: (data.components || []).map(c => ({
        product: c.product || null,
        parts: c.parts || [],
        file: c.file || null,
        relatedParts: c.relatedParts || {},
        // Bundle qty × per-bundle component qty: this is what the operator
        // actually has to print to fulfill the line. Bonk! Full Set × 2 in
        // the order, where the bundle ships 1 of each flavor, means 2 of
        // each can.
        quantity: itemQty * (c.quantity || 1),
        error: c.error || null,
      })),
    };
  }
  return {
    itemIndex,
    orderItem: orderItem || null,
    isBundle: false,
    bundleProduct: null,
    units: [{
      product: data.product || null,
      parts: data.parts || [],
      file: data.file || null,
      relatedParts: data.relatedParts || {},
      quantity: itemQty,
      error: data.error || null,
    }],
  };
}

function applyPrintJobData(data, orderItem = null) {
  // Multi-item shape from the order-aware caller: { items: [...], activeRef? }
  // already-built. Take it as-is.
  if (data && Array.isArray(data.items)) {
    sendToPrinterData.items = data.items;
    sendToPrinterData.activeRef = data.activeRef || { itemIndex: 0, unitIndex: 0 };
    applyActiveUnitData();
    return;
  }
  // Single-API-result shape (single product or bundle). Wrap in items[]
  // so the renderer has one uniform code path. Passing orderItem lets
  // dataToItem pick up the real order quantity so per-part counts and
  // bundle component counts multiply correctly — without it, every
  // single-item open would render qty=1.
  const item = dataToItem(data, 0, orderItem);
  sendToPrinterData.items = [item];
  sendToPrinterData.activeRef = { itemIndex: 0, unitIndex: 0 };
  applyActiveUnitData();
}

// Mirror the currently-active unit's data into the fields the existing
// plate/printer/send code reads. The unit's `quantity` does NOT mirror
// here — qty applies to the parts list (rendered via dedup), not to
// the plates section. Per-unit selection state (plate, printer, slots,
// active part) is reset so switching units gets a clean canvas.
function applyActiveUnitData() {
  const ref = sendToPrinterData.activeRef || { itemIndex: 0, unitIndex: 0 };
  const unit = sendToPrinterData.items?.[ref.itemIndex]?.units?.[ref.unitIndex];
  if (!unit) return;
  sendToPrinterData.product = unit.product || null;
  sendToPrinterData.parts = unit.parts || [];
  sendToPrinterData.relatedParts = unit.relatedParts || {};
  sendToPrinterData.plates = unit.file?.plates || [];
  sendToPrinterData.fileName = unit.file?.fileName || '';
  sendToPrinterData.hasSlicedFile = unit.file?.hasSlicedFile !== false;
  sendToPrinterData.file = unit.file || null;
  sendToPrinterData.bedType = (unit.file?.bedType || 'supertak').toLowerCase();
  sendToPrinterData.availableBedTypes = Array.isArray(unit.file?.availableBedTypes)
    ? unit.file.availableBedTypes : [];
  selectedPlate = null;
  selectedPrinter = null;
  selectedPartCode = null;
  selectedSlots.clear();
}

// Set which unit drives the plates/printers section below the items list.
// No-op when the same unit is already active, so re-clicking doesn't
// reset selectedPlate by accident.
function switchActiveUnit(itemIndex, unitIndex) {
  const curr = sendToPrinterData.activeRef || {};
  if (curr.itemIndex === itemIndex && curr.unitIndex === unitIndex) return;
  sendToPrinterData.activeRef = { itemIndex, unitIndex };
  applyActiveUnitData();
  renderSendToPrinterModal();
}
window.switchActiveUnit = switchActiveUnit;

// Walk every unit across every item once and figure out:
//   totalByPart  Map(part_id → summed qty across the whole modal)
//   homeByPart   Map(part_id → { itemIndex, unitIndex } — first unit
//                that references this part, where the row will be
//                rendered to avoid duplication)
//   sharedBy     Map(part_id → [{itemIndex,unitIndex},...]) — every
//                unit that references the part. Length >1 → "shared"
//                chip on the rendered row.
function computeUnitPartIndex() {
  const totalByPart = new Map();
  const homeByPart = new Map();
  const sharedBy = new Map();
  const items = sendToPrinterData.items || [];
  items.forEach((item, ii) => {
    (item.units || []).forEach((unit, ui) => {
      const unitQty = unit.quantity || 1;
      for (const part of (unit.parts || [])) {
        const pid = part.part_id;
        if (!pid) continue;
        const addQty = (part.quantity || 1) * unitQty;
        totalByPart.set(pid, (totalByPart.get(pid) || 0) + addQty);
        if (!homeByPart.has(pid)) homeByPart.set(pid, { itemIndex: ii, unitIndex: ui });
        if (!sharedBy.has(pid)) sharedBy.set(pid, []);
        sharedBy.get(pid).push({ itemIndex: ii, unitIndex: ui });
      }
    });
  });
  return { totalByPart, homeByPart, sharedBy };
}


// Render a single part row. Factored out so both the single-product
// parts grid and each bundle component card can call it without
// duplicating the swatch/badge/mark-printed logic. `qtyOverride` lets
// the bundle code show the summed bundle total instead of the raw
// per-component quantity; `sharedCount`>1 adds a small "shared" chip.
function renderPartRow(part, opts) {
  const {
    isActive = false,
    canMarkParts = false,
    fullyPrinted = false,
    onClickJs,                 // string of JS for the onClick attr (null → not clickable)
    qtyOverride = null,        // numeric override, null = use part.quantity
    sharedCount = 1,           // >1 → render badge "shared with N more"
  } = opts || {};
  const cols = partColors(part);
  const printable = (part.category === '3d_filament' || !part.category);
  const done = printable && fullyPrinted;
  const swatch = cols.length === 0
    ? '<span class="stp-swatch stp-swatch-unknown" title="No color set">?</span>'
    : `<span class="stp-swatch" style="background:${multiColorBackground(cols)}" title="${cols.join(' + ')}"></span>`;
  const statusBadge = printable
    ? renderPartStatusBadge(part.part_id)
    : '<span class="stp-part-status stp-status-inventory" title="Not 3D-printed — pull from physical inventory">📦 inventory</span>';
  const markBtn = (printable && canMarkParts && !done)
    ? `<button class="stp-mark-printed-btn"
               onclick="event.stopPropagation(); markPartPrinted('${part.part_id}')"
               title="Mark this part as printed">✓ Mark Printed</button>`
    : '';
  const sharedBadge = sharedCount > 1
    ? `<span class="stp-part-shared" title="Also used by ${sharedCount - 1} other unit${sharedCount === 2 ? '' : 's'} in this order">↔︎ shared ×${sharedCount}</span>`
    : '';
  const qty = qtyOverride != null ? qtyOverride : part.quantity;
  const dimClass = done ? ' stp-part-done' : '';
  const nonPrintableClass = printable ? '' : ' stp-part-nonprintable';
  const cursorStyle = onClickJs ? 'cursor:pointer' : 'cursor:default';
  return `
    <div class="stp-part-row ${isActive ? 'stp-part-active' : ''}${dimClass}${nonPrintableClass}"
         ${onClickJs ? `onclick="${onClickJs}"` : ''}
         style="${cursorStyle}">
      ${swatch}
      <span class="stp-part-name">${stpEscapeHtml(part.name)}</span>
      <span class="stp-part-meta">${stpEscapeHtml((cols.join(' / ') || 'no color') + ' · ' + (part.material || 'PLA'))}</span>
      <span class="stp-part-qty">×${qty}</span>
      ${sharedBadge}
      ${statusBadge}
      ${markBtn}
    </div>
  `;
}

// Unified render path for both single items and multi-item orders. Walks
// sendToPrinterData.items[] and emits one block per item:
//   - bundle items get the bundle envelope (📦 header + bordered cards)
//   - standalone items get a plain card with no bundle decoration
//
// Cross-everything dedup: a part_id appears under exactly one unit (its
// "home" = first unit in order that references it). Other units get a
// "↔︎ shared ×N" chip explaining where it came from.
function renderItemsList() {
  const items = sendToPrinterData.items || [];
  if (items.length === 0) return '';
  const activeRef = sendToPrinterData.activeRef || { itemIndex: 0, unitIndex: 0 };
  const canMarkParts = !sendToPrinterData.reprintMode
    && !!sendToPrinterData.orderId
    && sendToPrinterData.itemIndex != null;
  const fullyPrinted = (partId) => {
    if (!partId) return false;
    const p = sendToPrinterData.partsProgress[partId];
    if (!p) return false;
    const needed = Number(p.needed) || 0;
    const printed = Number(p.printed) || 0;
    return needed > 0 && printed >= needed;
  };
  const { totalByPart, homeByPart, sharedBy } = computeUnitPartIndex();

  const renderUnitCard = (item, ii, unit, ui) => {
    const p = unit.product || {};
    const variant = [p.variant1, p.variant2].filter(Boolean).join(' · ');
    const hasError = !!unit.error;
    const isActiveUnit = activeRef.itemIndex === ii && activeRef.unitIndex === ui;
    // Active highlight only applies to units that belong to a bundle —
    // standalone units shouldn't get the bundle-style border treatment.
    const showActive = item.isBundle && isActiveUnit;

    let bodyHtml;
    if (hasError) {
      bodyHtml = `<div class="stp-unit-error">⚠ ${stpEscapeHtml(unit.error)}</div>`;
    } else {
      // Render real BOM rows. Show only parts whose "home" is this unit
      // (cross-unit dedup). Sort by color so the same color groups visually.
      const parts = (unit.parts || [])
        .filter(part => {
          const h = homeByPart.get(part.part_id);
          return h && h.itemIndex === ii && h.unitIndex === ui;
        })
        .sort((a, b) => {
          const ka = partColors(a).map(x => x.toLowerCase()).join('+');
          const kb = partColors(b).map(x => x.toLowerCase()).join('+');
          if (!ka && !kb) return 0;
          if (!ka) return 1;
          if (!kb) return -1;
          return ka.localeCompare(kb);
        });
      if (parts.length === 0) {
        bodyHtml = '<p class="stp-unit-empty">All parts shared with units above.</p>';
      } else {
        bodyHtml = parts.map(part => {
          const shared = (sharedBy.get(part.part_id) || []).length;
          return renderPartRow(part, {
            isActive: selectedPartCode === part.part_id && isActiveUnit,
            canMarkParts,
            fullyPrinted: fullyPrinted(part.part_id),
            onClickJs: `event.stopPropagation(); selectUnitPart(${ii}, ${ui}, '${part.part_id}')`,
            qtyOverride: totalByPart.get(part.part_id),
            sharedCount: shared,
          });
        }).join('');
      }
    }

    const qtyBadge = unit.quantity > 1 ? `<span class="stp-unit-card-qty">×${unit.quantity}</span>` : '';
    // Clicking a unit card (outside any part row) switches the active unit
    // so the plates/printers section below picks up its plates. For
    // standalone units this is the only way to switch active without
    // also picking a specific part.
    const cardClasses = [
      'stp-unit-card',
      item.isBundle ? 'in-bundle' : 'standalone',
      showActive ? 'active' : '',
      hasError ? 'errored' : '',
    ].filter(Boolean).join(' ');
    return `
      <div class="${cardClasses}" data-iu="${ii}-${ui}"
           onclick="switchActiveUnit(${ii}, ${ui})">
        <div class="stp-unit-card-header">
          <span class="stp-unit-card-sku">${stpEscapeHtml(p.sku || '?')}</span>
          <span class="stp-unit-card-name">${stpEscapeHtml(p.name || '?')}</span>
          ${variant ? `<span class="stp-unit-card-variant">${stpEscapeHtml(variant)}</span>` : ''}
          ${qtyBadge}
        </div>
        <div class="stp-unit-card-parts">${bodyHtml}</div>
      </div>
    `;
  };

  const blocks = items.map((item, ii) => {
    const cards = (item.units || []).map((u, ui) => renderUnitCard(item, ii, u, ui)).join('');
    if (item.isBundle) {
      const bp = item.bundleProduct || {};
      const variant = [bp.variant1, bp.variant2].filter(Boolean).join(' · ');
      return `
        <div class="stp-bundle-group">
          <div class="stp-bundle-header">
            <span class="stp-bundle-badge">📦 Bundle</span>
            <span class="stp-bundle-parent">${stpEscapeHtml(bp.sku || '?')} — ${stpEscapeHtml(bp.name || '?')}</span>
            ${variant ? `<span class="stp-bundle-parent-variant">${stpEscapeHtml(variant)}</span>` : ''}
            <span class="stp-bundle-count">${item.units.length} components</span>
          </div>
          <div class="stp-bundle-cards">${cards}</div>
        </div>
      `;
    }
    return cards;
  }).join('');

  return `<div class="stp-items-list">${blocks}</div>`;
}

// Clicking a real part row needs to (1) switch the active unit to the
// part's home unit so the plates section reflects its file, and (2)
// highlight the part for the part→plate filter.
function selectUnitPart(itemIndex, unitIndex, partCode) {
  const ref = sendToPrinterData.activeRef || {};
  if (ref.itemIndex !== itemIndex || ref.unitIndex !== unitIndex) {
    sendToPrinterData.activeRef = { itemIndex, unitIndex };
    applyActiveUnitData();
  }
  selectedPartCode = partCode;
  renderSendToPrinterModal();
  // Auto-pick the part's default_plate if it has one (mirrors the
  // single-product selectPartForPrinting behavior).
  const partObj = sendToPrinterData.parts.find(p => p.part_id === partCode);
  if (partObj && partObj.default_plate) {
    selectedPlate = partObj.default_plate;
    document.querySelectorAll('.stp-plate-btn').forEach(b => {
      b.classList.toggle('selected', b.dataset.plate == String(partObj.default_plate));
    });
  }
}
window.selectUnitPart = selectUnitPart;

function stpShowError(msg) {
  showModal(`
    <div class="stp-modal">
      <div class="stp-header"><h3>Send to Printer</h3><button class="stp-close" onclick="closeModal()">✕</button></div>
      <div class="stp-error"><p>⚠️ ${stpEscapeHtml(msg)}</p></div>
    </div>
  `);
}

// ---------- Order context resolution ----------
// Resolve (orderId, itemIndex) → the partsProgress + item-quantity we need to
// render pill status and send credits. Returns null when the order/item can't
// be found (e.g., state not yet loaded, or index out of range).
function resolveItemContext(orderId, itemIndex) {
  const hit = typeof window.getOrderItem === 'function'
    ? window.getOrderItem(orderId, itemIndex) : null;
  if (!hit) return null;
  const { item } = hit;
  return {
    orderId,
    itemIndex,
    itemQty: Number(item.quantity) || 1,
    partsProgress: item.partsProgress || {},
  };
}

function inferItemContextFromSku(sku) {
  if (typeof window.findOpenItemsBySku !== 'function') return null;
  const hits = window.findOpenItemsBySku(sku);
  // Only auto-attach when unambiguous. Multi-item orders or multiple open
  // orders for the same SKU → require the caller to pass explicit context.
  if (hits.length !== 1) return null;
  return resolveItemContext(hits[0].orderId, hits[0].itemIndex);
}

// Ask the server to initialize partsProgress.needed from the resolved BOM if
// it isn't already set. Noop without order context.
async function seedPartsProgressIfPossible() {
  const { orderId, itemIndex, itemQty, parts } = sendToPrinterData;
  if (!orderId || itemIndex == null || !Array.isArray(parts) || parts.length === 0) return;
  // Bundles and multi-item orders have N independent BOMs; the flat
  // partId-keyed partsProgress model can't represent "needed N of partX
  // for unit A and M of partX for unit B" without ambiguity. Skip seeding
  // rather than write a wrong count — the modal still works (just no
  // part-level credit tracking on bundle/multi orders).
  const items = sendToPrinterData.items || [];
  const isMultiUnit = items.length > 1 || items.some(it => it.isBundle);
  if (isMultiUnit) return;
  const bom = parts.map(p => ({ part_id: p.part_id, quantity: Number(p.quantity) || 1 }));
  try {
    const res = await fetch('/api/print-jobs/init-progress', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId, itemIndex, bom, itemQty }),
    });
    if (res.ok) {
      const data = await res.json();
      if (data.partsProgress) {
        sendToPrinterData.partsProgress = data.partsProgress;
        // Mirror into state.orders so other renders pick it up.
        const hit = typeof window.getOrderItem === 'function'
          ? window.getOrderItem(orderId, itemIndex) : null;
        if (hit) hit.item.partsProgress = data.partsProgress;
      }
    }
  } catch { /* non-fatal */ }
}

// Render a compact status line for a BOM part using its partsProgress row.
// `gray` = not yet printed, `yellow` = printing now, `green` = fully done.
function renderPartStatusBadge(partId) {
  const p = sendToPrinterData.partsProgress[partId];
  if (!p) return '';  // no progress known yet (e.g., no order context)
  const needed = Number(p.needed) || 0;
  const printing = Number(p.printing) || 0;
  const printed = Number(p.printed) || 0;
  let label, cls;
  if (needed > 0 && printed >= needed) {
    label = `✓ ${printed}/${needed} printed`;
    cls = 'stp-status-done';
  } else if (printing > 0) {
    label = `⏳ ${printed}/${needed} printed · ${printing} printing`;
    cls = 'stp-status-printing';
  } else {
    label = `${printed}/${needed || '?'} printed`;
    cls = 'stp-status-needed';
  }
  return `<span class="stp-part-status ${cls}">${label}</span>`;
}

// Credits for the selected plate — {partId, count} × (count on plate). We
// don't multiply by item.quantity here; quantities on a bulk plate already
// represent physical outputs, and the user said "credit what was on the
// plate at click time".
function buildPlateCredits() {
  if (!selectedPlate) return [];
  const plate = sendToPrinterData.plates.find(p => p.number === selectedPlate);
  if (!plate) return [];
  const entries = plate.parts || [];
  const credits = [];
  for (const e of entries) {
    const partId = e.code || (e.codes && e.codes[0]);
    if (!partId) continue;
    const count = Number(e.count) || 0;
    if (count <= 0) continue;
    // Only credit parts that appear in this item's BOM — plate-only extras
    // belong in spare-parts inventory (deferred feature).
    const inBom = sendToPrinterData.parts.some(p => p.part_id === partId);
    if (!inBom) continue;
    credits.push({ partId, count });
  }
  return credits;
}

// ---------- Queue widget (header strip when multi-item) ----------
function renderQueueWidget() {
  if (queueIndex < 0 || modalQueue.length === 0) return '';
  const cur = modalQueue[queueIndex];
  const prevDisabled = queueIndex <= 0 ? 'disabled' : '';
  const nextDisabled = queueIndex >= modalQueue.length - 1 ? 'disabled' : '';
  const items = modalQueue.map((it, i) => {
    const isCurrent = i === queueIndex;
    const status = it.started ? '✓' : '○';
    const statusCls = it.started ? 'started' : 'pending';
    return `
      <div class="stp-queue-item ${isCurrent ? 'current' : ''}"
           onclick="event.stopPropagation(); jumpQueueItem(${i})">
        <span class="stp-queue-item-status ${statusCls}">${status}</span>
        <span class="stp-queue-item-name">${stpEscapeHtml(it.productTitle || it.sku)}</span>
      </div>
    `;
  }).join('');
  return `
    <div class="stp-queue" id="stp-queue">
      <button class="stp-queue-nav" ${prevDisabled} onclick="navQueue(-1)" title="Previous item">◀</button>
      <span class="stp-queue-counter">${queueIndex + 1} / ${modalQueue.length}</span>
      <button class="stp-queue-nav" ${nextDisabled} onclick="navQueue(1)" title="Next item">▶</button>
      <button class="stp-queue-trigger" onclick="toggleQueueDropdown(event)"
              title="${stpEscapeHtml(cur.productTitle || cur.sku)}">
        ${stpEscapeHtml(cur.productTitle || cur.sku)} <span class="stp-queue-caret">▾</span>
      </button>
      <div class="stp-queue-dropdown" id="stp-queue-dropdown" hidden>${items}</div>
    </div>
  `;
}

function navQueue(delta) {
  const target = queueIndex + delta;
  if (target < 0 || target >= modalQueue.length) return;
  switchQueueItem(target);
}

function jumpQueueItem(i) {
  if (i === queueIndex) {
    const dd = document.getElementById('stp-queue-dropdown');
    if (dd) dd.hidden = true;
    return;
  }
  switchQueueItem(i);
}

function toggleQueueDropdown(ev) {
  if (ev) ev.stopPropagation();
  const dd = document.getElementById('stp-queue-dropdown');
  if (dd) dd.hidden = !dd.hidden;
}

// One global click listener so clicking outside the dropdown closes it.
// Idempotent: guarded by a flag so it survives multiple modal opens.
if (!window.__stpQueueOutsideClick) {
  document.addEventListener('click', () => {
    const dd = document.getElementById('stp-queue-dropdown');
    if (dd && !dd.hidden) dd.hidden = true;
  });
  window.__stpQueueOutsideClick = true;
}

async function switchQueueItem(newIndex) {
  if (newIndex === queueIndex) return;
  if (newIndex < 0 || newIndex >= modalQueue.length) return;
  queueIndex = newIndex;
  const it = modalQueue[newIndex];
  // Re-enter openSendToPrinter for the new item, preserving the queue and
  // reprint mode (a queue of reprint items should stay reprint across nav).
  await openSendToPrinter(it.sku, it.productTitle, it.orderId, it.itemIndex,
                          { queue: modalQueue, index: newIndex, reprintMode: sendToPrinterData.reprintMode });
}

// ---------- Modal entrypoint ----------
async function openSendToPrinter(sku, productTitle, orderId, itemIndex, queueOptions = null) {
  // Queue context — only present when entering from the bulk Send to Printer
  // flow or when navigating between queue items. A null queueOptions means
  // single-item mode (the queue widget stays hidden).
  if (queueOptions && Array.isArray(queueOptions.queue) && queueOptions.queue.length > 0) {
    modalQueue = queueOptions.queue;
    queueIndex = Number.isInteger(queueOptions.index) ? queueOptions.index : 0;
  } else {
    modalQueue = [];
    queueIndex = -1;
  }
  const reprintMode = !!(queueOptions && queueOptions.reprintMode);
  // Optional pre-resolved payload, e.g. catalog Print on a part — server
  // already did the parts→product→plate lookup. Skip both cache and live
  // paths and seed the modal directly.
  const prefetched = queueOptions && queueOptions.prefetched;
  // Optional plate number to auto-select once plates are seeded — used by
  // the catalog parts flow so the user lands on the right plate without
  // having to identify it manually in a multi-part product.
  const pinnedPlate = queueOptions && queueOptions.pinnedPlate;

  // Resolve order context — either passed in, or inferred from state.orders
  // when exactly one open item carries this SKU. Ambiguous cases → no context
  // (the print still works, just won't credit any parts on finish).
  let ctx = null;
  if (orderId && itemIndex != null) {
    ctx = resolveItemContext(orderId, Number(itemIndex));
  }
  if (!ctx) ctx = inferItemContextFromSku(sku);
  // Resolve the order item itself so dataToItem can read its real
  // quantity — without this the single-item paths default to qty=1
  // and the modal underreports per-part counts for multi-qty orders.
  const orderItem = (ctx && typeof window.getOrderItem === 'function')
    ? (window.getOrderItem(ctx.orderId, ctx.itemIndex)?.item || null)
    : null;
  sendToPrinterData = {
    sku, productTitle, product: null, parts: [], relatedParts: {},
    plates: [], fileName: '', file: null,
    bedType: 'supertak', availableBedTypes: [],
    orderId: ctx?.orderId || null,
    itemIndex: ctx?.itemIndex != null ? ctx.itemIndex : null,
    itemQty: ctx?.itemQty || 1,
    partsProgress: ctx?.partsProgress || {},
    reprintMode,
  };
  selectedPlate = null;
  selectedPrinter = null;
  selectedPartCode = null;
  selectedSlots.clear();

  // 0. Prefetched path: caller already resolved everything (catalog parts
  // flow). Apply the data and let pinnedPlate auto-pick the plate.
  if (prefetched && prefetched.product) {
    await loadFilamentColors();
    applyPrintJobData(prefetched, orderItem);
    if (pinnedPlate != null) selectedPlate = pinnedPlate;
    await seedPartsProgressIfPossible();
    renderSendToPrinterModal();
    return;
  }

  // 0.5. Multi-item order: if the caller opened from any one item but the
  // order has 2+ items, expand to show every item at once so the operator
  // sees the full picture. Each item is rendered as its own block (bundle
  // group with envelope, single product as a plain card). Cross-item part
  // dedup keeps the merged view tidy.
  const order = (orderId && typeof window.getOrder === 'function')
    ? window.getOrder(orderId) : null;
  if (order && Array.isArray(order.items) && order.items.length > 1) {
    await openSendToPrinterMultiItem(order, Number(itemIndex) || 0, pinnedPlate);
    return;
  }

  // 1. Instant path: an already-resolved print-job for this SKU, either from
  // the client-side Map or from state.items[i].printJob (pre-resolved server-
  // side when the order flipped to In Progress). Skip Python entirely.
  const cached = (typeof window.getCachedPrintJobForSku === 'function')
    ? window.getCachedPrintJobForSku(sku) : null;
  if (cached && cached.product) {
    await loadFilamentColors();
    applyPrintJobData(cached, orderItem);
    if (pinnedPlate != null) selectedPlate = pinnedPlate;
    await seedPartsProgressIfPossible();
    renderSendToPrinterModal();
    return;
  }

  // 2. Live path: show a progressive-status modal while the server streams
  // stage events from the Python lookup.
  const loadingId = `stp-stage-${Date.now()}`;
  const safeSku = stpEscapeHtml(sku);
  showModal(`
    <div class="stp-modal">
      <div class="stp-header">
        <h3>Send to Printer</h3>
        ${renderQueueWidget()}
        <button class="stp-close" onclick="closeModal()">✕</button>
      </div>
      <div class="stp-loading">
        <div class="stp-spinner"></div>
        <p id="${loadingId}">Resolving print jobs for ${safeSku}…</p>
      </div>
    </div>
  `);

  const onStage = (name) => {
    const el = document.getElementById(loadingId);
    if (el) el.textContent = STAGE_LABELS[name] || `Resolving: ${name}…`;
  };

  try {
    const [_, data] = await Promise.all([
      loadFilamentColors(),
      streamPrintJobs(sku, onStage, 'supertak'),
    ]);
    if (!data || data.error || !data.product) {
      stpShowError((data && data.error) || 'Unknown error resolving print jobs');
      return;
    }
    // Publish to the shared cache so the in-progress card's inline panel
    // picks it up instantly on next render.
    if (typeof window.setCachedPrintJobForSku === 'function') {
      window.setCachedPrintJobForSku(sku, data);
    }
    applyPrintJobData(data, orderItem);
    if (pinnedPlate != null) selectedPlate = pinnedPlate;
    await seedPartsProgressIfPossible();
    renderSendToPrinterModal();
  } catch (e) {
    stpShowError(e && e.message ? e.message : String(e));
  }
}

// Multi-item flow: resolve every item in the order in parallel, then
// render them as a stacked list. Bundles expand inline into their
// components; non-bundle items appear as plain unit cards. Cross-item
// part dedup lets the operator see a merged "what do I actually need
// to print" view across the whole order.
async function openSendToPrinterMultiItem(order, focusItemIndex, pinnedPlate) {
  const loadingId = `stp-stage-${Date.now()}`;
  const orderLabel = stpEscapeHtml(order.platformOrderNumber || order.orderId || order.id || '');
  showModal(`
    <div class="stp-modal stp-modal-wide">
      <div class="stp-header">
        <h3>Send to Printer — order ${orderLabel}</h3>
        <button class="stp-close" onclick="closeModal()">✕</button>
      </div>
      <div class="stp-loading">
        <div class="stp-spinner"></div>
        <p id="${loadingId}">Resolving ${order.items.length} items…</p>
      </div>
    </div>
  `);

  await loadFilamentColors();

  // Resolve every item in parallel. streamPrintJobs is cached per (sku,
  // bedType), so repeated SKUs are free and concurrent calls dedupe.
  const results = await Promise.all((order.items || []).map(async (oi, idx) => {
    const sku = oi.sku;
    const cached = (typeof window.getCachedPrintJobForSku === 'function')
      ? window.getCachedPrintJobForSku(sku) : null;
    if (cached && cached.product) return { idx, oi, data: cached };
    try {
      const data = await streamPrintJobs(sku, null, 'supertak');
      if (typeof window.setCachedPrintJobForSku === 'function' && data && data.product) {
        window.setCachedPrintJobForSku(sku, data);
      }
      return { idx, oi, data };
    } catch (e) {
      return { idx, oi, error: e.message };
    }
  }));

  const items = results.map(({ idx, oi, data, error }) => {
    if (error || !data || !data.product) {
      return {
        itemIndex: idx,
        orderItem: oi,
        isBundle: false,
        bundleProduct: null,
        units: [{
          product: { sku: oi.sku || '?', name: oi.title || '(unresolved)' },
          parts: [], file: null, relatedParts: {},
          quantity: oi.quantity || 1,
          error: error || (data && data.error) || 'No print data',
        }],
      };
    }
    return dataToItem(data, idx, oi);
  });

  sendToPrinterData.items = items;
  sendToPrinterData.activeRef = {
    itemIndex: Math.min(Math.max(focusItemIndex, 0), items.length - 1),
    unitIndex: 0,
  };
  applyActiveUnitData();
  if (pinnedPlate != null) selectedPlate = pinnedPlate;
  // Don't seed partsProgress for multi-item — see seedPartsProgressIfPossible
  // for why (flat part-id model can't represent per-unit need counts).
  renderSendToPrinterModal();
}

// Refresh button handler in the modal header. Pulls fresh printer status
// (window.printersData) and re-renders the modal in place — selectedSlots /
// selectedPlate / selectedPrinter live at module scope so state survives
// the re-render. The spinning class is applied immediately for feedback;
// the re-render replaces the button so it doesn't need to be cleared.
async function refreshPrintersInModal(btn) {
  if (btn) {
    btn.classList.add('spinning');
    btn.disabled = true;
  }
  try {
    if (typeof fetchPrinters === 'function') await fetchPrinters();
  } catch { /* fetchPrinters logs its own errors */ }
  renderSendToPrinterModal();
}
window.refreshPrintersInModal = refreshPrintersInModal;

// ---------- Modal render ----------
function renderSendToPrinterModal() {
  const { product, parts, plates, fileName, productTitle } = sendToPrinterData;

  // Required colors from BOM (lowercased palette names)
  const requiredColors = new Set();
  parts.forEach(p => partColors(p).forEach(c => requiredColors.add(c.toLowerCase())));

  // Order printers by name with natural numeric collation
  // (P1S-2 < P1S-10) so each printer keeps a fixed slot in the modal
  // regardless of busy/idle state or color-match score. The card's
  // `.busy` / `.idle` class still drives the dim treatment — operators
  // can see at a glance which are free without the layout reshuffling
  // when a print starts. score + idle are still computed because they
  // feed the badge / sub-text rendering further down.
  const printers = getPrinters();
  const ranked = printers.map(p => ({
    printer: p,
    score: rankPrinter(p, requiredColors),
    idle: isIdle(p),
  })).sort((a, b) =>
    a.printer.name.localeCompare(b.printer.name, undefined, { numeric: true, sensitivity: 'base' })
  );

  // Categorize each BOM part. 3d_filament parts run through the full
  // tracker pipeline (partsProgress, status badge, mark-printed button,
  // dim-when-done). Everything else (hardware, stickers, etc.) is pulled
  // from physical inventory and isn't tracked unit-by-unit — we render it
  // so the operator can see it's part of the BOM, but with no progress
  // chrome and a "pull from inventory" hint instead.
  const isPrintablePart = (part) => part.category === '3d_filament' || !part.category;
  const canMarkParts = !sendToPrinterData.reprintMode
    && !!sendToPrinterData.orderId
    && sendToPrinterData.itemIndex != null;
  const partFullyPrinted = (partId) => {
    const p = sendToPrinterData.partsProgress[partId];
    if (!p) return false;
    const needed = Number(p.needed) || 0;
    const printed = Number(p.printed) || 0;
    return needed > 0 && printed >= needed;
  };
  // Group same-color parts together in the breakdown. Sort key is the
  // joined color names (lowercased); parts with no color sort last.
  const partsByColor = parts.slice().sort((a, b) => {
    const ka = partColors(a).map(c => c.toLowerCase()).join('+');
    const kb = partColors(b).map(c => c.toLowerCase()).join('+');
    if (!ka && !kb) return 0;
    if (!ka) return 1;
    if (!kb) return -1;
    return ka.localeCompare(kb);
  });
  const partsHtml = partsByColor.length === 0
    ? '<p class="stp-no-printers">No parts in BOM</p>'
    : partsByColor.map(part => {
        const cols = partColors(part);
        const isActive = selectedPartCode === part.part_id;
        const printable = isPrintablePart(part);
        const done = printable && partFullyPrinted(part.part_id);
        const swatch = cols.length === 0
          ? '<span class="stp-swatch stp-swatch-unknown" title="No color set">?</span>'
          : `<span class="stp-swatch" style="background:${multiColorBackground(cols)}" title="${cols.join(' + ')}"></span>`;
        // Progress chrome only for 3D parts. Non-printable rows get a
        // small "pull from inventory" tag in the same slot so the row
        // doesn't feel half-rendered.
        const statusBadge = printable
          ? renderPartStatusBadge(part.part_id)
          : '<span class="stp-part-status stp-status-inventory" title="Not 3D-printed — pull from physical inventory">📦 inventory</span>';
        const markBtn = (printable && canMarkParts && !done)
          ? `<button class="stp-mark-printed-btn"
                     onclick="event.stopPropagation(); markPartPrinted('${part.part_id}')"
                     title="Mark this part as printed">✓ Mark Printed</button>`
          : '';
        const dimClass = done ? ' stp-part-done' : '';
        const nonPrintableClass = printable ? '' : ' stp-part-nonprintable';
        return `
          <div class="stp-part-row ${isActive ? 'stp-part-active' : ''}${dimClass}${nonPrintableClass}"
               onclick="selectPartForPrinting('${part.part_id}')"
               style="cursor:pointer">
            ${swatch}
            <span class="stp-part-name">${part.name}</span>
            <span class="stp-part-meta">${(cols.join(' / ') || 'no color')} · ${part.material || 'PLA'}</span>
            <span class="stp-part-qty">×${part.quantity}</span>
            ${statusBadge}
            ${markBtn}
          </div>
        `;
      }).join('');

  const printersHtml = printers.length === 0
    ? '<p class="stp-no-printers">Loading printer status…</p>'
    : ranked.map(({ printer, score, idle }) => {
        const trays = (printer?.ams?.ams || []).flatMap((unit, ai) =>
          (unit.tray || []).map((t, ti) => ({
            unit: ai, slot: ti,
            type: t.tray_type || '',
            hex: t.tray_color ? '#' + t.tray_color.slice(0, 6) : null,
            name: t.tray_color ? nearestPaletteName(t.tray_color) : null,
            empty: !t.tray_type,
          }))
        );
        const safeName = printer.name.replace(/'/g, "\\'");
        // Only enforce the cap on the currently-selected printer, since
        // selectedSlots only tracks picks for that printer.
        const maxSlots = maxSelectableSlotsForSelectedPlate();
        const capReached = selectedPrinter === printer.name
          && maxSlots > 0
          && selectedSlots.size >= maxSlots;
        const slotsHtml = trays.length === 0
          ? '<span class="stp-no-ams">no AMS</span>'
          : trays.map(t => {
              const slotKey = `${printer.name}:${t.unit}:${t.slot}`;
              const isSel = selectedSlots.has(slotKey);
              const isPending = (typeof isAmsSlotPending === 'function') && isAmsSlotPending(printer.name, t.unit, t.slot);
              const pendHex = isPending ? '#' + (pendingAmsTarget(printer.name, t.unit, t.slot) || 'FFFFFFFF').substring(0, 6) : null;
              const bg = isPending ? `background:${pendHex}` : (t.empty ? '' : `background:${t.hex}`);
              const isDisabled = capReached && !isSel;
              const titleText = isPending
                ? 'Updating…'
                : isDisabled
                  ? `Max ${maxSlots} slot${maxSlots === 1 ? '' : 's'} for this plate — deselect one first`
                  : (t.empty ? 'Empty slot' : `${t.name || t.type} (${t.type || 'PLA'})`);
              return `
                <button type="button"
                        class="stp-slot-btn ${t.empty && !isPending ? 'empty' : ''} ${isSel ? 'selected' : ''} ${isPending ? 'pending' : ''} ${isDisabled ? 'disabled' : ''}"
                        data-slot-key="${slotKey}"
                        title="${titleText}"
                        onclick="event.stopPropagation(); toggleSlot('${safeName}', ${t.unit}, ${t.slot})"
                        style="${bg}">
                  <span class="stp-slot-label">${t.unit + 1}.${t.slot + 1}</span>
                  ${isPending ? '<span class="stp-slot-spinner"></span>' : ''}
                </button>
              `;
            }).join('');
        const stateLabel = idle ? 'Idle' : (printer.gcode_state || 'Busy');
        const isSelected = selectedPrinter === printer.name;
        const effBed = (printer.bed_target > 0) ? printer.bed_target : (printer.last_bed_target || 0);
        const platePill = effBed > 0
          ? (effBed <= 45 ? { name: 'SuperTack', color: '#88aaff' } : { name: 'Textured PEI', color: '#ffaa33' })
          : null;
        const plateHtml = platePill
          ? `<span class="plate-badge-inline" style="color:${platePill.color};border-color:${platePill.color}33">🛏️ ${platePill.name}</span>`
          : '';
        return `
          <div class="stp-printer-card ${idle ? 'idle' : 'busy'} ${isSelected ? 'selected' : ''}"
               data-printer="${printer.name}"
               onclick="selectPrinterByName('${safeName}')">
            <div class="stp-printer-row1">
              <span class="stp-printer-dot" style="background:${idle ? '#00ff88' : '#ffaa00'}"></span>
              <span class="stp-printer-name">${(typeof formatPrinterName === 'function' ? formatPrinterName(printer.name) : printer.name)}</span>
              ${plateHtml}
              <span class="stp-printer-state">${stateLabel}</span>
            </div>
            <div class="stp-printer-slots">${slotsHtml}</div>
          </div>
        `;
      }).join('');

  // Bed-type indicator at the top of the modal. Always shown so it's clear
  // which plate this print is configured for. Renders as a clickable toggle
  // when Drive has both a SuperTack and a Textured sliced variant for this
  // SKU; otherwise shows a single read-only badge for the only variant found.
  const beds = sendToPrinterData.availableBedTypes || [];
  const currentBed = sendToPrinterData.bedType || 'supertak';
  const bedsToShow = beds.length > 0 ? beds : [currentBed];
  const bedLabel = (b) => b === 'textured' ? 'Textured' : 'SuperTack';
  const isToggle = bedsToShow.length > 1;
  const bedToggleHtml = `
    <div class="stp-bed-toggle ${isToggle ? '' : 'stp-bed-toggle-single'}" role="tablist" aria-label="Build plate">
      <span class="stp-bed-toggle-label">Build Plate</span>
      ${['supertak', 'textured'].filter(b => bedsToShow.includes(b)).map(b => {
        const active = currentBed === b;
        if (!isToggle) {
          return `<span class="stp-bed-option active" data-bed="${b}" aria-selected="true">${bedLabel(b)}</span>`;
        }
        return `
          <button type="button"
                  class="stp-bed-option ${active ? 'active' : ''}"
                  data-bed="${b}"
                  onclick="switchBedType('${b}')"
                  ${active ? 'aria-selected="true"' : ''}>
            ${bedLabel(b)}
          </button>
        `;
      }).join('')}
    </div>
  `;

  // "Mark All Printed" appears next to the parts-section label whenever the
  // per-part button would also appear, AND at least one part still has work
  // left. It's a one-click bulk version of the per-part button.
  // Only printable (3D-filament) parts factor into "Mark All Printed" — non-
  // 3D items (stickers, hardware) aren't progress-tracked, so they don't
  // gate the bulk button.
  const anyPartUnfinished = canMarkParts && parts.some(p => isPrintablePart(p) && !partFullyPrinted(p.part_id));
  const markAllBtn = anyPartUnfinished
    ? `<button class="stp-mark-all-btn"
                onclick="markPartPrinted()"
                title="Mark every part of this item as printed">✓ Mark All Printed</button>`
    : '';
  const reprintBanner = sendToPrinterData.reprintMode
    ? `<div class="stp-warning stp-reprint-banner">🔄 Reprint mode — sending a fresh copy of a part for an already-printed order. Status, credits, and the packing slip will not change.</div>`
    : '';

  showModal(`
    <div class="stp-modal stp-modal-wide">
      <div class="stp-header">
        <h3>${product?.name || productTitle}${sendToPrinterData.reprintMode ? ' <span class="stp-reprint-tag">Reprint</span>' : ''}</h3>
        ${renderQueueWidget()}
        <button class="stp-refresh" onclick="refreshPrintersInModal(this)" title="Refresh printer status">↻</button>
        <button class="stp-close" onclick="closeModal()">✕</button>
      </div>
      ${reprintBanner}
      ${bedToggleHtml}
      ${sendToPrinterData.hasSlicedFile === false ? `
        <div class="stp-warning">
          ⚠️ No sliced file yet — plate info is from the preslice. Slicing is required before this product can be sent to the printer.
        </div>
      ` : ''}

      <div class="stp-section">
        <div class="stp-section-header">
          <label class="stp-label">Click a part to see its plates</label>
          ${markAllBtn}
        </div>
        ${renderItemsList()}
      </div>

      <div id="stp-plates-section">
        ${selectedPartCode ? renderPlatesForPart(selectedPartCode, plates, parts, sendToPrinterData.relatedParts, fileName) : '<div class="stp-section"><p class="stp-no-printers">Select a part above to see available plates.</p></div>'}
      </div>

      <div class="stp-section">
        <label class="stp-label">Printers</label>
        <div class="stp-printers">${printersHtml}</div>
      </div>

      <div id="stp-mapping-container">${renderFilamentMapping()}</div>

      <div class="stp-options">
        <label class="stp-checkbox"><input type="checkbox" id="stp-ams" checked> Use AMS</label>
        <label class="stp-checkbox"><input type="checkbox" id="stp-levelling" checked> Bed Levelling</label>
        <label class="stp-checkbox"><input type="checkbox" id="stp-timelapse"> Timelapse</label>
      </div>

      <button class="stp-send-btn" id="stp-send" onclick="executeSendToPrinter()" disabled>
        Select a plate and printer
      </button>
    </div>
  `);
}

// Build the friendly plate button content. Pulls part name/color from the BOM
// and labels the plate Single/Bulk based on the raw plate-name prefix or counts.
function renderPlateButton(plate, parts, relatedParts = {}) {
  // Prefer live-parsed .parts[] from unsliced file; fall back to plate name.
  let entries;
  if (plate.parts && plate.parts.length > 0) {
    entries = plate.parts.map(p => ({
      partCode: p.code || (p.codes && p.codes[0]) || null,
      count: p.count,
      stl: p.stl
    })).filter(e => e.partCode);
  } else {
    entries = (typeof parsePlateName === 'function') ? parsePlateName(plate.name) : [];
  }

  const partsByCode = {};
  parts.forEach(p => { partsByCode[p.part_id] = p; });

  // If a BOM part is selected, check whether this plate is its default
  const defaultPart = selectedPartCode ? partsByCode[selectedPartCode] : null;
  const isDefaultPlate = !!(defaultPart && defaultPart.default_plate === plate.number);
  const starLabel = isDefaultPlate ? '★' : '☆';
  const starTitle = isDefaultPlate ? 'Default plate for this part' : 'Mark as default plate for this part';

  const entriesHtml = entries.length === 0
    ? `<div class="stp-plate-entry"><span class="stp-plate-unknown">${plate.name || 'unknown plate'}</span></div>`
    : entries.map(e => {
        const inBom = !!partsByCode[e.partCode];
        const part = partsByCode[e.partCode] || relatedParts[e.partCode] || null;
        const name = part?.name || e.partCode;
        const cols = part ? partColors(part) : [];
        const swatches = cols.length === 0
          ? `<span class="stp-swatch stp-swatch-unknown" title="No color set">?</span>`
          : `<span class="stp-swatch" style="background:${multiColorBackground(cols)}" title="${cols.join(' + ')}"></span>`;
        const notNeeded = !inBom;
        return `
          <div class="stp-plate-entry ${notNeeded ? 'stp-plate-entry-skip' : ''}">
            ${swatches}
            <span class="stp-plate-qty">${e.count}×</span>
            <span class="stp-plate-part">${name}</span>
            ${cols.length > 0 ? `<span class="stp-plate-color-name">${cols.join(' / ')}</span>` : ''}
            ${notNeeded ? `<span class="stp-plate-skip-tag">not needed</span>` : ''}
          </div>
        `;
      }).join('');

  const timeStr = plate.time_min ? `${plate.time_min < 60 ? plate.time_min + ' min' : Math.floor(plate.time_min / 60) + 'h ' + (plate.time_min % 60) + 'm'}` : '';
  const weightStr = plate.weight_g ? `${Math.round(plate.weight_g)} g` : '';
  const meta = [timeStr, weightStr].filter(Boolean).join(' · ');

  // Star toggles the default plate for the currently-selected BOM part.
  // Only shown when a part is selected — otherwise there's no (product,part)
  // pair to set a default for. Implemented as a <span role="button"> so it
  // can live inside the outer plate <button> without breaking HTML nesting.
  const starBtn = selectedPartCode
    ? `<span class="stp-plate-star ${isDefaultPlate ? 'active' : ''}"
             role="button" tabindex="0"
             onclick="event.stopPropagation(); toggleDefaultPlate(${plate.number})"
             title="${starTitle}">${starLabel}</span>`
    : '';

  const defaultBadge = isDefaultPlate
    ? '<span class="stp-plate-default-tag">Default</span>'
    : '';

  // Reflect selectedPlate in the initial render — set by openSendToPrinter
  // when a caller (e.g. catalog Print on a part) supplies pinnedPlate. Without
  // this, the data is selected internally but the button doesn't look picked.
  const selectedCls = (selectedPlate === plate.number) ? ' selected' : '';
  return `
    <button class="stp-plate-btn ${isDefaultPlate ? 'is-default' : ''}${selectedCls}" data-plate="${plate.number}" onclick="selectPlate(this, ${plate.number})">
      <div class="stp-plate-row1">
        <span class="stp-plate-num">Plate ${plate.number}</span>
        ${defaultBadge}
        <span class="stp-plate-time">${meta}</span>
        ${starBtn}
      </div>
      <div class="stp-plate-entries">${entriesHtml}</div>
    </button>
  `;
}

function selectPlate(el, plateNum) {
  document.querySelectorAll('.stp-plate-btn').forEach(b => b.classList.remove('selected'));
  el.classList.add('selected');
  selectedPlate = plateNum;
  // Trim any selected slots above the new plate's unique-filament cap. Keeps
  // earliest picks (Set preserves insertion order) so the user doesn't lose
  // their primary selection when switching plates.
  const max = maxSelectableSlotsForSelectedPlate();
  if (max > 0 && selectedSlots.size > max) {
    const keep = [...selectedSlots].slice(0, max);
    selectedSlots.clear();
    keep.forEach(k => selectedSlots.add(k));
    refreshPrinterSelectionUI();
  }
  refreshFilamentMapping();
  updateSendButton();
}

// Render the "filament → AMS slot" preview showing what the send payload
// will look like. Only meaningful once a plate + printer are picked.
function renderFilamentMapping() {
  const m = computeAmsMapping();
  if (!m) return '';
  const { assignments } = m;

  const rows = assignments.map(a => {
    const fColor = a.filamentColor;
    const fName = nearestPaletteName(fColor);
    const fLabel = fName ? `${fName} (${fColor})` : fColor;
    const fSwatch = `<span class="stp-swatch" style="background:${fColor}"></span>`;

    if (!a.tray) {
      return `
        <div class="stp-map-row stp-map-row-missing">
          ${fSwatch}
          <span class="stp-map-fil">Filament ${a.filamentId} · ${fLabel}</span>
          <span class="stp-map-arrow">→</span>
          <span class="stp-map-slot stp-map-slot-missing">click a matching slot</span>
        </div>
      `;
    }

    const tSwatch = `<span class="stp-swatch" style="background:${a.tray.hex}"></span>`;
    const slotLabel = a.tray.name
      ? `Slot ${a.tray.unit + 1}.${a.tray.slot + 1} · ${a.tray.name}`
      : `Slot ${a.tray.unit + 1}.${a.tray.slot + 1}`;
    const warn = !colorsMatchWellEnough(fColor, a.tray.hex);
    return `
      <div class="stp-map-row ${warn ? 'stp-map-row-warn' : ''}">
        ${fSwatch}
        <span class="stp-map-fil">Filament ${a.filamentId} · ${fLabel}</span>
        <span class="stp-map-arrow">→</span>
        ${tSwatch}
        <span class="stp-map-slot">${slotLabel}</span>
        ${warn ? '<span class="stp-map-warn-tag">color mismatch</span>' : ''}
      </div>
    `;
  }).join('');

  const missing = assignments.filter(a => !a.tray).length;
  const hint = missing > 0
    ? `<div class="stp-map-hint">Click ${missing} more AMS slot${missing === 1 ? '' : 's'} — one per filament.</div>`
    : '<div class="stp-map-hint stp-map-hint-ok">All filaments mapped.</div>';

  return `
    <div class="stp-section stp-mapping-section">
      <label class="stp-label">Filament → AMS slot (auto-matched by color)</label>
      <div class="stp-mapping">${rows}</div>
      ${hint}
    </div>
  `;
}

function refreshFilamentMapping() {
  const el = document.getElementById('stp-mapping-container');
  if (el) el.innerHTML = renderFilamentMapping();
}

// Switch the active build-plate variant. Re-streams the Python lookup against
// the chosen bed; the sliced file is different per bed (different plates,
// filaments, metadata) so we can't just filter the cached result. The
// `pendingResolutions` map dedupes concurrent switches back and forth.
async function switchBedType(newBed) {
  const bed = newBed === 'textured' ? 'textured' : 'supertak';
  if (bed === sendToPrinterData.bedType) return;
  // Bed-dependent selections don't carry over — different plate numbers,
  // different filaments, possibly different printers.
  selectedPlate = null;
  selectedPartCode = null;
  selectedSlots.clear();

  const loadingId = `stp-stage-${Date.now()}`;
  const safeSku = stpEscapeHtml(sendToPrinterData.sku || '');
  showModal(`
    <div class="stp-modal">
      <div class="stp-header">
        <h3>Send to Printer</h3>
        <button class="stp-close" onclick="closeModal()">✕</button>
      </div>
      <div class="stp-loading">
        <div class="stp-spinner"></div>
        <p id="${loadingId}">Loading ${bed === 'textured' ? 'Textured' : 'SuperTack'} variant for ${safeSku}…</p>
      </div>
    </div>
  `);

  const onStage = (name) => {
    const el = document.getElementById(loadingId);
    if (el) el.textContent = STAGE_LABELS[name] || `Resolving: ${name}…`;
  };

  try {
    const data = await streamPrintJobs(sendToPrinterData.sku, onStage, bed);
    if (!data || data.error || !data.product) {
      stpShowError((data && data.error) || `No ${bed} variant found for this SKU`);
      return;
    }
    applyPrintJobData(data);
    renderSendToPrinterModal();
  } catch (e) {
    stpShowError(e && e.message ? e.message : String(e));
  }
}

function selectPrinter(el, printerName) {
  document.querySelectorAll('.stp-printer-btn, .stp-printer-card').forEach(b => b.classList.remove('selected'));
  el.classList.add('selected');
  selectedPrinter = printerName;
  updateSendButton();
}

function selectPrinterByName(printerName) {
  if (selectedPrinter !== printerName) {
    selectedSlots.clear();
  }
  selectedPrinter = printerName;
  refreshPrinterSelectionUI();
  refreshFilamentMapping();
  updateSendButton();
}

function toggleSlot(printerName, unit, slot) {
  // Switching printers clears prior slot picks
  if (selectedPrinter !== printerName) {
    selectedSlots.clear();
    selectedPrinter = printerName;
  }
  const key = `${printerName}:${unit}:${slot}`;
  if (selectedSlots.has(key)) {
    selectedSlots.delete(key);
  } else {
    const max = maxSelectableSlotsForSelectedPlate();
    if (max > 0 && selectedSlots.size >= max) return;
    selectedSlots.add(key);
  }
  refreshPrinterSelectionUI();
  refreshFilamentMapping();
  updateSendButton();
}

// ---------- Part-driven plate filter ----------

function selectPartForPrinting(partCode) {
  selectedPartCode = partCode;
  selectedPlate = null;

  // Highlight the active part row
  document.querySelectorAll('.stp-part-row').forEach(r => r.classList.remove('stp-part-active'));
  const rows = document.querySelectorAll('.stp-part-row');
  const parts = sendToPrinterData.parts;
  parts.forEach((p, i) => {
    if (p.part_id === partCode && rows[i]) rows[i].classList.add('stp-part-active');
  });

  // Re-render the plates section filtered to this part
  const sec = document.getElementById('stp-plates-section');
  if (sec) {
    sec.innerHTML = renderPlatesForPart(
      partCode,
      sendToPrinterData.plates,
      sendToPrinterData.parts,
      sendToPrinterData.relatedParts,
      sendToPrinterData.fileName
    );
  }

  // If this part has a default plate set, auto-select it
  const partObj = parts.find(p => p.part_id === partCode);
  if (partObj && partObj.default_plate) {
    selectedPlate = partObj.default_plate;
    document.querySelectorAll('.stp-plate-btn').forEach(b => {
      b.classList.toggle('selected', b.dataset.plate == String(partObj.default_plate));
    });
  }

  // Auto-select the best printer AND pre-fill its AMS slot selection for
  // every required filament. Multi-color parts rank each idle printer by
  // total nearest-color distance across all required colors (each tray can
  // only be claimed once) so a two-color part prefers a printer that has
  // both colors over one that only has one.
  autoSelectPrinterAndSlots(partCode);

  refreshFilamentMapping();
  updateSendButton();
}

// Required filament hexes for the currently-selected part/plate. When a
// plate is selected, use the sliced filament metadata (that's what the
// printer actually runs). Otherwise fall back to the BOM part's color(s)
// via the filament palette. Deduplicates by (color, type) so that two
// identical filaments in a slice don't claim two AMS slots.
function currentRequiredHexes(partCode) {
  if (selectedPlate) {
    const filaments = getSelectedPlateFilaments();
    const seen = new Set();
    const hexes = [];
    for (const f of filaments) {
      if (!f.color) continue;
      const k = `${f.color.toLowerCase()}|${(f.type || '').toLowerCase()}`;
      if (seen.has(k)) continue;
      seen.add(k);
      hexes.push(f.color);
    }
    if (hexes.length > 0) return hexes;
  }
  const part = sendToPrinterData.parts.find(p => p.part_id === partCode);
  if (!part) return [];
  const seen = new Set();
  const hexes = [];
  for (const name of partColors(part)) {
    const h = paletteHex(name);
    if (!h || h.toLowerCase() === '#444') continue;
    const k = h.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    hexes.push(h);
  }
  return hexes;
}

// Greedy total cost: assign each required hex to its nearest remaining tray
// (no re-use). Infinity if the printer has fewer filled trays than colors.
function printerCoverageCost(printer, requiredHexes) {
  const trays = getPrinterTrays(printer).filter(t => !t.empty && t.hex);
  if (trays.length < requiredHexes.length) return Infinity;
  const available = trays.slice();
  let total = 0;
  for (const hex of requiredHexes) {
    let bestIdx = -1, bestDist = Infinity;
    for (let i = 0; i < available.length; i++) {
      const d = colorDistance(hex, available[i].hex);
      if (d < bestDist) { bestDist = d; bestIdx = i; }
    }
    if (bestIdx < 0) return Infinity;
    available.splice(bestIdx, 1);
    total += bestDist;
  }
  return total;
}

// Pick the idle printer with the lowest coverage cost, then claim the
// matching tray slots on it. Writes selectedPrinter + selectedSlots and
// refreshes the UI. No-op when no idle printer can cover every color.
function autoSelectPrinterAndSlots(partCode) {
  const requiredHexes = currentRequiredHexes(partCode);
  if (requiredHexes.length === 0) return;

  const printers = getPrinters().filter(isIdle);
  let bestPrinter = null, bestCost = Infinity;
  for (const printer of printers) {
    const cost = printerCoverageCost(printer, requiredHexes);
    if (cost < bestCost) { bestCost = cost; bestPrinter = printer.name; }
  }
  if (!bestPrinter || bestCost === Infinity) return;

  selectedPrinter = bestPrinter;
  selectedSlots.clear();

  // Re-run the same greedy assignment on the winner to pick concrete slots.
  const printer = getPrinterByName(bestPrinter);
  const available = getPrinterTrays(printer).filter(t => !t.empty && t.hex).slice();
  for (const hex of requiredHexes) {
    let bestIdx = -1, bestDist = Infinity;
    for (let i = 0; i < available.length; i++) {
      const d = colorDistance(hex, available[i].hex);
      if (d < bestDist) { bestDist = d; bestIdx = i; }
    }
    if (bestIdx >= 0) {
      selectedSlots.add(available.splice(bestIdx, 1)[0].key);
    }
  }
  refreshPrinterSelectionUI();
}

async function toggleDefaultPlate(plateNumber) {
  if (!selectedPartCode) return;
  const product = sendToPrinterData.product;
  if (!product) return;

  const part = sendToPrinterData.parts.find(p => p.part_id === selectedPartCode);
  if (!part) return;

  // If it's already the default, clicking again clears the default (toggle)
  const isCurrentlyDefault = part.default_plate === plateNumber;
  const newPlate = isCurrentlyDefault ? null : plateNumber;

  // Defaults apply per-plate, not per-part: if silver1, silver2, silver3 all
  // sit on the same plate, marking that plate as the default for silver1
  // also marks it for silver2 and silver3 — otherwise the default badge
  // would vanish the moment the user clicks a sibling part. Find every BOM
  // part that appears on this plate and update them in lockstep.
  const plate = sendToPrinterData.plates.find(p => p.number === plateNumber);
  const codesOnPlate = new Set();
  for (const e of (plate?.parts || [])) {
    if (e.code) codesOnPlate.add(e.code);
    else if (e.codes) e.codes.forEach(c => codesOnPlate.add(c));
  }
  const partsToUpdate = sendToPrinterData.parts.filter(p =>
    p.part_id === selectedPartCode || codesOnPlate.has(p.part_id)
  );

  try {
    await Promise.all(partsToUpdate.map(p =>
      fetch('/api/bom/default-plate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          product_id: product.id,
          part_id: p.part_id,
          plate_number: newPlate,
        }),
      }).then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);
        p.default_plate = newPlate;
      })
    ));
    // Re-render plates section so stars + selection update
    const sec = document.getElementById('stp-plates-section');
    if (sec) {
      sec.innerHTML = renderPlatesForPart(
        selectedPartCode,
        sendToPrinterData.plates,
        sendToPrinterData.parts,
        sendToPrinterData.relatedParts,
        sendToPrinterData.fileName
      );
    }
    // Also auto-select the new default plate
    if (newPlate) {
      selectedPlate = newPlate;
      document.querySelectorAll('.stp-plate-btn').forEach(b => {
        b.classList.toggle('selected', b.dataset.plate == String(newPlate));
      });
      updateSendButton();
    }
  } catch (e) {
    alert('Failed to set default plate: ' + e.message);
  }
}

function renderPlatesForPart(partCode, plates, parts, relatedParts, fileName) {
  const matching = plates.filter(plate => {
    const entries = plate.parts || [];
    if (entries.length > 0) {
      // entry.code is the server-resolved single code (color-matched against
      // the plate's actual filament). Match ONLY on the resolved code — a
      // multi-code STL on a yellow-filament plate resolves to the yellow
      // variant and must not show up when the user clicked the red variant.
      // Only fall back to entry.codes when resolution couldn't happen
      // (e.g. the plate had no filament info to match against).
      return entries.some(e => {
        if (e.code) return e.code === partCode;
        return e.codes && e.codes.includes(partCode);
      });
    }
    const parsed = (typeof parsePlateName === 'function') ? parsePlateName(plate.name) : [];
    return parsed.some(e => e.partCode === partCode);
  });
  if (matching.length === 0) {
    return '<div class="stp-section"><p class="stp-no-printers">No plates contain this part.</p></div>';
  }
  return `
    <div class="stp-section">
      <label class="stp-label">Plates containing this part (${matching.length})</label>
      <div class="stp-plates">
        ${matching.map(p => renderPlateButton(p, parts, relatedParts)).join('')}
      </div>
    </div>
  `;
}

function refreshPrinterSelectionUI() {
  document.querySelectorAll('.stp-printer-card').forEach(card => {
    card.classList.toggle('selected', card.dataset.printer === selectedPrinter);
  });
  document.querySelectorAll('.stp-slot-btn').forEach(btn => {
    btn.classList.toggle('selected', selectedSlots.has(btn.dataset.slotKey));
  });
}

function updateSendButton() {
  const btn = document.getElementById('stp-send');
  if (!btn) return;
  if (selectedPlate && selectedPrinter) {
    const plateName = sendToPrinterData.plates.find(p => p.number === selectedPlate)?.name || `Plate ${selectedPlate}`;
    btn.disabled = false;
    btn.textContent = `🖨️ Print "${plateName}" on ${selectedPrinter}`;
  } else if (selectedPlate) {
    btn.disabled = true; btn.textContent = 'Select a printer';
  } else if (selectedPrinter) {
    btn.disabled = true; btn.textContent = 'Select a plate';
  } else {
    btn.disabled = true; btn.textContent = 'Select a plate and printer';
  }
}

// Heuristic — Bambu reports last bed target temp; SuperTack runs cooler.
// Mirrors the inference used on the printers page.
function inferPrinterBedType(printer) {
  const last = printer?.last_bed_target;
  if (typeof last !== 'number') return null;
  return last <= 45 ? 'supertak' : 'textured';
}

async function executeSendToPrinter() {
  const log = (...a) => console.log('[stp]', ...a);
  log('execute clicked', { selectedPlate, selectedPrinter, file: sendToPrinterData.fileName });

  if (!selectedPlate || !selectedPrinter) {
    setModalStatus('error', `Pick a plate and a printer first (plate=${selectedPlate ?? '—'}, printer=${selectedPrinter ?? '—'}).`);
    return;
  }
  log('past plate/printer guard');

  if (sendToPrinterData.hasSlicedFile === false) {
    setModalStatus('error', 'This product has no sliced file yet. The printer can only accept sliced .gcode.3mf files. Slice the preslice in Bambu Studio and drop the export into the product folder.');
    return;
  }

  const printer = getPrinters().find(p => p.name === selectedPrinter);
  const fileBed = (sendToPrinterData.file?.bedType || '').toLowerCase();
  const printerBed = inferPrinterBedType(printer);
  log('printer ctx', { hasPrinter: !!printer, connected: printer?.connected, state: printer?.gcode_state, fileBed, printerBed });

  // Pre-flight: build plate mismatch.  confirm() is wrapped because Safari
  // and some Chrome configs silently auto-dismiss subsequent confirms after
  // the first user-gesture in an async chain — we want a clear log line
  // either way, never a black-box stall.
  if (fileBed && printerBed && fileBed !== printerBed) {
    log('plate-mismatch confirm firing');
    let proceed = false;
    try {
      proceed = confirm(
        `Build plate mismatch:\n\n` +
        `  File expects: ${fileBed}\n` +
        `  Printer ${selectedPrinter} appears to have: ${printerBed}\n\n` +
        `Send anyway?`
      );
    } catch (e) { log('plate-mismatch confirm threw', e); proceed = true; }
    log('plate-mismatch confirm result', proceed);
    if (!proceed) {
      setModalStatus('warn', 'Cancelled — plate mismatch.');
      return;
    }
  }

  // Bambu cannot accept a print while busy
  const idle = printer && printer.connected && ['IDLE','FINISH','FAILED'].includes(printer.gcode_state);
  if (!idle) {
    log('idle confirm firing', { connected: printer?.connected, state: printer?.gcode_state });
    let proceed = false;
    try {
      proceed = confirm(
        `${selectedPrinter} is currently ${printer?.gcode_state || 'unavailable'}.\n` +
        `It will likely reject the job. Send anyway?`
      );
    } catch (e) { log('idle confirm threw', e); proceed = true; }
    log('idle confirm result', proceed);
    if (!proceed) {
      setModalStatus('warn', `Cancelled — ${selectedPrinter} is ${printer?.gcode_state || 'unavailable'}.`);
      return;
    }
  }
  setModalStatus('info', `Uploading ${sendToPrinterData.fileName} to ${selectedPrinter}…`);
  log('past gates, computing AMS mapping');

  // Build ams_mapping ordered by filament id (Bambu indexes this array by
  // filament position: index 0 = tray for filament 1, etc.). For any filament
  // without an assigned tray, use -1; for filament-id gaps, also -1.
  let amsSlots = [];
  let mapping;
  try { mapping = computeAmsMapping(); }
  catch (e) {
    log('computeAmsMapping threw', e);
    setModalStatus('error', `AMS mapping computation failed: ${e.message}. See console for details.`);
    return;
  }
  log('ams mapping', { assignments: mapping?.assignments?.length, unmapped: mapping?.assignments?.filter(a => !a.tray).length });
  if (mapping && mapping.assignments.length > 0) {
    const maxId = Math.max(...mapping.assignments.map(a => a.filamentId));
    amsSlots = Array(maxId).fill(-1);
    for (const a of mapping.assignments) {
      if (a.tray) {
        amsSlots[a.filamentId - 1] = { unit: a.tray.unit, slot: a.tray.slot };
      }
    }
    const unmapped = mapping.assignments.filter(a => !a.tray);
    if (unmapped.length > 0) {
      log('ams unmapped confirm firing', unmapped.length);
      let proceed = false;
      try {
        proceed = confirm(
          `${unmapped.length} filament${unmapped.length === 1 ? '' : 's'} not mapped to an AMS slot.\n\n` +
          `Missing: ${unmapped.map(a => a.filamentColor).join(', ')}\n\n` +
          `Click more AMS slots on ${selectedPrinter} to fix, or send anyway?`
        );
      } catch (e) { log('ams confirm threw', e); proceed = true; }
      log('ams unmapped confirm result', proceed);
      if (!proceed) {
        setModalStatus('warn', 'Cancelled — incomplete AMS mapping.');
        return;
      }
    }
  } else {
    // Fallback: no plate filaments parsed (shouldn't happen for sliced files),
    // fall back to raw click order.
    amsSlots = [...selectedSlots].map(key => {
      const [, unit, slot] = key.split(':');
      return { unit: parseInt(unit, 10), slot: parseInt(slot, 10) };
    });
  }

  const btn = document.getElementById('stp-send');
  if (!btn) {
    log('ERROR: send button missing from DOM at fetch time');
    return;
  }
  btn.disabled = true;
  btn.textContent = '⏳ Uploading & starting print...';

  try {
    // Reprint mode: skip credit context entirely. The order is already done;
    // we just want a fresh physical part. No tracker job is registered, so no
    // overflow lands in spare-parts and the once-per-order packing-slip gate
    // (which keys off creditOrderId on the server) won't fire.
    const isReprint = !!sendToPrinterData.reprintMode;
    const postBody = {
      fileName: sendToPrinterData.fileName,
      printerName: selectedPrinter,
      plate: selectedPlate,
      useAms: document.getElementById('stp-ams')?.checked ?? true,
      bedLevelling: document.getElementById('stp-levelling')?.checked ?? true,
      timelapse: document.getElementById('stp-timelapse')?.checked ?? false,
      amsSlots,
      bedType: fileBed || null,
      // Part credit context — tracker uses this to stamp printed counts
      // when the printer reports FINISH for this subtask.
      orderId: isReprint ? null : sendToPrinterData.orderId,
      itemIndex: isReprint ? null : sendToPrinterData.itemIndex,
      plateParts: isReprint ? [] : buildPlateCredits(),
      // Telemetry — per-filament grams used on this plate, for the jobs log
      // + cost calculation server-side. Derived from the sliced 3MF.
      plateFilaments: getSelectedPlateFilaments(),
    };
    const startedAt = Date.now();
    log('POST /api/send-to-printer firing', { reprintMode: isReprint, fileName: postBody.fileName, plate: postBody.plate, amsSlots: postBody.amsSlots });
    const res = await fetch('/api/send-to-printer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(postBody),
    });
    log('POST returned', { status: res.status, ms: Date.now() - startedAt });

    let data;
    try { data = await res.json(); } catch { data = { error: `HTTP ${res.status}` }; }
    log('response', res.status, data);

    if (res.ok && data.success !== false && !data.error) {
      btn.textContent = '✅ Print started!';
      btn.style.background = 'rgba(0, 255, 136, 0.2)';
      btn.style.borderColor = 'rgba(0, 255, 136, 0.5)';
      setModalStatus('ok', `Print started on ${selectedPrinter}, plate ${selectedPlate}.`);

      // First successful send for this queue item flips the order item from
      // 'new' → 'in-progress' on the board. Skipped items (the user closes
      // the modal without ever sending) stay in New. The flip request is
      // idempotent so re-sending another plate is a no-op server-side.
      // Skipped entirely in reprint mode — the item is already 'printed' and
      // a reprint must not demote it.
      const qIdx = queueIndex;
      if (!isReprint && qIdx >= 0 && modalQueue[qIdx] && !modalQueue[qIdx].started) {
        modalQueue[qIdx].started = true;
        const q = modalQueue[qIdx];
        fetch('/api/orders/print-status', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            orderIds: [],
            itemSelections: { [q.orderId]: [q.itemIndex] },
            printStatus: 'in-progress',
          }),
        }).catch(() => { /* non-fatal — board will catch up on next poll */ });
      }

      // Server has now incremented partsProgress.printing for the credited
      // parts — pull fresh state so the pills flip to "printing" immediately
      // without waiting for the next poll tick.
      if (typeof window.fetchState === 'function') {
        window.fetchState().then(() => { if (typeof renderOrders === 'function') renderOrders(); }).catch(() => {});
      }

      // Auto-advance: if there's another queue item, hop to it after a brief
      // pause so the user can see the success state. If the user manually
      // navigated to a different queue item during that pause, leave them
      // there instead of yanking the modal back. If this was the last item
      // (or single-item open) just close the modal.
      const hasNext = qIdx >= 0 && qIdx < modalQueue.length - 1;
      if (hasNext) {
        setTimeout(() => {
          if (queueIndex === qIdx) switchQueueItem(qIdx + 1);
        }, 1500);
      } else {
        setTimeout(closeModal, 2500);
      }
    } else {
      const msg = data.error || data.message || `HTTP ${res.status}`;
      btn.textContent = `❌ ${msg.slice(0, 80)}`;
      btn.title = msg;
      btn.style.background = 'rgba(255, 68, 68, 0.2)';
      btn.style.borderColor = 'rgba(255, 68, 68, 0.5)';
      btn.disabled = false;
      setModalStatus('error', `${selectedPrinter} rejected: ${msg}`);
      setTimeout(() => {
        btn.style.background = ''; btn.style.borderColor = ''; btn.title = '';
        updateSendButton();
      }, 5000);
    }
  } catch (e) {
    log('fetch failed', e);
    btn.textContent = `❌ ${e.message}`;
    btn.disabled = false;
    setModalStatus('error', `Network error: ${e.message}`);
  }
}

// Show a status banner inside the modal so the user can see what happened
// even when the action silently aborts (canceled confirm, missing pick, etc).
function setModalStatus(level, msg) {
  let bar = document.getElementById('stp-status');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'stp-status';
    bar.className = 'stp-status';
    const modal = document.querySelector('.stp-modal');
    if (modal) modal.insertBefore(bar, modal.querySelector('.stp-section'));
  }
  bar.className = 'stp-status stp-status-' + level;
  bar.textContent = msg;
  console.log('[stp:status]', level, msg);
}

// Mark a part (or every part of the item, when partId is omitted) as printed.
// Hits the server, which updates partsProgress, auto-promotes the order's
// status if needed, and — on the very first activity for the order — fires
// the once-per-order packing slip print on Brother @ PrintPi.
async function markPartPrinted(partId) {
  const { orderId, itemIndex, reprintMode } = sendToPrinterData;
  if (reprintMode) return;
  if (!orderId || itemIndex == null) {
    setModalStatus('error', 'Cannot mark printed without an order context.');
    return;
  }
  try {
    const res = await fetch('/api/orders/parts/mark-printed', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId, itemIndex, partId: partId || null }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) throw new Error(data.error || `HTTP ${res.status}`);

    // Reflect server state into the live modal data so renderSendToPrinterModal
    // shows the new badges/buttons immediately. Mirror onto state.orders too
    // so the orders board catches up on its next render without waiting for
    // a poll.
    if (data.partsProgress) {
      sendToPrinterData.partsProgress = data.partsProgress;
      const hit = typeof window.getOrderItem === 'function'
        ? window.getOrderItem(orderId, itemIndex) : null;
      if (hit) {
        hit.item.partsProgress = data.partsProgress;
        if (data.printStatus) hit.order.printStatus = data.printStatus;
        if (Array.isArray(data.printedItems)) hit.order.printedItems = data.printedItems;
      }
    }
    renderSendToPrinterModal();
    if (data.packingSlipFired) {
      setModalStatus('ok', 'Marked printed. Packing slip queued on Brother @ PrintPi.');
    } else {
      setModalStatus('ok', partId ? 'Part marked as printed.' : 'All parts marked as printed.');
    }
    // Pull the latest state and re-render the board so the order can hop tabs.
    if (typeof window.fetchState === 'function') {
      window.fetchState().then(() => {
        if (typeof renderOrders === 'function') renderOrders();
      }).catch(() => {});
    }
  } catch (e) {
    setModalStatus('error', `Mark printed failed: ${e.message}`);
  }
}

// ---------- Modal helpers ----------
function showModal(html) {
  let overlay = document.getElementById('stp-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'stp-overlay';
    overlay.className = 'stp-overlay';
    overlay.onclick = (e) => { if (e.target === overlay) closeModal(); };
    document.body.appendChild(overlay);
  }
  overlay.innerHTML = html;
  overlay.style.display = 'flex';
}

function closeModal() {
  const overlay = document.getElementById('stp-overlay');
  if (overlay) overlay.style.display = 'none';
  // Reset queue context so the next ad-hoc open isn't haunted by a stale queue
  modalQueue = [];
  queueIndex = -1;
}

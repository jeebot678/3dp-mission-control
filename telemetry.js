// Business telemetry.
//
// Wraps writes + aggregation for the two telemetry tables in catalog.db:
//   - print_jobs_log    (one row per plate sent through our interface)
//   - printer_state_log (one row per printer-state interval, open or closed)
//
// No polling, no mutation of live state — just bookkeeping. Callers hand us
// events as they happen ("job sent", "job resolved", "printer went into state
// X"), and we append/update rows. The dashboard reads back via getOverview().
//
// Cost model: at send time we resolve a filament's $/g from the
// parts_list row matching (color, material, category='3d_filament'). That
// price is snapshotted onto the log row so later edits to parts_list don't
// rewrite history. Unmatched filaments contribute weight but 0 cost.

const catalogDb = require('./db');

const FILAMENT_UNIT_GRAMS = 1000;  // parts_list.price_per_unit is $/spool = $/kg

function getDb() {
  try {
    return catalogDb.getDb();
  } catch {
    return null;
  }
}

// Helpers ---------------------------------------------------------------

function nowMs() { return Date.now(); }

function normalize(s) { return String(s == null ? '' : s).trim().toLowerCase(); }

function parseHex(str) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(str || '').trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return { r: (n >> 16) & 0xff, g: (n >> 8) & 0xff, b: n & 0xff };
}

function rgbDistanceSq(a, b) {
  if (!a || !b) return Infinity;
  return (a.r - b.r) ** 2 + (a.g - b.g) ** 2 + (a.b - b.b) ** 2;
}

// Slicer hex and stocked-filament hex often drift: Bambu Studio may write
// `#000000` for a spool whose actual brand hex is `#1A1A1A`, or a beige
// `#DCCD9A` against a catalog beige of `#F5DEB3`. Anything within this
// squared-RGB distance counts as the same filament (≈ 60-unit RGB radius,
// below that typical black/grey/white buckets don't collide).
const HEX_DISTANCE_TOLERANCE_SQ = 60 * 60 * 3;

// Filament color may come in as either a hex string (`#RRGGBB`, from the
// slicer / 3MF metadata) or a human-readable name (`White`, from manual
// entry). We try, in order: exact hex match on parts_list.hex, exact name
// match on parts_list.color, then nearest-hex fallback (bounded) to cope
// with small drift between the slicer's palette and the catalog.
function resolveFilamentPrice(db, filament) {
  if (!filament || !filament.color) return null;
  const raw = String(filament.color).trim();
  const material = normalize(filament.type);

  const rowsFor = (whereCol, whereVal) => db.prepare(`
    SELECT price_per_unit FROM parts_list
    WHERE category = '3d_filament' AND price_per_unit IS NOT NULL
      AND LOWER(TRIM(${whereCol})) = ?
      AND (material IS NULL OR LOWER(TRIM(material)) = ?)
    ORDER BY (material IS NOT NULL) DESC
    LIMIT 1
  `).all(whereVal, material);

  // 1. Hex lookup — slicer-provided colors look like "#FFFFFF".
  const reqRgb = parseHex(raw);
  if (reqRgb) {
    const hexLower = ('#' + raw.replace(/^#/, '')).toLowerCase();
    const rows = rowsFor('hex', hexLower);
    if (rows.length > 0 && Number.isFinite(rows[0].price_per_unit)) {
      return rows[0].price_per_unit;
    }
  }

  // 2. Name lookup — manual/legacy data.
  const nameRows = rowsFor('color', normalize(raw));
  if (nameRows.length > 0 && Number.isFinite(nameRows[0].price_per_unit)) {
    return nameRows[0].price_per_unit;
  }

  // 3. Nearest-hex fallback — slicer drift (Bambu's "pure black" vs
  // our spool's "Basic Black"). Prefer same material when there's one.
  if (reqRgb) {
    const candidates = db.prepare(`
      SELECT color, hex, material, price_per_unit FROM parts_list
      WHERE category = '3d_filament' AND price_per_unit IS NOT NULL AND hex IS NOT NULL
    `).all();
    let best = null, bestDist = Infinity;
    for (const c of candidates) {
      const candRgb = parseHex(c.hex);
      if (!candRgb) continue;
      const materialMatches = !c.material || normalize(c.material) === material;
      const dist = rgbDistanceSq(reqRgb, candRgb) + (materialMatches ? 0 : 1);
      if (dist < bestDist) { bestDist = dist; best = c; }
    }
    if (best && bestDist <= HEX_DISTANCE_TOLERANCE_SQ && Number.isFinite(best.price_per_unit)) {
      return best.price_per_unit;
    }
  }
  return null;
}

function computeFilamentCostEntries(db, filaments) {
  if (!Array.isArray(filaments)) return { entries: [], totalGrams: 0, totalCost: 0 };
  const entries = [];
  let totalGrams = 0;
  let totalCost = 0;
  for (const f of filaments) {
    const grams = Number(f.used_g) || 0;
    const pricePerUnit = resolveFilamentPrice(db, f);
    const cost = pricePerUnit != null ? (grams / FILAMENT_UNIT_GRAMS) * pricePerUnit : null;
    totalGrams += grams;
    if (cost != null) totalCost += cost;
    entries.push({
      id: f.id,
      color: f.color || null,
      type: f.type || null,
      grams,
      used_m: Number(f.used_m) || 0,
      price_per_unit: pricePerUnit,
      cost,
    });
  }
  return { entries, totalGrams, totalCost };
}

// Print-jobs log --------------------------------------------------------

// Called when the /api/send-to-printer endpoint successfully hands a plate to
// a printer. Creates a 'pending' row in print_jobs_log. Returns the inserted
// row id, or null if the DB write fails (non-fatal for the caller).
function logJobSent({
  trackerJobId,
  printerName,
  fileName,
  plate,
  filaments,
  orderId,
  itemIndex,
  via,
  startedAt,
}) {
  try {
    const db = getDb();
    if (!db) return null;
    const { entries, totalGrams, totalCost } = computeFilamentCostEntries(db, filaments);
    const stmt = db.prepare(`
      INSERT INTO print_jobs_log
        (tracker_job_id, printer_name, file_name, plate_number, started_at,
         outcome, total_weight_g, total_cost, filaments_json, order_id, item_index, via)
      VALUES (@tracker_job_id, @printer_name, @file_name, @plate_number, @started_at,
              'pending', @total_weight_g, @total_cost, @filaments_json, @order_id, @item_index, @via)
    `);
    const result = stmt.run({
      tracker_job_id: trackerJobId || null,
      printer_name: printerName,
      file_name: fileName || null,
      plate_number: Number.isFinite(Number(plate)) ? Number(plate) : null,
      started_at: Number(startedAt) || nowMs(),
      total_weight_g: totalGrams || null,
      total_cost: entries.some(e => e.cost != null) ? totalCost : null,
      filaments_json: JSON.stringify(entries),
      order_id: orderId || null,
      item_index: Number.isInteger(itemIndex) ? itemIndex : null,
      via: via || null,
    });
    return result.lastInsertRowid;
  } catch (e) {
    console.error('[telemetry] logJobSent failed:', e.message);
    return null;
  }
}

// Called by print-job-tracker when a job reaches a terminal state.
function logJobResolved(trackerJobId, outcome, finishedAt) {
  try {
    const db = getDb();
    if (!db || !trackerJobId) return;
    db.prepare(`
      UPDATE print_jobs_log
      SET outcome = ?, finished_at = ?
      WHERE tracker_job_id = ? AND finished_at IS NULL
    `).run(outcome || 'succeeded', Number(finishedAt) || nowMs(), trackerJobId);
  } catch (e) {
    console.error('[telemetry] logJobResolved failed:', e.message);
  }
}

// Printer state log -----------------------------------------------------

// Collapse Bambu gcode_state strings into the four buckets we aggregate on.
function bucketizeGcodeState(gcodeState, connected) {
  if (connected === false) return 'offline';
  const s = String(gcodeState || '').toUpperCase();
  if (s === 'RUNNING' || s === 'PREPARE' || s === 'SLICING' || s === 'PAUSE') return 'printing';
  if (s === 'FAILED' || s === 'ERROR') return 'failed';
  return 'idle';
}

// Close the currently-open interval for this printer (if any) and open a new
// one. If the new state matches the open one, no-op. Safe to call on every
// poll tick — it only writes on actual transitions.
function logPrinterState(printerName, state, ts) {
  try {
    const db = getDb();
    if (!db || !printerName) return;
    const now = Number(ts) || nowMs();

    const open = db.prepare(`
      SELECT id, state FROM printer_state_log
      WHERE printer_name = ? AND ended_at IS NULL
      ORDER BY started_at DESC
      LIMIT 1
    `).get(printerName);

    if (open && open.state === state) return;  // no transition

    const tx = db.transaction(() => {
      if (open) {
        db.prepare(`UPDATE printer_state_log SET ended_at = ? WHERE id = ?`)
          .run(now, open.id);
      }
      db.prepare(`
        INSERT INTO printer_state_log (printer_name, state, started_at)
        VALUES (?, ?, ?)
      `).run(printerName, state, now);
    });
    tx();
  } catch (e) {
    console.error('[telemetry] logPrinterState failed:', e.message);
  }
}

// Aggregation -----------------------------------------------------------

// Return dashboard-ready stats for a given window (ms).
// windowMs = null ⇒ lifetime.
function getOverview({ windowMs = null, now = null } = {}) {
  const db = getDb();
  const nowTs = Number(now) || nowMs();
  const sinceTs = windowMs ? nowTs - windowMs : 0;

  if (!db) {
    return {
      plates: 0,
      grams: 0,
      cost: 0,
      jobsByOutcome: {},
      perPrinter: [],
      uptime: [],
      since: sinceTs,
      now: nowTs,
    };
  }

  // Plate / filament / cost totals.
  const totals = db.prepare(`
    SELECT
      COUNT(*) AS plates,
      COALESCE(SUM(total_weight_g), 0) AS grams,
      COALESCE(SUM(total_cost), 0) AS cost
    FROM print_jobs_log
    WHERE started_at >= ?
  `).get(sinceTs);

  const outcomes = db.prepare(`
    SELECT outcome, COUNT(*) AS n
    FROM print_jobs_log
    WHERE started_at >= ?
    GROUP BY outcome
  `).all(sinceTs);

  const jobsByOutcome = {};
  for (const r of outcomes) jobsByOutcome[r.outcome] = r.n;

  const perPrinter = db.prepare(`
    SELECT printer_name, COUNT(*) AS plates,
           COALESCE(SUM(total_weight_g), 0) AS grams,
           COALESCE(SUM(total_cost), 0) AS cost
    FROM print_jobs_log
    WHERE started_at >= ?
    GROUP BY printer_name
    ORDER BY plates DESC
  `).all(sinceTs);

  // Uptime: sum printing durations per printer within [sinceTs, nowTs]. Open
  // rows (ended_at IS NULL) are clipped to nowTs. Closed rows may straddle
  // the window boundary, so we clamp both ends.
  const uptimeRows = db.prepare(`
    SELECT
      printer_name,
      state,
      MAX(started_at, ?) AS clip_start,
      COALESCE(ended_at, ?) AS clip_end
    FROM printer_state_log
    WHERE COALESCE(ended_at, ?) >= ? AND started_at <= ?
  `).all(sinceTs, nowTs, nowTs, sinceTs, nowTs);

  const uptimeByPrinter = new Map();
  for (const r of uptimeRows) {
    const dur = Math.max(0, r.clip_end - r.clip_start);
    if (!uptimeByPrinter.has(r.printer_name)) {
      uptimeByPrinter.set(r.printer_name, { printer_name: r.printer_name, printing_ms: 0, idle_ms: 0, offline_ms: 0, failed_ms: 0 });
    }
    const bucket = uptimeByPrinter.get(r.printer_name);
    if (r.state === 'printing') bucket.printing_ms += dur;
    else if (r.state === 'idle') bucket.idle_ms += dur;
    else if (r.state === 'offline') bucket.offline_ms += dur;
    else if (r.state === 'failed') bucket.failed_ms += dur;
  }
  const windowMsEff = windowMs || (nowTs - getEarliestEventTs(db) || 1);
  const uptime = [...uptimeByPrinter.values()].map(u => ({
    ...u,
    window_ms: windowMsEff,
    printing_pct: windowMsEff > 0 ? u.printing_ms / windowMsEff : 0,
  })).sort((a, b) => b.printing_ms - a.printing_ms);

  return {
    plates: totals.plates || 0,
    grams: totals.grams || 0,
    cost: totals.cost || 0,
    jobsByOutcome,
    perPrinter,
    uptime,
    since: sinceTs,
    now: nowTs,
  };
}

// Earliest timestamp across both tables, for computing a sensible denominator
// when windowMs is null (lifetime). Falls back to 0 if empty.
function getEarliestEventTs(db) {
  try {
    const a = db.prepare(`SELECT MIN(started_at) AS m FROM print_jobs_log`).get();
    const b = db.prepare(`SELECT MIN(started_at) AS m FROM printer_state_log`).get();
    const vals = [a?.m, b?.m].filter(v => Number.isFinite(v));
    return vals.length ? Math.min(...vals) : 0;
  } catch {
    return 0;
  }
}

// Time-series: plates + grams + cost bucketed by day, for charts.
function getDailySeries({ days = 30, now = null } = {}) {
  const db = getDb();
  const nowTs = Number(now) || nowMs();
  const sinceTs = nowTs - days * 86400_000;
  if (!db) return [];

  const rows = db.prepare(`
    SELECT
      CAST((started_at / 86400000) AS INTEGER) AS day_bucket,
      COUNT(*) AS plates,
      COALESCE(SUM(total_weight_g), 0) AS grams,
      COALESCE(SUM(total_cost), 0) AS cost
    FROM print_jobs_log
    WHERE started_at >= ?
    GROUP BY day_bucket
    ORDER BY day_bucket
  `).all(sinceTs);

  // Fill gaps so charts have contiguous x axis.
  const out = [];
  const startDay = Math.floor(sinceTs / 86400_000);
  const endDay = Math.floor(nowTs / 86400_000);
  const byDay = new Map(rows.map(r => [r.day_bucket, r]));
  for (let d = startDay; d <= endDay; d++) {
    const r = byDay.get(d);
    out.push({
      date_ms: d * 86400_000,
      plates: r?.plates || 0,
      grams: r?.grams || 0,
      cost: r?.cost || 0,
    });
  }
  return out;
}

// Heatmap -----------------------------------------------------------------

// Production density heatmap. For each bucket within [start_ms, end_ms],
// returns the total ms across all printers spent in `printing` (numerator),
// and total ms in any non-`offline` state (denominator = capacity). Capacity
// excludes printers we couldn't reach during that bucket — the user wanted
// disconnected printers to NOT count toward what we "could have printed."
//
// Each printer_state_log row is clipped to the window first, then to the
// bucket boundaries it overlaps. Open intervals (ended_at IS NULL) are
// clipped to nowTs so we count up-to-the-second.
function getHeatmap({ start_ms, end_ms, bucket_size_ms, now = null } = {}) {
  const db = getDb();
  const nowTs = Number(now) || nowMs();
  const startTs = Number(start_ms);
  const endTsRaw = Number(end_ms);
  const bucket = Number(bucket_size_ms);
  if (!Number.isFinite(startTs) || !Number.isFinite(endTsRaw) || !Number.isFinite(bucket) || bucket <= 0 || endTsRaw <= startTs) {
    return { buckets: [] };
  }
  // Don't count time after "now" toward capacity — future hours should
  // render as empty cells, not as 0% utilization of a fake capacity.
  const endTs = Math.min(endTsRaw, nowTs);

  const bucketCount = Math.ceil((endTsRaw - startTs) / bucket);
  const buckets = new Array(bucketCount);
  for (let i = 0; i < bucketCount; i++) {
    const bStart = startTs + i * bucket;
    const bEnd = Math.min(bStart + bucket, endTsRaw);
    buckets[i] = { start_ms: bStart, end_ms: bEnd, printing_ms: 0, capacity_ms: 0 };
  }

  if (!db || endTs <= startTs) return { buckets };

  const rows = db.prepare(`
    SELECT
      state,
      MAX(started_at, ?) AS clip_start,
      MIN(COALESCE(ended_at, ?), ?) AS clip_end
    FROM printer_state_log
    WHERE COALESCE(ended_at, ?) >= ? AND started_at <= ?
  `).all(startTs, nowTs, endTs, nowTs, startTs, endTs);

  for (const r of rows) {
    if (!(r.clip_end > r.clip_start)) continue;
    // Find first/last bucket this interval overlaps, then add per-bucket dur.
    const firstIdx = Math.max(0, Math.floor((r.clip_start - startTs) / bucket));
    const lastIdx = Math.min(bucketCount - 1, Math.floor((r.clip_end - startTs - 1) / bucket));
    for (let i = firstIdx; i <= lastIdx; i++) {
      const b = buckets[i];
      const overlap = Math.max(0, Math.min(b.end_ms, r.clip_end) - Math.max(b.start_ms, r.clip_start));
      if (overlap <= 0) continue;
      if (r.state !== 'offline') b.capacity_ms += overlap;
      if (r.state === 'printing') b.printing_ms += overlap;
    }
  }

  return { buckets };
}

module.exports = {
  logJobSent,
  logJobResolved,
  logPrinterState,
  bucketizeGcodeState,
  getOverview,
  getDailySeries,
  getHeatmap,
  computeFilamentCostEntries,
};

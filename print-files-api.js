/**
 * Mission Control Print Files API
 * Handles 3MF file lookup for "Send to Printer".
 */

const { exec, spawn } = require('child_process');
const { promisify } = require('util');
const execAsync = promisify(exec);
const path = require('path');
const fs = require('fs');

// Source of truth for product print files: the configured products volume
// mounted at the configured backup volume. Every lookup is a plain filesystem read.
const DRIVE_PRODUCTS_ROOT = process.env.PRINTGEEK_PRODUCTS_ROOT || path.join(__dirname, 'data', 'products');
const PYTHON = path.join(__dirname, '.venv', 'bin', 'python3');
const SCRIPT = path.join(__dirname, 'lookup_print_file.py');

// Filesystem-only lookups mean there's no network I/O; the parse is a few
// ms. A generous ceiling still helps if the volume happens to be slow.
const PYTHON_TIMEOUT_MS = 60 * 1000;

// Demo product → file mapping
const PRODUCT_FILE_MAP = {};

function findFileName(title) {
  const lower = (title || '').toLowerCase();
  for (const [key, fileName] of Object.entries(PRODUCT_FILE_MAP)) {
    if (lower.includes(key)) return fileName;
  }
  return null;
}

// Legacy /api/print-files/<productTitle> endpoint — no frontend calls it
// anymore (everything uses the SKU-keyed getPrintJobsForSku path below).
// Kept so the route doesn't 500; the TEMP_DIR here is only referenced here.
const LEGACY_TEMP_DIR = '/tmp/printgeek-files';
async function getFileAndPlates(productTitle) {
  const fileName = findFileName(productTitle);
  if (!fileName) {
    return { error: 'No print file mapping found for this product' };
  }
  const cachedPath = path.join(LEGACY_TEMP_DIR, fileName);
  if (fs.existsSync(cachedPath)) {
    try {
      const { stdout } = await execAsync(
        `"${PYTHON}" "${SCRIPT}" "${fileName}"`,
        { timeout: 60000, maxBuffer: 10 * 1024 * 1024 }
      );
      return JSON.parse(stdout.trim());
    } catch (e) { /* fall through */ }
  }
  try {
    const { stdout } = await execAsync(
      `"${PYTHON}" "${SCRIPT}" "${fileName}"`,
      { timeout: 120000, maxBuffer: 10 * 1024 * 1024 }
    );
    return JSON.parse(stdout.trim());
  } catch (e) {
    console.error('Print file lookup error:', e.message);
    return { error: 'Failed to lookup print file' };
  }
}

// At print-send time we get a bare `fileName` (from the earlier print-jobs
// resolution) and need to find its bytes on disk. Historically these files
// lived in /tmp/printgeek-files/ (a Drive-download cache). Now they live
// directly under the local Drive mount — so walk the product folders once,
// cache the result. Scan takes ~1ms on the SSD and only happens on a miss.
let driveFileIndex = null;      // Map<fileName, absolutePath>
let driveFileIndexAt = 0;
const DRIVE_INDEX_TTL_MS = 60 * 1000;

function buildDriveFileIndex() {
  const index = new Map();
  let products;
  try {
    products = fs.readdirSync(DRIVE_PRODUCTS_ROOT, { withFileTypes: true });
  } catch {
    return index;
  }
  // Skip macOS AppleDouble sidecars (`._<name>`) — 4 KB metadata stubs
  // that would otherwise mask the real file in this index.
  const isReal3mf = (f) => f.toLowerCase().endsWith('.3mf') && !f.startsWith('._');
  for (const entry of products) {
    if (!entry.isDirectory()) continue;
    const productDir = path.join(DRIVE_PRODUCTS_ROOT, entry.name);
    // Root: sliced .gcode.3mf files
    try {
      for (const f of fs.readdirSync(productDir)) {
        if (isReal3mf(f)) index.set(f, path.join(productDir, f));
      }
    } catch { /* ignore unreadable folders */ }
    // 3D Files/: preslice .3mf files
    const subDir = path.join(productDir, '3D Files');
    try {
      for (const f of fs.readdirSync(subDir)) {
        if (isReal3mf(f)) index.set(f, path.join(subDir, f));
      }
    } catch { /* no subfolder on this product */ }
  }
  return index;
}

function getCachedFilePath(fileName) {
  // Fast path: recent index hit.
  if (driveFileIndex && Date.now() - driveFileIndexAt < DRIVE_INDEX_TTL_MS) {
    const hit = driveFileIndex.get(fileName);
    if (hit && fs.existsSync(hit)) return hit;
  }
  // Rebuild — new product added, or first call.
  driveFileIndex = buildDriveFileIndex();
  driveFileIndexAt = Date.now();
  const hit = driveFileIndex.get(fileName);
  if (hit && fs.existsSync(hit)) return hit;
  // Fallback: the legacy /tmp cache, for any file that was downloaded before
  // the switch and hasn't been re-resolved from Drive yet.
  const legacy = path.join(LEGACY_TEMP_DIR, fileName);
  return fs.existsSync(legacy) ? legacy : null;
}

const FIND_SLICED_SCRIPT = path.join(__dirname, 'find_sliced_print_file.py');

// In-flight resolutions keyed by `sku|bedType`. Concurrent callers for the
// same key share one Python process, one Drive download, and one subscriber
// list — so double-clicks, SSE retries, and an inline-panel render racing a
// modal open don't each spawn their own pipeline.
const pendingJobs = new Map();

// Result cache keyed by `sku|bedType`. Holds only the parsed-3MF payload
// (the expensive ~80ms Python spawn) — NOT the BOM, NOT the per-call
// disambiguation, NOT relatedParts. Those are re-read from the catalog DB
// on every call so a BOM/part edit shows up immediately without any cache-
// invalidation handshake. On cache hit we still stat() the on-disk 3MF
// and bust the entry if mtime has moved past the cache timestamp — a
// re-slice is picked up automatically, no manual flush.
//
// Errors are not cached so a transient failure can recover next call.
// Also exposed via invalidatePrintJobCache() for callers that already
// know a file changed and want to short-circuit the mtime check.
const resultCache = new Map();  // key → { at: ms, file: <raw python output> }
const RESULT_CACHE_TTL_MS = 5 * 60 * 1000;

function invalidatePrintJobCache(sku, bedType) {
  if (!sku) { resultCache.clear(); return; }
  if (bedType) {
    resultCache.delete(`${sku}|${bedType}`);
  } else {
    // Wipe both bed variants for the SKU.
    resultCache.delete(`${sku}|supertak`);
    resultCache.delete(`${sku}|textured`);
  }
}

/**
 * Spawn find_sliced_print_file.py and resolve with the parsed JSON result.
 * Stage markers emitted on stderr (`STAGE:<name>`) are forwarded to each
 * subscribed onStage callback in real time.
 *
 * Returns a Promise<fileResult> where fileResult is either the parsed JSON
 * from the script, or `{ error: <message> }` on failure/timeout. Non-fatal
 * so the caller can still return catalog/parts data even when Drive lookup
 * fails.
 */
function runFindSliced(folderName, sku, bedType, onStage) {
  return new Promise((resolve) => {
    const proc = spawn(PYTHON, [FIND_SLICED_SCRIPT, folderName, sku, bedType], {
      cwd: __dirname,
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let stderrTail = '';  // non-stage stderr lines, kept for error surface
    let settled = false;

    proc.stdout.on('data', (c) => stdoutChunks.push(c));

    // Parse stderr line-by-line so STAGE: markers fire as the script
    // progresses. Non-stage lines (Python warnings, tracebacks) are kept
    // for the error message if the process fails.
    let stderrBuf = '';
    proc.stderr.on('data', (c) => {
      stderrBuf += c.toString('utf8');
      stderrChunks.push(c);
      let nl;
      while ((nl = stderrBuf.indexOf('\n')) !== -1) {
        const line = stderrBuf.slice(0, nl).trimEnd();
        stderrBuf = stderrBuf.slice(nl + 1);
        if (line.startsWith('STAGE:')) {
          const name = line.slice('STAGE:'.length).trim();
          if (name && typeof onStage === 'function') {
            try { onStage(name); } catch {}
          }
        } else if (line) {
          // Keep a tail of non-stage lines for error reporting.
          stderrTail = (stderrTail + line + '\n').slice(-2000);
        }
      }
    });

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch {}
      finish({ error: `Print-file lookup timed out after ${PYTHON_TIMEOUT_MS / 1000}s` });
    }, PYTHON_TIMEOUT_MS);

    proc.on('error', (e) => finish({ error: `Python spawn failed: ${e.message}` }));

    proc.on('close', (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8').trim();
      if (code !== 0 && !stdout) {
        const tail = stderrTail.trim() || Buffer.concat(stderrChunks).toString('utf8').trim().slice(-2000);
        finish({ error: `Print-file lookup failed (exit ${code})${tail ? `: ${tail}` : ''}` });
        return;
      }
      try {
        finish(JSON.parse(stdout));
      } catch (e) {
        const tail = stderrTail.trim() || stdout.slice(-500);
        finish({ error: `Print-file lookup produced invalid JSON: ${e.message}${tail ? ` — ${tail}` : ''}` });
      }
    });
  });
}

/**
 * Walk a SKU through the catalog → BOM → plate metadata.
 *
 * The sliced production 3MF lives at the *root* of the product folder
 * (named like `ProductName[Supertak][SKU1,SKU2].gcode.3mf`), NOT inside
 * the `3D Files/` subfolder. We derive the product folder from the first
 * path segment of product.file_path and look up by SKU + bed type.
 *
 * Options:
 *   onStage(name)  — invoked for each STAGE:<name> emitted by the Python
 *                    script. Multiple callers (via dedup) each get called.
 */
async function getPrintJobsForSku(rawSku, bedType = 'supertak', options = {}) {
  // eBay forbids duplicate SKUs across variants of one listing, so we suffix
  // them (10802 → 10802A, 10802B). The catalog stores only the 5-digit base,
  // so collapse the suffix before catalog/cache/find-sliced lookups.
  const baseMatch = String(rawSku || '').match(/^(\d{5})/);
  const sku = baseMatch ? baseMatch[1] : rawSku;

  const db = require('./db');
  const product = db.getProductBySku(sku);
  if (!product) return { error: `No product in catalog for SKU "${sku}"` };

  // Bundle products fan out: resolve each component as if it were the
  // top-level lookup, then wrap them under a `bundle: true` envelope so the
  // print modal knows to render N component sections instead of one. We
  // explicitly do NOT merge BOMs or files — components stay separate so the
  // operator picks the right plate per component and the print credits the
  // right product on completion.
  if (product.is_bundle) {
    return resolveBundle(product, bedType, options);
  }

  return resolveSingleProduct(product, bedType, options);
}

/**
 * Resolve the print-job payload for one (non-bundle) product. This is the
 * original getPrintJobsForSku body — kept reusable so bundle resolution can
 * call it per component without duplicating the Python-streaming, caching,
 * color-disambiguation and related-parts wiring.
 */
async function resolveSingleProduct(product, bedType, options) {
  const db = require('./db');
  const sku = product.sku;
  const cacheKey = `${sku}|${bedType}`;

  // BOM is read fresh on every call so catalog edits (add/remove parts,
  // change quantities, set default plate) flow through immediately. Single
  // indexed SQL read — cheap enough to do unconditionally.
  const parts = db.getPartsForProduct(product.id);

  const { onStage } = options;

  // Only the parsed-3MF payload is cached. On hit, stat the file Python
  // resolved to and bust the entry if the slicer has overwritten it since.
  let fileResult = null;
  const cached = resultCache.get(cacheKey);
  if (cached && Date.now() - cached.at < RESULT_CACHE_TTL_MS) {
    let stillFresh = true;
    const localPath = cached.file?.localPath;
    if (localPath) {
      try {
        const stat = fs.statSync(localPath);
        if (stat.mtimeMs > cached.at) stillFresh = false;
      } catch {
        // File moved/deleted since we cached it — force a re-resolve.
        stillFresh = false;
      }
    }
    if (stillFresh) {
      // Deep-clone so per-call disambiguation mutations don't leak back
      // into the cached object (concurrent callers would otherwise race
      // on entry.code writes).
      fileResult = JSON.parse(JSON.stringify(cached.file));
    } else {
      resultCache.delete(cacheKey);
    }
  }

  if (!fileResult && product.file_path) {
    const folderName = product.file_path.split('/')[0];
    let pending = pendingJobs.get(cacheKey);
    if (!pending) {
      // Fan-out: one promise + a subscriber list. onStage from the first
      // caller goes in; later callers attach by SendMessage-style push.
      const subscribers = new Set();
      const fanStage = (name) => {
        for (const cb of subscribers) { try { cb(name); } catch {} }
      };
      const promise = runFindSliced(folderName, sku, bedType, fanStage)
        .finally(() => pendingJobs.delete(cacheKey));
      pending = { promise, subscribers };
      pendingJobs.set(cacheKey, pending);
    }
    if (typeof onStage === 'function') pending.subscribers.add(onStage);
    try {
      fileResult = await pending.promise;
    } finally {
      if (typeof onStage === 'function') pending.subscribers.delete(onStage);
    }
    // Cache the raw Python output BEFORE we mutate it with disambiguation
    // below, so future hits get a pristine starting point to re-disambiguate
    // against the current DB state.
    if (fileResult && !fileResult.error) {
      resultCache.set(cacheKey, { at: Date.now(), file: JSON.parse(JSON.stringify(fileResult)) });
    }
  }

  // Disambiguate multi-code entries on each plate using filament colors.
  // A multi-code STL (e.g., [03-0125,03-0225] = Red/Yellow Spytron Button)
  // is ONE physical object, but the STL serves multiple color variants.
  // Match each plate entry's candidate codes against the plate's actual
  // filament colors (from slice_info) to pick the single correct code.
  if (fileResult?.plates) {
    // Pre-fetch color info for every candidate code we'll see
    const allCodes = new Set();
    for (const plate of fileResult.plates) {
      for (const entry of (plate.parts || [])) {
        for (const c of (entry.codes || [])) allCodes.add(c);
      }
    }
    const codeRows = allCodes.size ? db.getPartsByCodes([...allCodes]) : [];
    const codeToColorHex = {};
    for (const r of codeRows) {
      codeToColorHex[r.part_id] = resolvePartColorHex(r);
    }

    for (const plate of fileResult.plates) {
      const plateHexes = (plate.filaments || [])
        .map(f => (f.color || '').replace('#','').slice(0,6).toUpperCase())
        .filter(Boolean);
      for (const entry of (plate.parts || [])) {
        const codes = entry.codes || [];
        if (codes.length === 1) {
          entry.code = codes[0];
          continue;
        }
        if (codes.length === 0) continue;
        // Multi-code: pick the code whose BOM color is closest to any filament on this plate.
        let bestCode = codes[0], bestDist = Infinity;
        for (const code of codes) {
          const partHex = codeToColorHex[code];
          if (!partHex) continue;
          for (const fHex of plateHexes) {
            const d = hexDistance(partHex, fHex);
            if (d < bestDist) { bestDist = d; bestCode = code; }
          }
        }
        entry.code = bestCode;
        entry.resolvedFromColor = plateHexes.length > 0;
      }
    }
  }

  // Resolve part codes referenced on plates but NOT in this SKU's BOM —
  // needed so the UI can still render "not needed" rows with names/colors.
  const relatedParts = {};
  if (fileResult?.plates) {
    const bomCodes = new Set(parts.map(p => p.part_id));
    const extraCodes = new Set();
    for (const plate of fileResult.plates) {
      for (const entry of (plate.parts || [])) {
        if (entry.code && !bomCodes.has(entry.code)) extraCodes.add(entry.code);
      }
    }
    if (extraCodes.size > 0) {
      const rows = db.getPartsByCodes([...extraCodes]);
      for (const r of rows) relatedParts[r.part_id] = r;
    }
  }

  return { product, parts, relatedParts, file: fileResult };
}

/**
 * Resolve a bundle: fetch every component via product_bundles, run the
 * single-product resolver on each, and return them as a flat list under
 * `components`. No data is copied — each component carries pointers to its
 * own product row and BOM. Quantity comes from product_bundles.quantity so
 * the print modal can show "×N" next to a component when one bundle ships
 * multiple of the same single (e.g. Mann Co. small 2-pack = 11401 × 2).
 *
 * Stage events are prefixed with the component name so the streaming UI
 * shows progress per component instead of generic "Resolving…" pings.
 *
 * Errors on individual components don't abort the whole bundle — they get
 * attached to that component's slot as `{ error }`. This lets the modal
 * show "this component is missing a sliced file" without blocking print of
 * the other components.
 */
async function resolveBundle(bundleProduct, bedType, options) {
  const db = require('./db');
  const components = db.getBundleComponents(bundleProduct.id);
  if (components.length === 0) {
    return { error: `Bundle ${bundleProduct.sku} has no components in product_bundles` };
  }

  const { onStage } = options;

  // Resolve all components in parallel — they're independent file lookups
  // and the underlying Python helper already dedupes concurrent calls per
  // (sku, bedType), so a bundle that lists the same component twice (e.g.
  // a "2x" Mann Co. pack) doesn't actually fire the lookup twice.
  const resolved = await Promise.all(components.map(async (c) => {
    const componentOnStage = typeof onStage === 'function'
      ? (name) => onStage(`${c.name}${c.variant1 ? ' ' + c.variant1 : ''}: ${name}`)
      : undefined;
    try {
      const out = await resolveSingleProduct(c, bedType, { onStage: componentOnStage });
      // Surface per-component errors inline rather than bubbling up — the
      // operator can still print the components that DID resolve.
      if (out.error) return { quantity: c.quantity, product: c, error: out.error };
      return { quantity: c.quantity, ...out };
    } catch (e) {
      return { quantity: c.quantity, product: c, error: e.message };
    }
  }));

  return {
    bundle: true,
    product: bundleProduct,
    components: resolved,
  };
}

// Extract a concrete hex color for a part. Handles 'Red', '#RRGGBB',
// and 'multi:["Red","Blue"]' (takes the first listed color).
const PALETTE_HEX = {
  red: 'CC1111', black: '000000', white: 'FFFFFF', 'light blue': '88CCFF',
  blue: '1144CC', pink: 'FF66CC', yellow: 'FFEE44', gray: '888888',
  silver: 'C8C8C8', green: '22AA44', orange: 'FF7722', purple: '8844CC',
  brown: '884422', gold: 'EAD24D', 'cobalt blue': '3B5EAB',
  'sunflower yellow': 'FBD604', 'coco brown': '6F5034', beige: 'F5DEB3',
  'dark gray': '545454', 'bambu green': '00AE42', 'lemon yellow': 'FFED29',
  'metallic silver': 'C0C0C0',
};
function resolvePartColorHex(partRow) {
  const c = (partRow.color || '').trim();
  if (!c) return null;
  if (c.startsWith('multi:')) {
    try {
      const arr = JSON.parse(c.slice(6));
      if (Array.isArray(arr) && arr.length) return resolvePartColorHex({ color: arr[0] });
    } catch {}
    return null;
  }
  if (c.startsWith('#')) return c.slice(1, 7).toUpperCase();
  const key = c.toLowerCase();
  if (PALETTE_HEX[key]) return PALETTE_HEX[key];
  // word-level fuzzy (longest match)
  let best = null, bestLen = 0;
  for (const k of Object.keys(PALETTE_HEX)) {
    if (new RegExp(`\\b${k}\\b`).test(key) && k.length > bestLen) { best = k; bestLen = k.length; }
  }
  return best ? PALETTE_HEX[best] : null;
}
function hexDistance(a, b) {
  if (!a || !b) return Infinity;
  const ar = parseInt(a.slice(0,2), 16), ag = parseInt(a.slice(2,4), 16), ab = parseInt(a.slice(4,6), 16);
  const br = parseInt(b.slice(0,2), 16), bg = parseInt(b.slice(2,4), 16), bb = parseInt(b.slice(4,6), 16);
  return (ar-br)**2 + (ag-bg)**2 + (ab-bb)**2;
}

// Server-side mirror of the plate-name parser (just extracts part codes).
function parsePlateNameForCodes(name) {
  if (!name) return [];
  // Legacy: count*CODE[,count*CODE]
  if (/^\s*\d+\s*\*/.test(name)) {
    return name.split(',')
      .map(s => /^\s*\d+\s*\*\s*(.+?)\s*$/.exec(s))
      .filter(Boolean)
      .map(m => m[1]);
  }
  // Typed + multi-part: {PREFIX}_{CODE}x{N}[_{CODE}x{N}...]
  // Accepts SET as well as BULK/SINGLE, and any number of part entries joined
  // by "_". Part codes follow PP-NNNN so regex can safely split them out.
  const typed = /^(BULK|SET|SINGLE)_(.+)$/i.exec(name);
  if (typed) {
    const body = typed[2];
    const codes = [];
    const entryRe = /(\d{2}-\d{4})x\d+/g;
    let m;
    while ((m = entryRe.exec(body)) !== null) codes.push(m[1]);
    return codes;
  }
  return [];
}

/**
 * Resolve a print-target for a part_id (e.g. catalog Print button on a part
 * row). A part isn't directly printable — its physical bytes live inside
 * a parent product's sliced 3MF on a specific plate. We:
 *
 *   1. Find every product whose BOM includes this part_id.
 *   2. Try each candidate's sliced 3MF (via getPrintJobsForSku, which is
 *      already cache-shielded so subsequent calls are instant).
 *   3. Pick the first plate that lists this part_id.
 *
 * Returns the same { product, parts, file, relatedParts } shape the
 * standard SKU resolver returns, plus `pinnedPlate` so the send-to-printer
 * modal can auto-select the correct plate. If no candidate yields a hit,
 * we surface a clear error so the operator knows what's missing — usually
 * a missing BOM link or an unsliced parent product.
 */
async function getPrintJobsForPart(partId, bedType = 'supertak', options = {}) {
  if (!partId) return { error: 'partId required' };
  const dbm = require('./db');
  const conn = dbm.getDb();
  const candidates = conn.prepare(`
    SELECT p.id, p.sku, p.name, p.file_path
    FROM products p
    JOIN product_parts pp ON pp.product_id = p.id
    JOIN parts pa ON pa.id = pp.part_id
    WHERE pa.part_id = ?
      AND p.file_path IS NOT NULL AND p.file_path != ''
    ORDER BY pp.id ASC
  `).all(partId);

  if (candidates.length === 0) {
    return { error: `Part ${partId} isn't in any product's BOM with a sliced file.` };
  }

  // Try each candidate. Most parts live in exactly one product so this is
  // typically a single iteration; the cache absorbs any retries.
  let lastError = null;
  for (const cand of candidates) {
    const result = await getPrintJobsForSku(cand.sku, bedType, options);
    if (result.error) { lastError = result.error; continue; }
    const plates = result.file && result.file.plates;
    if (!Array.isArray(plates) || plates.length === 0) continue;
    const hit = plates.find(pl =>
      Array.isArray(pl.parts) && pl.parts.some(entry =>
        entry.code === partId || (Array.isArray(entry.codes) && entry.codes.includes(partId))
      )
    );
    if (!hit) continue;
    // find_sliced.py emits plate index as `number`. Older code paths read
    // plateNumber/plate too — fall back through all of them so this stays
    // robust if the shape ever shifts.
    return { ...result, pinnedPlate: hit.number || hit.plateNumber || hit.plate || null };
  }
  return { error: lastError
    ? `Part ${partId} found in ${candidates.length} BOM(s) but no sliced plate matched: ${lastError}`
    : `Part ${partId} is in a BOM but isn't on any sliced plate yet.` };
}

module.exports = {
  findFileName,
  getFileAndPlates,
  getPrintJobsForSku,
  getPrintJobsForPart,
  invalidatePrintJobCache,
  getCachedFilePath,
  PRODUCT_FILE_MAP,
};

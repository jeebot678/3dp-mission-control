/**
 * Product cost estimator.
 *
 * Given a product in the catalog, returns an estimated print cost in USD
 * based on:
 *   1. The product's BOM (parts + quantities, from product_parts + parts)
 *   2. The product's sliced 3MF file on Google Drive (via print-files-api)
 *   3. Current filament prices in parts_list ($/kg, via telemetry helpers)
 *
 * The tricky part is plate selection. A sliced file typically has several
 * plates — some contain ONE part (e.g. a single large body), some contain
 * a full "bundle" of every part needed in the right colors, and some
 * contain many copies of a small part. Printing the wrong mix of plates
 * either underprints (missing parts) or massively overprints (a plate of
 * 20 is expensive if you only need 1).
 *
 * The algorithm below is greedy with a coverage-ratio bias: at each step
 * it picks the plate whose next print contributes the most "useful"
 * parts per dollar, biased toward plates that cover a higher fraction
 * of remaining BOM demand. In practice this picks a single bundle plate
 * when one exists, and falls back to printing individual-part plates
 * otherwise. Any BOM parts that no plate can supply are returned as
 * `unmet` so the UI can surface the gap rather than silently lowballing.
 *
 * All filament on a chosen plate contributes to cost — model, support,
 * AMS purge, everything the slicer accounts for — because in practice
 * you can't print "just the parts you need" from a plate. The extra
 * parts are byproducts of printing the ones you need.
 */

const printFilesApi = require('./print-files-api');
const telemetry = require('./telemetry');
const catalogDb = require('./db');

// Keywords in variant1/variant2 that place a product on the size-ordinal
// axis. The BACKFILL step uses these to decide which of the N scale tiers
// in a 3MF this product represents. "smallest" → scales[0] (base model,
// scale_pct=100); "largest" → scales[-1]; "middle" → midpoint if there
// are 3+ tiers. Unmatched → treated as smallest (single-size default).
const SIZE_HINTS = {
  mini: 'smallest', xs: 'smallest', small: 'smallest', keychain: 'smallest',
  medium: 'middle', regular: 'middle', standard: 'middle',
  large: 'largest', lifesize: 'largest', xl: 'largest', full: 'largest',
};

function detectSizeHint(product) {
  const raw = [product.variant1, product.variant2].filter(Boolean).join(' ').toLowerCase();
  const tokens = raw.split(/[^a-z0-9]+/).filter(Boolean);
  for (const t of tokens) {
    if (SIZE_HINTS[t]) return SIZE_HINTS[t];
  }
  return null;
}

function hintToIndex(hint, scalesLen) {
  if (scalesLen <= 1) return 0;
  if (hint === 'largest') return scalesLen - 1;
  if (hint === 'middle') return Math.floor((scalesLen - 1) / 2);
  return 0;  // 'smallest' or null → base model
}

/**
 * Assign each plate a `scale_pct` relative to the smallest plate sharing
 * its part-code set. So a figurine 3MF with plates at 1.0× / 1.333× / 1.667×
 * becomes 100 / 133 / 167, and a differently-authored stand plate series
 * at 0.707× / 0.943× / 1.179× ALSO becomes 100 / 133 / 167 — the relative
 * tier is preserved even when raw scales differ.
 *
 * Mutates and returns the plates array.
 */
function computePlateScalePcts(plates) {
  if (!Array.isArray(plates)) return plates;

  const groupKey = (plate) => {
    const codes = new Set();
    for (const entry of (plate.parts || [])) {
      const code = entry.code || (entry.codes && entry.codes[0]);
      if (code) codes.add(code);
    }
    return [...codes].sort().join(',');
  };

  const groupMin = new Map();
  for (const plate of plates) {
    if (plate.scale == null) continue;
    const key = groupKey(plate);
    if (!groupMin.has(key) || plate.scale < groupMin.get(key)) {
      groupMin.set(key, plate.scale);
    }
  }

  for (const plate of plates) {
    if (plate.scale == null) {
      plate.scale_pct = null;
      continue;
    }
    const min = groupMin.get(groupKey(plate));
    if (!min || min <= 0) {
      plate.scale_pct = null;
      continue;
    }
    plate.scale_pct = Math.round((plate.scale / min) * 100);
  }
  return plates;
}

// Cost is stored inline on the products row (cost / cost_grams /
// cost_plates_used / ... columns added in V23). Lookup is a single SELECT;
// successful recompute is a single UPDATE. There is no in-memory cache and
// no separate cache table — the row IS the cache. A stored cost is never
// deleted on retrieval failure, scale change, BOM edit, etc.; it stays as
// last-known-good until the next successful recompute overwrites it.
//
// cost_cache_key is the fingerprint string `sku|file_path|bed_type|bom_hash`.
// A mismatch between the stored key and the freshly-computed one means the
// inputs drifted since last compute — computeProductCost ignores the stored
// row and runs a fresh compute, leaving the prior value in place until the
// fresh compute succeeds.

// Dedup concurrent computes for the same product — a batch "calculate
// all" request and a row-click shouldn't spawn two Python runs.
const inflight = new Map();  // productId -> Promise

// Look up price_per_unit for any BOM rows linked to a parts_list entry.
// Returns Map<parts_list_id, price>. Used both for cost computation (non-3D
// parts contribute quantity × price) and for cache-key fingerprinting (so a
// parts_list price edit invalidates the stored cost).
function loadPartsListPrices(bom) {
  const ids = [...new Set(bom.map(p => p.parts_list_id).filter(Boolean))];
  if (ids.length === 0) return new Map();
  const db = catalogDb.getDb();
  const placeholders = ids.map(() => '?').join(',');
  const rows = db.prepare(
    `SELECT id, price_per_unit FROM parts_list WHERE id IN (${placeholders})`
  ).all(...ids);
  return new Map(rows.map(r => [r.id, r.price_per_unit]));
}

function buildCacheKey(product, parts, bedType, priceByListId = null) {
  const bomKey = parts
    .map(p => {
      const base = `${p.part_id || p.id}:${p.quantity || 1}`;
      // Non-3D parts: fold the parts_list price into the key so a price
      // edit drives a recompute. 3D-filament parts already invalidate
      // through plate-cost telemetry on the next compute.
      if (priceByListId && p.category && p.category !== '3d_filament' && p.parts_list_id) {
        const price = priceByListId.get(p.parts_list_id);
        return `${base}:p${price ?? 0}`;
      }
      return base;
    })
    .sort()
    .join(',');
  return [product.sku || '', product.file_path || '', bedType, bomKey].join('|');
}

// Pull the cost columns off a `products` row into the same shape callers of
// computeProductCost get back. Returns null if the row has no stored cost.
// JSON columns are defensively try/caught — a corrupt blob just gets
// skipped so one bad row can't blow up the whole Products tab.
function hydrateProductCost(product) {
  if (!product || product.cost_computed_at == null) return null;
  let plates_used = [];
  let unmet = [];
  try { plates_used = product.cost_plates_used ? JSON.parse(product.cost_plates_used) : []; } catch {}
  try { unmet = product.cost_unmet ? JSON.parse(product.cost_unmet) : []; } catch {}
  return {
    cacheKey: product.cost_cache_key,
    computedAt: product.cost_computed_at,
    result: {
      cost: product.cost,
      grams: product.cost_grams,
      plates_used,
      unmet,
      bom_size: product.cost_bom_size,
      bed_type: product.cost_bed_type,
      file_name: product.cost_file_name,
      source: product.cost_source,
    },
  };
}

// Persist a successful cost computation onto the products row. Only called
// after a clean compute (caller already checked !result.error), so this is
// the single place a stored cost ever changes.
function writePersistent(productId, cacheKey, result) {
  try {
    const db = catalogDb.getDb();
    db.prepare(`
      UPDATE products SET
        cost              = @cost,
        cost_grams        = @grams,
        cost_plates_used  = @plates_used,
        cost_unmet        = @unmet,
        cost_bom_size     = @bom_size,
        cost_file_name    = @file_name,
        cost_source       = @source,
        cost_bed_type     = @bed_type,
        cost_cache_key    = @cache_key,
        cost_computed_at  = @computed_at
      WHERE id = @product_id
    `).run({
      product_id: productId,
      cache_key: cacheKey,
      cost: Number.isFinite(result.cost) ? result.cost : null,
      grams: Number.isFinite(result.grams) ? result.grams : null,
      plates_used: JSON.stringify(result.plates_used || []),
      unmet: JSON.stringify(result.unmet || []),
      bom_size: Number.isInteger(result.bom_size) ? result.bom_size : null,
      file_name: result.file_name || null,
      source: result.source || null,
      bed_type: result.bed_type || null,
      computed_at: Date.now(),
    });
  } catch (e) {
    console.warn('[product-cost] cost write failed:', e.message);
  }
}

/**
 * Rank tuple for greedy plate selection. Lower is preferred.
 *
 *   [0] wasteFlag   — 0 if every part on the plate is consumed, 1 otherwise
 *   [1] -usefulUnits — negated so MORE-useful plates sort first
 *   [2] plateCost   — tiebreaker: cheaper plate wins when usefulness is equal
 *
 * Strict lexicographic ranking captures the shop's actual workflow:
 * fit-without-waste beats wasteful, then bundle plates beat single-part
 * backups regardless of $/part. Cost is a tiebreaker only — it never
 * overrides usefulness, so a cheap-but-tiny plate can't outscore a bundle
 * the way it could under the old `useful / cost` formula.
 */
function rankPlate(contribution, plateCost) {
  const wasteFlag = contribution.wasted > 0 ? 1 : 0;
  return [wasteFlag, -contribution.usefulUnits, plateCost];
}

function rankLess(a, b) {
  if (a[0] !== b[0]) return a[0] < b[0];
  if (a[1] !== b[1]) return a[1] < b[1];
  return a[2] < b[2];
}

/**
 * Compute what one print of this plate contributes to remaining need.
 * Returns { usefulUnits, wasted, usefulByCode: { code: count } }. `count`
 * is capped at remaining demand. `wasted` counts parts on the plate that
 * exceed remaining demand OR aren't in the BOM at all — used by the
 * selection loop to prefer plates that "stay within the set."
 */
function plateContribution(plate, remainingNeed) {
  let usefulUnits = 0;
  let wasted = 0;
  const usefulByCode = {};
  for (const entry of (plate.parts || [])) {
    const code = entry.code || (entry.codes && entry.codes[0]);
    if (!code) continue;
    const have = entry.count || 1;
    const want = remainingNeed.get(code) || 0;
    const got = Math.min(have, want);
    usefulUnits += got;
    wasted += (have - got);
    if (got > 0) usefulByCode[code] = (usefulByCode[code] || 0) + got;
  }
  return { usefulUnits, wasted, usefulByCode };
}

/**
 * Greedy plate-selection loop. Each iteration picks the plate that
 * (a) doesn't overproduce relative to remaining demand and (b) maximizes
 * usefulUnits² / cost — i.e., the bundle plate that knocks out the most
 * parts per print, with cost as a tiebreaker. Falls back to wasteful
 * plates only if no clean fit exists. Terminates when demand is met or
 * no plate can make progress.
 */
function planPlates(bom, plates, plateCosts) {
  const remainingNeed = new Map();
  // part_id (code) → friendly name. Used to enrich `unmet` so the catalog
  // UI can show "Spy Knife Bolt (08-0434) × 2" instead of bare codes.
  const codeToName = new Map();
  for (const p of bom) {
    const code = p.part_id;
    if (!code) continue;
    remainingNeed.set(code, (remainingNeed.get(code) || 0) + (p.quantity || 1));
    if (p.name) codeToName.set(code, p.name);
  }

  // Strip BOM codes that no plate can ever supply — record them as
  // unmet up front so greedy doesn't loop forever looking for them.
  const suppliable = new Set();
  for (const plate of plates) {
    for (const entry of (plate.parts || [])) {
      const code = entry.code || (entry.codes && entry.codes[0]);
      if (code) suppliable.add(code);
    }
  }
  const unmet = [];
  for (const [code, qty] of remainingNeed) {
    if (!suppliable.has(code)) {
      unmet.push({ part_id: code, name: codeToName.get(code) || null, quantity: qty, reason: 'no_plate' });
    }
  }
  for (const u of unmet) remainingNeed.delete(u.part_id);

  const platesUsed = [];  // [{ plate_number, times, cost_each, grams_each }]
  let totalCost = 0;
  let totalGrams = 0;
  let guard = 200;  // hard cap against pathological loops

  while (remainingNeed.size > 0 && guard-- > 0) {
    // Single-pass strict-ranking selection. The wasteFlag in rankPlate
    // ensures in-set plates always beat wasteful ones; among in-set
    // plates, the one covering the most remaining BOM parts wins; cost
    // tie-breaks. No coverage formula or score multiplier — those let
    // cheap single-part plates win when bundles were available.
    let bestPlate = null;
    let bestRank = null;
    let bestContribution = null;
    for (const plate of plates) {
      const cost = plateCosts.get(plate.number) || 0;
      const contribution = plateContribution(plate, remainingNeed);
      if (contribution.usefulUnits <= 0) continue;
      const rank = rankPlate(contribution, cost);
      if (!bestRank || rankLess(rank, bestRank)) {
        bestRank = rank;
        bestPlate = plate;
        bestContribution = contribution;
      }
    }
    if (!bestPlate || bestContribution.usefulUnits <= 0) break;

    // Decrement remaining need by this plate's useful contribution.
    for (const [code, got] of Object.entries(bestContribution.usefulByCode)) {
      const left = (remainingNeed.get(code) || 0) - got;
      if (left <= 0) remainingNeed.delete(code);
      else remainingNeed.set(code, left);
    }

    const plateCost = plateCosts.get(bestPlate.number) || 0;
    const plateGrams = (bestPlate.filaments || [])
      .reduce((s, f) => s + (Number(f.used_g) || 0), 0);
    totalCost += plateCost;
    totalGrams += plateGrams;

    // Body vs. waste split for THIS print of the plate. Three buckets:
    //
    //   1. printer waste — wipe tower + flush + skirt. The slicer reports
    //      total per-filament weight as a single bucket (used_g includes all
    //      of this); the Python parser walks the gcode to figure out how
    //      much actually went into printed objects (plate.model_g). The
    //      remainder is waste that gets thrown out regardless of what the
    //      operator wanted from the plate.
    //
    //   2. overprinting waste — extra parts on the plate beyond what the BOM
    //      actually needs. If a plate yields 4 of a part but the BOM only
    //      needs 1, the other 3 are waste from the operator's perspective
    //      even though the slicer treats them as "model". We split the
    //      object filament by usefulUnits/(usefulUnits+wasted) ratio.
    //
    //   3. bom model — what the operator actually wanted: object filament ×
    //      useful fraction.
    //
    // Older 3MFs that didn't get re-parsed yet won't have plate.model_g set.
    // Fall back to part-count ratio of total weight (the previous-gen
    // approximation) so the row still renders something sensible.
    const totalPartsOnPlate = (bestPlate.parts || [])
      .reduce((s, p) => s + (p.count || 1), 0);
    const useful = bestContribution.usefulUnits;
    const wasted = bestContribution.wasted;
    const denom = useful + wasted;
    const usefulFraction = denom > 0 ? useful / denom : (totalPartsOnPlate > 0 ? useful / totalPartsOnPlate : 1);

    let objectGrams, printerWaste;
    if (Number.isFinite(bestPlate.model_g) && bestPlate.model_g >= 0) {
      objectGrams = Math.min(bestPlate.model_g, plateGrams);
      printerWaste = Math.max(0, plateGrams - objectGrams);
    } else {
      objectGrams = plateGrams;
      printerWaste = 0;
    }
    const modelGrams = objectGrams * usefulFraction;
    const overprintingWaste = objectGrams * (1 - usefulFraction);
    const wasteGrams = overprintingWaste + printerWaste;

    // Merge repeated prints of the same plate into one entry. Useful/waste
    // grams accumulate across prints because each iteration of greedy may
    // see a different remaining-demand mix.
    const last = platesUsed[platesUsed.length - 1];
    if (last && last.plate_number === bestPlate.number) {
      last.times += 1;
      last.model_grams = (last.model_grams || 0) + modelGrams;
      last.waste_grams = (last.waste_grams || 0) + wasteGrams;
    } else {
      platesUsed.push({
        plate_number: bestPlate.number,
        times: 1,
        cost_each: plateCost,
        grams_each: plateGrams,
        scale_pct: bestPlate.scale_pct != null ? bestPlate.scale_pct : null,
        model_grams: modelGrams,
        waste_grams: wasteGrams,
      });
    }
  }

  // Any demand still on the map after the greedy loop is unmet too
  // (shouldn't happen if the pre-filter is correct, but belt & braces).
  for (const [code, qty] of remainingNeed) {
    unmet.push({ part_id: code, name: codeToName.get(code) || null, quantity: qty, reason: 'unreachable' });
  }

  return { totalCost, totalGrams, platesUsed, unmet };
}

async function computeProductCostUncached(productId, { bedType = 'supertak', priceByListId = null } = {}) {
  const product = catalogDb.getProductById(productId);
  if (!product) return { error: 'Product not found', status: 404 };
  if (!product.sku) return { error: 'Product has no SKU', status: 422 };

  // A bundle product's cost is the sum of its components' costs. Components
  // are real catalog products with their own BOMs and sliced files, so we
  // just recurse on each, then aggregate. No file_path on the bundle row
  // itself — fan out before that check would reject it.
  if (product.is_bundle) {
    return computeBundleCostUncached(product, { bedType, priceByListId });
  }

  if (!product.file_path) return { error: 'Product has no file_path', status: 422 };

  const bom = catalogDb.getPartsForProduct(productId);
  // Split BOM into 3D-printed parts (priced from plate filament) and
  // non-3D parts (priced from parts_list.price_per_unit). The plate-planning
  // algorithm only knows how to satisfy 3D-filament codes; non-3D parts
  // would otherwise show up as "unmet."
  const printBom = bom.filter(p => p.category === '3d_filament');
  const auxBom = bom.filter(p => p.category !== '3d_filament');
  const prices = priceByListId || loadPartsListPrices(bom);
  let auxCost = 0;
  for (const p of auxBom) {
    const unit = p.parts_list_id ? prices.get(p.parts_list_id) : null;
    auxCost += (p.quantity || 1) * (Number.isFinite(unit) ? unit : 0);
  }

  if (bom.length === 0) {
    return {
      cost: 0,
      grams: 0,
      plates_used: [],
      unmet: [],
      bom_size: 0,
      bed_type: bedType,
      source: 'empty_bom',
    };
  }

  // Pull sliced 3MF via the shared print-files pipeline.
  const jobs = await printFilesApi.getPrintJobsForSku(product.sku, bedType);
  if (jobs.error) return { error: jobs.error, status: 502 };
  const file = jobs.file;
  if (!file || file.error) {
    return { error: (file && file.error) || 'No sliced file found', status: 404 };
  }
  if (!Array.isArray(file.plates) || file.plates.length === 0) {
    return { error: 'Sliced file contained no plates', status: 404 };
  }

  // Cost can only be computed from a SLICED file — the pre-slice 3MF has
  // plate/part structure but no filament-usage metadata. Treat that case
  // as an explicit "no data" error so the UI can distinguish it from
  // "this plate legitimately costs zero".
  const anyFilamentData = file.plates.some(p => Array.isArray(p.filaments) && p.filaments.length > 0);
  if (file.hasSlicedFile === false || !anyFilamentData) {
    return {
      error: 'No sliced file on Drive — slice the product in Bambu Studio to get cost data',
      status: 404,
    };
  }

  computePlateScalePcts(file.plates);

  // Filter to plates at this product's scale tier. If the product has a
  // stored scale, narrow the candidate set to plates whose scale_pct
  // matches. Falls through to the full plate list when either side is
  // unset so we don't block cost computation on missing metadata.
  const targetScale = Number.isFinite(product.scale) ? product.scale : null;
  let candidatePlates = file.plates;
  if (targetScale != null) {
    const matching = file.plates.filter(p => p.scale_pct === targetScale);
    if (matching.length > 0) candidatePlates = matching;
  }

  // Per-plate cost, using the same pricing logic that powers telemetry.
  const db = catalogDb.getDb();
  const plateCosts = new Map();
  for (const plate of candidatePlates) {
    const { totalCost } = telemetry.computeFilamentCostEntries(db, plate.filaments || []);
    plateCosts.set(plate.number, totalCost);
  }

  const plan = planPlates(printBom, candidatePlates, plateCosts);

  return {
    cost: plan.totalCost + auxCost,
    grams: plan.totalGrams,
    plates_used: plan.platesUsed,
    unmet: plan.unmet,
    bom_size: bom.length,
    bed_type: bedType,
    file_name: file.fileName || null,
    source: 'sliced',
  };
}

/**
 * Bundle cost = Σ (component cost × quantity in bundle). Uses the cached
 * per-product cost path so repeated bundle queries don't re-spawn Python
 * once each component has been priced.
 *
 * If any component fails to price, surface the first error rather than
 * silently undercounting — bundle pricing is meaningful only when every
 * leg has data.
 */
async function computeBundleCostUncached(bundleProduct, { bedType, priceByListId }) {
  const components = catalogDb.getBundleComponents(bundleProduct.id);
  if (components.length === 0) {
    return { error: 'Bundle has no components linked in product_bundles', status: 422 };
  }

  let totalCost = 0;
  let totalGrams = 0;
  const platesUsed = [];
  const unmet = [];

  for (const c of components) {
    const sub = await computeProductCost(c.id, { bedType, priceByListId });
    if (sub.error) {
      return { error: `Component ${c.sku} (${c.name}): ${sub.error}`, status: sub.status || 502 };
    }
    const qty = c.quantity || 1;
    totalCost += (sub.cost || 0) * qty;
    totalGrams += (sub.grams || 0) * qty;
    // Tag each plate with the component sku so the UI can show "from 10201"
    // when a bundle drills into its cost breakdown.
    for (const pl of (sub.plates_used || [])) {
      platesUsed.push({ ...pl, fromComponentSku: c.sku, fromComponentName: c.name, bundleQty: qty });
    }
    for (const u of (sub.unmet || [])) unmet.push({ ...u, fromComponentSku: c.sku });
  }

  return {
    cost: totalCost,
    grams: totalGrams,
    plates_used: platesUsed,
    unmet,
    bom_size: components.reduce((n, c) => n + (c.quantity || 1), 0),
    bed_type: bedType,
    source: 'bundle_sum',
  };
}

async function computeProductCost(productId, opts = {}) {
  const product = catalogDb.getProductById(productId);
  if (!product) return { error: 'Product not found', status: 404 };
  const bom = catalogDb.getPartsForProduct(productId);
  const bedType = opts.bedType || 'supertak';
  const priceByListId = loadPartsListPrices(bom);
  const key = buildCacheKey(product, bom, bedType, priceByListId);

  // Cached path: the products row already carries a cost for the current
  // fingerprint. opts.force lets the "Recalculate" UI overwrite even when
  // the key still matches — that's the explicit-overwrite path.
  if (!opts.force) {
    const persisted = hydrateProductCost(product);
    if (persisted && persisted.cacheKey === key) {
      return { ...persisted.result, cached: true, computed_at: persisted.computedAt };
    }
  }

  if (inflight.has(productId)) return inflight.get(productId);
  const promise = (async () => {
    try {
      const result = await computeProductCostUncached(productId, { bedType, priceByListId });
      // Only a clean compute writes back. A failure leaves the previously
      // stored cost (if any) untouched as last-known-good.
      if (!result.error) {
        writePersistent(productId, key, result);
      }
      return { ...result, cached: false, computed_at: Date.now() };
    } finally {
      inflight.delete(productId);
    }
  })();
  inflight.set(productId, promise);
  return promise;
}


/**
 * Resolve a product's scale_pct by opening its 3MF, narrowing to plates
 * containing any BOM part code, and picking the tier that matches this
 * product's size hint. Returns:
 *   { scale_pct, raw_scale, available_tiers, file_name, hint_used, bed_type }
 * or { error, status } on failure.
 *
 * Does NOT write to the DB — callers decide whether to persist. Keeping
 * the read/write separate makes a dry-run / "show me what you'd set"
 * mode trivial to add.
 */
async function resolveProductScale(productId, { bedType = 'supertak' } = {}) {
  const product = catalogDb.getProductById(productId);
  if (!product) return { error: 'Product not found', status: 404 };
  if (!product.sku) return { error: 'Product has no SKU', status: 422 };
  // A bundle row has no sliced file of its own — scale is a per-component
  // concept. Callers that need a scale for a specific component should
  // resolve that component's product_id directly.
  if (product.is_bundle) return { error: 'Bundles do not have a scale (resolve per component)', status: 422 };
  if (!product.file_path) return { error: 'Product has no file_path', status: 422 };

  const bom = catalogDb.getPartsForProduct(productId);
  const bomCodes = new Set(bom.map(p => p.part_id).filter(Boolean));

  const jobs = await printFilesApi.getPrintJobsForSku(product.sku, bedType);
  if (jobs.error) return { error: jobs.error, status: 502 };
  const file = jobs.file;
  if (!file || file.error || !Array.isArray(file.plates) || file.plates.length === 0) {
    return { error: (file && file.error) || 'No 3MF plates found', status: 404 };
  }

  computePlateScalePcts(file.plates);

  // Plates where at least one part code matches this product's BOM. If
  // the BOM is empty, or the parser didn't resolve any code on any plate,
  // fall back to "all plates" so we can still compute a scale tier.
  let matching = file.plates.filter(p => {
    for (const entry of (p.parts || [])) {
      const code = entry.code || (entry.codes && entry.codes[0]);
      if (code && bomCodes.has(code)) return true;
    }
    return false;
  });
  if (matching.length === 0) matching = file.plates;

  // Collect distinct scale_pct tiers, sorted ascending. That gives us
  // [100] for single-size files, [100, 133, 167] for 3-tier figurines,
  // [100, 150] for 2-tier Wrench-style files, etc.
  const tiers = [...new Set(matching.map(p => p.scale_pct).filter(v => v != null))]
    .sort((a, b) => a - b);
  if (tiers.length === 0) {
    return { error: 'Could not extract scale from 3MF (no build-item transforms)', status: 422 };
  }

  const hint = detectSizeHint(product);
  const idx = hintToIndex(hint, tiers.length);
  const scale_pct = tiers[idx];

  // Surface the raw build-item scale of the selected plate too, for
  // troubleshooting (e.g. "the 'large' plate on Engineer is actually
  // 1.179× raw because its stand was authored bigger").
  const pickedPlate = matching.find(p => p.scale_pct === scale_pct);

  return {
    scale_pct,
    raw_scale: pickedPlate?.scale ?? null,
    available_tiers: tiers,
    file_name: file.fileName || null,
    hint_used: hint,
    bed_type: bedType,
  };
}

// Write products.scale for one product after resolving it from the 3MF.
// Returns { ok, scale_pct, previous, ...resolveResult }. Does not error
// out on resolve failure — callers using batch mode still want to see
// per-product results.
async function backfillProductScale(productId, opts = {}) {
  const product = catalogDb.getProductById(productId);
  if (!product) return { ok: false, error: 'Product not found', status: 404 };
  const previous = product.scale;

  const result = await resolveProductScale(productId, opts);
  if (result.error) return { ok: false, previous, ...result };

  const db = catalogDb.getDb();
  db.prepare('UPDATE products SET scale = ? WHERE id = ?').run(result.scale_pct, productId);
  // The previously stored cost stays put. It may now be stale (a different
  // scale tier picks different plates), but the user explicitly opted into
  // "only successful recomputes touch the cost" — so the value remains the
  // last-known-good number until the next compute overwrites it.

  return { ok: true, previous, ...result };
}

module.exports = {
  computeProductCost,
  resolveProductScale,
  backfillProductScale,
};

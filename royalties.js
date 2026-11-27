/**
 * Royalties + payouts compute module.
 *
 * Two paths in here for valuing a sale:
 *
 *   1. Contracted — the product has an active royalty_contracts row whose
 *      term has started (term_start_at set). The royalty rate for each
 *      shipped item is read from the contract's snapshotted schedule based
 *      on the item's shipped_at, so the same product can pay 10% on its
 *      first sale and 3% on a sale years later as the schedule steps down.
 *
 *   2. Legacy — the product has no contract (or contract is inactive, or
 *      term hasn't started yet). Falls back to the LEGACY_RATE_PCT flat
 *      rate so existing authored products keep accruing as before.
 *
 * Earnings sources a user can have:
 *   - royalties  — see above; matched to user via products.author
 *                  (case-insensitive on username and display_name).
 *   - build_fees — payments for products the user physically built.
 *                  Formula undefined; returns 0 for now with a stub note.
 *                  Wire it in when the builder pay model is decided.
 *
 * Every function accepts `{ from, to }` epoch-ms window filters (optional).
 */

const catalogDb = require('./db');
const orderLedger = require('./order-ledger');
const royaltyContracts = require('./royalty-contracts');

// Legacy default rate, used for products without a signed contract — kept so
// existing authored products keep accruing royalties as before. New product
// flows should always create a contract.
const LEGACY_RATE_PCT = 5;
// Back-compat exports — older callers / UI code read these. They reflect the
// legacy default; per-product effective rates now live on each product row.
const ROYALTY_RATE_PCT = LEGACY_RATE_PCT;
const ROYALTY_RATE = LEGACY_RATE_PCT / 100;

function rateCents(saleCents, ratePct) {
  if (!saleCents) return 0;
  const r = Number(ratePct) || 0;
  return Math.round(Number(saleCents) * r / 100);
}

// Legacy helper kept for callers that pre-date per-contract rates (e.g. the
// admin /api/royalties/admin builder rollup). Uses the flat LEGACY_RATE.
function royaltyCents(saleCents) {
  return rateCents(saleCents, LEGACY_RATE_PCT);
}

// Resolve "which products belong to this user?" with case-insensitive
// matching on username AND display_name — covers both new products saved
// via the catalog dropdown (username) and legacy free-text values ("Designer").
function findUserProducts(user) {
  const conn = catalogDb.getDb();
  const keys = [String(user.username || '').toLowerCase()];
  if (user.display_name) keys.push(String(user.display_name).toLowerCase());
  const uniqueKeys = [...new Set(keys.filter(Boolean))];
  if (!uniqueKeys.length) return [];
  const placeholders = uniqueKeys.map(() => '?').join(',');
  return conn.prepare(`
    SELECT id, sku, name, author, game
    FROM products
    WHERE LOWER(author) IN (${placeholders})
  `).all(...uniqueKeys);
}

// Lookup products by a single author_key (lowercased). Used by the admin
// deep-dive endpoint, where the key comes from the author rollup rather
// than a session user.
function findProductsByAuthorKey(key) {
  if (!key) return [];
  const conn = catalogDb.getDb();
  return conn.prepare(`
    SELECT id, sku, name, author, game
    FROM products
    WHERE LOWER(author) = ?
  `).all(String(key).toLowerCase());
}

// Core rollup — given a list of products, compute per-product stats, the
// per-line item list, and the summary totals. Pure of any user/key concept
// so both the collab "me" view and the admin "by author" view can share it.
function computeRoyaltiesForProducts(products, { from, to } = {}) {
  const productById = new Map(products.map(p => [p.id, p]));
  // Pre-fetch contracts in one query rather than N — every shipped item then
  // reads from this map without further DB hits.
  const contractsByProductId = royaltyContracts.getActiveContractsForProducts(
    products.map(p => p.id)
  );
  const nowMs = Date.now();

  // Per-product aggregates (initialized so zero-sale products still appear).
  // current_rate_pct is the rate that applies to a sale today; it's distinct
  // from each item's actual rate (which is keyed off shipped_at) so the UI
  // can show "today's rate" alongside lifetime totals.
  const productStats = new Map(products.map(p => {
    const c = contractsByProductId.get(p.id) || null;
    const currentRate = c
      ? royaltyContracts.rateForContractAtTime(c, nowMs)
      : LEGACY_RATE_PCT;
    return [p.id, {
      ...p,
      units: 0,
      gross_cents: 0,
      royalty_cents: 0,
      contract_id: c ? c.id : null,
      contract_status: c ? c.status : null,
      // term_start_at is null until the product gets listed online; UI can
      // surface "term not yet started" for contracts in that pre-listing
      // gap (signed but not earning yet).
      term_start_at: c ? c.term_start_at : null,
      current_rate_pct: currentRate,
    }];
  }));

  const items = [];
  const orderIds = new Set();
  let totalUnits = 0;
  let totalGrossCents = 0;
  let totalRoyaltyCents = 0;

  if (products.length) {
    const orders = orderLedger.listOrders({ from, to, shippedOnly: 1, limit: 5000 });
    for (const o of orders) {
      // Per the contract: refunded or cancelled sales are excluded from the
      // Royalty Base regardless of ship state. A shipped-then-refunded order
      // doesn't pay out.
      if (o.cancelled_at || o.refunded_at) continue;
      for (const it of (o.items || [])) {
        if (!productById.has(it.product_id)) continue;
        const grossCents = Number(it.line_subtotal_cents) || 0;
        const contract = contractsByProductId.get(it.product_id) || null;
        // Rate selection per-item:
        //   - contract present & term started by shipped_at → walk schedule
        //   - contract present but not yet active for this sale → 0
        //   - no contract at all → legacy flat rate
        let rate;
        if (contract) {
          rate = royaltyContracts.rateForContractAtTime(contract, o.shipped_at || nowMs);
        } else {
          rate = LEGACY_RATE_PCT;
        }
        const royCents = rateCents(grossCents, rate);
        items.push({
          platform: o.platform,
          order_id: o.order_id,
          placed_at: o.placed_at,
          shipped_at: o.shipped_at,
          sku: it.sku,
          title: it.title,
          quantity: it.quantity,
          product_id: it.product_id,
          line_subtotal_cents: grossCents,
          rate_pct: rate,
          royalty_cents: royCents,
        });
        const stat = productStats.get(it.product_id);
        stat.units += Number(it.quantity) || 0;
        stat.gross_cents += grossCents;
        stat.royalty_cents += royCents;
        totalUnits += Number(it.quantity) || 0;
        totalGrossCents += grossCents;
        totalRoyaltyCents += royCents;
        orderIds.add(o.id);
      }
    }
  }

  return {
    // Backward-compatible policy header — the legacy "flat default" rate.
    // Per-product effective rates now live on each products[] row's
    // current_rate_pct field, since each contract has its own schedule.
    policy: {
      rate_pct: LEGACY_RATE_PCT,
      note: 'Default rate for products without a signed contract. Products with a contract use the rate from their signed schedule.',
    },
    // Sort products highest-earning first so the UI shows the important rows top.
    products: [...productStats.values()].sort((a, b) => b.royalty_cents - a.royalty_cents),
    items,
    summary: {
      orders: orderIds.size,
      units: totalUnits,
      gross_cents: totalGrossCents,
      royalty_cents: totalRoyaltyCents,
    },
  };
}

/**
 * Per-user royalty rollup.
 *
 * Returns:
 *   {
 *     policy: { rate_pct, note },
 *     products: [{ id, sku, name, author, game, units, gross_cents, royalty_cents }],
 *     items:    [{ platform, order_id, placed_at, shipped_at, sku, title, quantity,
 *                  product_id, line_subtotal_cents, royalty_cents }],
 *     summary:  { orders, units, gross_cents, royalty_cents },
 *   }
 */
function computeUserRoyalties(user, opts = {}) {
  return computeRoyaltiesForProducts(findUserProducts(user), opts);
}

// Admin variant — same shape as computeUserRoyalties but scoped by an
// author_key (lowercased products.author value) instead of a session user.
function computeRoyaltiesByAuthorKey(key, opts = {}) {
  return computeRoyaltiesForProducts(findProductsByAuthorKey(key), opts);
}

/**
 * Per-user build fees. STUB: returns 0 until the builder-pay formula is
 * decided. Keep the return shape stable so callers can treat it the same
 * as royalties once real numbers land.
 */
function computeUserBuildFees(/* user, { from, to } = {} */) {
  return {
    policy: {
      rate_pct: null,
      note: 'Build-fee formula not yet defined — no earnings counted here.',
    },
    summary: { units: 0, payout_cents: 0 },
  };
}

// Lifetime earnings for a user — same compute path as computeUserPayout but
// with the time window pinned to "all of history". Powers the payouts page's
// "lifetime earned" header (which, minus payments out, gives currently-owed).
// Kept as a thin wrapper rather than a flag so the call site reads clearly.
function computeUserLifetimeEarned(user) {
  return computeUserPayout(user, { from: null, to: null }).total_cents;
}

/**
 * Per-user payout — combined view across every earnings source. Payouts
 * page (non-admin) renders this; the list is designed so new sources slot
 * in without UI changes.
 */
function computeUserPayout(user, { from, to } = {}) {
  const royalties = computeUserRoyalties(user, { from, to });
  const buildFees = computeUserBuildFees(user, { from, to });
  const sources = [
    {
      key: 'royalties',
      label: 'Royalties',
      total_cents: royalties.summary.royalty_cents,
      policy: royalties.policy,
      // Tuck a compact summary into each source so the payouts UI doesn't
      // have to fan out into multiple endpoints.
      detail: {
        products: royalties.products.length,
        units: royalties.summary.units,
        orders: royalties.summary.orders,
        gross_cents: royalties.summary.gross_cents,
      },
    },
    {
      key: 'build_fees',
      label: 'Build fees',
      total_cents: buildFees.summary.payout_cents,
      policy: buildFees.policy,
      detail: { units: buildFees.summary.units },
    },
  ];
  const total_cents = sources.reduce((sum, s) => sum + (s.total_cents || 0), 0);
  return { sources, total_cents };
}

module.exports = {
  ROYALTY_RATE_PCT, ROYALTY_RATE, royaltyCents,
  findUserProducts, findProductsByAuthorKey,
  computeUserRoyalties, computeRoyaltiesByAuthorKey,
  computeUserBuildFees, computeUserPayout, computeUserLifetimeEarned,
};

/**
 * Platform fees — fetch per-order fees from Etsy + eBay and write them onto
 * rows in order_ledger.
 *
 * Etsy fees come from the payment-account ledger, but the ledger keys entries
 * to three different id types (receipt, transaction, processing_fee-entry),
 * so we resolve each back to a receipt_id before summing. The allowlist below
 * keeps "fees we pay" (transaction, shipping_transaction, processing,
 * offsite_ads, buyer_fee, regulatory) separate from everything else on the
 * ledger — sales-tax passthroughs, payouts to the bank, listing fees, promoted-
 * listing ad spend, refund-gross lines, etc. Refund credits (e.g.
 * transaction_refund) net AGAINST their fee counterpart so a refunded order
 * correctly shows reduced fees.
 *
 * eBay fees come from sell/finances/v1/transaction, filtered to SALE
 * transactions. totalFeeAmount is already per-order and orderId matches
 * what we store in the ledger.
 *
 * Both fetchers return Map<orderId(string), { fees_cents, breakdown }>. Fees
 * are POSITIVE integer cents (absolute value) so they're unambiguous costs
 * when written into order_ledger.
 */

const tokenManager = require('./token-manager');
const db = require('./db');

// Etsy's ledger-entries API caps min/max_created at a 31-day span, so any
// longer window has to be sliced before being sent. Stay 1 day shy of the
// cap to be safe against off-by-one / leap-second rejections.
const ETSY_MAX_WINDOW_MS = 30 * 24 * 3600 * 1000;

// Allowlist of Etsy ledger-entry (reference_type, description) pairs that
// represent fees WE PAY per order. Anything not in one of these tables is
// skipped — keeps sales_tax, listing fees, prolist ad spend, payouts, and
// refund-gross lines out of the fee total. Processing fees intentionally
// aren't in this table because they come from the Payment object instead
// (amount_fees is already net of refunds, saving us a separate refund-credit
// pass).
const ETSY_FEE_PAIRS = {
  receipt:     new Set(['shipping_transaction']),
  transaction: new Set(['transaction', 'transaction_quantity']),
  etsy:        new Set(['offsite_ads_fee', 'buyer_fee', 'regulatory_operating_fee']),
};
// Refund credits that net against their fee counterpart so a refunded order
// shows net fees rather than double-counting. Processing fees handled via
// the payment object (which is already net), so REFUND_PROCESSING_FEE is
// deliberately absent.
const ETSY_REFUND_PAIRS = {
  transaction: new Set(['transaction_refund']),
  etsy:        new Set(['shipping_transaction_refund', 'offsite_ads_fee_refund', 'buyer_fee_refund']),
};

// Slice an [fromMs, toMs] window into ≤30d sub-windows.
function* etsySlices(fromMs, toMs) {
  for (let s = fromMs; s < toMs; s += ETSY_MAX_WINDOW_MS) {
    yield [s, Math.min(s + ETSY_MAX_WINDOW_MS, toMs)];
  }
}

async function etsyFetch(url, headers) {
  const r = await fetch(url, { headers });
  if (!r.ok) throw new Error(`Etsy HTTP ${r.status} ${url.split('?')[0]}: ${await r.text().catch(() => '')}`);
  return r.json();
}

async function fetchEtsyFeesForRange({ fromMs, toMs }) {
  const { shopId, accessToken, apiKey } = tokenManager.getEtsyCredentials();
  const H = { 'Authorization': `Bearer ${accessToken}`, 'x-api-key': apiKey };
  const LIMIT = 100;

  // --- Step 1: pull all ledger entries in window ---
  const entries = [];
  for (const [sliceStart, sliceEnd] of etsySlices(fromMs, toMs)) {
    const min = Math.floor(sliceStart / 1000);
    const max = Math.floor(sliceEnd / 1000);
    let offset = 0;
    while (true) {
      const data = await etsyFetch(
        `https://openapi.etsy.com/v3/application/shops/${shopId}/payment-account/ledger-entries?min_created=${min}&max_created=${max}&limit=${LIMIT}&offset=${offset}`,
        H,
      );
      const results = data.results || [];
      entries.push(...results);
      if (results.length < LIMIT) break;
      offset += LIMIT;
    }
  }

  // --- Step 2: build transaction_id → receipt_id map (for reference_type='transaction') ---
  // Widened 60 days on the lower bound — a receipt placed just before the
  // window can still generate fee ledger entries INSIDE the window (e.g., a
  // refund posts weeks later), and without the wider fetch those transactions
  // wouldn't resolve to a receipt_id. 60d is empirically enough to cover
  // every real case in our current data; keeping the upper bound tight so
  // we don't pull future receipts that won't have fees yet.
  const RECEIPT_LOOKBACK_MS = 60 * 24 * 3600 * 1000;
  const tidToRid = new Map();
  for (const [sliceStart, sliceEnd] of etsySlices(fromMs - RECEIPT_LOOKBACK_MS, toMs)) {
    const min = Math.floor(sliceStart / 1000);
    const max = Math.floor(sliceEnd / 1000);
    let offset = 0;
    while (true) {
      const data = await etsyFetch(
        `https://openapi.etsy.com/v3/application/shops/${shopId}/receipts?min_created=${min}&max_created=${max}&limit=${LIMIT}&offset=${offset}&includes=Transactions`,
        H,
      );
      const results = data.results || [];
      for (const r of results) {
        for (const t of r.transactions || []) {
          tidToRid.set(String(t.transaction_id), String(r.receipt_id));
        }
      }
      if (results.length < LIMIT) break;
      offset += LIMIT;
    }
  }

  // --- Step 3: resolve processing fees via /ledger-entries/payments ---
  // The response doesn't echo the input ledger_entry_ids, so positional
  // matching is fragile: REFUND_PROCESSING_FEE entry_ids don't resolve at
  // all, and duplicate entry_ids pointing to the same payment get merged.
  // Instead of zipping, we read `amount_fees` and `receipt_id` DIRECTLY off
  // every returned payment. amount_fees is already net of refunds (Etsy's
  // payment object folds adjusted_fees into amount_fees), so we skip
  // REFUND_PROCESSING_FEE entries entirely — they're already accounted for.
  const procFeeEntryIds = entries
    .filter(e => e.reference_type === 'processing_fee' && e.description === 'PAYMENT_PROCESSING_FEE')
    .map(e => e.entry_id);
  const out = new Map();
  const seenPaymentIds = new Set();
  const BATCH = 100;
  for (let i = 0; i < procFeeEntryIds.length; i += BATCH) {
    const batch = procFeeEntryIds.slice(i, i + BATCH);
    const data = await etsyFetch(
      `https://openapi.etsy.com/v3/application/shops/${shopId}/payment-account/ledger-entries/payments?ledger_entry_ids=${batch.join(',')}`,
      H,
    );
    for (const p of data.results || []) {
      if (!p.payment_id || !p.receipt_id) continue;
      // Dedup across batches — one payment can be referenced by multiple
      // entries (rare but happens around adjustments).
      if (seenPaymentIds.has(p.payment_id)) continue;
      seenPaymentIds.add(p.payment_id);
      const procCents = Number(p.amount_fees?.amount || 0);
      if (procCents === 0) continue;
      const rid = String(p.receipt_id);
      const bucket = out.get(rid) || { fees_cents: 0, breakdown: {} };
      bucket.fees_cents += procCents;
      bucket.breakdown['PAYMENT_PROCESSING_FEE'] =
        (bucket.breakdown['PAYMENT_PROCESSING_FEE'] || 0) + procCents;
      out.set(rid, bucket);
    }
  }

  // --- Step 4: accumulate ledger-based per-receipt fees ---
  for (const e of entries) {
    const isFee = e.amount < 0 && ETSY_FEE_PAIRS[e.reference_type]?.has(e.description);
    const isRefund = e.amount > 0 && ETSY_REFUND_PAIRS[e.reference_type]?.has(e.description);
    if (!isFee && !isRefund) continue;

    let rid = null;
    if (e.reference_type === 'receipt' || e.reference_type === 'etsy') {
      rid = String(e.reference_id);
    } else if (e.reference_type === 'transaction') {
      rid = tidToRid.get(String(e.reference_id)) || null;
    }
    if (!rid) continue;

    const abs = Math.abs(e.amount);
    const delta = isFee ? abs : -abs;  // refund subtracts from net fees
    const bucket = out.get(rid) || { fees_cents: 0, breakdown: {} };
    bucket.fees_cents += delta;
    bucket.breakdown[e.description] = (bucket.breakdown[e.description] || 0) + delta;
    out.set(rid, bucket);
  }
  return out;
}

async function fetchEbayFeesForRange({ fromMs, toMs }) {
  const { accessToken } = tokenManager.getEbayCredentials();
  const fromIso = new Date(fromMs).toISOString();
  const toIso = new Date(toMs).toISOString();
  const filter = `transactionDate:[${fromIso}..${toIso}],transactionType:{SALE}`;
  const out = new Map();
  const LIMIT = 200;
  let offset = 0;
  while (true) {
    const url = `https://apiz.ebay.com/sell/finances/v1/transaction`
      + `?limit=${LIMIT}&offset=${offset}&filter=${encodeURIComponent(filter)}`;
    const r = await fetch(url, {
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US',
      },
    });
    if (!r.ok) {
      throw new Error(`eBay finances HTTP ${r.status}: ${await r.text().catch(() => '')}`);
    }
    const data = await r.json();
    const txs = data.transactions || [];
    for (const t of txs) {
      if (!t.orderId) continue;
      const orderId = String(t.orderId);
      const feeCents = Math.round(Number(t.totalFeeAmount?.value || 0) * 100);
      const breakdown = {};
      for (const li of t.orderLineItems || []) {
        for (const mf of li.marketplaceFees || []) {
          const amt = Math.round(Number(mf.amount?.value || 0) * 100);
          // eBay's amount.value is already negative for fees. Flip to positive.
          const positive = Math.abs(amt);
          breakdown[mf.feeType || 'OTHER'] = (breakdown[mf.feeType || 'OTHER'] || 0) + positive;
        }
      }
      // Multiple SALE transactions per orderId are rare (refund-re-sale flow)
      // but possible — sum into one bucket.
      const bucket = out.get(orderId) || { fees_cents: 0, breakdown: {} };
      bucket.fees_cents += feeCents;
      for (const [k, v] of Object.entries(breakdown)) {
        bucket.breakdown[k] = (bucket.breakdown[k] || 0) + v;
      }
      out.set(orderId, bucket);
    }
    if (txs.length < LIMIT) break;
    offset += LIMIT;
  }
  return out;
}

/**
 * Upsert fees onto order_ledger rows. `feesMap` is the Map returned by one of
 * the fetchers above. Returns { updated, skipped } — skipped means the order
 * isn't in our ledger yet (fee exists on platform but we haven't synced the
 * order), which is expected and harmless: next sync will pick it up and the
 * next fee pass will attach.
 */
function applyFees(platform, feesMap, source) {
  if (!feesMap || feesMap.size === 0) return { updated: 0, skipped: 0 };
  const conn = db.getDb();
  const now = Date.now();
  const stmt = conn.prepare(`
    UPDATE order_ledger
    SET platform_fees_cents = ?,
        fees_breakdown_json = ?,
        fees_resolved_at = ?,
        fees_source = ?
    WHERE platform = ? AND order_id = ? AND deleted_at IS NULL
  `);
  // platform_fees_cents is one of net's inputs; refresh net for every row
  // we touch so analytics' net_cents column stays consistent with the
  // settled fees rather than lagging until the next ingest pass.
  const recompute = require('./order-ledger').recomputeDerivedTotals;
  const idLookup = conn.prepare(
    `SELECT id FROM order_ledger WHERE platform = ? AND order_id = ?`
  );
  let updated = 0;
  let skipped = 0;
  const tx = conn.transaction(() => {
    for (const [orderId, info] of feesMap) {
      const breakdownJson = JSON.stringify(info.breakdown || {});
      const res = stmt.run(
        info.fees_cents,
        breakdownJson,
        now,
        source,
        platform,
        orderId,
      );
      if (res.changes > 0) {
        updated++;
        const row = idLookup.get(platform, orderId);
        if (row) recompute(row.id);
      } else {
        skipped++;
      }
    }
  });
  tx();
  return { updated, skipped };
}

module.exports = {
  fetchEtsyFeesForRange,
  fetchEbayFeesForRange,
  applyFees,
};

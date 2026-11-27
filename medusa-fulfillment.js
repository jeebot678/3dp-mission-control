/**
 * Medusa v2 fulfillment + shipment writer.
 *
 * After a Pirateship label is purchased, we mirror the result into Medusa
 * so the order shows fulfilled + shipped on the storefront. Medusa's model
 * is two-step:
 *
 *   1. POST /admin/orders/:id/fulfillments
 *      → commits a fulfillment with line-item enumeration. Required by
 *        Medusa's zod validator (`items.min(1)`).
 *
 *   2. POST /admin/orders/:id/fulfillments/:fid/shipments
 *      → marks the fulfillment shipped, attaches tracking labels.
 *        `items: []` is accepted as "ship everything in this fulfillment",
 *        per Medusa's validator (no `.min(1)` on the shipment items array).
 *
 * Both calls pass `no_notification: true` so customer-facing emails don't
 * fire while we're piloting. The store has no notification provider
 * configured today (admin/notifications endpoint returned count: 0), but
 * this is belt-and-suspenders.
 */

const tokenManager = require('./token-manager');

// Set the fulfillment stock location for your own Medusa store.
const DEFAULT_LOCATION_ID = process.env.MEDUSA_STOCK_LOCATION_ID || '';

async function _medusaFetch(method, path, body) {
  const { baseUrl, authHeader } = tokenManager.getMedusaCredentials();
  const res = await fetch(baseUrl + path, {
    method,
    headers: {
      Authorization: authHeader,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch (_) { /* keep text */ }
  if (!res.ok) {
    const msg = parsed?.message || parsed?.error || text || `HTTP ${res.status}`;
    const err = new Error(`Medusa ${method} ${path}: ${msg}`);
    err.status = res.status;
    err.body = parsed || text;
    throw err;
  }
  return parsed;
}

/**
 * Pull the line items needed for the fulfillment payload. The state.orders
 * representation strips Medusa's internal item ids, so we re-fetch the
 * order fresh — this also avoids stale-quantity bugs if the order was
 * edited after we last synced state.
 */
async function _getOrderLineItems(orderId) {
  const data = await _medusaFetch('GET', `/admin/orders/${encodeURIComponent(orderId)}?fields=+items.*`);
  const items = (data?.order?.items || []).map(i => ({ id: i.id, quantity: i.quantity }));
  if (items.length === 0) {
    throw new Error(`Medusa order ${orderId} has no line items`);
  }
  return items;
}

/**
 * Create a fulfillment + shipment for a Medusa order, attaching the
 * Pirateship-issued tracking number and label PDF URL. Idempotency note:
 * Medusa allows multiple fulfillments per order, so calling this twice for
 * the same order will create two fulfillments. Caller (server route) must
 * gate on the order ledger's tracking_number field to enforce single-use.
 *
 * Args:
 *   orderId       — Medusa order id (e.g. 'order_example')
 *   trackingNumber, trackingUrl — required by Medusa's Label zod schema
 *   labelUrl      — Pirateship PDF URL; required by the schema. If absent,
 *                   we substitute the trackingUrl so the call doesn't reject.
 *
 * Returns:
 *   { fulfillmentId, shipmentOk: true } on success
 *   throws on any failure — caller should catch and surface to the user.
 */
async function markMedusaOrderShipped(orderId, { trackingNumber, trackingUrl, labelUrl }) {
  if (!orderId || !trackingNumber || !trackingUrl) {
    throw new Error('markMedusaOrderShipped requires orderId, trackingNumber, trackingUrl');
  }

  if (!DEFAULT_LOCATION_ID) throw new Error('Set MEDUSA_STOCK_LOCATION_ID before creating fulfillments.');
  const items = await _getOrderLineItems(orderId);

  // Step 1 — fulfillment. We don't trust this response to expand fulfillments
  // the way a GET does (it doesn't, in current Medusa v2 — the new fulfillment
  // is committed but the returned `order.fulfillments` came back empty/stale,
  // which is what caused us to throw before posting the shipment). Log a
  // shape probe so we can audit if this changes again.
  const postRes = await _medusaFetch('POST', `/admin/orders/${encodeURIComponent(orderId)}/fulfillments`, {
    items,
    location_id: DEFAULT_LOCATION_ID,
    no_notification: true,
  });
  const postedCount = (postRes?.order?.fulfillments || []).length;
  console.log(`[medusa-fulfillment] POST /fulfillments ${orderId} → top:${Object.keys(postRes || {}).join(',')} order.fulfillments.length=${postedCount}`);

  // Re-GET the order to find the fulfillment we just created. fields=+fulfillments.*
  // forces the relation to hydrate. We pick the most recent un-shipped, un-cancelled
  // fulfillment — also makes a manual retry against a half-state order
  // (fulfillment created, shipment never posted) reconcile cleanly without
  // creating a second fulfillment, since the upstream route gates on the
  // ledger's tracking_number anyway and won't call this twice in a row.
  const refreshed = await _medusaFetch('GET', `/admin/orders/${encodeURIComponent(orderId)}?fields=+fulfillments.*`);
  const fulfillments = (refreshed?.order?.fulfillments || [])
    .filter(f => !f.canceled_at)
    .slice()
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  const fresh = fulfillments.find(f => !f.shipped_at) || fulfillments[0];
  if (!fresh?.id) {
    throw new Error('Medusa fulfillment endpoint returned no usable fulfillment id');
  }

  // Step 2 — shipment with tracking label. items: [] tells Medusa "ship
  // everything in this fulfillment".
  await _medusaFetch('POST', `/admin/orders/${encodeURIComponent(orderId)}/fulfillments/${encodeURIComponent(fresh.id)}/shipments`, {
    items: [],
    labels: [{
      tracking_number: trackingNumber,
      tracking_url: trackingUrl,
      label_url: labelUrl || trackingUrl,
    }],
    no_notification: true,
  });

  return { fulfillmentId: fresh.id, shipmentOk: true };
}

module.exports = { markMedusaOrderShipped };

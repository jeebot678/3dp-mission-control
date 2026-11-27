/**
 * Mission Control Orders API Integration
 * Fetches orders from Etsy, eBay, and Medusa APIs
 */

const tokenManager = require('./token-manager');

/**
 * Extract item name from product title using regex patterns
 */
function extractItemNameByPattern(title) {
  if (!title) return null;

  // Game prefixes to strip
  const gamePatterns = [
    /^Team Fortress 2?\s+/i,
    /^TF2\s+/i,
    /^Portal\s*2?\s+/i,
    /^GMOD\s+Source\s+/i,
    /^GMOD\s+/i,
    /^Overwatch\s+/i,
    /^Half[- ]?Life\s*2?\s+/i,
    /^Counter[- ]?Strike\s+/i,
    /^CS:?GO\s+/i,
    /^Minecraft\s+/i,
    /^Fallout\s*\d*\s+/i,
  ];

  // Strip game prefixes
  let cleaned = title;
  for (const pattern of gamePatterns) {
    cleaned = cleaned.replace(pattern, '');
  }

  // Strip common suffixes (order matters!)
  cleaned = cleaned
    .replace(/\s*\|\s*3D\s+Printed.*/i, '')
    .replace(/\s*,\s*Low Poly.*/i, '')
    .replace(/\s*,\s*Team Fortress.*/i, '')
    .replace(/\s*,\s*TF2.*/i, '')
    .replace(/\s*Replica[^a-zA-Z].*/i, '')  // Keep "Replica" only if at end
    .replace(/\s*Model$/i, '')
    .replace(/\s*Figurine$/i, '')
    .replace(/\s*Kit$/i, '')
    // Replace "Butterfly Knife" pattern specially
    .replace(/Spy\s+Butterfly\s+Knife/i, 'Butterfly Knife')
    .replace(/Spy\s+Disguise\s+Kit/i, 'Disguise Kit');

  // Take first 2-3 meaningful words
  const words = cleaned.trim().split(/\s+/).filter(w => w.length > 0);
  if (words.length === 0) return null;

  // Return 1-2 words
  const result = words.slice(0, 2).join(' ');
  return result.length > 0 && result.length <= 20 ? result : null;
}

/**
 * Shorten a product title to 1-2 words
 */
async function shortenProductTitle(title) {
  if (!title) return 'Item';

  // Try regex-based extraction first
  const patternResult = extractItemNameByPattern(title);
  if (patternResult) {
    return patternResult;
  }

  // Fallback: just take first 2 words after splitting on common delimiters
  const parts = title.split(/[|,]/)[0].trim().split(/\s+/);
  if (parts.length <= 2) return title;
  return parts.slice(0, 2).join(' ');
}

/**
 * Batch-shorten multiple product titles using regex patterns
 */
async function batchShortenTitles(titles) {
  console.log(`batchShortenTitles: processing ${titles?.length || 0} titles`);
  if (!titles || titles.length === 0) return {};

  const result = {};
  for (const t of titles) {
    result[t] = await shortenProductTitle(t);
    console.log(`  "${t.substring(0, 35)}..." -> "${result[t]}"`);
  }

  return result;
}

/**
 * Summarize order items for display
 */
function summarizeItems(items) {
  const MAX_LEN = 55;
  const truncate = (s) => s.length > MAX_LEN ? s.substring(0, MAX_LEN - 3) + '...' : s;

  if (!items || items.length === 0) return 'No items';
  if (items.length === 1) {
    const title = items[0].title || items[0].sku || 'Item';
    return truncate(title.split('|')[0].trim());
  }

  const titles = items.map(it => it.title || it.sku || '');
  if (titles.every(t => t.toLowerCase().includes('portal'))) return truncate('Portal bundle');
  if (titles.every(t => t.toLowerCase().includes('tf2') || t.toLowerCase().includes('team fortress'))) return truncate('TF2 bundle');
  if (titles.every(t => t.toLowerCase().includes('overwatch'))) return truncate('Overwatch bundle');
  return `${items.length} items`;
}

/**
 * Split a single "First Last" or "First Middle Last" string into firstName /
 * lastName for the rich-ledger customer columns. Falls back gracefully when
 * the input has only one token. Returns { firstName: '', lastName: '' } for
 * empty input so callers can spread into row builders without null-checking.
 */
function splitName(full) {
  if (!full || typeof full !== 'string') return { firstName: '', lastName: '' };
  const parts = full.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { firstName: '', lastName: '' };
  if (parts.length === 1) return { firstName: parts[0], lastName: '' };
  return { firstName: parts[0], lastName: parts.slice(1).join(' ') };
}

/**
 * Map a platform's status fields to the normalized ledger status:
 *   'open' | 'in_progress' | 'shipped' | 'delivered' | 'cancelled' | 'refunded'
 *
 * `open` = paid, awaiting work; `in_progress` = work has started (kanban-side
 * concern, set by the kanban itself, not derived here); `shipped` = label out
 * the door; `delivered` = carrier confirmed (only some platforms tell us);
 * `cancelled` / `refunded` are terminal sinks.
 */
function normalizeStatus({ isCancelled, isRefunded, isDelivered, isShipped, isPaid }) {
  if (isCancelled) return 'cancelled';
  if (isRefunded) return 'refunded';
  if (isDelivered) return 'delivered';
  if (isShipped) return 'shipped';
  return isPaid ? 'open' : 'open';
}

// Container SKUs: a single Etsy SKU stands in for a multi-pick choice
// because Etsy's variant system can't model "pick N from M". The listing
// uses one SKU per pick-count; the actual user selection is typed into a
// free-text variation. We expand those into real catalog SKUs at ingest
// so print files / BOM / inventory / COGS all target real products.
//
// To add a new container SKU, append a row here. The folder is the
// products.file_path bucket the picks come from. variationIndex is the
// position of the comma-separated user input in the order's variations[]
// (typically 1 — index 0 is the pick-count label).
const CONTAINER_SKU_RULES = {};

// Buyer input is free-text — normalize aggressively so common typos and
// reformulations still match a catalog variant1.
//   "1. First Choice"          → "first choice"
//   "2. Second Choice"         → "second choice"
//   "custom tile"              → "custom"
//   "and another tile."        → "another"
function normalizePickLabel(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/^\s*\d+\s*[.\-]?\s*/, '')   // leading number, optional separator
    .replace(/\b(and|the)\b/g, ' ')        // filler words
    .replace(/\btiles?\b/g, ' ')           // "tile" / "tiles" suffix
    .replace(/[^a-z0-9\s]/g, ' ')          // punctuation → space
    .replace(/\s+/g, ' ')
    .trim();
}

// Resolve a container SKU item into one or more real-catalog items. Returns
// [item] unchanged if the SKU isn't a container, the variation text is
// missing, or any pick fails to match. Splits unitPrice evenly across the
// resolved items so the line subtotal is preserved.
function expandContainerItem(item) {
  const rule = CONTAINER_SKU_RULES[item && item.sku];
  if (!rule) return [item];
  const choiceText = (item.variations || [])[rule.variationIndex] || '';
  const tokens = choiceText.split(',').map(s => s.trim()).filter(Boolean);
  if (tokens.length === 0) return [item];

  const db = require('./db');
  const candidates = db.getProductsByFilePath(rule.folder);
  const byLabel = new Map();
  for (const p of candidates) {
    const key = normalizePickLabel(p.variant1);
    if (key) byLabel.set(key, p);
  }

  const resolved = tokens.map(t => ({ token: t, product: byLabel.get(normalizePickLabel(t)) }));
  if (resolved.some(r => !r.product)) {
    const missing = resolved.filter(r => !r.product).map(r => r.token).join(', ');
    console.warn(`[orders-api] container SKU ${item.sku}: couldn't resolve "${missing}" against folder "${rule.folder}"`);
    return [item];
  }

  const qty = Number(item.quantity) || 1;
  const splitPrice = item.unitPrice != null ? item.unitPrice / resolved.length : null;
  return resolved.map(r => ({
    ...item,
    sku: r.product.sku,
    quantity: qty,
    variations: [r.product.variant1 || normalizePickLabel(r.token)],
    unitPrice: splitPrice,
    lineTotal: splitPrice != null ? splitPrice * qty : null,
    expandedFromSku: item.sku,
  }));
}

function expandContainerSkus(items) {
  const out = [];
  for (const it of (items || [])) {
    for (const exp of expandContainerItem(it)) out.push(exp);
  }
  return out;
}

/**
 * Pure mapper: Etsy receipt JSON → unified order shape used by upsertOrders.
 *
 * Extracted so both the bulk receipts fetcher and the per-receipt backfill
 * fetcher produce identical rows. Caller is responsible for filtering
 * (paid/cancelled) and image hydration since those are bulk-fetch concerns.
 */
function mapEtsyReceipt(order) {
  const transactions = order.transactions || [];
  let shipByDate = null;
  let shipByTimestamp = null;
  if (transactions.length > 0 && transactions[0].expected_ship_date) {
    shipByTimestamp = transactions[0].expected_ship_date * 1000;
    shipByDate = new Date(shipByTimestamp).toISOString();
  }

  const money = (m) => m ? m.amount / m.divisor : null;
  const currency = order.grandtotal?.currency_code
    || order.total_price?.currency_code || 'USD';

  const platformStatus = (order.status || '').toString();
  const isCancelled = /^canceled|cancelled$/i.test(platformStatus);
  const isRefunded = order.is_refunded === true || /^refunded$/i.test(platformStatus);
  const updatedMs = order.updated_timestamp ? order.updated_timestamp * 1000 : null;
  const shipmentTs = (order.shipments && order.shipments[0]?.shipment_notification_timestamp)
    || order.shipped_timestamp || null;
  const shippedMs = shipmentTs ? shipmentTs * 1000 : null;
  const paidMs = order.is_paid ? order.create_timestamp * 1000 : null;
  const cancelledMs = isCancelled ? updatedMs : null;
  const refundedMs = isRefunded ? updatedMs : null;
  const { firstName, lastName } = splitName(order.name);
  const carrier = (order.shipments && order.shipments[0]?.carrier_name) || null;
  const shipMethod = (order.shipments && order.shipments[0]?.mail_class) || null;
  const trackingCode = (order.shipments && order.shipments[0]?.tracking_code)
    || order.tracking_code || null;

  return {
    id: `etsy-${order.receipt_id}`,
    orderId: order.receipt_id.toString(),
    platform: 'etsy',
    platformOrderNumber: order.receipt_id.toString(),
    platformUrl: `https://www.etsy.com/your/orders/sold/completed?order_id=${order.receipt_id}`,
    customerName: order.name || 'Unknown',
    customerFirstName: firstName,
    customerLastName: lastName,
    customerEmail: order.buyer_email || null,
    customerPhone: order.buyer_phone_number || null,
    customerId: order.buyer_user_id != null ? String(order.buyer_user_id) : null,
    createdAt: new Date(order.create_timestamp * 1000).toISOString(),
    createdTimestamp: order.create_timestamp * 1000,
    paidTimestamp: paidMs,
    shippedTimestamp: shippedMs,
    deliveredTimestamp: null,
    cancelledTimestamp: cancelledMs,
    refundedTimestamp: refundedMs,
    updatedTimestamp: updatedMs,
    status: platformStatus || 'open',
    platformStatusRaw: platformStatus,
    normalizedStatus: normalizeStatus({
      isCancelled, isRefunded, isDelivered: false,
      isShipped: !!order.is_shipped, isPaid: !!order.is_paid,
    }),
    isPaid: order.is_paid,
    isShipped: order.is_shipped,
    trackingNumber: trackingCode,
    carrier,
    shippingMethod: shipMethod,
    shipByDate,
    shipByTimestamp,
    giftMessage: order.gift_message || null,
    // Etsy buyers can flag an order as a gift at checkout — buyers usually
    // do this when they don't want a prices-printed slip in the box. We
    // skip the auto-printed packing slip for gift orders.
    isGift: order.is_gift === true,
    buyerNote: order.message_from_buyer || null,
    items: expandContainerSkus(transactions.map(t => {
      const unit = money(t.price);
      const qty = t.quantity || 1;
      return {
        sku: t.sku || 'NO-SKU',
        title: t.title || '',
        quantity: qty,
        variations: (t.variations || []).map(v => v.formatted_value).filter(Boolean),
        listingId: t.listing_id || null,
        listingImageId: t.listing_image_id || null,
        platformLineId: t.transaction_id != null ? String(t.transaction_id) : null,
        platformListingId: t.listing_id != null ? String(t.listing_id) : null,
        thumbnail: null,
        unitPrice: unit,
        lineTotal: unit != null ? unit * qty : null,
      };
    })),
    totalPrice: order.grandtotal ? `${money(order.grandtotal).toFixed(2)} ${currency}` : null,
    pricing: {
      currency,
      subtotal: money(order.subtotal),
      shipping: money(order.total_shipping_cost),
      tax: money(order.total_tax_cost),
      discount: money(order.discount_amt),
      total: money(order.grandtotal),
    },
    shippingAddress: {
      name: order.name || '',
      line1: order.first_line || '',
      line2: order.second_line || '',
      city: order.city || '',
      state: order.state || '',
      zip: order.zip || '',
      country: order.country_iso || 'US'
    },
    shipToName: order.name || null,
    state: 'waiting',
    summary: null,
  };
}

/**
 * Fill in missing Etsy item thumbnails on the given orders array. Mutates
 * each item's `thumbnail` field in place when a fetch succeeds. Only touches
 * Etsy items with a null/undefined thumbnail and both listingId+listingImageId
 * set, so it's safe to call repeatedly.
 *
 * Used by the packing-slip print path: orders that have moved out of the
 * "open receipts" window stop being touched by fetchEtsyOrders, so any item
 * whose initial image fetch failed (or whose order predates that code) sits
 * forever with thumbnail:null. Backfilling here means a slip reprint will
 * fix the order's thumbnails once and they stay fixed in state.json.
 *
 * Returns the count of thumbnails actually filled (so callers can decide
 * whether to persist state).
 */
async function backfillEtsyThumbnails(orders) {
  if (!Array.isArray(orders) || orders.length === 0) return 0;
  let creds;
  try { creds = tokenManager.getEtsyCredentials(); } catch { return 0; }
  const apiKey = creds && creds.apiKey;
  if (!apiKey) return 0;

  // Etsy v3 caps at 5 req/sec (header: x-limit-per-second). Firing every
  // missing thumbnail in parallel (an unbounded Promise.all) reliably trips
  // 429s and silently drops the failed ones (.catch swallows). Even pure
  // sequential fetches exceed 5/sec on a fast network, so we pace explicitly:
  // sequential dispatch with ~250ms between requests = ~4/sec, comfortably
  // under the cap.
  const tasks = [];
  for (const order of orders) {
    if ((order.platform || '').toLowerCase() !== 'etsy') continue;
    for (const item of (order.items || [])) {
      if (item.thumbnail) continue;
      if (!item.listingId || !item.listingImageId) continue;
      tasks.push(item);
    }
  }
  if (tasks.length === 0) return 0;

  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  for (const item of tasks) {
    try {
      const r = await fetch(
        `https://openapi.etsy.com/v3/application/listings/${item.listingId}/images/${item.listingImageId}`,
        { headers: { 'x-api-key': apiKey } }
      );
      if (r.ok) {
        const img = await r.json();
        if (img) item.thumbnail = img.url_570xN || img.url_170x135 || null;
      }
    } catch {}
    await sleep(250);
  }
  let filled = 0;
  for (const order of orders) {
    if ((order.platform || '').toLowerCase() !== 'etsy') continue;
    for (const item of (order.items || [])) if (item.thumbnail) filled++;
  }
  return filled;
}

/**
 * Fetch open orders from Etsy
 * Uses the Receipts API to get orders that haven't shipped
 */
async function fetchEtsyOrders() {
  const { shopId, accessToken, apiKey } = tokenManager.getEtsyCredentials();

  // Fetch receipts (orders) - was_shipped=false for open orders
  const url = `https://openapi.etsy.com/v3/application/shops/${shopId}/receipts?was_shipped=false&limit=100`;

  const response = await fetch(url, {
    headers: {
      'x-api-key': apiKey,
      'Authorization': `Bearer ${accessToken}`
    }
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`Etsy API error: ${response.status} - ${error}`);
  }

  const data = await response.json();

  // Transform to unified order format, filtering out canceled orders.
  // Mapping body lives in mapEtsyReceipt() so the per-order backfill
  // fetcher can reuse it.
  const orders = (data.results || [])
    .filter(order => {
      const status = (order.status || '').toLowerCase();
      return order.is_paid && status !== 'canceled' && status !== 'cancelled';
    })
    .map(mapEtsyReceipt);

  // Thumbnail hydration is handled by backfillEtsyThumbnails (paced under
  // Etsy's 5 req/sec cap), called once from syncOrders after this returns.
  return orders;
}

/**
 * Pure mapper: eBay order JSON → unified order shape used by upsertOrders.
 * Caller handles tracking/shippedDate enrichment via fulfillmentHrefs[0]
 * (only relevant for the shipped-window pass) and image hydration.
 */
function mapEbayOrder(order) {
  const fsi = order.fulfillmentStartInstructions || [];
  let trackingNumber = null;
  if (fsi.length > 0 && fsi[0].shippingStep) {
    trackingNumber = fsi[0].shippingStep.shipmentTrackingNumber || null;
  }

  let shipByDate = null;
  let shipByTimestamp = null;
  const lineItems = order.lineItems || [];
  if (lineItems.length > 0 && lineItems[0].lineItemFulfillmentInstructions?.shipByDate) {
    const rawDate = lineItems[0].lineItemFulfillmentInstructions.shipByDate;
    const dateObj = new Date(rawDate);
    dateObj.setHours(dateObj.getHours() - 8);
    shipByDate = dateObj.toISOString();
    shipByTimestamp = dateObj.getTime();
  }

  const shipToAddress = fsi[0]?.shippingStep?.shipTo || {};
  const createdMs = new Date(order.creationDate).getTime();
  const isPaid = order.orderPaymentStatus === 'PAID';
  const isShipped = order.orderFulfillmentStatus === 'FULFILLED';
  const cancelStatusRaw = order.cancelStatus?.cancelState || null;
  const isCancelled = !!(cancelStatusRaw && cancelStatusRaw !== 'NONE_REQUESTED');
  const paidMs = (() => {
    const pmts = order.paymentSummary?.payments || [];
    const captured = pmts.find(p => p.paymentStatus === 'PAID' && p.paymentDate);
    if (captured) return new Date(captured.paymentDate).getTime();
    return isPaid ? createdMs : null;
  })();
  const cancelledMs = order.cancelStatus?.cancelledDate
    ? new Date(order.cancelStatus.cancelledDate).getTime()
    : (isCancelled ? createdMs : null);
  const updatedMs = order.lastModifiedDate ? new Date(order.lastModifiedDate).getTime() : null;
  const buyerName = shipToAddress.fullName || order.buyer?.username || 'Unknown';
  const { firstName, lastName } = splitName(shipToAddress.fullName || '');
  const platformOrderNumber = order.legacyOrderId || order.orderId;
  const carrier = fsi[0]?.shippingStep?.shippingCarrierCode || null;
  const shipMethod = fsi[0]?.shippingStep?.shippingServiceCode || null;
  const buyerPhone = shipToAddress.primaryPhone?.phoneNumber
    || shipToAddress.contactAddress?.primaryPhone || null;
  const platformStatusRaw = `${order.orderPaymentStatus || ''}/${order.orderFulfillmentStatus || ''}`;

  return {
    id: `ebay-${order.orderId}`,
    orderId: order.orderId,
    platform: 'ebay',
    platformOrderNumber: String(platformOrderNumber),
    platformUrl: `https://www.ebay.com/mesh/ord/details?orderid=${encodeURIComponent(order.orderId)}`,
    customerName: buyerName,
    customerFirstName: firstName,
    customerLastName: lastName,
    customerEmail: order.buyer?.buyerRegistrationAddress?.email || null,
    customerPhone: buyerPhone,
    customerId: order.buyer?.username || null,
    createdAt: order.creationDate,
    createdTimestamp: createdMs,
    paidTimestamp: paidMs,
    shippedTimestamp: isShipped ? (updatedMs || createdMs) : null,
    deliveredTimestamp: null,
    cancelledTimestamp: cancelledMs,
    refundedTimestamp: null,
    updatedTimestamp: updatedMs,
    status: order.orderFulfillmentStatus || 'NOT_STARTED',
    platformStatusRaw,
    normalizedStatus: normalizeStatus({
      isCancelled, isRefunded: false, isDelivered: false, isShipped, isPaid,
    }),
    isPaid,
    isShipped,
    trackingNumber,
    carrier,
    shippingMethod: shipMethod,
    shipByDate,
    shipByTimestamp,
    // eBay surfaces gifts at the line-item level (giftDetails block); roll
    // up to a single order-level flag/message for our use. If any item was
    // marked as a gift, the whole order skips the auto-printed slip.
    giftMessage: (() => {
      const li = lineItems.find(it => it.giftDetails && it.giftDetails.message);
      return li ? li.giftDetails.message : null;
    })(),
    isGift: lineItems.some(it => it && it.giftDetails),
    buyerNote: null,
    items: lineItems.map(item => {
      const unit = item.lineItemCost ? parseFloat(item.lineItemCost.value) : null;
      const qty = item.quantity || 1;
      return {
        sku: item.sku ? item.sku.split('_')[0] : 'NO-SKU',
        title: item.title || '',
        quantity: qty,
        variations: (item.variationAspects || []).map(v => v.value).filter(Boolean),
        legacyItemId: item.legacyItemId || null,
        platformLineId: item.lineItemId != null ? String(item.lineItemId) : null,
        platformListingId: item.legacyItemId != null ? String(item.legacyItemId) : null,
        thumbnail: null,
        unitPrice: unit,
        lineTotal: unit != null ? unit * qty : null,
      };
    }),
    totalPrice: order.pricingSummary?.total ? `${order.pricingSummary.total.value} ${order.pricingSummary.total.currency}` : null,
    pricing: (() => {
      const ps = order.pricingSummary || {};
      const num = (m) => m ? parseFloat(m.value) : null;
      return {
        currency: ps.total?.currency || 'USD',
        subtotal: num(ps.priceSubtotal),
        shipping: num(ps.deliveryCost),
        tax: (ps.tax || []).reduce((s, t) => s + (parseFloat(t.value) || 0), 0) || null,
        discount: num(ps.totalDiscountAmount),
        total: num(ps.total),
      };
    })(),
    shippingAddress: {
      name: shipToAddress.fullName || '',
      line1: shipToAddress.contactAddress?.addressLine1 || '',
      line2: shipToAddress.contactAddress?.addressLine2 || '',
      city: shipToAddress.contactAddress?.city || '',
      state: shipToAddress.contactAddress?.stateOrProvince || '',
      zip: shipToAddress.contactAddress?.postalCode || '',
      country: shipToAddress.contactAddress?.countryCode || 'US'
    },
    shipToName: shipToAddress.fullName || null,
    state: 'waiting',
    summary: null
  };
}

/**
 * Fetch open orders from eBay
 * Uses the Fulfillment API to get orders
 */
async function fetchEbayOrders() {
  const { accessToken } = tokenManager.getEbayCredentials();

  // Fetch orders - filter for orders that need fulfillment
  // orderfulfillmentstatus filter: NOT_STARTED or IN_PROGRESS
  const url = 'https://api.ebay.com/sell/fulfillment/v1/order?filter=orderfulfillmentstatus:%7BNOT_STARTED%7CIN_PROGRESS%7D&limit=100';

  const response = await fetch(url, {
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    }
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`eBay API error: ${response.status} - ${error}`);
  }

  const data = await response.json();

  // Transform to unified order format. Mapping body lives in mapEbayOrder()
  // so the per-order backfill fetcher can reuse it.
  const orders = (data.orders || []).map(mapEbayOrder);

  // Fetch item images via Browse API (requires application-scoped token).
  // Cache per legacyItemId to avoid duplicate lookups within a sync.
  try {
    const appToken = await tokenManager.getEbayAppToken();
    const imageCache = new Map();
    const jobs = [];
    for (const order of orders) {
      for (const item of order.items) {
        if (!item.legacyItemId) continue;
        if (imageCache.has(item.legacyItemId)) {
          item.thumbnail = imageCache.get(item.legacyItemId);
          continue;
        }
        const headers = { 'Authorization': `Bearer ${appToken}` };
        const job = (async () => {
          // Try single-item lookup first. Multi-variation listings return
          // errorId 11006 and must be fetched via the item-group endpoint.
          let url = null;
          const single = await fetch(
            `https://api.ebay.com/buy/browse/v1/item/get_item_by_legacy_id?legacy_item_id=${item.legacyItemId}`,
            { headers }
          ).then(r => r.ok ? r.json() : null).catch(() => null);

          if (single) {
            url = single.image?.imageUrl || single.thumbnailImages?.[0]?.imageUrl || null;
          } else {
            const group = await fetch(
              `https://api.ebay.com/buy/browse/v1/item/get_items_by_item_group?item_group_id=${item.legacyItemId}`,
              { headers }
            ).then(r => r.ok ? r.json() : null).catch(() => null);
            const first = group?.items?.[0];
            url = first?.image?.imageUrl || first?.thumbnailImages?.[0]?.imageUrl || null;
          }

          imageCache.set(item.legacyItemId, url);
          item.thumbnail = url;
        })();
        jobs.push(job);
      }
    }
    if (jobs.length > 0) await Promise.all(jobs);
  } catch (e) {
    console.error('[orders-api] eBay image fetch skipped:', e.message);
  }

  return orders;
}

/** Field set passed to Medusa's `?fields=` so both bulk + single-order
 *  fetchers retrieve the same rich payload. */
const MEDUSA_ORDER_FIELDS = '+customer.*,+shipping_address.*,+currency_code,+email,+metadata,+total,+subtotal,+tax_total,+shipping_total,+discount_total,+item_total,+item_subtotal,+items.*,+fulfillments.*,+canceled_at,+payment_status,+fulfillment_status';

/**
 * Pure mapper: Medusa admin order JSON → unified order shape used by
 * upsertOrders. Used by both the bulk listing fetcher and the per-id
 * backfill fetcher so they produce identical rows.
 */
function mapMedusaOrder(order) {
  const addr = order.shipping_address || {};
  const customerName = [addr.first_name, addr.last_name].filter(Boolean).join(' ')
    || [order.customer?.first_name, order.customer?.last_name].filter(Boolean).join(' ')
    || order.email
    || 'Unknown';

  // Medusa doesn't ship a processing deadline — derive 5 calendar days from
  // order creation so the In Progress countdown works the same as Etsy/eBay.
  const MEDUSA_PROCESSING_DAYS = 5;
  const createdMs = new Date(order.created_at).getTime();
  const shipByMs = createdMs + MEDUSA_PROCESSING_DAYS * 86400000;

  const isPaid = order.payment_status === 'captured';
  const isShipped = order.fulfillment_status === 'fulfilled';
  const isCancelled = order.status === 'canceled';
  const cancelledMs = order.canceled_at ? new Date(order.canceled_at).getTime() : null;
  const updatedMs = order.updated_at ? new Date(order.updated_at).getTime() : null;
  const paidMs = isPaid ? createdMs : null;
  const fulfillment0 = (order.fulfillments && order.fulfillments[0]) || null;
  const shippedMs = fulfillment0?.shipped_at
    ? new Date(fulfillment0.shipped_at).getTime()
    : (isShipped ? (updatedMs || createdMs) : null);
  const deliveredMs = fulfillment0?.delivered_at
    ? new Date(fulfillment0.delivered_at).getTime()
    : null;
  const customerEmail = order.email || order.customer?.email || null;
  const firstName = addr.first_name || order.customer?.first_name || '';
  const lastName = addr.last_name || order.customer?.last_name || '';
  const platformStatusRaw = `${order.payment_status || ''}/${order.fulfillment_status || ''}/${order.status || ''}`;

  // Kanban id format: `medusa-${public_order_id || internal_id}`. The ledger
  // is keyed on the same value (its `order_id` column) — without this
  // alignment, frontend ids derived from the ledger (e.g. `medusa-33796222`)
  // wouldn't match state.json entries (`medusa-order_01…`), and every
  // findOrderAcrossPlatforms() lookup would miss. medusaInternalId is kept
  // alongside because Medusa's admin API still expects the long
  // `order_01…` form for fulfillment + shipment writes.
  const publicId = order.metadata?.public_order_id || order.id;
  return {
    id: `medusa-${publicId}`,
    orderId: publicId,
    medusaInternalId: order.id,
    platform: 'medusa',
    platformOrderNumber: order.display_id != null ? String(order.display_id) : null,
    platformUrl: null,
    customerName,
    customerFirstName: firstName,
    customerLastName: lastName,
    customerEmail,
    customerPhone: order.customer?.phone || addr.phone || null,
    customerId: order.customer_id || order.customer?.id || null,
    createdAt: order.created_at,
    createdTimestamp: createdMs,
    paidTimestamp: paidMs,
    shippedTimestamp: shippedMs,
    deliveredTimestamp: deliveredMs,
    cancelledTimestamp: cancelledMs,
    refundedTimestamp: null,
    updatedTimestamp: updatedMs,
    status: order.status || 'pending',
    platformStatusRaw,
    normalizedStatus: normalizeStatus({
      isCancelled, isRefunded: false, isDelivered: !!deliveredMs, isShipped, isPaid,
    }),
    isPaid,
    isShipped,
    trackingNumber: fulfillment0?.tracking_numbers?.[0] || null,
    carrier: fulfillment0?.shipping_option?.provider_id || null,
    shippingMethod: fulfillment0?.shipping_option?.name || null,
    shipByDate: new Date(shipByMs).toISOString(),
    shipByTimestamp: shipByMs,
    giftMessage: order.metadata?.gift_message || null,
    buyerNote: order.metadata?.note || null,
    items: (order.items || []).map(item => {
      const unit = item.unit_price != null ? Number(item.unit_price)
        : (item.original_total != null && item.quantity ? Number(item.original_total) / item.quantity : null);
      const qty = item.quantity || 1;
      // Medusa requires unique SKUs per variant within a product, so we
      // suffix the storefront SKUs (12501-small-4-2-white) while the
      // catalog uses bare 5-digit values (12501). Strip back to the
      // catalog form at ingest — same rule print-files-api.js applies
      // before its DB lookup.
      const rawSku = item.variant_sku || '';
      const baseMatch = rawSku.match(/^(\d{5})/);
      const sku = baseMatch ? baseMatch[1] : (rawSku || 'NO-SKU');
      return {
        sku,
        title: item.product_title || item.title || '',
        quantity: qty,
        variations: item.subtitle ? [item.subtitle] : [],
        platformLineId: item.id || null,
        platformListingId: item.product_id || null,
        thumbnail: item.thumbnail || null,
        unitPrice: unit,
        lineTotal: unit != null ? unit * qty : (item.original_total != null ? Number(item.original_total) : null),
      };
    }),
    totalPrice: order.summary?.original_order_total != null
      ? `${order.summary.original_order_total.toFixed(2)} ${order.currency_code || 'usd'}`
      : null,
    pricing: (() => {
      const n = (v) => v == null ? null : Number(v);
      return {
        currency: (order.currency_code || 'USD').toUpperCase(),
        subtotal: n(order.item_subtotal ?? order.subtotal),
        shipping: n(order.shipping_total),
        tax: n(order.tax_total),
        discount: n(order.discount_total),
        total: n(order.total ?? order.summary?.original_order_total),
      };
    })(),
    shippingAddress: {
      name: [addr.first_name, addr.last_name].filter(Boolean).join(' '),
      line1: addr.address_1 || '',
      line2: addr.address_2 || '',
      city: addr.city || '',
      state: addr.province || '',
      zip: addr.postal_code || '',
      country: addr.country_code?.toUpperCase() || 'US',
    },
    shipToName: [addr.first_name, addr.last_name].filter(Boolean).join(' ') || null,
    state: 'waiting',
    summary: null,
  };
}

/**
 * Fetch open orders from Medusa v2
 * Uses the Admin Orders API with field expansion for customer/address data
 */
async function fetchMedusaOrders() {
  const { baseUrl, authHeader } = tokenManager.getMedusaCredentials();

  // Request customer + shipping_address + email + currency + metadata via field expansion
  const url = `${baseUrl}/admin/orders?limit=100&order=-created_at&fields=${encodeURIComponent(MEDUSA_ORDER_FIELDS)}`;

  const response = await fetch(url, {
    headers: { 'Authorization': authHeader },
    signal: AbortSignal.timeout(30000),
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`Medusa API error: ${response.status} - ${error}`);
  }

  const data = await response.json();

  const orders = (data.orders || [])
    .filter(order => {
      return order.status !== 'canceled' && order.fulfillment_status !== 'fulfilled';
    })
    .map(mapMedusaOrder);

  return orders;
}


/**
 * TikTok Shop — scaffold only.
 *
 * API integration isn't wired yet (no credentials, no endpoint shape chosen).
 * The stub fetchers return [] so the sync loop can fan out across every
 * platform symmetrically and the analytics page can list "tiktok" as a
 * platform option today. When access lands, swap these two functions for
 * real implementations and the rest of the pipeline (ledger upsert,
 * shipped-window detection, per-platform aggregates) just works.
 *
 * Docs reference: https://partner.tiktokshop.com/docv2/page/opendocintro
 */
let _tiktokWarned = false;
async function fetchTiktokOrders() {
  if (!_tiktokWarned) {
    console.log('[orders-api] TikTok Shop integration not configured — skipping.');
    _tiktokWarned = true;
  }
  return [];
}
async function fetchTiktokShippedSince(sinceMs) {
  void sinceMs;
  return [];
}

/**
 * Fetch all orders from all platforms and merge them
 * Sorted by ship-by date (soonest first)
 * Adds AI-generated summaries for multi-item orders
 */
async function fetchAllOrders() {
  const results = {
    etsy: [],
    ebay: [],
    medusa: [],
    tiktok: [],
    errors: []
  };

  // Fetch from all platforms in parallel. TikTok is a stub today — returns
  // [] quickly — but sits in the same array so adding a real implementation
  // later requires no structural changes here.
  const [etsyResult, ebayResult, medusaResult, tiktokResult] = await Promise.allSettled([
    fetchEtsyOrders(),
    fetchEbayOrders(),
    fetchMedusaOrders(),
    fetchTiktokOrders(),
  ]);

  if (etsyResult.status === 'fulfilled') {
    results.etsy = etsyResult.value;
  } else {
    results.errors.push({ platform: 'etsy', error: etsyResult.reason.message });
  }

  if (ebayResult.status === 'fulfilled') {
    results.ebay = ebayResult.value;
  } else {
    results.errors.push({ platform: 'ebay', error: ebayResult.reason.message });
  }

  if (medusaResult.status === 'fulfilled') {
    results.medusa = medusaResult.value;
  } else {
    results.errors.push({ platform: 'medusa', error: medusaResult.reason.message });
  }

  if (tiktokResult.status === 'fulfilled') {
    results.tiktok = tiktokResult.value;
  } else {
    results.errors.push({ platform: 'tiktok', error: tiktokResult.reason.message });
  }

  // Merge all orders
  const allOrders = [...results.etsy, ...results.ebay, ...results.medusa, ...results.tiktok];

  // Generate summaries for all orders
  allOrders.forEach(order => {
    order.summary = summarizeItems(order.items);
  });

  // For multi-item orders, generate shortened item names for tags
  const multiItemOrders = allOrders.filter(o => o.items && o.items.length > 1);
  if (multiItemOrders.length > 0) {
    console.log(`Generating shortened tags for ${multiItemOrders.length} multi-item orders...`);

    // Collect all unique titles that need shortening
    const allTitles = new Set();
    multiItemOrders.forEach(order => {
      order.items.forEach(item => {
        if (item.title) allTitles.add(item.title);
      });
    });

    // Batch-shorten all titles
    const shortenedMap = await batchShortenTitles(Array.from(allTitles));

    // Apply shortened names to items
    multiItemOrders.forEach(order => {
      order.items.forEach(item => {
        if (item.title && shortenedMap[item.title]) {
          item.shortName = shortenedMap[item.title];
        }
      });
    });
  }

  // Sort by ship-by date (soonest first), orders without ship-by go to end
  allOrders.sort((a, b) => {
    const aTime = a.shipByTimestamp || Infinity;
    const bTime = b.shipByTimestamp || Infinity;
    return aTime - bTime;
  });

  // Update the byPlatform arrays with summaries
  results.etsy = allOrders.filter(o => o.platform === 'etsy');
  results.ebay = allOrders.filter(o => o.platform === 'ebay');
  results.medusa = allOrders.filter(o => o.platform === 'medusa');
  results.tiktok = allOrders.filter(o => o.platform === 'tiktok');

  return {
    orders: allOrders,
    byPlatform: {
      etsy: results.etsy,
      ebay: results.ebay,
      medusa: results.medusa,
      tiktok: results.tiktok
    },
    errors: results.errors,
    syncedAt: new Date().toISOString()
  };
}

/**
 * Fetch orders that have shipped within the last `daysBack` days from each
 * platform, in the unified order format with `isShipped = true`.
 *
 * This is the counterpart to fetchAllOrders. The open-order queries filter
 * shipped orders OUT at the API level, so a shipped order placed last week
 * and shipped today would otherwise never reach the ledger. These fetchers
 * close that gap — feed their output through orderLedger.upsertOrders() and
 * the ledger's shipped_at field flips on the transition.
 *
 * Deliberately simpler than the open-order fetchers: no image enrichment
 * (already persisted in ledger raw_json at first-seen) and the transform is
 * inlined to keep the shipped-window path self-contained. When the transform
 * evolves the open-order code is the source of truth — keep the two in sync.
 */

// Etsy: was_shipped=true, filtered by placement date (min_created is placement,
// not shipment — the API lacks a shipped-date filter). Paginates because a
// busy shop easily exceeds the 100-row page cap; the hard ceiling of
// ETSY_MAX_PAGES keeps a runaway from hammering the API.
const ETSY_PAGE = 100;
const ETSY_MAX_PAGES = 20; // 2000 receipts per poll = plenty of headroom.

async function fetchEtsyShippedSince(sinceMs) {
  const { shopId, accessToken, apiKey } = tokenManager.getEtsyCredentials();
  const minCreated = Math.floor(sinceMs / 1000);

  const raw = [];
  for (let page = 0; page < ETSY_MAX_PAGES; page++) {
    const offset = page * ETSY_PAGE;
    const url = `https://openapi.etsy.com/v3/application/shops/${shopId}/receipts?was_shipped=true&min_created=${minCreated}&limit=${ETSY_PAGE}&offset=${offset}`;
    const response = await fetch(url, {
      headers: { 'x-api-key': apiKey, 'Authorization': `Bearer ${accessToken}` }
    });
    if (!response.ok) throw new Error(`Etsy shipped API error: ${response.status} - ${await response.text()}`);
    const data = await response.json();
    const chunk = data.results || [];
    raw.push(...chunk);
    if (chunk.length < ETSY_PAGE) break;
  }

  // Use the rich mapper so newly-discovered shipped orders arrive in the
  // ledger with the same column coverage as open-order ingest. The mapper
  // pulls shippedTimestamp from order.shipments[0] when present, so the
  // shipped-window detection still works downstream.
  return raw
    .filter(order => {
      const status = (order.status || '').toLowerCase();
      return order.is_paid && status !== 'canceled' && status !== 'cancelled';
    })
    .map(mapEtsyReceipt);
}

// eBay: the `orderfulfillmentstatus` filter only accepts NOT_STARTED and
// IN_PROGRESS (not FULFILLED) — error 30800 otherwise. To get shipped
// orders, filter by lastmodifieddate (shipments bump the timestamp) and
// keep only FULFILLED rows client-side. Paginates for the same reason as
// Etsy: 100/page can be a drop in a busy seller's bucket.
const EBAY_PAGE = 100;
const EBAY_MAX_PAGES = 20;

async function fetchEbayShippedSince(sinceMs) {
  const { accessToken } = tokenManager.getEbayCredentials();
  const fromIso = new Date(sinceMs).toISOString();
  const filter = `lastmodifieddate:[${fromIso}..]`;

  const raw = [];
  for (let page = 0; page < EBAY_MAX_PAGES; page++) {
    const offset = page * EBAY_PAGE;
    const url = `https://api.ebay.com/sell/fulfillment/v1/order?filter=${encodeURIComponent(filter)}&limit=${EBAY_PAGE}&offset=${offset}`;
    const response = await fetch(url, {
      headers: { 'Authorization': `Bearer ${accessToken}`, 'Content-Type': 'application/json' }
    });
    if (!response.ok) throw new Error(`eBay shipped API error: ${response.status} - ${await response.text()}`);
    const data = await response.json();
    const chunk = data.orders || [];
    raw.push(...chunk);
    if (chunk.length < EBAY_PAGE) break;
  }

  const fulfilled = raw.filter(order => order.orderFulfillmentStatus === 'FULFILLED');

  // eBay's order endpoint returns fulfillmentStartInstructions (where the label
  // is going) but not the actual fulfillment record with tracking. Tracking and
  // shippedDate live at the resource in fulfillmentHrefs[0]. Fetch those in
  // parallel; a single miss leaves the order without tracking but doesn't fail
  // the whole batch.
  await Promise.all(fulfilled.map(async (order) => {
    const href = order.fulfillmentHrefs?.[0];
    if (!href) return;
    try {
      const fr = await fetch(href, { headers: { 'Authorization': `Bearer ${accessToken}` } });
      if (!fr.ok) return;
      const fd = await fr.json();
      order._tracking = fd.shipmentTrackingNumber || null;
      order._shippedAt = fd.shippedDate ? new Date(fd.shippedDate).getTime() : null;
    } catch { /* leave unset */ }
  }));

  // Run the orders through the rich mapper so newly-discovered shipped
  // orders land in the ledger with full address, customer fields, paid_at,
  // etc. Preserve the precise shippedTimestamp from fulfillmentHrefs[0]
  // (set above as `_shippedAt`) since the mapper otherwise falls back to
  // updatedAt for shipped orders.
  return fulfilled.map(order => {
    const mapped = mapEbayOrder(order);
    if (order._tracking) mapped.trackingNumber = order._tracking;
    if (order._shippedAt) mapped.shippedTimestamp = order._shippedAt;
    return mapped;
  });
}

// Medusa: inverse of the open-order filter. Uses created_at[gte] window.
async function fetchMedusaShippedSince(sinceMs) {
  const { baseUrl, authHeader } = tokenManager.getMedusaCredentials();
  const fromIso = new Date(sinceMs).toISOString();
  const fields = '+customer.*,+shipping_address.*,+currency_code,+email,+metadata,+total,+subtotal,+tax_total,+shipping_total,+discount_total,+item_total,+item_subtotal';
  const url = `${baseUrl}/admin/orders?limit=100&order=-created_at&fields=${encodeURIComponent(fields)}&created_at[gte]=${encodeURIComponent(fromIso)}`;

  const response = await fetch(url, {
    headers: { 'Authorization': authHeader },
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`Medusa shipped API error: ${response.status} - ${await response.text()}`);
  const data = await response.json();

  // Same rich-mapper treatment as the open-orders fetcher.
  return (data.orders || [])
    .filter(order => order.status !== 'canceled' && order.fulfillment_status === 'fulfilled')
    .map(mapMedusaOrder);
}

/**
 * Fetch shipped orders from all platforms in parallel. Returns { orders, errors }.
 * Callers are expected to feed `orders` through orderLedger.upsertOrders() —
 * the ledger handles deduping and sets shipped_at on transition.
 */
async function fetchShippedWindow(daysBack = 30) {
  const sinceMs = Date.now() - daysBack * 86400000;
  const [etsyR, ebayR, medusaR, tiktokR] = await Promise.allSettled([
    fetchEtsyShippedSince(sinceMs),
    fetchEbayShippedSince(sinceMs),
    fetchMedusaShippedSince(sinceMs),
    fetchTiktokShippedSince(sinceMs),
  ]);
  const orders = [];
  const errors = [];
  if (etsyR.status === 'fulfilled') orders.push(...etsyR.value);
  else errors.push({ platform: 'etsy', error: etsyR.reason.message });
  if (ebayR.status === 'fulfilled') orders.push(...ebayR.value);
  else errors.push({ platform: 'ebay', error: ebayR.reason.message });
  if (medusaR.status === 'fulfilled') orders.push(...medusaR.value);
  else errors.push({ platform: 'medusa', error: medusaR.reason.message });
  if (tiktokR.status === 'fulfilled') orders.push(...tiktokR.value);
  else errors.push({ platform: 'tiktok', error: tiktokR.reason.message });
  return { orders, errors };
}

/**
 * Per-order refetchers — used by the rich-ledger backfill (Phase 2) to pull
 * a single order from each platform and re-normalize it into the unified
 * shape. Each returns one order object on success or throws an Error
 * carrying a `.status` property (404 / 403 / 5xx) so callers can branch
 * specifically on "the platform won't give us this one anymore."
 */
async function fetchEtsyReceiptById(receiptId) {
  const { shopId, accessToken, apiKey } = tokenManager.getEtsyCredentials();
  const url = `https://openapi.etsy.com/v3/application/shops/${shopId}/receipts/${encodeURIComponent(receiptId)}`;
  const resp = await fetch(url, {
    headers: { 'x-api-key': apiKey, 'Authorization': `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(20000),
  });
  if (!resp.ok) {
    const err = new Error(`Etsy receipt ${receiptId} HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
    err.status = resp.status;
    throw err;
  }
  return mapEtsyReceipt(await resp.json());
}

async function fetchEbayOrderById(orderId) {
  const { accessToken } = tokenManager.getEbayCredentials();
  const url = `https://api.ebay.com/sell/fulfillment/v1/order/${encodeURIComponent(orderId)}`;
  const resp = await fetch(url, {
    headers: { 'Authorization': `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(20000),
  });
  if (!resp.ok) {
    const err = new Error(`eBay order ${orderId} HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
    err.status = resp.status;
    throw err;
  }
  return mapEbayOrder(await resp.json());
}

async function fetchMedusaOrderById(orderId) {
  const { baseUrl, authHeader } = tokenManager.getMedusaCredentials();
  const url = `${baseUrl}/admin/orders/${encodeURIComponent(orderId)}?fields=${encodeURIComponent(MEDUSA_ORDER_FIELDS)}`;
  const resp = await fetch(url, {
    headers: { 'Authorization': authHeader },
    signal: AbortSignal.timeout(20000),
  });
  if (!resp.ok) {
    const err = new Error(`Medusa order ${orderId} HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
    err.status = resp.status;
    throw err;
  }
  const body = await resp.json();
  return mapMedusaOrder(body.order || body);
}

module.exports = {
  fetchEtsyOrders,
  fetchEbayOrders,
  fetchMedusaOrders,
  fetchTiktokOrders,
  fetchAllOrders,
  fetchEtsyShippedSince,
  fetchEbayShippedSince,
  fetchMedusaShippedSince,
  fetchTiktokShippedSince,
  fetchShippedWindow,
  fetchEtsyReceiptById,
  fetchEbayOrderById,
  fetchMedusaOrderById,
  mapEtsyReceipt,
  mapEbayOrder,
  mapMedusaOrder,
  backfillEtsyThumbnails,
  summarizeItems,
  shortenProductTitle,
  batchShortenTitles,
  expandContainerSkus,
};

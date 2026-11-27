/**
 * Order Ledger — durable record of every order we've ever observed.
 *
 * Upstream APIs (Etsy Receipts, eBay Fulfillment, Medusa Admin) drop completed
 * orders out of their "open" queries, so any analytics or payout accounting has
 * to persist locally. This module handles upserts on each sync and exposes
 * query helpers for the analytics/payouts endpoints.
 *
 * Money is stored in integer cents to avoid float drift. Cents conversion is
 * centralized in toCents() below — always use it rather than multiplying inline.
 *
 * Items are captured at first-seen and frozen. Once a line has a credit
 * assignment (defaults 'Unassigned'), later syncs will not overwrite it; otherwise
 * a re-poll could wipe an operator assignment.
 */

const db = require('./db');

const DEFAULT_CREDIT = 'Unassigned';
const ETSY_IOSS_LOOKUP_STATUSES = new Set(['present', 'not_present', 'auth_required', 'error']);
const ETSY_IOSS_DEFAULT_SOURCE = 'etsy-orders-page';
const ETSY_IOSS_RETRY_DELAY_MS = 15 * 60 * 1000;
const ETSY_IOSS_ERROR_MAX_LENGTH = 500;

/**
 * IOSS identifiers are exactly `IM` followed by ten digits. Etsy sometimes
 * renders spaces between groups, so whitespace and letter case are the only
 * display differences we normalize; punctuation and all other formats fail
 * closed. Validation errors deliberately never echo the supplied value.
 */
function normalizeEtsyIossNumber(value) {
  if (typeof value !== 'string') {
    throw new Error('Invalid Etsy IOSS number format');
  }
  const normalized = value.trim().toUpperCase().replace(/[\s\u00a0]+/g, '');
  if (!/^IM\d{10}$/.test(normalized)) {
    throw new Error('Invalid Etsy IOSS number format');
  }
  return normalized;
}

/** Keep browser/DOM errors useful without ever persisting a tax identifier. */
function redactEtsyIossError(value) {
  if (value == null || value === '') return null;
  const raw = value instanceof Error ? value.message : String(value);
  const redacted = raw
    .replace(/(\bIOSS(?:\s*(?:number|id))?\s*[:=]\s*)\S+/gi, '$1[REDACTED]')
    .replace(/\bIM(?:[\s\u00a0.-]*\d){10}\b/gi, '[REDACTED IOSS]')
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  return redacted ? redacted.slice(0, ETSY_IOSS_ERROR_MAX_LENGTH) : null;
}

function safeEtsyIossScanState(row) {
  if (!row) return null;
  return {
    orderId: String(row.order_id),
    status: row.etsy_ioss_lookup_status || null,
    checkedAt: row.etsy_ioss_checked_at == null ? null : Number(row.etsy_ioss_checked_at),
    source: redactEtsyIossError(row.etsy_ioss_source),
    lastError: redactEtsyIossError(row.etsy_ioss_last_error),
  };
}

/**
 * Recursively clone raw platform metadata while dropping any IOSS-bearing
 * key. The regular kanban/UI mapper may expose lookup state, but the actual
 * number is reserved for getShippingOrder().
 */
function withoutIossFields(value) {
  if (Array.isArray(value)) return value.map(withoutIossFields);
  if (typeof value === 'string') {
    return value.replace(/\bIM(?:[\s\u00a0.-]*\d){10}\b/gi, '[REDACTED IOSS]');
  }
  if (!value || typeof value !== 'object') return value;
  const clean = {};
  for (const [key, child] of Object.entries(value)) {
    if (/ioss/i.test(key)) continue;
    clean[key] = withoutIossFields(child);
  }
  return clean;
}

function withoutPersistedIossNumber(row) {
  if (!row || typeof row !== 'object') return row;
  const safe = { ...row };
  delete safe.etsy_ioss_number;
  if (typeof safe.raw_json === 'string') {
    const parsed = safeParseJson(safe.raw_json, null);
    safe.raw_json = parsed && typeof parsed === 'object'
      ? JSON.stringify(withoutIossFields(parsed))
      : withoutIossFields(safe.raw_json);
  }
  return safe;
}

function toCents(amount) {
  if (amount == null || amount === '' || Number.isNaN(Number(amount))) return null;
  return Math.round(Number(amount) * 100);
}

/** Look up the products.id for a SKU, or null if not in the catalog yet. */
function resolveProductId(sku) {
  if (!sku || sku === 'NO-SKU') return null;
  const row = db.getDb().prepare('SELECT id FROM products WHERE sku = ?').get(sku);
  return row ? row.id : null;
}

/**
 * Initial kanban column for a freshly-ingested order. The kanban transitions
 * (new → in_progress → printed) are user actions and aren't derived here —
 * they get persisted via order PATCH endpoints and never overwritten by sync.
 * For first-time ingest of historical orders we just need to make sure
 * already-terminal orders land in the right column instead of "New".
 */
function deriveBoardStatus(order) {
  if (order.cancelledTimestamp || order.refundedTimestamp) return 'cancelled';
  if (order.normalizedStatus === 'cancelled' || order.normalizedStatus === 'refunded') return 'cancelled';
  if (order.isShipped || order.normalizedStatus === 'shipped' || order.normalizedStatus === 'delivered') {
    return 'shipped';
  }
  return 'new';
}

/**
 * The completeness contract for the rich ledger. A row is "complete" if it
 * has the fields the rest of the system needs to reason about it without
 * reaching back to the platform API. Used by the Phase 2 backfill to decide
 * whether a row that can't be re-fetched is still safe to keep.
 *
 * Contract (must all be present):
 *   • placed_at
 *   • customer_name OR customer_email
 *   • ship_addr_line1 + ship_city + ship_country (or country_iso2)
 *   • subtotal_cents + total_cents + currency
 *   • status (normalized)
 *   • ≥1 order_items row with sku, quantity, and unit_price_cents
 *
 * Allowed to be NULL (settle later): platform_fees_cents, shipping_cost_cents,
 * delivered_at, tracking_number, cogs_cents, line_cogs_cents.
 *
 * Returns { complete: boolean, missing: string[] } so callers can log why a
 * row failed instead of just deleting it silently.
 */
function isOrderLedgerRowComplete(row, items) {
  const missing = [];
  if (!row) return { complete: false, missing: ['row'] };
  if (!row.placed_at) missing.push('placed_at');
  if (!row.customer_name && !row.customer_email) missing.push('customer_identity');
  if (!row.ship_addr_line1) missing.push('ship_addr_line1');
  if (!row.ship_city) missing.push('ship_city');
  if (!row.ship_country && !row.ship_country_iso2) missing.push('ship_country');
  if (row.subtotal_cents == null) missing.push('subtotal_cents');
  if (row.total_cents == null) missing.push('total_cents');
  if (!row.currency) missing.push('currency');
  if (!row.status) missing.push('status');
  if (!Array.isArray(items) || items.length === 0) {
    missing.push('items');
  } else {
    for (const it of items) {
      // SKU-soft: a `NO-SKU` placeholder is acceptable as long as the item
      // carries a descriptive title — older eBay listings predate the SKU
      // convention and we don't want to lose those orders. Once the listing
      // gets a SKU retroactively assigned, the join will pick it up.
      const hasIdentifier = (it.sku && it.sku !== 'NO-SKU') || (it.title && String(it.title).trim().length > 0);
      if (!hasIdentifier) { missing.push(`item[${it.line_index}].identifier`); break; }
      if (it.quantity == null) { missing.push(`item[${it.line_index}].quantity`); break; }
      if (it.unit_price_cents == null) { missing.push(`item[${it.line_index}].unit_price_cents`); break; }
    }
  }
  return { complete: missing.length === 0, missing };
}

/**
 * Recompute order_ledger.net_cents (and any other derived totals) from the
 * row's persisted inputs. Single helper called from every write path that
 * touches an input — ingest, fees backfill, shipping-cost fill, manual edits.
 *
 * net_cents = total_cents − platform_fees_cents − shipping_cost_cents − cogs_cents
 *
 * Inputs that are NULL are treated as zero so a row with partial data still
 * gets a best-effort number (the analytics page caveats this with the
 * "fees / shipping pending" tooltips). When `total_cents` itself is NULL we
 * set net to NULL — there's no meaningful answer.
 */
function recomputeDerivedTotals(orderRowId) {
  const conn = db.getDb();
  conn.prepare(`
    UPDATE order_ledger
    SET net_cents = CASE
      WHEN total_cents IS NULL THEN NULL
      ELSE total_cents
        - COALESCE(platform_fees_cents, 0)
        - COALESCE(shipping_cost_cents, 0)
        - COALESCE(cogs_cents, 0)
    END
    WHERE id = ?
  `).run(orderRowId);
}

/**
 * Upsert a batch of unified-format orders (as produced by orders-api.fetchAllOrders).
 * Inserts new orders + their items, updates mutable fields on existing orders.
 * Returns { inserted, updated, shippedTransitions } counts.
 *
 * shippedTransitions — orders whose shipped_at flipped from NULL to a timestamp
 * during this call. Phase 1 sees this only when an upstream API happens to return
 * isShipped=true in an "open orders" response (rare but possible for eBay during
 * the brief window before the FULFILLED status filter catches it). Phase 2 will
 * exercise this path properly via the shipped-window poller.
 */
function upsertOrders(orders) {
  if (!Array.isArray(orders) || orders.length === 0) {
    return { inserted: 0, updated: 0, shippedTransitions: 0 };
  }

  const conn = db.getDb();
  const now = Date.now();

  // Sync-time lookups must see tombstoned rows too (so we can *skip* them).
  // Query helpers that feed the UI filter deleted_at separately.
  const selectRow = conn.prepare(`
    SELECT id, shipped_at, tracking_number, deleted_at, manually_edited_at
    FROM order_ledger
    WHERE platform = ? AND order_id = ?
  `);

  const insertOrder = conn.prepare(`
    INSERT INTO order_ledger (
      platform, order_id, platform_order_number, platform_url,
      customer_name, customer_first_name, customer_last_name, customer_email, customer_phone, customer_id,
      ship_to_name, ship_addr_line1, ship_addr_line2, ship_city, ship_state, ship_postal_code,
      ship_country, ship_country_iso2,
      placed_at, paid_at, shipped_at, delivered_at, cancelled_at, refunded_at, ship_by_at, updated_at,
      tracking_number, carrier, shipping_method,
      subtotal_cents, shipping_charged_cents, tax_cents, discount_cents, total_cents, currency,
      cogs_cents, cogs_resolved_at,
      status, platform_status_raw, board_status,
      gift_message, is_gift, buyer_note,
      raw_json, raw_payload_refreshed_at, first_seen_at, last_polled_at
    ) VALUES (
      @platform, @order_id, @platform_order_number, @platform_url,
      @customer_name, @customer_first_name, @customer_last_name, @customer_email, @customer_phone, @customer_id,
      @ship_to_name, @ship_addr_line1, @ship_addr_line2, @ship_city, @ship_state, @ship_postal_code,
      @ship_country, @ship_country_iso2,
      @placed_at, @paid_at, @shipped_at, @delivered_at, @cancelled_at, @refunded_at, @ship_by_at, @updated_at,
      @tracking_number, @carrier, @shipping_method,
      @subtotal_cents, @shipping_charged_cents, @tax_cents, @discount_cents, @total_cents, @currency,
      @cogs_cents, @cogs_resolved_at,
      @status, @platform_status_raw, @board_status,
      @gift_message, @is_gift, @buyer_note,
      @raw_json, @raw_payload_refreshed_at, @first_seen_at, @last_polled_at
    )
  `);

  // Update path uses COALESCE on the platform-derived fields so a stale
  // re-poll that returned a sparser payload doesn't blank an already-set
  // column. Lifecycle timestamps + tracking are eagerly overwritten when
  // the platform gives us a value (they're the whole point of polling).
  const updateOrder = conn.prepare(`
    UPDATE order_ledger
    SET customer_name = COALESCE(@customer_name, customer_name),
        customer_first_name = COALESCE(@customer_first_name, customer_first_name),
        customer_last_name = COALESCE(@customer_last_name, customer_last_name),
        customer_email = COALESCE(@customer_email, customer_email),
        customer_phone = COALESCE(@customer_phone, customer_phone),
        customer_id = COALESCE(@customer_id, customer_id),
        ship_to_name = COALESCE(@ship_to_name, ship_to_name),
        ship_addr_line1 = COALESCE(@ship_addr_line1, ship_addr_line1),
        ship_addr_line2 = COALESCE(@ship_addr_line2, ship_addr_line2),
        ship_city = COALESCE(@ship_city, ship_city),
        ship_state = COALESCE(@ship_state, ship_state),
        ship_postal_code = COALESCE(@ship_postal_code, ship_postal_code),
        ship_country = COALESCE(@ship_country, ship_country),
        ship_country_iso2 = COALESCE(@ship_country_iso2, ship_country_iso2),
        platform_order_number = COALESCE(@platform_order_number, platform_order_number),
        platform_url = COALESCE(@platform_url, platform_url),
        paid_at = COALESCE(@paid_at, paid_at),
        delivered_at = COALESCE(@delivered_at, delivered_at),
        cancelled_at = COALESCE(@cancelled_at, cancelled_at),
        refunded_at = COALESCE(@refunded_at, refunded_at),
        ship_by_at = COALESCE(@ship_by_at, ship_by_at),
        updated_at = @updated_at,
        tracking_number = COALESCE(@tracking_number, tracking_number),
        carrier = COALESCE(@carrier, carrier),
        shipping_method = COALESCE(@shipping_method, shipping_method),
        subtotal_cents = COALESCE(@subtotal_cents, subtotal_cents),
        shipping_charged_cents = COALESCE(@shipping_charged_cents, shipping_charged_cents),
        tax_cents = COALESCE(@tax_cents, tax_cents),
        discount_cents = COALESCE(@discount_cents, discount_cents),
        total_cents = COALESCE(@total_cents, total_cents),
        status = COALESCE(@status, status),
        platform_status_raw = COALESCE(@platform_status_raw, platform_status_raw),
        gift_message = COALESCE(@gift_message, gift_message),
        is_gift = COALESCE(@is_gift, is_gift),
        buyer_note = COALESCE(@buyer_note, buyer_note),
        shipped_at = COALESCE(@reported_shipped_at, shipped_at),
        last_polled_at = @last_polled_at
    WHERE id = @id
  `);

  const markShippedStmt = conn.prepare(`
    UPDATE order_ledger SET shipped_at = ? WHERE id = ? AND shipped_at IS NULL
  `);

  const insertItem = conn.prepare(`
    INSERT INTO order_items (
      order_row_id, line_index, sku, title, quantity,
      unit_price_cents, line_subtotal_cents, variations_json,
      credit, product_id, listing_id,
      platform_line_id, platform_listing_id, line_cogs_cents
    ) VALUES (
      @order_row_id, @line_index, @sku, @title, @quantity,
      @unit_price_cents, @line_subtotal_cents, @variations_json,
      @credit, @product_id, @listing_id,
      @platform_line_id, @platform_listing_id, @line_cogs_cents
    )
  `);

  // products.cost lookup used to freeze line_cogs_cents at ingest. Stored
  // here once; analytics no longer live-joins products.cost going forward.
  const selectProductCost = conn.prepare(`SELECT cost FROM products WHERE id = ?`);
  // Soft FK: match a SKU-bearing item to a published listing so the analytics
  // page can pull thumbnails/title without joining listings on every query.
  const selectListingId = conn.prepare(`
    SELECT l.id FROM listings l, json_each(l.variants_json, '$') j
    WHERE json_extract(j.value, '$.sku') = ? LIMIT 1
  `);

  let inserted = 0;
  let updated = 0;
  let shippedTransitions = 0;

  // Translate a unified-format order (from orders-api.js fetchers) into the
  // `params` object both insertOrder and updateOrder consume. Centralized so
  // every column is set the same way regardless of insert vs. update.
  function buildLedgerParams(order, isInsert) {
    const pricing = order.pricing || {};
    const addr = order.shippingAddress || {};
    const shipReported = Number.isFinite(order.shippedTimestamp)
      ? order.shippedTimestamp
      : (Number.isFinite(order.shippedAt) ? order.shippedAt : null);
    const shippedAtForInsert = order.isShipped ? (shipReported || now) : null;
    return {
      platform: order.platform,
      order_id: String(order.orderId),
      platform_order_number: order.platformOrderNumber || null,
      platform_url: order.platformUrl || null,
      customer_name: order.customerName || null,
      customer_first_name: order.customerFirstName || null,
      customer_last_name: order.customerLastName || null,
      customer_email: order.customerEmail || null,
      customer_phone: order.customerPhone || null,
      customer_id: order.customerId != null ? String(order.customerId) : null,
      ship_to_name: order.shipToName || null,
      ship_addr_line1: addr.line1 || null,
      ship_addr_line2: addr.line2 || null,
      ship_city: addr.city || null,
      ship_state: addr.state || null,
      ship_postal_code: addr.zip || null,
      ship_country: addr.country || null,
      ship_country_iso2: addr.country
        ? String(addr.country).toUpperCase().slice(0, 2)
        : null,
      placed_at: Number(order.createdTimestamp) || null,
      paid_at: order.paidTimestamp || null,
      shipped_at: isInsert ? shippedAtForInsert : null, // updates use reported_shipped_at COALESCE
      delivered_at: order.deliveredTimestamp || null,
      cancelled_at: order.cancelledTimestamp || null,
      refunded_at: order.refundedTimestamp || null,
      ship_by_at: Number.isFinite(order.shipByTimestamp) ? order.shipByTimestamp : null,
      updated_at: Number.isFinite(order.updatedTimestamp) ? order.updatedTimestamp : now,
      tracking_number: order.trackingNumber || null,
      carrier: order.carrier || null,
      shipping_method: order.shippingMethod || null,
      subtotal_cents: toCents(pricing.subtotal),
      shipping_charged_cents: toCents(pricing.shipping),
      tax_cents: toCents(pricing.tax),
      discount_cents: toCents(pricing.discount),
      total_cents: toCents(pricing.total),
      currency: (pricing.currency || 'USD').toUpperCase(),
      status: order.normalizedStatus || null,
      platform_status_raw: order.platformStatusRaw || null,
      board_status: deriveBoardStatus(order),
      gift_message: order.giftMessage || null,
      // is_gift is the explicit "buyer flagged this as a gift at checkout"
      // signal — Etsy `is_gift` flag, eBay per-line `giftDetails`. Gift
      // orders bypass the auto-printed packing slip. Stored 0/1 because
      // SQLite doesn't have a real boolean type.
      is_gift: order.isGift === true ? 1 : (order.isGift === false ? 0 : null),
      buyer_note: order.buyerNote || null,
    };
  }

  // Build per-item insert params. Resolves the FK to products by SKU and
  // freezes line_cogs_cents from products.cost at ingest — so future cost
  // edits don't rewrite this order's history.
  function buildItemParams(item, idx, orderRowId) {
    const productId = resolveProductId(item.sku);
    let lineCogsCents = null;
    if (productId) {
      const p = selectProductCost.get(productId);
      if (p && p.cost != null) {
        const qty = Number(item.quantity) || 1;
        lineCogsCents = Math.round(qty * Number(p.cost) * 100);
      }
    }
    let listingId = null;
    if (item.sku && item.sku !== 'NO-SKU') {
      const row = selectListingId.get(item.sku);
      if (row) listingId = row.id;
    }
    return {
      order_row_id: orderRowId,
      line_index: idx,
      sku: item.sku || null,
      title: item.title || null,
      quantity: item.quantity || 1,
      unit_price_cents: toCents(item.unitPrice),
      line_subtotal_cents: toCents(item.lineTotal),
      variations_json: item.variations && item.variations.length
        ? JSON.stringify(item.variations) : null,
      credit: DEFAULT_CREDIT,
      product_id: productId,
      listing_id: listingId,
      platform_line_id: item.platformLineId != null ? String(item.platformLineId) : null,
      platform_listing_id: item.platformListingId != null ? String(item.platformListingId) : null,
      line_cogs_cents: lineCogsCents,
    };
  }

  const tx = conn.transaction((ordersBatch) => {
    for (const order of ordersBatch) {
      if (!order || !order.platform || !order.orderId) continue;
      const placedAt = Number(order.createdTimestamp) || null;
      if (!placedAt) continue;

      const existing = selectRow.get(order.platform, String(order.orderId));
      const params = buildLedgerParams(order, !existing);
      const reportedShippedAt = Number.isFinite(order.shippedTimestamp)
        ? order.shippedTimestamp
        : (Number.isFinite(order.shippedAt) ? order.shippedAt : null);

      if (existing) {
        // Tombstone: user soft-deleted this order. Don't resurrect it even
        // if the platform keeps returning it in the open-orders feed.
        if (existing.deleted_at != null) continue;

        // Manual edit: user touched this row. Preserve their changes — only
        // bump last_polled_at so we know the row is still fresh on the
        // remote API. No field writes here.
        if (existing.manually_edited_at != null) {
          conn.prepare('UPDATE order_ledger SET last_polled_at = ? WHERE id = ?').run(now, existing.id);
          updated++;
          continue;
        }

        // Resurrection: the platform's open-orders feed re-surfaced an
        // order that was previously marked cancelled by syncOrders'
        // carry-forward sweep (the feed briefly stopped returning it).
        // If the platform now reports it as active, clear the stale
        // cancellation so it returns to the kanban. updateOrder's COALESCE
        // on cancelled_at would otherwise keep it set forever; board_status
        // has the same sticky problem below.
        const platformSaysActive = !order.cancelledTimestamp
          && !order.refundedTimestamp
          && order.normalizedStatus !== 'cancelled'
          && order.normalizedStatus !== 'refunded';
        if (existing.cancelled_at != null && platformSaysActive) {
          conn.prepare(
            `UPDATE order_ledger SET cancelled_at = NULL, board_status = ? WHERE id = ?`
          ).run(deriveBoardStatus(order), existing.id);
        }

        // Self-heal: if any of this order's existing items has a NULL
        // product_id but its SKU now resolves (catalog was likely added
        // *after* the order first synced), set the FK so downstream COGS /
        // royalty joins see it. Doesn't touch items that already have a
        // product_id, so manually corrected links are safe.
        const orphanItems = conn.prepare(
          `SELECT id, sku FROM order_items WHERE order_row_id = ? AND product_id IS NULL AND sku IS NOT NULL AND sku != 'NO-SKU'`
        ).all(existing.id);
        if (orphanItems.length > 0) {
          const setProductId = conn.prepare(`UPDATE order_items SET product_id = ? WHERE id = ?`);
          for (const it of orphanItems) {
            const pid = resolveProductId(it.sku);
            if (pid) setProductId.run(pid, it.id);
          }
        }

        updateOrder.run({
          ...params,
          id: existing.id,
          reported_shipped_at: reportedShippedAt,
          last_polled_at: now,
        });
        updated++;
        if (order.isShipped && !existing.shipped_at) {
          const ts = reportedShippedAt || now;
          const res = markShippedStmt.run(ts, existing.id);
          if (res.changes > 0) shippedTransitions++;
        }

        // Sticky-once columns — board_status, cogs_cents, and the per-item
        // rich fields are frozen-at-ingest snapshots. The regular UPDATE
        // SQL doesn't touch them so the kanban / per-item state stays put,
        // but on a backfill against rows that pre-date V25 we need to fill
        // them in once. COALESCE on every read keeps existing non-null
        // values intact.
        const itemParams = (order.items || []).map((item, idx) => buildItemParams(item, idx, existing.id));
        const allCogsKnown = itemParams.length > 0 && itemParams.every(ip => ip.line_cogs_cents != null);
        const cogsCents = allCogsKnown
          ? itemParams.reduce((s, ip) => s + ip.line_cogs_cents, 0)
          : null;
        conn.prepare(`
          UPDATE order_ledger SET
            board_status = COALESCE(board_status, ?),
            cogs_cents = COALESCE(cogs_cents, ?),
            cogs_resolved_at = CASE WHEN cogs_cents IS NULL AND ? IS NOT NULL THEN ? ELSE cogs_resolved_at END,
            raw_json = ?,
            raw_payload_refreshed_at = ?
          WHERE id = ?
        `).run(
          deriveBoardStatus(order),
          cogsCents,
          cogsCents, now,
          JSON.stringify(order),
          now,
          existing.id
        );

        // Per-item rich-field upsert: match by line_index. Existing items
        // get their NULL-only fields filled (FK to listings, platform line
        // ids, frozen line cogs); items that didn't exist before get
        // inserted. Removed items are left alone — we don't shrink an
        // order's history.
        const findItem = conn.prepare(
          `SELECT id FROM order_items WHERE order_row_id = ? AND line_index = ?`
        );
        const updateItemRich = conn.prepare(`
          UPDATE order_items SET
            sku = COALESCE(sku, @sku),
            title = COALESCE(title, @title),
            unit_price_cents = COALESCE(unit_price_cents, @unit_price_cents),
            line_subtotal_cents = COALESCE(line_subtotal_cents, @line_subtotal_cents),
            variations_json = COALESCE(variations_json, @variations_json),
            product_id = COALESCE(product_id, @product_id),
            listing_id = COALESCE(listing_id, @listing_id),
            platform_line_id = COALESCE(platform_line_id, @platform_line_id),
            platform_listing_id = COALESCE(platform_listing_id, @platform_listing_id),
            line_cogs_cents = COALESCE(line_cogs_cents, @line_cogs_cents)
          WHERE id = @id
        `);
        for (const ip of itemParams) {
          const found = findItem.get(existing.id, ip.line_index);
          if (found) updateItemRich.run({ ...ip, id: found.id });
          else insertItem.run(ip);
        }

        // Recompute net (it's a function of cogs/fees/shipping_cost/total).
        recomputeDerivedTotals(existing.id);
      } else {
        // Compute frozen cogs across items, then insert order + items.
        const items = order.items || [];
        const itemParams = items.map((item, idx) => buildItemParams(item, idx, /* orderRowId fixed up after insert */ null));
        const allCogsKnown = itemParams.length > 0 && itemParams.every(ip => ip.line_cogs_cents != null);
        const cogsCents = allCogsKnown
          ? itemParams.reduce((s, ip) => s + ip.line_cogs_cents, 0)
          : null;

        const res = insertOrder.run({
          ...params,
          cogs_cents: cogsCents,
          cogs_resolved_at: allCogsKnown ? now : null,
          raw_json: JSON.stringify(order),
          raw_payload_refreshed_at: now,
          first_seen_at: now,
          last_polled_at: now,
        });
        const orderRowId = res.lastInsertRowid;
        inserted++;
        if (params.shipped_at) shippedTransitions++;

        for (const ip of itemParams) {
          ip.order_row_id = orderRowId;
          insertItem.run(ip);
        }

        // Recompute derived (net_cents) so it's set from the start. Subsequent
        // fees / shipping-cost backfill passes will refresh it via the same helper.
        recomputeDerivedTotals(orderRowId);
      }
    }
  });

  tx(orders);
  return { inserted, updated, shippedTransitions };
}

/**
 * True if the order has been tombstoned. The dashboard's carry-forward
 * logic uses this to skip re-adding deleted orders to state.orders during
 * the next sync.
 */
function isDeleted(platform, orderId) {
  const conn = db.getDb();
  const row = conn.prepare(
    `SELECT deleted_at FROM order_ledger WHERE platform = ? AND order_id = ?`
  ).get(platform, String(orderId));
  return !!(row && row.deleted_at != null);
}

/** Mark an order shipped. Idempotent: only sets shipped_at if currently NULL. */
function markShipped(platform, orderId, shippedAt) {
  const conn = db.getDb();
  const res = conn.prepare(`
    UPDATE order_ledger SET shipped_at = ?
    WHERE platform = ? AND order_id = ? AND shipped_at IS NULL
  `).run(shippedAt, platform, String(orderId));
  return res.changes > 0;
}

/**
 * Stamp packing_slip_completed_at on an order. Called by server.js's
 * print-queue completion hook after CUPS reports
 * `job-completed-successfully`. First-write-wins: a stale re-fire from
 * the queue (e.g. queue-history rolled over and we re-claim a job that
 * was already marked done long ago) is a no-op. Returns true if THIS
 * call wrote the timestamp, false otherwise.
 */
function markPackingSlipCompleted(platform, orderId, ts) {
  const conn = db.getDb();
  const stamp = Number.isFinite(ts) ? ts : Date.now();
  const res = conn.prepare(`
    UPDATE order_ledger SET packing_slip_completed_at = ?
    WHERE platform = ? AND order_id = ? AND packing_slip_completed_at IS NULL
  `).run(stamp, platform, String(orderId));
  return res.changes > 0;
}

/**
 * Atomic claim for the "we've queued a packing slip for this order" gate.
 * Returns true iff THIS call won the claim (caller should fire the print);
 * returns false if the column was already stamped. Lives on the ledger so the
 * gate works for all platforms — state.json's previous `packingSlipPrintedAt`
 * field silently missed for Medusa orders due to id mismatch between the
 * kanban (ledger) id and the state.json id.
 */
function claimPackingSlipPrinted(platform, orderId, ts) {
  const conn = db.getDb();
  const stamp = Number.isFinite(ts) ? ts : Date.now();
  const res = conn.prepare(`
    UPDATE order_ledger SET packing_slip_printed_at = ?
    WHERE platform = ? AND order_id = ? AND packing_slip_printed_at IS NULL
  `).run(stamp, platform, String(orderId));
  return res.changes > 0;
}

function hasPackingSlipPrinted(platform, orderId) {
  const conn = db.getDb();
  const row = conn.prepare(
    `SELECT packing_slip_printed_at FROM order_ledger WHERE platform = ? AND order_id = ?`
  ).get(platform, String(orderId));
  return !!(row && row.packing_slip_printed_at);
}

/**
 * Mark an order cancelled. Used by syncOrders' carry-forward when an order
 * disappears from the open feed and isn't in the shipped window — the
 * platform stopped returning it, so we treat that as cancelled/refunded.
 * Idempotent: cancelled_at is COALESCE'd so a known timestamp wins over a
 * sync-time guess, and re-runs are no-ops once board_status is 'cancelled'.
 */
function markCancelled(platform, orderId, cancelledAt) {
  const conn = db.getDb();
  const ts = cancelledAt || Date.now();
  const res = conn.prepare(`
    UPDATE order_ledger
    SET cancelled_at = COALESCE(cancelled_at, ?),
        board_status = 'cancelled'
    WHERE platform = ? AND order_id = ? AND deleted_at IS NULL
      AND shipped_at IS NULL
      AND board_status IS NOT 'cancelled'
  `).run(ts, platform, String(orderId));
  return res.changes > 0;
}

/** Fetch a ledger row (with items) by platform+orderId. For debugging / future APIs. */
function getOrder(platform, orderId, { includeDeleted = false } = {}) {
  const conn = db.getDb();
  const where = includeDeleted
    ? 'platform = ? AND order_id = ?'
    : 'platform = ? AND order_id = ? AND deleted_at IS NULL';
  const order = conn.prepare(`SELECT * FROM order_ledger WHERE ${where}`).get(platform, String(orderId));
  if (!order) return null;
  const items = conn.prepare(`
    SELECT * FROM order_items WHERE order_row_id = ? ORDER BY line_index
  `).all(order.id);
  return { ...withoutPersistedIossNumber(order), items };
}

/**
 * Commit one Etsy Orders-page lookup immediately. Each invocation owns its
 * transaction so a later crawler/browser failure cannot roll back a result
 * that was already found. Once a number is present, a transient later result
 * is not allowed to erase it.
 */
function setEtsyIossScanResult(orderId, {
  status,
  iossNumber = null,
  checkedAt = Date.now(),
  source = ETSY_IOSS_DEFAULT_SOURCE,
  error = null,
} = {}) {
  const id = String(orderId == null ? '' : orderId).trim();
  if (!id) throw new Error('Etsy order id is required');
  if (!ETSY_IOSS_LOOKUP_STATUSES.has(status)) {
    throw new Error('Invalid Etsy IOSS lookup status');
  }

  const checked = Number(checkedAt);
  if (!Number.isFinite(checked) || checked <= 0) {
    throw new Error('Invalid Etsy IOSS checked timestamp');
  }

  const normalizedSource = String(source || ETSY_IOSS_DEFAULT_SOURCE).trim();
  if (!normalizedSource || normalizedSource.length > 100 || !/^[a-z0-9][a-z0-9:._/-]*$/i.test(normalizedSource)) {
    throw new Error('Invalid Etsy IOSS lookup source');
  }

  let normalizedNumber = null;
  if (status === 'present') {
    normalizedNumber = normalizeEtsyIossNumber(iossNumber);
  } else if (iossNumber != null && String(iossNumber).trim() !== '') {
    throw new Error('An IOSS number may only be stored with a present lookup status');
  }

  const lastError = (status === 'auth_required' || status === 'error')
    ? redactEtsyIossError(error)
    : null;
  const conn = db.getDb();
  const commitResult = conn.transaction(() => {
    const existing = conn.prepare(`
      SELECT order_id, etsy_ioss_number, etsy_ioss_lookup_status,
             etsy_ioss_checked_at, etsy_ioss_source, etsy_ioss_last_error
      FROM order_ledger
      WHERE platform = 'etsy' AND order_id = ? AND deleted_at IS NULL
    `).get(id);
    if (!existing) throw new Error('Etsy order was not found in the order ledger');

    // A browser timeout, expired Etsy session, or a changed DOM must never
    // destroy an identifier that has already been committed successfully.
    if (existing.etsy_ioss_number && status !== 'present') {
      return safeEtsyIossScanState(existing);
    }

    const update = conn.prepare(`
      UPDATE order_ledger
      SET etsy_ioss_number = ?,
          etsy_ioss_lookup_status = ?,
          etsy_ioss_checked_at = ?,
          etsy_ioss_source = ?,
          etsy_ioss_last_error = ?
      WHERE platform = 'etsy' AND order_id = ? AND deleted_at IS NULL
    `).run(
      normalizedNumber,
      status,
      Math.trunc(checked),
      normalizedSource,
      lastError,
      id
    );
    if (update.changes !== 1) throw new Error('Etsy IOSS lookup result was not persisted');

    const persisted = conn.prepare(`
      SELECT order_id, etsy_ioss_lookup_status, etsy_ioss_checked_at,
             etsy_ioss_source, etsy_ioss_last_error
      FROM order_ledger
      WHERE platform = 'etsy' AND order_id = ? AND deleted_at IS NULL
    `).get(id);
    return safeEtsyIossScanState(persisted);
  });

  return commitResult.immediate();
}

/** Read lookup metadata without exposing the identifier itself. */
function getEtsyIossScanState(orderId) {
  const id = String(orderId == null ? '' : orderId).trim();
  if (!id) return null;
  const row = db.getDb().prepare(`
    SELECT order_id, etsy_ioss_lookup_status, etsy_ioss_checked_at,
           etsy_ioss_source, etsy_ioss_last_error
    FROM order_ledger
    WHERE platform = 'etsy' AND order_id = ? AND deleted_at IS NULL
  `).get(id);
  return safeEtsyIossScanState(row);
}

/**
 * Return unshipped international Etsy orders that still need a durable
 * lookup. `present` and `not_present` are terminal; browser/auth failures are
 * retried only after the caller-provided staleness boundary.
 */
function listPendingEtsyIossOrders({
  limit = 25,
  retryBefore = Date.now() - ETSY_IOSS_RETRY_DELAY_MS,
} = {}) {
  const lim = Number.isFinite(Number(limit))
    ? Math.max(1, Math.min(100, Math.trunc(Number(limit))))
    : 25;
  const staleBefore = Number.isFinite(Number(retryBefore))
    ? Math.trunc(Number(retryBefore))
    : Date.now() - ETSY_IOSS_RETRY_DELAY_MS;
  const rows = db.getDb().prepare(`
    SELECT order_id, platform_order_number, platform_url,
           COALESCE(NULLIF(TRIM(ship_country_iso2), ''), NULLIF(TRIM(ship_country), '')) AS country,
           placed_at, etsy_ioss_lookup_status, etsy_ioss_checked_at
    FROM order_ledger
    WHERE platform = 'etsy'
      AND deleted_at IS NULL
      AND shipped_at IS NULL
      AND cancelled_at IS NULL
      AND refunded_at IS NULL
      AND order_id NOT LIKE 'REPL-%'
      AND COALESCE(status, '') NOT IN ('cancelled', 'refunded', 'shipped', 'delivered')
      AND COALESCE(board_status, '') NOT IN ('cancelled', 'shipped')
      AND COALESCE(NULLIF(TRIM(ship_country_iso2), ''), NULLIF(TRIM(ship_country), '')) IS NOT NULL
      AND UPPER(COALESCE(NULLIF(TRIM(ship_country_iso2), ''), NULLIF(TRIM(ship_country), '')))
          NOT IN ('US', 'USA', 'UNITED STATES', 'UNITED STATES OF AMERICA')
      AND (
        NULLIF(TRIM(etsy_ioss_lookup_status), '') IS NULL
        OR (
          etsy_ioss_lookup_status IN ('auth_required', 'error')
          AND COALESCE(etsy_ioss_checked_at, 0) <= ?
        )
      )
    ORDER BY
      CASE WHEN NULLIF(TRIM(etsy_ioss_lookup_status), '') IS NULL THEN 0 ELSE 1 END,
      COALESCE(etsy_ioss_checked_at, 0) ASC,
      COALESCE(placed_at, first_seen_at) ASC
    LIMIT ?
  `).all(staleBefore, lim);

  return rows.map(row => ({
    orderId: String(row.order_id),
    platformOrderNumber: row.platform_order_number || null,
    platformUrl: row.platform_url || null,
    countryIso2: row.country ? String(row.country).trim().toUpperCase() : null,
    placedAt: row.placed_at == null ? null : Number(row.placed_at),
    status: row.etsy_ioss_lookup_status || null,
    checkedAt: row.etsy_ioss_checked_at == null ? null : Number(row.etsy_ioss_checked_at),
  }));
}

/**
 * List orders from the ledger with their items joined in.
 * Filters: from/to (ms epochs, matched against placed_at), platform,
 * shippedOnly (placed→shipped filter), limit (default 500).
 * Items are attached as `items` on each order (array of order_items rows).
 */
function listOrders({ from, to, platform, shippedOnly, limit } = {}) {
  const conn = db.getDb();
  // deleted_at IS NULL hides tombstoned rows from every UI query.
  const wheres = ['deleted_at IS NULL'];
  const params = [];
  // Date window always applies to `placed_at` — that's "when revenue was
  // earned" from the business-day perspective. `shippedOnly` is a pure
  // exclusion filter for open orders, not a bucketing mode.
  if (shippedOnly) wheres.push('shipped_at IS NOT NULL');
  if (from != null) { wheres.push('placed_at >= ?'); params.push(from); }
  if (to != null) { wheres.push('placed_at <= ?'); params.push(to); }
  if (platform) { wheres.push('platform = ?'); params.push(platform); }
  const where = `WHERE ${wheres.join(' AND ')}`;
  const lim = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 5000) : 500;

  const orderBy = 'placed_at DESC';
  // cogs_cents is derived: sum of (quantity × product cost) across this
  // order's items, joining each line to the products table by product_id.
  // Any item without a stored cost — orphan SKUs (product_id IS NULL) or
  // products whose cost hasn't been computed yet — forces the whole order's
  // COGS to NULL. Better to show a blank than an under-counted figure.
  const orders = conn.prepare(`
    SELECT *,
      CASE WHEN shipped_at IS NOT NULL THEN
        MAX(0, CAST(
          julianday(date(shipped_at/1000, 'unixepoch', 'localtime')) -
          julianday(date(placed_at/1000, 'unixepoch', 'localtime'))
        AS INTEGER))
      ELSE NULL END AS ship_days,
      (
        SELECT CASE
          WHEN COUNT(oi.id) = 0 THEN NULL
          WHEN SUM(CASE WHEN pcc.cost IS NULL THEN 1 ELSE 0 END) > 0 THEN NULL
          ELSE CAST(ROUND(SUM(oi.quantity * pcc.cost * 100)) AS INTEGER)
        END
        FROM order_items oi
        LEFT JOIN products pcc ON pcc.id = oi.product_id
        WHERE oi.order_row_id = order_ledger.id
      ) AS cogs_cents
    FROM order_ledger ${where}
    ORDER BY ${orderBy}
    LIMIT ?
  `).all(...params, lim);
  if (orders.length === 0) return [];

  for (let i = 0; i < orders.length; i++) {
    orders[i] = withoutPersistedIossNumber(orders[i]);
  }

  const ids = orders.map(o => o.id);
  const placeholders = ids.map(() => '?').join(',');
  const items = conn.prepare(`
    SELECT * FROM order_items WHERE order_row_id IN (${placeholders})
    ORDER BY order_row_id, line_index
  `).all(...ids);

  const byOrder = new Map();
  for (const item of items) {
    if (!byOrder.has(item.order_row_id)) byOrder.set(item.order_row_id, []);
    byOrder.get(item.order_row_id).push(item);
  }
  for (const o of orders) {
    o.items = byOrder.get(o.id) || [];
  }
  return orders;
}

/**
 * Analytics summary: aggregate counts and cents-based sums for a time window.
 * Window applies to `placed_at` (placement date = business day). `shippedOnly`
 * filters out orders that haven't shipped yet but does not change bucketing
 * semantics — a batch-shipping shop would otherwise see empty ship-day gaps
 * masquerading as "no revenue days."
 */
function getAnalyticsSummary({ from, to, platform, shippedOnly = false } = {}) {
  const conn = db.getDb();
  const wheres = ['deleted_at IS NULL'];
  const params = [];
  if (shippedOnly) wheres.push('shipped_at IS NOT NULL');
  if (from != null) { wheres.push('placed_at >= ?'); params.push(from); }
  if (to != null) { wheres.push('placed_at <= ?'); params.push(to); }
  if (platform) { wheres.push('platform = ?'); params.push(platform); }
  const where = `WHERE ${wheres.join(' AND ')}`;

  // Note on COALESCE: subtotal/shipping_charged/tax/total are always present
  // on every row we store, so SUM(...) only returns NULL when the window has
  // zero orders — defaulting to 0 there is fine. shipping_cost_cents is
  // almost always NULL until the Pirateship filler populates it, so we let
  // NULL flow through as "unknown"; the frontend renders NULL as '—' and a
  // partial-sum isn't meaningful to a human anyway.
  // Ship time is measured in calendar days: the placement day doesn't count,
  // every subsequent day up to and including the ship day does. Implemented
  // as a julianday(date(...)) diff to collapse partial-day timestamps down
  // to integer day differences. MAX(0, ...) clamps any negative skew from
  // upstream data glitches.
  const shipDaysExpr = `
    MAX(0, CAST(
      julianday(date(shipped_at/1000, 'unixepoch', 'localtime')) -
      julianday(date(placed_at/1000, 'unixepoch', 'localtime'))
    AS INTEGER))
  `;
  // Per-order COGS subquery, mirroring the one in listOrders: any item
  // without a cached cost forces the order's COGS to NULL so we only count
  // orders with complete cost data. cogs_known tells the frontend how many
  // of the window's orders actually contributed.
  const perOrderCogs = `(
    SELECT CASE
      WHEN COUNT(oi.id) = 0 THEN NULL
      WHEN SUM(CASE WHEN pcc.cost IS NULL THEN 1 ELSE 0 END) > 0 THEN NULL
      ELSE CAST(ROUND(SUM(oi.quantity * pcc.cost * 100)) AS INTEGER)
    END
    FROM order_items oi
    LEFT JOIN products pcc ON pcc.id = oi.product_id
    WHERE oi.order_row_id = order_ledger.id
  )`;
  const totals = conn.prepare(`
    SELECT
      COUNT(*) AS orders_placed,
      COALESCE(SUM(subtotal_cents), 0) AS subtotal_cents,
      COALESCE(SUM(shipping_charged_cents), 0) AS shipping_charged_cents,
      SUM(shipping_cost_cents) AS shipping_cost_cents,
      SUM(CASE WHEN shipping_cost_cents IS NOT NULL THEN 1 ELSE 0 END) AS shipping_cost_known,
      COALESCE(SUM(tax_cents), 0) AS tax_cents,
      COALESCE(SUM(discount_cents), 0) AS discount_cents,
      COALESCE(SUM(total_cents), 0) AS total_cents,
      SUM(platform_fees_cents) AS platform_fees_cents,
      SUM(CASE WHEN platform_fees_cents IS NOT NULL THEN 1 ELSE 0 END) AS fees_known,
      SUM(${perOrderCogs}) AS cogs_cents,
      SUM(CASE WHEN ${perOrderCogs} IS NOT NULL THEN 1 ELSE 0 END) AS cogs_known,
      AVG(CASE WHEN shipped_at IS NOT NULL THEN ${shipDaysExpr} END) AS avg_ship_days,
      -- SLA: shipped within 3 calendar days of placement. Using <= 3 to match
      -- the existing ship-time bucketing convention (placement day not counted).
      SUM(CASE WHEN shipped_at IS NOT NULL AND ${shipDaysExpr} <= 3 THEN 1 ELSE 0 END) AS sla_within_3d
    FROM order_ledger ${where}
  `).get(...params);

  // Item-level totals: total units sold and line count. Built with its own
  // ol.-prefixed where so we don't get tangled in string-rewriting the
  // headline-aggregate query's where clause.
  const itemWheres = ['ol.deleted_at IS NULL'];
  const itemParams = [];
  if (shippedOnly) itemWheres.push('ol.shipped_at IS NOT NULL');
  if (from != null) { itemWheres.push('ol.placed_at >= ?'); itemParams.push(from); }
  if (to != null) { itemWheres.push('ol.placed_at <= ?'); itemParams.push(to); }
  if (platform) { itemWheres.push('ol.platform = ?'); itemParams.push(platform); }
  const itemTotals = conn.prepare(`
    SELECT
      COUNT(oi.id) AS line_count,
      COALESCE(SUM(oi.quantity), 0) AS units_sold
    FROM order_items oi
    JOIN order_ledger ol ON ol.id = oi.order_row_id
    WHERE ${itemWheres.join(' AND ')}
  `).get(...itemParams);

  // orders_shipped counts orders whose SHIPPED day falls in the window,
  // not orders placed in the window that have shipped. Otherwise the card
  // mirrors orders_placed almost exactly (everything eventually ships) and
  // doesn't tell the user what actually went out the door in the window.
  const shipCountWheres = ['deleted_at IS NULL', 'shipped_at IS NOT NULL'];
  const shipCountParams = [];
  if (from != null) { shipCountWheres.push('shipped_at >= ?'); shipCountParams.push(from); }
  if (to != null) { shipCountWheres.push('shipped_at <= ?'); shipCountParams.push(to); }
  if (platform) { shipCountWheres.push('platform = ?'); shipCountParams.push(platform); }
  const shippedRow = conn.prepare(`
    SELECT COUNT(*) AS c FROM order_ledger WHERE ${shipCountWheres.join(' AND ')}
  `).get(...shipCountParams);
  totals.orders_shipped = shippedRow.c;

  // Per-platform: same cost components as the headline totals so the
  // frontend can render margin / fee-rate / AOV per channel without
  // additional queries. NULL-tolerant SUMs (fees / shipping cost) carry
  // through; perOrderCogs flags partial rows.
  const byPlatformPlaced = conn.prepare(`
    SELECT platform,
      COUNT(*) AS orders_placed,
      COALESCE(SUM(subtotal_cents), 0) AS subtotal_cents,
      COALESCE(SUM(total_cents), 0) AS total_cents,
      COALESCE(SUM(tax_cents), 0) AS tax_cents,
      COALESCE(SUM(discount_cents), 0) AS discount_cents,
      COALESCE(SUM(shipping_charged_cents), 0) AS shipping_charged_cents,
      SUM(shipping_cost_cents) AS shipping_cost_cents,
      SUM(platform_fees_cents) AS platform_fees_cents,
      SUM(${perOrderCogs}) AS cogs_cents,
      AVG(CASE WHEN shipped_at IS NOT NULL THEN ${shipDaysExpr} END) AS avg_ship_days
    FROM order_ledger ${where}
    GROUP BY platform
  `).all(...params);
  // Same shipped-window logic as the top-level orders_shipped: count by
  // shipped_at window, not "placed in window + eventually shipped".
  const byPlatformShipped = conn.prepare(`
    SELECT platform, COUNT(*) AS orders_shipped
    FROM order_ledger WHERE ${shipCountWheres.join(' AND ')}
    GROUP BY platform
  `).all(...shipCountParams);
  const shippedByPlatform = new Map(byPlatformShipped.map(r => [r.platform, r.orders_shipped]));
  const byPlatform = byPlatformPlaced.map(p => ({
    ...p, orders_shipped: shippedByPlatform.get(p.platform) || 0,
  })).sort((a, b) => a.platform.localeCompare(b.platform));

  // Median ship days — same calendar-diff as above, picked off the middle of
  // the ordered list.
  const shipDays = conn.prepare(`
    SELECT ${shipDaysExpr} AS days
    FROM order_ledger
    ${where} AND shipped_at IS NOT NULL
    ORDER BY days ASC
  `).all(...params).map(r => r.days);
  let medianDays = null;
  if (shipDays.length > 0) {
    const m = Math.floor(shipDays.length / 2);
    medianDays = shipDays.length % 2 ? shipDays[m] : Math.round((shipDays[m - 1] + shipDays[m]) / 2);
  }

  return {
    ordersPlaced: totals.orders_placed,
    ordersShipped: totals.orders_shipped,
    subtotalCents: totals.subtotal_cents,
    shippingChargedCents: totals.shipping_charged_cents,
    shippingCostCents: totals.shipping_cost_cents,
    shippingCostKnown: totals.shipping_cost_known || 0,
    shippingCostUnknown: (totals.orders_shipped || 0) - (totals.shipping_cost_known || 0),
    taxCents: totals.tax_cents,
    discountCents: totals.discount_cents,
    totalCents: totals.total_cents,
    platformFeesCents: totals.platform_fees_cents,
    feesKnown: totals.fees_known || 0,
    feesUnknown: (totals.orders_placed || 0) - (totals.fees_known || 0),
    cogsCents: totals.cogs_cents,
    cogsKnown: totals.cogs_known || 0,
    cogsUnknown: (totals.orders_placed || 0) - (totals.cogs_known || 0),
    avgShipDays: totals.avg_ship_days,
    medianShipDays: medianDays,
    // SLA: only meaningful against the shipped-orders denominator. A
    // partially-shipped window's "% within 3d" is over the orders that
    // actually shipped, not over all placed orders.
    slaWithin3dCount: totals.sla_within_3d || 0,
    unitsSold: itemTotals.units_sold || 0,
    lineCount: itemTotals.line_count || 0,
    byPlatform,
  };
}

/**
 * Payouts summary: credit-grouped rollup over SHIPPED orders only. Payout is
 * sum of line_subtotal_cents (item-level, pre-tax, pre-shipping, pre-discount)
 * per the user's definition — the raw item subtotal on the platform.
 */
function getPayoutsSummary({ from, to } = {}) {
  const conn = db.getDb();
  const wheres = ['ol.shipped_at IS NOT NULL', 'ol.deleted_at IS NULL'];
  const params = [];
  if (from != null) { wheres.push('ol.placed_at >= ?'); params.push(from); }
  if (to != null) { wheres.push('ol.placed_at <= ?'); params.push(to); }
  const where = `WHERE ${wheres.join(' AND ')}`;

  const byCredit = conn.prepare(`
    SELECT oi.credit,
      COUNT(DISTINCT ol.id) AS orders,
      COUNT(oi.id) AS items,
      SUM(oi.quantity) AS units,
      COALESCE(SUM(oi.line_subtotal_cents), 0) AS payout_cents,
      AVG(MAX(0, CAST(
        julianday(date(ol.shipped_at/1000, 'unixepoch', 'localtime')) -
        julianday(date(ol.placed_at/1000, 'unixepoch', 'localtime'))
      AS INTEGER))) AS avg_ship_days
    FROM order_items oi
    JOIN order_ledger ol ON ol.id = oi.order_row_id
    ${where}
    GROUP BY oi.credit
    ORDER BY payout_cents DESC
  `).all(...params);

  return { byCredit };
}

/**
 * Daily time-series of orders and revenue, bucketed by local calendar day.
 * In shippedOnly mode the bucket column is `shipped_at` (the completion
 * view the Analytics page wants); otherwise it's `placed_at`. Returns
 * [{ day, ordersPlaced, ordersShipped, subtotalCents, totalCents }] with
 * days ascending. Missing days are not emitted — the frontend densifies.
 */
function getTimeseries({ from, to, platform, shippedOnly = false } = {}) {
  const conn = db.getDb();

  // Two bucketings, merged by day:
  //   - ordersPlaced + revenue bucket by placed_at (the original "earned today")
  //   - ordersShipped buckets by shipped_at (the actual "went out the door today")
  // Without splitting these, an order placed Apr 5 and shipped Apr 18 would
  // count as "1 shipped" on Apr 5 alongside the placement, erasing the real
  // batch-shipping shape (quiet days → big-ship days).
  const placedWheres = ['deleted_at IS NULL'];
  const placedParams = [];
  if (shippedOnly) placedWheres.push('shipped_at IS NOT NULL');
  if (from != null) { placedWheres.push('placed_at >= ?'); placedParams.push(from); }
  if (to != null) { placedWheres.push('placed_at <= ?'); placedParams.push(to); }
  if (platform) { placedWheres.push('platform = ?'); placedParams.push(platform); }

  // Per-order COGS subquery — same shape as in getAnalyticsSummary. Days where
  // some orders lack cost data simply contribute less; the chart renders best-
  // effort and the panel header surfaces the partial-data caveat.
  const perOrderCogsTs = `(
    SELECT CASE
      WHEN COUNT(oi.id) = 0 THEN NULL
      WHEN SUM(CASE WHEN pcc.cost IS NULL THEN 1 ELSE 0 END) > 0 THEN NULL
      ELSE CAST(ROUND(SUM(oi.quantity * pcc.cost * 100)) AS INTEGER)
    END
    FROM order_items oi
    LEFT JOIN products pcc ON pcc.id = oi.product_id
    WHERE oi.order_row_id = order_ledger.id
  )`;
  const placedRows = conn.prepare(`
    SELECT
      strftime('%Y-%m-%d', placed_at / 1000, 'unixepoch', 'localtime') AS day,
      COUNT(*) AS ordersPlaced,
      COALESCE(SUM(subtotal_cents), 0) AS subtotalCents,
      COALESCE(SUM(total_cents), 0) AS totalCents,
      COALESCE(SUM(${perOrderCogsTs}), 0) AS cogsCents,
      COALESCE(SUM(platform_fees_cents), 0) AS feesCents,
      COALESCE(SUM(shipping_cost_cents), 0) AS shippingCostCents
    FROM order_ledger WHERE ${placedWheres.join(' AND ')}
    GROUP BY day
  `).all(...placedParams);

  // Shipped-day buckets use the window against shipped_at, so Apr 18's batch
  // of 21 shipments shows up as "shipped 21" on Apr 18 regardless of when
  // those orders were placed.
  const shipWheres = ['deleted_at IS NULL', 'shipped_at IS NOT NULL'];
  const shipParams = [];
  if (from != null) { shipWheres.push('shipped_at >= ?'); shipParams.push(from); }
  if (to != null) { shipWheres.push('shipped_at <= ?'); shipParams.push(to); }
  if (platform) { shipWheres.push('platform = ?'); shipParams.push(platform); }
  const shipRows = conn.prepare(`
    SELECT
      strftime('%Y-%m-%d', shipped_at / 1000, 'unixepoch', 'localtime') AS day,
      COUNT(*) AS ordersShipped
    FROM order_ledger WHERE ${shipWheres.join(' AND ')}
    GROUP BY day
  `).all(...shipParams);

  const byDay = new Map();
  for (const r of placedRows) {
    byDay.set(r.day, {
      day: r.day,
      ordersPlaced: r.ordersPlaced,
      ordersShipped: 0,
      subtotalCents: r.subtotalCents,
      totalCents: r.totalCents,
      cogsCents: r.cogsCents,
      feesCents: r.feesCents,
      shippingCostCents: r.shippingCostCents,
    });
  }
  for (const r of shipRows) {
    if (byDay.has(r.day)) {
      byDay.get(r.day).ordersShipped = r.ordersShipped;
    } else {
      byDay.set(r.day, {
        day: r.day,
        ordersPlaced: 0,
        ordersShipped: r.ordersShipped,
        subtotalCents: 0,
        totalCents: 0,
        cogsCents: 0,
        feesCents: 0,
        shippingCostCents: 0,
      });
    }
  }
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
}

/**
 * Hour-of-day order distribution: 24 buckets (0–23) of order count and
 * revenue for the window. Local time so "evening" actually maps to the
 * shop's local evening, not UTC. Returns dense 24-element array even when
 * some hours have zero orders, so the chart x-axis is always 0–23.
 */
function getHourlyDistribution({ from, to, platform } = {}) {
  const conn = db.getDb();
  const wheres = ['deleted_at IS NULL'];
  const params = [];
  if (from != null) { wheres.push('placed_at >= ?'); params.push(from); }
  if (to != null) { wheres.push('placed_at <= ?'); params.push(to); }
  if (platform) { wheres.push('platform = ?'); params.push(platform); }
  const where = `WHERE ${wheres.join(' AND ')}`;

  const rows = conn.prepare(`
    SELECT
      CAST(strftime('%H', placed_at/1000, 'unixepoch', 'localtime') AS INTEGER) AS hour,
      COUNT(*) AS orders,
      COALESCE(SUM(total_cents), 0) AS revenueCents
    FROM order_ledger ${where}
    GROUP BY hour
  `).all(...params);

  const byHour = new Map(rows.map(r => [r.hour, r]));
  const out = [];
  for (let h = 0; h < 24; h++) {
    const r = byHour.get(h);
    out.push({ hour: h, orders: r ? r.orders : 0, revenueCents: r ? r.revenueCents : 0 });
  }
  return out;
}

/**
 * Customer-level stats: new vs returning split for the window, plus a top-
 * customers list by lifetime spend.
 *
 * "New" = customer's earliest non-deleted order falls inside the window.
 * "Returning" = customer's earliest order is before the window. We compare
 * by `customer_name` (no stable customer ID across platforms) — fuzzy by
 * design; case-insensitive trim helps but won't catch typos / variations.
 */
function getCustomerStats({ from, to, platform, topLimit = 10 } = {}) {
  const conn = db.getDb();
  const wheres = ['deleted_at IS NULL', "customer_name IS NOT NULL", "TRIM(customer_name) != ''"];
  const params = [];
  if (from != null) { wheres.push('placed_at >= ?'); params.push(from); }
  if (to != null) { wheres.push('placed_at <= ?'); params.push(to); }
  if (platform) { wheres.push('platform = ?'); params.push(platform); }
  const where = `WHERE ${wheres.join(' AND ')}`;

  // Cohort split: per order in window, did this customer's earliest-ever
  // order fall inside the window (new) or before it (returning)?
  // Adds COUNT(DISTINCT customer) splits so the frontend can show "12 new
  // customers / 7 returning customers" alongside the order-level
  // new/repeat split. total_spend_cents powers a window-wide AOV metric.
  const cohortRow = conn.prepare(`
    WITH first_order AS (
      SELECT LOWER(TRIM(customer_name)) AS cust_key, MIN(placed_at) AS first_at
      FROM order_ledger
      WHERE deleted_at IS NULL AND customer_name IS NOT NULL AND TRIM(customer_name) != ''
      GROUP BY LOWER(TRIM(customer_name))
    )
    SELECT
      COUNT(*) AS orders_in_window,
      COUNT(DISTINCT LOWER(TRIM(ol.customer_name))) AS unique_customers,
      COUNT(DISTINCT CASE WHEN fo.first_at >= COALESCE(?, 0) THEN LOWER(TRIM(ol.customer_name)) END) AS new_customers,
      COUNT(DISTINCT CASE WHEN fo.first_at <  COALESCE(?, 0) THEN LOWER(TRIM(ol.customer_name)) END) AS returning_customers,
      SUM(CASE WHEN fo.first_at >= COALESCE(?, 0) THEN 1 ELSE 0 END) AS new_orders,
      SUM(CASE WHEN fo.first_at <  COALESCE(?, 0) THEN 1 ELSE 0 END) AS repeat_orders,
      COALESCE(SUM(ol.total_cents), 0) AS total_spend_cents
    FROM order_ledger ol
    LEFT JOIN first_order fo ON fo.cust_key = LOWER(TRIM(ol.customer_name))
    ${where}
  `).get(from || 0, from || 0, from || 0, from || 0, ...params);

  // Top customers within the window. Default ordering is by order count
  // (most-loyal-first) with spend as a tiebreaker; the frontend re-sorts
  // by spend when the user clicks that column. topPlatform reflects the
  // customer's most-frequent platform across all their orders (lifetime,
  // not just the window) — that signal stays stable when a user filters
  // to a single platform and is the right answer for "where does this
  // customer usually buy."
  const topCustomers = conn.prepare(`
    SELECT
      MAX(customer_name) AS name,
      LOWER(TRIM(customer_name)) AS cust_key,
      COUNT(*) AS orders,
      COALESCE(SUM(total_cents), 0) AS spendCents,
      MIN(placed_at) AS first_at,
      MAX(placed_at) AS last_at,
      (
        SELECT platform
        FROM order_ledger sub
        WHERE LOWER(TRIM(sub.customer_name)) = LOWER(TRIM(ol.customer_name))
          AND sub.deleted_at IS NULL
        GROUP BY platform
        ORDER BY COUNT(*) DESC, MAX(sub.placed_at) DESC
        LIMIT 1
      ) AS topPlatform
    FROM order_ledger ol ${where}
    GROUP BY LOWER(TRIM(customer_name))
    ORDER BY orders DESC, spendCents DESC
    LIMIT ?
  `).all(...params, topLimit);

  return {
    ordersInWindow: cohortRow.orders_in_window || 0,
    uniqueCustomers: cohortRow.unique_customers || 0,
    newCustomers: cohortRow.new_customers || 0,
    returningCustomers: cohortRow.returning_customers || 0,
    newOrders: cohortRow.new_orders || 0,
    repeatOrders: cohortRow.repeat_orders || 0,
    totalSpendCents: cohortRow.total_spend_cents || 0,
    topCustomers,
  };
}

/**
 * Open-backlog snapshot: currently-unshipped orders bucketed by age (now -
 * placed_at, in calendar days). Point-in-time — independent of any date
 * filter the user has set on the Analytics page. Optional `platform` filter
 * narrows to one channel.
 *
 * Returns { buckets: [{ label, minDays, maxDays, count, valueCents }], total,
 *   oldestPlacedAt, oldestAgeDays }. valueCents lets the UI surface "$X
 *   tied up in unshipped orders" without a second query.
 */
function getOpenBacklog({ platform } = {}) {
  const conn = db.getDb();
  const wheres = ['shipped_at IS NULL', 'deleted_at IS NULL'];
  const params = [];
  if (platform) { wheres.push('platform = ?'); params.push(platform); }
  const where = `WHERE ${wheres.join(' AND ')}`;

  const ageExpr = `MAX(0, CAST(
    julianday(date('now', 'localtime')) -
    julianday(date(placed_at/1000, 'unixepoch', 'localtime'))
  AS INTEGER))`;

  const rows = conn.prepare(`
    SELECT ${ageExpr} AS age_days,
           COALESCE(total_cents, 0) AS total_cents,
           placed_at
    FROM order_ledger ${where}
  `).all(...params);

  const buckets = [
    { label: '0–2d',  minDays: 0,  maxDays: 2,  count: 0, valueCents: 0 },
    { label: '3–5d',  minDays: 3,  maxDays: 5,  count: 0, valueCents: 0 },
    { label: '6–9d',  minDays: 6,  maxDays: 9,  count: 0, valueCents: 0 },
    { label: '10+d',  minDays: 10, maxDays: null, count: 0, valueCents: 0 },
  ];

  let oldestPlacedAt = null;
  let oldestAgeDays = 0;
  for (const r of rows) {
    const age = Number(r.age_days) || 0;
    const idx = age <= 2 ? 0 : age <= 5 ? 1 : age <= 9 ? 2 : 3;
    buckets[idx].count++;
    buckets[idx].valueCents += Number(r.total_cents) || 0;
    if (oldestPlacedAt == null || r.placed_at < oldestPlacedAt) {
      oldestPlacedAt = r.placed_at;
      oldestAgeDays = age;
    }
  }

  return {
    buckets,
    total: rows.length,
    valueCents: buckets.reduce((s, b) => s + b.valueCents, 0),
    oldestPlacedAt,
    oldestAgeDays,
  };
}

/**
 * Shipping income/cost split by destination geography.
 *
 * Domestic = ship_country_iso2 = 'US'. International = anything else
 * (NULL country drops out — we can't classify it and surfacing it as
 * "unknown" would just be visual noise).
 *
 * Each side returns aggregate in/out totals plus the top regions ranked
 * by order count (states for domestic, country codes for international),
 * with each region's own in/out totals.
 */
function getShippingGeoBreakdown({ from, to, platform, topLimit = 10 } = {}) {
  const conn = db.getDb();
  const wheres = ['deleted_at IS NULL'];
  const params = [];
  if (from != null) { wheres.push('placed_at >= ?'); params.push(from); }
  if (to != null) { wheres.push('placed_at <= ?'); params.push(to); }
  if (platform) { wheres.push('platform = ?'); params.push(platform); }
  const baseWhere = wheres.join(' AND ');

  const domClause = `ship_country_iso2 = 'US'`;
  const intlClause = `ship_country_iso2 IS NOT NULL AND ship_country_iso2 != 'US'`;

  function totalsFor(extraWhere) {
    return conn.prepare(`
      SELECT
        COUNT(*) AS orders_count,
        COALESCE(SUM(shipping_charged_cents), 0) AS shipping_charged_cents,
        SUM(shipping_cost_cents) AS shipping_cost_cents,
        SUM(CASE WHEN shipping_cost_cents IS NOT NULL THEN 1 ELSE 0 END) AS shipping_cost_known
      FROM order_ledger
      WHERE ${baseWhere} AND ${extraWhere}
    `).get(...params);
  }

  const domTotals = totalsFor(domClause);
  const intlTotals = totalsFor(intlClause);

  // Group state values are inconsistent (e.g. "CA" vs "California"); we
  // bucket on whatever string we have. Empty / NULL state shows as "—"
  // so the user notices the gap.
  const topStates = conn.prepare(`
    SELECT
      COALESCE(NULLIF(TRIM(ship_state), ''), '—') AS region,
      COUNT(*) AS orders_count,
      COALESCE(SUM(shipping_charged_cents), 0) AS shipping_charged_cents,
      SUM(shipping_cost_cents) AS shipping_cost_cents
    FROM order_ledger
    WHERE ${baseWhere} AND ${domClause}
    GROUP BY region
    ORDER BY orders_count DESC
    LIMIT ?
  `).all(...params, topLimit);

  const topCountries = conn.prepare(`
    SELECT
      ship_country_iso2 AS region,
      COUNT(*) AS orders_count,
      COALESCE(SUM(shipping_charged_cents), 0) AS shipping_charged_cents,
      SUM(shipping_cost_cents) AS shipping_cost_cents
    FROM order_ledger
    WHERE ${baseWhere} AND ${intlClause}
    GROUP BY region
    ORDER BY orders_count DESC
    LIMIT ?
  `).all(...params, topLimit);

  function shape(t, top) {
    return {
      ordersCount: t.orders_count || 0,
      shippingChargedCents: t.shipping_charged_cents || 0,
      shippingCostCents: t.shipping_cost_cents,
      shippingCostKnown: t.shipping_cost_known || 0,
      shippingCostUnknown: (t.orders_count || 0) - (t.shipping_cost_known || 0),
      topRegions: top.map(r => ({
        region: r.region,
        ordersCount: r.orders_count,
        shippingChargedCents: r.shipping_charged_cents || 0,
        shippingCostCents: r.shipping_cost_cents,
      })),
    };
  }

  return {
    domestic: shape(domTotals, topStates),
    international: shape(intlTotals, topCountries),
  };
}

/**
 * Per-variant economics: one row per SKU sold in the window, with
 * volume-weighted unit averages for subtotal / cost / shipping / fees.
 *
 * Shipping and fees are stored on `order_ledger` at the order level. We
 * pro-rate each line's share of the order subtotal (`line_subtotal_cents
 * / order_subtotal_cents`) and sum the allocations across every line of
 * that SKU. Lines from orders with no shipping_cost / platform_fees yet
 * are tracked as `missingShippingLines` / `missingFeesLines` so the UI
 * can mark partial coverage.
 *
 * Joined to `products` and `listings` so the frontend can group variants
 * back to a single listing row when the user toggles "by listing."
 *
 * Shipped-only by convention (revenue isn't realized until shipment).
 * "NO-SKU" placeholders excluded — they'd swamp real variants.
 */
function getProductEconomics({ from, to, platform } = {}) {
  const conn = db.getDb();
  // Only include rows whose SKU follows the active 5-digit pattern. Older
  // catalog SKUs (e.g. TF-FGR-SML-CLR-099-V7, hyphenated bundles) are no
  // longer tracked and would clutter the per-product table without being
  // actionable.
  const wheres = [
    'ol.shipped_at IS NOT NULL',
    'ol.deleted_at IS NULL',
    "oi.sku IS NOT NULL",
    "oi.sku != 'NO-SKU'",
    "oi.sku GLOB '[0-9][0-9][0-9][0-9][0-9]'",
  ];
  const params = [];
  if (from != null) { wheres.push('ol.placed_at >= ?'); params.push(from); }
  if (to != null) { wheres.push('ol.placed_at <= ?'); params.push(to); }
  if (platform) { wheres.push('ol.platform = ?'); params.push(platform); }
  const where = `WHERE ${wheres.join(' AND ')}`;

  // Pro-rata allocation needs per-order subtotals — computed once in a CTE
  // so SQLite doesn't re-aggregate per line. `oa.subtotal` may be 0 when
  // an order is fully discounted; in that edge case we attribute zero
  // shipping/fees rather than NaN, but still count the line as "not
  // missing" (we have the data, it's just legitimately $0).
  return conn.prepare(`
    WITH order_alloc AS (
      SELECT order_row_id, SUM(line_subtotal_cents) AS subtotal
      FROM order_items
      GROUP BY order_row_id
    ),
    -- Map every variant SKU embedded in listings.variants_json to its
    -- listing's thumbnail. Only ~25/177 products have medusa_product_id set
    -- on the products row, so the direct listings join misses the rest;
    -- this lets us pick up an image whenever the SKU appears as a Medusa
    -- variant SKU even if products.medusa_product_id was never backfilled.
    sku_thumbs AS (
      SELECT
        json_extract(j.value, '$.sku') AS sku,
        l.thumbnail_url
      FROM listings l, json_each(l.variants_json, '$') j
      WHERE l.thumbnail_url IS NOT NULL
        AND json_extract(j.value, '$.sku') IS NOT NULL
    )
    SELECT
      oi.sku,
      MAX(oi.title) AS title,
      MAX(oi.product_id) AS productId,
      MAX(p.medusa_product_id) AS medusaProductId,
      MAX(p.variant1) AS variant1,
      MAX(p.variant2) AS variant2,
      MAX(l.title) AS listingTitle,
      MAX(p.thumbnail_url) AS productThumbnail,
      MAX(l.thumbnail_url) AS listingThumbnail,
      MAX(st.thumbnail_url) AS variantThumbnail,
      SUM(oi.quantity) AS units,
      COUNT(DISTINCT ol.id) AS orders,
      COUNT(oi.id) AS lineCount,
      COALESCE(SUM(oi.line_subtotal_cents), 0) AS revenueCents,
      CAST(ROUND(SUM(CASE WHEN p.cost IS NOT NULL THEN oi.quantity * p.cost * 100 ELSE 0 END)) AS INTEGER) AS cogsKnownCents,
      SUM(CASE WHEN p.cost IS NULL THEN 1 ELSE 0 END) AS missingCostLines,
      SUM(CASE WHEN p.cost IS NULL THEN oi.quantity ELSE 0 END) AS missingCostUnits,
      -- Shipping expense reflects ONLY orders we ate the label cost on:
      --   1. Domestic only — international labels are wildly variable
      --      ($15-65 vs $5.52 mode for US Ground) and would skew the
      --      per-unit average. Country comes from raw_json's
      --      shippingAddress.country; legacy rows without an address blob
      --      are treated as domestic since the small confirmed sample is
      --      100% US.
      --   2. Free-shipping only — when shipping_charged_cents > 0 the
      --      customer paid for shipping, so the label cost is offset by
      --      their payment (charged ~= cost on average) and isn't OUR
      --      expense. Products that always charge for shipping (e.g.
      --      "GMOd error") will end up with $0 ship in the bar.
      -- Orders excluded from the SUM still inflate missingShippingLines /
      -- missingShippingUnits, which the UI uses to render a "*" badge.
      CAST(ROUND(SUM(
        CASE WHEN ol.shipping_cost_cents IS NOT NULL
             AND oa.subtotal > 0
             AND COALESCE(ol.shipping_charged_cents, 0) = 0
             AND upper(COALESCE(json_extract(ol.raw_json, '$.shippingAddress.country'), '')) IN ('', 'US', 'USA')
             THEN oi.line_subtotal_cents * 1.0 / oa.subtotal * ol.shipping_cost_cents
             ELSE 0 END
      )) AS INTEGER) AS shippingAllocCents,
      SUM(CASE WHEN ol.shipping_cost_cents IS NULL
                 OR COALESCE(ol.shipping_charged_cents, 0) > 0
                 OR upper(COALESCE(json_extract(ol.raw_json, '$.shippingAddress.country'), '')) NOT IN ('', 'US', 'USA')
               THEN 1 ELSE 0 END) AS missingShippingLines,
      SUM(CASE WHEN ol.shipping_cost_cents IS NULL
                 OR COALESCE(ol.shipping_charged_cents, 0) > 0
                 OR upper(COALESCE(json_extract(ol.raw_json, '$.shippingAddress.country'), '')) NOT IN ('', 'US', 'USA')
               THEN oi.quantity ELSE 0 END) AS missingShippingUnits,
      CAST(ROUND(SUM(
        CASE WHEN ol.platform_fees_cents IS NOT NULL AND oa.subtotal > 0
             THEN oi.line_subtotal_cents * 1.0 / oa.subtotal * ol.platform_fees_cents
             ELSE 0 END
      )) AS INTEGER) AS feesAllocCents,
      SUM(CASE WHEN ol.platform_fees_cents IS NULL THEN 1 ELSE 0 END) AS missingFeesLines,
      SUM(CASE WHEN ol.platform_fees_cents IS NULL THEN oi.quantity ELSE 0 END) AS missingFeesUnits
    FROM order_items oi
    JOIN order_ledger ol ON ol.id = oi.order_row_id
    JOIN order_alloc oa ON oa.order_row_id = oi.order_row_id
    LEFT JOIN products p ON p.id = oi.product_id OR p.sku = oi.sku
    LEFT JOIN listings l ON l.medusa_product_id = p.medusa_product_id
    LEFT JOIN sku_thumbs st ON st.sku = oi.sku
    ${where}
    GROUP BY oi.sku
    ORDER BY revenueCents DESC
  `).all(...params);
}

/**
 * Ship-time distribution, bucketed into 1d / 2d / 3d / 4d / 5d / 6+d.
 * Day diffs are computed the same way as elsewhere (julianday date diff,
 * placement day not counted). Same-day shipments collapse into the 1d
 * bucket — they're rare and it's the most sensible "under a day" home.
 */
function getShipTimeBuckets({ from, to, platform, shippedOnly = false } = {}) {
  void shippedOnly; // always shipped-only here; `shipped_at IS NOT NULL` in wheres
  const conn = db.getDb();
  // Window applies to shipped_at: "how fast did shipments that went out in
  // this window actually ship?" With placed_at windowing, a 7-day view only
  // saw orders placed + shipped in those 7 days (a tiny subset), making the
  // distribution look static / wrong compared to the orders-per-day chart.
  const wheres = ['shipped_at IS NOT NULL', 'deleted_at IS NULL'];
  const params = [];
  if (from != null) { wheres.push('shipped_at >= ?'); params.push(from); }
  if (to != null) { wheres.push('shipped_at <= ?'); params.push(to); }
  if (platform) { wheres.push('platform = ?'); params.push(platform); }
  const where = `WHERE ${wheres.join(' AND ')}`;

  const rows = conn.prepare(`
    SELECT MAX(0, CAST(
      julianday(date(shipped_at/1000, 'unixepoch', 'localtime')) -
      julianday(date(placed_at/1000, 'unixepoch', 'localtime'))
    AS INTEGER)) AS days
    FROM order_ledger ${where}
  `).all(...params);

  const buckets = [
    { label: '1d', count: 0 },
    { label: '2d', count: 0 },
    { label: '3d', count: 0 },
    { label: '4d', count: 0 },
    { label: '5d', count: 0 },
    { label: '6+d', count: 0 },
  ];
  for (const r of rows) {
    const d = Math.max(1, r.days);
    const idx = d >= 6 ? 5 : d - 1;
    buckets[idx].count++;
  }
  return buckets;
}

/**
 * Fetch shipped orders that still need a Pirateship shipping-cost lookup.
 * Excludes anything attempted in the last `retryAfterMs` (default 24h) so a
 * failed lookup doesn't thrash the scraper on every run.
 */
function getOrdersPendingShippingCost({ limit = 20, retryAfterMs = 24 * 3600 * 1000 } = {}) {
  const conn = db.getDb();
  const cutoff = Date.now() - retryAfterMs;
  return conn.prepare(`
    SELECT id, platform, order_id, tracking_number, customer_name, shipped_at
    FROM order_ledger
    WHERE shipped_at IS NOT NULL
      AND deleted_at IS NULL
      AND tracking_number IS NOT NULL
      AND tracking_number != ''
      AND shipping_cost_cents IS NULL
      AND (shipping_cost_resolved_at IS NULL OR shipping_cost_resolved_at < ?)
    ORDER BY shipped_at DESC
    LIMIT ?
  `).all(cutoff, limit);
}

/** Record a successful shipping-cost lookup. */
function setShippingCost(platform, orderId, costCents, source) {
  const conn = db.getDb();
  const result = conn.prepare(`
    UPDATE order_ledger
    SET shipping_cost_cents = ?,
        shipping_cost_source = ?,
        shipping_cost_resolved_at = ?
    WHERE platform = ? AND order_id = ?
  `).run(costCents, source, Date.now(), platform, String(orderId));
  // shipping_cost_cents is one of net's inputs — refresh net so analytics
  // doesn't lag a sync cycle behind reality.
  const row = conn.prepare(
    `SELECT id FROM order_ledger WHERE platform = ? AND order_id = ?`
  ).get(platform, String(orderId));
  if (row) recomputeDerivedTotals(row.id);
  return result;
}

/**
 * Record a Pirateship label purchase: tracking number, ship timestamp, and
 * cost are written together so the ledger never sees a partial state. Refuses
 * to overwrite an existing tracking_number — purchase is idempotency-keyed
 * on "this order has no tracking yet". Returns true on success, false if the
 * order already has tracking (caller should treat that as "already shipped").
 */
function setTrackingAndShipped(platform, orderId, { trackingNumber, shippingCostCents, shippedAt = Date.now(), source = 'pirateship-purchase' }) {
  const conn = db.getDb();
  const tx = conn.transaction(() => {
    const existing = conn.prepare(
      'SELECT tracking_number FROM order_ledger WHERE platform = ? AND order_id = ?'
    ).get(platform, String(orderId));
    if (!existing) return { ok: false, reason: 'not_found' };
    if (existing.tracking_number) return { ok: false, reason: 'already_has_tracking', existing: existing.tracking_number };

    conn.prepare(`
      UPDATE order_ledger
         SET tracking_number = ?,
             shipped_at = COALESCE(shipped_at, ?),
             shipping_cost_cents = COALESCE(?, shipping_cost_cents),
             shipping_cost_source = CASE WHEN ? IS NOT NULL THEN ? ELSE shipping_cost_source END,
             shipping_cost_resolved_at = CASE WHEN ? IS NOT NULL THEN ? ELSE shipping_cost_resolved_at END
       WHERE platform = ? AND order_id = ?
    `).run(
      trackingNumber, shippedAt,
      shippingCostCents ?? null,
      shippingCostCents ?? null, source,
      shippingCostCents ?? null, Date.now(),
      platform, String(orderId)
    );
    // shipping_cost_cents is a net input — refresh.
    const row = conn.prepare(
      `SELECT id FROM order_ledger WHERE platform = ? AND order_id = ?`
    ).get(platform, String(orderId));
    if (row) recomputeDerivedTotals(row.id);
    return { ok: true };
  });
  return tx();
}

/**
 * Apply a user edit to an order (and optionally its items), setting
 * manually_edited_at so the sync upsert stops touching this row. Patch
 * fields map 1:1 onto order_ledger column names; unknown keys are ignored.
 * Money values in `patch` should already be cents (the HTTP layer converts).
 *
 * `patch.items` — if present, array of `{ line_index, ...itemFields }` to
 * UPDATE by line index. Items that aren't in the patch are untouched.
 *
 * Runs as a single transaction so a partial failure doesn't leave the row
 * in a half-written state.
 */
function applyEdit(platform, orderId, patch) {
  const conn = db.getDb();
  const orderAllowed = new Set([
    'customer_name', 'placed_at', 'shipped_at', 'tracking_number',
    'subtotal_cents', 'shipping_charged_cents', 'tax_cents', 'discount_cents', 'total_cents',
    'shipping_cost_cents', 'shipping_cost_source',
    'currency',
  ]);
  const itemAllowed = new Set([
    'sku', 'title', 'quantity',
    'unit_price_cents', 'line_subtotal_cents',
    'credit', 'variations_json',
  ]);

  const row = conn.prepare(`
    SELECT id FROM order_ledger WHERE platform = ? AND order_id = ? AND deleted_at IS NULL
  `).get(platform, String(orderId));
  if (!row) throw new Error(`order not found: ${platform}/${orderId}`);

  const orderRowId = row.id;
  const orderFields = {};
  for (const k of Object.keys(patch || {})) {
    if (orderAllowed.has(k) && patch[k] !== undefined) orderFields[k] = patch[k];
  }

  const tx = conn.transaction(() => {
    if (Object.keys(orderFields).length > 0) {
      const setClauses = Object.keys(orderFields).map(k => `${k} = @${k}`).join(', ');
      conn.prepare(`
        UPDATE order_ledger
        SET ${setClauses}, manually_edited_at = @_now
        WHERE id = @_id
      `).run({ ...orderFields, _id: orderRowId, _now: Date.now() });
    } else {
      // No order-level changes — still flag it as manually edited so the
      // sync preserves whatever item-level edits follow.
      conn.prepare(`UPDATE order_ledger SET manually_edited_at = ? WHERE id = ?`)
        .run(Date.now(), orderRowId);
    }

    for (const item of (patch?.items || [])) {
      if (item == null || !Number.isInteger(item.line_index)) continue;
      const fields = {};
      for (const k of Object.keys(item)) {
        if (itemAllowed.has(k) && item[k] !== undefined) fields[k] = item[k];
      }
      if (Object.keys(fields).length === 0) continue;
      const setClauses = Object.keys(fields).map(k => `${k} = @${k}`).join(', ');
      conn.prepare(`
        UPDATE order_items
        SET ${setClauses}
        WHERE order_row_id = @_oid AND line_index = @_li
      `).run({ ...fields, _oid: orderRowId, _li: item.line_index });
    }
    // total_cents / shipping_cost_cents are net inputs that the user can
    // edit through this path. Recompute so the derived column tracks.
    recomputeDerivedTotals(orderRowId);
  });
  tx();
  return getOrder(platform, orderId);
}

/**
 * Soft-delete an order: sets deleted_at and hides the row from every UI
 * query. The sync upsert also checks this flag and won't re-insert the
 * order even if the upstream API keeps returning it. Use `undelete` (not
 * exposed yet) to recover.
 */
function deleteOrder(platform, orderId) {
  const conn = db.getDb();
  const res = conn.prepare(`
    UPDATE order_ledger
    SET deleted_at = ?
    WHERE platform = ? AND order_id = ? AND deleted_at IS NULL
  `).run(Date.now(), platform, String(orderId));
  return res.changes > 0;
}

/** Record a lookup attempt that failed — bumps resolved_at so we back off. */
function markShippingCostAttempt(platform, orderId) {
  const conn = db.getDb();
  return conn.prepare(`
    UPDATE order_ledger
    SET shipping_cost_resolved_at = ?
    WHERE platform = ? AND order_id = ?
  `).run(Date.now(), platform, String(orderId));
}

/** Ledger-wide counts — useful for a health check. Excludes tombstoned rows. */
function getStats() {
  const conn = db.getDb();
  return {
    totalOrders: conn.prepare('SELECT COUNT(*) AS c FROM order_ledger WHERE deleted_at IS NULL').get().c,
    shippedOrders: conn.prepare('SELECT COUNT(*) AS c FROM order_ledger WHERE shipped_at IS NOT NULL AND deleted_at IS NULL').get().c,
    totalItems: conn.prepare('SELECT COUNT(*) AS c FROM order_items').get().c,
    byPlatform: conn.prepare(`
      SELECT platform, COUNT(*) AS orders,
             SUM(CASE WHEN shipped_at IS NOT NULL THEN 1 ELSE 0 END) AS shipped
      FROM order_ledger WHERE deleted_at IS NULL GROUP BY platform
    `).all(),
  };
}

/**
 * Update kanban-state fields on a single ledger row keyed by
 * (platform, orderId). Only the fields explicitly present in `fields` are
 * written — everything else is left alone. Used by the kanban PATCH /
 * print-status / bulk-package endpoints so every kanban transition
 * persists into the ledger.
 *
 * Recognized fields: boardStatus (string), packageSize (string),
 * starred (boolean), trackingNumber (string).
 */
function setKanbanFields(platform, orderId, fields = {}) {
  const conn = db.getDb();
  const sets = [];
  const params = [];
  if (Object.prototype.hasOwnProperty.call(fields, 'boardStatus')) {
    sets.push('board_status = ?');
    params.push(fields.boardStatus);
  }
  if (Object.prototype.hasOwnProperty.call(fields, 'packageSize')) {
    sets.push('package_size = ?');
    params.push(fields.packageSize);
  }
  if (Object.prototype.hasOwnProperty.call(fields, 'starred')) {
    sets.push('starred = ?');
    params.push(fields.starred ? 1 : 0);
  }
  if (Object.prototype.hasOwnProperty.call(fields, 'trackingNumber')) {
    sets.push('tracking_number = ?');
    params.push(fields.trackingNumber);
  }
  if (sets.length === 0) return { changes: 0 };
  sets.push('updated_at = ?');
  params.push(Date.now());
  params.push(platform, String(orderId));
  const r = conn.prepare(
    `UPDATE order_ledger SET ${sets.join(', ')} WHERE platform = ? AND order_id = ?`
  ).run(...params);
  return { changes: r.changes };
}

/**
 * Set per-item kanban print state on order_items, matched by line_index.
 * Stamps printed_at when status === 'printed' (sticky-once: only sets the
 * timestamp the first time). Used by the print-status handler when it
 * flips individual lines forward.
 */
function setItemPrintStatus(platform, orderId, lineIndex, status) {
  const conn = db.getDb();
  const stampNow = status === 'printed' ? Date.now() : null;
  conn.prepare(`
    UPDATE order_items SET
      print_status = ?,
      printed_at = COALESCE(printed_at, ?)
    WHERE order_row_id = (SELECT id FROM order_ledger WHERE platform = ? AND order_id = ?)
      AND line_index = ?
  `).run(status, stampNow, platform, String(orderId), lineIndex);
}

/** Clear per-item kanban print state (used when sending an item back to in-progress). */
function clearItemPrintStatus(platform, orderId, lineIndex) {
  const conn = db.getDb();
  conn.prepare(`
    UPDATE order_items SET
      print_status = NULL,
      printed_at = NULL
    WHERE order_row_id = (SELECT id FROM order_ledger WHERE platform = ? AND order_id = ?)
      AND line_index = ?
  `).run(platform, String(orderId), lineIndex);
}

/** Persist parts_progress_json on a specific order item. */
function setItemPartsProgress(platform, orderId, lineIndex, partsProgress) {
  const conn = db.getDb();
  conn.prepare(`
    UPDATE order_items SET parts_progress_json = ?
    WHERE order_row_id = (SELECT id FROM order_ledger WHERE platform = ? AND order_id = ?)
      AND line_index = ?
  `).run(
    partsProgress == null ? null : JSON.stringify(partsProgress),
    platform, String(orderId), lineIndex
  );
}

/**
 * Split a kanban-style composite id (`etsy-1234567`, `ebay-15-14163-66833`)
 * back into { platform, orderId }. The first hyphen is the separator;
 * everything after it is the order id (eBay order ids contain hyphens).
 */
function splitKanbanId(id) {
  if (!id || typeof id !== 'string') return { platform: null, orderId: null };
  const idx = id.indexOf('-');
  if (idx <= 0) return { platform: null, orderId: id };
  return { platform: id.slice(0, idx), orderId: id.slice(idx + 1) };
}

/**
 * Reconstruct the unified-order shape that /api/orders has historically
 * served, sourced entirely from the ledger. Used to retire state.json's
 * role as the kanban store: callers feed this output to the same
 * frontend/orders code that previously read state.json.
 *
 * Rather than a 1:1 mirror of every legacy field, we expose the columns
 * the orders kanban actually reads (printStatus, packageSize, starred,
 * shippingAddress, items, totalPrice, …) and synthesize the small derived
 * fields (summary, printedItems) so the page renders identically.
 */
// SKU → best-available thumbnail URL.
//
// Migration debt: per-item thumbnails used to be live-fetched from eBay's
// Browse API and stored on the in-memory state.json that /api/orders served
// from. /api/orders now reads from the order_ledger DB, but the ingest path
// never persisted those URLs — order_items has no thumbnail column. So
// every kanban card was showing the fallback placeholder.
//
// Until we add persistence, recover thumbnails at read time by joining to
// products / listings the same way the analytics SKU view does:
//
//   1. variant SKU literal → listings.variants_json → listings.thumbnail_url
//      (this is the route Medusa orders take, since their SKUs are listed
//      explicitly in variants_json)
//   2. product SKU → listings (via products.medusa_product_id)
//   3. product SKU → products.thumbnail_url
//
// eBay variants suffix the base 5-digit SKU (10802 → 10802A, 10802B). They
// don't appear in any of the lookup tables under the suffixed form, so we
// also try the leading-5-digit base.
function loadThumbnailsForSkus(skus) {
  if (!skus || skus.length === 0) return new Map();
  const conn = db.getDb();

  const baseOf = (sku) => {
    const m = String(sku || '').match(/^(\d{5})/);
    return m ? m[1] : null;
  };
  const candidates = new Set();
  for (const s of skus) {
    if (s) candidates.add(s);
    const base = baseOf(s);
    if (base && base !== s) candidates.add(base);
  }
  if (candidates.size === 0) return new Map();
  const lookups = [...candidates];
  const placeholders = lookups.map(() => '?').join(',');

  const variantRows = conn.prepare(`
    SELECT json_extract(j.value, '$.sku') AS sku, l.thumbnail_url AS url
    FROM listings l, json_each(l.variants_json, '$') j
    WHERE l.thumbnail_url IS NOT NULL
      AND json_extract(j.value, '$.sku') IN (${placeholders})
  `).all(...lookups);

  const listingRows = conn.prepare(`
    SELECT p.sku, l.thumbnail_url AS url
    FROM products p
    JOIN listings l ON l.medusa_product_id = p.medusa_product_id
    WHERE p.sku IN (${placeholders}) AND l.thumbnail_url IS NOT NULL
  `).all(...lookups);

  const productRows = conn.prepare(`
    SELECT sku, thumbnail_url AS url
    FROM products
    WHERE sku IN (${placeholders}) AND thumbnail_url IS NOT NULL
  `).all(...lookups);

  // Lowest priority first so higher-priority sources can overwrite.
  const byKey = new Map();
  for (const r of productRows) byKey.set(r.sku, r.url);
  for (const r of listingRows) byKey.set(r.sku, r.url);
  for (const r of variantRows) byKey.set(r.sku, r.url);

  // Re-key from candidate-set hits back to the original order_items SKUs:
  // a hit on the base SKU (10802) covers all of its eBay variants too.
  const out = new Map();
  for (const s of skus) {
    if (!s) continue;
    if (byKey.has(s)) { out.set(s, byKey.get(s)); continue; }
    const base = baseOf(s);
    if (base && byKey.has(base)) out.set(s, byKey.get(base));
  }
  return out;
}

function listKanbanOrders({ includeDeleted = false, recentShippedDays = 60 } = {}) {
  const conn = db.getDb();
  const wheres = [];
  if (!includeDeleted) wheres.push('deleted_at IS NULL');
  // Open orders always show; shipped/cancelled orders only show within the
  // recent-shipped window so the kanban Shipped tab doesn't accumulate
  // years of history. Returning all 300+ shipped rows would bloat both the
  // payload and the page render.
  const params = [];
  if (Number.isFinite(recentShippedDays)) {
    const cutoff = Date.now() - recentShippedDays * 86400000;
    wheres.push(`(
      (shipped_at IS NULL AND cancelled_at IS NULL AND refunded_at IS NULL)
      OR COALESCE(shipped_at, cancelled_at, refunded_at) >= ?
    )`);
    params.push(cutoff);
  }
  const where = wheres.length ? 'WHERE ' + wheres.join(' AND ') : '';
  const rows = conn.prepare(`
    SELECT * FROM order_ledger ${where}
    ORDER BY COALESCE(ship_by_at, placed_at) ASC
  `).all(...params);
  if (rows.length === 0) return [];

  const ids = rows.map(r => r.id);
  const placeholders = ids.map(() => '?').join(',');
  const items = conn.prepare(`
    SELECT * FROM order_items WHERE order_row_id IN (${placeholders}) ORDER BY order_row_id, line_index
  `).all(...ids);
  const itemsByOrder = new Map();
  for (const it of items) {
    if (!itemsByOrder.has(it.order_row_id)) itemsByOrder.set(it.order_row_id, []);
    itemsByOrder.get(it.order_row_id).push(it);
  }

  const thumbsBySku = loadThumbnailsForSkus(items.map(it => it.sku));
  return rows.map(r => ledgerRowToUnifiedShape(r, itemsByOrder.get(r.id) || [], thumbsBySku));
}

/**
 * Single-order variant of listKanbanOrders. Used by PATCH endpoints to
 * return the post-update shape so the frontend can swap the row in place.
 */
function getKanbanOrder(platform, orderId) {
  const conn = db.getDb();
  const row = conn.prepare(
    `SELECT * FROM order_ledger WHERE platform = ? AND order_id = ? AND deleted_at IS NULL`
  ).get(platform, String(orderId));
  if (!row) return null;
  const items = conn.prepare(
    `SELECT * FROM order_items WHERE order_row_id = ? ORDER BY line_index`
  ).all(row.id);
  const thumbsBySku = loadThumbnailsForSkus(items.map(it => it.sku));
  return ledgerRowToUnifiedShape(row, items, thumbsBySku);
}

/**
 * Unified order shape for shipping-label workflows. This is intentionally a
 * separate getter from getKanbanOrder(): it is the only mapped order response
 * allowed to carry the persisted IOSS identifier.
 */
function getShippingOrder(platform, orderId) {
  const conn = db.getDb();
  const row = conn.prepare(
    `SELECT * FROM order_ledger WHERE platform = ? AND order_id = ? AND deleted_at IS NULL`
  ).get(platform, String(orderId));
  if (!row) return null;
  const items = conn.prepare(
    `SELECT * FROM order_items WHERE order_row_id = ? ORDER BY line_index`
  ).all(row.id);
  const thumbsBySku = loadThumbnailsForSkus(items.map(it => it.sku));
  return ledgerRowToShippingShape(row, items, thumbsBySku);
}

function ledgerRowToUnifiedShape(row, items, thumbsBySku = null) {
  // Lazy-require so the ledger module doesn't load the orders-api unless
  // someone actually asks for the kanban shape — keeps cold-start cheap
  // for analytics-only paths.
  const { summarizeItems } = require('./orders-api');
  const dollars = (cents) => (cents == null ? null : cents / 100);

  // printedItems is the kanban's per-order list of "this line was printed"
  // — derived now from the per-item print_status column instead of stored
  // as JSON on the row.
  const printedItems = items
    .filter(it => it.print_status === 'printed')
    .map(it => it.line_index);

  // Live-fetched thumbnails (Etsy listing image, eBay Browse API) are stored
  // on raw_json at sync time but were never persisted to order_items. Pull
  // them out here keyed by line_index — matches the ingest order, since
  // order_items.line_index and raw_json.items[i] are 1:1.
  const rawItems = (() => {
    if (!row.raw_json) return [];
    const parsed = safeParseJson(row.raw_json, null);
    return parsed && Array.isArray(parsed.items) ? parsed.items : [];
  })();
  const thumbByLineIndex = new Map();
  for (let i = 0; i < rawItems.length; i++) {
    const t = rawItems[i] && (rawItems[i].thumbnail || rawItems[i].imageUrl);
    if (t) thumbByLineIndex.set(i, t);
  }

  const mappedItems = items.map(it => ({
    sku: it.sku,
    title: it.title,
    quantity: it.quantity,
    variations: it.variations_json ? safeParseJson(it.variations_json, []) : [],
    unitPrice: dollars(it.unit_price_cents),
    lineTotal: dollars(it.line_subtotal_cents),
    platformLineId: it.platform_line_id,
    platformListingId: it.platform_listing_id,
    listingId: it.platform_listing_id, // legacy alias the orders page used
    listingImageId: null,
    // Thumbnail priority:
    //   1. raw_json.items[i].thumbnail — the live-fetched URL captured at sync
    //      (Etsy listing image, eBay Browse API). Always per-item-correct.
    //   2. products / listings lookup — recovers a sensible default when
    //      raw_json is absent (older rows) or didn't carry one.
    thumbnail: thumbByLineIndex.get(it.line_index)
      || (thumbsBySku ? (thumbsBySku.get(it.sku) || null) : null),
    partsProgress: it.parts_progress_json ? safeParseJson(it.parts_progress_json, null) : null,
    printStatus: it.print_status || null,
    printedAt: it.printed_at || null,
  }));

  return {
    id: `${row.platform}-${row.order_id}`,
    orderId: row.order_id,
    platform: row.platform,
    platformOrderNumber: row.platform_order_number,
    platformUrl: row.platform_url,
    customerName: row.customer_name || 'Unknown',
    customerFirstName: row.customer_first_name,
    customerLastName: row.customer_last_name,
    customerEmail: row.customer_email,
    customerPhone: row.customer_phone,
    customerId: row.customer_id,
    shipToName: row.ship_to_name,
    createdAt: row.placed_at ? new Date(row.placed_at).toISOString() : null,
    createdTimestamp: row.placed_at,
    paidTimestamp: row.paid_at,
    shippedTimestamp: row.shipped_at,
    shippedAt: row.shipped_at,           // legacy alias
    deliveredTimestamp: row.delivered_at,
    cancelledTimestamp: row.cancelled_at,
    refundedTimestamp: row.refunded_at,
    updatedTimestamp: row.updated_at,
    shipByDate: row.ship_by_at ? new Date(row.ship_by_at).toISOString() : null,
    shipByTimestamp: row.ship_by_at,
    status: row.platform_status_raw || row.status,
    platformStatusRaw: row.platform_status_raw,
    etsyIossLookupStatus: row.platform === 'etsy' ? (row.etsy_ioss_lookup_status || null) : null,
    etsyIossCheckedAt: row.platform === 'etsy' && row.etsy_ioss_checked_at != null
      ? Number(row.etsy_ioss_checked_at)
      : null,
    normalizedStatus: row.status,
    isPaid: !!row.paid_at,
    isShipped: !!row.shipped_at,
    trackingNumber: row.tracking_number,
    carrier: row.carrier,
    shippingMethod: row.shipping_method,
    giftMessage: row.gift_message,
    // SQLite stores 0/1; the frontend's slipPending() expects a real boolean
    // so it can do `!o.isGift` without surprising 0-vs-truthy issues.
    isGift: row.is_gift === 1,
    packingSlipCompletedAt: row.packing_slip_completed_at
      ? new Date(row.packing_slip_completed_at).toISOString()
      : null,
    buyerNote: row.buyer_note,
    pricing: {
      currency: row.currency || 'USD',
      subtotal: dollars(row.subtotal_cents),
      shipping: dollars(row.shipping_charged_cents),
      tax: dollars(row.tax_cents),
      discount: dollars(row.discount_cents),
      total: dollars(row.total_cents),
    },
    totalPrice: row.total_cents != null
      ? `${dollars(row.total_cents).toFixed(2)} ${row.currency || 'USD'}`
      : null,
    shippingAddress: {
      name: row.ship_to_name || row.customer_name || '',
      line1: row.ship_addr_line1 || '',
      line2: row.ship_addr_line2 || '',
      city: row.ship_city || '',
      state: row.ship_state || '',
      zip: row.ship_postal_code || '',
      country: row.ship_country_iso2 || row.ship_country || 'US',
    },
    // Kanban state. `state` is the legacy waiting/shipped/cancelled tag;
    // the kanban filters on `printStatus` (= board_status). Both are kept
    // populated for compatibility with older frontend code paths.
    state: row.shipped_at ? 'shipped'
      : (row.cancelled_at || row.refunded_at) ? 'cancelled'
      : 'waiting',
    printStatus: row.board_status || null,
    packageSize: row.package_size || 'suggested',
    starred: !!row.starred,
    isReplacement: typeof row.order_id === 'string' && row.order_id.startsWith('REPL-'),
    printedItems,
    summary: summarizeItems(mappedItems),
    items: mappedItems,
  };
}

function ledgerRowToShippingShape(row, items, thumbsBySku = null) {
  const mapped = ledgerRowToUnifiedShape(row, items, thumbsBySku);
  const rawOrder = row.raw_json ? safeParseJson(row.raw_json, null) : null;
  const candidate = row.platform === 'etsy'
    ? (row.etsy_ioss_lookup_status === 'present' ? row.etsy_ioss_number : null)
    : (rawOrder?.iossNumber
      || rawOrder?.etsyIossNumber
      || rawOrder?.customs?.iossNumber
      || rawOrder?.marketplaceTax?.iossNumber
      || null);
  const iossNumber = candidate ? normalizeEtsyIossNumber(candidate) : null;

  return {
    ...mapped,
    iossNumber,
    etsyIossNumber: row.platform === 'etsy' ? iossNumber : null,
    marketplaceTax: iossNumber
      ? { ...(mapped.marketplaceTax || {}), iossNumber }
      : mapped.marketplaceTax,
    customs: iossNumber
      ? { ...(mapped.customs || { provider: row.platform }), iossNumber }
      : mapped.customs,
  };
}

/**
 * List shipped or delivered orders for the recent-completed picker on the
 * new-ticket modal. Lightweight projection — buyer name, city/state, items
 * summary — kept narrow so the page can pull a 60-day window in one shot
 * and filter client-side.
 */
function listRecentlyCompleted({ days = 60, limit = 300 } = {}) {
  const conn = db.getDb();
  const cutoff = Date.now() - days * 86400000;
  const rows = conn.prepare(`
    SELECT id, platform, order_id, platform_order_number,
           customer_name, ship_to_name, ship_city, ship_state,
           shipped_at, delivered_at
    FROM order_ledger
    WHERE deleted_at IS NULL
      AND (shipped_at IS NOT NULL OR delivered_at IS NOT NULL)
      AND COALESCE(delivered_at, shipped_at) >= ?
    ORDER BY COALESCE(delivered_at, shipped_at) DESC
    LIMIT ?
  `).all(cutoff, limit);
  if (rows.length === 0) return [];
  const ids = rows.map(r => r.id);
  const placeholders = ids.map(() => '?').join(',');
  const items = conn.prepare(
    `SELECT order_row_id, title FROM order_items WHERE order_row_id IN (${placeholders}) ORDER BY order_row_id, line_index`
  ).all(...ids);
  const titlesByOrder = new Map();
  for (const it of items) {
    if (!titlesByOrder.has(it.order_row_id)) titlesByOrder.set(it.order_row_id, []);
    if (it.title) titlesByOrder.get(it.order_row_id).push(it.title);
  }
  return rows.map(r => ({
    platform: r.platform,
    orderId: r.order_id,
    platformOrderNumber: r.platform_order_number,
    buyerName: r.ship_to_name || r.customer_name || '',
    city: r.ship_city || '',
    state: r.ship_state || '',
    completedAt: r.delivered_at || r.shipped_at,
    itemTitles: titlesByOrder.get(r.id) || [],
  }));
}

/**
 * Create a synthetic "replacement" order tied to an existing shipped/delivered
 * order. Inherits the original's platform, buyer, shipping address, and
 * items; resets fulfillment fields and prices to 0 (no double-counting in
 * payouts/analytics). order_id is `REPL-<orig-id>-<unix-ms>` so the
 * ledgerRowToUnifiedShape flag picks it up and the frontend can swap the
 * days-remaining pill for a REPLACEMENT pill. ship_by_at=1 forces it to the
 * top of the new-orders queue (sorted ASC by ship_by_at).
 *
 * Returns the orderId of the new synthetic order, or null if the original
 * couldn't be found.
 */
function createReplacementOrder({ platform, orderId }) {
  const original = getKanbanOrder(platform, orderId);
  if (!original) return null;
  const ts = Date.now();
  const newOrderId = `REPL-${orderId}-${ts}`;
  const addr = original.shippingAddress || {};
  const replacement = {
    platform: original.platform,
    orderId: newOrderId,
    platformOrderNumber: original.platformOrderNumber
      ? `REPL ${original.platformOrderNumber}`
      : null,
    platformUrl: original.platformUrl || null,
    customerName: original.customerName,
    customerFirstName: original.customerFirstName,
    customerLastName: original.customerLastName,
    customerEmail: original.customerEmail,
    customerPhone: original.customerPhone,
    customerId: original.customerId,
    shipToName: original.shipToName,
    shippingAddress: {
      line1: addr.line1 || null,
      line2: addr.line2 || null,
      city: addr.city || null,
      state: addr.state || null,
      zip: addr.zip || null,
      country: addr.country || null,
    },
    createdTimestamp: ts,
    paidTimestamp: ts,
    shippedTimestamp: null,
    shippedAt: null,
    deliveredTimestamp: null,
    cancelledTimestamp: null,
    refundedTimestamp: null,
    shipByTimestamp: 1,
    updatedTimestamp: ts,
    normalizedStatus: 'open',
    platformStatusRaw: 'replacement',
    isShipped: false,
    isGift: original.isGift === true,
    trackingNumber: null,
    carrier: null,
    shippingMethod: original.shippingMethod || null,
    giftMessage: null,
    buyerNote: `Replacement for ${String(original.platform).toUpperCase()} #${orderId}`,
    pricing: {
      currency: (original.pricing && original.pricing.currency) || 'USD',
      subtotal: 0, shipping: 0, tax: 0, discount: 0, total: 0,
    },
    items: (original.items || []).map(it => ({
      sku: it.sku || null,
      title: it.title || null,
      quantity: it.quantity || 1,
      unitPrice: 0,
      lineTotal: 0,
      platformLineId: null,
      platformListingId: it.platformListingId || null,
      variations: Array.isArray(it.variations) ? it.variations : [],
    })),
  };
  upsertOrders([replacement]);
  return newOrderId;
}

function safeParseJson(s, fallback) {
  if (s == null) return fallback;
  try { return JSON.parse(s); } catch { return fallback; }
}

module.exports = {
  upsertOrders,
  markShipped,
  markCancelled,
  markPackingSlipCompleted,
  claimPackingSlipPrinted,
  hasPackingSlipPrinted,
  isDeleted,
  getOrder,
  setEtsyIossScanResult,
  getEtsyIossScanState,
  listPendingEtsyIossOrders,
  getStats,
  listOrders,
  listKanbanOrders,
  listRecentlyCompleted,
  createReplacementOrder,
  getKanbanOrder,
  getShippingOrder,
  getAnalyticsSummary,
  getPayoutsSummary,
  getTimeseries,
  getProductEconomics,
  getShipTimeBuckets,
  getHourlyDistribution,
  getCustomerStats,
  getOpenBacklog,
  getShippingGeoBreakdown,
  getOrdersPendingShippingCost,
  setShippingCost,
  setTrackingAndShipped,
  markShippingCostAttempt,
  applyEdit,
  deleteOrder,
  recomputeDerivedTotals,
  isOrderLedgerRowComplete,
  setKanbanFields,
  setItemPrintStatus,
  clearItemPrintStatus,
  setItemPartsProgress,
  splitKanbanId,
  DEFAULT_CREDIT,
};

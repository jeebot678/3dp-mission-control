const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mission-control-ioss-ledger-'));
process.env.PRINTGEEK_DATA_DIR = tempDir;

// Start at main's real pre-feature boundary instead of running the historical
// v0 migration chain. That chain has an unrelated legacy dependency on a
// platform_listings table that only existed in deployed databases. This
// focused fixture exercises exactly the v32 -> v33 IOSS migration.
const fixtureDb = new Database(path.join(tempDir, 'catalog.db'));
fixtureDb.exec(`
  CREATE TABLE order_ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    platform TEXT NOT NULL,
    order_id TEXT NOT NULL,
    platform_order_number TEXT,
    platform_url TEXT,
    customer_name TEXT,
    customer_first_name TEXT,
    customer_last_name TEXT,
    customer_email TEXT,
    customer_phone TEXT,
    customer_id TEXT,
    ship_to_name TEXT,
    ship_addr_line1 TEXT,
    ship_addr_line2 TEXT,
    ship_city TEXT,
    ship_state TEXT,
    ship_postal_code TEXT,
    ship_country TEXT,
    ship_country_iso2 TEXT,
    placed_at INTEGER,
    paid_at INTEGER,
    shipped_at INTEGER,
    delivered_at INTEGER,
    cancelled_at INTEGER,
    refunded_at INTEGER,
    ship_by_at INTEGER,
    updated_at INTEGER,
    tracking_number TEXT,
    carrier TEXT,
    shipping_method TEXT,
    subtotal_cents INTEGER,
    shipping_charged_cents INTEGER,
    tax_cents INTEGER,
    discount_cents INTEGER,
    total_cents INTEGER,
    currency TEXT,
    shipping_cost_cents INTEGER,
    platform_fees_cents INTEGER,
    status TEXT,
    platform_status_raw TEXT,
    board_status TEXT,
    gift_message TEXT,
    is_gift INTEGER,
    buyer_note TEXT,
    raw_json TEXT,
    first_seen_at INTEGER NOT NULL,
    last_polled_at INTEGER NOT NULL,
    deleted_at INTEGER,
    packing_slip_completed_at INTEGER,
    packing_slip_printed_at INTEGER,
    package_size TEXT,
    starred INTEGER DEFAULT 0,
    UNIQUE (platform, order_id)
  );

  CREATE TABLE order_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_row_id INTEGER NOT NULL,
    line_index INTEGER NOT NULL,
    product_id INTEGER,
    sku TEXT,
    title TEXT,
    quantity INTEGER,
    unit_price_cents INTEGER,
    line_subtotal_cents INTEGER,
    variations_json TEXT,
    platform_line_id TEXT,
    platform_listing_id TEXT,
    parts_progress_json TEXT,
    print_status TEXT,
    printed_at INTEGER
  );

  CREATE TABLE products (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    cost REAL
  );
`);
fixtureDb.pragma('user_version = 32');
assert.equal(fixtureDb.pragma('user_version', { simple: true }), 32);
fixtureDb.close();

const catalogDb = require('../db');
const ledger = require('../order-ledger');

const now = Date.now();
const IOSS = 'IM1234567890';

function insertEtsyOrder(orderId, country = 'FR') {
  catalogDb.getDb().prepare(`
    INSERT INTO order_ledger (
      platform, order_id, platform_order_number, customer_name,
      placed_at, first_seen_at, last_polled_at,
      ship_country, ship_country_iso2, status, board_status, raw_json
    ) VALUES (
      'etsy', ?, ?, 'Test Buyer',
      ?, ?, ?,
      ?, ?, 'open', 'new', ?
    )
  `).run(
    orderId,
    orderId,
    now,
    now,
    now,
    country,
    country,
    JSON.stringify({
      platform: 'etsy',
      shippingAddress: { country },
      customs: { provider: 'etsy', iossNumber: IOSS },
      marketplaceTax: { provider: 'etsy', iossNumber: IOSS },
    })
  );
}

try {
  insertEtsyOrder('1001');
  insertEtsyOrder('1002', 'DE');

  assert.equal(catalogDb.getDb().pragma('user_version', { simple: true }), 33);
  assert.deepEqual(
    ledger.listPendingEtsyIossOrders({ limit: 10 }).map(order => order.orderId),
    ['1001', '1002'],
  );

  const uiBefore = ledger.getKanbanOrder('etsy', '1001');
  assert.equal(JSON.stringify(uiBefore).includes(IOSS), false);

  ledger.setEtsyIossScanResult('1001', {
    status: 'present',
    iossNumber: 'im 1234567890',
    checkedAt: now + 1,
    source: 'etsy-orders-page',
  });

  // The setter owns an IMMEDIATE transaction and does not return until the
  // first-class value is readable from SQLite.
  const persisted = catalogDb.getDb().prepare(`
    SELECT etsy_ioss_number, etsy_ioss_lookup_status, etsy_ioss_checked_at
    FROM order_ledger WHERE platform = 'etsy' AND order_id = '1001'
  `).get();
  assert.deepEqual(persisted, {
    etsy_ioss_number: IOSS,
    etsy_ioss_lookup_status: 'present',
    etsy_ioss_checked_at: now + 1,
  });

  const safeState = ledger.getEtsyIossScanState('1001');
  assert.equal(safeState.status, 'present');
  assert.equal(Object.prototype.hasOwnProperty.call(safeState, 'iossNumber'), false);
  const safeOrder = ledger.getOrder('etsy', '1001');
  const safeOrders = ledger.listOrders({ platform: 'etsy' });
  assert.equal(Object.prototype.hasOwnProperty.call(safeOrder, 'etsy_ioss_number'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(safeOrders[0], 'etsy_ioss_number'), false);
  assert.equal(JSON.stringify(safeOrder).includes(IOSS), false);
  assert.equal(JSON.stringify(safeOrders).includes(IOSS), false);
  assert.equal(JSON.stringify(ledger.getKanbanOrder('etsy', '1001')).includes(IOSS), false);
  assert.equal(ledger.getShippingOrder('etsy', '1001').iossNumber, IOSS);

  // A normal platform refresh can replace raw_json, but the first-class IOSS
  // columns remain authoritative for label workflows.
  catalogDb.getDb().prepare(`UPDATE order_ledger SET raw_json = ? WHERE platform = 'etsy' AND order_id = '1001'`)
    .run(JSON.stringify({ platform: 'etsy', customs: null, iossNumber: null }));
  assert.equal(ledger.getShippingOrder('etsy', '1001').iossNumber, IOSS);

  // Later browser/auth failures cannot erase a successfully committed value.
  ledger.setEtsyIossScanResult('1001', {
    status: 'error',
    checkedAt: now + 2,
    error: `lookup failed for ${IOSS}`,
  });
  assert.equal(ledger.getEtsyIossScanState('1001').status, 'present');
  assert.equal(ledger.getShippingOrder('etsy', '1001').iossNumber, IOSS);

  ledger.setEtsyIossScanResult('1002', {
    status: 'error',
    checkedAt: now + 3,
    error: `DOM changed near IOSS number: ${IOSS}`,
  });
  const errorState = ledger.getEtsyIossScanState('1002');
  assert.equal(errorState.status, 'error');
  assert.equal(errorState.lastError.includes(IOSS), false);

  assert.deepEqual(ledger.listPendingEtsyIossOrders({ limit: 10 }), []);
  assert.deepEqual(
    ledger.listPendingEtsyIossOrders({ limit: 10, retryBefore: now + 4 }).map(order => order.orderId),
    ['1002'],
  );

  console.log('etsy-ioss-ledger tests passed');
} finally {
  catalogDb.closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
}

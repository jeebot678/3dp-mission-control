/**
 * Mission Control Product Catalog Database
 * SQLite database for products, parts, and print files.
 *
 * Schema version is tracked in a `schema_version` pragma.
 * Tables are created on first run; migrations run automatically on version bumps.
 */

const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const DATA_DIR = process.env.PRINTGEEK_DATA_DIR || path.join(__dirname, 'data');
const DB_PATH = path.join(DATA_DIR, 'catalog.db');

// Current schema version — bump this when adding migrations
const SCHEMA_VERSION = 33;

let _db = null;

/**
 * Get or create the database connection (singleton).
 * Tables are created/migrated automatically on first call.
 */
function getDb() {
  if (_db) return _db;

  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }

  _db = new Database(DB_PATH);

  // Performance pragmas
  _db.pragma('journal_mode = WAL');
  _db.pragma('foreign_keys = ON');
  _db.pragma('busy_timeout = 5000');

  const currentVersion = _db.pragma('user_version', { simple: true });

  if (currentVersion < SCHEMA_VERSION) {
    migrate(_db, currentVersion);
  }

  return _db;
}

/**
 * Run schema migrations from currentVersion up to SCHEMA_VERSION.
 */
function migrate(db, fromVersion) {
  db.transaction(() => {
    if (fromVersion < 1) {
      migrateV1(db);
    }
    if (fromVersion < 2) migrateV2(db);
    if (fromVersion < 3) migrateV3(db);
    if (fromVersion < 4) migrateV4(db);
    if (fromVersion < 5) migrateV5(db);
    if (fromVersion < 6) migrateV6(db);
    if (fromVersion < 7) migrateV7(db);
    if (fromVersion < 8) migrateV8(db);
    if (fromVersion < 9) migrateV9(db);
    if (fromVersion < 10) migrateV10(db);
    if (fromVersion < 11) migrateV11(db);
    if (fromVersion < 12) migrateV12(db);
    if (fromVersion < 13) migrateV13(db);
    if (fromVersion < 14) migrateV14(db);
    if (fromVersion < 15) migrateV15(db);
    if (fromVersion < 16) migrateV16(db);
    if (fromVersion < 17) migrateV17(db);
    if (fromVersion < 18) migrateV18(db);
    if (fromVersion < 19) migrateV19(db);
    if (fromVersion < 20) migrateV20(db);
    if (fromVersion < 21) migrateV21(db);
    if (fromVersion < 22) migrateV22(db);
    if (fromVersion < 23) migrateV23(db);
    if (fromVersion < 24) migrateV24(db);
    if (fromVersion < 25) migrateV25(db);
    if (fromVersion < 26) migrateV26(db);
    if (fromVersion < 27) migrateV27(db);
    if (fromVersion < 28) migrateV28(db);
    if (fromVersion < 29) migrateV29(db);
    if (fromVersion < 30) migrateV30(db);
    if (fromVersion < 31) migrateV31(db);
    if (fromVersion < 32) migrateV32(db);
    if (fromVersion < 33) migrateV33(db);

    db.pragma(`user_version = ${SCHEMA_VERSION}`);
  })();
}

/**
 * V1 — Initial schema
 */
function migrateV1(db) {
  // Products: each sellable item with a unique SKU
  db.exec(`
    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sku TEXT UNIQUE,
      name TEXT NOT NULL,
      game TEXT NOT NULL DEFAULT 'other',
      variant1 TEXT,
      variant2 TEXT,
      author TEXT,
      file_path TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // Parts: individual printable components
  db.exec(`
    CREATE TABLE IF NOT EXISTS parts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      part_id TEXT,
      name TEXT NOT NULL,
      product_id INTEGER REFERENCES products(id),
      material TEXT NOT NULL DEFAULT 'PLA',
      color TEXT,
      file_path TEXT,
      notes TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // Product-parts junction: bill of materials for each product
  db.exec(`
    CREATE TABLE IF NOT EXISTS product_parts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      part_id INTEGER NOT NULL REFERENCES parts(id) ON DELETE CASCADE,
      quantity INTEGER NOT NULL DEFAULT 1,
      notes TEXT,
      UNIQUE(product_id, part_id)
    )
  `);

  // Parts list: master inventory of all components used in production
  db.exec(`
    CREATE TABLE IF NOT EXISTS parts_list (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT '3d_filament',
      brand TEXT,
      color TEXT,
      hex TEXT,
      material TEXT,
      notes TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // Indexes for common queries
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_products_sku ON products(sku);
    CREATE INDEX IF NOT EXISTS idx_products_game ON products(game);
    CREATE INDEX IF NOT EXISTS idx_product_parts_product ON product_parts(product_id);
    CREATE INDEX IF NOT EXISTS idx_product_parts_part ON product_parts(part_id);
  `);
}

/**
 * V2 — Add merchant_id to parts_list
 */
function migrateV2(db) {
  db.exec(`ALTER TABLE parts_list ADD COLUMN merchant_id TEXT`);
}

/**
 * V3 — Add scale to products
 */
function migrateV3(db) {
  db.exec(`ALTER TABLE products ADD COLUMN scale INTEGER`);
}

/**
 * V4 — Add price_per_unit to parts_list
 *
 * Unit definition is intentionally loose — for filament rows one unit is
 * the whole spool (e.g. $/kg); for screws/magnets it's per-piece. The cost
 * engine reads this column to price out print jobs (grams of filament
 * consumed × price_per_unit / kg).
 */
function migrateV4(db) {
  db.exec(`ALTER TABLE parts_list ADD COLUMN price_per_unit REAL`);
}

/**
 * V5 — Business telemetry: print_jobs_log + printer_state_log.
 *
 * print_jobs_log: one row per plate sent through our interface. Captures
 * total weight, per-filament weight + resolved cost (snapshotted at send
 * time so later price changes don't retroactively re-value old jobs), and
 * the outcome once the tracker resolves the job.
 *
 * printer_state_log: open/closed intervals for each printer state (printing,
 * idle, offline, failed). An open interval has ended_at = NULL; the next
 * transition closes it and opens a new one. Uptime % = SUM(printing durations)
 * over wall-clock window.
 */
function migrateV5(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS print_jobs_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tracker_job_id TEXT,
      printer_name TEXT NOT NULL,
      file_name TEXT,
      plate_number INTEGER,
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      outcome TEXT NOT NULL DEFAULT 'pending',
      total_weight_g REAL,
      total_cost REAL,
      filaments_json TEXT,
      order_id TEXT,
      item_index INTEGER,
      via TEXT
    )
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_print_jobs_log_started_at ON print_jobs_log(started_at);
    CREATE INDEX IF NOT EXISTS idx_print_jobs_log_printer ON print_jobs_log(printer_name);
    CREATE INDEX IF NOT EXISTS idx_print_jobs_log_tracker ON print_jobs_log(tracker_job_id);
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS printer_state_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      printer_name TEXT NOT NULL,
      state TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      ended_at INTEGER
    )
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_printer_state_log_printer ON printer_state_log(printer_name);
    CREATE INDEX IF NOT EXISTS idx_printer_state_log_started_at ON printer_state_log(started_at);
    CREATE INDEX IF NOT EXISTS idx_printer_state_log_open ON printer_state_log(printer_name, ended_at);
  `);
}

/**
 * V6 — Order ledger for analytics + payouts.
 *
 * order_ledger: authoritative snapshot of every order we've ever observed,
 * keyed by (platform, order_id). Rows are inserted the first time we see an
 * order and updated thereafter; shipped_at flips from NULL to a timestamp
 * when we detect the placed→shipped transition (which is why the ledger has
 * to exist — upstream APIs drop completed orders out of "open" queries, so
 * without local persistence the transition is unobservable).
 *
 * order_items: one row per line item, captured once at first-seen and frozen.
 * credit (defaults to 'Unassigned') is the employee getting paid for the item.
 * estimated_print_cost_cents is filled lazily by the cost engine; NULL with
 * a cost_skip_reason means "we tried but couldn't compute it".
 *
 * Money is stored in integer cents to avoid float drift.
 */
function migrateV6(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS order_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      platform TEXT NOT NULL,
      order_id TEXT NOT NULL,
      customer_name TEXT,
      placed_at INTEGER NOT NULL,
      shipped_at INTEGER,
      tracking_number TEXT,
      subtotal_cents INTEGER,
      shipping_charged_cents INTEGER,
      tax_cents INTEGER,
      discount_cents INTEGER,
      total_cents INTEGER,
      currency TEXT NOT NULL DEFAULT 'USD',
      shipping_cost_cents INTEGER,
      shipping_cost_source TEXT,
      shipping_cost_resolved_at INTEGER,
      raw_json TEXT,
      first_seen_at INTEGER NOT NULL,
      last_polled_at INTEGER NOT NULL,
      UNIQUE(platform, order_id)
    )
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_order_ledger_placed_at ON order_ledger(placed_at);
    CREATE INDEX IF NOT EXISTS idx_order_ledger_shipped_at ON order_ledger(shipped_at);
    CREATE INDEX IF NOT EXISTS idx_order_ledger_platform_shipped ON order_ledger(platform, shipped_at);
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_row_id INTEGER NOT NULL REFERENCES order_ledger(id) ON DELETE CASCADE,
      line_index INTEGER NOT NULL,
      sku TEXT,
      title TEXT,
      quantity INTEGER NOT NULL DEFAULT 1,
      unit_price_cents INTEGER,
      line_subtotal_cents INTEGER,
      variations_json TEXT,
      credit TEXT NOT NULL DEFAULT 'Unassigned',
      product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
      estimated_print_cost_cents INTEGER,
      estimated_print_cost_computed_at INTEGER,
      cost_skip_reason TEXT,
      UNIQUE(order_row_id, line_index)
    )
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_row_id);
    CREATE INDEX IF NOT EXISTS idx_order_items_credit ON order_items(credit);
    CREATE INDEX IF NOT EXISTS idx_order_items_sku ON order_items(sku);
    CREATE INDEX IF NOT EXISTS idx_order_items_product ON order_items(product_id);
  `);
}

/**
 * V7 — Manual edit / delete support for order_ledger.
 *
 * deleted_at: soft-delete tombstone. Analytics/payouts queries filter this
 * out; the sync upsert skips re-inserting tombstoned orders, so a deletion
 * actually sticks even when the upstream API keeps returning the order.
 *
 * manually_edited_at: set the moment the user saves an edit. The sync
 * upsert then leaves the row's mutable fields alone (only bumps
 * last_polled_at) so manual changes aren't clobbered on the next 5-min
 * poll.
 */
function migrateV7(db) {
  db.exec(`ALTER TABLE order_ledger ADD COLUMN deleted_at INTEGER`);
  db.exec(`ALTER TABLE order_ledger ADD COLUMN manually_edited_at INTEGER`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_order_ledger_deleted_at ON order_ledger(deleted_at)`);
}

/**
 * V8 — Persistent product-cost cache.
 *
 * cache_key is a fingerprint built from (sku, file_path, bed_type, BOM hash)
 * so a stale row is spotted by equality check rather than a TTL; a drift
 * in any input automatically invalidates. TTL still applies at the JS layer
 * to cope with parts_list price edits that aren't in the fingerprint.
 *
 * Keyed by product_id alone (not (product_id, bed_type)) — one active cache
 * row per product. Requests with a different bed_type overwrite the row.
 * plates_used / unmet are stored as JSON blobs for easy round-tripping.
 */
function migrateV8(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS product_cost_cache (
      product_id INTEGER PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
      cache_key TEXT NOT NULL,
      cost REAL,
      grams REAL,
      plates_used TEXT,
      unmet TEXT,
      bom_size INTEGER,
      file_name TEXT,
      source TEXT,
      bed_type TEXT,
      computed_at INTEGER NOT NULL
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_product_cost_cache_computed_at ON product_cost_cache(computed_at)`);
}

/**
 * V9 — Extend parts for non-printed BOM items.
 *
 * category: '3d_filament' for printed parts (legacy default), 'sticker',
 *   'hardware', etc. for items that come from parts_list. Lets the BOM UI
 *   tell the user what kind of thing each entry is.
 *
 * parts_list_id: when set, this parts row originated from a parts_list
 *   entry (e.g. a sticker or screw added to a BOM). Used to dedupe so
 *   adding the same sticker to a second product reuses the parts row
 *   rather than making a copy.
 *
 * Existing parts are all 3D-printed objects, so the default keeps them
 * labeled "3d_filament" — matching parts_list's category vocabulary so a
 * single render path can style both origins.
 */
function migrateV9(db) {
  db.exec(`ALTER TABLE parts ADD COLUMN category TEXT NOT NULL DEFAULT '3d_filament'`);
  db.exec(`ALTER TABLE parts ADD COLUMN parts_list_id INTEGER REFERENCES parts_list(id) ON DELETE SET NULL`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_parts_parts_list_id ON parts(parts_list_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_parts_category ON parts(category)`);
}

/**
 * V10 — Drop NOT NULL on parts.material.
 *
 * Stickers and other non-printed items added to a BOM have no material.
 * The original schema assumed every part was printed filament (hence
 * `NOT NULL DEFAULT 'PLA'`). SQLite can't relax a NOT NULL constraint
 * in-place, so we rebuild the table: create parts_new without the
 * constraint, copy everything over, drop the original, rename.
 *
 * defer_foreign_keys = ON is required because product_parts.part_id
 * references parts(id) and dropping the table mid-transaction would
 * otherwise leave the FK dangling until the rename completes.
 */
function migrateV10(db) {
  db.pragma('defer_foreign_keys = ON');
  db.exec(`
    CREATE TABLE parts_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      part_id TEXT,
      name TEXT NOT NULL,
      product_id INTEGER REFERENCES products(id),
      material TEXT DEFAULT 'PLA',
      color TEXT,
      file_path TEXT,
      notes TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      category TEXT NOT NULL DEFAULT '3d_filament',
      parts_list_id INTEGER REFERENCES parts_list(id) ON DELETE SET NULL
    )
  `);
  db.exec(`
    INSERT INTO parts_new
      (id, part_id, name, product_id, material, color, file_path, notes, updated_at, category, parts_list_id)
    SELECT id, part_id, name, product_id, material, color, file_path, notes, updated_at, category, parts_list_id
    FROM parts
  `);
  db.exec(`DROP TABLE parts`);
  db.exec(`ALTER TABLE parts_new RENAME TO parts`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_parts_parts_list_id ON parts(parts_list_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_parts_category ON parts(category)`);
}

/**
 * V11 — STL thumbnail tracking.
 *
 * thumbnail_rendered_at: epoch ms when we last rendered a PNG for this part's
 * STL. NULL means no thumbnail yet (or file was manually deleted). The batch
 * renderer script skips parts whose PNG already exists on disk AND whose
 * timestamp is set, so partial runs can resume cleanly.
 *
 * Thumbnails live at data/thumbnails/<part_id>.png (NOT in Drive). Multi-coded
 * STLs produce one copy per part_id; the rendered PNG is identical across
 * them since the mesh is shared.
 */
function migrateV11(db) {
  db.exec(`ALTER TABLE parts ADD COLUMN thumbnail_rendered_at INTEGER`);
}

/**
 * V12 — parts_list.image_path for sticker/hardware thumbnails.
 *
 * Stickers aren't 3D-printed (no STL); their preview is the decal image
 * itself, stored somewhere in Drive (usually a product's Photos/ or
 * Photos/Assets/ folder). Storing the logical Drive path here lets the
 * sticker thumbnail batch find the source without hardcoding a mapping.
 *
 * For McMaster-Carr hardware this column will hold the CAD/STL path once
 * those files are uploaded to Drive, so the same batch can render them
 * with the STL pipeline.
 */
function migrateV12(db) {
  db.exec(`ALTER TABLE parts_list ADD COLUMN image_path TEXT`);
}

/**
 * V13 — Platform fees on order_ledger.
 *
 * platform_fees_cents: sum of fees we paid to the platform for the order
 * (Etsy: ledger entries with reference_type='receipt'; eBay: totalFeeAmount
 * from the Finances API). Ad-spend / promoted-listing fees are only included
 * when the platform attributes them to a specific receipt.
 *
 * net_cents: total_cents − platform_fees_cents − COALESCE(shipping_cost_cents, 0).
 * Materialized so queries don't recompute on every render. Stays NULL until a
 * fee fetch succeeds for the row; a NULL shipping_cost_cents is treated as $0
 * for the subtraction so the figure is available pre-Pirateship-scrape.
 *
 * fees_breakdown_json: per-fee-type rollup as a JSON object, e.g.
 *   { transaction: 95, shipping_transaction: 33, offsite_ads: 220 }   (Etsy)
 *   { INTERNATIONAL_FEE: 540, FINAL_VALUE_FEE: ...}                   (eBay)
 * Optional and only used for debugging / future per-fee UI.
 *
 * fees_resolved_at / fees_source: mirror the shipping_cost_* pair. `source`
 * is 'etsy_ledger', 'ebay_finances', or 'manual' (if ever edited by hand).
 */
function migrateV13(db) {
  db.exec(`ALTER TABLE order_ledger ADD COLUMN platform_fees_cents INTEGER`);
  db.exec(`ALTER TABLE order_ledger ADD COLUMN net_cents INTEGER`);
  db.exec(`ALTER TABLE order_ledger ADD COLUMN fees_breakdown_json TEXT`);
  db.exec(`ALTER TABLE order_ledger ADD COLUMN fees_resolved_at INTEGER`);
  db.exec(`ALTER TABLE order_ledger ADD COLUMN fees_source TEXT`);
}

/**
 * V14 — Inbox: cross-platform message threads scraped from Etsy + eBay
 * via the CDP-attached browser. Etsy/eBay don't expose messaging APIs,
 * so we persist every thread + message we observe.
 *
 * inbox_threads: one row per (platform, platform_thread_id). poll_tier
 * drives the adaptive scheduler — 'active' threads (open in UI or with
 * a recent inbound message) get fast cadence; 'cold' threads get rare
 * sweeps. The scheduler recomputes the tier on each poll.
 *
 * inbox_messages: one row per (thread, platform_message_id). For inbound
 * messages send_status is NULL. For outbound messages send_status walks
 * 'queued' → 'sending' → 'delivered' or 'failed'; the UI surfaces the
 * distinction so an operator can tell whether a reply actually landed
 * on the platform vs only persisted locally.
 *
 * inbox_auth_status: per-platform login health. When a scrape detects
 * a logged-out signal we flip status='failed' and stop polling/sending
 * for that platform until a human signs back in via the host browser.
 */
function migrateV14(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS inbox_threads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      platform TEXT NOT NULL,
      platform_thread_id TEXT NOT NULL,
      thread_url TEXT,
      participant_name TEXT,
      participant_handle TEXT,
      subject TEXT,
      last_message_at INTEGER,
      last_message_preview TEXT,
      last_message_direction TEXT,
      unread_count INTEGER NOT NULL DEFAULT 0,
      poll_tier TEXT NOT NULL DEFAULT 'idle',
      last_polled_at INTEGER,
      next_poll_at INTEGER,
      ui_focused_at INTEGER,
      created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
      UNIQUE(platform, platform_thread_id)
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_inbox_threads_next_poll ON inbox_threads(next_poll_at)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_inbox_threads_last_message ON inbox_threads(last_message_at DESC)`);

  db.exec(`
    CREATE TABLE IF NOT EXISTS inbox_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id INTEGER NOT NULL REFERENCES inbox_threads(id) ON DELETE CASCADE,
      platform_message_id TEXT,
      direction TEXT NOT NULL,
      author_name TEXT,
      body TEXT,
      sent_at INTEGER,
      send_status TEXT,
      send_error TEXT,
      send_attempted_at INTEGER,
      send_delivered_at INTEGER,
      created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
      UNIQUE(thread_id, platform_message_id)
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_inbox_messages_thread ON inbox_messages(thread_id, sent_at)`);

  db.exec(`
    CREATE TABLE IF NOT EXISTS inbox_auth_status (
      platform TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'unknown',
      checked_at INTEGER,
      failed_at INTEGER,
      error_message TEXT
    )
  `);

  // Seed a row per supported platform so the UI always has a status to read.
  const seed = db.prepare(`
    INSERT OR IGNORE INTO inbox_auth_status (platform, status) VALUES (?, 'unknown')
  `);
  seed.run('etsy');
  seed.run('ebay');
}

/**
 * V15 — design_jobs: freelance design listings.
 *
 * Root posts a brief (title, description, complexity, est. hours, optional
 * deadline). Collab users browse open jobs and claim one. Once claimed, the
 * job is hidden from other collabs but stays visible to admins and to the
 * claimer themselves. One open claim per collab is enforced at the API layer
 * (this table just stores the claim — see design-jobs.js for the rule).
 *
 * claimed_by_user_id / created_by_user_id are soft FKs to users.id (which
 * lives in users.db, a separate SQLite file). Cross-database FKs aren't a
 * thing in better-sqlite3, so we hydrate the username at query time via
 * usersDb.getUserById() and store integer IDs here.
 *
 * status is derived from claimed_by_user_id (NULL=open, non-NULL=claimed) but
 * stored explicitly so we can index/filter on it cheaply.
 */
function migrateV15(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS design_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      description TEXT,
      complexity TEXT,
      estimated_hours REAL,
      deadline_ms INTEGER,
      status TEXT NOT NULL DEFAULT 'open',
      claimed_by_user_id INTEGER,
      claimed_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      created_by_user_id INTEGER NOT NULL
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_design_jobs_status ON design_jobs(status)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_design_jobs_claimed_by ON design_jobs(claimed_by_user_id)`);
}

/**
 * V16 — design_jobs: sources + thumbnail.
 *
 * sources_json: JSON-encoded array of reference URLs the designer should
 * look at while working. Stored as text so the array shape is opaque to
 * SQL — render-time JSON.parse on read, JSON.stringify on write.
 *
 * thumbnail_filename: just the basename (e.g. "12.png") of an image at
 * data/thumbnails/jobs/. The static route /jobs-thumbnails/<filename>
 * resolves these. Filename includes the job ID + extension so a single
 * row only ever has one thumbnail (uploads overwrite by id).
 *
 * The original V15 columns complexity, estimated_hours, deadline_ms remain
 * in the schema but are no longer used by the JS code — the form was
 * scoped down to title/description/sources/thumbnail. Leaving them avoids
 * a table-rebuild migration; they sit as NULL going forward.
 */
function migrateV16(db) {
  db.exec(`ALTER TABLE design_jobs ADD COLUMN sources_json TEXT`);
  db.exec(`ALTER TABLE design_jobs ADD COLUMN thumbnail_filename TEXT`);
}

/**
 * V17 — design_jobs: dimensions, popularity, price range, file attachments.
 *
 * length_mm/width_mm/height_mm: physical bounding box of the printed product
 *   in millimeters (matches the rest of our 3D-printing toolchain). All three
 *   nullable; the form lets the user fill them when known.
 *
 * popularity_stars: 1–5 estimate from the poster of how well the product is
 *   expected to sell. Nullable. Constrained to 1..5 in the API layer.
 *
 * price_min_cents / price_max_cents: estimated retail range stored as integer
 *   cents to mirror the order_ledger money convention and avoid float drift.
 *
 * design_job_attachments: one row per file uploaded to a job. The actual file
 *   lives at data/job-attachments/<job_id>/<attachment_id>.<ext> — the row
 *   stores only the basename, original filename, and metadata. ON DELETE
 *   CASCADE means dropping a job tombstones its attachment rows; the disk
 *   files are cleaned up explicitly by design-jobs.remove().
 */
function migrateV17(db) {
  db.exec(`ALTER TABLE design_jobs ADD COLUMN length_mm REAL`);
  db.exec(`ALTER TABLE design_jobs ADD COLUMN width_mm REAL`);
  db.exec(`ALTER TABLE design_jobs ADD COLUMN height_mm REAL`);
  db.exec(`ALTER TABLE design_jobs ADD COLUMN popularity_stars INTEGER`);
  db.exec(`ALTER TABLE design_jobs ADD COLUMN price_min_cents INTEGER`);
  db.exec(`ALTER TABLE design_jobs ADD COLUMN price_max_cents INTEGER`);

  db.exec(`
    CREATE TABLE IF NOT EXISTS design_job_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id INTEGER NOT NULL REFERENCES design_jobs(id) ON DELETE CASCADE,
      filename TEXT NOT NULL,
      original_name TEXT NOT NULL,
      mime_type TEXT,
      size_bytes INTEGER,
      uploaded_at INTEGER NOT NULL
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_job_attachments_job ON design_job_attachments(job_id)`);
}

/**
 * V18 — Listings: catalog of unique listings keyed by Medusa product ID.
 *
 * Medusa is the source of truth for "what we sell." Each `listings` row is
 * one Medusa product (a logical listing); local `products` rows are its
 * variants and link via products.medusa_product_id. The Listings page
 * displays one row per `listings` entry, regardless of how many variants or
 * which platforms it's listed on.
 *
 * Cross-platform price/image data lives on `platform_listings` — we add the
 * relevant columns here so a single SELECT join can drive the UI without a
 * separate cache layer. last_synced_at lets the UI show staleness.
 */
function migrateV18(db) {
  // These import fields also predated the managed migration chain.
  const productColumns = new Set(db.pragma('table_info(products)').map(column => column.name));
  for (const name of ['thumbnail_url', 'medusa_product_id']) {
    if (!productColumns.has(name)) db.exec(`ALTER TABLE products ADD COLUMN ${name} TEXT`);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS listings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      medusa_product_id TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      handle TEXT,
      status TEXT,
      thumbnail_url TEXT,
      images_json TEXT,
      variants_json TEXT,
      price_min_cents INTEGER,
      price_max_cents INTEGER,
      currency TEXT,
      external_url TEXT,
      imported_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_listings_title ON listings(title)`);

  // Older deployments created this mapping table outside the migration chain.
  // Create its original empty schema here so a fresh installation can run V18.
  db.exec(`
    CREATE TABLE IF NOT EXISTS platform_listings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      platform TEXT NOT NULL,
      title_pattern TEXT NOT NULL,
      product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      listing_id TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // Per-platform pricing + image — populated by the import on each platform's
  // active-listings fetch. NULL means we haven't fetched yet.
  db.exec(`ALTER TABLE platform_listings ADD COLUMN price_cents INTEGER`);
  db.exec(`ALTER TABLE platform_listings ADD COLUMN currency TEXT`);
  db.exec(`ALTER TABLE platform_listings ADD COLUMN image_url TEXT`);
  db.exec(`ALTER TABLE platform_listings ADD COLUMN external_url TEXT`);
  db.exec(`ALTER TABLE platform_listings ADD COLUMN last_synced_at INTEGER`);
}

/**
 * V19 — design_jobs dimensions switch from millimeters to inches.
 *
 * The original V17 stored bounding-box dims as REAL millimeters. We're
 * switching to inches per the operator's preference. Adds three new columns
 * (length_in/width_in/height_in) and backfills them from the corresponding
 * _mm columns at 1 in = 25.4 mm. The _mm columns are kept in the schema as
 * dead storage — same surgical pattern V16 used for the dropped V15 fields.
 * They'll always read NULL on rows created from V19 onward and never be
 * referenced by JS again.
 */
function migrateV19(db) {
  db.exec(`ALTER TABLE design_jobs ADD COLUMN length_in REAL`);
  db.exec(`ALTER TABLE design_jobs ADD COLUMN width_in REAL`);
  db.exec(`ALTER TABLE design_jobs ADD COLUMN height_in REAL`);
  db.exec(`
    UPDATE design_jobs SET
      length_in = CASE WHEN length_mm IS NOT NULL THEN length_mm / 25.4 ELSE NULL END,
      width_in  = CASE WHEN width_mm  IS NOT NULL THEN width_mm  / 25.4 ELSE NULL END,
      height_in = CASE WHEN height_mm IS NOT NULL THEN height_mm / 25.4 ELSE NULL END
  `);
}

/**
 * V20 — royalty_contracts: signed designer royalty agreements.
 *
 * One row per (designer, job) signed agreement. The terms are snapshotted
 * into terms_json at signing so changing contract-terms.js later doesn't
 * retroactively alter anyone's existing deal — each contract row is the
 * immutable legal artifact.
 *
 * job_id     : the design_jobs row the designer claimed at signing time.
 * product_id : nullable — set when a product is later created from the job.
 *              The royalty calculator uses this link to find the contract
 *              for a shipped product.
 * signed_name + signed_at : the designer's typed full name and signing
 *              timestamp (their electronic signature).
 * terms_json : JSON-stringified snapshot of the CURRENT_TEMPLATE at signing.
 *              The royalty calc reads .schedule out of this to value sales.
 * term_start_at : when the schedule clock starts. NULL until the linked
 *              product is first listed online; at that moment it gets
 *              stamped with the listing date and royalties begin to accrue.
 * status     : 'active' (default) | 'terminated' | 'bought_out'.
 *              Terminated/bought-out contracts stop accruing royalties.
 *
 * designer_user_id is a soft FK to users.id (which lives in users.db, a
 * separate SQLite file) — same cross-database pattern V15's design_jobs uses.
 */
function migrateV20(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS royalty_contracts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      designer_user_id INTEGER NOT NULL,
      job_id INTEGER REFERENCES design_jobs(id) ON DELETE SET NULL,
      product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
      template_version INTEGER NOT NULL,
      terms_json TEXT NOT NULL,
      signed_name TEXT NOT NULL,
      signed_at INTEGER NOT NULL,
      term_start_at INTEGER,
      status TEXT NOT NULL DEFAULT 'active',
      terminated_at INTEGER,
      termination_reason TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_royalty_contracts_designer ON royalty_contracts(designer_user_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_royalty_contracts_job ON royalty_contracts(job_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_royalty_contracts_product ON royalty_contracts(product_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_royalty_contracts_status ON royalty_contracts(status)`);
}

/**
 * V21 — design_jobs: difficulty rating.
 *
 * 1–5 estimate from the poster of how complex/involved the job is. Mirrors
 * popularity_stars but represents complexity rather than expected sellability.
 * Stored as INTEGER; NULL when unset.
 */
function migrateV21(db) {
  db.exec(`ALTER TABLE design_jobs ADD COLUMN difficulty_stars INTEGER`);
}

/**
 * V22 — qb_transaction_tags: manual sub-classification of QuickBooks
 * transactions.
 *
 * QB's account categories are coarse (e.g. "Freight" lumps all shipping
 * costs). Tags let the operator pin a more specific label per transaction
 * — "shipping labels", "boxes", "packing peanuts", etc. — without changing
 * the QB chart of accounts.
 *
 * Keyed by (txn_type, txn_id) — the tuple QB uses to uniquely identify a
 * transaction across types. Both come from the TransactionList report.
 */
function migrateV22(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS qb_transaction_tags (
      txn_type TEXT NOT NULL,
      txn_id TEXT NOT NULL,
      tag TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (txn_type, txn_id)
    )
  `);
}

/**
 * V23 — Inline product cost on the products row.
 *
 * Replaces the separate `product_cost_cache` table with columns on `products`
 * itself so the cost lives alongside the rest of the row. Removes the
 * "delete on retrieval failure" / cascade-on-product-delete failure modes
 * that wiped costs unexpectedly.
 *
 * Backfills from product_cost_cache (one row per product), then drops the
 * old table. Any subsequent successful recompute UPDATEs the row in place;
 * a failed recompute leaves the previous value untouched.
 *
 * cost_cache_key is the same fingerprint string the old cache table used
 * (sku|file_path|bed_type|bom_hash). Mismatch on read means the inputs
 * drifted; the UI shows "Calc" but the stale cost stays on disk as a
 * last-known-good fallback.
 */
function migrateV23(db) {
  db.exec(`ALTER TABLE products ADD COLUMN cost REAL`);
  db.exec(`ALTER TABLE products ADD COLUMN cost_grams REAL`);
  db.exec(`ALTER TABLE products ADD COLUMN cost_plates_used TEXT`);
  db.exec(`ALTER TABLE products ADD COLUMN cost_unmet TEXT`);
  db.exec(`ALTER TABLE products ADD COLUMN cost_bom_size INTEGER`);
  db.exec(`ALTER TABLE products ADD COLUMN cost_file_name TEXT`);
  db.exec(`ALTER TABLE products ADD COLUMN cost_source TEXT`);
  db.exec(`ALTER TABLE products ADD COLUMN cost_bed_type TEXT`);
  db.exec(`ALTER TABLE products ADD COLUMN cost_cache_key TEXT`);
  db.exec(`ALTER TABLE products ADD COLUMN cost_computed_at INTEGER`);

  // Backfill from the old cache table if it exists.
  const hasOld = db.prepare(`
    SELECT name FROM sqlite_master WHERE type='table' AND name='product_cost_cache'
  `).get();
  if (hasOld) {
    db.exec(`
      UPDATE products SET
        cost              = (SELECT cost              FROM product_cost_cache WHERE product_id = products.id),
        cost_grams        = (SELECT grams             FROM product_cost_cache WHERE product_id = products.id),
        cost_plates_used  = (SELECT plates_used       FROM product_cost_cache WHERE product_id = products.id),
        cost_unmet        = (SELECT unmet             FROM product_cost_cache WHERE product_id = products.id),
        cost_bom_size     = (SELECT bom_size          FROM product_cost_cache WHERE product_id = products.id),
        cost_file_name    = (SELECT file_name         FROM product_cost_cache WHERE product_id = products.id),
        cost_source       = (SELECT source            FROM product_cost_cache WHERE product_id = products.id),
        cost_bed_type     = (SELECT bed_type          FROM product_cost_cache WHERE product_id = products.id),
        cost_cache_key    = (SELECT cache_key         FROM product_cost_cache WHERE product_id = products.id),
        cost_computed_at  = (SELECT computed_at       FROM product_cost_cache WHERE product_id = products.id)
      WHERE id IN (SELECT product_id FROM product_cost_cache)
    `);
    db.exec(`DROP TABLE product_cost_cache`);
  }
}

/**
 * V24 — Default products.scale to 100.
 *
 * Most products without a scale tier should be treated as 100% (the base
 * size) rather than NULL. This migration:
 *   1. Backfills every existing NULL scale to 100.
 *   2. Rebuilds the products table so the column carries DEFAULT 100, so
 *      future inserts that don't specify a scale (Medusa import path,
 *      placeholder rows from listings sync, etc.) start at 100 instead of
 *      NULL. SQLite can't change a column default in place, so we use the
 *      same table-rebuild trick migrateV10 used for parts.
 */
function migrateV24(db) {
  db.exec(`UPDATE products SET scale = 100 WHERE scale IS NULL`);

  db.pragma('defer_foreign_keys = ON');
  db.exec(`
    CREATE TABLE products_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sku TEXT UNIQUE,
      name TEXT NOT NULL,
      game TEXT NOT NULL DEFAULT 'other',
      variant1 TEXT,
      variant2 TEXT,
      author TEXT,
      file_path TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      scale INTEGER DEFAULT 100,
      thumbnail_url TEXT,
      medusa_product_id TEXT,
      cost REAL,
      cost_grams REAL,
      cost_plates_used TEXT,
      cost_unmet TEXT,
      cost_bom_size INTEGER,
      cost_file_name TEXT,
      cost_source TEXT,
      cost_bed_type TEXT,
      cost_cache_key TEXT,
      cost_computed_at INTEGER
    )
  `);
  db.exec(`
    INSERT INTO products_new (
      id, sku, name, game, variant1, variant2, author, file_path, updated_at,
      scale, thumbnail_url, medusa_product_id,
      cost, cost_grams, cost_plates_used, cost_unmet, cost_bom_size,
      cost_file_name, cost_source, cost_bed_type, cost_cache_key, cost_computed_at
    )
    SELECT
      id, sku, name, game, variant1, variant2, author, file_path, updated_at,
      scale, thumbnail_url, medusa_product_id,
      cost, cost_grams, cost_plates_used, cost_unmet, cost_bom_size,
      cost_file_name, cost_source, cost_bed_type, cost_cache_key, cost_computed_at
    FROM products
  `);
  db.exec(`DROP TABLE products`);
  db.exec(`ALTER TABLE products_new RENAME TO products`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_products_sku ON products(sku)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_products_game ON products(game)`);
}

/**
 * V25 — Make order_ledger + order_items the source of truth.
 *
 * Adds the columns the rich-ledger plan requires so analytics, kanban, and
 * customer queries can stop reaching back into raw_json (or, for the kanban,
 * into state.json). Going forward every sync writes these directly. A later
 * phase backfills existing rows from the platform single-order endpoints
 * and purges rows that can't be made complete.
 *
 * order_ledger:
 *   • Identity / navigation: platform_order_number, platform_url
 *   • Lifecycle timestamps: paid_at, delivered_at, cancelled_at, refunded_at,
 *     ship_by_at, updated_at, raw_payload_refreshed_at
 *   • Normalized status: status (open|in_progress|shipped|delivered|cancelled|refunded),
 *     platform_status_raw
 *   • Customer: customer_id, customer_first_name, customer_last_name,
 *     customer_email, customer_phone, ship_to_name
 *   • Address (queryable, indexed): ship_addr_line1, ship_addr_line2, ship_city,
 *     ship_state, ship_postal_code, ship_country, ship_country_iso2
 *   • Fulfillment: carrier, shipping_method, package_size
 *   • Buyer-facing: gift_message, buyer_note
 *   • Kanban (absorbed from state.json in Phase 3): board_status, starred
 *   • Frozen money: cogs_cents, cogs_resolved_at — set once at ingest from
 *     products.cost so analytics doesn't live-join a moving target.
 *
 * order_items:
 *   • platform_line_id, platform_listing_id, listing_id (soft FK to listings)
 *   • Allocated money: line_discount_cents, line_tax_cents, line_fees_cents,
 *     line_shipping_alloc_cents
 *   • Frozen cogs: line_cogs_cents
 *   • Per-item kanban: print_status, printed_at, print_job_log_id,
 *     parts_progress_json
 *
 * SQLite ALTER ADD COLUMN can't add a REFERENCES clause, so listing_id and
 * print_job_log_id are soft FKs (validated at write time, not enforced).
 */
function migrateV25(db) {
  const orderLedgerColumns = [
    'platform_order_number TEXT',
    'platform_url TEXT',
    'paid_at INTEGER',
    'delivered_at INTEGER',
    'cancelled_at INTEGER',
    'refunded_at INTEGER',
    'ship_by_at INTEGER',
    'updated_at INTEGER',
    'raw_payload_refreshed_at INTEGER',
    'status TEXT',
    'platform_status_raw TEXT',
    'customer_id TEXT',
    'customer_first_name TEXT',
    'customer_last_name TEXT',
    'customer_email TEXT',
    'customer_phone TEXT',
    'ship_to_name TEXT',
    'ship_addr_line1 TEXT',
    'ship_addr_line2 TEXT',
    'ship_city TEXT',
    'ship_state TEXT',
    'ship_postal_code TEXT',
    'ship_country TEXT',
    'ship_country_iso2 TEXT',
    'carrier TEXT',
    'shipping_method TEXT',
    'package_size TEXT',
    'gift_message TEXT',
    'buyer_note TEXT',
    'board_status TEXT',
    'starred INTEGER',
    'cogs_cents INTEGER',
    'cogs_resolved_at INTEGER',
  ];
  for (const col of orderLedgerColumns) {
    db.exec(`ALTER TABLE order_ledger ADD COLUMN ${col}`);
  }

  const orderItemColumns = [
    'platform_line_id TEXT',
    'platform_listing_id TEXT',
    'listing_id INTEGER',
    'line_discount_cents INTEGER',
    'line_tax_cents INTEGER',
    'line_fees_cents INTEGER',
    'line_shipping_alloc_cents INTEGER',
    'line_cogs_cents INTEGER',
    'print_status TEXT',
    'printed_at INTEGER',
    'print_job_log_id INTEGER',
    'parts_progress_json TEXT',
  ];
  for (const col of orderItemColumns) {
    db.exec(`ALTER TABLE order_items ADD COLUMN ${col}`);
  }

  // Indexes for the most common analytics filters.
  db.exec('CREATE INDEX IF NOT EXISTS idx_order_ledger_status ON order_ledger(status)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_order_ledger_board_status ON order_ledger(board_status)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_order_ledger_customer_email ON order_ledger(customer_email)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_order_ledger_ship_country_iso2 ON order_ledger(ship_country_iso2)');
}

/**
 * V26 — kv_store for the non-order leftovers in state.json.
 *
 * As Phase 3 retires state.json's role as the kanban store, the small
 * scattered fields it also holds (lastSync timestamps, future notification
 * flags, persisted UI prefs) need a home. A simple key/value table is
 * better than a rigid schema for these — they're heterogeneous, written
 * one-at-a-time, and not joined against anything.
 *
 * Values are JSON-encoded text so a key can hold a string, number, object,
 * or array transparently. Callers are expected to JSON.parse on read.
 *
 * Conventions:
 *   • Key namespace with dots: "sync.orders.last_at", "sync.inventory.last_at",
 *     "kanban.print_jobs", "ui.notifications.dismissed_until", etc.
 *   • updated_at is wall-clock ms since epoch — not used for cache invalidation
 *     today, but useful for forensic debugging.
 */
function migrateV26(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS kv_store (
      k TEXT PRIMARY KEY,
      v TEXT,
      updated_at INTEGER NOT NULL
    )
  `);
}

/**
 * V27 — Local QuickBooks ledger.
 *
 * Mirrors the QB data the accounting page needs so it can render entirely
 * from local SQLite. The page never hits QB directly; it reads from these
 * tables. The "Sync with QuickBooks" button refreshes the rows from the
 * QB API, and if QB is unreachable the page keeps showing whatever was
 * last synced.
 *
 * Tables:
 *   • qb_accounts — chart of accounts (one row per QB Account.Id we care
 *     about). Refreshed wholesale each sync since QB doesn't expose a cheap
 *     change-only feed for accounts.
 *
 *   • qb_transactions — per-account transaction rows from the QB
 *     TransactionList report, one row per (txn_type, txn_id, account_id).
 *     account_id is part of the key because the same Transfer/JournalEntry
 *     can appear under both legs (e.g. checking + credit card) with opposite
 *     signs, and we want to keep both sides.
 *
 *   • qb_pnl_snapshots — full P&L response keyed by (period_from, period_to).
 *     Stored as JSON because P&L's normalized shape is a tree of sections
 *     and totals that's awkward to flatten without losing fidelity.
 *
 *   • qb_owner_draws_snapshots — owner-draws net keyed by period.
 *
 *   • qb_sync_state — singleton row tracking the last sync attempt across
 *     all slices, plus the per-slice status JSON so the UI can show
 *     "Transactions: ok, P&L: failed (auth expired)" without re-querying.
 *
 * The existing qb_transaction_tags table is unchanged — it's joined onto
 * qb_transactions at read time as it always has been.
 */
function migrateV27(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS qb_accounts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      subtype TEXT,
      currency TEXT,
      current_balance REAL DEFAULT 0,
      active INTEGER DEFAULT 1,
      fetched_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS qb_transactions (
      txn_type TEXT NOT NULL,
      txn_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      date TEXT NOT NULL,
      amount REAL NOT NULL,
      doc_num TEXT,
      name TEXT,
      memo TEXT,
      split_account TEXT,
      categories_json TEXT,
      account_name TEXT,
      account_type TEXT,
      raw_json TEXT,
      fetched_at INTEGER NOT NULL,
      PRIMARY KEY (txn_type, txn_id, account_id)
    );

    CREATE INDEX IF NOT EXISTS qb_transactions_account_date
      ON qb_transactions(account_id, date);
    CREATE INDEX IF NOT EXISTS qb_transactions_date
      ON qb_transactions(date);

    CREATE TABLE IF NOT EXISTS qb_pnl_snapshots (
      period_from TEXT NOT NULL,
      period_to TEXT NOT NULL,
      data_json TEXT NOT NULL,
      fetched_at INTEGER NOT NULL,
      PRIMARY KEY (period_from, period_to)
    );

    CREATE TABLE IF NOT EXISTS qb_owner_draws_snapshots (
      period_from TEXT NOT NULL,
      period_to TEXT NOT NULL,
      data_json TEXT NOT NULL,
      fetched_at INTEGER NOT NULL,
      PRIMARY KEY (period_from, period_to)
    );

    CREATE TABLE IF NOT EXISTS qb_sync_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      last_sync_at INTEGER,
      last_status TEXT,
      slices_json TEXT
    );
  `);
}

// ---------------------------------------------------------------------------
// Query helpers
// ---------------------------------------------------------------------------

/** Get all products */
function getAllProducts() {
  const db = getDb();
  return db.prepare('SELECT * FROM products ORDER BY game, name').all();
}

/** Get a product by SKU */
function getProductBySku(sku) {
  const db = getDb();
  return db.prepare('SELECT * FROM products WHERE sku = ?').get(sku);
}

/** Get all products that share a file_path (used to resolve "pick N" container
 * SKUs against the catalog of tiles/variants they draw from). */
function getProductsByFilePath(filePath) {
  const db = getDb();
  return db.prepare('SELECT * FROM products WHERE file_path = ?').all(filePath);
}

/** Get a product by ID */
function getProductById(id) {
  const db = getDb();
  return db.prepare('SELECT * FROM products WHERE id = ?').get(id);
}

/** Reverse lookup: for a set of part_id codes, return the products each belongs to.
 * Returns { [part_id]: [{id, name, sku}] }. Parts not referenced by any BOM
 * are omitted from the map — caller can render them under a fallback group.
 */
function getProductsForPartIds(partCodes) {
  if (!Array.isArray(partCodes) || partCodes.length === 0) return {};
  const db = getDb();
  const placeholders = partCodes.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT p.part_id AS part_code, pr.id AS product_id, pr.name AS product_name, pr.sku AS product_sku
    FROM parts p
    JOIN product_parts pp ON pp.part_id = p.id
    JOIN products pr ON pr.id = pp.product_id
    WHERE p.part_id IN (${placeholders})
    ORDER BY pr.name
  `).all(...partCodes);
  const map = {};
  for (const r of rows) {
    if (!map[r.part_code]) map[r.part_code] = [];
    map[r.part_code].push({ id: r.product_id, name: r.product_name, sku: r.product_sku });
  }
  return map;
}

/** Get the component products of a bundle, joined with the products row so
 *  the caller has everything it needs (sku, name, variant, file_path) in one
 *  pass. Returns [] when the product isn't a bundle. Quantity is per-bundle,
 *  i.e. how many of this component the bundle ships with.
 *
 *  Ordering follows insertion (id ASC) so the print modal renders components
 *  in the same order they were defined in the migration — feels natural to
 *  the operator reading down the storefront variant.
 */
function getBundleComponents(bundleProductId) {
  const db = getDb();
  // product_bundles is created by scripts/migrate-add-bundles.js; if it
  // doesn't exist yet (fresh checkout, no bundles), no-op rather than throw.
  const hasTable = db.prepare(`
    SELECT 1 FROM sqlite_master WHERE type='table' AND name='product_bundles'
  `).get();
  if (!hasTable) return [];
  return db.prepare(`
    SELECT
      pb.component_product_id  AS id,
      pb.quantity              AS quantity,
      p.sku, p.name, p.game, p.variant1, p.variant2, p.file_path,
      p.thumbnail_url, p.scale
    FROM product_bundles pb
    JOIN products p ON p.id = pb.component_product_id
    WHERE pb.bundle_product_id = ?
    ORDER BY pb.rowid ASC
  `).all(bundleProductId);
}

/** Get all parts for a product (bill of materials) */
function getPartsForProduct(productId) {
  const db = getDb();
  return db.prepare(`
    SELECT p.*, pp.quantity, pp.notes as assembly_notes, pp.default_plate
    FROM parts p
    JOIN product_parts pp ON pp.part_id = p.id
    WHERE pp.product_id = ?
    ORDER BY p.name
  `).all(productId);
}

// Set (or clear) the default plate number for a (product, part) pair.
// plateNumber === null clears the default.
function setDefaultPlate(productId, partId, plateNumber) {
  const db = getDb();
  // partId is parts.part_id (text code); resolve to parts.id
  let partRowId = partId;
  if (typeof partId === 'string') {
    const row = db.prepare('SELECT id FROM parts WHERE part_id = ?').get(partId);
    if (!row) throw new Error(`Part not found: ${partId}`);
    partRowId = row.id;
  }
  const stmt = db.prepare(`
    UPDATE product_parts SET default_plate = ? WHERE product_id = ? AND part_id = ?
  `);
  const res = stmt.run(plateNumber, productId, partRowId);
  return { updated: res.changes };
}

/**
 * Get the full bill of materials for a product: parts with file paths.
 * Returns { product, parts: [...] }
 */
function getProductBOM(productId) {
  const db = getDb();
  const product = db.prepare('SELECT * FROM products WHERE id = ?').get(productId);
  if (!product) return null;
  const parts = getPartsForProduct(productId);
  return { product, parts };
}

/**
 * Add a parts_list row to a product's BOM.
 *
 * parts_list holds non-printed inventory (stickers, hardware) alongside
 * filament stock. To keep the product_parts join shape simple we keep
 * `parts` as the single BOM target — so a parts_list row gets mirrored
 * as a `parts` row on first use (tracked via parts.parts_list_id so
 * the second product to use the same sticker reuses the existing parts
 * row instead of duplicating).
 *
 * Returns { inserted, productPartId, partsId, reusedPart }.
 */
function addPartsListToBom(productId, partsListId, quantity = 1, notes = null) {
  const db = getDb();
  const src = db.prepare('SELECT * FROM parts_list WHERE id = ?').get(partsListId);
  if (!src) throw new Error(`parts_list id ${partsListId} not found`);

  const tx = db.transaction(() => {
    // Reuse an existing parts row for this parts_list item if one exists.
    let partsRow = db.prepare('SELECT * FROM parts WHERE parts_list_id = ?').get(partsListId);
    let reused = !!partsRow;
    if (!partsRow) {
      const ins = db.prepare(`
        INSERT INTO parts (name, material, color, category, parts_list_id)
        VALUES (@name, @material, @color, @category, @parts_list_id)
      `).run({
        name: src.name,
        material: src.material || null,
        color: src.color || null,
        category: src.category || 'hardware',
        parts_list_id: partsListId,
      });
      partsRow = { id: ins.lastInsertRowid };
    }

    // Upsert the product_parts join row — if it already exists, bump quantity.
    const existing = db.prepare(
      'SELECT id, quantity FROM product_parts WHERE product_id = ? AND part_id = ?'
    ).get(productId, partsRow.id);
    if (existing) {
      db.prepare('UPDATE product_parts SET quantity = ? WHERE id = ?')
        .run((existing.quantity || 0) + quantity, existing.id);
      return { inserted: false, productPartId: existing.id, partsId: partsRow.id, reusedPart: reused };
    }
    const ins = db.prepare(`
      INSERT INTO product_parts (product_id, part_id, quantity, notes)
      VALUES (?, ?, ?, ?)
    `).run(productId, partsRow.id, quantity, notes);
    return { inserted: true, productPartId: ins.lastInsertRowid, partsId: partsRow.id, reusedPart: reused };
  });
  return tx();
}

/** Look up parts by their part_id codes (returns rows for those that exist). */
function getPartsByCodes(codes) {
  if (!codes || codes.length === 0) return [];
  const db = getDb();
  const placeholders = codes.map(() => '?').join(',');
  return db.prepare(`SELECT * FROM parts WHERE part_id IN (${placeholders})`).all(...codes);
}

/** Get catalog stats */
function getCatalogStats() {
  const db = getDb();
  return {
    products: db.prepare('SELECT COUNT(*) as count FROM products').get().count,
    parts: db.prepare('SELECT COUNT(*) as count FROM parts').get().count,
    byGame: db.prepare(`
      SELECT game, COUNT(*) as count
      FROM products
      GROUP BY game ORDER BY count DESC
    `).all()
  };
}

// ---------------------------------------------------------------------------
// Insert helpers
// ---------------------------------------------------------------------------

function insertProduct({ sku, name, game, variant1, variant2, author, file_path }) {
  const db = getDb();
  return db.prepare(`
    INSERT INTO products (sku, name, game, variant1, variant2, author, file_path)
    VALUES (@sku, @name, @game, @variant1, @variant2, @author, @file_path)
  `).run({ sku: sku || null, name, game: game || 'other', variant1: variant1 || null, variant2: variant2 || null, author: author || null, file_path: file_path || null });
}

function insertPart({ name, material, color, file_path, notes }) {
  const db = getDb();
  return db.prepare(`
    INSERT INTO parts (name, material, color, file_path, notes)
    VALUES (@name, @material, @color, @file_path, @notes)
  `).run({ name, material: material || 'PLA', color: color || null, file_path: file_path || null, notes: notes || null });
}

function insertPrintFile({ filename, google_drive_id, file_type, file_size, notes }) {
  const db = getDb();
  return db.prepare(`
    INSERT INTO print_files (filename, google_drive_id, file_type, file_size, notes)
    VALUES (@filename, @google_drive_id, @file_type, @file_size, @notes)
  `).run({ filename, google_drive_id: google_drive_id || null, file_type: file_type || '3mf', file_size: file_size || null, notes: notes || null });
}

function linkProductPart(productId, partId, quantity, notes) {
  const db = getDb();
  return db.prepare(`
    INSERT INTO product_parts (product_id, part_id, quantity, notes)
    VALUES (?, ?, ?, ?)
  `).run(productId, partId, quantity || 1, notes || null);
}

/**
 * Close the database connection. Call on server shutdown.
 */
function closeDb() {
  if (_db) {
    _db.close();
    _db = null;
  }
}

/**
 * Read a kv_store value, JSON-decoded. Returns `defaultValue` if the key
 * isn't present (null by default). Errors during JSON.parse return the
 * default rather than throw — kv data is intentionally schema-loose, so a
 * caller writing free-form text shouldn't crash readers downstream.
 */
function kvGet(key, defaultValue = null) {
  const row = getDb().prepare('SELECT v FROM kv_store WHERE k = ?').get(key);
  if (!row) return defaultValue;
  try { return JSON.parse(row.v); } catch { return defaultValue; }
}

/** Write a JSON-encoded value at `key`. Upsert semantics. */
function kvSet(key, value) {
  getDb().prepare(`
    INSERT INTO kv_store (k, v, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at
  `).run(key, JSON.stringify(value), Date.now());
}

/** Remove a kv_store key. No-op if it doesn't exist. */
function kvDelete(key) {
  getDb().prepare('DELETE FROM kv_store WHERE k = ?').run(key);
}

/**
 * v28 — packing-slip + gift tracking on order_ledger.
 *   • is_gift INTEGER (0/1)            — set at sync time from Etsy `is_gift`
 *                                        or eBay per-line `giftDetails`. Gift
 *                                        orders skip the auto-printed slip.
 *   • packing_slip_completed_at INTEGER — stamped when the print-queue's CUPS
 *                                        completion hook reports
 *                                        `job-completed-successfully`. Drives
 *                                        the kanban gate that holds shipped
 *                                        non-gift orders on Printed until
 *                                        their slip actually comes off the
 *                                        Brother.
 */
function migrateV28(db) {
  db.exec(`ALTER TABLE order_ledger ADD COLUMN is_gift INTEGER`);
  db.exec(`ALTER TABLE order_ledger ADD COLUMN packing_slip_completed_at INTEGER`);
}

/**
 * V29 — shipping_supplies: physical inventory of boxes, mailers, tape, labels,
 * etc. Shape mirrors parts_list so the catalog editor UI can render it with
 * the same machinery. stock_count is the on-hand quantity (decremented when
 * supplies get consumed for shipments — that wiring lives outside this table).
 */
function migrateV29(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS shipping_supplies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sku TEXT,
      name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'box',
      brand TEXT,
      stock_count INTEGER NOT NULL DEFAULT 0,
      reorder_threshold INTEGER,
      price_per_unit REAL,
      location TEXT,
      notes TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
}

/**
 * V30 — products.is_bundle. Flags a product as a bundle (composite of
 * other catalog SKUs). When 1, the row is expected to have rows in
 * `product_bundles` linking it to its component products; order ingest
 * and the print modal use this flag to split a bundle order into its
 * constituent print jobs.
 *
 * Backfills 1 for any product already linked as a bundle_product_id
 * in product_bundles, so prior bundle-migration runs are reconciled.
 */
function migrateV30(db) {
  // Bundle links must exist on a fresh install even before any products exist.
  db.exec(`
    CREATE TABLE IF NOT EXISTS product_bundles (
      bundle_product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      component_product_id INTEGER NOT NULL REFERENCES products(id),
      quantity INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (bundle_product_id, component_product_id)
    );
    CREATE INDEX IF NOT EXISTS idx_product_bundles_bundle ON product_bundles(bundle_product_id);
    CREATE INDEX IF NOT EXISTS idx_product_bundles_component ON product_bundles(component_product_id);
  `);
  const cols = db.prepare(`PRAGMA table_info(products)`).all();
  if (!cols.some(c => c.name === 'is_bundle')) {
    db.exec(`ALTER TABLE products ADD COLUMN is_bundle INTEGER NOT NULL DEFAULT 0`);
  }
  db.exec(`
    UPDATE products
       SET is_bundle = 1
     WHERE id IN (SELECT DISTINCT bundle_product_id FROM product_bundles)
  `);
}

/**
 * V31 — tickets. Lightweight ticketing system for ops issues (order
 * replacements, equipment, supplies). Three tables:
 *   • tickets               — the work item itself
 *   • ticket_comments       — threaded comments + auto-generated activity
 *                             entries (status_changed, assigned, etc).
 *                             activity_type IS NULL means a normal user
 *                             comment; non-null = system entry with
 *                             activity_meta carrying old/new JSON.
 *   • ticket_attachments    — uploaded files stored on disk under
 *                             data/ticket-attachments/<ticket_id>/.
 *
 * due_at is derived from priority + created_at by the tickets module
 * (Critical 4h, High 24h, Medium 72h, Low 7d) and stored so we can index
 * "overdue" queries cheaply. created_by_user_id is intentionally NOT NULL
 * — every ticket has a creator. assigned_to_user_id is nullable (an open
 * ticket may have no owner yet). related_order_platform + related_order_id
 * pair into an optional structured link.
 */
function migrateV31(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tickets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open',
      priority TEXT NOT NULL DEFAULT 'medium',
      category TEXT NOT NULL DEFAULT 'other',
      created_by_user_id INTEGER NOT NULL,
      assigned_to_user_id INTEGER,
      related_order_platform TEXT,
      related_order_id TEXT,
      due_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      resolved_at INTEGER,
      closed_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_tickets_status     ON tickets(status);
    CREATE INDEX IF NOT EXISTS idx_tickets_priority   ON tickets(priority);
    CREATE INDEX IF NOT EXISTS idx_tickets_assigned   ON tickets(assigned_to_user_id);
    CREATE INDEX IF NOT EXISTS idx_tickets_created    ON tickets(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_tickets_due        ON tickets(due_at);

    CREATE TABLE IF NOT EXISTS ticket_comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL,
      user_id INTEGER,
      body TEXT,
      activity_type TEXT,
      activity_meta TEXT,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (ticket_id) REFERENCES tickets(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_ticket_comments_ticket
      ON ticket_comments(ticket_id, created_at);

    CREATE TABLE IF NOT EXISTS ticket_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL,
      filename TEXT NOT NULL,
      original_name TEXT,
      mime_type TEXT,
      size_bytes INTEGER,
      uploaded_by_user_id INTEGER,
      uploaded_at INTEGER NOT NULL,
      FOREIGN KEY (ticket_id) REFERENCES tickets(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_ticket_attachments_ticket
      ON ticket_attachments(ticket_id);
  `);
}

/**
 * v32 — packing-slip "already triggered" stamp on order_ledger.
 *   • packing_slip_printed_at INTEGER — stamped the moment we *queue* a slip
 *     for the Brother. Paired with the existing packing_slip_completed_at
 *     (which only stamps after a successful CUPS completion). The frontend
 *     gate (orderHasAnyProgress / wasUntouched) used to live on state.json
 *     as `packingSlipPrintedAt`, but Medusa orders are keyed differently
 *     between ledger and state.json so the state.json claim quietly missed.
 *     Moving the claim to the ledger gates correctly for all platforms.
 */
function migrateV32(db) {
  db.exec(`ALTER TABLE order_ledger ADD COLUMN packing_slip_printed_at INTEGER`);
}

// v33 — durable Etsy IOSS lookup results.
//
// Etsy's public API does not expose its IOSS number. Mission Control reads the
// order-specific VAT notice from the authenticated Etsy Orders page instead.
// These first-class columns intentionally sit outside raw_json: normal Etsy
// syncs replace raw_json, while a tax identifier used for a shipping label
// must survive every subsequent platform poll.
function migrateV33(db) {
  db.exec(`ALTER TABLE order_ledger ADD COLUMN etsy_ioss_number TEXT`);
  db.exec(`ALTER TABLE order_ledger ADD COLUMN etsy_ioss_lookup_status TEXT`);
  db.exec(`ALTER TABLE order_ledger ADD COLUMN etsy_ioss_checked_at INTEGER`);
  db.exec(`ALTER TABLE order_ledger ADD COLUMN etsy_ioss_source TEXT`);
  db.exec(`ALTER TABLE order_ledger ADD COLUMN etsy_ioss_last_error TEXT`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_order_ledger_etsy_ioss_lookup
    ON order_ledger(platform, etsy_ioss_lookup_status, etsy_ioss_checked_at)`);
}
module.exports = {
  getDb,
  closeDb,
  DB_PATH,

  // Queries
  getAllProducts,
  getProductBySku,
  getProductsByFilePath,
  getProductById,
  getPartsForProduct,
  getBundleComponents,
  getProductsForPartIds,
  setDefaultPlate,
  getPartsByCodes,
  getProductBOM,
  getCatalogStats,

  // Inserts
  insertProduct,
  insertPart,
  linkProductPart,
  addPartsListToBom,

  // KV store
  kvGet,
  kvSet,
  kvDelete,
};

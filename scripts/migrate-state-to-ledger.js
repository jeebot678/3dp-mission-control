#!/usr/bin/env node
/**
 * Phase 3 migration: copy state.json's order kanban data into the ledger,
 * and copy lastSync into kv_store. Leaves state.json on disk for one
 * release as a safety net; subsequent code stops writing it.
 *
 * What moves to order_ledger (matched by platform + order_id):
 *   • board_status      ← printStatus  ('new'/'in-progress'/'printed'/'shipped'/'cancelled')
 *   • package_size      ← packageSize
 *   • starred           ← starred
 * What moves to order_items (matched by order_row_id + line_index):
 *   • parts_progress_json ← JSON.stringify(item.partsProgress)
 *
 * What moves to kv_store:
 *   • sync.orders.last_at         ← lastSync.orders
 *   • sync.inventory.last_at      ← lastSync.inventory
 *   • kanban.print_jobs           ← printJobs            (raw, for now)
 *   • kanban.spare_parts_stock    ← sparePartsStock
 *
 * Dry-run by default. Pass --write to apply.
 */

const fs = require('fs');
const path = require('path');
const db = require('../db');

const DATA_DIR = process.env.PRINTGEEK_DATA_DIR || path.join(__dirname, '..', 'data');
const STATE_PATH = path.join(DATA_DIR, 'state.json');

function main() {
  const write = process.argv.includes('--write');
  console.log(`[state→ledger] mode=${write ? 'WRITE' : 'dry-run'}, state=${STATE_PATH}`);

  if (!fs.existsSync(STATE_PATH)) {
    console.log('[state→ledger] state.json not found, nothing to migrate');
    return;
  }
  const state = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  const conn = db.getDb();

  const updateOrder = conn.prepare(`
    UPDATE order_ledger SET
      board_status = COALESCE(?, board_status),
      package_size = COALESCE(?, package_size),
      starred      = COALESCE(?, starred)
    WHERE platform = ? AND order_id = ?
  `);
  const findItem = conn.prepare(`
    SELECT id FROM order_items WHERE order_row_id = ? AND line_index = ?
  `);
  const updateItem = conn.prepare(`
    UPDATE order_items SET parts_progress_json = COALESCE(?, parts_progress_json) WHERE id = ?
  `);
  const findOrderRow = conn.prepare(`
    SELECT id FROM order_ledger WHERE platform = ? AND order_id = ?
  `);

  const stats = {
    ordersWalked: 0,
    ordersMatched: 0,
    ordersUpdated: 0,
    ordersUnmatched: 0,
    itemsUpdated: 0,
    skippedMedusa: 0,
  };

  const tx = conn.transaction(() => {
    for (const platform of Object.keys(state.orders || {})) {
      // Medusa is excluded from the ledger entirely; don't try to match.
      if (platform === 'medusa') {
        stats.skippedMedusa += (state.orders[platform] || []).length;
        continue;
      }
      for (const order of (state.orders[platform] || [])) {
        stats.ordersWalked++;
        const platformOrderId = String(order.orderId || '');
        if (!platformOrderId) continue;

        const row = findOrderRow.get(platform, platformOrderId);
        if (!row) {
          stats.ordersUnmatched++;
          continue;
        }
        stats.ordersMatched++;

        // Kanban field mapping. printStatus is the kanban-column key;
        // state.json's `state` field is older and only carried 3 values
        // (waiting/cancelled/shipped) — the kanban actually filters on
        // printStatus today, so that's what we promote.
        const ps = order.printStatus;
        const boardStatus = ps && ps.length ? ps : null;     // null → leave existing
        const packageSize = order.packageSize || null;
        const starred = order.starred ? 1 : null;            // null → leave existing

        if (write) {
          updateOrder.run(boardStatus, packageSize, starred, platform, platformOrderId);
        }
        if (boardStatus || packageSize || starred) stats.ordersUpdated++;

        // Per-item parts progress.
        const items = order.items || [];
        for (let i = 0; i < items.length; i++) {
          const it = items[i];
          if (!it.partsProgress) continue;
          const itemRow = findItem.get(row.id, i);
          if (!itemRow) continue;
          const json = (typeof it.partsProgress === 'string')
            ? it.partsProgress
            : JSON.stringify(it.partsProgress);
          if (write) updateItem.run(json, itemRow.id);
          stats.itemsUpdated++;
        }
      }
    }
  });
  tx();

  // Top-level state moves to kv_store.
  const kv = [];
  if (state.lastSync?.orders) kv.push(['sync.orders.last_at', state.lastSync.orders]);
  if (state.lastSync?.inventory) kv.push(['sync.inventory.last_at', state.lastSync.inventory]);
  if (state.printJobs && Object.keys(state.printJobs).length > 0) kv.push(['kanban.print_jobs', state.printJobs]);
  if (state.sparePartsStock && Object.keys(state.sparePartsStock).length > 0) kv.push(['kanban.spare_parts_stock', state.sparePartsStock]);
  if (write) {
    for (const [k, v] of kv) db.kvSet(k, v);
  }

  console.log('[state→ledger] order summary:');
  console.log(`  walked:        ${stats.ordersWalked}`);
  console.log(`  matched:       ${stats.ordersMatched}`);
  console.log(`  updated:       ${stats.ordersUpdated}`);
  console.log(`  unmatched:     ${stats.ordersUnmatched}   (in state.json but not in ledger — likely deleted by the rich-ledger backfill)`);
  console.log(`  skipped(medusa): ${stats.skippedMedusa}`);
  console.log(`  items updated: ${stats.itemsUpdated}`);
  console.log(`  kv keys ${write ? 'written' : 'WOULD write'}: ${kv.map(([k]) => k).join(', ') || 'none'}`);

  if (!write) console.log('\n[state→ledger] DRY RUN — pass --write to apply.');
}

main();

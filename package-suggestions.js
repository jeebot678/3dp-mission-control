// Per-product package-size memory.
//
// When the operator picks a package size for an order that has exactly one
// line item, the choice is remembered against that product (SKU when
// available, lowercased title otherwise). The next time an order shows up
// for the same product the shipping modal pre-fills the remembered size.
// Group orders (more than one line item) are skipped — a single mapping
// per product can't represent the box used for a mixed shipment.

const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.PRINTGEEK_DATA_DIR || path.join(__dirname, 'data');
const FILE = path.join(DATA_DIR, 'package-suggestions.json');

let cache = null;

function load() {
  if (cache !== null) return cache;
  try {
    cache = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (!cache || typeof cache !== 'object') cache = {};
  } catch {
    cache = {};
  }
  return cache;
}

function persist() {
  fs.writeFileSync(FILE, JSON.stringify(cache, null, 2));
}

function keyForItem(item) {
  if (!item) return null;
  if (item.sku && String(item.sku).trim()) return `sku:${String(item.sku).trim()}`;
  if (item.title && String(item.title).trim()) return `title:${String(item.title).trim().toLowerCase()}`;
  return null;
}

function getAll() {
  return { ...load() };
}

function learnFromOrder(order, packageSize) {
  if (!order || !packageSize || packageSize === 'suggested') return false;
  const items = order.items || [];
  if (items.length !== 1) return false;
  const key = keyForItem(items[0]);
  if (!key) return false;
  const m = load();
  if (m[key] === packageSize) return false;
  m[key] = packageSize;
  persist();
  return true;
}

module.exports = { getAll, keyForItem, learnFromOrder };

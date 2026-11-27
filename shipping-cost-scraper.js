/**
 * Pirateship shipping-cost scraper.
 *
 * Looks up the actual dollar amount we paid for shipments by reading the
 * /reports/shipment tabular report — tracking number and cost are both
 * rendered inline per row, so one browser session harvests the whole 90-day
 * history and we match against our ledger in-memory.
 *
 * Attaches over CDP to the always-on Chrome (`com.missioncontrol.cdp-browser`
 * LaunchAgent, port 18800) which already holds the persistent profile's
 * SingletonLock. We open a fresh tab there for the harvest and close it on
 * the way out — the browser itself stays running for everything else.
 *
 * The earlier approach (one dashboard search + click per tracking number)
 * had two fatal problems: the dashboard only shows the last ~13 labels with
 * no real search-by-tracking, and firing 300+ nav events tripped
 * Cloudflare's bot check. Bulk harvest of the report is gentler and finds
 * everything in one pass.
 */

const path = require('path');
const fs = require('fs');
const sandbox = require('./pirateship-sandbox');
const ledger = require('./order-ledger');

const DATA_DIR = process.env.PRINTGEEK_DATA_DIR || path.join(__dirname, 'data');
const DEBUG_DIR = path.join(DATA_DIR, 'pirateship-cost-debug');

function ensureDebugDir() {
  if (!fs.existsSync(DEBUG_DIR)) fs.mkdirSync(DEBUG_DIR, { recursive: true });
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Harvest (tracking_number, cost_cents) pairs from the /reports/shipment
 * page in one shot. Bumps the page-size selector to the largest available
 * option so we don't have to paginate; falls back to iterating numbered
 * page tabs if the "Show X" trick doesn't land.
 *
 * Returns an array of { tracking, costCents } objects. Rows without both
 * a tracking number and a positive cost are silently skipped (refunded or
 * unbought labels).
 */
async function harvestReport(page, { log = () => {}, debug = false } = {}) {
  await page.goto('https://ship.pirateship.com/reports/shipment', { waitUntil: 'domcontentloaded' });
  try {
    await page.waitForSelector('table tbody tr', { timeout: 30000 });
  } catch (e) {
    log(`  reports/shipment never rendered rows: ${e.message}`);
    if (debug) {
      ensureDebugDir();
      const fname = path.join(DEBUG_DIR, `report-no-rows-${Date.now()}.png`);
      try { await page.screenshot({ path: fname, fullPage: true }); log(`  wrote ${fname}`); } catch {}
    }
    return [];
  }
  await delay(2000);

  // Clear the default 90-day "Created Date" filter so older shipments also
  // land in the report. Without this we miss orders whose Pirateship label
  // predates our lookback window.
  const cleared = await page.evaluate(() => {
    const el = [...document.querySelectorAll('button, a, [role="button"]')]
      .find(e => /^\s*clear all filters\s*$/i.test(e.textContent || ''));
    if (el) { el.click(); return true; }
    return false;
  });
  if (cleared) {
    log(`  cleared date filter to include pre-90d shipments`);
    await delay(3500);
  }

  // Try to enlarge the page size so we don't have to click through pagination.
  // The dropdown contains options "Show 10/20/50/100/200/500/1000". Largest wins.
  const sizeClicked = await page.evaluate(() => {
    const candidates = ['Show 1000', 'Show 500', 'Show 200'];
    for (const label of candidates) {
      const el = [...document.querySelectorAll('button, a, option, [role="button"], [role="menuitem"]')]
        .find(e => (e.textContent || '').trim() === label);
      if (el) { el.click(); return label; }
    }
    return null;
  });
  if (sizeClicked) {
    log(`  page size set to "${sizeClicked}"`);
    await delay(4000);
  }

  // Accumulator: tracking -> { costCents }, dedup'd across page iterations.
  const seen = new Map();

  // Tracking-number patterns we expect to see on Pirateship rows:
  //   USPS domestic:        9\d{21}                        (22 digits starting 9)
  //   USPS international:   [A-Z]{2}\d{9}[A-Z]{2}          (e.g. LM335366257US)
  //   UPS:                  1Z[A-Z0-9]{16}
  //   Generic fallback:     \d{20,22}                      (rare, catches extras)
  // The earlier regex was missing international — 12 of the 23 "misses"
  // were LM-format orders whose rows we walked right past.
  const extractVisible = () => page.evaluate(() => {
    const out = [];
    for (const tr of document.querySelectorAll('table tbody tr')) {
      const text = tr.innerText || '';
      const trackingMatch = text.match(/\b(9\d{21}|1Z[A-Z0-9]{16}|[A-Z]{2}\d{9}[A-Z]{2}|\d{20,22})\b/);
      const costMatch = text.match(/\$(\d+(?:\.\d{1,2})?)/);
      if (!trackingMatch || !costMatch) continue;
      const cost = parseFloat(costMatch[1]);
      if (!(cost > 0)) continue;
      out.push({ tracking: trackingMatch[1], cost });
    }
    return out;
  });

  const addAll = (rows) => {
    for (const r of rows) {
      if (!seen.has(r.tracking)) {
        seen.set(r.tracking, { tracking: r.tracking, costCents: Math.round(r.cost * 100) });
      }
    }
  };

  addAll(await extractVisible());
  log(`  harvested ${seen.size} rows from page 1`);

  // If Show-N worked, we should have all rows already. Otherwise, iterate
  // the numbered page tabs (1, 2, 3, ...) to pick up the rest.
  const pageNumbers = await page.evaluate(() => {
    const seen = new Set();
    for (const el of document.querySelectorAll('button, a, [role="button"]')) {
      const t = (el.textContent || '').trim();
      if (/^[2-9]$|^[1-9][0-9]$/.test(t)) seen.add(t);
    }
    return [...seen].map(n => parseInt(n, 10)).sort((a, b) => a - b);
  });

  for (const n of pageNumbers) {
    const before = seen.size;
    const clicked = await page.evaluate((num) => {
      const el = [...document.querySelectorAll('button, a, [role="button"]')]
        .find(e => (e.textContent || '').trim() === String(num));
      if (el) { el.click(); return true; }
      return false;
    }, n);
    if (!clicked) continue;
    await delay(2500);
    addAll(await extractVisible());
    log(`  page ${n}: ${seen.size - before} new rows (total ${seen.size})`);
  }

  return [...seen.values()];
}

/**
 * Fallback search: type a tracking number into the /reports/shipment
 * search-bar, wait for the table to filter, and return the matching row's
 * cost. Used for stragglers the bulk harvest didn't pick up (archived rows,
 * quirky formats, etc.). Assumes we're already on /reports/shipment with
 * the table rendered.
 */
async function searchForTrackingCost(page, trackingNumber, { log = () => {} } = {}) {
  const input = await page.$('input[data-testid="search-bar"]');
  if (!input) { log(`  search-bar input missing`); return null; }

  await input.click({ clickCount: 3 });
  await input.type(trackingNumber, { delay: 15 });
  // Some React-table setups debounce keystrokes; give the filter a beat.
  await delay(1800);

  const costCents = await page.evaluate((tn) => {
    const rows = [...document.querySelectorAll('table tbody tr')];
    for (const tr of rows) {
      const text = tr.innerText || '';
      if (!text.includes(tn)) continue;
      const m = text.match(/\$(\d+(?:\.\d{1,2})?)/);
      if (!m) return null;
      const c = parseFloat(m[1]);
      return c > 0 ? Math.round(c * 100) : null;
    }
    return null;
  }, trackingNumber);

  // Clean up the search box for the next call — leftover text re-filters.
  await input.click({ clickCount: 3 });
  await page.keyboard.press('Backspace');
  await delay(400);

  return costCents;
}

/**
 * Scrape pending shipping costs. Strategy:
 *   1. Bulk harvest every row on /reports/shipment (with filters cleared
 *      so older shipments aren't excluded by the default 90-day window).
 *   2. Match harvested (tracking → cost) against our pending orders.
 *   3. For any still unmatched, fall back to typing the tracking into the
 *      search-bar one at a time. This catches formats the bulk-harvest
 *      regex missed and edge-case rows the report skipped.
 *
 * `limit` only bounds how many pending rows we *consider* for matching;
 * the harvest itself always pulls everything the report shows.
 */
async function fillShippingCosts({ limit = 10000, log = console.log, debug = false } = {}) {
  const pending = ledger.getOrdersPendingShippingCost({ limit });
  if (!pending.length) {
    log('No shipping costs pending.');
    return { attempted: 0, filled: 0, failed: 0, pending: 0 };
  }
  log(`Pending shipping-cost lookups: ${pending.length}`);

  const browser = await sandbox.connectBrowser();
  let filled = 0;
  let viaFallback = 0;
  let failed = 0;
  let page;
  try {
    page = await browser.newPage();

    // Warm the session and sanity-check login before we start clicking around.
    await page.goto(sandbox.URLS.base, { waitUntil: 'domcontentloaded' });
    await delay(2000);
    if (!(await sandbox.isLoggedIn(page))) {
      throw new Error('not logged in to Pirateship. Run: node pirateship-sandbox.js login');
    }

    const records = await harvestReport(page, { log, debug });
    const byTracking = new Map(records.map(r => [r.tracking, r.costCents]));
    log(`report harvest complete: ${byTracking.size} unique shipments found`);

    const stillMissing = [];
    for (const order of pending) {
      const costCents = byTracking.get(order.tracking_number);
      if (costCents != null && costCents > 0) {
        ledger.setShippingCost(order.platform, order.order_id, costCents, 'pirateship');
        filled++;
      } else {
        stillMissing.push(order);
      }
    }
    log(`bulk matched ${filled} / ${pending.length}; falling back to per-tracking search for ${stillMissing.length}`);

    // Per-tracking search fallback. We're already on /reports/shipment with
    // the table loaded, so the search input is ready. Throttle lightly so
    // the debounced filter has time to settle between lookups.
    for (const order of stillMissing) {
      try {
        const t0 = Date.now();
        const costCents = await searchForTrackingCost(page, order.tracking_number, { log });
        const ms = Date.now() - t0;
        if (costCents != null) {
          ledger.setShippingCost(order.platform, order.order_id, costCents, 'pirateship');
          log(`  ✓ ${order.platform}/${order.order_id} ${order.tracking_number} → $${(costCents / 100).toFixed(2)} (search, ${ms}ms)`);
          filled++;
          viaFallback++;
        } else {
          ledger.markShippingCostAttempt(order.platform, order.order_id);
          log(`  ✗ ${order.platform}/${order.order_id} ${order.tracking_number} → not on Pirateship (search, ${ms}ms)`);
          failed++;
        }
      } catch (e) {
        ledger.markShippingCostAttempt(order.platform, order.order_id);
        log(`  ✗ ${order.platform}/${order.order_id} search error: ${e.message}`);
        failed++;
      }
    }

    log(`total filled ${filled} / ${pending.length} (${viaFallback} via search fallback); ${failed} unresolved`);
  } finally {
    try { if (page) await page.close(); } catch {}
    try { browser.disconnect(); } catch {}
  }
  return { attempted: pending.length, filled, failed, viaFallback, pending: pending.length - filled - failed };
}

module.exports = {
  harvestReport,
  fillShippingCosts,
};

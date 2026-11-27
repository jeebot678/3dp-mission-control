#!/usr/bin/env node
/**
 * Mission Control Server
 *
 * Local server for managing workshop operations:
 * - Inventory tracking
 * - Order state management (Etsy + eBay)
 *
 * Runs on Tailscale HTTPS for secure access.
 *
 * Historical note: PRINTGEEK_* env vars and the com.printgeek.missioncontrol
 * launchd label persist for backwards compatibility with the existing deploy.
 */

const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { exec, spawn } = require('child_process');
const { promisify } = require('util');
const execAsync = promisify(exec);

// Load .env at repo root into process.env before any module that reads env
// vars is required. Zero-dependency parser, deliberately simple: KEY=VALUE
// per line, # comments, optional surrounding quotes. Never overrides values
// already set by the launchd plist or the shell.
(function loadDotEnv() {
  try {
    const envPath = path.join(__dirname, '.env');
    if (!fs.existsSync(envPath)) return;
    for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq < 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let value = trimmed.slice(eq + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (!(key in process.env)) process.env[key] = value;
    }
  } catch {
    // .env is optional — silent fallback lets the plist/shell supply vars.
  }
})();

const ordersApi = require('./orders-api');
const printFilesApi = require('./print-files-api');
const packingSlip = require('./packing-slip');
const packingSlipPrinter = require('./packing-slip-printer');
const printQueue = require('./print-queue');
const catalogDb = require('./db');
const tokenManager = require('./token-manager');
const quickbooksAuth = require('./quickbooks-auth');
const quickbooksApi = require('./quickbooks-api');
const quickbooksLedger = require('./quickbooks-ledger');
const listingsApi = require('./listings-api');
const lanPrinter = require('./lan-printer');
const bambuConnect = require('./bambu-connect');
const bambuCloudStatus = require('./bambu-cloud-status');
const printJobTracker = require('./print-job-tracker');
const telemetry = require('./telemetry');
const productCost = require('./product-cost');
const spareParts = require('./spare-parts-stock');
const orderLedger = require('./order-ledger');
const packageSuggestions = require('./package-suggestions');
const platformFees = require('./platform-fees');
const shippingCostScraper = require('./shipping-cost-scraper');
const auth = require('./auth');
const usersDb = require('./users-db');
const emailer = require('./emailer');
const { renderShippedEmail } = require('./email-shipped');
const onboarding = require('./onboarding');
const royalties = require('./royalties');
const payoutsVenmo = require('./payouts-venmo');
const inboxApi = require('./inbox-api');
const inboxPoller = require('./inbox-poller');
const designJobs = require('./design-jobs');
const tickets = require('./tickets');
const royaltyContracts = require('./royalty-contracts');
const contractTerms = require('./contract-terms');
const contractPdf = require('./contract-pdf');
const notifications = require('./notifications');
const backups = require('./backups');
const dbBackups = require('./db-backup');
const githubBackups = require('./github-backup');

const PORT = Number(process.env.PORT || 3001);
const HOST = process.env.HOST || '127.0.0.1';
// Data directory - can be overridden via PRINTGEEK_DATA_DIR env var
const DATA_DIR = process.env.PRINTGEEK_DATA_DIR || path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const LABELS_DIR = path.join(DATA_DIR, 'labels');
const LOG_FILE = path.join(__dirname, 'mission-control.log');

// Load config
function loadConfig() {
  if (fs.existsSync(CONFIG_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    } catch (e) {
      log(`Error loading config: ${e.message}`);
    }
  }
  return {
    packageSizes: [
      { id: 'suggested', label: 'Suggested', dimensions: null }
    ],
    pirateship: { url: 'https://ship.pirateship.com/ship', profile: 'mission-control' }
  };
}

// Ensure data directory exists
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

// Logger
function log(message) {
  const timestamp = new Date().toISOString();
  const logMessage = `[${timestamp}] ${message}\n`;
  fs.appendFileSync(LOG_FILE, logMessage);
  console.log(logMessage.trim());
}

// Download paper documents unless a local print relay was explicitly enabled.
function useDownloadPrinting() {
  return process.env.MC_PRINT_MODE !== 'relay';
}

// data/labels/ is a rolling cache of the last LABELS_RETENTION shipping label
// PDFs (post-rebrand). Operators can reprint from here without re-purchasing
// the label. Older entries are pruned by mtime so the directory size stays
// bounded — no manual GC needed.
const LABELS_RETENTION = 200;
const SAFE_FILENAME_RE = /[^a-zA-Z0-9._-]/g;
function safeFilenamePart(s) { return String(s).replace(SAFE_FILENAME_RE, '_'); }

function saveLabelPdf(orderId, trackingNumber, pdfBuffer) {
  if (!pdfBuffer || pdfBuffer.length === 0) return null;
  if (!fs.existsSync(LABELS_DIR)) fs.mkdirSync(LABELS_DIR, { recursive: true });
  const filePath = path.join(LABELS_DIR, `${safeFilenamePart(orderId)}-${safeFilenamePart(trackingNumber)}.pdf`);
  fs.writeFileSync(filePath, pdfBuffer);
  pruneLabelsDir();
  return filePath;
}

function pruneLabelsDir() {
  try {
    if (!fs.existsSync(LABELS_DIR)) return 0;
    const entries = fs.readdirSync(LABELS_DIR)
      .filter(f => f.endsWith('.pdf'))
      .map(f => {
        const full = path.join(LABELS_DIR, f);
        try { return { full, mtime: fs.statSync(full).mtimeMs }; }
        catch { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtime - a.mtime); // newest first
    const stale = entries.slice(LABELS_RETENTION);
    let removed = 0;
    for (const { full } of stale) {
      try { fs.unlinkSync(full); removed += 1; } catch (e) { log(`labels prune: unlink ${full} failed: ${e.message}`); }
    }
    if (removed > 0) log(`labels prune: removed ${removed} oldest PDF(s); ${entries.length - removed} retained`);
    return removed;
  } catch (e) {
    log(`labels prune failed: ${e.message}`);
    return 0;
  }
}

// Load state
function loadState() {
  if (fs.existsSync(STATE_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    } catch (e) {
      log(`Error loading state: ${e.message}`);
      return getDefaultState();
    }
  }
  return getDefaultState();
}

function scrubEtsyIossFromState(state) {
  const safeMetadataKeys = new Set(['iossAppliedAt', 'etsyIossLookupStatus', 'etsyIossCheckedAt']);
  const scrub = (value, topLevel = false) => {
    if (Array.isArray(value)) {
      for (const child of value) scrub(child, false);
      return;
    }
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (/ioss/i.test(key) && !(topLevel && safeMetadataKeys.has(key))) {
        delete value[key];
        continue;
      }
      if (typeof child === 'string') {
        value[key] = child.replace(/\bIM(?:[\s\u00a0.-]*\d){10}\b/gi, '[REDACTED IOSS]');
      } else {
        scrub(child, false);
      }
    }
  };
  for (const order of (state?.orders?.etsy || [])) {
    if (!order || typeof order !== 'object') continue;
    scrub(order, true);
  }
}

// Save state. Etsy IOSS is deliberately excluded: catalog.db is the durable
// source of truth, while state.json is a replaceable operational cache.
function saveState(state) {
  scrubEtsyIossFromState(state);
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function stateOrderMap(state) {
  const out = new Map();
  for (const platform of ['etsy', 'ebay', 'medusa', 'tiktok']) {
    for (const order of (state?.orders?.[platform] || [])) {
      if (order && order.id) out.set(order.id, order);
    }
  }
  return out;
}

const STATE_ORDER_OVERLAY_FIELDS = [
  'rates',
  'ratesUpdated',
  'iossAppliedAt',
  'purchaseUrl',
  'pirateshipRateSource',
  'labelUrl',
  'labelPdfPath',
  'trackingUrl',
  'associatedLabel',
  'reusableLabel',
  'marketplaceTax',
  'iossNumber',
  'etsyIossNumber',
  'etsyVatCollected',
  'packageValueInstruction',
  'customs',
  'medusaInternalId',
];

function applyStateOrderOverlay(order, stateOrder) {
  if (!stateOrder) return order;
  const merged = { ...order };
  const isEtsy = String(order?.platform || '').toLowerCase() === 'etsy';
  // Fields managed by operational workflows or raw platform metadata but not
  // stored as first-class ledger columns.
  for (const key of STATE_ORDER_OVERLAY_FIELDS) {
    if (isEtsy && (key === 'iossNumber' || key === 'etsyIossNumber')) continue;
    if (stateOrder[key] !== undefined && stateOrder[key] !== null) merged[key] = stateOrder[key];
  }
  if (isEtsy) {
    // state.json is a legacy operational cache and must never override the
    // first-class ledger result. In particular, a durable `not_present`
    // lookup cannot fall through to a stale nested tax identifier.
    merged.iossNumber = order.iossNumber || null;
    merged.etsyIossNumber = order.etsyIossNumber || null;
    for (const key of ['customs', 'marketplaceTax']) {
      if (!merged[key] || typeof merged[key] !== 'object') continue;
      merged[key] = { ...merged[key] };
      delete merged[key].iossNumber;
      delete merged[key].etsyIossNumber;
    }
  }
  return merged;
}

const ORDER_PLATFORMS = ['etsy', 'ebay', 'medusa', 'tiktok'];

function resolveKanbanOrdersById(state, orderIds) {
  const byId = stateOrderMap(state);
  const orders = [];
  const missing = [];
  for (const id of orderIds || []) {
    const split = orderLedger.splitKanbanId(id);
    if (!split.platform || !split.orderId) {
      missing.push(id);
      continue;
    }
    const ledgerOrder = orderLedger.getKanbanOrder(split.platform, split.orderId);
    if (!ledgerOrder) {
      missing.push(id);
      continue;
    }
    orders.push(applyStateOrderOverlay(ledgerOrder, byId.get(ledgerOrder.id) || byId.get(id)));
  }
  return { orders, missing };
}

const ETSY_IOSS_READY_STATUSES = new Set(['present', 'not_present']);

function isInternationalEtsyOrder(order) {
  if (String(order?.platform || '').toLowerCase() !== 'etsy') return false;
  const country = String(
    order?.shippingAddress?.country
      || order?.shipCountryIso2
      || order?.shipCountry
      || ''
  ).trim().toUpperCase();
  return !!country && !['US', 'USA', 'UNITED STATES', 'UNITED STATES OF AMERICA'].includes(country);
}

function etsyIossOrderId(order) {
  const split = orderLedger.splitKanbanId(order?.id || '');
  return String(order?.orderId || split.orderId || '');
}

function etsyIossPreflightError(scanState) {
  if (scanState?.status === 'auth_required') {
    return 'Etsy Orders must be signed in in the Mission Control browser before rates can be fetched';
  }
  return 'Etsy IOSS lookup did not complete for this international order; retry Get Rates after the Etsy Orders browser is available';
}

/**
 * Ensure an international Etsy order has a durable Orders-page lookup before
 * it reaches Pirate Ship. The crawler commits one result at a time; this
 * helper then re-reads the shipping-only ledger shape so no caller relies on
 * the crawler's transient return value.
 */
async function prepareEtsyIossOrderForShipping(order, {
  scanIfNeeded = true,
  requireRatesAfterCheck = false,
} = {}) {
  if (!isInternationalEtsyOrder(order)) return { ok: true, order, scannedNow: false };

  const orderId = etsyIossOrderId(order);
  if (!orderId) return { ok: false, order, scannedNow: false, error: 'Etsy order ID is missing' };
  const replacementSource = orderId.startsWith('REPL-') ? replacementSourceRef(order) : null;
  if (orderId.startsWith('REPL-') && !replacementSource?.orderId) {
    return { ok: false, order, scannedNow: false, error: 'The source Etsy order for this replacement could not be resolved' };
  }
  const lookupOrderId = String(replacementSource?.orderId || orderId);

  let scanState = orderLedger.getEtsyIossScanState(lookupOrderId);
  let scannedNow = false;
  if (!ETSY_IOSS_READY_STATUSES.has(scanState?.status) && scanIfNeeded) {
    try {
      const puppeteerQueue = require('./puppeteer-queue');
      const etsyIossBrowser = require('./etsy-ioss-browser');
      await puppeteerQueue.enqueue({
        label: `etsy-ioss-${lookupOrderId}`,
        fn: () => etsyIossBrowser.scanOrder(lookupOrderId),
      });
      scannedNow = true;
    } catch (e) {
      log(`[etsy-ioss] ${lookupOrderId}: lookup failed (${String(e?.message || e).replace(/IM\s*[- ]?\s*\d{10}/gi, '[redacted]')})`);
    }
    scanState = orderLedger.getEtsyIossScanState(lookupOrderId);
  }

  const checkedAt = Number(scanState?.checkedAt);
  if (!ETSY_IOSS_READY_STATUSES.has(scanState?.status) || !Number.isFinite(checkedAt) || checkedAt <= 0) {
    return { ok: false, order, scannedNow, error: etsyIossPreflightError(scanState) };
  }

  const persisted = orderLedger.getShippingOrder('etsy', lookupOrderId);
  if (!persisted || (scanState.status === 'present' && !persisted.iossNumber)) {
    return {
      ok: false,
      order,
      scannedNow,
      error: 'The Etsy IOSS lookup was not readable from the order ledger; retry Get Rates',
    };
  }

  // A synthetic replacement has no Etsy Orders-page entry of its own. Reuse
  // only the originating receipt's durable tax metadata; keep the replacement
  // entry's identity, items, address, and operational fields intact.
  const prepared = replacementSource ? {
    ...order,
    iossNumber: persisted.iossNumber,
    etsyIossNumber: persisted.etsyIossNumber,
    etsyIossLookupStatus: persisted.etsyIossLookupStatus,
    etsyIossCheckedAt: persisted.etsyIossCheckedAt,
  } : { ...order, ...persisted };
  if (requireRatesAfterCheck) {
    const ratesUpdatedAt = Date.parse(String(order?.ratesUpdated || ''));
    if (!Number.isFinite(ratesUpdatedAt) || ratesUpdatedAt < checkedAt) {
      return {
        ok: false,
        order: prepared,
        scannedNow,
        error: 'Etsy IOSS was checked after these rates were created; fetch fresh rates before purchasing the label',
      };
    }
    if (scanState.status === 'present') {
      const iossAppliedAt = Number(order?.iossAppliedAt);
      if (!Number.isFinite(iossAppliedAt) || iossAppliedAt < checkedAt) {
        return {
          ok: false,
          order: prepared,
          scannedNow,
          error: 'These Pirate Ship rates do not include proof that the persisted Etsy IOSS number was applied; fetch fresh rates before purchasing the label',
        };
      }
    }
  }

  return { ok: true, order: prepared, scannedNow };
}

function replacementSourceRef(order) {
  if (String(order?.platform || '').toLowerCase() !== 'etsy') return null;
  const split = orderLedger.splitKanbanId(order?.id || '');
  const raw = String(order?.orderId || split.orderId || '');
  if (!raw.startsWith('REPL-')) return null;
  const rest = raw.slice(5);
  const timestampSeparator = rest.lastIndexOf('-');
  const sourceOrderId = timestampSeparator > 0 ? rest.slice(0, timestampSeparator) : '';
  if (!/^\d+$/.test(sourceOrderId)) return null;
  return {
    platform: 'etsy',
    orderId: sourceOrderId,
    id: `etsy-${sourceOrderId}`,
  };
}

function persistRateResultToState(state, order, rateResult) {
  if (!state || !order || !rateResult?.rates) return false;
  if (!state.orders || typeof state.orders !== 'object') state.orders = {};
  const platformOrders = state.orders[order.platform] || (state.orders[order.platform] = []);
  let stateOrder = platformOrders.find(o => o && o.id === order.id);
  if (!stateOrder) {
    stateOrder = { ...order };
    platformOrders.push(stateOrder);
  }
  stateOrder.rates = rateResult.rates;
  stateOrder.ratesUpdated = new Date().toISOString();
  if (Number.isFinite(Number(rateResult.iossAppliedAt))) {
    stateOrder.iossAppliedAt = Number(rateResult.iossAppliedAt);
  } else {
    delete stateOrder.iossAppliedAt;
  }
  if (rateResult.purchaseUrl) stateOrder.purchaseUrl = rateResult.purchaseUrl;
  if (rateResult.pirateshipRateSource) stateOrder.pirateshipRateSource = rateResult.pirateshipRateSource;
  if (rateResult.displayRates) stateOrder.displayRates = rateResult.displayRates;
  return true;
}

// One-time rekey for legacy Medusa orders in state.json.
//
// Pre-2026-05-18 syncs wrote `id: 'medusa-${order.id}'` (internal id) while
// the ledger keyed the row on the public display id. The frontend reads from
// the ledger so every state.json lookup of a Medusa order would miss, which
// quietly broke mark-printed, packing-slip claim, and label-buy. New syncs
// use the public-id form everywhere; this rekey aligns any rows already on
// disk so they don't have to wait for the next sync to fix themselves.
//
// Idempotent: rows whose id already matches `medusa-${orderId}` are skipped.
function migrateMedusaStateIds(state) {
  const medusa = state?.orders?.medusa;
  if (!Array.isArray(medusa) || medusa.length === 0) return false;
  let changed = false;
  for (const o of medusa) {
    if (!o || typeof o !== 'object' || !o.id || !o.orderId) continue;
    const targetId = `medusa-${o.orderId}`;
    if (o.id === targetId) continue;  // already aligned
    if (!o.medusaInternalId) {
      o.medusaInternalId = o.id.replace(/^medusa-/, '');
    }
    o.id = targetId;
    changed = true;
  }
  return changed;
}

// Run the rekey once at boot. Cheap (single state read + conditional write)
// and idempotent so re-running is a no-op.
try {
  const bootState = loadState();
  if (migrateMedusaStateIds(bootState)) {
    saveState(bootState);
    log('Medusa state.json ids rekeyed to ledger format');
  }
} catch (e) {
  log(`Medusa id rekey failed: ${e.message}`);
}

// Default state structure
function getDefaultState() {
  return {
    orders: {
      etsy: [],
      ebay: [],
      medusa: [],
      tiktok: []
    },
    inventory: [],
    lastSync: {
      orders: null,
      inventory: null
    }
  };
}

// Daily new-orders counter — resets at local midnight. Incremented on each
// sync by the number of orders the ledger upsert just first-saw, so the
// orders page can show "N new today since last reset" alongside the open-
// order totals.
const DAILY_NEW_ORDERS_KEY = 'orders.daily_new_orders';

function localDateString(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function bumpDailyNewOrders(n) {
  const today = localDateString();
  const stored = catalogDb.kvGet(DAILY_NEW_ORDERS_KEY) || { date: today, count: 0 };
  const count = stored.date === today ? (stored.count || 0) + n : n;
  catalogDb.kvSet(DAILY_NEW_ORDERS_KEY, { date: today, count });
  return count;
}

function getDailyNewOrders() {
  const stored = catalogDb.kvGet(DAILY_NEW_ORDERS_KEY);
  if (!stored) return 0;
  return stored.date === localDateString() ? (stored.count || 0) : 0;
}

// Sync orders from all channels
let orderSyncInFlight = false;
async function syncOrders() {
  log('Syncing orders from Etsy/eBay/Medusa...');
  const state = loadState();

  orderSyncInFlight = true;
  try {
    // Fetch open orders + shipped-window in parallel. We need the shipped
    // window before saving state.orders so we can promote any order that
    // disappeared from the open feed to printStatus='shipped' (vs.
    // 'cancelled') and attach its tracking number / ship timestamp.
    const [result, shippedRes] = await Promise.all([
      ordersApi.fetchAllOrders(),
      ordersApi.fetchShippedWindow(90).catch(e => {
        log(`Shipped-window poll failed: ${e.message}`);
        return { orders: [], errors: [] };
      }),
    ]);

    // Retry-pass for Etsy thumbnails. fetchEtsyOrders fires per-listing image
    // fetches in an unthrottled Promise.all; on big syncs we trip Etsy's
    // 10 req/sec cap and a chunk silently fails (.catch is swallowed). Items
    // with both listingId+listingImageId but no thumbnail get a second pass
    // here so transient failures self-heal on the next sync.
    const etsyOrders = result.byPlatform?.etsy || [];
    if (etsyOrders.length > 0) {
      await ordersApi.backfillEtsyThumbnails(etsyOrders).catch(() => 0);
    }

    if (result.errors.length > 0) {
      result.errors.forEach(err => {
        log(`Warning: ${err.platform} API error: ${err.error}`);
      });
    }
    if (shippedRes.errors && shippedRes.errors.length > 0) {
      shippedRes.errors.forEach(err => log(`Warning: shipped-window ${err.platform}: ${err.error}`));
    }
    const shippedById = new Map((shippedRes.orders || []).map(o => [o.id, o]));

    // Preserve locally-managed fields across re-syncs so orders don't
    // snap back to the "new" tab when re-fetched from the upstream APIs.
    // Captured per-order: kanban state, package size, printStatus, etc.,
    // plus the full prev order so we can carry it forward verbatim if it
    // disappears from the open feed (shipped externally / cancelled).
    const existingData = {};
    const prevOrders = {}; // order.id -> { platform, order }
    for (const platform of ['etsy', 'ebay', 'medusa', 'tiktok']) {
      for (const order of (state.orders[platform] || [])) {
        // Keep a map of SKU → printJob so we can re-attach across the
        // fresh platform fetch (items array gets replaced) without re-
        // downloading the 3MF every sync.
        const printJobsBySku = {};
        const partsProgressBySku = {};
        for (const it of (order.items || [])) {
          if (it?.sku && it?.printJob) printJobsBySku[it.sku] = it.printJob;
          if (it?.sku && it?.partsProgress) partsProgressBySku[it.sku] = it.partsProgress;
        }
        existingData[order.id] = {
          state: order.state,
          packageSize: order.packageSize || 'suggested',
          printStatus: order.printStatus,
          printedItems: order.printedItems,
          starred: order.starred,
          printJobsBySku,
          partsProgressBySku,
          // Slip-claim timestamps must survive the sync; otherwise the once-
          // per-order auto-print gate (claimPackingSlipForOrder) re-fires the
          // slip on the next print after every background re-fetch.
          packingSlipPrintedAt: order.packingSlipPrintedAt,
          packingSlipCompletedAt: order.packingSlipCompletedAt,
          // Pirateship rate-fetch results live on the order object too. A
          // sync that lands between Get Rates and Buy Label would otherwise
          // wipe purchaseUrl and force a re-fetch (see Lisa Horton 2026-05-18).
          rates: order.rates,
          ratesUpdated: order.ratesUpdated,
          iossAppliedAt: order.iossAppliedAt,
          purchaseUrl: order.purchaseUrl,
        };
        prevOrders[order.id] = { platform, order };
      }
    }

    // Apply preserved fields to re-fetched orders across all platforms
    for (const platform of ['etsy', 'ebay', 'medusa', 'tiktok']) {
      for (const order of (result.byPlatform[platform] || [])) {
        const prev = existingData[order.id];
        if (prev) {
          order.state = prev.state;
          order.packageSize = prev.packageSize;
          // If the order was previously marked terminal (shipped/cancelled)
          // but the platform brought it back into the open feed, drop the
          // terminal marker so it shows up under New again.
          if (prev.printStatus !== undefined
              && prev.printStatus !== 'shipped'
              && prev.printStatus !== 'cancelled') {
            order.printStatus = prev.printStatus;
          }
          if (prev.printedItems !== undefined) order.printedItems = prev.printedItems;
          if (prev.starred !== undefined) order.starred = prev.starred;
          if (prev.packingSlipPrintedAt) order.packingSlipPrintedAt = prev.packingSlipPrintedAt;
          if (prev.packingSlipCompletedAt) order.packingSlipCompletedAt = prev.packingSlipCompletedAt;
          if (prev.rates !== undefined) order.rates = prev.rates;
          if (prev.ratesUpdated !== undefined) order.ratesUpdated = prev.ratesUpdated;
          if (prev.iossAppliedAt !== undefined) order.iossAppliedAt = prev.iossAppliedAt;
          if (prev.purchaseUrl !== undefined) order.purchaseUrl = prev.purchaseUrl;
          // Re-attach cached printJobs by SKU so the in-progress page
          // doesn't have to re-resolve them after every sync.
          for (const it of (order.items || [])) {
            if (it?.sku && prev.printJobsBySku[it.sku]) {
              it.printJob = prev.printJobsBySku[it.sku];
            }
            if (it?.sku && prev.partsProgressBySku && prev.partsProgressBySku[it.sku]) {
              it.partsProgress = prev.partsProgressBySku[it.sku];
            }
          }
        } else {
          order.packageSize = 'suggested';
        }
      }
    }

    // Carry-forward: any order that was in state.orders but is NOT in this
    // sync's open feed needs a fate. Three cases:
    //   1. Order still appears in the platform's shipped-window feed →
    //      promote to printStatus='shipped' and attach tracking + shipped_at.
    //   2. Order is gone from BOTH feeds → cancellation/refund. Mark
    //      printStatus='cancelled' so the user can review on the dedicated
    //      tab instead of having it silently vanish.
    //   3. Order was already terminal-classified (shipped/cancelled) on a
    //      previous sync → preserve as-is (>90d-shipped orders fall off the
    //      shipped-window query, so we'd misclassify them as cancelled if
    //      we re-evaluated every time).
    // Tombstoned orders (root/cofounder soft-deleted via the trash icon)
    // are skipped here so a delete sticks.
    //
    // Safety guards on the cancellation branch — a transient open-feed
    // failure (rate-limit, 5xx, token glitch) returns an empty list rather
    // than throwing through Promise.allSettled, which would otherwise mass-
    // cancel every prior open order. We refuse to cancel when:
    //   (a) the platform errored this sync, or
    //   (b) the open feed came back empty while we had prior open orders
    //       (almost certainly an API anomaly, not 100% same-minute cancels).
    // In either case we still promote orders to shipped when shippedById has
    // positive evidence, and preserve the rest as-is for the next sync.
    const erroredPlatforms = new Set((result.errors || []).map(e => e.platform));
    for (const platform of ['etsy', 'ebay', 'medusa', 'tiktok']) {
      const newOpenIds = new Set((result.byPlatform[platform] || []).map(o => o.id));
      const prevOpenForPlatform = Object.values(prevOrders).filter(
        e => e.platform === platform && e.order.printStatus !== 'shipped' && e.order.printStatus !== 'cancelled'
      ).length;
      const cancellationsSuspect = erroredPlatforms.has(platform)
        || (newOpenIds.size === 0 && prevOpenForPlatform > 0);
      if (cancellationsSuspect) {
        const reason = erroredPlatforms.has(platform) ? 'fetch errored' : 'empty open feed with prior open orders';
        log(`Carry-forward: skipping ${platform} cancellation sweep (${reason}); preserving ${prevOpenForPlatform} prior open order(s)`);
      }
      const carried = [];
      for (const id of Object.keys(prevOrders)) {
        const entry = prevOrders[id];
        if (entry.platform !== platform) continue;
        if (newOpenIds.has(id)) continue;
        const prev = entry.order;
        try {
          if (orderLedger.isDeleted(platform, prev.orderId)) continue;
        } catch { /* non-fatal — fall through and keep the row */ }

        // Replacement orders are synthetic and never appear in a platform's
        // open feed. Carry them forward verbatim so the cancellation sweep
        // below doesn't false-mark them as cancelled on every sync.
        if (prev.isReplacement || (typeof prev.orderId === 'string' && prev.orderId.startsWith('REPL-'))) {
          carried.push(prev);
          continue;
        }

        if (prev.printStatus === 'shipped' || prev.printStatus === 'cancelled') {
          carried.push(prev);
          // Backfill the ledger for state.json rows that were marked cancelled
          // by a prior sync but never propagated to order_ledger (the board
          // reads from the DB, so without this they kept showing in "New").
          if (prev.printStatus === 'cancelled') {
            try { orderLedger.markCancelled(platform, prev.orderId, prev.cancelledTimestamp); }
            catch (e) { log(`Ledger markCancelled failed for ${platform}/${prev.orderId}: ${e.message}`); }
          }
          continue;
        }
        const shipped = shippedById.get(id);
        if (shipped) {
          carried.push({
            ...prev,
            printStatus: 'shipped',
            state: 'shipped',
            isShipped: true,
            trackingNumber: shipped.trackingNumber || prev.trackingNumber || null,
            shippedAt: shipped.shippedAt || Date.now(),
          });
        } else if (cancellationsSuspect) {
          carried.push(prev);
        } else {
          carried.push({ ...prev, printStatus: 'cancelled', state: 'cancelled' });
          try { orderLedger.markCancelled(platform, prev.orderId, prev.cancelledTimestamp); }
          catch (e) { log(`Ledger markCancelled failed for ${platform}/${prev.orderId}: ${e.message}`); }
        }
      }
      if (carried.length > 0) {
        result.byPlatform[platform] = [...(result.byPlatform[platform] || []), ...carried];
      }
    }

    // Update state
    state.orders = {
      etsy: result.byPlatform.etsy,
      ebay: result.byPlatform.ebay,
      medusa: result.byPlatform.medusa,
      tiktok: result.byPlatform.tiktok || []
    };
    state.lastSync.orders = result.syncedAt;
    saveState(state);

    const counts = ['etsy', 'ebay', 'medusa', 'tiktok']
      .map(p => `${(result.byPlatform[p] || []).length} ${p.charAt(0).toUpperCase() + p.slice(1)}`)
      .join(', ');
    log(`Orders synced: ${counts}`);

    // Mirror into the durable ledger for analytics + payouts. Non-fatal —
    // if this blows up, the orders board must still work.
    try {
      const r = orderLedger.upsertOrders(result.orders);
      if (r.inserted || r.updated || r.shippedTransitions) {
        log(`Ledger: +${r.inserted} new, ${r.updated} updated, ${r.shippedTransitions} shipped transitions`);
      }
      // Always call (even with 0) so the date check resets the counter when
      // local midnight passes between syncs without any new orders.
      bumpDailyNewOrders(r.inserted || 0);
    } catch (e) {
      log(`Ledger upsert failed: ${e.message}`);
    }

    // Shipped-window upsert: same data we used above to classify carry-
    // forwards, fed through the ledger. Flips shipped_at on transition
    // and refreshes last_polled_at.
    try {
      const r = orderLedger.upsertOrders(shippedRes.orders || []);
      if (r.inserted || r.shippedTransitions) {
        log(`Shipped-window: +${r.inserted} new (shipped-first-seen), ${r.shippedTransitions} transitions from ${(shippedRes.orders || []).length} shipped orders`);
      }
    } catch (e) {
      log(`Shipped-window upsert failed: ${e.message}`);
    }

    // Etsy's API omits IOSS. Immediately after the ledger commit, scan newly
    // observed international Etsy orders in the signed-in CDP browser. Each
    // order is committed before the crawler advances to the next one.
    try {
      const puppeteerQueue = require('./puppeteer-queue');
      const etsyIossBrowser = require('./etsy-ioss-browser');
      const summary = await puppeteerQueue.enqueue({
        label: 'etsy-ioss-post-sync',
        fn: () => etsyIossBrowser.scanPendingOrders({ limit: 25 }),
      });
      const scanned = Number(summary?.scanned || 0);
      if (scanned > 0) log(`[etsy-ioss] post-sync lookup processed ${scanned} international Etsy order(s)`);
    } catch (e) {
      log(`[etsy-ioss] post-sync lookup deferred: ${String(e?.message || e).replace(/IM\s*[- ]?\s*\d{10}/gi, '[redacted]')}`);
    }

    // Third pass: fees. Both platforms settle fees over days, not at order
    // time, so a fresh row rarely has fees yet. A 14-day rolling re-fetch
    // catches (a) new orders we just synced and (b) post-sale adjustments
    // (refunds, final-value-fee recalcs) that landed since the last pass.
    // Non-fatal: keep sync working if either API hiccups.
    try {
      const now = Date.now();
      const fromMs = now - 14 * 24 * 3600 * 1000;
      const [etsyFees, ebayFees] = await Promise.allSettled([
        platformFees.fetchEtsyFeesForRange({ fromMs, toMs: now }),
        platformFees.fetchEbayFeesForRange({ fromMs, toMs: now }),
      ]);
      if (etsyFees.status === 'fulfilled') {
        const r = platformFees.applyFees('etsy', etsyFees.value, 'etsy_ledger');
        if (r.updated) log(`Fees (etsy): ${r.updated} rows updated, ${r.skipped} unmatched`);
      } else {
        log(`Fees (etsy) failed: ${etsyFees.reason?.message}`);
      }
      if (ebayFees.status === 'fulfilled') {
        const r = platformFees.applyFees('ebay', ebayFees.value, 'ebay_finances');
        if (r.updated) log(`Fees (ebay): ${r.updated} rows updated, ${r.skipped} unmatched`);
      } else {
        log(`Fees (ebay) failed: ${ebayFees.reason?.message}`);
      }
    } catch (e) {
      log(`Fee sync failed: ${e.message}`);
    }

    return {
      orders: result.orders,
      etsy: result.byPlatform.etsy,
      ebay: result.byPlatform.ebay,
      medusa: result.byPlatform.medusa,
      tiktok: result.byPlatform.tiktok || [],
      errors: result.errors,
      syncedAt: result.syncedAt
    };
  } catch (e) {
    log(`Error syncing orders: ${e.message}`);
    throw e;
  } finally {
    orderSyncInFlight = false;
  }
}

// Sync inventory from Google Sheets
async function syncInventory() {
  log('Syncing inventory from Google Sheets...');
  const state = loadState();

  try {
    // Run the check_parts.py script (local copy with local venv)
    const { stdout } = await execAsync(
      '.venv/bin/python3 check_parts.py --json',
      { cwd: __dirname, shell: '/bin/bash' }
    );

    const result = JSON.parse(stdout);

    // Transform to inventory format
    state.inventory = result.new_requests || [];
    state.lastSync.inventory = new Date().toISOString();
    saveState(state);

    log(`Inventory synced: ${state.inventory.length} items`);
    return state.inventory;
  } catch (e) {
    log(`Error syncing inventory: ${e.message}`);
    throw e;
  }
}

// Paths that don't require authentication — login page + its assets, the
// login API itself, health check, and a handful of static brand assets that
// the login page pulls in before a session exists.
const PUBLIC_PATHS = new Set([
  '/login.html', '/login.js',
  '/api/auth/login',
  '/api/health',
  '/style.css',
  '/favicon.ico', '/favicon-16.png', '/favicon-32.png', '/favicon-256.png',
  '/apple-touch-icon.png',
  '/Props_Menu_Light_Full.png', '/Props_Menu_Icon_Light.png',
  // Thumbnail renderer page — headless Chrome (driven by scripts/render-thumbnails.js)
  // loads this without a session. The page itself only runs Three.js on a
  // client-supplied STL buffer, so there's nothing sensitive to gate.
  '/render-stl.html',
]);

// Public path PREFIXES (matched with startsWith). Same rationale as the set
// above — used for vendored static asset folders where exhaustively listing
// every file is tedious.
const PUBLIC_PATH_PREFIXES = [
  '/vendor/three/',
];

// Map a URL path to a nav page ID for role-based gating. Only HTML routes
// are gated here — static JS/CSS inherit access from the page that loads
// them, so we don't need a map entry per script file.
function pageIdForUrl(urlPath) {
  if (urlPath === '/' || urlPath === '/index.html') return auth.PAGES.DASHBOARD;
  if (urlPath === '/orders.html') return auth.PAGES.ORDERS;
  if (urlPath === '/inventory.html') return auth.PAGES.INVENTORY;
  if (urlPath === '/catalog.html') return auth.PAGES.CATALOG;
  if (urlPath === '/analytics.html') return auth.PAGES.ANALYTICS;
  if (urlPath === '/payouts.html') return auth.PAGES.PAYOUTS;
  if (urlPath === '/accounting.html') return auth.PAGES.ACCOUNTING;
  if (urlPath === '/permissions.html') return auth.PAGES.PERMISSIONS;
  if (urlPath === '/royalties.html') return auth.PAGES.ROYALTIES;
  if (urlPath === '/printer.html') return auth.PAGES.PRINTER;
  if (urlPath === '/inbox.html') return auth.PAGES.INBOX;
  if (urlPath === '/jobs.html') return auth.PAGES.JOBS;
  if (urlPath === '/backups.html') return auth.PAGES.BACKUPS;
  if (urlPath === '/affiliates.html') return auth.PAGES.AFFILIATES;
  if (urlPath === '/api-keys.html') return auth.PAGES.APIKEYS;
  if (urlPath === '/tickets.html') return auth.PAGES.TICKETS;
  return null;
}

// Non-GET requests to these API prefixes require an admin role (root or
// cofounder). Keeps builders read-only on the catalog / ledger / analytics
// surfaces they can see but must not mutate. Royalties has no current
// mutations but is listed defensively so any future write endpoint inherits
// the gate by default. Listings imports/creates touch master data on Etsy/
// eBay/Medusa — admin-only.
const ADMIN_WRITE_PREFIXES = [
  '/api/catalog/', '/api/catalog',
  '/api/ledger/',
  '/api/bom/',
  '/api/payouts/',
  '/api/analytics/',
  '/api/accounting/',
  '/api/integrations/',
  '/api/shipping-costs/',
  '/api/royalties/',
  '/api/listings/',
  '/api/backups/',
];

function requiresAdminWrite(method, urlPath) {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false;
  return ADMIN_WRITE_PREFIXES.some(p => urlPath === p || urlPath.startsWith(p));
}

// Renders a minimal 403 HTML page. Styled to match the app's dark theme so
// it doesn't look like a server error — just a clear "no access".
function send403Html(res, message) {
  res.writeHead(403, { 'Content-Type': 'text/html' });
  res.end(
    '<!doctype html><html><head><meta charset="utf-8"><title>403 · Mission Control</title>' +
    '<style>body{background:#000;color:#fff;font-family:-apple-system,Inter,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}' +
    '.box{background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.1);border-radius:12px;padding:28px 32px;max-width:360px}' +
    'h1{font-size:16px;margin:0 0 8px;letter-spacing:0.04em;text-transform:uppercase;color:rgba(255,255,255,0.6)}' +
    'p{font-size:14px;margin:0 0 16px;color:rgba(255,255,255,0.8)}' +
    'a{color:#7aa8ff;font-size:13px;text-decoration:none}a:hover{text-decoration:underline}</style></head>' +
    '<body><div class="box"><h1>Access denied</h1><p>' + message + '</p>' +
    '<a href="/">← Back to dashboard</a></div></body></html>'
  );
}

// When a user signs in with a temp password (just onboarded, or admin reset),
// they're locked to /change-password.html and a tiny set of API calls until
// they pick their own password. Static asset loads still pass through so the
// page can actually render.
const MUST_CHANGE_ALLOWED_PATHS = new Set([
  '/change-password.html',
  '/change-password.js',
  '/api/auth/me',
  '/api/auth/logout',
]);

function isStaticAssetPath(urlPath) {
  return /\.(css|js|png|jpe?g|gif|svg|ico|woff2?|ttf|otf|webp)$/i.test(urlPath);
}

// Gatekeeper — runs before any route logic. Returns true to continue, false
// if it already sent a response (e.g. redirected or 401/403).
function enforceAuth(req, res, urlPath) {
  auth.authenticate(req);

  if (PUBLIC_PATHS.has(urlPath)) return true;
  if (PUBLIC_PATH_PREFIXES.some(p => urlPath.startsWith(p))) return true;

  const isApi = urlPath.startsWith('/api/');

  if (!req.auth) {
    if (isApi) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthenticated' }));
    } else {
      const next = encodeURIComponent(req.url);
      res.writeHead(302, { Location: '/login.html?next=' + next });
      res.end();
    }
    return false;
  }

  // First-login lockdown — anyone with must_change_password is pinned to
  // /change-password.html until PATCH /api/auth/me clears the flag.
  if (req.auth.user.must_change_password) {
    const allowed =
      MUST_CHANGE_ALLOWED_PATHS.has(urlPath) ||
      isStaticAssetPath(urlPath);
    if (!allowed) {
      if (isApi) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error: 'must_change_password',
          message: 'Set a new password before continuing.',
        }));
      } else {
        res.writeHead(302, { Location: '/change-password.html' });
        res.end();
      }
      return false;
    }
  }

  // User-management API surface is root-only, with one carve-out:
  // /api/users/directory returns a username+display_name list for dropdowns
  // and is safe for any authenticated user to read.
  if (urlPath === '/api/users' || urlPath.startsWith('/api/users/')) {
    if (urlPath === '/api/users/directory') return true;
    if (!auth.isRoot(req.auth.roles)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'forbidden — root role required' }));
      return false;
    }
    return true;
  }

  // Admin-write API surface — builders (and collabs) may read catalog/ledger/etc.
  // but never mutate them.
  if (requiresAdminWrite(req.method, urlPath) && !auth.isAdmin(req.auth.roles)) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'forbidden — admin role required' }));
    return false;
  }

  // Page-level gating for HTML routes. If the user doesn't have access,
  // redirect them to their role's landing page rather than hitting a dead
  // end — covers the "collab types /analytics.html" case and the "?next=
  // pointed at a forbidden page" case after login in one spot.
  const pageId = pageIdForUrl(urlPath);
  if (pageId && !auth.canAccessPage(req.auth.roles, pageId)) {
    const landing = auth.defaultLandingFor(req.auth.roles);
    // Never redirect to the same URL — if the landing itself is forbidden
    // (shouldn't happen) fall back to a real 403 so we don't loop.
    if (landing && landing !== urlPath) {
      res.writeHead(302, { Location: landing });
      res.end();
      return false;
    }
    send403Html(res, 'Your account doesn\'t have access to this page.');
    return false;
  }

  return true;
}

// Read the full request body into a string. Used by POST/PATCH auth endpoints
// so we can JSON-parse without pulling in a framework.
function readBody(req) {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', (chunk) => {
      buf += chunk;
      // Hard cap at 1 MB for auth/user endpoints — protects against runaway input.
      if (buf.length > 1024 * 1024) {
        reject(new Error('request body too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(buf));
    req.on('error', reject);
  });
}

// Dispatch /api/auth/* and /api/users/* here so we don't bloat the main
// if/else chain below. Returns true if it handled the request.
async function handleAuthRoutes(req, res, urlPath) {
  // --- /api/auth/login ---
  if (urlPath === '/api/auth/login' && req.method === 'POST') {
    try {
      const body = JSON.parse(await readBody(req) || '{}');
      const result = auth.attemptLogin(body.username, body.password, {
        userAgent: req.headers['user-agent'],
        ip: req.socket && req.socket.remoteAddress,
      });
      if (!result) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Wrong username/email or password.' }));
        return true;
      }
      // If the user is on a temp password (just onboarded, or admin reset),
      // skip the role landing and force them to change it first.
      const landingUrl = result.user.must_change_password
        ? '/change-password.html'
        : auth.defaultLandingFor(result.roles);
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Set-Cookie': auth.buildSessionCookie(req, result.session.id, result.session.expiresAt),
      });
      res.end(JSON.stringify({
        user: auth.publicUserShape(result.user, result.roles),
        landing_url: landingUrl,
      }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return true;
  }

  // --- /api/auth/logout ---
  if (urlPath === '/api/auth/logout' && req.method === 'POST') {
    if (req.auth) auth.closeSession(req.auth.sessionId);
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Set-Cookie': auth.buildClearCookie(req),
    });
    res.end(JSON.stringify({ ok: true }));
    return true;
  }

  // --- /api/auth/me ---
  if (urlPath === '/api/auth/me' && req.method === 'GET') {
    if (!req.auth) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthenticated' }));
      return true;
    }
    const pages = Array.from(auth.effectivePages(req.auth.roles));
    const landingUrl = req.auth.user.must_change_password
      ? '/change-password.html'
      : auth.defaultLandingFor(req.auth.roles);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      user: auth.publicUserShape(req.auth.user, req.auth.roles),
      pages,
      capabilities: {
        isRoot: auth.isRoot(req.auth.roles),
        isAdmin: auth.isAdmin(req.auth.roles),
        downloadPrinting: useDownloadPrinting(),
      },
      landing_url: landingUrl,
    }));
    return true;
  }

  // --- /api/auth/me PATCH — self-service account settings ---
  // Lets any authenticated user update their own display_name, email, or
  // password. During first-login setup (must_change_password=true) the user
  // also picks their permanent `username`; we skip the current_password
  // re-auth in that case because the temp password they signed in with
  // moments ago is sufficient proof. Successful password changes revoke every
  // OTHER session so stolen cookies on old devices die.
  if (urlPath === '/api/auth/me' && req.method === 'PATCH') {
    try {
      const body = JSON.parse(await readBody(req) || '{}');
      const userId = req.auth.user.id;
      const isFirstLogin = !!req.auth.user.must_change_password;

      if (typeof body.display_name === 'string') {
        usersDb.updateDisplayName(userId, body.display_name.trim() || null);
      }
      if ('email' in body) {
        const cleanEmail = auth.normalizeEmail(body.email);
        if (cleanEmail) auth.validateEmail(cleanEmail);
        usersDb.updateEmail(userId, cleanEmail);
      }
      // Username can only be set during first-login setup. After that it's
      // immutable (admins don't rename users from this endpoint either).
      if (typeof body.username === 'string' && body.username.length > 0) {
        if (!isFirstLogin) {
          throw new Error('Username can only be set during account setup.');
        }
        auth.setOwnUsername(userId, body.username);
      }
      if (typeof body.new_password === 'string' && body.new_password.length > 0) {
        if (!isFirstLogin) {
          if (typeof body.current_password !== 'string' || !body.current_password) {
            throw new Error('Current password is required to set a new one.');
          }
          const fresh = usersDb.getUserById(userId);
          if (!auth.verifyPassword(body.current_password, fresh.password_hash, fresh.password_salt)) {
            throw new Error('Current password is incorrect.');
          }
        }
        if (body.new_password.length < 8) {
          throw new Error('New password must be at least 8 characters.');
        }
        const { hash, salt } = auth.hashPassword(body.new_password);
        usersDb.updatePassword(userId, { passwordHash: hash, passwordSalt: salt });
        // First-login gate: a successful change clears the flag so the user
        // can leave /change-password.html.
        if (isFirstLogin) usersDb.setMustChangePassword(userId, false);
        // Kick every other device; keep the current session alive.
        usersDb.deleteSessionsForUserExcept(userId, req.auth.sessionId);
      }
      const updated = usersDb.getUserById(userId);
      const roles = usersDb.getRoles(userId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ user: auth.publicUserShape(updated, roles) }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return true;
  }

  // --- /api/todos — per-user to-do list ---
  // Each authenticated user sees only their own rows. Title cap is 500 chars
  // (longer than any reasonable to-do, short enough to keep one row tidy on
  // disk). PATCH accepts partial updates to title or done.
  if (urlPath === '/api/todos' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ todos: usersDb.listTodos(req.auth.user.id) }));
    return true;
  }
  if (urlPath === '/api/todos' && req.method === 'POST') {
    try {
      const body = JSON.parse(await readBody(req) || '{}');
      const title = String(body.title == null ? '' : body.title).trim();
      if (!title) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'title required' }));
        return true;
      }
      if (title.length > 500) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'title too long (max 500)' }));
        return true;
      }
      const todo = usersDb.createTodo(req.auth.user.id, title);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ todo: { ...todo, done: !!todo.done } }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return true;
  }
  {
    const m = urlPath.match(/^\/api\/todos\/(\d+)$/);
    if (m && (req.method === 'PATCH' || req.method === 'DELETE')) {
      const id = Number(m[1]);
      if (req.method === 'DELETE') {
        const ok = usersDb.deleteTodo(req.auth.user.id, id);
        res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(ok ? { ok: true } : { error: 'not found' }));
        return true;
      }
      try {
        const body = JSON.parse(await readBody(req) || '{}');
        const patch = {};
        if (typeof body.title === 'string') {
          const t = body.title.trim();
          if (!t || t.length > 500) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid title' }));
            return true;
          }
          patch.title = t;
        }
        if (typeof body.done === 'boolean') patch.done = body.done;
        const updated = usersDb.updateTodo(req.auth.user.id, id, patch);
        if (!updated) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'not found' }));
          return true;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ todo: { ...updated, done: !!updated.done } }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return true;
    }
  }

  // --- /api/users/directory (any authenticated user) ---
  // Lightweight user list for populating dropdowns (e.g. the catalog's
  // product author field). Returns username + display_name only — no
  // emails, roles, or timestamps. Safe to expose to any signed-in user.
  if (urlPath === '/api/users/directory' && req.method === 'GET') {
    const users = usersDb.listUsers()
      .filter(u => u.is_active)
      .map(u => ({ username: u.username, display_name: u.display_name || u.username }));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ users }));
    return true;
  }

  // --- /api/users (root-only; already enforced in middleware) ---
  if (urlPath === '/api/users' && req.method === 'GET') {
    const users = usersDb.listUsers().map(u => auth.publicUserShape(u, u.roles));
    // Role→pages map, shipped alongside users so the panel can render the
    // access matrix without a second round trip. Order-preserving: keeping
    // the PAGE_LABELS key order gives the client a stable column order.
    const pages = Object.keys(auth.PAGE_LABELS).map((id) => ({ id, label: auth.PAGE_LABELS[id] }));
    const matrix = {};
    for (const role of auth.ALL_ROLES) {
      const set = auth.ROLE_PAGES[role] || new Set();
      matrix[role] = pages.map(p => set.has(p.id));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      users,
      assignable_roles: auth.ASSIGNABLE_ROLES,
      role_matrix: { roles: auth.ALL_ROLES, pages, matrix },
    }));
    return true;
  }

  if (urlPath === '/api/users' && req.method === 'POST') {
    try {
      const body = JSON.parse(await readBody(req) || '{}');
      // Onboarding flow: admin supplies display_name + email only. The server
      // generates a temp password and uses the email as the placeholder
      // username; the user picks a real username + password during their
      // first sign-in.
      const password = onboarding.generatePassword();
      const userId = auth.createOnboardingUser({
        displayName: body.display_name,
        email: body.email,
        password,
        roles: body.roles || [],
      });
      const user = usersDb.getUserById(userId);
      const roles = usersDb.getRoles(userId);
      // Best-effort: failures here don't roll back the user record. The admin
      // sees what didn't ship via warnings[] so they can retry manually.
      const onboardingResult = await onboarding.runOnboarding({
        email: user.email,
        displayName: user.display_name,
        password,
      });
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        user: auth.publicUserShape(user, roles),
        onboarding: onboardingResult,
      }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return true;
  }

  const userMatch = urlPath.match(/^\/api\/users\/(\d+)$/);
  if (userMatch) {
    const userId = Number(userMatch[1]);
    const target = usersDb.getUserById(userId);
    if (!target) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'User not found.' }));
      return true;
    }

    if (req.method === 'PATCH') {
      try {
        const body = JSON.parse(await readBody(req) || '{}');
        if (typeof body.display_name === 'string') {
          usersDb.updateDisplayName(userId, body.display_name);
        }
        if ('email' in body) {
          // Accept null / '' to clear, string to set.
          const cleanEmail = auth.normalizeEmail(body.email);
          if (cleanEmail) auth.validateEmail(cleanEmail);
          usersDb.updateEmail(userId, cleanEmail);
        }
        if ('venmo_username' in body) {
          // Accept null / '' to clear; updateVenmoUsername strips a leading '@'.
          usersDb.updateVenmoUsername(userId, body.venmo_username);
        }
        if (Array.isArray(body.roles)) {
          // Refuse to demote the root user — they can never lose the root role here.
          const isTargetRoot = usersDb.getRoles(userId).includes('root');
          if (isTargetRoot) {
            throw new Error('Cannot modify roles on the root user.');
          }
          const clean = auth.sanitizeRoles(body.roles, { allowRoot: false });
          usersDb.setRoles(userId, clean);
        }
        if (typeof body.is_active === 'boolean') {
          if (usersDb.getRoles(userId).includes('root') && !body.is_active) {
            throw new Error('Cannot deactivate the root user.');
          }
          usersDb.setActive(userId, body.is_active);
          if (!body.is_active) usersDb.deleteSessionsForUser(userId);
        }
        if (typeof body.password === 'string' && body.password.length > 0) {
          auth.resetUserPassword(userId, body.password);
        }
        const updated = usersDb.getUserById(userId);
        const roles = usersDb.getRoles(userId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ user: auth.publicUserShape(updated, roles) }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return true;
    }

    if (req.method === 'DELETE') {
      try {
        usersDb.deleteUser(userId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return true;
    }
  }

  return false;
}

// ---------------------------------------------------------------------------
// API keys page (root-only, double-gated)
//
// On top of the cookie session enforced by enforceAuth, every request to
// /api-keys.html, /api-keys.js, and /api/api-keys* must satisfy a second
// HTTP Basic Auth challenge with the *root* user's username + password.
// The browser shows its native credential popup (not a web modal); creds
// are sent on every subsequent request to the same realm without prompting
// again, so the page works normally once the user authenticates once per
// browser session.
//
// Returns true if it handled the request, false otherwise.
async function handleApiKeysRoutes(req, res, urlPath) {
  if (!auth.verifyRootBasicAuth(req)) {
    auth.challengeBasicAuth(res, 'Root credentials required.');
    return true;
  }

  // Static page + its script — same Basic Auth realm so the browser reuses
  // the credentials it already cached for the .html.
  if (urlPath === '/api-keys.html' && req.method === 'GET') {
    serveFile(res, path.join(__dirname, 'public', 'api-keys.html'),
      'text/html', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
    return true;
  }
  if (urlPath === '/api-keys.js' && req.method === 'GET') {
    serveFile(res, path.join(__dirname, 'public', 'api-keys.js'),
      'application/javascript', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
    return true;
  }

  // Read all sections.
  if (urlPath === '/api/api-keys' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ tokens: tokenManager.getAll() }));
    return true;
  }

  // Patch a single field on a section. Body: { field, value }.
  // Only fields that already exist on the section are accepted, so a typo
  // can't silently create a phantom field.
  const m = urlPath.match(/^\/api\/api-keys\/([a-z0-9_-]+)$/);
  if (m && req.method === 'PATCH') {
    const platform = m[1];
    try {
      const body = JSON.parse(await readBody(req) || '{}');
      const { field, value } = body;
      if (typeof field !== 'string' || !field) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'field is required' }));
        return true;
      }
      const all = tokenManager.getAll();
      if (!all[platform]) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `unknown platform: ${platform}` }));
        return true;
      }
      if (!Object.prototype.hasOwnProperty.call(all[platform], field)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `unknown field "${field}" on ${platform}` }));
        return true;
      }
      tokenManager.updateField(platform, field, value);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return true;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found' }));
  return true;
}

// Simple HTTP request handler
function handleRequest(req, res) {
  log(`${req.method} ${req.url}`);

  // CORS headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(200);
    res.end();
    return;
  }

  // Strip query string for routing
  const urlPath = req.url.split('?')[0];

  // Authentication / authorization gate. If it returns false, a response was
  // already sent (401, 302 → /login, or 403) and we stop here.
  if (!enforceAuth(req, res, urlPath)) return;

  // Handle /api/auth/* and /api/users/* early so they don't have to wedge
  // into the giant if/else chain below.
  handleAuthRoutes(req, res, urlPath).then(async (handled) => {
    if (handled) return;
    // Inbox API lives in its own module; route there before falling into the
    // legacy if/else chain.
    if (urlPath === '/api/inbox' || urlPath.startsWith('/api/inbox/')) {
      try {
        const took = await inboxApi.route(req, res, urlPath);
        if (took) return;
      } catch (e) {
        log(`Inbox API error: ${e.message}`);
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'inbox internal error' }));
        }
        return;
      }
    }
    // API keys page + JSON endpoints — guarded by an extra HTTP Basic Auth
    // challenge (browser-native popup) on top of the cookie session, and
    // accepted only for users with the `root` role.
    if (urlPath === '/api-keys.html' ||
        urlPath === '/api-keys.js' ||
        urlPath === '/api/api-keys' ||
        urlPath.startsWith('/api/api-keys/')) {
      try {
        const took = await handleApiKeysRoutes(req, res, urlPath);
        if (took) return;
      } catch (e) {
        log(`API keys route error: ${e.message}`);
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'internal error' }));
        }
        return;
      }
    }
    routeRequest(req, res, urlPath);
  }).catch((e) => {
    log(`Auth route error: ${e.message}`);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'internal error' }));
    }
  });
}

// The original routing chain, unchanged. Extracted into its own function so
// the new auth/user routes above can short-circuit before falling through.
function routeRequest(req, res, urlPath) {

  // Route handling
  if (urlPath === '/' || urlPath === '/index.html') {
    serveFile(res, path.join(__dirname, 'public', 'index.html'), 'text/html');
  } else if (urlPath === '/orders.html') {
    serveFile(res, path.join(__dirname, 'public', 'orders.html'), 'text/html');
  } else if (urlPath === '/inventory.html') {
    serveFile(res, path.join(__dirname, 'public', 'inventory.html'), 'text/html');
  } else if (urlPath === '/inbox.html') {
    serveFile(res, path.join(__dirname, 'public', 'inbox.html'), 'text/html');
  } else if (urlPath === '/inbox.js') {
    serveFile(res, path.join(__dirname, 'public', 'inbox.js'), 'application/javascript', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  } else if (urlPath === '/jobs.html') {
    serveFile(res, path.join(__dirname, 'public', 'jobs.html'), 'text/html');
  } else if (urlPath === '/jobs.js') {
    serveFile(res, path.join(__dirname, 'public', 'jobs.js'), 'application/javascript', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  } else if (urlPath === '/tickets.html') {
    serveFile(res, path.join(__dirname, 'public', 'tickets.html'), 'text/html');
  } else if (urlPath === '/tickets.js') {
    serveFile(res, path.join(__dirname, 'public', 'tickets.js'), 'application/javascript', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  } else if (urlPath === '/backups.html') {
    serveFile(res, path.join(__dirname, 'public', 'backups.html'), 'text/html');
  } else if (urlPath === '/backups.js') {
    serveFile(res, path.join(__dirname, 'public', 'backups.js'), 'application/javascript', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  } else if (urlPath === '/affiliates.html') {
    serveFile(res, path.join(__dirname, 'public', 'affiliates.html'), 'text/html');
  } else if (urlPath === '/affiliates.js') {
    serveFile(res, path.join(__dirname, 'public', 'affiliates.js'), 'application/javascript', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  } else if (urlPath === '/jobs.css') {
    serveFile(res, path.join(__dirname, 'public', 'jobs.css'), 'text/css', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  } else if (urlPath === '/style.css') {
    serveFile(res, path.join(__dirname, 'public', 'style.css'), 'text/css', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  } else if (urlPath === '/logo.png') {
    serveFile(res, path.join(__dirname, 'public', 'logo.png'), 'image/png');
  } else if (urlPath === '/PropsMenu_Logo.png') {
    serveFile(res, path.join(__dirname, 'public', 'PropsMenu_Logo.png'), 'image/png');
  } else if (urlPath === '/Props_Menu_Light_Full.png') {
    serveFile(res, path.join(__dirname, 'public', 'Props_Menu_Light_Full.png'), 'image/png');
  } else if (urlPath === '/Props_Menu_Icon_Light.png') {
    serveFile(res, path.join(__dirname, 'public', 'Props_Menu_Icon_Light.png'), 'image/png');
  } else if (urlPath === '/favicon.ico') {
    serveFile(res, path.join(__dirname, 'public', 'favicon.ico'), 'image/x-icon');
  } else if (urlPath === '/favicon-16.png') {
    serveFile(res, path.join(__dirname, 'public', 'favicon-16.png'), 'image/png');
  } else if (urlPath === '/favicon-32.png') {
    serveFile(res, path.join(__dirname, 'public', 'favicon-32.png'), 'image/png');
  } else if (urlPath === '/favicon-256.png') {
    serveFile(res, path.join(__dirname, 'public', 'favicon-256.png'), 'image/png');
  } else if (urlPath === '/apple-touch-icon.png') {
    serveFile(res, path.join(__dirname, 'public', 'apple-touch-icon.png'), 'image/png');
  } else if (urlPath === '/packing-slip-preview.html') {
    serveFile(res, path.join(__dirname, 'public', 'packing-slip-preview.html'), 'text/html', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  } else if (urlPath === '/catalog.html') {
    serveFile(res, path.join(__dirname, 'public', 'catalog.html'), 'text/html');
  } else if (urlPath === '/catalog.js') {
    serveFile(res, path.join(__dirname, 'public', 'catalog.js'), 'application/javascript', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  } else if (urlPath === '/ams-modal.js') {
    serveFile(res, path.join(__dirname, 'public', 'ams-modal.js'), 'application/javascript', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  } else if (urlPath === '/hms-codes.js') {
    serveFile(res, path.join(__dirname, 'public', 'hms-codes.js'), 'application/javascript', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  } else if (urlPath === '/send-to-printer.js') {
    serveFile(res, path.join(__dirname, 'public', 'send-to-printer.js'), 'application/javascript', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  } else if (urlPath === '/printers.js') {
    serveFile(res, path.join(__dirname, 'public', 'printers.js'), 'application/javascript', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  } else if (urlPath === '/printer.html') {
    serveFile(res, path.join(__dirname, 'public', 'printer.html'), 'text/html');
  } else if (urlPath === '/printer.js') {
    serveFile(res, path.join(__dirname, 'public', 'printer.js'), 'application/javascript', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  } else if (urlPath === '/app.js') {
    serveFile(res, path.join(__dirname, 'public', 'app.js'), 'application/javascript', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  } else if (urlPath === '/shell.js') {
    serveFile(res, path.join(__dirname, 'public', 'shell.js'), 'application/javascript', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  } else if (urlPath === '/notifications.js') {
    serveFile(res, path.join(__dirname, 'public', 'notifications.js'), 'application/javascript', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  } else if (urlPath === '/dashboard.js') {
    serveFile(res, path.join(__dirname, 'public', 'dashboard.js'), 'application/javascript', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  } else if (urlPath === '/analytics.html') {
    serveFile(res, path.join(__dirname, 'public', 'analytics.html'), 'text/html');
  } else if (urlPath === '/analytics.js') {
    serveFile(res, path.join(__dirname, 'public', 'analytics.js'), 'application/javascript', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  } else if (urlPath === '/payouts.html') {
    serveFile(res, path.join(__dirname, 'public', 'payouts.html'), 'text/html');
  } else if (urlPath === '/payouts.js') {
    serveFile(res, path.join(__dirname, 'public', 'payouts.js'), 'application/javascript', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  } else if (urlPath === '/accounting.html') {
    serveFile(res, path.join(__dirname, 'public', 'accounting.html'), 'text/html');
  } else if (urlPath === '/accounting.js') {
    serveFile(res, path.join(__dirname, 'public', 'accounting.js'), 'application/javascript', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  } else if (urlPath === '/login.html') {
    serveFile(res, path.join(__dirname, 'public', 'login.html'), 'text/html', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  } else if (urlPath === '/login.js') {
    serveFile(res, path.join(__dirname, 'public', 'login.js'), 'application/javascript', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  } else if (urlPath === '/change-password.html') {
    serveFile(res, path.join(__dirname, 'public', 'change-password.html'), 'text/html', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  } else if (urlPath === '/change-password.js') {
    serveFile(res, path.join(__dirname, 'public', 'change-password.js'), 'application/javascript', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  } else if (urlPath === '/permissions.html') {
    serveFile(res, path.join(__dirname, 'public', 'permissions.html'), 'text/html');
  } else if (urlPath === '/permissions.js') {
    serveFile(res, path.join(__dirname, 'public', 'permissions.js'), 'application/javascript', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  } else if (urlPath === '/royalties.html') {
    serveFile(res, path.join(__dirname, 'public', 'royalties.html'), 'text/html');
  } else if (urlPath === '/royalties.js') {
    serveFile(res, path.join(__dirname, 'public', 'royalties.js'), 'application/javascript', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  } else if (urlPath === '/auth-gate.js') {
    serveFile(res, path.join(__dirname, 'public', 'auth-gate.js'), 'application/javascript', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  } else if (urlPath === '/stl-thumb.js') {
    serveFile(res, path.join(__dirname, 'public', 'stl-thumb.js'), 'application/javascript', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  } else if (urlPath === '/color-preview.js') {
    serveFile(res, path.join(__dirname, 'public', 'color-preview.js'), 'application/javascript', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  } else if (urlPath === '/render-stl.html') {
    // Internal renderer page used by scripts/render-thumbnails.js. Safe to
    // expose in the browser for debugging individual STLs.
    serveFile(res, path.join(__dirname, 'public', 'render-stl.html'), 'text/html', { 'Cache-Control': 'no-cache, no-store, must-revalidate' });
  } else if (urlPath.startsWith('/vendor/three/')) {
    // Vendored Three.js modules (ESM). Path-component whitelist to stop any
    // "../" escape — only .js files directly under /vendor/three/ are served.
    const name = urlPath.slice('/vendor/three/'.length);
    if (!/^[A-Za-z0-9._-]+\.js$/.test(name)) {
      res.writeHead(404); res.end('Not found'); return;
    }
    serveFile(res, path.join(__dirname, 'public', 'vendor', 'three', name), 'application/javascript', { 'Cache-Control': 'public, max-age=86400' });
  } else if (urlPath.match(/^\/thumbnails\/[A-Za-z0-9_-]+\.png$/)) {
    // Rendered STL thumbnail — one PNG per part_id at data/thumbnails/<id>.png.
    // 404 is expected for parts whose thumbnail hasn't been rendered yet; the
    // hover UI falls back to a placeholder in that case.
    const name = urlPath.slice('/thumbnails/'.length);
    serveFile(res, path.join(__dirname, 'data', 'thumbnails', name), 'image/png', { 'Cache-Control': 'no-cache, must-revalidate' });
  } else if (urlPath.match(/^\/jobs-thumbnails\/\d+\.(png|jpg|jpeg|webp|gif)$/)) {
    // Job thumbnail — uploaded by root in the New/Edit Job modal. Filename is
    // <jobId>.<ext> (see design-jobs.writeThumbnailFromDataUrl). We pick the
    // content-type by extension; serveFile handles the 404 if the file is
    // missing (e.g. job has no thumbnail yet).
    const name = urlPath.slice('/jobs-thumbnails/'.length);
    const ext = name.split('.').pop().toLowerCase();
    const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg'
      : ext === 'webp' ? 'image/webp'
      : ext === 'gif' ? 'image/gif'
      : 'image/png';
    serveFile(res, path.join(__dirname, 'data', 'thumbnails', 'jobs', name), mime, { 'Cache-Control': 'no-cache, must-revalidate' });
  } else if (req.url === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', timestamp: new Date().toISOString() }));
  } else if (req.url === '/api/tokens/status' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(tokenManager.getStatus()));
  } else if (req.url.match(/^\/api\/tokens\/refresh\/(etsy|ebay|quickbooks)$/) && req.method === 'POST') {
    const platform = req.url.split('/').pop();
    tokenManager.forceRefresh(platform)
      .then(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, status: tokenManager.getStatus()[platform] }));
      })
      .catch(e => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      });
  } else if (urlPath === '/api/integrations/quickbooks/start' && req.method === 'GET') {
    // Generate the Intuit authorize URL (with a fresh CSRF state) for the
    // accounting page's "Reconnect" button. Returned as JSON, not a redirect,
    // so the page can window.open(...) it without unmounting.
    try {
      const authorizeUrl = quickbooksAuth.getAuthorizeUrl();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ authorizeUrl }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  } else if (urlPath === '/api/integrations/quickbooks/callback' && req.method === 'GET') {
    // Pipedream's workflow 302s the user's browser here after Intuit's
    // redirect. We get code/state/realmId in the query string, exchange
    // server-side, persist, and render a "you can close this tab" page.
    // The original /accounting tab polls /api/tokens/status and sees
    // QuickBooks flip to valid as soon as this completes.
    (async () => {
      try {
        const u = new URL(req.url, 'http://localhost');
        const code = u.searchParams.get('code');
        const state = u.searchParams.get('state');
        const realmId = u.searchParams.get('realmId');
        const err = u.searchParams.get('error');
        if (err) throw new Error(`Intuit returned error: ${err}`);
        if (!code || !state || !realmId) {
          throw new Error('Missing code, state, or realmId in callback');
        }
        if (!quickbooksAuth.consumeState(state)) {
          throw new Error('Invalid or expired state — start the flow again');
        }
        const out = await quickbooksAuth.exchangeAuthCode(code, realmId);
        // exchangeAuthCode → tokenManager.persist already syncs in-memory
        // state and schedules the refresh timer; no separate reload needed.
        log(`QuickBooks authorized — realmId=${realmId}`);

        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(
          '<!doctype html><meta charset="utf-8"><title>QuickBooks connected</title>' +
          '<style>body{background:#000;color:#fff;font-family:-apple-system,Inter,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}' +
          '.box{background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.1);border-radius:12px;padding:32px 40px;max-width:420px;text-align:center}' +
          'h1{font-size:14px;margin:0 0 8px;letter-spacing:0.06em;text-transform:uppercase;color:rgba(255,255,255,0.55)}' +
          'p{font-size:14px;margin:0 0 16px;color:rgba(255,255,255,0.85);line-height:1.5}' +
          '.realm{font-family:ui-monospace,SFMono-Regular,monospace;font-size:12px;color:rgba(255,255,255,0.55)}</style>' +
          '<div class="box"><h1>✓ QuickBooks connected</h1>' +
          `<p>Realm <span class="realm">${realmId}</span> linked. You can close this tab — the accounting page has already picked up the new connection.</p></div>` +
          '<script>setTimeout(()=>window.close(),1500);</script>'
        );
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'text/html' });
        res.end(
          '<!doctype html><meta charset="utf-8"><title>QuickBooks auth error</title>' +
          '<style>body{background:#000;color:#fff;font-family:-apple-system,Inter,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}' +
          '.box{background:rgba(255,138,138,0.08);border:1px solid rgba(255,138,138,0.3);border-radius:12px;padding:32px 40px;max-width:480px;text-align:center}' +
          'h1{font-size:14px;margin:0 0 8px;letter-spacing:0.06em;text-transform:uppercase;color:#ffa9a9}' +
          'pre{font-size:12px;background:rgba(0,0,0,0.4);padding:10px;border-radius:6px;text-align:left;overflow:auto;color:#ffa9a9}</style>' +
          '<div class="box"><h1>QuickBooks auth failed</h1>' +
          `<pre>${String(e.message).replace(/[<>&]/g, c => ({'<':'&lt;','>':'&gt;','&':'&amp;'}[c]))}</pre></div>`
        );
      }
    })();
  } else if (urlPath === '/api/integrations/quickbooks/exchange' && req.method === 'POST') {
    // Body options:
    //   { url: "https://eo5x...?code=...&state=...&realmId=..." }   ← single paste
    //   { code, realmId, state? }                                    ← three fields
    // State is validated when present (matches what /start generated this
    // session); for cross-process / manual recovery we accept missing state
    // since the in-memory Map can't survive a restart anyway.
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const parsedBody = body ? JSON.parse(body) : {};
        let code, realmId, state;
        if (parsedBody.url) {
          ({ code, realmId, state } = quickbooksAuth.parsePastedUrl(parsedBody.url));
        } else {
          code = parsedBody.code;
          realmId = parsedBody.realmId;
          state = parsedBody.state;
          if (!code || !realmId) throw new Error('Missing code or realmId');
        }
        if (state && !quickbooksAuth.consumeState(state)) {
          // State was supplied but doesn't match anything we issued — refuse.
          // (If state was omitted entirely we treat it as a manual recovery
          // and proceed, since the alternative is a useless lockout when the
          // server restarted between /start and /exchange.)
          throw new Error('CSRF state mismatch — start the flow again');
        }
        const out = await quickbooksAuth.exchangeAuthCode(code, realmId);
        // exchangeAuthCode → tokenManager.persist already syncs in-memory
        // state and schedules the refresh timer; no separate reload needed.
        log(`QuickBooks authorized — realmId=${realmId}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          realmId: out.realmId,
          expiresAt: out.expiresAt,
        }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
  } else if (urlPath === '/api/accounting/accounts' && req.method === 'GET') {
    // Bank/CC accounts the user can scope the txn list to. Reads from the
    // local QB ledger — never hits QB live. Empty array means the ledger
    // hasn't been synced yet; the UI shows "click Sync to load".
    try {
      const accounts = quickbooksLedger.getAccounts();
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ accounts }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: e.message }));
    }
  } else if (urlPath.startsWith('/api/accounting/transactions') && req.method === 'GET') {
    // Per-account transaction list, served from the local QB ledger. The
    // ledger join already includes manual tags from qb_transaction_tags,
    // so no extra join here. Empty result = hasn't been synced for this
    // (accountIds, period) combination.
    try {
      const u = new URL(req.url, 'http://localhost');
      const accountIdsParam = u.searchParams.get('accountIds') || u.searchParams.get('accountId');
      const from = u.searchParams.get('from');
      const to = u.searchParams.get('to');
      if (!accountIdsParam || !from || !to) {
        throw new Error('accountIds, from, and to (YYYY-MM-DD) required');
      }
      const accountIds = accountIdsParam.split(',').map(s => s.trim()).filter(Boolean);
      const data = quickbooksLedger.getTransactions({ accountIds, from, to });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(data));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: e.message }));
    }
  } else if (urlPath === '/api/accounting/sync' && req.method === 'POST') {
    // Refresh the local QB ledger from QuickBooks for the given date range.
    // Body: { from, to, accountIds? }. accountIds defaults to every account
    // currently in the local ledger. Each slice (accounts/transactions/p&l/
    // owner-draws) succeeds or fails independently — partial failures don't
    // wipe the slices that did refresh.
    let body = '';
    req.on('data', c => { body += c.toString(); });
    req.on('end', async () => {
      try {
        const p = body ? JSON.parse(body) : {};
        const from = p.from;
        const to = p.to;
        if (!from || !to) throw new Error('from and to (YYYY-MM-DD) required');
        const accountIds = Array.isArray(p.accountIds)
          ? p.accountIds.map(String)
          : (typeof p.accountIds === 'string'
              ? p.accountIds.split(',').map(s => s.trim()).filter(Boolean)
              : null);
        const result = await quickbooksLedger.syncAll({ accountIds, from, to });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
  } else if (urlPath === '/api/accounting/sync-state' && req.method === 'GET') {
    try {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(quickbooksLedger.getSyncState()));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: e.message }));
    }
  } else if (urlPath === '/api/accounting/transaction-tag' && req.method === 'POST') {
    // Set or clear a manual tag on a single QB transaction. Body:
    //   { txnType, txnId, tag }
    // Empty string clears the tag.
    let body = '';
    req.on('data', c => { body += c.toString(); });
    req.on('end', () => {
      try {
        const p = body ? JSON.parse(body) : {};
        const txnType = String(p.txnType || '').trim();
        const txnId = String(p.txnId || '').trim();
        const tag = String(p.tag || '').trim();
        if (!txnType || !txnId) {
          throw new Error('txnType and txnId are required');
        }
        const conn = catalogDb.getDb();
        if (!tag) {
          conn.prepare(
            `DELETE FROM qb_transaction_tags WHERE txn_type = ? AND txn_id = ?`
          ).run(txnType, txnId);
        } else {
          conn.prepare(`
            INSERT INTO qb_transaction_tags (txn_type, txn_id, tag, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(txn_type, txn_id) DO UPDATE SET
              tag = excluded.tag, updated_at = excluded.updated_at
          `).run(txnType, txnId, tag, Date.now());
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, tag }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
  } else if (urlPath.startsWith('/api/accounting/summary') && req.method === 'GET') {
    // Composes the accounting page's hero data:
    //
    //   income     ← orders-ledger getAnalyticsSummary (LOCAL — always works)
    //   expenses   ← QB ledger P&L snapshot (LOCAL — null until first sync)
    //   ownerDraws ← QB ledger owner-draws snapshot (LOCAL — null until sync)
    //   net = income − expenses + ownerDraws (only when all three present)
    //
    // Each slice independently surfaces a "not synced yet" state instead of
    // erroring, so the page can render whatever it has and prompt for a sync.
    try {
      const u = new URL(req.url, 'http://localhost');
      const fromStr = u.searchParams.get('from');
      const toStr = u.searchParams.get('to');
      if (!fromStr || !toStr) throw new Error('from and to (YYYY-MM-DD) required');
      const fromMs = new Date(fromStr + 'T00:00:00').getTime();
      const toMs = new Date(toStr + 'T23:59:59.999').getTime();

      // ---- Income (from analytics — fully local, no QB) ----------------
      let income;
      try {
        const ledger = orderLedger.getAnalyticsSummary({ from: fromMs, to: toMs });
        const byPlatform = (ledger.byPlatform || []).map(p => ({
          platform: p.platform,
          grossCents: p.total_cents || 0,
          feesCents: p.platform_fees_cents || 0,
          postFeesCents: (p.total_cents || 0) - (p.platform_fees_cents || 0),
        })).filter(p => p.grossCents > 0);
        const totalCents = byPlatform.reduce((s, p) => s + p.postFeesCents, 0);
        income = {
          totalCents,
          byPlatform,
          ordersPlaced: ledger.ordersPlaced,
          ordersShipped: ledger.ordersShipped,
        };
      } catch (e) {
        income = { error: e.message || 'unknown error' };
      }

      // ---- Expenses (from QB ledger P&L snapshot) ----------------------
      const pnl = quickbooksLedger.getProfitAndLoss(fromStr, toStr);
      let expenses;
      if (pnl) {
        const cogsAccounts = (pnl.cogs?.accounts || []).map(a => ({ ...a, section: 'COGS' }));
        const opexAccounts = (pnl.expenses?.accounts || []).map(a => ({ ...a, section: 'Expenses' }));
        const byCategory = [...cogsAccounts, ...opexAccounts]
          .filter(a => a.amount > 0)
          .sort((a, b) => b.amount - a.amount);
        const total = (pnl.cogs?.total || 0) + (pnl.expenses?.total || 0);
        expenses = {
          currency: pnl.currency || 'USD',
          total,
          byCategory,
          cogsTotal: pnl.cogs?.total || 0,
          opexTotal: pnl.expenses?.total || 0,
          fetchedAt: pnl.fetchedAt,
        };
      } else {
        expenses = { notSynced: true };
      }

      // ---- Owner draws --------------------------------------------------
      const draws = quickbooksLedger.getOwnerDraws(fromStr, toStr);
      const ownerDraws = draws ? draws : { notSynced: true };

      // ---- Net ----------------------------------------------------------
      let net = null;
      if (!income.error && !expenses.notSynced && !ownerDraws.notSynced) {
        net = (income.totalCents / 100) - expenses.total + (ownerDraws.net || 0);
      }

      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({
        period: { from: fromStr, to: toStr },
        income,
        expenses,
        net,
        ownerDraws,
        currency: expenses.currency || 'USD',
        syncState: quickbooksLedger.getSyncState(),
      }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: e.message }));
    }
  } else if (urlPath.match(/^\/api\/ledger\/orders\/([^\/]+)\/([^\/]+)$/) && req.method === 'PATCH') {
    // Edit a single order in place. Body is JSON matching column names on
    // order_ledger, plus optional `items` array of `{ line_index, ... }` for
    // per-item edits. Sets manually_edited_at so subsequent syncs preserve
    // the change.
    const m = urlPath.match(/^\/api\/ledger\/orders\/([^\/]+)\/([^\/]+)$/);
    const [, platform, orderId] = m;
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const patch = body ? JSON.parse(body) : {};
        const updated = orderLedger.applyEdit(decodeURIComponent(platform), decodeURIComponent(orderId), patch);
        log(`Order edit: ${platform}/${orderId}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ order: updated }));
      } catch (e) {
        const status = /not found/i.test(e.message) ? 404 : 400;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
  } else if (urlPath.match(/^\/api\/ledger\/orders\/([^\/]+)\/([^\/]+)$/) && req.method === 'DELETE') {
    // Soft-delete an order so analytics + payouts both stop counting it.
    // Also strips the order from state.orders so it disappears from the
    // dashboard immediately — without this, a ghost-shipped or cancelled
    // order would linger on the orders page until the next full sync.
    // The sync loop honors the tombstone and won't re-add the row.
    const m = urlPath.match(/^\/api\/ledger\/orders\/([^\/]+)\/([^\/]+)$/);
    const [, platformRaw, orderIdRaw] = m;
    const platform = decodeURIComponent(platformRaw);
    const orderId = decodeURIComponent(orderIdRaw);
    try {
      const deleted = orderLedger.deleteOrder(platform, orderId);
      // Strip from state.orders too. The id format used in state.orders is
      // `${platform}-${orderId}` (see orders-api.js).
      try {
        const st = loadState();
        const stateOrderId = `${platform}-${orderId}`;
        let strippedFromState = false;
        for (const p of ['etsy', 'ebay', 'medusa', 'tiktok']) {
          const arr = st.orders[p] || [];
          const next = arr.filter(o => o.id !== stateOrderId);
          if (next.length !== arr.length) {
            st.orders[p] = next;
            strippedFromState = true;
          }
        }
        if (strippedFromState) saveState(st);
      } catch (e) {
        log(`Delete: state.orders strip failed (non-fatal): ${e.message}`);
      }
      log(`Order delete: ${platform}/${orderId} (${deleted ? 'ok' : 'no-op'})`);
      res.writeHead(deleted ? 200 : 404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ deleted }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  } else if (urlPath === '/api/jobs' && req.method === 'GET') {
    // Page-access gate already verified the user can see Jobs (root, cofounder,
    // or collab). The list helper applies role-based row filtering: collabs
    // only see open jobs + their own claim.
    try {
      const jobs = designJobs.listForUser({
        roles: req.auth.roles,
        userId: req.auth.user.id,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jobs, currentUserId: req.auth.user.id }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  } else if (urlPath === '/api/jobs' && req.method === 'POST') {
    if (!auth.isRoot(req.auth.roles)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'root only' }));
      return;
    }
    let body = '';
    req.on('data', c => { body += c.toString(); });
    req.on('end', () => {
      try {
        const p = body ? JSON.parse(body) : {};
        const job = designJobs.create({
          title: p.title,
          description: p.description,
          sources: p.sources,
          thumbnailDataUrl: p.thumbnailDataUrl,
          lengthIn: p.lengthIn,
          widthIn: p.widthIn,
          heightIn: p.heightIn,
          popularityStars: p.popularityStars,
          difficultyStars: p.difficultyStars,
          priceMinCents: p.priceMinCents,
          priceMaxCents: p.priceMaxCents,
          createdByUserId: req.auth.user.id,
        });
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ job }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
  } else if (urlPath.match(/^\/api\/jobs\/\d+$/) && req.method === 'PATCH') {
    if (!auth.isRoot(req.auth.roles)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'root only' }));
      return;
    }
    const id = Number(urlPath.split('/').pop());
    let body = '';
    req.on('data', c => { body += c.toString(); });
    req.on('end', () => {
      try {
        const patch = body ? JSON.parse(body) : {};
        const job = designJobs.update(id, patch);
        if (!job) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'not found' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ job }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
  } else if (urlPath.match(/^\/api\/jobs\/\d+$/) && req.method === 'DELETE') {
    if (!auth.isRoot(req.auth.roles)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'root only' }));
      return;
    }
    const id = Number(urlPath.split('/').pop());
    try {
      const deleted = designJobs.remove(id);
      res.writeHead(deleted ? 200 : 404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ deleted }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  } else if (urlPath.match(/^\/api\/jobs\/\d+\/attachments$/) && req.method === 'POST') {
    // Upload a single file attachment for a job. Root only (matches the
    // edit/delete posture). Body is the raw file bytes (no multipart) — the
    // original filename rides in the X-Original-Filename header URL-encoded
    // so non-ASCII names round-trip cleanly. Cap is enforced by aborting the
    // collection once we exceed MAX_ATTACHMENT_BYTES.
    if (!auth.isRoot(req.auth.roles)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'root only' }));
      return;
    }
    const id = Number(urlPath.split('/')[3]);
    const headerName = req.headers['x-original-filename'];
    let originalName = 'file';
    try {
      if (headerName) originalName = decodeURIComponent(String(headerName));
    } catch { /* keep default */ }
    const mimeType = (req.headers['content-type'] || '').split(';')[0].trim() || null;

    const chunks = [];
    let total = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > designJobs.MAX_ATTACHMENT_BYTES) {
        aborted = true;
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `attachment too large (max ${Math.floor(designJobs.MAX_ATTACHMENT_BYTES / 1024 / 1024)} MB)` }));
        try { req.destroy(); } catch {}
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      try {
        const buffer = Buffer.concat(chunks);
        const att = designJobs.addAttachment(id, { originalName, mimeType, buffer });
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ attachment: att }));
      } catch (e) {
        const status = /not found/i.test(e.message) ? 404 : 400;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    req.on('error', () => { /* client gave up; nothing to do */ });
  } else if (urlPath.match(/^\/api\/jobs\/\d+\/attachments\/\d+$/) && req.method === 'GET') {
    // Download an attachment. Anyone with Jobs page access can fetch — the
    // designer who claimed the brief needs the source file. Streamed with
    // Content-Disposition so browsers offer a Save As with the original
    // filename instead of the on-disk <id>.<ext>.
    if (!auth.canAccessPage(req.auth.roles, auth.PAGES.JOBS)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not authorized' }));
      return;
    }
    const parts = urlPath.split('/');
    const attId = Number(parts[parts.length - 1]);
    const att = designJobs.getAttachment(attId);
    if (!att) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return; }
    if (!fs.existsSync(att.filePath)) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'file missing' })); return; }
    // RFC 5987 filename* lets us use UTF-8 names safely; keep the bare
    // filename= for old clients with an ASCII-fallback.
    const safeAscii = (att.original_name || 'file').replace(/[^\x20-\x7e]/g, '_').replace(/"/g, "'");
    const utf8Encoded = encodeURIComponent(att.original_name || 'file');
    res.writeHead(200, {
      'Content-Type': att.mime_type || 'application/octet-stream',
      'Content-Length': att.size_bytes || fs.statSync(att.filePath).size,
      'Content-Disposition': `attachment; filename="${safeAscii}"; filename*=UTF-8''${utf8Encoded}`,
      'Cache-Control': 'private, no-cache',
    });
    fs.createReadStream(att.filePath).pipe(res);
  } else if (urlPath.match(/^\/api\/jobs\/\d+\/attachments\/\d+$/) && req.method === 'DELETE') {
    if (!auth.isRoot(req.auth.roles)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'root only' }));
      return;
    }
    const parts = urlPath.split('/');
    const attId = Number(parts[parts.length - 1]);
    const ok = designJobs.deleteAttachment(attId);
    res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ deleted: ok }));
  } else if (urlPath.match(/^\/api\/jobs\/\d+\/claim$/) && req.method === 'POST') {
    // Claim is open to anyone with Jobs page access (collab/cofounder/root).
    // The page-access gate above already enforces "must have Jobs access" so
    // we don't recheck here — but we DO block builders defensively in case
    // they ever get Jobs access via a future role bundle.
    if (!auth.canAccessPage(req.auth.roles, auth.PAGES.JOBS)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not authorized' }));
      return;
    }
    const id = Number(urlPath.split('/')[3]);
    try {
      const job = designJobs.claim(id, req.auth.user.id);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ job }));
    } catch (e) {
      const status = e.code === 'already_claimed_by_user' ? 409
        : e.code === 'not_open' ? 409
        : 400;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message, code: e.code || null }));
    }
  } else if (urlPath === '/api/contract-template' && req.method === 'GET') {
    // Current royalty contract template — used by the jobs page modal to
    // render the terms a designer is about to sign. Returns the same shape
    // that gets snapshotted into terms_json on signing, so the modal and
    // the eventual PDF render from identical structure.
    if (!auth.canAccessPage(req.auth.roles, auth.PAGES.JOBS)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not authorized' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ template: contractTerms.getCurrentTemplate() }));
  } else if (urlPath === '/api/contracts' && req.method === 'POST') {
    // Sign + claim atomically: this is the new collab-facing flow that
    // replaces a direct call to /api/jobs/:id/claim. Body must include the
    // typed full name (signedName) and an explicit acknowledged=true.
    if (!auth.canAccessPage(req.auth.roles, auth.PAGES.JOBS)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not authorized' }));
      return;
    }
    let body = '';
    req.on('data', c => { body += c.toString(); });
    req.on('end', () => {
      try {
        const p = body ? JSON.parse(body) : {};
        if (!p.acknowledged) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'You must acknowledge the terms before signing.', code: 'not_acknowledged' }));
          return;
        }
        const { contract, job } = royaltyContracts.signAndClaim({
          jobId: Number(p.jobId),
          designerUserId: req.auth.user.id,
          signedName: p.signedName,
        });
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ contract, job }));
      } catch (e) {
        const status = e.code === 'already_claimed_by_user' ? 409
          : e.code === 'not_open' ? 409
          : e.code === 'already_signed' ? 409
          : e.code === 'invalid_signature' ? 400
          : 400;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message, code: e.code || null }));
      }
    });
  } else if (urlPath.match(/^\/api\/contracts\/\d+$/) && req.method === 'GET') {
    // Fetch contract metadata. The signing designer can read their own
    // contract; admins (root/cofounder) can read any. No write endpoint is
    // exposed — contracts are immutable once signed.
    const id = Number(urlPath.split('/').pop());
    const contract = royaltyContracts.getById(id);
    if (!contract) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'contract not found' }));
      return;
    }
    const isOwner = contract.designer_user_id === req.auth.user.id;
    if (!isOwner && !auth.isAdmin(req.auth.roles)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not authorized' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ contract }));
  } else if (urlPath.match(/^\/api\/contracts\/\d+\/pdf$/) && req.method === 'GET') {
    // Render the signed contract as a PDF. Same access rule as the JSON
    // endpoint — designer or admin. The PDF is generated on-demand from
    // terms_json so it always reflects the immutable signed snapshot.
    const id = Number(urlPath.split('/')[3]);
    const contract = royaltyContracts.getById(id);
    if (!contract) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('contract not found');
      return;
    }
    const isOwner = contract.designer_user_id === req.auth.user.id;
    if (!isOwner && !auth.isAdmin(req.auth.roles)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('not authorized');
      return;
    }
    // Hydrate a friendlier designer label (display_name → username) for the
    // PDF preamble. Falls back to signed_name if the user lookup fails.
    let designerLabel = contract.signed_name;
    try {
      const u = usersDb.getUserById(contract.designer_user_id);
      if (u) designerLabel = u.display_name || u.username || designerLabel;
    } catch { /* best-effort */ }
    contractPdf.buildPdfBuffer(contract, { designerLabel })
      .then((buf) => {
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Length': buf.length,
          'Content-Disposition': `inline; filename="contract-${contract.id}.pdf"`,
          'Cache-Control': 'private, no-cache',
        });
        res.end(buf);
      })
      .catch((e) => {
        log(`/api/contracts/${id}/pdf error: ${e.message}`);
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('failed to render contract');
      });
  } else if (urlPath === '/api/tickets' && req.method === 'GET') {
    // List tickets with optional filters. Page-access gate already enforced
    // root/cofounder/builder; everyone in that set sees everything (we don't
    // do row-level scoping here — the use case is a shared ops board).
    if (!auth.canAccessPage(req.auth.roles, auth.PAGES.TICKETS)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not authorized' }));
      return;
    }
    try {
      const u = new URL(req.url, 'http://localhost');
      const q = u.searchParams;
      const list = tickets.list({
        status: q.get('status') || null,
        priority: q.get('priority') || null,
        category: q.get('category') || null,
        assignedToUserId: q.get('assigned_to') || null,
        createdByUserId: q.get('created_by') || null,
        mineUserId: q.get('mine') === '1' ? req.auth.user.id : null,
        openOnly: q.get('open') === '1',
        relatedOrderPlatform: q.get('order_platform') || null,
        relatedOrderId: q.get('order_id') || null,
        search: q.get('search') || null,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        tickets: list,
        currentUserId: req.auth.user.id,
        isAdmin: auth.isAdmin(req.auth.roles),
        downloadPrinting: useDownloadPrinting(),
        enums: {
          statuses:   tickets.STATUSES,
          priorities: tickets.PRIORITIES,
          categories: tickets.CATEGORIES,
          platforms:  tickets.ORDER_PLATFORMS,
        },
      }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  } else if (urlPath === '/api/tickets/users' && req.method === 'GET') {
    // Assignable users — anyone with TICKETS page access (root/cofounder/
    // builder). Used to populate the assignee dropdown. Returns id +
    // display_name so the frontend can render avatars/labels and post the
    // numeric id back on PATCH.
    if (!auth.canAccessPage(req.auth.roles, auth.PAGES.TICKETS)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not authorized' }));
      return;
    }
    try {
      const list = usersDb.listUsers()
        .filter(u => u.is_active && tickets.canSeeTickets(u.roles))
        .map(u => ({
          id: u.id,
          username: u.username,
          display_name: u.display_name || u.username,
          roles: u.roles || [],
        }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ users: list }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  } else if (urlPath === '/api/tickets/counts' && req.method === 'GET') {
    if (!auth.canAccessPage(req.auth.roles, auth.PAGES.TICKETS)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not authorized' }));
      return;
    }
    try {
      const c = tickets.counts({ userId: req.auth.user.id });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(c));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  } else if (urlPath === '/api/tickets' && req.method === 'POST') {
    if (!auth.canAccessPage(req.auth.roles, auth.PAGES.TICKETS)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not authorized' }));
      return;
    }
    let body = '';
    req.on('data', c => { body += c.toString(); });
    req.on('end', () => {
      try {
        const p = body ? JSON.parse(body) : {};
        const ticket = tickets.create({
          title: p.title,
          description: p.description,
          priority: p.priority,
          category: p.category,
          status: p.status,
          assignedToUserId: p.assignedToUserId,
          relatedOrderPlatform: p.relatedOrderPlatform,
          relatedOrderId: p.relatedOrderId,
          createdByUserId: req.auth.user.id,
        });
        // Order-replacement category + a linked order spawns a synthetic
        // new order at the top of the kanban so the operator can re-make
        // and re-ship the items without re-typing buyer/address/items.
        if (ticket.category === 'order_replacement'
            && ticket.related_order_platform
            && ticket.related_order_id) {
          try {
            orderLedger.createReplacementOrder({
              platform: ticket.related_order_platform,
              orderId: ticket.related_order_id,
            });
          } catch (e) {
            log(`Replacement order creation failed for ticket #${ticket.id}: ${e.message}`);
          }
        }
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ticket }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
  } else if (urlPath.match(/^\/api\/tickets\/\d+$/) && req.method === 'GET') {
    if (!auth.canAccessPage(req.auth.roles, auth.PAGES.TICKETS)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not authorized' }));
      return;
    }
    const id = Number(urlPath.split('/').pop());
    const ticket = tickets.getById(id, { withComments: true, withAttachments: true });
    if (!ticket) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ticket }));
  } else if (urlPath.match(/^\/api\/tickets\/\d+$/) && req.method === 'PATCH') {
    if (!auth.canAccessPage(req.auth.roles, auth.PAGES.TICKETS)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not authorized' }));
      return;
    }
    const id = Number(urlPath.split('/').pop());
    const cur = tickets.getById(id);
    if (!cur) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    if (!tickets.canEditTicket(cur, req.auth.user.id, req.auth.roles)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'you can only edit tickets you created or are assigned to' }));
      return;
    }
    let body = '';
    req.on('data', c => { body += c.toString(); });
    req.on('end', () => {
      try {
        const patch = body ? JSON.parse(body) : {};
        const ticket = tickets.update(id, patch, req.auth.user.id);
        if (!ticket) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'not found' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ticket }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
  } else if (urlPath.match(/^\/api\/tickets\/\d+$/) && req.method === 'DELETE') {
    if (!auth.isAdmin(req.auth.roles)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'admin role required' }));
      return;
    }
    const id = Number(urlPath.split('/').pop());
    try {
      const deleted = tickets.remove(id);
      res.writeHead(deleted ? 200 : 404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ deleted }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  } else if (urlPath.match(/^\/api\/tickets\/\d+\/comments$/) && req.method === 'POST') {
    // Anyone with TICKETS access can comment on any ticket — comments are
    // the collaboration surface, kept open even when the field-edit gate is
    // restricted to creator/assignee.
    if (!auth.canAccessPage(req.auth.roles, auth.PAGES.TICKETS)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not authorized' }));
      return;
    }
    const id = Number(urlPath.split('/')[3]);
    let body = '';
    req.on('data', c => { body += c.toString(); });
    req.on('end', () => {
      try {
        const p = body ? JSON.parse(body) : {};
        const comment = tickets.addComment(id, req.auth.user.id, p.body);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ comment }));
      } catch (e) {
        const status = /not found/i.test(e.message) ? 404 : 400;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
  } else if (urlPath.match(/^\/api\/ticket-comments\/\d+$/) && req.method === 'DELETE') {
    if (!auth.canAccessPage(req.auth.roles, auth.PAGES.TICKETS)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not authorized' }));
      return;
    }
    const id = Number(urlPath.split('/').pop());
    const result = tickets.deleteComment(id, req.auth.user.id, req.auth.roles);
    if (result.deleted) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ deleted: true }));
    } else if (result.reason === 'not_found') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    } else if (result.reason === 'activity_log') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'activity log entries cannot be deleted' }));
    } else {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'you can only delete your own comments' }));
    }
  } else if (urlPath.match(/^\/api\/tickets\/\d+\/attachments$/) && req.method === 'POST') {
    // Same gating as PATCH — only people who can edit the ticket can attach.
    if (!auth.canAccessPage(req.auth.roles, auth.PAGES.TICKETS)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not authorized' }));
      return;
    }
    const id = Number(urlPath.split('/')[3]);
    const cur = tickets.getById(id);
    if (!cur) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    if (!tickets.canEditTicket(cur, req.auth.user.id, req.auth.roles)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'you can only attach to tickets you created or are assigned to' }));
      return;
    }
    const headerName = req.headers['x-original-filename'];
    let originalName = 'file';
    try {
      if (headerName) originalName = decodeURIComponent(String(headerName));
    } catch { /* keep default */ }
    const mimeType = (req.headers['content-type'] || '').split(';')[0].trim() || null;

    const chunks = [];
    let total = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > tickets.MAX_ATTACHMENT_BYTES) {
        aborted = true;
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `attachment too large (max ${Math.floor(tickets.MAX_ATTACHMENT_BYTES / 1024 / 1024)} MB)` }));
        try { req.destroy(); } catch {}
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      try {
        const buffer = Buffer.concat(chunks);
        const att = tickets.addAttachment(id, {
          originalName, mimeType, buffer,
          uploadedByUserId: req.auth.user.id,
        });
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ attachment: att }));
      } catch (e) {
        const status = /not found/i.test(e.message) ? 404 : 400;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    req.on('error', () => { /* client gave up */ });
  } else if (urlPath.match(/^\/api\/ticket-attachments\/\d+$/) && req.method === 'GET') {
    if (!auth.canAccessPage(req.auth.roles, auth.PAGES.TICKETS)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not authorized' }));
      return;
    }
    const id = Number(urlPath.split('/').pop());
    const att = tickets.getAttachment(id);
    if (!att) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return; }
    if (!fs.existsSync(att.filePath)) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'file missing' })); return; }
    const safeAscii = (att.original_name || 'file').replace(/[^\x20-\x7e]/g, '_').replace(/"/g, "'");
    const utf8Encoded = encodeURIComponent(att.original_name || 'file');
    res.writeHead(200, {
      'Content-Type': att.mime_type || 'application/octet-stream',
      'Content-Length': att.size_bytes || fs.statSync(att.filePath).size,
      'Content-Disposition': `attachment; filename="${safeAscii}"; filename*=UTF-8''${utf8Encoded}`,
      'Cache-Control': 'private, no-cache',
    });
    fs.createReadStream(att.filePath).pipe(res);
  } else if (urlPath.match(/^\/api\/ticket-attachments\/\d+$/) && req.method === 'DELETE') {
    if (!auth.isAdmin(req.auth.roles)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'admin role required' }));
      return;
    }
    const id = Number(urlPath.split('/').pop());
    const ok = tickets.deleteAttachment(id);
    res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ deleted: ok }));
  } else if (urlPath === '/api/analytics/summary' && req.method === 'GET') {
    try {
      const u = new URL(req.url, 'http://localhost');
      const q = u.searchParams;
      const summary = orderLedger.getAnalyticsSummary({
        from: q.get('from') ? Number(q.get('from')) : null,
        to: q.get('to') ? Number(q.get('to')) : null,
        platform: q.get('platform') || null,
        shippedOnly: q.get('shippedOnly') === '1',
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(summary));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  } else if (urlPath === '/api/ledger/backfill' && req.method === 'POST') {
    // One-shot backfill: pull the N most recently-placed shipped orders per
    // platform into the ledger. Intended for seeding after a clean start —
    // not something the user has to hit regularly, since the sync loop will
    // catch new shipments going forward.
    (async () => {
      try {
        const u = new URL(req.url, 'http://localhost');
        const perPlatform = Number(u.searchParams.get('perPlatform')) || 3;
        const daysBack = Number(u.searchParams.get('daysBack')) || 90;
        const shipped = await ordersApi.fetchShippedWindow(daysBack);
        const byPlatform = { etsy: [], ebay: [], medusa: [], tiktok: [] };
        for (const o of shipped.orders) {
          if (byPlatform[o.platform]) byPlatform[o.platform].push(o);
        }
        const subset = [];
        for (const p of Object.keys(byPlatform)) {
          byPlatform[p].sort((a, b) => (b.createdTimestamp || 0) - (a.createdTimestamp || 0));
          subset.push(...byPlatform[p].slice(0, perPlatform));
        }
        const r = orderLedger.upsertOrders(subset);
        log(`Backfill: perPlatform=${perPlatform}, fetched=${shipped.orders.length}, upserted=${subset.length}, +${r.inserted} new, ${r.shippedTransitions} transitions`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ...r, fetched: shipped.orders.length, upserted: subset.length, errors: shipped.errors }));
      } catch (e) {
        log(`Backfill failed: ${e.message}`);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    })();
  } else if (urlPath === '/api/payouts/summary' && req.method === 'GET') {
    // Admin-only — shows aggregate payouts across every credit / order.
    // Non-admins have their own scoped view at /api/payouts/me.
    if (!auth.isAdmin(req.auth.roles)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'forbidden — admin role required' }));
      return;
    }
    try {
      const u = new URL(req.url, 'http://localhost');
      const q = u.searchParams;
      const summary = orderLedger.getPayoutsSummary({
        from: q.get('from') ? Number(q.get('from')) : null,
        to: q.get('to') ? Number(q.get('to')) : null,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(summary));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  } else if (urlPath === '/api/royalties/admin' && req.method === 'GET') {
    // Admin view of all royalty obligations, bucketed by products.author.
    // Admin-only (root + cofounder).
    if (!auth.isAdmin(req.auth.roles)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'forbidden — admin role required' }));
      return;
    }
    try {
      const u = new URL(req.url, 'http://localhost');
      const q = u.searchParams;
      const from = q.get('from') ? Number(q.get('from')) : null;
      const to = q.get('to') ? Number(q.get('to')) : null;

      const conn = catalogDb.getDb();

      // Root users don't receive royalties (they're the business owner paying
      // themselves). Build a set of their username/display_name keys so we
      // can filter their authorship out of the rollup entirely — their
      // products still ship, just not as a royalty liability.
      const usersFull = usersDb.listUsers();
      const rootKeys = new Set();
      for (const u of usersFull) {
        if ((u.roles || []).includes('root')) {
          rootKeys.add(String(u.username).toLowerCase());
          if (u.display_name) rootKeys.add(String(u.display_name).toLowerCase());
        }
      }

      // Map product_id → author (lowercased key for case-insensitive lookups).
      // Products authored by a root user are skipped so their sales never
      // enter the bucket accumulator.
      const productRows = conn.prepare(`SELECT id, author FROM products`).all();
      const productToAuthor = new Map();
      for (const p of productRows) {
        if (!p.author) continue;
        const authorKey = String(p.author).toLowerCase();
        if (rootKeys.has(authorKey)) continue;
        productToAuthor.set(p.id, authorKey);
      }

      // Bucket shipped line items by author.
      const orders = orderLedger.listOrders({ from, to, shippedOnly: 1, limit: 5000 });
      const buckets = new Map(); // author (lower) → { author_display, units, orders, payout_cents }
      for (const o of orders) {
        // An order can contribute to multiple author buckets if it mixes
        // products from different authors — so we track order count per bucket.
        const ordersThisBucket = new Map();
        for (const it of (o.items || [])) {
          const authorKey = productToAuthor.get(it.product_id);
          if (!authorKey) continue;
          if (!buckets.has(authorKey)) {
            // Preserve first-seen casing for display.
            const displayAuthor = (productRows.find(p => p.id === it.product_id) || {}).author;
            buckets.set(authorKey, { author: displayAuthor, units: 0, payout_cents: 0, orders: 0 });
          }
          const b = buckets.get(authorKey);
          b.units += Number(it.quantity) || 0;
          b.payout_cents += Number(it.line_subtotal_cents) || 0;
          if (!ordersThisBucket.has(authorKey)) {
            b.orders += 1;
            ordersThisBucket.set(authorKey, true);
          }
        }
      }

      // Cross-reference non-root users so the UI can show which author →
      // which user. Root users are omitted from this list too so they
      // never appear as a zero-row placeholder.
      const users = usersFull
        .filter(u => !(u.roles || []).includes('root'))
        .map(u => ({
          username: u.username,
          display_name: u.display_name || u.username,
        }));
      const usernameSet = new Set(users.map(u => u.username));
      const displayNameSet = new Set(users.map(u => u.display_name.toLowerCase()));

      const byAuthor = [...buckets.entries()]
        .map(([key, b]) => ({
          author: b.author,
          author_key: key,
          units: b.units,
          orders: b.orders,
          // gross_cents — total product sale price; what the store took in.
          // royalty_cents — what we owe the author under the current policy.
          gross_cents: b.payout_cents,
          royalty_cents: royalties.royaltyCents(b.payout_cents),
          // Author is "linked" if it matches a username OR a display_name.
          linked: usernameSet.has(key) || displayNameSet.has(key),
        }))
        .sort((a, b) => b.royalty_cents - a.royalty_cents);

      // Authors (users) who have zero shipped items also deserve a row so
      // root can see "Alice is a collab but hasn't earned anything yet".
      const seen = new Set(byAuthor.map(b => b.author_key));
      for (const u of users) {
        if (!seen.has(u.username) && !seen.has(u.display_name.toLowerCase())) {
          byAuthor.push({
            author: u.display_name,
            author_key: u.username,
            units: 0, orders: 0,
            gross_cents: 0, royalty_cents: 0,
            linked: true,
          });
        }
      }

      // Credit each non-root user's lifetime payout total against the first
      // byAuthor row that resolves to them. Prevents double-counting when one
      // user authors products under multiple `author` strings (e.g.
      // a username plus a legacy display name) — the first row in
      // sort order absorbs the paid total; any later row for that user shows
      // paid=0 / owed=earned.
      const paidByUserId = usersDb.totalPaidByUser();
      const userByAuthorKey = new Map();
      for (const u of usersFull) {
        if ((u.roles || []).includes('root')) continue;
        if (u.username) userByAuthorKey.set(String(u.username).toLowerCase(), u.id);
        if (u.display_name) userByAuthorKey.set(String(u.display_name).toLowerCase(), u.id);
      }
      const creditedUserIds = new Set();
      for (const r of byAuthor) {
        const userId = userByAuthorKey.get(r.author_key);
        let paid = 0;
        if (userId && !creditedUserIds.has(userId)) {
          paid = paidByUserId.get(userId) || 0;
          creditedUserIds.add(userId);
        }
        r.paid_cents = paid;
        r.owed_cents = Math.max(0, (r.royalty_cents || 0) - paid);
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        policy: { rate_pct: royalties.ROYALTY_RATE_PCT },
        byAuthor,
        users,
      }));
    } catch (e) {
      log(`/api/royalties/admin error: ${e.message}`);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  } else if (urlPath === '/api/royalties/admin/author' && req.method === 'GET') {
    // Per-author item drill-down for the admin royalties page. Lazy-loaded
    // when an author panel is expanded, capped at the most recent 100
    // shipped items so the payload stays small. Full breakdown lives at
    // /api/royalties/admin/author-detail (used by the deep-dive page).
    if (!auth.isAdmin(req.auth.roles)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'forbidden — admin role required' }));
      return;
    }
    try {
      const u = new URL(req.url, 'http://localhost');
      const key = (u.searchParams.get('key') || '').toLowerCase();
      if (!key) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'key required' }));
        return;
      }
      const data = royalties.computeRoyaltiesByAuthorKey(key);
      const displayAuthor = (data.products[0] && data.products[0].author) || key;
      const items = data.items.slice(0, 100).map(it => ({
        platform: it.platform,
        order_id: it.order_id,
        shipped_at: it.shipped_at,
        title: it.title,
        quantity: it.quantity,
        royalty_cents: it.royalty_cents,
      }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        author: displayAuthor,
        author_key: key,
        items,
        policy: data.policy,
      }));
    } catch (e) {
      log(`/api/royalties/admin/author error: ${e.message}`);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  } else if (urlPath === '/api/royalties/admin/author-detail' && req.method === 'GET') {
    // Admin deep-dive on a single author. Mirrors the collab /api/royalties/me
    // shape (policy, products, items, summary) but scoped by author_key
    // instead of session user. The summary already carries gross_cents, so
    // the deep-dive page can show the admin-only revenue tile alongside
    // the same product + sales tables the collab sees.
    if (!auth.isAdmin(req.auth.roles)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'forbidden — admin role required' }));
      return;
    }
    try {
      const u = new URL(req.url, 'http://localhost');
      const key = (u.searchParams.get('key') || '').toLowerCase();
      if (!key) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'key required' }));
        return;
      }
      const from = u.searchParams.get('from') ? Number(u.searchParams.get('from')) : null;
      const to = u.searchParams.get('to') ? Number(u.searchParams.get('to')) : null;
      const data = royalties.computeRoyaltiesByAuthorKey(key, { from, to });
      const displayAuthor = (data.products[0] && data.products[0].author) || key;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ author: displayAuthor, author_key: key, ...data }));
    } catch (e) {
      log(`/api/royalties/admin/author-detail error: ${e.message}`);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  } else if (urlPath === '/api/royalties/me' && req.method === 'GET') {
    // Per-user royalty statement. Scoped server-side via products.author
    // match on the signed-in user's identity — no query param widens the
    // scope. Actual compute (policy + per-product rollup) lives in
    // royalties.js so the same math powers /api/payouts/me.
    //
    // Root users are business-owners paying themselves — no royalties
    // tracked for them. Short-circuit to an empty shape so the page renders
    // the "nothing to show" state instead of their own products.
    try {
      if (auth.isRoot(req.auth.roles)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          policy: { rate_pct: royalties.ROYALTY_RATE_PCT },
          products: [], items: [],
          summary: { orders: 0, units: 0, gross_cents: 0, royalty_cents: 0 },
        }));
        return;
      }
      const u = new URL(req.url, 'http://localhost');
      const from = u.searchParams.get('from') ? Number(u.searchParams.get('from')) : null;
      const to = u.searchParams.get('to') ? Number(u.searchParams.get('to')) : null;
      const data = royalties.computeUserRoyalties(req.auth.user, { from, to });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    } catch (e) {
      log(`/api/royalties/me error: ${e.message}`);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  } else if (urlPath === '/api/dashboard/collab' && req.method === 'GET') {
    // Collab dashboard rollup — royalty earnings bucketed by shipped_at over
    // a selectable window. Reuses computeUserRoyalties (no from/to so we get
    // every shipped item the user is the author on) and then filters/buckets
    // by shipped_at locally. Window keys: 1d/7d/30d/90d/all. For "all" we
    // adapt bucket size to the data span so the chart never explodes into
    // hundreds of bars.
    try {
      if (auth.isRoot(req.auth.roles)) {
        // Root has no royalties of its own — same shape as /api/royalties/me.
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          window: '30d', bucket_size: 'day', range: { from: null, to: Date.now() },
          summary: { window_cents: 0, last_24h_cents: 0, rolling_7d_avg_cents: 0, units: 0, orders: 0 },
          series: [],
        }));
        return;
      }
      const u = new URL(req.url, 'http://localhost');
      const windowKey = (u.searchParams.get('window') || '30d').toLowerCase();
      const validWindows = new Set(['1d', '7d', '30d', '90d', 'all']);
      const win = validWindows.has(windowKey) ? windowKey : '30d';
      const now = Date.now();
      const FIXED_WINDOW_MS = {
        '1d':  24 * 3600_000,
        '7d':   7 * 86400_000,
        '30d': 30 * 86400_000,
        '90d': 90 * 86400_000,
      };

      // Pull every shipped royalty item for the user. Cheaper than re-running
      // for each window since the per-user dataset is small (their authored
      // products only).
      const data = royalties.computeUserRoyalties(req.auth.user, {});
      const allItems = (data.items || []).filter(it => it.shipped_at != null);

      let from;
      if (win === 'all') {
        const earliest = allItems.reduce((min, it) => Math.min(min, it.shipped_at), Infinity);
        from = Number.isFinite(earliest) ? earliest : (now - FIXED_WINDOW_MS['30d']);
      } else {
        from = now - FIXED_WINDOW_MS[win];
      }

      let bucketSize;
      if (win === '1d') bucketSize = 'hour';
      else if (win === '7d' || win === '30d' || win === '90d') bucketSize = 'day';
      else {
        const spanMs = now - from;
        if (spanMs <= 2 * 86400_000)        bucketSize = 'hour';
        else if (spanMs <= 60 * 86400_000)  bucketSize = 'day';
        else if (spanMs <= 365 * 86400_000) bucketSize = 'week';
        else                                bucketSize = 'month';
      }

      // Local-time aware bucket boundaries — day/week/month bars line up
      // with how the user actually thinks about calendar days.
      function bucketStart(ms) {
        const d = new Date(ms);
        if (bucketSize === 'hour') {
          d.setMinutes(0, 0, 0);
        } else if (bucketSize === 'day') {
          d.setHours(0, 0, 0, 0);
        } else if (bucketSize === 'week') {
          // Week starts Monday — getDay returns 0=Sun..6=Sat.
          d.setHours(0, 0, 0, 0);
          const day = d.getDay();
          const offset = (day + 6) % 7;
          d.setDate(d.getDate() - offset);
        } else {
          d.setHours(0, 0, 0, 0);
          d.setDate(1);
        }
        return d.getTime();
      }
      function bucketStep(ms) {
        const d = new Date(ms);
        if (bucketSize === 'hour') d.setHours(d.getHours() + 1);
        else if (bucketSize === 'day') d.setDate(d.getDate() + 1);
        else if (bucketSize === 'week') d.setDate(d.getDate() + 7);
        else d.setMonth(d.getMonth() + 1);
        return d.getTime();
      }

      // Pre-seed every bucket in [from, now] so empty periods still render
      // as zero-bars on the chart, then accumulate items into the right bucket.
      const buckets = new Map();
      let cursor = bucketStart(from);
      const endCursor = bucketStart(now);
      while (cursor <= endCursor) {
        buckets.set(cursor, { bucket_start_ms: cursor, royalty_cents: 0, units: 0, orders: new Set() });
        cursor = bucketStep(cursor);
      }

      let windowCents = 0;
      let windowUnits = 0;
      const windowOrders = new Set();
      let last24hCents = 0;
      let last7dCents = 0;
      const cutoff24h = now - 24 * 3600_000;
      const cutoff7d  = now - 7 * 86400_000;
      for (const it of allItems) {
        if (it.shipped_at < from || it.shipped_at > now) continue;
        const key = bucketStart(it.shipped_at);
        let b = buckets.get(key);
        if (!b) {
          b = { bucket_start_ms: key, royalty_cents: 0, units: 0, orders: new Set() };
          buckets.set(key, b);
        }
        b.royalty_cents += it.royalty_cents || 0;
        b.units += Number(it.quantity) || 0;
        if (it.order_id) b.orders.add(it.order_id);

        windowCents += it.royalty_cents || 0;
        windowUnits += Number(it.quantity) || 0;
        if (it.order_id) windowOrders.add(it.order_id);
        if (it.shipped_at >= cutoff24h) last24hCents += it.royalty_cents || 0;
        if (it.shipped_at >= cutoff7d)  last7dCents  += it.royalty_cents || 0;
      }

      const series = [...buckets.values()]
        .sort((a, b) => a.bucket_start_ms - b.bucket_start_ms)
        .map(b => ({
          bucket_start_ms: b.bucket_start_ms,
          royalty_cents: b.royalty_cents,
          units: b.units,
          orders: b.orders.size,
        }));

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        window: win,
        bucket_size: bucketSize,
        range: { from, to: now },
        summary: {
          window_cents: windowCents,
          last_24h_cents: last24hCents,
          rolling_7d_avg_cents: Math.round(last7dCents / 7),
          units: windowUnits,
          orders: windowOrders.size,
        },
        series,
      }));
    } catch (e) {
      log(`/api/dashboard/collab error: ${e.message}`);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  } else if (urlPath === '/api/payouts/admin' && req.method === 'GET') {
    // Admin-only per-user payouts rollup. One entry per non-root user with
    // their combined earnings (royalties today; build fees when wired),
    // their authored product count, and the per-product breakdown in-window
    // so the UI can drill into "what do I owe, and why" without a second
    // round trip. Root is the payer, never a row here.
    if (!auth.isAdmin(req.auth.roles)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'forbidden — admin role required' }));
      return;
    }
    try {
      const u = new URL(req.url, 'http://localhost');
      const from = u.searchParams.get('from') ? Number(u.searchParams.get('from')) : null;
      const to = u.searchParams.get('to') ? Number(u.searchParams.get('to')) : null;

      const users = usersDb.listUsers().filter(u => !(u.roles || []).includes('root'));
      // One bulk query for paid totals — avoids N+1 across the user list.
      const paidByUser = usersDb.totalPaidByUser();
      const rows = users.map(u => {
        const payout = royalties.computeUserPayout(u, { from, to });
        const myRoy = royalties.computeUserRoyalties(u, { from, to });
        // products sold in this window = authored products with units > 0
        const soldInWindow = myRoy.products.filter(p => (p.units || 0) > 0).length;
        // Lifetime numbers ignore the window filter — owed = lifetime earned
        // minus everything we've ever paid this user.
        const lifetimeEarned = royalties.computeUserLifetimeEarned(u);
        const lifetimePaid = paidByUser.get(u.id) || 0;
        const currentlyOwed = Math.max(0, lifetimeEarned - lifetimePaid);
        return {
          user: {
            id: u.id,
            username: u.username,
            display_name: u.display_name || u.username,
            roles: u.roles,
            is_active: !!u.is_active,
            venmo_username: u.venmo_username || null,
          },
          total_cents: payout.total_cents,
          sources: payout.sources,
          // Lifetime accounting — what drives the "Pay" button amount.
          lifetime_earned_cents: lifetimeEarned,
          lifetime_paid_cents: lifetimePaid,
          currently_owed_cents: currentlyOwed,
          // Full per-product breakdown (authored + not-yet-sold). Zero-unit
          // products sort to the end so the drill-down starts with what's
          // actually earning.
          products: myRoy.products,
          authored_count: myRoy.products.length,
          sold_in_window_count: soldInWindow,
        };
      });
      // Sort by currently owed (the operationally relevant column) so the
      // top of the list is "who needs to be paid right now". Ties fall back
      // to alphabetical by display name.
      rows.sort((a, b) => {
        if (b.currently_owed_cents !== a.currently_owed_cents) {
          return b.currently_owed_cents - a.currently_owed_cents;
        }
        return (a.user.display_name || '').localeCompare(b.user.display_name || '');
      });

      // Aggregate summary across every user.
      const summary = {
        user_count: rows.length,
        total_cents: rows.reduce((s, r) => s + (r.total_cents || 0), 0),
        royalties_cents: rows.reduce((s, r) => {
          const src = (r.sources || []).find(x => x.key === 'royalties');
          return s + (src ? src.total_cents : 0);
        }, 0),
        build_fees_cents: rows.reduce((s, r) => {
          const src = (r.sources || []).find(x => x.key === 'build_fees');
          return s + (src ? src.total_cents : 0);
        }, 0),
        lifetime_earned_cents: rows.reduce((s, r) => s + (r.lifetime_earned_cents || 0), 0),
        lifetime_paid_cents: rows.reduce((s, r) => s + (r.lifetime_paid_cents || 0), 0),
        currently_owed_cents: rows.reduce((s, r) => s + (r.currently_owed_cents || 0), 0),
      };

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        policy: { rate_pct: royalties.ROYALTY_RATE_PCT },
        summary,
        users: rows,
        venmo: tokenManager.getVenmoStatus(),
        capabilities: { canSendPayments: auth.isRoot(req.auth.roles) },
      }));
    } catch (e) {
      log(`/api/payouts/admin error: ${e.message}`);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  } else if (urlPath === '/api/payouts/me' && req.method === 'GET') {
    // Combined earnings view for the signed-in user — sum across every
    // source (royalties today; build fees when wired in). Any authenticated
    // user can hit this; the compute module filters by session identity.
    //
    // Root is excluded on the same logic as /api/royalties/me.
    try {
      if (auth.isRoot(req.auth.roles)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          user: auth.publicUserShape(req.auth.user, req.auth.roles),
          sources: [], total_cents: 0,
        }));
        return;
      }
      const u = new URL(req.url, 'http://localhost');
      const from = u.searchParams.get('from') ? Number(u.searchParams.get('from')) : null;
      const to = u.searchParams.get('to') ? Number(u.searchParams.get('to')) : null;
      const payout = royalties.computeUserPayout(req.auth.user, { from, to });
      // Pull line items too so the payouts page can show a sales table in
      // addition to the source-cards summary. Shares the same compute call
      // as /api/royalties/me to keep the numbers consistent.
      const roy = royalties.computeUserRoyalties(req.auth.user, { from, to });
      // Lifetime accounting — same calc path as the admin view, scoped to
      // the signed-in user. Each user can see their own payment history.
      const lifetimeEarned = royalties.computeUserLifetimeEarned(req.auth.user);
      const lifetimePaid = usersDb.totalPaidToUser(req.auth.user.id);
      const currentlyOwed = Math.max(0, lifetimeEarned - lifetimePaid);
      const payments = usersDb.listPayoutsForUser(req.auth.user.id);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        user: auth.publicUserShape(req.auth.user, req.auth.roles),
        ...payout,
        items: roy.items,
        lifetime_earned_cents: lifetimeEarned,
        lifetime_paid_cents: lifetimePaid,
        currently_owed_cents: currentlyOwed,
        payments,
      }));
    } catch (e) {
      log(`/api/payouts/me error: ${e.message}`);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  } else if (urlPath === '/api/payouts/send' && req.method === 'POST') {
    // Root-only. Cofounder is admin enough to view the page but explicitly
    // not allowed to move money — failure mode of a wrong send is real
    // dollars to the wrong person. The middleware's ADMIN_WRITE gate would
    // let cofounder through; we tighten to root here.
    if (!auth.isRoot(req.auth.roles)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'forbidden — root role required' }));
      return;
    }
    readBody(req).then(async raw => {
      try {
        const body = JSON.parse(raw || '{}');
        const targetUserId = Number(body.user_id);
        const amountCents = Number(body.amount_cents);
        const note = typeof body.note === 'string' ? body.note.slice(0, 500) : '';

        if (!Number.isInteger(targetUserId) || targetUserId <= 0) {
          throw new Error('user_id is required.');
        }
        if (!Number.isInteger(amountCents) || amountCents <= 0) {
          throw new Error('amount_cents must be a positive integer.');
        }

        const target = usersDb.getUserById(targetUserId);
        if (!target) throw new Error('Recipient user not found.');
        const targetRoles = usersDb.getRoles(targetUserId);
        if (targetRoles.includes('root')) {
          throw new Error('Cannot send a payout to the root user.');
        }
        if (!target.is_active) {
          throw new Error('Recipient user is deactivated.');
        }
        if (!target.venmo_username) {
          throw new Error('Recipient has no Venmo handle on file. Add one in Permissions.');
        }

        // Refuse to send more than what we owe — guards against typos and
        // negative balances.
        const lifetimeEarned = royalties.computeUserLifetimeEarned(target);
        const lifetimePaid = usersDb.totalPaidToUser(targetUserId);
        const currentlyOwed = Math.max(0, lifetimeEarned - lifetimePaid);
        if (amountCents > currentlyOwed) {
          throw new Error(`Amount exceeds currently owed ($${(currentlyOwed / 100).toFixed(2)}).`);
        }

        // Confirm Venmo is connected before spending the operator's time on
        // the subprocess call. The send helper double-checks anyway.
        tokenManager.getVenmoCredentials();

        const result = await payoutsVenmo.sendVenmoPayment({
          handle: target.venmo_username,
          amountCents,
          note,
        });

        if (!result.ok) {
          log(`/api/payouts/send venmo failure: ${result.error}`);
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Venmo send failed: ' + result.error }));
          return;
        }

        // Only record AFTER the API call succeeded — a failed send must not
        // produce a ledger row.
        const payoutId = usersDb.recordPayout({
          userId: targetUserId,
          amountCents,
          note,
          handleAtSend: target.venmo_username,
          venmoTargetUserId: result.venmo_target_user_id || null,
          sentByUserId: req.auth.user.id,
        });

        log(`/api/payouts/send: $${(amountCents / 100).toFixed(2)} → @${target.venmo_username} (user ${targetUserId}) by ${req.auth.user.username}`);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          payout_id: payoutId,
          amount_cents: amountCents,
          venmo_target_user_id: result.venmo_target_user_id || null,
        }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    }).catch(e => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    });
  } else if (req.method === 'GET' && urlPath.startsWith('/api/payouts/history/')) {
    // Per-user payment history — admins (root + cofounder) can hit any user;
    // any authenticated user can hit their own.
    const m = urlPath.match(/^\/api\/payouts\/history\/(\d+)$/);
    if (!m) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    const targetId = Number(m[1]);
    const isSelf = req.auth.user.id === targetId;
    if (!isSelf && !auth.isAdmin(req.auth.roles)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'forbidden' }));
      return;
    }
    try {
      const payments = usersDb.listPayoutsForUser(targetId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ payments }));
    } catch (e) {
      log(`/api/payouts/history error: ${e.message}`);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  } else if (urlPath === '/api/analytics/timeseries' && req.method === 'GET') {
    try {
      const u = new URL(req.url, 'http://localhost');
      const series = orderLedger.getTimeseries({
        from: u.searchParams.get('from') ? Number(u.searchParams.get('from')) : null,
        to: u.searchParams.get('to') ? Number(u.searchParams.get('to')) : null,
        platform: u.searchParams.get('platform') || null,
        shippedOnly: u.searchParams.get('shippedOnly') === '1',
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ series }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  } else if (urlPath === '/api/analytics/product-economics' && req.method === 'GET') {
    try {
      const u = new URL(req.url, 'http://localhost');
      const products = orderLedger.getProductEconomics({
        from: u.searchParams.get('from') ? Number(u.searchParams.get('from')) : null,
        to: u.searchParams.get('to') ? Number(u.searchParams.get('to')) : null,
        platform: u.searchParams.get('platform') || null,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ products }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  } else if (urlPath === '/api/shipping-costs/fill' && req.method === 'POST') {
    // Scrape Pirateship for the shipping cost of N pending shipped orders.
    // Attaches to the always-on CDP Chrome; runs async and the HTTP response
    // returns aggregate stats when the harvest finishes.
    (async () => {
      try {
        const u = new URL(req.url, 'http://localhost');
        const limit = Number(u.searchParams.get('limit')) || 10;
        const debug = u.searchParams.get('debug') === '1';
        const r = await shippingCostScraper.fillShippingCosts({
          limit, debug,
          log: (m) => log('[shipping-cost] ' + m),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(r));
      } catch (e) {
        log(`[shipping-cost] fill failed: ${e.message}`);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    })();
  } else if (urlPath === '/api/shipping-costs/pending' && req.method === 'GET') {
    // Peek at what's waiting for a Pirateship lookup. Useful for the UI.
    try {
      const u = new URL(req.url, 'http://localhost');
      const limit = Number(u.searchParams.get('limit')) || 100;
      const pending = orderLedger.getOrdersPendingShippingCost({ limit });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ pending, count: pending.length }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  } else if (urlPath === '/api/analytics/ship-times' && req.method === 'GET') {
    try {
      const u = new URL(req.url, 'http://localhost');
      const buckets = orderLedger.getShipTimeBuckets({
        from: u.searchParams.get('from') ? Number(u.searchParams.get('from')) : null,
        to: u.searchParams.get('to') ? Number(u.searchParams.get('to')) : null,
        platform: u.searchParams.get('platform') || null,
        shippedOnly: u.searchParams.get('shippedOnly') === '1',
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ buckets }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  } else if (urlPath === '/api/analytics/hourly' && req.method === 'GET') {
    try {
      const u = new URL(req.url, 'http://localhost');
      const hours = orderLedger.getHourlyDistribution({
        from: u.searchParams.get('from') ? Number(u.searchParams.get('from')) : null,
        to: u.searchParams.get('to') ? Number(u.searchParams.get('to')) : null,
        platform: u.searchParams.get('platform') || null,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ hours }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  } else if (urlPath === '/api/analytics/customers' && req.method === 'GET') {
    try {
      const u = new URL(req.url, 'http://localhost');
      const stats = orderLedger.getCustomerStats({
        from: u.searchParams.get('from') ? Number(u.searchParams.get('from')) : null,
        to: u.searchParams.get('to') ? Number(u.searchParams.get('to')) : null,
        platform: u.searchParams.get('platform') || null,
        topLimit: u.searchParams.get('topLimit') ? Number(u.searchParams.get('topLimit')) : 10,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(stats));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  } else if (urlPath === '/api/analytics/backlog' && req.method === 'GET') {
    // Point-in-time view of currently-unshipped orders by age. Independent
    // of the page's date filter — the user always wants to see "what's
    // stuck right now," not what was open inside some historical window.
    try {
      const u = new URL(req.url, 'http://localhost');
      const data = orderLedger.getOpenBacklog({
        platform: u.searchParams.get('platform') || null,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  } else if (urlPath === '/api/analytics/shipping-geo' && req.method === 'GET') {
    try {
      const u = new URL(req.url, 'http://localhost');
      const data = orderLedger.getShippingGeoBreakdown({
        from: u.searchParams.get('from') ? Number(u.searchParams.get('from')) : null,
        to: u.searchParams.get('to') ? Number(u.searchParams.get('to')) : null,
        platform: u.searchParams.get('platform') || null,
        topLimit: u.searchParams.get('topLimit') ? Number(u.searchParams.get('topLimit')) : 10,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  } else if (req.url === '/api/state') {
    // The kanban page (public/app.js) hits this. Orders are now sourced
    // from order_ledger; the rest of state.json (inventory, printJobs,
    // sparePartsStock) still lives on disk and is merged in.
    const state = loadState();
    const allOrders = orderLedger.listKanbanOrders();
    const byPlatform = { etsy: [], ebay: [], medusa: [], tiktok: [] };
    for (const o of allOrders) {
      if (!byPlatform[o.platform]) byPlatform[o.platform] = [];
      byPlatform[o.platform].push(o);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      orders: byPlatform,
      inventory: state.inventory || {},
      printJobs: state.printJobs || {},
      sparePartsStock: state.sparePartsStock || {},
      lastSync: {
        orders: catalogDb.kvGet('sync.orders.last_at') || state.lastSync?.orders || null,
        inventory: catalogDb.kvGet('sync.inventory.last_at') || state.lastSync?.inventory || null,
      },
      dailyNewOrders: getDailyNewOrders(),
    }));
  } else if (req.url === '/api/orders' && req.method === 'GET') {
    // Sourced from order_ledger now (not state.json). The ledger is the
    // single source of truth for kanban + analytics; orderLedger.listKanbanOrders
    // reconstructs the unified shape /api/orders has historically returned.
    // Default 60-day shipped-window keeps the Shipped tab from accumulating
    // years of history.
    const allOrders = orderLedger.listKanbanOrders().sort((a, b) => {
      const aTime = a.shipByTimestamp || Infinity;
      const bTime = b.shipByTimestamp || Infinity;
      return aTime - bTime;
    });
    const byPlatform = { etsy: [], ebay: [], medusa: [], tiktok: [] };
    for (const o of allOrders) {
      if (!byPlatform[o.platform]) byPlatform[o.platform] = [];
      byPlatform[o.platform].push(o);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      orders: allOrders,
      byPlatform,
      lastSync: catalogDb.kvGet('sync.orders.last_at') || null,
      dailyNewOrders: getDailyNewOrders(),
    }));
  } else if (req.url === '/api/orders/recent-completed' && req.method === 'GET') {
    // Feeds the "Link to order" picker on the new-ticket modal. Pulled
    // narrow on purpose so the client can fetch a 60-day window in one
    // shot and filter buyer name / item title client-side.
    try {
      const list = orderLedger.listRecentlyCompleted({ days: 60, limit: 300 });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ orders: list }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  } else if (req.url === '/api/orders/sync' && req.method === 'POST') {
    syncOrders()
      .then(result => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, ...result }));
      })
      .catch(e => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      });
  } else if (req.url === '/api/inventory/sync' && req.method === 'POST') {
    syncInventory()
      .then(inventory => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, inventory }));
      })
      .catch(e => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      });
  } else if (req.url.startsWith('/api/orders/') && req.method === 'PATCH') {
    handleOrderUpdate(req, res);
  } else if (req.url.match(/\/api\/orders\/[^/]+\/star$/) && req.method === 'POST') {
    // Toggle star on order — write ledger first, then mirror to state.json.
    const composite = req.url.split('/')[3];
    const { platform, orderId } = orderLedger.splitKanbanId(composite);
    const ledgerRow = catalogDb.getDb().prepare(
      `SELECT starred FROM order_ledger WHERE platform = ? AND order_id = ?`
    ).get(platform, String(orderId));
    if (!ledgerRow) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Order not found' }));
      return;
    }
    const newStarred = !ledgerRow.starred;
    orderLedger.setKanbanFields(platform, orderId, { starred: newStarred });

    const state = loadState();
    for (const p of ['etsy', 'ebay', 'medusa', 'tiktok']) {
      const order = (state.orders[p] || []).find(o => o.id === composite);
      if (order) { order.starred = newStarred; break; }
    }
    saveState(state);

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, starred: newStarred }));
  } else if (req.url === '/api/config' && req.method === 'GET') {
    const config = loadConfig();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(config));
  } else if (req.url === '/api/package-suggestions' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(packageSuggestions.getAll()));
  } else if (req.url === '/api/orders/bulk-package' && req.method === 'POST') {
    handleBulkPackageUpdate(req, res);
  } else if (req.url === '/api/rates' && req.method === 'POST') {
    handleGetRates(req, res);
  } else if (req.url === '/api/labels/purchase' && req.method === 'POST') {
    handlePurchaseLabels(req, res);
  } else if (req.url === '/api/usps/schedule-pickup' && req.method === 'POST') {
    handleScheduleUspsPickup(req, res);
  } else if (req.url === '/api/labels/reprint' && req.method === 'POST') {
    handleReprintLabel(req, res);
  } else if (req.url === '/api/orders/print-status' && req.method === 'POST') {
    handlePrintStatusUpdate(req, res);
  } else if (req.url === '/api/orders/parts/mark-printed' && req.method === 'POST') {
    handleMarkPartsPrinted(req, res);
  } else if (req.url === '/api/orders/return-to-new' && req.method === 'POST') {
    handleReturnToNew(req, res);
  } else if (req.url === '/api/orders/reprint-packing-slip' && req.method === 'POST') {
    handleReprintPackingSlip(req, res);
  } else if (req.url === '/api/sample-orders' && req.method === 'GET') {
    // Return sample shipped orders for development
    const samplePath = path.join(__dirname, 'data', 'sample_orders.json');
    if (fs.existsSync(samplePath)) {
      const data = fs.readFileSync(samplePath, 'utf-8');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(data);
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('[]');
    }

  } else if (req.url.startsWith('/api/packing-slips') && req.method === 'GET') {
    (async () => {
      try {
        const u = new URL(req.url, 'http://local');
        const ids = (u.searchParams.get('orderIds') || '').split(',').map(s => s.trim()).filter(Boolean);
        const autoPrint = u.searchParams.get('autoPrint') === '1';
        const format = (u.searchParams.get('format') || 'html').toLowerCase();
        const state = loadState();
        const orders = packingSlip.collectOrders(state, ids);

        // ?format=pdf renders through the same puppeteer pipeline that feeds
        // the Brother — lets operators eyeball the actual print output
        // without sending paper.
        if (format === 'pdf') {
          const filled = await ordersApi.backfillEtsyThumbnails(orders).catch(() => 0);
          if (filled > 0) saveState(state);
          const puppeteerQueue = require('./puppeteer-queue');
          const pdf = await puppeteerQueue.enqueue({
            label: `packingSlipPdf(${orders.length})`,
            fn: () => packingSlipPrinter.renderOrdersToPdf(orders),
          });
          if (!pdf) {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('No matching orders.');
            return;
          }
          res.writeHead(200, {
            'Content-Type': 'application/pdf',
            'Content-Disposition': 'inline; filename="packing-slips.pdf"',
            'Cache-Control': 'no-cache',
          });
          res.end(pdf);
          return;
        }

        const html = packingSlip.renderPackingSlipsHtml(orders, { autoPrint });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(html);
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('packing slip error: ' + e.message);
      }
    })();

  } else if (req.url === '/api/inventory/spare-parts' && req.method === 'POST') {
    // Manual add from the inventory page's part picker. Creates a new
    // spare-parts row keyed by partId (or bumps count if it already exists).
    // Metadata is only written on first creation so re-picking a part you've
    // hand-edited later doesn't clobber your edits.
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      try {
        const payload = body ? JSON.parse(body) : {};
        const { partId, name, color, material } = payload;
        const count = Number(payload.count);
        if (!partId || !Number.isFinite(count) || count <= 0) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'partId and positive count required' }));
          return;
        }
        const existed = !!spareParts.getStock(partId);
        const row = spareParts.adjustStock(partId, count, 'manual-add', { source: 'ui' });
        if (!row) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'failed to create part' }));
          return;
        }
        // Seed metadata from the picked catalog row only on first creation.
        if (!existed && (name || color || material)) {
          spareParts.updateMeta(partId, {
            name: name || undefined,
            color: color || undefined,
            material: material || undefined,
          });
        }
        const fresh = spareParts.getStock(partId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          part: {
            partId,
            count: fresh?.count ?? row.count,
            name: fresh?.name ?? row.name,
            color: fresh?.color ?? row.color,
            material: fresh?.material ?? row.material,
          },
        }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });

  } else if (req.url === '/api/inventory/spare-parts' && req.method === 'GET') {
    // Spare printed parts — overflow from bulk plates, consumed on future
    // orders. Joined with the catalog so the UI can group parts under the
    // products they belong to; a part in multiple BOMs appears in each.
    const parts = spareParts.getAll();
    let productsByPart = {};
    try {
      productsByPart = catalogDb.getProductsForPartIds(parts.map(p => p.partId));
    } catch (e) {
      log(`spare-parts product lookup failed: ${e.message}`);
    }
    const enriched = parts.map(p => ({ ...p, products: productsByPart[p.partId] || [] }));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ parts: enriched }));

  } else if (req.url.match(/^\/api\/inventory\/spare-parts\/[^/]+$/) && req.method === 'PATCH') {
    // Manual edit from the inventory page: adjust count by a signed delta
    // and/or update metadata (name/color/material). partId is the row key
    // and cannot be changed — to rename, delete and re-create.
    //
    // Stock adjustments (`delta`) are operational and stay open to all
    // authenticated users. Metadata edits (`name`/`color`/`material`) modify
    // a master-data row and are admin-only.
    const m = req.url.match(/^\/api\/inventory\/spare-parts\/([^/]+)$/);
    const partId = decodeURIComponent(m[1]);
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      try {
        const payload = body ? JSON.parse(body) : {};
        const { delta, name, color, material, reason } = payload;
        const isMetadataEdit = name !== undefined || color !== undefined || material !== undefined;
        if (isMetadataEdit && !auth.isAdmin(req.auth.roles)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'forbidden — admin role required to edit part metadata' }));
          return;
        }
        let row = null;
        if (isMetadataEdit) {
          row = spareParts.updateMeta(partId, { name, color, material });
        }
        if (Number.isFinite(delta) && delta !== 0) {
          row = spareParts.adjustStock(partId, delta, reason || 'manual-adjust', { source: 'ui' });
        }
        if (!row) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'part not found or no changes' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ part: { partId, count: row.count, name: row.name, color: row.color, material: row.material } }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });

  } else if (urlPath === '/api/stats/heatmap' && req.method === 'GET') {
    // Production density heatmap. Grid is always 7 rows; the client passes
    // `cols=N` based on its measured panel width so the heatmap fills the
    // available space at any viewport size. Each window divides its time
    // range into 7×N equal buckets — labels on each axis change to reflect
    // what those buckets represent.
    //
    //   day  → today (24h)        bucket = window/(7N)
    //   7d   → trailing 7 days
    //   30d  → trailing 30d
    //   all  → 53 calendar weeks aligned to Sunday (bucket forced to 1 day
    //          when N=53 so the layout matches GitHub's contribution graph)
    try {
      const qs = req.url.includes('?') ? req.url.split('?')[1] : '';
      const q = Object.fromEntries(new URLSearchParams(qs));
      const window = ['day', '7d', '30d', 'all'].includes(q.window) ? q.window : 'day';
      const cols = Math.min(150, Math.max(10, parseInt(q.cols, 10) || 53));
      const now = Date.now();
      const DAY = 86400_000;
      const HEATMAP_ROWS = 7;
      const TOTAL_CELLS = HEATMAP_ROWS * cols;
      let bucketSize, startMs, endMs;
      if (window === 'all') {
        // Span = N weeks ending today, aligned to a Sunday so col=floor(i/7)
        // maps to a calendar week. Bucket = 1 day exactly.
        const today = new Date(now);
        today.setHours(0, 0, 0, 0);
        endMs = today.getTime() + DAY;
        const back = new Date(endMs - cols * 7 * DAY);
        back.setDate(back.getDate() - back.getDay()); // Sunday
        back.setHours(0, 0, 0, 0);
        startMs = back.getTime();
        bucketSize = DAY;
      } else {
        const windowMs = window === 'day' ? DAY
          : window === '7d' ? 7 * DAY
          : 30 * DAY;
        endMs = now;
        startMs = endMs - windowMs;
        bucketSize = windowMs / TOTAL_CELLS;
      }
      const heatmap = telemetry.getHeatmap({
        start_ms: startMs,
        end_ms: endMs,
        bucket_size_ms: bucketSize,
        now,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        window,
        rows: HEATMAP_ROWS,
        cols,
        bucket_size_ms: bucketSize,
        start_ms: startMs,
        end_ms: endMs,
        now_ms: now,
        buckets: heatmap.buckets,
      }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }

  } else if (urlPath === '/api/stats/overview' && req.method === 'GET') {
    // Business telemetry for the dashboard. Query params:
    //   window = 'day' | '7d' | '30d' | 'all' (default: 'day')
    //   days   = int (for the daily series; default 30)
    try {
      const qs = req.url.includes('?') ? req.url.split('?')[1] : '';
      const q = Object.fromEntries(new URLSearchParams(qs));
      const WINDOWS = {
        day: 86400_000,
        '7d': 7 * 86400_000,
        '30d': 30 * 86400_000,
        all: null,
      };
      const key = WINDOWS.hasOwnProperty(q.window) ? q.window : 'day';
      const windowMs = WINDOWS[key];
      const days = Math.min(365, Math.max(1, parseInt(q.days, 10) || 30));
      const overview = telemetry.getOverview({ windowMs });
      const series = telemetry.getDailySeries({ days });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ window: key, overview, series }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }

  } else if (req.url.match(/^\/api\/inventory\/spare-parts\/[^/]+$/) && req.method === 'DELETE') {
    if (!auth.isAdmin(req.auth.roles)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'forbidden — admin role required' }));
      return;
    }
    const m = req.url.match(/^\/api\/inventory\/spare-parts\/([^/]+)$/);
    const partId = decodeURIComponent(m[1]);
    const deleted = spareParts.deletePart(partId);
    if (!deleted) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'part not found' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ deleted }));

  } else if (req.url === '/api/print-jobs/active' && req.method === 'GET') {
    // Active + recently-resolved jobs, used by the modal + orders board to
    // render the "printing" pill state between Print click and MQTT FINISH.
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jobs: printJobTracker.getActiveJobs() }));

  } else if (req.url === '/api/print-jobs/init-progress' && req.method === 'POST') {
    // Lets the client seed partsProgress.needed once it has resolved the BOM
    // for a given item. Idempotent; never lowers needed or wipes printed.
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      try {
        const { orderId, itemIndex, bom, itemQty } = JSON.parse(body);
        const progress = printJobTracker.initPartsProgress(orderId, itemIndex, bom, itemQty);
        res.writeHead(progress ? 200 : 404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(progress ? { partsProgress: progress } : { error: 'order/item not found' }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });

  } else if (req.url.match(/^\/api\/print-jobs\/[^/]+\/confirm$/) && req.method === 'POST') {
    // User confirmation for a job that the printer reported FINISH on. 'succeeded'
    // credits partsProgress + pushes overflow to spare-parts stock; 'failed'
    // just clears printing without crediting. Also works to manually resolve
    // jobs that never reached a clean terminal state on the printer.
    const m = req.url.match(/^\/api\/print-jobs\/([^/]+)\/confirm$/);
    const jobId = decodeURIComponent(m[1]);
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      try {
        const { outcome } = JSON.parse(body);
        const job = printJobTracker.confirmJob(jobId, outcome);
        res.writeHead(job ? 200 : 404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(job ? { job } : { error: 'job not found' }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });

  } else if (req.url.match(/^\/api\/print-jobs\/[^/]+\/stream(\?|$)/) && req.method === 'GET') {
    // Server-Sent Events: emit `stage` events as the Python lookup progresses,
    // then a `result` event with the final payload (or `error`), then `done`.
    // Consumers: send-to-printer.js modal. The non-stream JSON route below is
    // kept for callers that just want the final result.
    const pathOnly = req.url.split('?')[0];
    const match = pathOnly.match(/^\/api\/print-jobs\/([^/]+)\/stream$/);
    const sku = decodeURIComponent(match[1]);
    // Bed toggle (SuperTack vs Textured). Defaults to supertak — matches the
    // Python script's default and the pre-resolution the server does when
    // orders flip to In Progress.
    const qs = new URLSearchParams(req.url.split('?')[1] || '');
    const reqBed = (qs.get('bedType') || 'supertak').toLowerCase();
    const bedType = (reqBed === 'textured') ? 'textured' : 'supertak';

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    // Initial heartbeat so intermediate proxies flush headers immediately.
    res.write(': connected\n\n');

    let closed = false;
    const send = (event, data) => {
      if (closed) return;
      try {
        res.write(`event: ${event}\n`);
        res.write(`data: ${JSON.stringify(data)}\n\n`);
      } catch {}
    };

    const heartbeat = setInterval(() => {
      if (closed) return;
      try { res.write(': ping\n\n'); } catch {}
    }, 15000);

    req.on('close', () => {
      closed = true;
      clearInterval(heartbeat);
      // Can't cancel the shared Python job (other subscribers may still be
      // listening), but we stop writing to this socket.
    });

    printFilesApi.getPrintJobsForSku(sku, bedType, {
      onStage: (stage) => send('stage', { stage }),
    }).then((result) => {
      if (result && result.error && !result.product) {
        send('error', { message: result.error });
      } else {
        send('result', result);
      }
      send('done', {});
      clearInterval(heartbeat);
      if (!closed) {
        closed = true;
        try { res.end(); } catch {}
      }
    }).catch((e) => {
      send('error', { message: e.message });
      send('done', {});
      clearInterval(heartbeat);
      if (!closed) {
        closed = true;
        try { res.end(); } catch {}
      }
    });

  } else if (req.url.startsWith('/api/print-jobs/by-part/') && req.method === 'GET') {
    // Catalog "Print" button on a part row hits this. Parts aren't directly
    // printable on Bambu — they live on plates inside a parent product's
    // sliced 3MF — so the resolver finds an owning product and tags the
    // payload with `pinnedPlate` for the modal to auto-select.
    const partId = decodeURIComponent(req.url.replace('/api/print-jobs/by-part/', '').replace(/\?.*/, ''));
    printFilesApi.getPrintJobsForPart(partId).then(result => {
      res.writeHead(result.error ? 404 : 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    }).catch(e => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    });

  } else if (req.url.startsWith('/api/print-jobs/') && req.method === 'GET') {
    const sku = decodeURIComponent(req.url.replace('/api/print-jobs/', '').replace(/\?.*/, ''));
    printFilesApi.getPrintJobsForSku(sku).then(result => {
      res.writeHead(result.error ? 404 : 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    }).catch(e => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    });

  } else if (req.url.startsWith('/api/print-files/') && req.method === 'GET') {
    // Get print file info and plates for a product
    const productTitle = decodeURIComponent(req.url.replace('/api/print-files/', '').replace(/\?.*/, ''));
    printFilesApi.getFileAndPlates(productTitle).then(result => {
      res.writeHead(result.error ? 400 : 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    }).catch(e => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    });

  } else if (req.url === '/api/bom/default-plate' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      try {
        const { product_id, part_id, plate_number } = JSON.parse(body || '{}');
        if (!product_id || !part_id) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'product_id and part_id required' }));
          return;
        }
        const plate = (plate_number === null || plate_number === undefined) ? null : Number(plate_number);
        const result = catalogDb.setDefaultPlate(product_id, part_id, plate);
        // Default-plate change is a BOM-shape edit; in-progress items pick
        // it up automatically via the same refresh path catalog mutations use.
        try { printFilesApi.invalidatePrintJobCache(); } catch {}
        refreshInProgressPrintJobs().catch(e => log(`refresh trigger failed: ${e.message}`));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, ...result }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });

  } else if (req.url === '/api/bom/add-from-parts-list' && req.method === 'POST') {
    // Add a parts_list entry (sticker, hardware, etc.) to a product's BOM.
    // The backend mirrors the parts_list row into `parts` on first use so
    // the existing product_parts → parts join stays uniform; a second
    // product requesting the same parts_list row reuses the mirror.
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      try {
        const { product_id, parts_list_id, quantity, notes } = JSON.parse(body || '{}');
        if (!product_id || !parts_list_id) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'product_id and parts_list_id required' }));
          return;
        }
        const q = Number.isFinite(Number(quantity)) && Number(quantity) > 0 ? Number(quantity) : 1;
        const result = catalogDb.addPartsListToBom(Number(product_id), Number(parts_list_id), q, notes || null);
        // BOM mutation — same refresh path as catalog edits.
        try { printFilesApi.invalidatePrintJobCache(); } catch {}
        refreshInProgressPrintJobs().catch(e => log(`refresh trigger failed: ${e.message}`));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, ...result }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });

  } else if (req.url === '/api/lan-printers' && req.method === 'GET') {
    // Merge LAN-direct printers with cloud-MQTT-tracked printers. When a
    // serial appears in both lists (e.g. a P1S that's both in
    // lan-printers.json and bound to the cloud account), drop the LAN copy
    // — its credentials are stale post-rename, so the cloud entry is the
    // one with real telemetry.
    const lanList = lanPrinter.getPrinters();
    const cloudList = bambuCloudStatus.getPrinters();
    const cloudSerials = new Set(cloudList.map(p => p.serial).filter(Boolean));
    const merged = [
      ...lanList.filter(p => !p.serial || !cloudSerials.has(p.serial)),
      ...cloudList,
    ];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ printers: merged }));

  } else if (urlPath === '/api/notifications' && req.method === 'GET') {
    // Live toast set for the current user — full role-filtered queue.
    // Client reconciles against this on every poll: ids in the response
    // get rendered, ids missing from the response (dismissed by another
    // user, or FIFO-evicted) get torn down.
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ notifications: notifications.listFor(req.auth.roles) }));

  } else if (urlPath.match(/^\/api\/notifications\/[^/]+\/dismiss$/) && req.method === 'POST') {
    // Global dismissal — anyone with audience access can clear a toast
    // for everyone. We refuse the call if the toast isn't in the user's
    // visible set so a builder can't reach in and clear a root-only
    // printer-finished toast they shouldn't even know about.
    const id = urlPath.split('/')[3];
    const visible = notifications.listFor(req.auth.roles).some(n => n.id === id);
    if (!visible) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'notification not found' }));
    } else {
      const removed = notifications.dismiss(id);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, dismissed: removed ? removed.id : null }));
    }

  } else if (req.url.match(/^\/api\/lan-printers\/[^/]+\/snapshot/) && req.method === 'GET') {
    const name = decodeURIComponent(req.url.split('/')[3].split('?')[0]);
    // Try LAN config first; fall through to cloud-status (which carries the
    // fresh post-rename access code merged with PrintPi camera routing).
    const lanP = lanPrinter.findPrinter(name);
    const cloudP = lanP ? null : bambuCloudStatus.findPrinter(name);
    const printer = lanP || cloudP;
    if (!printer) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Printer not found: ${name}` }));
      return;
    }
    // Both cloud and LAN paths share lan-printer's cache (cloud's getSnapshot
    // is a passthrough), so we always go through getSnapshotOrStale to pick
    // up the stale-fallback behavior.
    lanPrinter.getSnapshotOrStale(printer)
      .then(({ buf, stale, ageMs }) => {
        const headers = {
          'Content-Type': 'image/jpeg',
          'Content-Length': buf.length,
          'Cache-Control': 'no-cache',
        };
        if (stale) {
          headers['X-Snapshot-Stale'] = '1';
          headers['X-Snapshot-Age-Ms'] = String(ageMs);
        }
        res.writeHead(200, headers);
        res.end(buf);
      })
      .catch((e) => {
        log(`snapshot ${name} failed: ${e.message}`);
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      });

  } else if (req.url.match(/^\/api\/lan-printers\/[^/]+\/command$/) && req.method === 'POST') {
    const name = decodeURIComponent(req.url.split('/')[3]);
    const printer = lanPrinter.findPrinter(name);
    if (!printer) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `LAN printer not found: ${name}` }));
      return;
    }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        const { command, ...params } = payload;
        await lanPrinter.sendControlCommand(printer, command, params);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });

  } else if (req.url.match(/^\/api\/lan-printers\/[^/]+\/light$/) && req.method === 'POST') {
    const name = decodeURIComponent(req.url.split('/')[3]);
    const printer = lanPrinter.findPrinter(name);
    if (!printer) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `LAN printer not found: ${name}` }));
      return;
    }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        await lanPrinter.sendLightCommand(printer, !!payload.on);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });

  } else if (req.url.match(/^\/api\/lan-printers\/[^/]+\/stage$/) && req.method === 'POST') {
    // Stage (upload) a sliced 3MF onto a printer's SD card without starting
    // a print. Used to pre-populate printers so the live print path can
    // skip the FTPS upload entirely. Body: { fileName }. The fileName must
    // already be in the print-files cache (i.e. resolved at least once).
    const name = decodeURIComponent(req.url.split('/')[3]);
    const printer = lanPrinter.findPrinter(name);
    if (!printer) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `LAN printer not found: ${name}` }));
      return;
    }
    if (!printer.serial) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `LAN printer ${name}: serial unknown. Set it in data/lan-printers.json.` }));
      return;
    }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      try {
        const { fileName } = JSON.parse(body || '{}');
        if (!fileName) throw new Error('fileName required');
        const filePath = printFilesApi.getCachedFilePath(fileName);
        if (!filePath) throw new Error(`File not cached: ${fileName}. Open the print modal for it first to download.`);
        const remoteName = path.basename(fileName);
        const t0 = Date.now();
        log(`LAN stage: ${name} ← ${remoteName}`);
        await lanPrinter.uploadFile(printer, filePath, remoteName);
        const elapsed = Date.now() - t0;
        log(`LAN stage: ${name} done in ${elapsed}ms (${remoteName})`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, remoteName, ms: elapsed }));
      } catch (e) {
        log(`LAN stage error on ${name}: ${e.message}`);
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });

  } else if (urlPath === '/api/parse-3mf' && req.method === 'GET') {
    // Parse an uploaded .gcode.3mf that's already sitting in the shared
    // print-files cache, returning plate metadata (weight / time / per-plate
    // filament colors). Powers the manual-print panel so the user can pick
    // a plate and map filaments to AMS slots before the job starts.
    const qs2 = new URLSearchParams(req.url.split('?')[1] || '');
    const rawName = qs2.get('filename') || '';
    const safeName = path.basename(rawName);
    if (!safeName || !/\.(gcode\.3mf|3mf|gcode)$/i.test(safeName)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'filename query param required' }));
      return;
    }
    const PYTHON = path.join(__dirname, '.venv', 'bin', 'python3');
    const SCRIPT = path.join(__dirname, 'parse_uploaded_3mf.py');
    execAsync(`"${PYTHON}" "${SCRIPT}" "${safeName}"`, {
      timeout: 60_000,
      maxBuffer: 16 * 1024 * 1024,
    }).then(({ stdout }) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(stdout.trim());
    }).catch(e => {
      log(`parse-3mf error: ${e.message}`);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    });

  } else if (req.method === 'POST' && /^\/api\/printers\/[^/]+\/upload$/.test(urlPath)) {
    // Manual file upload from the per-printer detail page. Streams the raw
    // request body into the shared print-files cache so the existing
    // /api/send-to-printer endpoint can then kick off the print. Filename
    // comes from ?filename=… so we can accept application/octet-stream
    // bodies without having to parse multipart.
    const uploadMatch = urlPath.match(/^\/api\/printers\/([^/]+)\/upload$/);
    const printerName = decodeURIComponent(uploadMatch[1]);
    const qs = new URLSearchParams(req.url.split('?')[1] || '');
    const rawName = qs.get('filename') || '';
    const safeName = path.basename(rawName);
    if (!safeName || !/\.(gcode\.3mf|3mf|gcode)$/i.test(safeName)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'filename query param must end in .3mf, .gcode.3mf, or .gcode' }));
      return;
    }

    const TEMP_DIR = '/tmp/printgeek-files';
    if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR, { recursive: true });
    const destPath = path.join(TEMP_DIR, safeName);
    const MAX_SIZE = 500 * 1024 * 1024;  // 500 MB cap — well above any real 3MF

    let totalSize = 0;
    const chunks = [];
    let aborted = false;
    req.on('data', (chunk) => {
      if (aborted) return;
      totalSize += chunk.length;
      if (totalSize > MAX_SIZE) {
        aborted = true;
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'File too large (max 500MB)' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      if (totalSize === 0) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Empty upload body' }));
        return;
      }
      try {
        fs.writeFileSync(destPath, Buffer.concat(chunks));
        log(`Manual upload: ${printerName} ← ${safeName} (${totalSize} bytes)`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, fileName: safeName, size: totalSize }));
      } catch (e) {
        log(`Manual upload save failed: ${e.message}`);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `Save failed: ${e.message}` }));
      }
    });
    req.on('error', (e) => {
      if (!aborted) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `Upload stream error: ${e.message}` }));
      }
    });

  } else if (req.url === '/api/send-to-printer' && req.method === 'POST') {
    // Send a sliced .gcode.3mf to a printer via Bambu Connect (CDP-driven).
    //
    // This was a LAN-direct FTPS+MQTT path. As of 2026-05-11 the entire
    // backend routes print sends through bambu-connect.js: the Electron
    // app handles file transfer + authorization (which newer P1S firmware
    // demands), and the job-queue module serializes requests so two
    // simultaneous clicks don't race the renderer.
    //
    // The tracking / packing-slip / telemetry hooks below are unchanged
    // from the LAN era — only the inner "actually put bytes on the printer"
    // call swapped. Tracker registration still keys on printerName + plate
    // + remoteName, so MQTT FINISH credits still resolve correctly.
    const reqStart = Date.now();
    log('send-to-printer: POST entered');
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      (async () => {
        try {
          const params = JSON.parse(body);
          const { fileName, printerName, plate, useAms, bedLevelling, timelapse, amsSlots } = params;
          log(`send-to-printer: parsed body in ${Date.now() - reqStart}ms — file=${fileName} printer=${printerName} plate=${plate}`);
          // Optional credit payload — only present when the modal was opened
          // from a specific order item. Missing context just skips tracking.
          const creditOrderId = params.orderId || null;
          const creditItemIndex = Number.isInteger(params.itemIndex) ? params.itemIndex : null;
          const creditParts = Array.isArray(params.plateParts) ? params.plateParts : [];
          const plateFilaments = Array.isArray(params.plateFilaments) ? params.plateFilaments : [];

          const filePath = printFilesApi.getCachedFilePath(fileName);
          if (!filePath) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'File not cached. Open the print-jobs view first to download it.' }));
          }

          if (!fileName.toLowerCase().endsWith('.gcode.3mf')) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
              error: `No sliced file for this product yet. The modal is showing plate data from a preslice (.3mf), but the printer can only accept sliced .gcode.3mf files. Slice it in Bambu Studio and drop the sliced export into the product folder.`,
            }));
          }

          // Resolve printerName to whatever Bambu Connect shows in its
          // dropdown. The dashboard sometimes passes LAN config names like
          // "P1S-3"; Bambu Connect lists the cloud display name "P1S - 3".
          // Translate via cloud-status when the input doesn't match
          // directly, falling back through the LAN→serial→cloud path.
          let bcName = printerName;
          try {
            if (!bambuCloudStatus.findPrinter(printerName)) {
              const lan = lanPrinter.findPrinter(printerName);
              if (lan && lan.serial) {
                const cloudList = bambuCloudStatus.getPrinters ? bambuCloudStatus.getPrinters() : [];
                const c = cloudList.find((p) => p.serial === lan.serial);
                if (c && c.name) bcName = c.name;
              }
            }
          } catch { /* non-fatal; fall through to using printerName as-is */ }

          // Translate the LAN-era amsSlots/useAms params into bambu-connect's
          // amsSlots shape:
          //   useAms === false → force external spool ("Ext")
          //   Array.isArray(amsSlots) && length>0 → pass through (sendPrintJob
          //     accepts {unit,slot} entries and converts internally)
          //   otherwise → null (let Bambu Connect auto-map)
          let bcAmsSlots = null;
          if (useAms === false) {
            bcAmsSlots = ['Ext'];
          } else if (Array.isArray(amsSlots) && amsSlots.length > 0) {
            bcAmsSlots = amsSlots;
          }

          const remoteName = path.basename(fileName);

          // Dedup gate. A rapid double-click, a retry after a network blip,
          // or two browser tabs all hitting Send for the same item would
          // otherwise each fire a fresh BC click-through AND register a
          // separate tracker job. When the printer reports FINISH, the
          // tracker would match every candidate and credit each one — the
          // operator's BOM ticks up by 2× the actual physical output.
          //
          // The dedup window is wide-open: as long as a pending/running
          // tracker job already exists for the same (printer, file, plate,
          // orderId, itemIndex), we short-circuit with the existing jobId
          // and don't touch BC. The operator's intent ("send this print")
          // is honored once; subsequent identical requests are no-ops.
          // Reprints (orderId=null) bypass dedup because they're operator-
          // driven hardware replacements with no credit context to dup.
          if (creditOrderId && creditItemIndex != null) {
            const existing = printJobTracker.findActiveDuplicate({
              printerName,
              fileName: remoteName,
              plate: Number(plate) || 1,
              orderId: creditOrderId,
              itemIndex: creditItemIndex,
            });
            if (existing) {
              log(`send-to-printer: dedup hit — already-active job ${existing.id} (status=${existing.status}) matches; skipping new send`);
              res.writeHead(200, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({
                success: true,
                via: 'bambu-connect',
                deduped: true,
                printer: existing.printerName,
                jobId: existing.id,
              }));
            }
          }

          const sendStart = Date.now();
          log(`CDP send: ${bcName} ← ${remoteName} plate=${plate || 1}`);
          let bcResult;
          try {
            bcResult = await bambuConnect.sendPrintJob({
              filePath,
              printerName: bcName,
              plate: Number(plate) || 1,
              amsSlots: bcAmsSlots,
              // Coerce strictly: undefined leaves Bambu Connect's defaults
              // (timelapse off, bed leveling on); booleans force the setting.
              timelapse: timelapse === true ? true : (timelapse === false ? false : undefined),
              bedLeveling: bedLevelling === true ? true : (bedLevelling === false ? false : undefined),
            });
          } catch (e) {
            log(`CDP send error: ${e.message}`);
            // Rogue-Dock-instance refusal surfaces a specific phrase; surface
            // as 503 so the dashboard can render "close Bambu Connect first".
            const isRogue = /already running.*outside our control/.test(e.message);
            const status = isRogue ? 503 : 502;
            res.writeHead(status, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: `Bambu Connect send failed: ${e.message}` }));
          }
          log(`CDP send: ${bcName} done in ${Date.now() - sendStart}ms — serial ${bcResult.serial} (total ${Date.now() - reqStart}ms)`);

          // Capture whether this order has had any prior activity BEFORE
          // the tracker registers the new job (registration bumps
          // partsProgress.printing, which would otherwise look like
          // existing activity to the slip-trigger gate).
          let orderWasUntouched = false;
          if (creditOrderId) {
            try {
              const preState = loadState();
              const { order: preOrder } = findOrderAcrossPlatforms(preState, creditOrderId);
              orderWasUntouched = !!preOrder
                && !preOrder.packingSlipPrintedAt
                && !orderHasAnyProgress(preOrder);
            } catch { /* non-fatal */ }
          }

          // STEP A: Promote the order to in-progress IMMEDIATELY on a
          // successful BC send. This runs BEFORE tracker.register and is
          // independent of credit completeness — the operator clicking
          // Print for an order is itself the trigger, regardless of
          // whether BOM parts could be resolved or whether tracker
          // bookkeeping succeeds. Was previously gated on
          // partsProgress.printing > 0 via promoteOrderStatus(), which
          // meant an order whose tracker.register failed (or which had
          // no credit context) sat at "new" until FINISH or until
          // someone moved it manually.
          if (creditOrderId) {
            try {
              const promoteState = loadState();
              const { order: promoteOrder } = findOrderAcrossPlatforms(promoteState, creditOrderId);
              if (promoteOrder && (!promoteOrder.printStatus || promoteOrder.printStatus === 'new')) {
                const prev = promoteOrder.printStatus;
                promoteOrder.printStatus = 'in-progress';
                promoteOrder.updatedAt = new Date().toISOString();
                // Mirror to the kanban ledger so the board reflects the
                // change without waiting for the next /api/orders sync.
                try {
                  const split = orderLedger.splitKanbanId(promoteOrder.id);
                  if (split.platform && split.orderId) {
                    orderLedger.setKanbanFields(split.platform, split.orderId, {
                      boardStatus: 'in-progress',
                    });
                  }
                } catch (e) { /* non-fatal */ }
                saveState(promoteState);
                log(`order ${creditOrderId} printStatus: ${prev || 'new'} → in-progress (on send)`);
              }
            } catch (e) {
              log(`promote-on-send failed (non-fatal): ${e.message}`);
            }
          }

          // STEP B: Register the job with the tracker so MQTT FINISH will
          // credit the correct parts. Only when we have full item context —
          // otherwise the print is untracked (still works, just no credit).
          // We pass the ORIGINAL printerName (not the resolved cloud name)
          // so the tracker key stays consistent with whatever the rest of
          // the system uses to identify this printer.
          let trackedJob = null;
          let trackerError = null;
          if (creditOrderId && creditItemIndex != null && creditParts.length > 0) {
            try {
              trackedJob = printJobTracker.register({
                printerName,
                fileName: remoteName,
                plate: Number(plate) || 1,
                credits: [{
                  orderId: creditOrderId,
                  itemIndex: creditItemIndex,
                  parts: creditParts,
                }],
              });
            } catch (e) {
              // BC already started the print on the actual printer, so
              // this is a half-committed state: physical print is running
              // but the tracker has no record, so MQTT FINISH won't credit
              // the parts. We surface the error in the response so the
              // dashboard can flag it; the operator can mark-printed
              // manually once the part comes off the bed. The order has
              // already been moved to in-progress in STEP A so the
              // operator still sees it leave New.
              trackerError = e.message;
              log(`tracker register failed AFTER successful BC send: ${e.message}`);
            }
          }

          // Once-per-order packing slip print: fires only when this send was
          // the FIRST activity on the order. Subsequent prints for the same
          // order — including reprints from the printed tab — skip the slip
          // because either packingSlipPrintedAt is already set or
          // partsProgress already shows activity. The trigger is gated by
          // claimPackingSlipForOrder which atomically stamps the timestamp
          // so two simultaneous Print clicks can't double-fire.
          // Download mode: skip the auto-fire — printers are in the configured print site. He prints
          // the slip on demand from the In Progress tab as a PDF tab.
          if (creditOrderId && orderWasUntouched && !useDownloadPrinting() && claimPackingSlipForOrder(creditOrderId)) {
            firePackingSlipPrint(creditOrderId);  // fire-and-forget
          }

          telemetry.logJobSent({
            trackerJobId: trackedJob?.id || null,
            printerName,
            fileName: remoteName,
            plate: Number(plate) || 1,
            filaments: plateFilaments,
            orderId: creditOrderId,
            itemIndex: creditItemIndex,
            via: 'bambu-connect',
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            success: true,
            via: 'bambu-connect',
            printer: bcName,
            serial: bcResult.serial,
            jobId: trackedJob?.id || null,
            queueJobId: bcResult.jobId,
            // Surface the "BC send succeeded but tracker registration
            // failed" state explicitly so the dashboard can warn the
            // operator that this print's credit will need manual
            // mark-printed. Frontend should treat trackerError as a
            // soft-warning, not a blocker.
            trackerError: trackerError || null,
            untracked: !!trackerError,
          }));
        } catch (e) {
          log(`Send to printer error: ${e.message}`);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        }
      })();
    });

  } else if (req.url === '/api/bambu-connect/queue' && req.method === 'GET') {
    // Bambu Connect job queue status. Returns { running, queued, history }
    // for dashboard rendering. History is in-memory; cleared on server
    // restart. Reads are cheap (synchronous snapshot of the in-process
    // state), so no need to gate behind auth-heavy middleware.
    try {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(bambuConnect.getQueueStatus()));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }

  } else if (req.url === '/api/bambu-connect/printers' && req.method === 'GET') {
    // List printers as Bambu Connect sees them — useful for the dashboard
    // to render a picker whose names match exactly what sendPrintJob needs.
    (async () => {
      try {
        const printers = await bambuConnect.listPrinters();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ printers }));
      } catch (e) {
        const msg = String(e && e.message || e);
        const status = /already running.*outside our control/.test(msg) ? 503 : 500;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: msg }));
      }
    })();

  } else if (req.url === '/api/bambu-connect/debug-plate-diff' && req.method === 'GET') {
    // Diff plate-strip thumb state across selections to find the
    // "selected" indicator class. Workflow:
    //   1. Snapshot all plate thumbs (full className + key computed styles).
    //   2. Note which one looks DIFFERENT from the others — that's the
    //      currently-selected plate (set by the user manually).
    //   3. Click a different plate (the one AFTER currently selected, or
    //      plate 1 if currently 1) via real CDP mouse.
    //   4. Wait + re-snapshot.
    //   5. Return both snapshots + diffs so we can identify exactly which
    //      classes/styles change on selection AND whether our click
    //      actually triggered the change.
    (async () => {
      try {
        const bcb = require('./bambu-connect-browser');
        const page = await bcb.getPage();

        // A diagnostic file must be supplied explicitly by the operator.
        const startHash = await page.evaluate(() => location.hash);
        if (startHash !== '#/print') {
          await page.evaluate(() => { location.hash = '#/devices'; });
          await page.waitForFunction(() => location.hash === '#/devices', { timeout: 5000, polling: 100 });
          const fp = process.env.MC_DEBUG_PRINT_FILE;
          if (!fp) throw new Error('MC_DEBUG_PRINT_FILE is required for this diagnostic.');
          const url = `bambu-connect://import-file?path=${encodeURIComponent(fp)}&name=${encodeURIComponent(path.basename(fp))}&version=1.0.0`;
          await page.evaluate((u) => window.electronAPI.openUrl(u), url);
          await page.waitForFunction(
            () => Array.from(document.querySelectorAll('button')).some((b) => (b.innerText || '').trim() === 'Import Gcode 3MF'),
            { timeout: 8000, polling: 100 }
          );
          await page.evaluate(() => Array.from(document.querySelectorAll('button')).find((b) => (b.innerText || '').trim() === 'Import Gcode 3MF').click());
          await page.waitForFunction(() => location.hash === '#/print', { timeout: 10000, polling: 100 });
          await new Promise((r) => setTimeout(r, 800));
        }

        // Snapshot helper — uniform schema we can diff cleanly.
        async function snap() {
          return page.evaluate(() => {
            const thumbs = Array.from(document.querySelectorAll('div.cursor-pointer'))
              .filter((el) => el.classList.contains('w-32') && el.classList.contains('h-32'));
            return thumbs.map((thumb) => {
              const badge = thumb.querySelector('span.absolute.left-1.top-1');
              const r = thumb.getBoundingClientRect();
              const cs = getComputedStyle(thumb);
              return {
                plateNum: badge ? (badge.innerText || '').trim() : '?',
                fullClassName: (thumb.className || '').toString(),
                classList: Array.from(thumb.classList),
                borderColor: cs.borderColor,
                borderWidth: cs.borderWidth,
                backgroundColor: cs.backgroundColor,
                outline: cs.outline,
                boxShadow: cs.boxShadow.slice(0, 100),
                x: Math.round(r.left + r.width / 2),
                y: Math.round(r.top + r.height / 2),
              };
            });
          });
        }

        const before = await snap();
        if (!before.length) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'no plate thumbs visible — make sure BC is on /print with a multi-plate file loaded' }));
        }

        // Pick target plate: if user selected plate 4 manually, click plate 1.
        // Otherwise click plate 4. Just need to be DIFFERENT from current.
        // Identify "current" by finding the thumb whose classList differs
        // most from the others' modal class set.
        const allClassSets = before.map((t) => new Set(t.classList));
        const commonClasses = before.reduce((acc, t, i) => {
          if (i === 0) return new Set(t.classList);
          return new Set(t.classList.filter((c) => acc.has(c)));
        }, new Set());
        const uniqueExtras = before.map((t) =>
          t.classList.filter((c) => !commonClasses.has(c))
        );
        const guessedSelectedIdx = uniqueExtras.findIndex((u) => u.length > 0);

        // Choose a target different from the guessed-selected one.
        const targetIdx = (guessedSelectedIdx === 0) ? Math.min(3, before.length - 1) : 0;
        const target = before[targetIdx];

        await page.mouse.click(target.x, target.y, { delay: 25 });
        await new Promise((r) => setTimeout(r, 800));

        const after = await snap();

        // Compute per-thumb diff.
        const diffs = before.map((b, i) => {
          const a = after[i];
          if (!a) return { plateNum: b.plateNum, missing: true };
          const classListDiff = {
            added: a.classList.filter((c) => !b.classList.includes(c)),
            removed: b.classList.filter((c) => !a.classList.includes(c)),
          };
          const styleDiff = {};
          for (const k of ['borderColor', 'borderWidth', 'backgroundColor', 'outline']) {
            if (a[k] !== b[k]) styleDiff[k] = { before: b[k], after: a[k] };
          }
          return {
            plateNum: b.plateNum,
            classListDiff,
            styleDiff,
            beforeClass: b.fullClassName,
            afterClass: a.fullClassName,
          };
        });

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          totalPlates: before.length,
          guessedSelectedIdx,
          commonClasses: Array.from(commonClasses),
          uniqueClassesPerThumb: uniqueExtras,
          clickedTargetIdx: targetIdx,
          clickedTargetPlate: target.plateNum,
          clickedAtCoords: { x: target.x, y: target.y },
          diffs,
        }, null, 2));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message, stack: e.stack?.slice(0, 800) }));
      }
    })();

  } else if (false && req.url.startsWith('/api/bambu-connect/debug-ams') && req.method === 'GET') {
    // (REMOVED 2026-05-12) Phase 2 discovery endpoint. The investigation
    // it enabled confirmed Bambu Connect doesn't expose per-slot filament
    // editing or Load/Unload — "AMS Settings" is a global preferences
    // toggle dialog, and Load/Unload are `semi-button-disabled` regardless
    // of slot state. Those operations stay on the LAN MQTT path via
    // /api/lan-printers/{name}/control.
    //
    // Kept the route block (gated to `false`) so the search index for
    // future maintainers still finds the rationale. To resurrect for a
    // re-investigation, change `false &&` to `true &&`.
    (async () => {
      try {
        const url = new URL(req.url, 'http://x');
        const printerName = url.searchParams.get('printer') || '';
        const cloud = bambuCloudStatus.findPrinter(printerName);
        if (!cloud || !cloud.serial) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: `cloud printer "${printerName}" not found` }));
        }

        const bcb = require('./bambu-connect-browser');
        const page = await bcb.getPage();
        await page.evaluate((s) => { location.hash = `#/devices/${s}`; }, cloud.serial);
        await page.waitForFunction(
          (s) => location.hash === `#/devices/${s}`,
          { timeout: 5000, polling: 100 },
          cloud.serial
        );
        // Let the device-detail page render. We saw "AMS Settings",
        // "Unload", "Load" buttons in the original discovery walk.
        await new Promise((r) => setTimeout(r, 1500));

        // Capture the AMS row + its action buttons BEFORE clicking AMS
        // Settings — this tells us if Load/Unload live on the device
        // page itself (not behind a modal). If they do, we have selectors
        // for them straight away.
        const pageDump = await page.evaluate(() => {
          const buttons = Array.from(document.querySelectorAll('button, [role="button"]'))
            .filter((b) => b.offsetParent !== null)
            .map((b) => ({
              tag: b.tagName,
              text: (b.innerText || b.textContent || '').trim().slice(0, 60),
              cls: (b.className || '').toString().slice(0, 80),
              disabled: b.disabled || b.getAttribute('aria-disabled') === 'true',
            }))
            .filter((b) => b.text || b.cls);
          // Anything with the word "Slot", "AMS", "Load", "Unload" in
          // attributes or text — useful for tracing the section.
          const amsHints = Array.from(document.querySelectorAll('*'))
            .filter((el) => el.offsetParent !== null)
            .filter((el) => {
              const t = (el.innerText || '').trim();
              return t.length < 80 && /^(AMS|Slot \d|Load|Unload|External|A[1-4]|Ext)\b/i.test(t);
            })
            .slice(0, 30)
            .map((el) => ({
              tag: el.tagName,
              text: (el.innerText || '').trim().slice(0, 60),
              cls: (el.className || '').toString().slice(0, 100),
              role: el.getAttribute && el.getAttribute('role') || '',
              cursor: getComputedStyle(el).cursor,
            }));
          return {
            url: location.href,
            hash: location.hash,
            bodyTail: (document.body.innerText || '').slice(-2000),
            buttons,
            amsHints,
          };
        });

        // Now click "AMS Settings" (if found) and re-snapshot to see the
        // modal contents.
        const clicked = await page.evaluate(() => {
          const btn = Array.from(document.querySelectorAll('button, [role="button"]'))
            .find((b) => /^AMS Settings$/i.test((b.innerText || '').trim()));
          if (btn) { btn.click(); return true; }
          return false;
        });
        let modalDump = null;
        if (clicked) {
          await new Promise((r) => setTimeout(r, 800));
          modalDump = await page.evaluate(() => {
            // Find the visible modal — Semi Design uses .semi-modal-body
            const modals = Array.from(document.querySelectorAll('.semi-modal-body, [role="dialog"]'))
              .filter((m) => m.offsetParent !== null);
            return modals.map((m) => ({
              cls: (m.className || '').toString().slice(0, 100),
              text: (m.innerText || '').trim().slice(0, 1500),
              buttons: Array.from(m.querySelectorAll('button, [role="button"]'))
                .filter((b) => b.offsetParent !== null)
                .map((b) => ({
                  text: (b.innerText || '').trim().slice(0, 60),
                  cls: (b.className || '').toString().slice(0, 80),
                  disabled: b.disabled || b.getAttribute('aria-disabled') === 'true',
                })),
              clickables: Array.from(m.querySelectorAll('div.cursor-pointer, .semi-radio, .semi-select'))
                .filter((c) => c.offsetParent !== null)
                .slice(0, 30)
                .map((c) => ({
                  tag: c.tagName,
                  cls: (c.className || '').toString().slice(0, 80),
                  text: (c.innerText || '').trim().slice(0, 60),
                })),
            }));
          });
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          printerName,
          serial: cloud.serial,
          clickedAmsSettings: clicked,
          devicePage: pageDump,
          amsModal: modalDump,
        }, null, 2));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message, stack: e.stack?.slice(0, 800) }));
      }
    })();

  } else if (urlPath.startsWith('/api/listings')) {
    handleListingsApi(req, res, urlPath);

  } else if (urlPath.startsWith('/api/backups')) {
    handleBackupsApi(req, res, urlPath);

  } else if (urlPath.startsWith('/api/catalog')) {
    handleCatalogApi(req, res, urlPath);

  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
  }
}

// ---------------------------------------------------------------------------
// Listings API — Create listings on Etsy, eBay, Medusa
// ---------------------------------------------------------------------------

// Storefront URL for cache revalidation after Medusa product changes.
// Set via STOREFRONT_URL env var, or add storefrontUrl to medusa config in tokens.json.
const STOREFRONT_URL = process.env.STOREFRONT_URL || null;

async function revalidateStorefront() {
  // Try env var first, then tokens.json medusa config
  let url = STOREFRONT_URL;
  if (!url) {
    try {
      const creds = tokenManager.getMedusaCredentials();
      url = creds.storefrontUrl;
    } catch {}
  }
  if (!url) {
    log('Storefront revalidation skipped — no STOREFRONT_URL configured');
    return;
  }

  const revalidateUrl = `${url.replace(/\/$/, '')}/api/revalidate?tags=products`;
  log(`Revalidating storefront cache: ${revalidateUrl}`);
  try {
    const resp = await fetch(revalidateUrl, { method: 'GET' });
    if (resp.ok) {
      log('Storefront cache revalidated successfully');
    } else {
      log(`Storefront revalidation returned ${resp.status}`);
    }
  } catch (e) {
    log(`Storefront revalidation error: ${e.message}`);
  }
}

// Three backup streams share a parallel route shape. Each module exposes
// the same surface (getStatus / runNow / setEnabled / tailLog) so the
// dispatcher just picks the module by URL prefix.
//
// Routes:
//   /api/backups/{stream}/status            GET   — manifest + currentRun
//   /api/backups/{stream}/run               POST  — manual trigger
//   /api/backups/{stream}/enabled           POST  — toggle schedule
//   /api/backups/{stream}/schedule          POST  — set days/hour/minute
//   /api/backups/{stream}/retain            POST  — resize Drive slot pool (volume + db only)
//   /api/backups/{stream}/log/:id           GET   — per-run log tail
//   /api/backups/{stream}/drive             GET   — live Drive listing (volume + db only)
//
// stream ∈ {volume, db, github}. The legacy unprefixed routes
// (/api/backups/status, etc.) continue to resolve to the volume stream so
// any external caller of the old shape keeps working.
function handleBackupsApi(req, res, urlPath) {
  const STREAMS = {
    volume: { mod: backups, supportsDrive: true },
    db: { mod: dbBackups, supportsDrive: true },
    github: { mod: githubBackups, supportsDrive: false },
  };

  // Resolve {stream, rest} from urlPath. Legacy `/api/backups/<action>`
  // shape is treated as the volume stream.
  let streamKey = 'volume';
  let rest = urlPath.slice('/api/backups/'.length);
  const firstSeg = rest.split('/')[0];
  if (STREAMS[firstSeg]) {
    streamKey = firstSeg;
    rest = rest.slice(firstSeg.length + 1);
  }
  const { mod, supportsDrive } = STREAMS[streamKey];

  if (rest === 'status' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(mod.getStatus()));
    return;
  }

  if (rest === 'drive' && req.method === 'GET') {
    if (!supportsDrive) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'stream has no Drive folder' }));
      return;
    }
    mod.listDriveBackups()
      .then(files => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ files }));
      })
      .catch(e => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      });
    return;
  }

  if (rest.startsWith('log/') && req.method === 'GET') {
    const id = rest.slice('log/'.length);
    if (!id || /[/\\]/.test(id)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid id' }));
      return;
    }
    const tail = mod.tailLog(id);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(tail));
    return;
  }

  if (rest === 'run' && req.method === 'POST') {
    const result = mod.runNow({ user: req.auth?.username || null });
    res.writeHead(result.alreadyRunning ? 409 : 202, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
    return;
  }

  if (rest === 'enabled' && req.method === 'POST') {
    readBody(req).then(body => {
      let parsed = {};
      try { parsed = JSON.parse(body || '{}'); } catch {}
      const enabled = mod.setEnabled(!!parsed.enabled);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ enabled }));
    }).catch(e => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    });
    return;
  }

  if (rest === 'schedule' && req.method === 'POST') {
    if (typeof mod.setSchedule !== 'function') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'stream does not support schedule editing' }));
      return;
    }
    readBody(req).then(body => {
      let parsed = {};
      try { parsed = JSON.parse(body || '{}'); } catch {}
      try {
        const result = mod.setSchedule(parsed);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        // validateSchedule throws on bad input — surface as 400.
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    }).catch(e => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    });
    return;
  }

  if (rest === 'retain' && req.method === 'POST') {
    if (typeof mod.setRetainCount !== 'function') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'stream does not support retainCount editing' }));
      return;
    }
    readBody(req).then(async body => {
      let parsed = {};
      try { parsed = JSON.parse(body || '{}'); } catch {}
      try {
        const result = await mod.setRetainCount(parsed.count);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        // 400 covers both validation and Drive errors — there's no clean way
        // to distinguish them and the message is surfaced to the user either way.
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    }).catch(e => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    });
    return;
  }

  if (rest === 'restore' && req.method === 'POST') {
    if (typeof mod.restoreFromSlot !== 'function') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'stream does not support restore' }));
      return;
    }
    readBody(req).then(body => {
      let parsed = {};
      try { parsed = JSON.parse(body || '{}'); } catch {}
      if (!parsed.fileId) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'fileId required' }));
      }
      try {
        const result = mod.restoreFromSlot({
          fileId: parsed.fileId,
          slotName: parsed.slotName || null,
          user: req.auth?.username || null,
        });
        res.writeHead(result.alreadyRunning ? 409 : 202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        // restoreFromSlot throws synchronously for pre-flight failures (e.g.
        // volume not mounted, in-flight backup) — surface those as 4xx.
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    }).catch(e => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found' }));
}

function handleListingsApi(req, res, urlPath) {
  // GET /api/listings/shipping-profiles — fetch Etsy shipping profiles
  if (urlPath === '/api/listings/shipping-profiles' && req.method === 'GET') {
    listingsApi.fetchEtsyShippingProfiles()
      .then(profiles => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ profiles }));
      })
      .catch(e => {
        log(`Listings API: shipping profiles error: ${e.message}`);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      });
    return;
  }

  // GET /api/listings/shop-sections — fetch Etsy shop sections
  if (urlPath === '/api/listings/shop-sections' && req.method === 'GET') {
    listingsApi.fetchEtsyShopSections()
      .then(sections => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ sections }));
      })
      .catch(e => {
        log(`Listings API: shop sections error: ${e.message}`);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      });
    return;
  }

  // GET /api/listings/taxonomy — fetch Etsy taxonomy nodes
  if (urlPath === '/api/listings/taxonomy' && req.method === 'GET') {
    listingsApi.fetchEtsyTaxonomy()
      .then(nodes => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ nodes }));
      })
      .catch(e => {
        log(`Listings API: taxonomy error: ${e.message}`);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      });
    return;
  }

  // GET /api/listings/medusa-categories — fetch Medusa product categories
  if (urlPath === '/api/listings/medusa-categories' && req.method === 'GET') {
    listingsApi.fetchMedusaCategories()
      .then(categories => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ categories }));
      })
      .catch(e => {
        log(`Listings API: medusa categories error: ${e.message}`);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      });
    return;
  }

  // GET /api/listings/medusa-sales-channels — fetch Medusa sales channels
  if (urlPath === '/api/listings/medusa-sales-channels' && req.method === 'GET') {
    listingsApi.fetchMedusaSalesChannels()
      .then(channels => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ channels }));
      })
      .catch(e => {
        log(`Listings API: sales channels error: ${e.message}`);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      });
    return;
  }

  // POST /api/listings/fix-medusa-channels — assign missing products to sales channel
  if (urlPath === '/api/listings/fix-medusa-channels' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const data = body ? JSON.parse(body) : {};
        log('Listings API: fixing Medusa products missing sales channel...');
        const result = await listingsApi.fixMedusaProductChannels(data.sales_channel_id);
        log(`Listings API: fixed ${result.fixed}/${result.totalProducts} products`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        log(`Listings API: fix channels error: ${e.message}`);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // POST /api/listings/create — create listing on selected platforms
  if (urlPath === '/api/listings/create' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const data = JSON.parse(body);
        const { product, platforms } = data;

        if (!product || !product.title) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Product title is required' }));
          return;
        }

        if (!platforms || platforms.length === 0) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'At least one platform must be selected' }));
          return;
        }

        log(`Listings API: creating on ${platforms.join(', ')}: "${product.title}"`);

        // Also save to local catalog if requested
        let catalogId = null;
        if (platforms.includes('catalog')) {
          try {
            const db = catalogDb.getDb();
            const result = db.prepare(
              'INSERT INTO products (sku, name, game) VALUES (@sku, @name, @game)'
            ).run({
              sku: product.sku || null,
              name: product.title,
              game: product.game || 'other',
            });
            catalogId = result.lastInsertRowid;
            log(`Listings API: saved to catalog id=${catalogId}`);
          } catch (e) {
            log(`Listings API: catalog save error: ${e.message}`);
          }
        }

        // Create on external platforms (filter out 'catalog')
        const externalPlatforms = platforms.filter(p => p !== 'catalog');
        const results = externalPlatforms.length > 0
          ? await listingsApi.createListings(product, externalPlatforms)
          : [];

        if (catalogId) {
          results.unshift({ platform: 'catalog', success: true, catalogId });
        }

        // Revalidate Vercel storefront cache if a Medusa listing was created
        const medusaResult = results.find(r => r.platform === 'medusa' && r.success);
        if (medusaResult) {
          revalidateStorefront().catch(e => log(`Storefront revalidation failed: ${e.message}`));
        }

        const allSuccess = results.every(r => r.success);
        res.writeHead(allSuccess ? 201 : 207, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ results }));
        log(`Listings API: results — ${results.map(r => `${r.platform}: ${r.success ? 'ok' : 'FAIL'}`).join(', ')}`);
      } catch (e) {
        log(`Listings API: create error: ${e.message}`);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
}

// ---------------------------------------------------------------------------
// Catalog Database API — full CRUD for all catalog tables
// ---------------------------------------------------------------------------
const CATALOG_TABLES = ['products', 'parts', 'product_parts', 'product_bundles', 'parts_list', 'shipping_supplies'];

// "Virtual" catalog tables — exposed under /api/catalog/<name> for UI parity
// with the real SQLite tables, but backed by state.json instead of catalog.db.
// Lets the inventory page reuse the catalog editor verbatim across all of its
// tabs (spare printed parts, filament requests, shipping supplies) even though
// only shipping_supplies actually lives in SQLite.
//   spare_parts_stock  — proxied to spare-parts-stock.js (read/write).
//   filament_requests  — proxied to state.inventory (read-only; synced from
//                        Google Sheets via /api/sync/inventory).
const VIRTUAL_CATALOG_TABLES = ['spare_parts_stock', 'filament_requests'];

// Resolve print-jobs for the given items in parallel and merge the results
// into the latest on-disk state. Used by both the in-progress status-
// transition handler and the BOM-change refresh trigger. Targets are
// {orderId, index, sku} tuples. Side effects: writes item.printJob and
// seeds/grows item.partsProgress (pre-credits any deficit from spare-parts
// stock). Idempotent — needed counts only ever increase, so re-running
// after a BOM change can't drop spares already credited.
async function resolveAndPersistPrintJobs(targets) {
  if (!Array.isArray(targets) || targets.length === 0) return;
  const resolved = await Promise.all(targets.map(async ({ orderId, index, sku }) => {
    let pj;
    try {
      const r = await printFilesApi.getPrintJobsForSku(sku);
      pj = {
        product: r.product || null,
        parts: r.parts || [],
        relatedParts: r.relatedParts || {},
        file: r.file || null,
        resolvedAt: new Date().toISOString(),
      };
    } catch (e) {
      pj = { error: e.message, resolvedAt: new Date().toISOString() };
    }
    return { orderId, index, printJob: pj };
  }));

  const fresh = loadState();
  const stockSummary = [];
  for (const { orderId, index, printJob } of resolved) {
    for (const platform of ['etsy', 'ebay', 'medusa', 'tiktok']) {
      const o = (fresh.orders[platform] || []).find(x => x.id === orderId);
      if (!o || !o.items || !o.items[index]) continue;
      const item = o.items[index];
      item.printJob = printJob;
      const bomParts = (printJob?.parts) || [];
      if (bomParts.length === 0 || printJob?.error) continue;
      const qty = Number(item.quantity) || 1;
      if (!item.partsProgress || typeof item.partsProgress !== 'object') {
        item.partsProgress = {};
      }
      for (const p of bomParts) {
        if (!p.part_id) continue;
        const needed = (Number(p.quantity) || 1) * qty;
        const existing = item.partsProgress[p.part_id];
        const row = existing && typeof existing === 'object'
          ? existing
          : (item.partsProgress[p.part_id] = { needed: 0, printing: 0, printed: 0 });
        if ((row.needed || 0) < needed) row.needed = needed;
        if (typeof row.printed !== 'number') row.printed = 0;
        if (typeof row.printing !== 'number') row.printing = 0;
        const deficit = Math.max(0, row.needed - row.printed);
        if (deficit > 0) {
          const took = spareParts.consumeStockInPlace(
            fresh, p.part_id, deficit,
            'pre-credit on in-progress',
            { orderId, itemIndex: index }
          );
          if (took > 0) {
            row.printed += took;
            stockSummary.push({ partId: p.part_id, orderId, index, consumed: took });
          }
        }
      }
    }
  }
  saveState(fresh);
  log(`Print-jobs cached for ${resolved.length} item(s)`);
  if (stockSummary.length) {
    const brief = stockSummary.map(s => `${s.partId}×${s.consumed}`).join(', ');
    log(`Pre-credited from stock: ${brief}`);
  }
}

// BOM-change auto-refresh for in-progress items. When the catalog or a BOM
// endpoint mutates, every in-progress item's stored printJob is stale —
// the parts list, default plates, even multi-code disambiguation may have
// shifted. Clear those items' printJob and re-run the resolver so the
// in-progress page picks up fresh data on its next state read.
//
// Dedup latch: a burst of catalog edits (bulk paste, multi-row edit)
// collapses into one final refresh after the burst settles. _refreshPending
// remembers that more work arrived while a refresh was already running;
// the loop catches the trailing edge before releasing the latch.
let _refreshActive = false;
let _refreshPending = false;
async function refreshInProgressPrintJobs() {
  if (_refreshActive) { _refreshPending = true; return; }
  _refreshActive = true;
  try {
    do {
      _refreshPending = false;
      const fresh = loadState();
      const targets = [];
      for (const platform of ['etsy', 'ebay', 'medusa', 'tiktok']) {
        for (const order of (fresh.orders[platform] || [])) {
          if (order.printStatus !== 'in-progress') continue;
          for (let i = 0; i < (order.items || []).length; i++) {
            const item = order.items[i];
            if (!item.sku) continue;
            // Null out so the UI sees "needs resolve" until resolver writes back.
            item.printJob = null;
            targets.push({ orderId: order.id, index: i, sku: item.sku });
          }
        }
      }
      if (targets.length === 0) continue;
      saveState(fresh);
      try { await resolveAndPersistPrintJobs(targets); }
      catch (e) { log(`refreshInProgressPrintJobs: ${e.message}`); }
    } while (_refreshPending);
  } finally {
    _refreshActive = false;
  }
}

// Drop derived caches affected by a catalog-table mutation.
//
// Cost: nothing to do here. Cost lives on the products row itself, with a
// cost_cache_key fingerprint of (sku, file_path, bed_type, BOM). Any edit
// that drifts those inputs is detected on the next read; the stored cost
// stays in place as last-known-good and the UI shows "Calc" until a fresh
// recompute overwrites it.
//
// Print-jobs: any catalog mutation can change a SKU's resolved 3MF
// (BOM swap, file_path change, part rename). Wiping the whole print-job
// cache is cheap — most entries would need re-resolution anyway.
//
// In-progress items: their stored printJob captures the BOM at resolve
// time, so a catalog edit makes them stale. Trigger an async refresh —
// the dedup latch collapses bursts so a multi-row edit doesn't N×-spawn.
function invalidateCostCacheFor(_table, _id, _data) {
  try { printFilesApi.invalidatePrintJobCache(); } catch {}
  refreshInProgressPrintJobs().catch(e => log(`refresh trigger failed: ${e.message}`));
}

// Format a spare-parts-stock row for the catalog UI. The UI keys on `id`,
// so we hand it the partId — there's no separate numeric id in state.json.
function formatSparePartsRow(partId, row) {
  return {
    id: partId,
    part_id: partId,
    name: row.name || partId,
    color: row.color || null,
    material: row.material || null,
    count: row.count || 0,
    updated_at: row.updatedAt
      ? new Date(row.updatedAt).toISOString().replace('T', ' ').slice(0, 19)
      : null,
  };
}

// Read a request body as JSON, calling cb(err, data). Mirrors the ad-hoc
// pattern already used in the POST/PUT branches of handleCatalogApi.
function readJsonBody(req, cb) {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    try { cb(null, body ? JSON.parse(body) : {}); }
    catch (e) { cb(e); }
  });
}

// Virtual catalog tables — see VIRTUAL_CATALOG_TABLES above. Surfaces the
// spare-parts-stock and filament-requests data through the same /api/catalog
// shape that the database editor uses, so the inventory page can reuse the
// same frontend table renderer.
function handleVirtualCatalogTable(req, res, table, rawId) {
  const id = rawId ? decodeURIComponent(rawId) : null;
  const json = (status, obj) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };

  if (table === 'spare_parts_stock') {
    if (req.method === 'GET' && id === null) {
      const rows = spareParts.getAll().map(p => formatSparePartsRow(p.partId, p));
      return json(200, { rows });
    }

    if (req.method === 'GET' && id !== null) {
      const row = spareParts.getStock(id);
      if (!row) return json(404, { error: 'Not found' });
      return json(200, { row: formatSparePartsRow(id, row) });
    }

    if (req.method === 'POST') {
      // Create a new spare-parts row. partId must be supplied; count optional.
      return readJsonBody(req, (err, data) => {
        if (err) return json(400, { error: err.message });
        const partId = String(data.part_id || data.partId || data.id || '').trim();
        if (!partId) return json(400, { error: 'part_id required' });
        const count = Number.isFinite(Number(data.count)) ? Number(data.count) : 0;
        const meta = { name: data.name, color: data.color, material: data.material };
        // adjustStock with delta=0 still creates the row when paired with
        // updateMeta; but to handle the (partId, count>0) case we go through
        // adjustStock first so the history captures the manual-add.
        spareParts.updateMeta(partId, meta);
        if (count !== 0) spareParts.adjustStock(partId, count, 'manual-add', { source: 'catalog-ui' });
        const fresh = spareParts.getStock(partId);
        return json(201, { success: true, id: partId, row: formatSparePartsRow(partId, fresh || {}) });
      });
    }

    if (req.method === 'PUT' && id !== null) {
      return readJsonBody(req, (err, data) => {
        if (err) return json(400, { error: err.message });
        const existing = spareParts.getStock(id);
        if (!existing) return json(404, { error: 'Not found' });
        // Metadata patch — fields that come back from the catalog UI as a
        // full-row PUT. We only touch fields the client actually sent.
        const meta = {};
        if (data.name !== undefined) meta.name = data.name;
        if (data.color !== undefined) meta.color = data.color;
        if (data.material !== undefined) meta.material = data.material;
        if (Object.keys(meta).length) spareParts.updateMeta(id, meta);
        // Count semantics: PUT carries the new absolute count; compute delta.
        if (data.count !== undefined) {
          const target = Number(data.count);
          if (Number.isFinite(target)) {
            const delta = target - (existing.count || 0);
            if (delta !== 0) spareParts.adjustStock(id, delta, 'manual-set', { source: 'catalog-ui' });
          }
        }
        return json(200, { success: true });
      });
    }

    if (req.method === 'DELETE' && id !== null) {
      const ok = spareParts.deletePart(id);
      if (!ok) return json(404, { error: 'Not found' });
      return json(200, { success: true });
    }

    return json(405, { error: 'Method not allowed' });
  }

  if (table === 'filament_requests') {
    // Read-only — synced from Google Sheets via /api/sync/inventory.
    if (req.method === 'GET' && id === null) {
      const st = loadState() || {};
      const items = Array.isArray(st.inventory) ? st.inventory : [];
      const rows = items.map((item, idx) => ({
        id: item.Timestamp || String(idx),
        timestamp: item.Timestamp || null,
        name: item.name || item.Name || '',
        stock: item.stock != null ? item.stock : (item.Stock != null ? item.Stock : null),
        sku: item.sku || item.SKU || null,
        location: item.location || item.Location || null,
        notes: item.notes || item.Notes || null,
      }));
      return json(200, { rows });
    }
    return json(405, { error: 'filament_requests is read-only — sync via /api/sync/inventory' });
  }

  return json(400, { error: 'Unknown virtual table: ' + table });
}

function handleCatalogApi(req, res, urlPath) {
  // /api/catalog/parts/:partId/render-thumbnail (POST) — re-renders the STL
  // thumbnail for a single part on demand. Spawns scripts/render-thumbnails.js
  // with --force --only <partId>; the script handles the Drive lookup,
  // headless-Chrome STL render, screenshot, and DB bookkeeping. Overwrites
  // the existing PNG at data/thumbnails/<partId>.png so subsequent /thumbnails
  // GETs return the new bytes (Cache-Control: no-cache, must-revalidate is
  // already set on that route). Admin-only; the broader catalog write gate
  // already enforces this for non-GET methods.
  const renderMatch = urlPath.match(/^\/api\/catalog\/parts\/([^\/]+)\/render-thumbnail$/);
  if (renderMatch && req.method === 'POST') {
    const partId = decodeURIComponent(renderMatch[1]);
    // Reject anything that doesn't look like a part code (NN-NNNN). Also
    // catches path-traversal attempts since we hand the value to a child
    // process via --only.
    if (!/^[0-9A-Za-z._-]+$/.test(partId)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid part id.' }));
      return;
    }
    const startedAt = Date.now();
    const child = spawn(
      process.execPath,
      [path.join(__dirname, 'scripts', 'render-thumbnails.js'), '--force', '--only', partId],
      { cwd: __dirname, env: process.env }
    );
    let stderr = '';
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => {
      log(`render-thumbnail spawn error: ${err.message}`);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Failed to spawn renderer: ' + err.message }));
      }
    });
    child.on('exit', (code) => {
      // Source of truth for "did it actually render": parts.thumbnail_rendered_at
      // moved past startedAt. Script exit code can be 0 even if a single
      // render failed in a batch, so we check the DB directly.
      try {
        const row = catalogDb.getDb()
          .prepare('SELECT thumbnail_rendered_at FROM parts WHERE part_id = ?').get(partId);
        const renderedAt = row && row.thumbnail_rendered_at;
        const ok = renderedAt && renderedAt >= startedAt;
        if (ok) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, rendered_at: renderedAt }));
        } else {
          // Surface the script's actual failure reason instead of a vague
          // "didn't update". The renderer logs `FAILED <id>: <message>` to
          // stderr when a single render throws — pull that out so the
          // frontend can show the user the real cause (missing STL, drive
          // unmounted, page crash, etc.) instead of "update failed".
          const failedMatch = stderr.match(/FAILED [^\n]+/);
          const reason = failedMatch
            ? failedMatch[0].replace(/^FAILED [^:]*:\s*/, '')
            : 'Renderer finished but thumbnail did not update.';
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            error: reason,
            exit_code: code,
            stderr_tail: stderr.split('\n').slice(-5).join('\n'),
          }));
        }
      } catch (e) {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        }
      }
    });
    return;
  }

  // /api/catalog/stats
  if (urlPath === '/api/catalog/stats' && req.method === 'GET') {
    try {
      const db = catalogDb.getDb();
      const counts = {};
      for (const table of CATALOG_TABLES) {
        counts[table] = db.prepare(`SELECT COUNT(*) as c FROM ${table}`).get().c;
      }
      // Virtual tables count from their non-SQL backings so the inventory
      // page tabs show the same row counts as the rest of the catalog UI.
      try { counts.spare_parts_stock = spareParts.getAll().length; } catch { counts.spare_parts_stock = 0; }
      try {
        const st = loadState();
        counts.filament_requests = Array.isArray(st && st.inventory) ? st.inventory.length : 0;
      } catch { counts.filament_requests = 0; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ counts }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // /api/catalog/product-cost/:id — compute (or return cached) for one product.
  // Add ?force=1 to bust the cache and re-run the plate plan.
  const costMatch = urlPath.match(/^\/api\/catalog\/product-cost\/(\d+)$/);
  if (costMatch && req.method === 'GET') {
    const pid = parseInt(costMatch[1], 10);
    const urlObj = new URL(req.url, 'http://x');
    const force = urlObj.searchParams.get('force') === '1';
    const bedType = urlObj.searchParams.get('bed_type') || 'supertak';
    const startedAt = Date.now();
    log(`[cost] compute pid=${pid} bed=${bedType} force=${force}`);
    productCost.computeProductCost(pid, { force, bedType })
      .then((result) => {
        const status = result.error ? (result.status || 500) : 200;
        const ms = Date.now() - startedAt;
        if (result.error) {
          log(`[cost] pid=${pid} ✗ ${ms}ms status=${status} error=${result.error}`);
        } else {
          log(`[cost] pid=${pid} ✓ ${ms}ms cost=${result.cost} grams=${result.grams} source=${result.source} cached=${result.cached}`);
        }
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      })
      .catch((e) => {
        log(`[cost] pid=${pid} threw: ${e.message}`);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      });
    return;
  }

  // /api/catalog/product-scale/:id — resolve scale_pct from the 3MF.
  //   GET   → preview only (read-only, returns { scale_pct, ... })
  //   POST  → write products.scale and return the same payload
  const scaleMatch = urlPath.match(/^\/api\/catalog\/product-scale\/(\d+)$/);
  if (scaleMatch && (req.method === 'GET' || req.method === 'POST')) {
    const pid = parseInt(scaleMatch[1], 10);
    const urlObj = new URL(req.url, 'http://x');
    const bedType = urlObj.searchParams.get('bed_type') || 'supertak';
    const run = req.method === 'POST'
      ? productCost.backfillProductScale(pid, { bedType })
      : productCost.resolveProductScale(pid, { bedType });
    run.then((result) => {
      const status = result.error ? (result.status || 500) : 200;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    }).catch((e) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    });
    return;
  }

  // Parse: /api/catalog/:table[/:id]
  const parts = urlPath.replace('/api/catalog/', '').split('/');
  const table = parts[0];

  // Virtual tables — backed by state.json, not catalog.db. Handle before the
  // shared SQL CRUD block since their ids aren't numeric and their writes
  // dispatch to spare-parts-stock.js / state.inventory.
  if (VIRTUAL_CATALOG_TABLES.includes(table)) {
    handleVirtualCatalogTable(req, res, table, parts[1] || null);
    return;
  }

  const id = parts[1] ? Number(parts[1]) : null;

  if (!CATALOG_TABLES.includes(table)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid table: ' + table }));
    return;
  }

  const db = catalogDb.getDb();

  // product_bundles is a junction with a composite primary key — no `id`
  // column, so any single-row or mutation path through the generic handler
  // would throw. Only the list-GET is supported here; mutations go through
  // scripts/migrate-add-bundles.js until a dedicated editor lands.
  if (table === 'product_bundles' && !(req.method === 'GET' && id === null)) {
    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'product_bundles is list-only via this endpoint. Edit via scripts/migrate-add-bundles.js or a dedicated bundle editor.' }));
    return;
  }

  // GET /api/catalog/:table — list all rows
  if (req.method === 'GET' && id === null) {
    try {
      const orderCol = table === 'product_bundles' ? 'rowid' : 'id';
      const rows = db.prepare(`SELECT * FROM ${table} ORDER BY ${orderCol}`).all();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ rows }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // GET /api/catalog/:table/:id — single row
  if (req.method === 'GET' && id !== null) {
    try {
      const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
      if (!row) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ row }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // POST /api/catalog/:table — insert
  if (req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const data = JSON.parse(body);
        const cols = Object.keys(data).filter(k => k !== 'id');
        const placeholders = cols.map(c => '@' + c).join(', ');
        const sql = `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders})`;
        const result = db.prepare(sql).run(data);
        invalidateCostCacheFor(table, result.lastInsertRowid, data);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, id: result.lastInsertRowid }));
        log(`Catalog: inserted into ${table} id=${result.lastInsertRowid}`);
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // PUT /api/catalog/:table/:id — update
  if (req.method === 'PUT' && id !== null) {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const data = JSON.parse(body);
        const cols = Object.keys(data).filter(k => k !== 'id');
        // Add updated_at if the table has it
        const tableInfo = db.prepare(`PRAGMA table_info(${table})`).all();
        const colNames = tableInfo.map(c => c.name);
        if (colNames.includes('updated_at') && !cols.includes('updated_at')) {
          cols.push('updated_at');
          data.updated_at = new Date().toISOString().replace('T', ' ').slice(0, 19);
        }
        const sets = cols.map(c => `${c} = @${c}`).join(', ');
        const sql = `UPDATE ${table} SET ${sets} WHERE id = @id`;
        data.id = id;
        const result = db.prepare(sql).run(data);
        if (result.changes === 0) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Not found' }));
          return;
        }
        invalidateCostCacheFor(table, id, data);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
        log(`Catalog: updated ${table} id=${id}`);
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // DELETE /api/catalog/:table/:id — delete
  if (req.method === 'DELETE' && id !== null) {
    try {
      // Capture the row before deletion so we can invalidate the right cost(s).
      const doomed = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
      const result = db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
      if (result.changes === 0) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
        return;
      }
      if (doomed) invalidateCostCacheFor(table, id, doomed);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true }));
      log(`Catalog: deleted from ${table} id=${id}`);
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  res.writeHead(405, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Method not allowed' }));
}

// Serve static file
function serveFile(res, filePath, contentType, extraHeaders) {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('Error loading file');
      log(`Error serving ${filePath}: ${err.message}`);
    } else {
      const headers = { 'Content-Type': contentType, ...extraHeaders };
      res.writeHead(200, headers);
      res.end(data);
    }
  });
}

// Handle order state update
function handleOrderUpdate(req, res) {
  let body = '';
  req.on('data', chunk => {
    body += chunk.toString();
  });

  req.on('end', () => {
    try {
      const update = JSON.parse(body);
      const composite = req.url.split('/').pop();
      const { platform, orderId } = orderLedger.splitKanbanId(composite);

      // Persist to the ledger first — that's the source of truth /api/orders
      // reads from. state.json is also touched below for legacy callers
      // (will be retired once nothing else reads state.orders).
      const ledgerFields = {};
      if (update.packageSize !== undefined) ledgerFields.packageSize = update.packageSize;
      if (update.starred !== undefined) ledgerFields.starred = update.starred;
      const r = orderLedger.setKanbanFields(platform, orderId, ledgerFields);

      const state = loadState();
      let found = false;
      let matchedOrder = null;
      for (const p of ['etsy', 'ebay', 'medusa', 'tiktok']) {
        const order = (state.orders[p] || []).find(o => o.id === composite);
        if (order) {
          if (update.state !== undefined) order.state = update.state;
          if (update.packageSize !== undefined) order.packageSize = update.packageSize;
          order.updatedAt = new Date().toISOString();
          found = true;
          matchedOrder = order;
          break;
        }
      }
      if (found) saveState(state);

      if (update.packageSize !== undefined) {
        const orderForLearn = matchedOrder
          || orderLedger.getKanbanOrder(platform, orderId);
        if (orderForLearn) packageSuggestions.learnFromOrder(orderForLearn, update.packageSize);
      }

      if (r.changes > 0 || found) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
        log(`Updated order ${composite}: ${JSON.stringify(update)}`);
      } else {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Order not found' }));
      }
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
}

// Handle bulk package size update
function handleBulkPackageUpdate(req, res) {
  let body = '';
  req.on('data', chunk => {
    body += chunk.toString();
  });

  req.on('end', () => {
    try {
      const { orderIds, packageSize } = JSON.parse(body);

      if (!Array.isArray(orderIds) || !packageSize) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'orderIds and packageSize required' }));
        return;
      }

      // Ledger first — every kanban-read path serves from order_ledger now.
      let updated = 0;
      for (const composite of orderIds) {
        const { platform, orderId } = orderLedger.splitKanbanId(composite);
        if (!platform || !orderId) continue;
        const r = orderLedger.setKanbanFields(platform, orderId, { packageSize });
        if (r.changes > 0) updated++;
      }

      // state.json mirror until other consumers move off it.
      const state = loadState();
      const learnTargets = [];
      for (const platform of ['etsy', 'ebay', 'medusa', 'tiktok']) {
        (state.orders[platform] || []).forEach(order => {
          if (orderIds.includes(order.id)) {
            order.packageSize = packageSize;
            order.updatedAt = new Date().toISOString();
            learnTargets.push(order);
          }
        });
      }
      saveState(state);

      for (const order of learnTargets) {
        packageSuggestions.learnFromOrder(order, packageSize);
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, updated }));
      log(`Bulk updated ${updated} orders to package size: ${packageSize}`);
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
}

// Locate an order across every platform bucket. Returns the order, the item
// at itemIndex (or null), and the platform key. Mirrors the helper in
// print-job-tracker.js but kept local so server.js doesn't pull tracker
// internals.
function findOrderAcrossPlatforms(state, orderId) {
  for (const platform of ['etsy', 'ebay', 'medusa', 'tiktok']) {
    const o = (state.orders?.[platform] || []).find(x => x.id === orderId);
    if (o) return { order: o, platform };
  }
  return { order: null, platform: null };
}

// True if any item on the order has any partsProgress activity (printed or
// printing > 0). Used by the packing-slip trigger to detect whether this is
// the first action that touches this order.
function orderHasAnyProgress(order) {
  for (const it of (order?.items || [])) {
    const pp = it.partsProgress || {};
    for (const row of Object.values(pp)) {
      const printed = Number(row?.printed) || 0;
      const printing = Number(row?.printing) || 0;
      if (printed > 0 || printing > 0) return true;
    }
  }
  return false;
}

function itemAllPartsPrinted(item) {
  const pp = item?.partsProgress || {};
  const rows = Object.values(pp);
  if (rows.length === 0) return false;
  return rows.every(r => {
    const needed = Number(r?.needed) || 0;
    const printed = Number(r?.printed) || 0;
    return needed > 0 && printed >= needed;
  });
}

// Roll order.printStatus + order.printedItems forward based on partsProgress.
// Idempotent — callers don't need to special-case "is this already at the
// target state". Promotion only flows new → in-progress → printed; shipped
// and cancelled orders are skipped so a stray progress mutation can't pull
// them backward.
function promoteOrderStatus(order) {
  if (!order) return;
  if (order.printStatus === 'shipped' || order.printStatus === 'cancelled') return;

  if (!Array.isArray(order.printedItems)) order.printedItems = [];
  const items = order.items || [];

  // Item-level: every item with all parts printed becomes a member of
  // printedItems[]. We never auto-remove from printedItems here — that's
  // the job of explicit return-to-* endpoints.
  for (let i = 0; i < items.length; i++) {
    if (itemAllPartsPrinted(items[i]) && !order.printedItems.includes(i)) {
      order.printedItems.push(i);
    }
  }
  order.printedItems.sort((a, b) => a - b);

  let changed = false;
  // An order is "in-progress" the moment ANY of these become true:
  //   - any partsProgress row shows printing > 0 or printed > 0
  //     (i.e. tracker.register has reserved units for a sent print, OR
  //      mark-printed has stamped completed parts)
  //   - the order's packing slip has been printed (packingSlipPrintedAt set)
  //     — printing the packing slip is itself a commitment to fulfill, so
  //     even if no plate has been sent yet we surface the order as active.
  const hasActivity = orderHasAnyProgress(order) || !!order.packingSlipPrintedAt;
  if (hasActivity && (!order.printStatus || order.printStatus === 'new')) {
    order.printStatus = 'in-progress';
    changed = true;
  }
  if (items.length > 0 && order.printedItems.length >= items.length && order.printStatus !== 'printed') {
    order.printStatus = 'printed';
    changed = true;
  }

  if (changed) {
    order.updatedAt = new Date().toISOString();
    try {
      const split = orderLedger.splitKanbanId(order.id);
      if (split.platform && split.orderId) {
        orderLedger.setKanbanFields(split.platform, split.orderId, {
          boardStatus: order.printStatus,
        });
        for (const idx of order.printedItems) {
          orderLedger.setItemPrintStatus(split.platform, split.orderId, idx, order.printStatus);
        }
      }
    } catch (e) {
      log(`ledger mirror failed for ${order.id}: ${e.message}`);
    }
  }
}

// Hook fired by print-queue when a job reaches a CUPS-terminal state. For
// packing-slip jobs we stamp `packingSlipCompletedAt` on each covered order
// — but ONLY when CUPS reports `job-completed-successfully` (or the HTTP
// relay returned 2xx). Canceled / aborted prints leave the field unset so
// the order stays on the Printed tab and won't auto-shift to Shipped.
async function handlePrintQueueComplete(job, terminal) {
  const md = job && job.metadata;
  if (!md || md.kind !== 'packing-slip') return;
  const orderIds = Array.isArray(md.orderIds) ? md.orderIds : [];
  if (orderIds.length === 0) return;
  const successAlerts = new Set(['job-completed-successfully', 'http-relay-2xx']);
  if (!successAlerts.has(terminal && terminal.alert)) {
    log(`packing-slip job ${job.id} terminal alert=${terminal && terminal.alert} — NOT marking orders printed (orders: ${orderIds.join(', ')})`);
    return;
  }
  // Order ids in the queue are platform-prefixed: "etsy-12345" / "ebay-67890".
  // Split + persist each one against the ledger (single source of truth for
  // /api/orders). Pulled from state.json was wrong — state.json is no longer
  // the kanban data source.
  const now = Date.now();
  let stamped = 0;
  for (const oid of orderIds) {
    const m = String(oid).match(/^([^-]+)-(.+)$/);
    if (!m) continue;
    const [, platform, rawId] = m;
    try {
      if (orderLedger.markPackingSlipCompleted(platform, rawId, now)) stamped++;
    } catch (e) {
      log(`packing-slip stamp failed for ${oid}: ${e.message}`);
    }
  }
  if (stamped > 0) {
    log(`packing-slip job ${job.id} confirmed — stamped packing_slip_completed_at on ${stamped} order(s)`);
  }
}

// Render + print the packing slip for one order on Brother @ PrintPi.
// Async, fire-and-forget from callers — failure logs but doesn't block the
// triggering action (a print is more important than its slip).
async function firePackingSlipPrint(orderId) {
  try {
    const state = loadState();
    const orders = packingSlip.collectOrders(state, [orderId]);
    if (orders.length === 0) {
      log(`packing-slip: order ${orderId} not found, skipping`);
      return;
    }
    // Backfill missing item thumbnails in-place. Persisting only when something
    // actually changed avoids gratuitous rewrites of state.json.
    const filled = await ordersApi.backfillEtsyThumbnails(orders).catch(() => 0);
    if (filled > 0) {
      saveState(state);
      log(`packing-slip: backfilled ${filled} thumbnail(s) for ${orderId}`);
    }
    const puppeteerQueue = require('./puppeteer-queue');
    await puppeteerQueue.enqueue({
      label: `packingSlipPrint(${orderId})`,
      fn: () => packingSlipPrinter.printPackingSlipForOrders(orders),
    });
    log(`packing-slip printed for ${orderId}`);
  } catch (e) {
    log(`packing-slip failed for ${orderId}: ${e.message}`);
  }
}

// POST /api/orders/reprint-packing-slip
//   body: { orderIds: [...] }
// Re-sends the packing slip(s) for the given orders to Brother @ PrintPi.
// Skips the once-per-order claim used by firePackingSlipPrint — this endpoint
// exists specifically for reprints from the Printed tab. All selected orders
// are bundled into a single PDF (same as the In Progress preview).
function handleReprintPackingSlip(req, res) {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', async () => {
    try {
      const { orderIds } = JSON.parse(body || '{}');
      if (!Array.isArray(orderIds) || orderIds.length === 0) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'orderIds required' }));
        return;
      }
      const state = loadState();
      const orders = packingSlip.collectOrders(state, orderIds);
      if (orders.length === 0) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'no matching orders found' }));
        return;
      }
      const filled = await ordersApi.backfillEtsyThumbnails(orders).catch(() => 0);
      if (filled > 0) {
        saveState(state);
        log(`packing-slip reprint: backfilled ${filled} thumbnail(s)`);
      }
      // Download the PDF when relay printing has not been enabled.
      const puppeteerQueue = require('./puppeteer-queue');
      if (useDownloadPrinting()) {
        const pdf = await puppeteerQueue.enqueue({
          label: `packingSlipReprintPdf(${orders.length})`,
          fn: () => packingSlipPrinter.renderOrdersToPdf(orders),
        });
        if (!pdf) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'failed to render packing slip PDF' }));
          return;
        }
        log(`packing-slip reprint rendered as PDF for download printing (${orders.length} order(s), ${pdf.length} bytes)`);
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Disposition': 'inline; filename="packing-slips.pdf"',
          'Cache-Control': 'no-cache',
        });
        res.end(pdf);
        return;
      }
      const result = await puppeteerQueue.enqueue({
        label: `packingSlipReprintPrint(${orders.length})`,
        fn: () => packingSlipPrinter.printPackingSlipForOrders(orders),
      });
      log(`packing-slip reprint sent for ${orders.length} order(s)`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, count: orders.length, bytes: result?.bytes || 0 }));
    } catch (e) {
      log(`packing-slip reprint failed: ${e.message}`);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
}

// Resolve `{ orderId, trackingNumber? }` to a saved label PDF on disk. Returns
// `{ ok: true, path, tracking }` or `{ ok: false, error }`. Tracking falls back
// to the ledger row when the caller doesn't provide one.
function resolveLabelPath(orderId, trackingNumber) {
  if (!orderId) return { ok: false, error: 'orderId required' };
  let tracking = trackingNumber || null;
  if (!tracking) {
    const dashIdx = orderId.indexOf('-');
    if (dashIdx > 0) {
      const platform = orderId.substring(0, dashIdx);
      const platformOrderId = orderId.substring(dashIdx + 1);
      const ledgerRow = orderLedger.getOrder(platform, platformOrderId);
      tracking = ledgerRow?.tracking_number || null;
    }
  }
  if (!tracking) return { ok: false, error: 'no tracking number on order' };
  const labelPath = path.join(LABELS_DIR, `${safeFilenamePart(orderId)}-${safeFilenamePart(tracking)}.pdf`);
  if (!fs.existsSync(labelPath)) return { ok: false, error: 'no saved label PDF for this order', tracking };
  return { ok: true, path: labelPath, tracking };
}

// Concat several PDF buffers into a single multi-page PDF using pdf-lib so
// the Rollo gets one queue entry per click — matches operator expectation
// of "send the batch as a single print job" and avoids per-label start/stop
// overhead. Single-buffer input is returned untouched (no re-encode).
async function mergePdfBuffers(buffers) {
  if (!Array.isArray(buffers) || buffers.length === 0) return null;
  if (buffers.length === 1) return buffers[0];
  const { PDFDocument } = require('pdf-lib');
  const out = await PDFDocument.create();
  for (const buf of buffers) {
    const src = await PDFDocument.load(buf);
    const pages = await out.copyPages(src, src.getPageIndices());
    for (const p of pages) out.addPage(p);
  }
  const bytes = await out.save();
  return Buffer.from(bytes);
}

// POST /api/labels/reprint
//   body: { orderId, trackingNumber? }                       // single
//      OR { orders: [{ orderId, trackingNumber? }, ...] }   // batch
// Re-sends saved Pirateship label PDFs (data/labels/<orderId>-<tracking>.pdf)
// to the Rollo via the print-queue. Batch mode merges every found PDF into a
// single multi-page job so it lands as one Rollo print rather than N
// independent ones. Per-order resolution failures are reported back in
// `results` but never fail the whole call when at least one label resolved.
//
// When a local PDF is missing, we try Pirateship as a fallback (saved
// labelUrl → saved purchaseUrl → search history by buyer name). This covers
// both pruned PDFs and labels that were purchased manually on Pirateship
// without going through our backend.
function handleReprintLabel(req, res) {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', async () => {
    try {
      const parsed = JSON.parse(body || '{}');
      const requests = Array.isArray(parsed.orders) && parsed.orders.length > 0
        ? parsed.orders
        : (parsed.orderId ? [{ orderId: parsed.orderId, trackingNumber: parsed.trackingNumber }] : []);
      if (requests.length === 0) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'orderId or orders[] required' }));
        return;
      }

      const results = {};
      const resolved = []; // [{ orderId, tracking, pdfBuffer }] in request order
      const missing = [];  // [{ orderId, trackingHint, error }]
      for (const item of requests) {
        const r = resolveLabelPath(item.orderId, item.trackingNumber);
        if (r.ok) {
          resolved.push({ orderId: item.orderId, tracking: r.tracking, pdfBuffer: fs.readFileSync(r.path) });
          results[item.orderId] = { ok: true, trackingNumber: r.tracking, source: 'cache' };
        } else {
          missing.push({ orderId: item.orderId, trackingHint: r.tracking || item.trackingNumber || null, error: r.error });
        }
      }

      // Pirateship fallback for any order without a cached PDF. Three lookup
      // strategies per item, stopping at the first hit:
      //   1. order.labelUrl    → direct /download/.../label.pdf
      //   2. order.purchaseUrl → batch page; click Print Label to grab PDF
      //   3. customer name     → search Pirateship history (covers manually-
      //                          purchased labels we never saw the URL for)
      // Failures here surface per-order in `results`; the whole request still
      // succeeds when at least one label resolved.
      if (missing.length > 0) {
        log(`label reprint fallback: ${missing.length} missing (${missing.map(m => m.orderId).join(', ')}); trying Pirateship`);
        const state = loadState();
        const pirateship = require('./pirateship-browser');
        const puppeteerQueue = require('./puppeteer-queue');
        // Whole Pirateship-fallback block runs as a single queued job so
        // concurrent rate/purchase/USPS work doesn't share the page.
        await puppeteerQueue.enqueue({
          label: `reprintLabel(${missing.length})`,
          fn: async () => {
        let browser = null;
        let page = null;
        try {
          try {
            browser = await pirateship.connectToBrowser();
            page = await browser.newPage();
          } catch (e) {
            log(`label reprint fallback: cannot open Pirateship browser: ${e.message}`);
          }

          for (const miss of missing) {
            if (!page) {
              results[miss.orderId] = { ok: false, error: `${miss.error || 'no saved label PDF'}; Pirateship browser unavailable`, trackingNumber: miss.trackingHint };
              continue;
            }

            const { order } = findOrderAcrossPlatforms(state, miss.orderId);
            const labelUrl = order?.labelUrl || null;
            const purchaseUrl = order?.purchaseUrl || null;
            // Street address — line1 alone is usually unique enough across
            // a single Pirateship account, and Pirateship's search box is
            // full-text so partial matches work.
            const addr = order?.shippingAddress || null;
            const addressLine = addr?.line1 ? String(addr.line1).trim() : null;
            log(`label reprint fallback: ${miss.orderId} state={labelUrl:${labelUrl ? 'yes' : 'no'}, purchaseUrl:${purchaseUrl ? 'yes' : 'no'}, tracking:${miss.trackingHint || 'no'}, addressLine:${addressLine ? JSON.stringify(addressLine) : 'no'}, orderInState:${order ? 'yes' : 'no'}}`);

            let hit = null;
            let source = null;
            if (labelUrl) {
              hit = await pirateship.fetchLabelPdfFromPdfUrl(page, labelUrl);
              source = 'pirateship-labelUrl';
              log(`label reprint fallback: ${miss.orderId} labelUrl → ${hit.ok ? `ok (${hit.pdfBuffer.length}B)` : `fail (${hit.error})`}`);
            }
            if ((!hit || !hit.ok) && purchaseUrl) {
              hit = await pirateship.fetchLabelPdf(page, purchaseUrl);
              source = 'pirateship-purchaseUrl';
              log(`label reprint fallback: ${miss.orderId} purchaseUrl → ${hit.ok ? `ok (${hit.pdfBuffer.length}B)` : `fail (${hit.error})`}`);
            }
            // Tracking is unique so try it first; if no tracking on the order
            // (or the tracking search misses), fall back to street address.
            // Customer names alone are too ambiguous (first-name-only entries
            // like "Yousif" can match unrelated shipments).
            if ((!hit || !hit.ok) && miss.trackingHint) {
              hit = await pirateship.findLabelOnPirateship(page, miss.trackingHint);
              source = 'pirateship-search-tracking';
              log(`label reprint fallback: ${miss.orderId} search(tracking=${miss.trackingHint}) → ${hit.ok ? `ok (${hit.pdfBuffer.length}B)` : `fail (${hit.error})`}`);
            }
            if ((!hit || !hit.ok) && addressLine) {
              hit = await pirateship.findLabelOnPirateship(page, addressLine);
              source = 'pirateship-search-address';
              log(`label reprint fallback: ${miss.orderId} search(address="${addressLine}") → ${hit.ok ? `ok (${hit.pdfBuffer.length}B)` : `fail (${hit.error})`}`);
            }

            if (!hit || !hit.ok) {
              const reason = hit?.error
                || (!labelUrl && !purchaseUrl && !miss.trackingHint && !addressLine
                    ? 'no labelUrl/purchaseUrl/tracking/address on order to look up'
                    : 'Pirateship lookup failed');
              results[miss.orderId] = { ok: false, error: `${miss.error || 'no saved label PDF'}; ${reason}`, trackingNumber: miss.trackingHint };
              continue;
            }

            if (miss.trackingHint) {
              try { saveLabelPdf(miss.orderId, miss.trackingHint, hit.pdfBuffer); }
              catch (e) { log(`label reprint fallback: cache pdf failed for ${miss.orderId}: ${e.message}`); }
            }
            resolved.push({ orderId: miss.orderId, tracking: miss.trackingHint, pdfBuffer: hit.pdfBuffer });
            results[miss.orderId] = { ok: true, trackingNumber: miss.trackingHint, source };
            log(`label reprint fallback: ${source} hit for ${miss.orderId} (${hit.pdfBuffer.length}B)`);
          }
        } finally {
          try { if (page) await page.close(); } catch {}
          try { if (browser) browser.disconnect(); } catch {}
        }
          },
        });
      }

      if (resolved.length === 0) {
        log(`label reprint: no PDFs resolved; results=${JSON.stringify(results)}`);
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'no label PDFs found locally or on Pirateship for any selected order', results }));
        return;
      }

      const buffers = resolved.map(r => r.pdfBuffer);
      const labels = resolved.map(r => `${r.orderId}${r.tracking ? ' ' + r.tracking : ''}`);
      const merged = await mergePdfBuffers(buffers);
      // Download the merged PDF when relay printing has not been enabled.
      // response in a new tab.
      if (useDownloadPrinting()) {
        log(`label reprint rendered as PDF for download printing (${buffers.length} label${buffers.length === 1 ? '' : 's'}, ${merged.length} bytes)`);
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Disposition': 'inline; filename="labels.pdf"',
          'Cache-Control': 'no-cache',
        });
        res.end(merged);
        return;
      }
      printQueue.enqueue({
        printer: 'rollo',
        pdfBuffer: merged,
        label: buffers.length === 1 ? `reprint ${labels[0]}` : `reprint batch (${buffers.length}): ${labels.join(', ')}`,
      });
      log(`label reprint enqueued (${buffers.length} label${buffers.length === 1 ? '' : 's'}, ${merged.length} bytes)`);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, count: buffers.length, results }));
    } catch (e) {
      log(`label reprint failed: ${e.message}`);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
}

// Atomically claim the once-per-order packing slip. Returns true if THIS call
// won the claim (caller should fire the print) and false if someone else
// already stamped it. The ledger column is the system of record — state.json
// is mirrored only when the order exists there (Medusa orders are sometimes
// keyed differently between ledger and state.json, so the state.json claim
// alone used to silently miss).
function claimPackingSlipForOrder(orderId) {
  const split = orderLedger.splitKanbanId(orderId);
  if (!split.platform || !split.orderId) return false;
  const wonLedger = orderLedger.claimPackingSlipPrinted(split.platform, split.orderId);
  if (!wonLedger) return false;

  // Mirror to state.json so legacy readers (promoteOrderStatus, slipPending)
  // see the stamped timestamp on the next state read. No-op when state.json
  // doesn't carry this order — the ledger claim is what gates the print.
  const state = loadState();
  const { order } = findOrderAcrossPlatforms(state, orderId);
  if (order) {
    order.packingSlipPrintedAt = new Date().toISOString();
    promoteOrderStatus(order);
    saveState(state);
  }
  return true;
}

// POST /api/orders/parts/mark-printed
//   body: { orderId, itemIndex, partId? }
//   - partId omitted → mark every part of the item as printed (printed=needed)
//   - partId present → mark just that part
// Auto-promotes order/item status, and fires the once-per-order packing slip
// when this is the first action on a previously-untouched order.
function handleMarkPartsPrinted(req, res) {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    try {
      const { orderId, itemIndex, partId } = JSON.parse(body || '{}');
      if (!orderId || !Number.isInteger(itemIndex)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'orderId and itemIndex required' }));
        return;
      }

      // Ledger is the source of truth for the kanban. Look there first;
      // state.json is best-effort (sync paths still write orders into it
      // under a different id for Medusa, so state.json may not have a
      // matching row even when the order exists in the UI).
      const split = orderLedger.splitKanbanId(orderId);
      const ledgerOrder = (split.platform && split.orderId)
        ? orderLedger.getKanbanOrder(split.platform, split.orderId)
        : null;
      if (!ledgerOrder) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'order not found in ledger' }));
        return;
      }
      const ledgerItem = (ledgerOrder.items || [])[itemIndex];
      if (!ledgerItem) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `item index ${itemIndex} out of range (order has ${(ledgerOrder.items || []).length} items)` }));
        return;
      }

      // state.json lookup is best-effort — the resolver still seeds
      // partsProgress there, and several legacy paths still read it.
      const state = loadState();
      const { order: stateOrder } = findOrderAcrossPlatforms(state, orderId);
      const stateItem = stateOrder?.items?.[itemIndex] || null;

      // "First activity on this order" gate — drives the once-per-order
      // packing slip auto-print. The ledger's packing_slip_printed_at is
      // the source of truth; state.json's legacy `packingSlipPrintedAt`
      // and partsProgress are checked as a belt-and-suspenders for orders
      // that flipped before the ledger column existed.
      const ledgerSlipPrinted = orderLedger.hasPackingSlipPrinted(split.platform, split.orderId);
      const wasUntouched = !ledgerSlipPrinted
        && !ledgerOrder.packingSlipCompletedAt
        && !orderHasAnyProgress(ledgerOrder)
        && !(stateOrder && (stateOrder.packingSlipPrintedAt || orderHasAnyProgress(stateOrder)));

      // Prefer the ledger's partsProgress; fall back to state.json if the
      // ledger column is empty (it never gets seeded today — the resolver
      // only writes to state.json). Operate on a fresh copy and persist
      // the result to both stores.
      const ledgerProgress = ledgerItem.partsProgress;
      const seedProgress = (ledgerProgress && Object.keys(ledgerProgress).length > 0)
        ? ledgerProgress
        : (stateItem?.partsProgress || {});

      const newProgress = {};
      for (const [pid, row] of Object.entries(seedProgress)) {
        newProgress[pid] = (row && typeof row === 'object') ? { ...row } : row;
      }
      let updatedRows = 0;
      for (const [pid, row] of Object.entries(newProgress)) {
        if (partId && pid !== partId) continue;
        if (!row || typeof row !== 'object') continue;
        const needed = Number(row.needed) || 0;
        if (needed > 0 && (Number(row.printed) || 0) < needed) {
          row.printed = needed;
          row.printing = 0;
          updatedRows++;
        }
      }

      // Persist partsProgress to ledger so the UI sees it on next read.
      orderLedger.setItemPartsProgress(split.platform, split.orderId, itemIndex, newProgress);

      // If every part on this item is now done, flip the per-item
      // print_status. If every item on the order is done, roll the
      // board_status up to 'printed'.
      //
      // When the caller didn't pass a partId, they clicked "Mark All
      // Printed" — i.e. they're declaring the whole item done. Force
      // itemDone=true so this still works when partsProgress is empty
      // (Medusa orders sometimes ship with no per-part seeding because
      // the resolver's state.json lookup misses on id mismatch).
      const allRowsMarked = Object.values(newProgress).length > 0
        && Object.values(newProgress).every(r => {
          const n = Number(r?.needed) || 0;
          const p = Number(r?.printed) || 0;
          return n > 0 && p >= n;
        });
      const itemDone = !partId || allRowsMarked;
      if (itemDone) {
        orderLedger.setItemPrintStatus(split.platform, split.orderId, itemIndex, 'printed');
      } else if (ledgerOrder.printStatus !== 'in-progress'
                 && ledgerOrder.printStatus !== 'printed'
                 && updatedRows > 0) {
        // Any partial progress on a new order moves it forward to in-progress.
        orderLedger.setKanbanFields(split.platform, split.orderId, { boardStatus: 'in-progress' });
      }
      // Roll up: re-fetch to see whether the per-item flip just above means
      // every line is now printed.
      const fresh = orderLedger.getKanbanOrder(split.platform, split.orderId);
      if (fresh) {
        const items = fresh.items || [];
        const allItemsPrinted = items.length > 0 && items.every(it => it.printStatus === 'printed');
        if (allItemsPrinted && fresh.printStatus !== 'printed') {
          orderLedger.setKanbanFields(split.platform, split.orderId, { boardStatus: 'printed' });
        }
      }

      // Legacy state.json mirror — keeps any downstream reader (rate fetch,
      // label purchase) in sync when the order exists there. promoteOrderStatus
      // operates on the state.json shape directly.
      if (stateItem) {
        stateItem.partsProgress = newProgress;
        promoteOrderStatus(stateOrder);
        saveState(state);
      }

      // Once-per-order packing slip trigger. Only when this mutation was
      // the first activity on the order. claimPackingSlipForOrder reloads
      // and atomically stamps the timestamp.
      // Download mode: skip the auto-fire — printers are in the configured print site. He prints the
      // slip on demand from the In Progress tab as a PDF tab.
      let packingSlipFired = false;
      if (wasUntouched && !useDownloadPrinting() && claimPackingSlipForOrder(orderId)) {
        packingSlipFired = true;
        firePackingSlipPrint(orderId);  // fire-and-forget
      }

      const finalOrder = orderLedger.getKanbanOrder(split.platform, split.orderId) || ledgerOrder;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        success: true,
        updatedRows,
        printStatus: finalOrder.printStatus,
        printedItems: finalOrder.printedItems,
        partsProgress: newProgress,
        packingSlipFired,
      }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
}

// Handle print status update (new -> in-progress -> shipped)
function handlePrintStatusUpdate(req, res) {
  let body = '';
  req.on('data', chunk => {
    body += chunk.toString();
  });

  req.on('end', () => {
    try {
      const { orderIds = [], itemSelections = {}, printStatus } = JSON.parse(body);

      if (!printStatus) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'printStatus required' }));
        return;
      }

      if (!['new', 'in-progress', 'printed', 'shipped'].includes(printStatus)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid printStatus. Must be: new, in-progress, printed, or shipped' }));
        return;
      }

      const state = loadState();
      let updated = 0;
      let itemsUpdated = 0;
      const touchedOrders = [];  // collect for post-save print-jobs resolution

      // Once an item leaves in-progress (moves to printed/shipped) we don't
      // need its resolved print-job data anymore. Drop it so state.json
      // doesn't balloon with stale cached parts/plates.
      const shouldClearPrintJob = (printStatus === 'printed' || printStatus === 'shipped');
      // Returning items to in-progress needs to undo per-item progress so
      // itemColumn() classifies them in the In Progress column again (all-
      // parts-done items were staying in Printed otherwise).
      const isReturningToInProgress = printStatus === 'in-progress';

      // Zero out the printed/printing counters on an item's partsProgress
      // map so it reads as "nothing finished yet" without losing the BOM
      // shape (needed counts stay intact).
      const resetItemProgress = (item) => {
        if (!item || !item.partsProgress || typeof item.partsProgress !== 'object') return;
        for (const key of Object.keys(item.partsProgress)) {
          const row = item.partsProgress[key];
          if (row && typeof row === 'object') {
            row.printed = 0;
            row.printing = 0;
          }
        }
      };

      // ── Ledger writes (PRIMARY) ────────────────────────────────────────────
      // The kanban UI reads everything from order_ledger via /api/state, so
      // the ledger is the source of truth. We mutate it unconditionally for
      // every requested orderId / itemSelection, independent of whether
      // state.json happens to have a matching row. This fixes the bug where
      // orders present only in the ledger (or with mismatched IDs between
      // ledger and state.json — common for Medusa orders synced under their
      // internal "order_01..." id in state.json but the public numeric id in
      // the ledger) silently no-op'd Mark Printed.
      const ledgerTouched = new Set();  // composite ids we already touched
      const ledgerItemsCount = new Map(); // composite id → items.length from ledger

      const ledgerOrderInfo = (compositeId) => {
        if (ledgerItemsCount.has(compositeId)) {
          return { itemsLen: ledgerItemsCount.get(compositeId) };
        }
        const split = orderLedger.splitKanbanId(compositeId);
        if (!split.platform || !split.orderId) return null;
        const o = orderLedger.getKanbanOrder(split.platform, split.orderId);
        if (!o) return null;
        ledgerItemsCount.set(compositeId, (o.items || []).length);
        return { itemsLen: (o.items || []).length, split, current: o };
      };

      // Full-order requests
      for (const compositeId of orderIds) {
        const info = ledgerOrderInfo(compositeId);
        if (!info) continue;
        const { split, current } = info;
        const itemsLen = info.itemsLen;
        const wasDemoting = isReturningToInProgress && current.printStatus === 'printed';
        orderLedger.setKanbanFields(split.platform, split.orderId, { boardStatus: printStatus });
        for (let i = 0; i < itemsLen; i++) {
          if (wasDemoting) {
            orderLedger.clearItemPrintStatus(split.platform, split.orderId, i);
          } else if (!isReturningToInProgress) {
            orderLedger.setItemPrintStatus(split.platform, split.orderId, i, printStatus);
          }
          // Idempotent in-progress (new → in-progress) intentionally leaves
          // per-item print_status untouched — Send-to-Printer flips items
          // individually as parts complete; rewriting them here would clobber.
        }
        ledgerTouched.add(compositeId);
        updated++;
      }

      // Item-level requests
      for (const [compositeId, itemIndices] of Object.entries(itemSelections)) {
        const info = ledgerOrderInfo(compositeId);
        if (!info) continue;
        const { split, current } = info;
        const itemsLen = info.itemsLen;
        const currentPrintedIdxs = new Set(current.printedItems || []);
        const trulyDemoted = isReturningToInProgress
          ? itemIndices.filter(i => currentPrintedIdxs.has(i))
          : [];

        for (const idx of itemIndices) {
          if (trulyDemoted.includes(idx)) {
            orderLedger.clearItemPrintStatus(split.platform, split.orderId, idx);
          } else if (!isReturningToInProgress) {
            orderLedger.setItemPrintStatus(split.platform, split.orderId, idx, printStatus);
            if (!currentPrintedIdxs.has(idx)) itemsUpdated++;
          }
        }

        // Roll the aggregate board_status up only when every line is at
        // this stage; demotion of any printed item drops to in-progress.
        if (trulyDemoted.length > 0) {
          orderLedger.setKanbanFields(split.platform, split.orderId, { boardStatus: 'in-progress' });
        } else if (!isReturningToInProgress) {
          const willBePrintedCount = new Set([...currentPrintedIdxs, ...itemIndices]).size;
          if (willBePrintedCount >= itemsLen) {
            orderLedger.setKanbanFields(split.platform, split.orderId, { boardStatus: printStatus });
          }
        }
        ledgerTouched.add(compositeId);
      }

      // ── state.json mutations (LEGACY, best-effort) ────────────────────────
      // Several other server paths still read state.orders (Send-to-Printer
      // pre-resolve below, rate fetching, label purchase). Keep partsProgress
      // resets and printJob clears in sync for any order that does exist in
      // state.json. No ledger writes happen here — handled above.
      for (const platform of ['etsy', 'ebay', 'medusa', 'tiktok']) {
        state.orders[platform].forEach(order => {
          if (orderIds.includes(order.id)) {
            const wasDemoting = isReturningToInProgress && order.printStatus === 'printed';
            order.printStatus = printStatus;
            if (wasDemoting) {
              order.printedItems = [];
              for (const it of (order.items || [])) resetItemProgress(it);
            } else if (!isReturningToInProgress) {
              order.printedItems = order.items.map((_, i) => i);
            }
            order.updatedAt = new Date().toISOString();
            touchedOrders.push(order);
            if (shouldClearPrintJob) {
              for (const it of order.items) delete it.printJob;
            }
          }

          if (itemSelections[order.id]) {
            const itemIndices = itemSelections[order.id];
            if (!order.printedItems) order.printedItems = [];
            const trulyDemoted = isReturningToInProgress
              ? itemIndices.filter(i => order.printedItems.includes(i))
              : [];

            if (isReturningToInProgress) {
              const toRemove = new Set(trulyDemoted);
              order.printedItems = order.printedItems.filter(i => !toRemove.has(i));
              for (const idx of trulyDemoted) {
                if (order.items[idx]) resetItemProgress(order.items[idx]);
              }
              order.printStatus = 'in-progress';
            } else {
              itemIndices.forEach(idx => {
                if (!order.printedItems.includes(idx)) order.printedItems.push(idx);
              });
              order.printedItems.sort((a, b) => a - b);
              if (order.printedItems.length >= order.items.length) {
                order.printStatus = printStatus;
              }
            }

            if (shouldClearPrintJob) {
              for (const idx of itemIndices) {
                if (order.items[idx]) delete order.items[idx].printJob;
              }
            }
            order.updatedAt = new Date().toISOString();
            if (!touchedOrders.includes(order)) touchedOrders.push(order);
          }
        });
      }

      saveState(state);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, updated, itemsUpdated }));
      log(`Updated ${updated} full orders, ${itemsUpdated} individual items to printStatus: ${printStatus}`);

      // Pre-resolve print-jobs for any item flipped INTO in-progress so the
      // in-progress page renders instantly without per-SKU fetches on click.
      // The shared resolver also seeds partsProgress and pre-credits any
      // deficit from spare-parts stock. Reused by the BOM-change refresh
      // path so behavior stays consistent across triggers.
      if (printStatus === 'in-progress') {
        const todo = [];
        for (const order of touchedOrders) {
          for (let i = 0; i < (order.items || []).length; i++) {
            const item = order.items[i];
            if (!item.sku || item.printJob) continue;
            todo.push({ orderId: order.id, index: i, sku: item.sku });
          }
        }
        if (todo.length > 0) {
          resolveAndPersistPrintJobs(todo)
            .catch(e => log('print-job pre-resolve failed: ' + e.message));
        }
      }
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
}

// Handle return to new request - removes items from printedItems
function handleReturnToNew(req, res) {
  let body = '';
  req.on('data', chunk => {
    body += chunk.toString();
  });

  req.on('end', () => {
    try {
      const { orderIds = [], itemSelections = {} } = JSON.parse(body);

      const state = loadState();
      let updated = 0;
      let itemsUpdated = 0;

      for (const platform of ['etsy', 'ebay', 'medusa', 'tiktok']) {
        state.orders[platform].forEach(order => {
          // Handle full order return to new
          if (orderIds.includes(order.id)) {
            order.printStatus = 'new';
            order.printedItems = [];
            order.updatedAt = new Date().toISOString();
            updated++;

            // Mirror to ledger: row board_status → 'new', clear per-item.
            const split = orderLedger.splitKanbanId(order.id);
            if (split.platform && split.orderId) {
              orderLedger.setKanbanFields(split.platform, split.orderId, {
                boardStatus: 'new',
              });
              const itemsCount = (order.items || []).length;
              for (let i = 0; i < itemsCount; i++) {
                orderLedger.clearItemPrintStatus(split.platform, split.orderId, i);
              }
            }
          }

          // Handle item-level return to new
          if (itemSelections[order.id]) {
            const itemIndicesToRemove = itemSelections[order.id];
            if (order.printedItems) {
              const beforeCount = order.printedItems.length;
              order.printedItems = order.printedItems.filter(idx => !itemIndicesToRemove.includes(idx));
              itemsUpdated += beforeCount - order.printedItems.length;

              // If no more printed items, reset status to new
              if (order.printedItems.length === 0) {
                order.printStatus = 'new';
              }
            }
            order.updatedAt = new Date().toISOString();

            const split = orderLedger.splitKanbanId(order.id);
            if (split.platform && split.orderId) {
              for (const idx of itemIndicesToRemove) {
                orderLedger.clearItemPrintStatus(split.platform, split.orderId, idx);
              }
              if (!order.printedItems || order.printedItems.length === 0) {
                orderLedger.setKanbanFields(split.platform, split.orderId, { boardStatus: 'new' });
              }
            }
          }
        });
      }

      saveState(state);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, updated, itemsUpdated }));
      log(`Returned ${updated} full orders, ${itemsUpdated} individual items to new`);
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
}

// Handle get rates request - uses Puppeteer to automate Pirateship
async function handleGetRates(req, res) {
  let body = '';
  req.on('data', chunk => {
    body += chunk.toString();
  });

  req.on('end', async () => {
    try {
      const { orderIds } = JSON.parse(body);

      if (!Array.isArray(orderIds) || orderIds.length === 0) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'orderIds array required' }));
        return;
      }

      const state = loadState();
      const config = loadConfig();

      const { orders: resolvedOrders } = resolveKanbanOrdersById(state, orderIds);
      let selectedOrders = resolvedOrders;
      if (selectedOrders.length === 0) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'No matching orders found' }));
        return;
      }

      const iossPreparedOrders = [];
      for (const order of selectedOrders) {
        const prepared = await prepareEtsyIossOrderForShipping(order, { scanIfNeeded: true });
        iossPreparedOrders.push(prepared.ok
          ? prepared.order
          : { ...order, shippingPreflightError: prepared.error });
      }
      selectedOrders = iossPreparedOrders;
      const selectedById = new Map(selectedOrders.map(order => [order.id, order]));

      log(`Fetching rates for ${selectedOrders.length} orders via Pirateship...`);

      // Use Puppeteer to automate Pirateship. Serialized via puppeteer-queue
      // so a concurrent purchase / reprint / packing-slip / USPS pickup
      // request can't race for the shared Chrome page state.
      const pirateshipRates = require('./pirateship-browser');
      const puppeteerQueue = require('./puppeteer-queue');
      const results = await puppeteerQueue.enqueue({
        label: `getRates(${selectedOrders.length})`,
        fn: () => pirateshipRates.getRatesForOrders(selectedOrders, config),
      });

      // Save rates to state. Normal orders are already in state.orders[platform];
      // replacement orders aren't (they don't come from any platform sync), so
      // append them so handlePurchaseLabels can find them by id later.
      for (const [orderId, rateResult] of Object.entries(results)) {
        const order = selectedById.get(orderId);
        if (order) persistRateResultToState(state, order, rateResult);
      }
      saveState(state);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, rates: results }));

      log(`Rates fetched for ${Object.keys(results).length} orders`);
    } catch (e) {
      log(`Rate fetch error: ${e.message}`);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
}

// Schedule a free USPS Ground Advantage pickup at the shop. Drives the
// public USPS schedule-pickup form via Puppeteer (usps-pickup-browser.js)
// against the same shared Chrome instance Pirateship uses.
async function handleScheduleUspsPickup(req, res) {
  let body = '';
  req.on('data', chunk => { body += chunk.toString(); });
  req.on('end', async () => {
    try {
      const { dayOfWeek, packageCount, weightLbs } = JSON.parse(body || '{}');
      const usps = require('./usps-pickup-browser');
      const puppeteerQueue = require('./puppeteer-queue');
      log(`USPS pickup: ${dayOfWeek}, ${packageCount} packages @ ${weightLbs}lbs`);
      const result = await puppeteerQueue.enqueue({
        label: `uspsSchedulePickup(${dayOfWeek})`,
        fn: () => usps.schedulePickup({
          dayOfWeek,
          packageCount: Number(packageCount),
          weightLbs: Number(weightLbs),
        }),
      });
      if (result.ok) {
        log(`USPS pickup scheduled for ${result.pickupDate} (confirmation: ${result.confirmation || 'n/a'})`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } else {
        log(`USPS pickup failed at step ${result.step || '?'}: ${result.error}`);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      }
    } catch (e) {
      log(`USPS pickup endpoint error: ${e.message}`);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  });
}

// Purchase Pirateship labels for selected orders. Money-spending endpoint —
// every code path here is gated against double-purchase by the order
// ledger's tracking_number column. On success per order:
//   1. Pirateship hands us tracking + label PDF
//   2. order_ledger gets tracking_number, shipped_at, shipping_cost_cents
//   3. For Medusa orders, also push a fulfillment + shipment to Medusa so
//      the storefront flips to "shipped".
//   4. state.json is updated so the UI reflects the new state without a
//      full refresh.
//
// Etsy/eBay tracking sync to those platforms is intentionally NOT done
// here — per the operator's call, we'll mark those manually for now.
async function handlePurchaseLabels(req, res) {
  let body = '';
  req.on('data', chunk => { body += chunk.toString(); });
  req.on('end', async () => {
    try {
      const { orderIds } = JSON.parse(body);
      if (!Array.isArray(orderIds) || orderIds.length === 0) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'orderIds array required' }));
        return;
      }

      const state = loadState();
      const config = loadConfig();
      // Resolve from the ledger so synthetic replacement orders are included,
      // then overlay only operational state such as rates and IOSS proof.
      const { orders: selected } = resolveKanbanOrdersById(state, orderIds);
      if (selected.length === 0) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'No matching orders found' }));
        return;
      }

      // Pre-flight: refuse any order that already has tracking on the
      // ledger. Surface those as errors so the UI can highlight them and
      // the operator can resolve manually.
      const ledger = require('./order-ledger');
      const pirateship = require('./pirateship-browser');
      const pirateshipRebrand = require('./pirateship-rebrand');
      const medusaFulfillment = require('./medusa-fulfillment');

      const purchasable = [];
      const results = {};
      for (const o of selected) {
        const platformOrderId = (o.platform === 'medusa') ? o.id.replace(/^medusa-/, '') : o.orderId || o.id;
        const ledgerRow = ledger.getOrder(o.platform, platformOrderId);
        if (ledgerRow?.tracking_number) {
          results[o.id] = { ok: false, error: `Already shipped (tracking ${ledgerRow.tracking_number})`, alreadyShipped: true };
          continue;
        }
        const iossPrepared = await prepareEtsyIossOrderForShipping(o, {
          scanIfNeeded: false,
          requireRatesAfterCheck: true,
        });
        if (!iossPrepared.ok) {
          results[o.id] = { ok: false, error: iossPrepared.error, shippingPreflight: true };
          continue;
        }
        purchasable.push(iossPrepared.order);
      }

      log(`Purchasing labels for ${purchasable.length}/${selected.length} orders (${selected.length - purchasable.length} already shipped)`);

      if (purchasable.length > 0) {
        // Each call goes through Pirateship serially via purchaseLabels.
        // Wrapped in puppeteer-queue so concurrent rate/reprint/USPS jobs
        // can't drive the shared Chrome at the same time.
        const puppeteerQueue = require('./puppeteer-queue');
        const pirateshipResults = await puppeteerQueue.enqueue({
          label: `purchaseLabels(${purchasable.length})`,
          fn: () => pirateship.purchaseLabels(purchasable, config),
        });

        for (const o of purchasable) {
          const r = pirateshipResults[o.id];
          if (!r || !r.ok) {
            results[o.id] = { ok: false, error: r?.error || 'Unknown purchase failure' };
            continue;
          }

          // Write to ledger first — this is the system of record.
          const platformOrderId = (o.platform === 'medusa') ? o.id.replace(/^medusa-/, '') : o.orderId || o.id;
          const ledgerWrite = ledger.setTrackingAndShipped(o.platform, platformOrderId, {
            trackingNumber: r.trackingNumber,
            shippingCostCents: r.shippingCostCents || null,
          });
          if (!ledgerWrite.ok) {
            // Pirateship took our money but the ledger refused the write
            // (most likely already_has_tracking — order picked up tracking
            // from a prior purchase or a manual platform-side entry). The
            // operator now has a paid-for label they didn't intend to use;
            // surface as a warning with two recovery paths:
            //   (a) save the PDF so they can print it on the Rollo anyway
            //   (b) request a refund (flow TBD — UI button is a stub)
            // We skip the rebrand step here because we don't auto-print —
            // the operator will trigger a deliberate /api/labels/reprint.
            let labelPdfPath = null;
            const pdfBuffer = r.labelPdfBase64 ? Buffer.from(r.labelPdfBase64, 'base64') : null;
            if (pdfBuffer) {
              try {
                labelPdfPath = saveLabelPdf(o.id, r.trackingNumber, pdfBuffer);
              } catch (e) {
                log(`[purchase] reconcile: save label pdf failed for ${o.id}: ${e.message}`);
                labelPdfPath = null;
              }
            }
            log(`[purchase] reconcile needed for ${o.id}: ledger has tracking ${ledgerWrite.existing}, Pirateship returned ${r.trackingNumber}`);
            results[o.id] = {
              ok: false,
              error: `Pirateship purchased label (tracking ${r.trackingNumber}) but ledger already has tracking ${ledgerWrite.existing}.`,
              trackingNumber: r.trackingNumber,
              existingTracking: ledgerWrite.existing,
              labelUrl: r.labelUrl,
              labelPdfPath,
              needsReconciliation: true,
            };
            continue;
          }

          // Strip Pirateship branding and stamp our logo in its place — but
          // only on labels we've verified are safe to modify (domestic USPS,
          // 4x6, single page). Anything else passes through unchanged.
          let pdfBuffer = r.labelPdfBase64 ? Buffer.from(r.labelPdfBase64, 'base64') : null;
          if (pdfBuffer) {
            try {
              const rebrand = await pirateshipRebrand.rebrandIfEligible(pdfBuffer, {
                carrier: r.carrier,
                shippingAddress: o.shippingAddress,
              });
              pdfBuffer = rebrand.buffer;
              const summary = rebrand.modified
                ? `applied [${(rebrand.applied || []).join(', ')}]`
                : `skipped (${rebrand.reason})`;
              log(`[purchase] rebrand ${o.id} (${r.trackingNumber}): ${summary}`);
            } catch (e) {
              log(`[purchase] rebrand ${o.id} threw ${e.message}; printing original PDF`);
            }
          }

          // Persist the (rebranded) PDF to data/labels/ for offline reprints.
          // saveLabelPdf prunes the directory to LABELS_RETENTION newest PDFs
          // so it stays bounded as a rolling cache. The print-queue's own PDF
          // copy gets deleted after a successful send; this is the only
          // durable record we keep on disk.
          let labelPdfPath = null;
          if (pdfBuffer) {
            try {
              labelPdfPath = saveLabelPdf(o.id, r.trackingNumber, pdfBuffer);
            } catch (e) {
              log(`[purchase] save label pdf failed for ${o.id}: ${e.message}`);
              labelPdfPath = null;
            }
          }

          // Mirror into state.orders so the UI updates without a refetch.
          for (const platform of ['etsy', 'ebay', 'medusa', 'tiktok']) {
            const order = (state.orders[platform] || []).find(x => x.id === o.id);
            if (order) {
              order.trackingNumber = r.trackingNumber;
              order.labelUrl = r.labelUrl || null;
              order.labelPdfPath = labelPdfPath;
              order.isShipped = true;
              order.shippedAt = new Date().toISOString();
              break;
            }
          }

          // Auto-print the (rebranded if eligible) label on the Rollo. Goes
          // through print-queue so a PrintPi outage just retries instead of
          // dropping the job. If the PDF fetch failed inside Pirateship,
          // surface it on the per-order result but don't fail the whole
          // purchase — operator can reprint later from the saved labelPdfPath.
          // Download mode skips the shipping-label relay; the
          // saved PDF in data/labels/ is what he'll open via the Reprint
          // Label button.
          let printError = null;
          if (pdfBuffer && !useDownloadPrinting()) {
            try {
              printQueue.enqueue({
                printer: 'rollo',
                pdfBuffer,
                label: `${o.platform} ${o.id} ${r.trackingNumber}`,
              });
            } catch (e) {
              printError = `enqueue rollo print: ${e.message}`;
              log(`[purchase] ${printError} for ${o.id}`);
            }
          } else if (r.labelPdfFetchError) {
            printError = `label pdf fetch: ${r.labelPdfFetchError}`;
            log(`[purchase] ${printError} for ${o.id}`);
          }

          // Medusa: push fulfillment + shipment. If this fails, the label
          // is still bought and the ledger is correct — Medusa's view will
          // be out of sync until manually reconciled. Surface the error
          // but don't fail the whole purchase.
          //
          // Medusa's admin API keys orders by the internal `order_01…` id,
          // not the public display id we use everywhere else — so we read
          // it off the state.json mirror's medusaInternalId field
          // (populated by orders-api.js at sync time). Fall back to
          // parsing raw_json from the ledger if state.json predates the
          // field.
          let medusaFulfillError = null;
          let medusaInternalId = null;
          if (o.platform === 'medusa') {
            try {
              medusaInternalId = o.medusaInternalId || null;
              if (!medusaInternalId) {
                const ledgerRow = ledger.getOrder(o.platform, platformOrderId);
                if (ledgerRow?.raw_json) {
                  try { medusaInternalId = JSON.parse(ledgerRow.raw_json)?.id || null; }
                  catch { /* malformed — fall through */ }
                }
              }
              if (!medusaInternalId) {
                throw new Error('missing medusaInternalId — re-sync orders before retrying');
              }
              await medusaFulfillment.markMedusaOrderShipped(medusaInternalId, {
                trackingNumber: r.trackingNumber,
                trackingUrl: r.trackingUrl,
                labelUrl: r.labelUrl,
              });
            } catch (e) {
              medusaFulfillError = e.message;
              log(`[purchase] Medusa fulfillment failed for ${platformOrderId}: ${e.message}`);
            }
          }

          // Medusa shipped-notification email. Etsy/eBay send their own
          // shipping emails to buyers; our Medusa storefront has no
          // shipping subscriber wired today, so we send tracking directly.
          // Fires whether or not the Medusa fulfillment write above
          // succeeded — the customer still gets a working tracking link
          // either way, and a storefront-status reconcile is independent.
          let shippedEmailError = null;
          if (o.platform === 'medusa') {
            const customerEmail = o.customerEmail || null;
            if (!customerEmail) {
              shippedEmailError = 'no customer email on order';
              log(`[purchase] shipped-email skipped for ${o.id}: no customer email`);
            } else if (!emailer.isConfigured()) {
              shippedEmailError = 'RESEND_API_KEY not configured';
              log(`[purchase] shipped-email skipped for ${o.id}: emailer not configured`);
            } else {
              try {
                const firstName = (o.customerName || '').split(/\s+/)[0] || null;
                const { subject, html, text } = renderShippedEmail({
                  customerName: firstName,
                  displayOrderNumber: platformOrderId,
                  internalOrderId: medusaInternalId,
                  trackingNumber: r.trackingNumber,
                  carrier: r.carrier,
                  trackingUrl: r.trackingUrl,
                  shippedAt: new Date(),
                  items: o.items || [],
                  shippingAddress: o.shippingAddress || null,
                });
                const sendRes = await emailer.send({ to: customerEmail, subject, html, text });
                log(`[purchase] shipped email sent to ${customerEmail} for ${o.id} (resend ${sendRes.id})`);
              } catch (e) {
                shippedEmailError = e.message;
                log(`[purchase] shipped email failed for ${o.id}: ${e.message}`);
              }
            }
          }

          results[o.id] = {
            ok: true,
            trackingNumber: r.trackingNumber,
            trackingUrl: r.trackingUrl,
            labelUrl: r.labelUrl,
            totalPrice: r.totalPrice,
            service: r.service,
            carrier: r.carrier,
            medusaFulfillError,
            shippedEmailError,
            printError,
          };
        }
      }

      saveState(state);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, results }));
      const okCount = Object.values(results).filter(r => r.ok).length;
      log(`Purchase complete: ${okCount}/${selected.length} succeeded`);
    } catch (e) {
      log(`Purchase error: ${e.message}`);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
}

// TLS is optional for loopback use. Configure explicit certificate paths for HTTPS.
function getTlsOptions() {
  const certPath = process.env.TLS_CERT_PATH;
  const keyPath = process.env.TLS_KEY_PATH;
  if (!certPath && !keyPath) return null;
  if (!certPath || !keyPath) throw new Error('Set both TLS_CERT_PATH and TLS_KEY_PATH.');
  return {cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath)};
}

function startServer() {
  const tls = getTlsOptions();
  const server = tls ? https.createServer(tls, handleRequest) : http.createServer(handleRequest);
  server.on('error', error => {
    log(`Server failed: ${error.message}`);
    process.exitCode = 1;
  });
  server.listen(PORT, HOST, () => {
    const baseUrl = process.env.PUBLIC_BASE_URL || `${tls ? 'https' : 'http'}://${HOST}:${server.address().port}`;
    log(`Mission Control started: ${baseUrl}`);
  });
}

// Initialize and start
log('Mission Control starting...');

// Last-resort error handlers. The daemon used to die on async errors thrown
// from puppeteer-core CDP listeners (ProtocolError: Network.enable timed
// out) — those escape the per-call try/catch because they fire from a
// connection listener, not the awaited promise chain. Logging instead of
// dying keeps the rest of the surface (orders, printers, tokens) alive.
process.on('uncaughtException', (err) => {
  log(`[uncaughtException] ${err.stack || err.message || err}`);
  console.error('[uncaughtException]', err);
});
process.on('unhandledRejection', (reason) => {
  const msg = reason && (reason.stack || reason.message || String(reason));
  log(`[unhandledRejection] ${msg}`);
  console.error('[unhandledRejection]', reason);
});

// Touch the users DB so the schema exists and warn the operator if no users
// are set up yet. Everything else on the site requires a signed-in user, so
// an empty DB means the admin needs to run the bootstrap CLI.
try {
  usersDb.getDb();
  if (usersDb.countUsers() === 0) {
    log('========================================================================');
    log('AUTH BOOTSTRAP: no users exist yet. The site will reject all logins until');
    log('you create the root user:');
    log('    node scripts/create-user.js <username> --role root --name "Your Name"');
    log('========================================================================');
  }
} catch (e) {
  log(`users.db init failed: ${e.message}`);
}

if (!emailer.isConfigured()) {
  log('WARN: RESEND_API_KEY is not set — outbound emails will throw. Add it to .env to enable.');
}

// Initialize token manager before starting the server so tokens are
// ready (or refreshing) by the time the first order sync hits.
tokenManager.initialize()
  .then(() => {
    startServer();
    if (process.env.MC_ENABLE_BACKGROUND_WORKERS !== '1') {
      log('Background workers are disabled. Enable MC_ENABLE_BACKGROUND_WORKERS=1 after configuring integrations.');
      return;
    }
    // Sync inventory on startup (orders wait for manual trigger or have fresh tokens)
    setTimeout(() => {
      syncInventory().catch(e => log(`Startup inventory sync failed: ${e.message}`));
    }, 5000);
    // Auto-sync orders every 5 min across Etsy/eBay/Medusa. Skip if a sync is
    // already running so a slow upstream call can't queue up back-to-back syncs.
    setInterval(() => {
      if (orderSyncInFlight) {
        log('Auto-sync skipped: previous order sync still in flight');
        return;
      }
      syncOrders().catch(e => log(`Auto order sync failed: ${e.message}`));
    }, 5 * 60 * 1000);
    // Optional scheduled volume backup, enabled only after local configuration.
    // Schedules its own minute-resolution tick; init is a no-op past first call.
    if (process.env.MC_ENABLE_DRIVE_BACKUPS === '1') backups.init({ log, notifications });
    // Daily 03:00 SQLite + state.json backup to the same Drive folder, prefix
    // the configured backup prefix. 10-day retention.
    if (process.env.MC_ENABLE_DB_BACKUPS === '1') dbBackups.init({ log, notifications });
    // Daily 03:00 git auto-commit + push to origin/main.
    if (process.env.MC_ENABLE_GITHUB_BACKUPS === '1') githubBackups.init({ log, notifications });
    // LAN-direct printer clients (non-blocking)
    lanPrinter.initialize().catch(e => log(`LAN printer init failed: ${e.message}`));
    // Bambu Cloud MQTT status (read-only). Falls back silently if no token.
    bambuCloudStatus.initialize().catch(e => log(`Bambu cloud status init failed: ${e.message}`));
    // Persistent print-job queue. Starts the periodic worker and immediately
    // sweeps any jobs left over from a previous boot — packing slips that
    // were enqueued while the relay was down get retried as soon as we're up.
    printQueue.setLogger((...a) => log('[print-queue]', ...a));
    printQueue.setOnComplete(handlePrintQueueComplete);
    printQueue.start();
    // Tracker doesn't need lanPrinter.initialize to complete — it just hooks
    // the event emitter, which exists as soon as the module loads.
    printJobTracker.initialize({ lanPrinter, bambuCloudStatus, log });
    // Telemetry — log every printer state transition for uptime %.
    if (lanPrinter.events) {
      lanPrinter.events.on('status', (evt) => {
        try {
          const bucket = telemetry.bucketizeGcodeState(evt.gcodeState, true);
          telemetry.logPrinterState(evt.printerName, bucket, Date.now());
        } catch (e) { log(`telemetry state log failed: ${e.message}`); }
      });
      // Connection edges flip the printer in/out of 'offline' so capacity
      // accounting in the heatmap drops disconnected printers.
      lanPrinter.events.on('connection', (evt) => {
        try {
          const bucket = evt.connected
            ? telemetry.bucketizeGcodeState(evt.gcodeState, true)
            : 'offline';
          telemetry.logPrinterState(evt.printerName, bucket, Date.now());
        } catch (e) { log(`telemetry connection log failed: ${e.message}`); }
      });
      // Toast notifications for printer transitions. RUNNING → FINISH and
      // RUNNING → FAILED are the only transitions worth surfacing today;
      // PAUSE / PREPARE are operator-driven and don't need a popup.
      // FAILED is split into "cancelled" vs "failed": Bambu reports both as
      // gcode_state=FAILED, but if we sent a stop command in the last 15s
      // the operator did this on purpose — show a neutral "cancelled"
      // toast instead of an error. Toasts auto-dismiss after 30s.
      lanPrinter.events.on('status', (evt) => {
        try {
          if (evt.prevGcodeState !== 'RUNNING') return;
          const TOAST_TTL_MS = 30000;
          if (evt.gcodeState === 'FINISH') {
            notifications.emit({
              type: 'printer_job_finished',
              severity: 'success',
              title: `${evt.printerName} finished`,
              body: evt.subtaskName ? `Job: ${evt.subtaskName}` : 'Print complete.',
              context: { printerName: evt.printerName, subtaskName: evt.subtaskName },
              ttlMs: TOAST_TTL_MS,
            });
          } else if (evt.gcodeState === 'FAILED') {
            const cancelled = lanPrinter.wasRecentlyStopped(evt.printerName);
            notifications.emit({
              type: cancelled ? 'printer_job_cancelled' : 'printer_job_failed',
              severity: cancelled ? 'warning' : 'error',
              title: cancelled
                ? `${evt.printerName} print cancelled`
                : `${evt.printerName} print failed`,
              body: evt.subtaskName
                ? `Job: ${evt.subtaskName}`
                : (cancelled ? 'Print stopped by operator.' : 'Print stopped abnormally.'),
              context: { printerName: evt.printerName, subtaskName: evt.subtaskName },
              ttlMs: TOAST_TTL_MS,
            });
          }
        } catch (e) { log(`notification emit failed: ${e.message}`); }
      });
    }
    // Inbox poller — sweeps Etsy + eBay messages via the CDP browser. Starts
    // here (not at module-load) so the catalog DB schema is migrated first.
    // Skip via INBOX_POLLER=off if you need to boot without scraping.
    if (process.env.INBOX_POLLER !== 'off') {
      try {
        inboxPoller.start();
        log('Inbox poller started');
      } catch (e) {
        log(`Inbox poller start failed: ${e.message}`);
      }
    }
  })
  .catch(e => {
    log(`Token manager init failed: ${e.message} — starting server anyway`);
    startServer();
    if (process.env.MC_ENABLE_BACKGROUND_WORKERS !== '1') {
      log('Background workers are disabled. Enable MC_ENABLE_BACKGROUND_WORKERS=1 after configuring integrations.');
      return;
    }
    if (process.env.MC_ENABLE_DRIVE_BACKUPS === '1') backups.init({ log, notifications });
    if (process.env.MC_ENABLE_DB_BACKUPS === '1') dbBackups.init({ log, notifications });
    if (process.env.MC_ENABLE_GITHUB_BACKUPS === '1') githubBackups.init({ log, notifications });
    lanPrinter.initialize().catch(err => log(`LAN printer init failed: ${err.message}`));
    bambuCloudStatus.initialize().catch(err => log(`Bambu cloud status init failed: ${err.message}`));
    printQueue.setLogger((...a) => log('[print-queue]', ...a));
    printQueue.setOnComplete(handlePrintQueueComplete);
    printQueue.start();
    printJobTracker.initialize({ lanPrinter, bambuCloudStatus, log });
    // Telemetry — log every printer state transition for uptime %.
    if (lanPrinter.events) {
      lanPrinter.events.on('status', (evt) => {
        try {
          const bucket = telemetry.bucketizeGcodeState(evt.gcodeState, true);
          telemetry.logPrinterState(evt.printerName, bucket, Date.now());
        } catch (e) { log(`telemetry state log failed: ${e.message}`); }
      });
      lanPrinter.events.on('connection', (evt) => {
        try {
          const bucket = evt.connected
            ? telemetry.bucketizeGcodeState(evt.gcodeState, true)
            : 'offline';
          telemetry.logPrinterState(evt.printerName, bucket, Date.now());
        } catch (e) { log(`telemetry connection log failed: ${e.message}`); }
      });
      // Toast notifications for printer transitions. RUNNING → FINISH and
      // RUNNING → FAILED are the only transitions worth surfacing today;
      // PAUSE / PREPARE are operator-driven and don't need a popup.
      // FAILED is split into "cancelled" vs "failed": Bambu reports both as
      // gcode_state=FAILED, but if we sent a stop command in the last 15s
      // the operator did this on purpose — show a neutral "cancelled"
      // toast instead of an error. Toasts auto-dismiss after 30s.
      lanPrinter.events.on('status', (evt) => {
        try {
          if (evt.prevGcodeState !== 'RUNNING') return;
          const TOAST_TTL_MS = 30000;
          if (evt.gcodeState === 'FINISH') {
            notifications.emit({
              type: 'printer_job_finished',
              severity: 'success',
              title: `${evt.printerName} finished`,
              body: evt.subtaskName ? `Job: ${evt.subtaskName}` : 'Print complete.',
              context: { printerName: evt.printerName, subtaskName: evt.subtaskName },
              ttlMs: TOAST_TTL_MS,
            });
          } else if (evt.gcodeState === 'FAILED') {
            const cancelled = lanPrinter.wasRecentlyStopped(evt.printerName);
            notifications.emit({
              type: cancelled ? 'printer_job_cancelled' : 'printer_job_failed',
              severity: cancelled ? 'warning' : 'error',
              title: cancelled
                ? `${evt.printerName} print cancelled`
                : `${evt.printerName} print failed`,
              body: evt.subtaskName
                ? `Job: ${evt.subtaskName}`
                : (cancelled ? 'Print stopped by operator.' : 'Print stopped abnormally.'),
              context: { printerName: evt.printerName, subtaskName: evt.subtaskName },
              ttlMs: TOAST_TTL_MS,
            });
          }
        } catch (e) { log(`notification emit failed: ${e.message}`); }
      });
    }
  });

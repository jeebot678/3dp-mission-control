/**
 * Authenticated Etsy Orders-page IOSS scanner.
 *
 * Etsy does not expose its marketplace IOSS identifier through the receipts
 * API. This module attaches to the operator-managed Chrome profile on the
 * shared CDP port and reads the order-specific notice from Etsy's rendered
 * Orders page. Every result is written to the durable order ledger before a
 * public method returns.
 *
 * The scanner deliberately never logs page text, screenshots, or the tax
 * identifier. Public return values contain status metadata only.
 */

const puppeteer = require('puppeteer-core');
const orderLedger = require('./order-ledger');

const CDP_PORT = 18800;
const NAV_TIMEOUT_MS = 30000;
const ORDER_RENDER_TIMEOUT_MS = 10000;
const ETSY_ORDERS_URL = 'https://www.etsy.com/your/orders/sold';
const SCAN_SOURCE = 'etsy-orders-page';

let _browser = null;
let _page = null;
let _mutexTail = Promise.resolve();

function normalizeOrderId(value) {
  const orderId = String(value == null ? '' : value).trim();
  return /^\d+$/.test(orderId) ? orderId : null;
}

function buildEtsyOrderUrl(orderId) {
  const normalized = normalizeOrderId(orderId);
  if (!normalized) throw new Error('A numeric Etsy order ID is required');
  const url = new URL(ETSY_ORDERS_URL);
  url.searchParams.set('order_id', normalized);
  return url.toString();
}

/**
 * Normalize an IOSS candidate while enforcing the official IM + ten-digit
 * shape. Etsy normally renders it without separators, but accepting visual
 * whitespace, dots, or dashes keeps parsing resilient to line wrapping.
 */
function normalizeIossNumber(value) {
  const candidate = String(value == null ? '' : value).trim().toUpperCase();
  if (!/^IM(?:[\s.-]?\d){10}$/.test(candidate)) return null;
  const normalized = candidate.replace(/[\s.-]/g, '');
  return /^IM\d{10}$/.test(normalized) ? normalized : null;
}

function hasExactEtsyIossNoticeContext(value) {
  const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  return /^You must share Etsy['’]s IOSS number\b/i.test(text)
    && /\bwith your courier for this order\b/i.test(text);
}

/**
 * Parse only Etsy's order-specific courier instruction. Generic occurrences
 * of "IOSS", UK VAT notices, and text outside this exact notice are rejected.
 */
function parseEtsyIossNotice(value) {
  const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  if (!hasExactEtsyIossNoticeContext(text)) return null;

  const matches = text.match(/\bIM(?:[\s.-]?\d){10}\b/gi) || [];
  if (matches.length !== 1) return null;
  return normalizeIossNumber(matches[0]);
}

function isSignInUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return /(?:^|\/)(?:signin|login)(?:\/|$)/i.test(url.pathname)
      || /signin/i.test(url.hostname);
  } catch {
    return false;
  }
}

function isChallengeUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return /(?:captcha|challenge|account-security|verify)/i.test(`${url.pathname}${url.search}`);
  } catch {
    return false;
  }
}

/**
 * Pure interpretation of the narrow snapshot collected in page.evaluate.
 * A filtered Etsy page must expose exactly one embedded order and exactly one
 * rendered order row bound to the requested receipt ID. The structured euro
 * VAT flag is the required signal that an IOSS notice should be present.
 */
function interpretEtsyOrderSnapshot(snapshot, expectedOrderId) {
  const orderId = normalizeOrderId(expectedOrderId);
  if (!orderId) return { status: 'error', reason: 'invalid_order_id' };

  const state = snapshot && typeof snapshot === 'object' ? snapshot : {};
  if (state.challengeDetected || isChallengeUrl(state.url)) {
    return { status: 'auth_required', reason: 'challenge' };
  }
  // A signed-in Etsy shell can preload hidden account UI, so a password/form
  // marker alone must not override the positive body.is-signed-in marker.
  if (isSignInUrl(state.url) || !state.signedIn) {
    return { status: 'auth_required', reason: 'signed_out' };
  }

  let currentUrl;
  try { currentUrl = new URL(String(state.url || '')); }
  catch { return { status: 'error', reason: 'unexpected_page' }; }
  if (!/(^|\.)etsy\.com$/i.test(currentUrl.hostname)
      || currentUrl.pathname !== '/your/orders/sold'
      || currentUrl.searchParams.get('order_id') !== orderId) {
    return { status: 'error', reason: 'unexpected_page' };
  }

  const embeddedOrders = Array.isArray(state.embeddedOrders) ? state.embeddedOrders : [];
  if (embeddedOrders.length !== 1
      || normalizeOrderId(embeddedOrders[0]?.orderId) !== orderId) {
    return { status: 'error', reason: 'embedded_order_mismatch' };
  }

  const rows = Array.isArray(state.rows) ? state.rows : [];
  const matchingRows = rows.filter(row => {
    const ids = Array.isArray(row?.orderIds)
      ? row.orderIds.map(normalizeOrderId).filter(Boolean)
      : [];
    return ids.includes(orderId);
  });
  if (matchingRows.length !== 1) {
    return { status: 'error', reason: 'order_row_mismatch' };
  }

  const rowIds = [...new Set((matchingRows[0].orderIds || [])
    .map(normalizeOrderId)
    .filter(Boolean))];
  if (rowIds.length !== 1 || rowIds[0] !== orderId) {
    return { status: 'error', reason: 'order_row_mismatch' };
  }

  const euroSignalKnown = embeddedOrders[0].euroVatSignalKnown === true;
  if (!euroSignalKnown) {
    return { status: 'error', reason: 'euro_vat_signal_missing' };
  }
  const shouldShowEuroVatNotice = embeddedOrders[0].shouldShowEuroVatNotice === true;

  const rowNoticeTexts = Array.isArray(matchingRows[0].iossNoticeTexts)
    ? matchingRows[0].iossNoticeTexts
    : [];
  const iossNoticeTexts = rowNoticeTexts
    .filter(hasExactEtsyIossNoticeContext);
  const parsedNumbers = iossNoticeTexts
    .map(parseEtsyIossNotice)
    .filter(Boolean);

  if (!shouldShowEuroVatNotice) {
    if (iossNoticeTexts.length > 0) {
      return { status: 'error', reason: 'unexpected_ioss_notice' };
    }
    return { status: 'not_present' };
  }

  if (iossNoticeTexts.length !== 1 || parsedNumbers.length !== 1) {
    return { status: 'error', reason: 'ioss_notice_missing_or_ambiguous' };
  }

  return { status: 'present', iossNumber: parsedNumbers[0] };
}

async function applyStealth(page) {
  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });
}

async function getBrowser() {
  if (_browser && _browser.isConnected()) return _browser;

  _browser = await puppeteer.connect({
    browserURL: `http://127.0.0.1:${CDP_PORT}`,
    defaultViewport: null,
  });
  _browser.on('disconnected', () => {
    _browser = null;
    _page = null;
  });
  return _browser;
}

/**
 * This module owns one long-lived tab. It never borrows the inbox browser's
 * Etsy tab, so an Orders scan cannot navigate a support workflow away from a
 * message thread.
 */
async function getPage() {
  if (_page && !_page.isClosed()) return _page;

  const browser = await getBrowser();
  const page = await browser.newPage();
  await applyStealth(page);
  page.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);
  page.on('close', () => {
    if (_page === page) _page = null;
  });
  _page = page;
  return page;
}

function withMutex(fn) {
  const run = _mutexTail.catch(() => {}).then(fn);
  _mutexTail = run.catch(() => {});
  return run;
}

async function waitForOrderPage(page, orderId) {
  try {
    await page.waitForFunction((expectedOrderId) => {
      const route = `${location.pathname}${location.search}`;
      const authRoute = /(?:signin|login|captcha|challenge|account-security|verify)/i.test(route);
      const challenge = !!document.querySelector([
        'iframe[src*="captcha" i]',
        '[id*="captcha" i]',
        '[data-captcha]',
        'form[action*="challenge" i]',
        'input[name*="captcha" i]',
      ].join(','));
      if (authRoute || challenge) return true;

      const ordersValue = window.Etsy?.Context?.data?.initial_data
        ?.orders?.orders_search?.orders;
      const orders = Array.isArray(ordersValue)
        ? ordersValue
        : (ordersValue && typeof ordersValue === 'object' ? Object.values(ordersValue) : []);
      const hasEmbeddedOrder = orders.some(order => String(order?.order_id || '') === expectedOrderId);
      const rows = Array.from(document.querySelectorAll('.panel-body-row.has-hover-state'));
      const hasMatchingRow = rows.some(row => Array.from(row.querySelectorAll('a[href]')).some(anchor => {
        try {
          return new URL(anchor.href, location.origin).searchParams.get('order_id') === expectedOrderId;
        } catch {
          return false;
        }
      }));
      return document.body?.classList.contains('is-signed-in')
        && hasEmbeddedOrder
        && hasMatchingRow;
    }, { timeout: ORDER_RENDER_TIMEOUT_MS }, orderId);
  } catch {
    // A timeout is interpreted from the final narrow snapshot below. This
    // keeps signed-out, challenge, and markup-change failures distinguishable.
  }
}

async function takeOrderSnapshot(page) {
  return page.evaluate(() => {
    const challengeSelector = [
      'iframe[src*="captcha" i]',
      '[id*="captcha" i]',
      '[data-captcha]',
      'form[action*="challenge" i]',
      'input[name*="captcha" i]',
    ].join(',');

    const ordersValue = window.Etsy?.Context?.data?.initial_data
      ?.orders?.orders_search?.orders;
    const rawOrders = Array.isArray(ordersValue)
      ? ordersValue
      : (ordersValue && typeof ordersValue === 'object' ? Object.values(ordersValue) : []);
    const embeddedOrders = rawOrders.map(order => {
      const rawEuroSignal = order?.payment?.cost_breakdown?.should_show_vat_euro_notice;
      return {
        orderId: String(order?.order_id == null ? '' : order.order_id),
        euroVatSignalKnown: rawEuroSignal === true || rawEuroSignal === false
          || rawEuroSignal === 1 || rawEuroSignal === 0,
        shouldShowEuroVatNotice: rawEuroSignal === true || rawEuroSignal === 1,
      };
    });

    const rows = Array.from(document.querySelectorAll('.panel-body-row.has-hover-state')).map(row => {
      const orderIds = new Set();
      for (const anchor of row.querySelectorAll('a[href]')) {
        try {
          const id = new URL(anchor.href, location.origin).searchParams.get('order_id');
          if (id) orderIds.add(id);
        } catch {}
      }

      // Return only paragraphs that mention IOSS, never the page/body text.
      // The caller immediately parses, persists, and drops these references.
      const iossNoticeTexts = Array.from(row.querySelectorAll('p'))
        .map(paragraph => paragraph.textContent.replace(/\s+/g, ' ').trim())
        .filter(text => /\bIOSS\b/i.test(text));
      return { orderIds: Array.from(orderIds), iossNoticeTexts };
    });

    return {
      url: location.href,
      signedIn: !!document.body?.classList.contains('is-signed-in'),
      signInDetected: !!document.querySelector('form[action*="signin" i], input[type="password"]'),
      challengeDetected: !!document.querySelector(challengeSelector),
      embeddedOrders,
      rows,
    };
  });
}

function redactedResult(orderId, status, checkedAt, reason = null) {
  const result = {
    orderId,
    status,
    checkedAt,
    source: SCAN_SOURCE,
    persisted: true,
  };
  if (reason) result.reason = reason;
  return result;
}

function persistResult(orderId, result) {
  const checkedAt = Date.now();
  let sensitiveIossNumber = result.iossNumber || null;
  try {
    orderLedger.setEtsyIossScanResult(orderId, {
      status: result.status,
      iossNumber: sensitiveIossNumber,
      checkedAt,
      source: SCAN_SOURCE,
      error: result.reason || null,
    });
  } finally {
    sensitiveIossNumber = null;
    if (Object.prototype.hasOwnProperty.call(result, 'iossNumber')) {
      result.iossNumber = null;
      delete result.iossNumber;
    }
  }
  return redactedResult(orderId, result.status, checkedAt, result.reason || null);
}

async function scanOrderUnlocked(orderId) {
  const normalizedOrderId = normalizeOrderId(orderId);
  if (!normalizedOrderId) throw new Error('A numeric Etsy order ID is required');

  let page;
  try {
    page = await getPage();
  } catch {
    return persistResult(normalizedOrderId, { status: 'error', reason: 'browser_unreachable' });
  }

  try {
    await page.goto(buildEtsyOrderUrl(normalizedOrderId), {
      waitUntil: 'domcontentloaded',
      timeout: NAV_TIMEOUT_MS,
    });
  } catch {
    return persistResult(normalizedOrderId, { status: 'error', reason: 'navigation_failed' });
  }

  await waitForOrderPage(page, normalizedOrderId);

  let snapshot = null;
  let interpretation = null;
  try {
    snapshot = await takeOrderSnapshot(page);
    interpretation = interpretEtsyOrderSnapshot(snapshot, normalizedOrderId);
    return persistResult(normalizedOrderId, interpretation);
  } catch {
    return persistResult(normalizedOrderId, { status: 'error', reason: 'page_inspection_failed' });
  } finally {
    if (interpretation && Object.prototype.hasOwnProperty.call(interpretation, 'iossNumber')) {
      interpretation.iossNumber = null;
      delete interpretation.iossNumber;
    }
    if (snapshot) {
      for (const row of snapshot.rows || []) {
        if (Array.isArray(row.iossNoticeTexts)) {
          row.iossNoticeTexts.fill('');
          row.iossNoticeTexts.length = 0;
        }
      }
      snapshot.rows = [];
      snapshot = null;
    }
    // Drop the rendered order DOM as soon as its result has been committed;
    // the reusable tab keeps the Etsy session, not the sensitive page text.
    try {
      await page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 5000 });
    } catch {}
  }
}

async function scanOrder(orderId) {
  return withMutex(() => scanOrderUnlocked(orderId));
}

async function scanPendingOrders({ limit = 25 } = {}) {
  const numericLimit = Number.isFinite(Number(limit))
    ? Math.max(1, Math.min(100, Math.floor(Number(limit))))
    : 25;

  return withMutex(async () => {
    const pending = orderLedger.listPendingEtsyIossOrders({ limit: numericLimit });
    const results = [];
    let stoppedForAuth = false;

    for (const candidate of pending) {
      const result = await scanOrderUnlocked(candidate.orderId);
      results.push(result);
      if (result.status === 'auth_required') {
        stoppedForAuth = true;
        break;
      }
    }

    return {
      status: stoppedForAuth ? 'auth_required' : 'ok',
      requested: pending.length,
      scanned: results.length,
      stoppedForAuth,
      results,
    };
  });
}

module.exports = {
  scanOrder,
  scanPendingOrders,
  // Pure helpers are exported for focused parser/state-contract tests.
  normalizeOrderId,
  buildEtsyOrderUrl,
  normalizeIossNumber,
  hasExactEtsyIossNoticeContext,
  parseEtsyIossNotice,
  isSignInUrl,
  isChallengeUrl,
  interpretEtsyOrderSnapshot,
};

/**
 * Pirateship Sandbox
 *
 * Standalone foundation for Pirateship automation. Launches system Chrome
 * headful against a persistent profile at data/pirateship-profile/, so we
 * only have to log in once — cookies and session survive between runs.
 *
 * Not wired into server.js. Run via CLI:
 *   node pirateship-sandbox.js login     # open browser, log in manually, leave running
 *   node pirateship-sandbox.js status    # quick login check, exits
 *   node pirateship-sandbox.js explore   # walk key pages, dump UI map to data/pirateship-ui-map/
 *   node pirateship-sandbox.js open      # just open the dashboard, leave running
 */

const path = require('path');
const fs = require('fs');
const puppeteer = require('puppeteer-core');

const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const DATA_DIR = process.env.PRINTGEEK_DATA_DIR || path.join(__dirname, 'data');
const PROFILE_DIR = path.join(DATA_DIR, 'pirateship-profile');
const UI_MAP_DIR = path.join(DATA_DIR, 'pirateship-ui-map');

// Routes confirmed by walking the live dashboard on 2026-04-20.
// /orders and /shipments do NOT exist — Pirateship's 404 page is served there.
const URLS = {
  base: 'https://ship.pirateship.com',
  dashboard: 'https://ship.pirateship.com/ship',
  single: 'https://ship.pirateship.com/ship/single',
  import: 'https://ship.pirateship.com/import',
  rates: 'https://ship.pirateship.com/rates',
  scanForms: 'https://ship.pirateship.com/scan-forms',
  pickup: 'https://ship.pirateship.com/pickup',
  settings: 'https://ship.pirateship.com/settings',
  shipment: (batchId, shipmentId) =>
    `https://ship.pirateship.com/batch/${batchId}/shipment/${shipmentId}`,
};

// Pulled from pirateship-browser.js — still the canonical mapping of our
// internal package IDs to the Pirateship dropdown option text.
const PACKAGE_MAP = {
  '4x8-envelope': '4x8 (envelope)',
  '7x4x4': 'Small 7x4x4',
  '8x6x6': 'Medium - 8x6x6',
  '9x9x9': 'Large - 9x9x9',
  '16x6x6': 'Medium Long- 16x6x6',
  '24x6x6': 'Medium Extra Long - 24x6x6',
  '12x12x12': 'XL - 12x12x12',
  '18x10x8': 'XL - 18x10x8',
};

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

// Removes the two tells that give away a Puppeteer-driven Chrome:
//   1. the "Chrome is being controlled by automated test software" infobar
//      (suppressed by dropping --enable-automation from default args)
//   2. navigator.webdriver returning true (masked per-page)
async function applyStealth(page) {
  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });
}

// Attach to an already-running Chrome that exposes a CDP endpoint (the
// always-on `com.missioncontrol.cdp-browser` LaunchAgent uses port 18800 against
// this same profile). Use this when the profile is already locked by that
// browser — `launchBrowser` would fail on the SingletonLock.
async function connectBrowser({ port = 18800 } = {}) {
  const browser = await puppeteer.connect({
    browserURL: `http://127.0.0.1:${port}`,
    defaultViewport: null,
  });

  for (const p of await browser.pages()) await applyStealth(p);
  browser.on('targetcreated', async (target) => {
    try {
      const p = await target.page();
      if (p) await applyStealth(p);
    } catch {}
  });

  return browser;
}

async function launchBrowser({ headless = false } = {}) {
  ensureDir(PROFILE_DIR);
  const browser = await puppeteer.launch({
    executablePath: CHROME_PATH,
    headless,
    userDataDir: PROFILE_DIR,
    defaultViewport: null,
    // Take full ownership of shutdown — Puppeteer's built-in handlers race
    // with ours and can leave orphan Chrome processes holding the profile's
    // SingletonLock, which then blocks the next launch.
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    ignoreDefaultArgs: ['--enable-automation'],
    args: [
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-blink-features=AutomationControlled',
      '--start-maximized',
    ],
  });

  for (const p of await browser.pages()) await applyStealth(p);
  browser.on('targetcreated', async (target) => {
    try {
      const p = await target.page();
      if (p) await applyStealth(p);
    } catch {}
  });

  return browser;
}

// Best-effort shutdown: ask Chrome nicely, fall back to SIGKILL on the
// Chrome process if close() hangs, so we never leave an orphan.
async function shutdownBrowser(browser) {
  const proc = browser.process();
  try {
    await Promise.race([
      browser.close(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('close timeout')), 5000)),
    ]);
  } catch {
    if (proc && !proc.killed) {
      try { proc.kill('SIGKILL'); } catch {}
    }
  }
}

// Run fn, guaranteeing the browser is shut down on Ctrl+C, uncaught errors,
// or normal completion. Registers signal handlers with { once: true } so a
// second Ctrl+C hits Node's default handler and force-exits.
async function withBrowser(fn, { autoClose = true } = {}) {
  const browser = await launchBrowser();
  const shutdown = async (code) => {
    await shutdownBrowser(browser);
    process.exit(code);
  };
  process.once('SIGINT', () => shutdown(130));
  process.once('SIGTERM', () => shutdown(143));
  try {
    await fn(browser);
    if (autoClose) await shutdownBrowser(browser);
  } catch (e) {
    await shutdownBrowser(browser);
    throw e;
  }
}

async function isLoggedIn(page) {
  // Heuristic pulled from the existing pirateship-browser.js: the logged-out
  // landing page shows "Ahoy, Captain" / "log me in"; the dashboard does not.
  const text = await page.evaluate(() => document.body.innerText || '');
  const loggedOutMarkers = ['Ahoy, Captain', 'log me in', 'Sign In', 'Log In'];
  const hasLoggedOutMarker = loggedOutMarkers.some((m) => text.includes(m));
  const url = page.url();
  const onAuthPage = /\/(login|signin|sign-in|auth)/.test(url);
  return !hasLoggedOutMarker && !onAuthPage;
}

async function cmdLogin() {
  console.log('[sandbox] launching Chrome with profile:', PROFILE_DIR);
  await withBrowser(async (browser) => {
    const [page] = await browser.pages();
    console.log('[sandbox] navigating to Pirateship...');
    await page.goto(URLS.base, { waitUntil: 'domcontentloaded' });
    await delay(2000);

    if (await isLoggedIn(page)) {
      console.log('[sandbox] already logged in — session restored from profile.');
    } else {
      console.log('[sandbox] not logged in. Complete login in the open browser window.');
      console.log('[sandbox] your session will be saved to the profile automatically.');
      console.log('[sandbox] press Ctrl+C in this terminal when done.');
    }

    // Stay alive until SIGINT (handled by withBrowser) or the user closes the window.
    await new Promise((resolve) => browser.on('disconnected', resolve));
  }, { autoClose: false });
}

async function cmdStatus() {
  let loggedIn = false;
  await withBrowser(async (browser) => {
    const [page] = await browser.pages();
    await page.goto(URLS.base, { waitUntil: 'domcontentloaded' });
    await delay(2000);
    loggedIn = await isLoggedIn(page);
    console.log(`[sandbox] logged in: ${loggedIn}`);
    console.log(`[sandbox] current url: ${page.url()}`);
  });
  process.exit(loggedIn ? 0 : 1);
}

async function cmdOpen() {
  await withBrowser(async (browser) => {
    const [page] = await browser.pages();
    await page.goto(URLS.dashboard, { waitUntil: 'domcontentloaded' });
    console.log('[sandbox] browser open at', URLS.dashboard);
    console.log('[sandbox] press Ctrl+C to close.');
    await new Promise((resolve) => browser.on('disconnected', resolve));
  }, { autoClose: false });
}

async function cmdExplore() {
  ensureDir(UI_MAP_DIR);
  await withBrowser(async (browser) => {
    const [page] = await browser.pages();

    await page.goto(URLS.base, { waitUntil: 'domcontentloaded' });
    await delay(2000);
    if (!(await isLoggedIn(page))) {
      throw new Error('not logged in. Run: node pirateship-sandbox.js login');
    }

    const pagesToMap = [
      { name: 'dashboard', url: URLS.dashboard },
      { name: 'single', url: URLS.single },
      { name: 'import', url: URLS.import },
      { name: 'rates', url: URLS.rates },
    ];

  for (const p of pagesToMap) {
    console.log(`[sandbox] mapping ${p.name} -> ${p.url}`);
    try {
      await page.goto(p.url, { waitUntil: 'networkidle2', timeout: 45000 });
    } catch (e) {
      console.warn(`[sandbox]   navigation warning: ${e.message}`);
    }
    await delay(2500);

    const outBase = path.join(UI_MAP_DIR, p.name);
    await page.screenshot({ path: `${outBase}.png`, fullPage: true });
    const html = await page.content();
    fs.writeFileSync(`${outBase}.html`, html);

    // Quick structural summary: buttons, links, inputs with identifying text.
    const summary = await page.evaluate(() => {
      const pick = (el) => ({
        tag: el.tagName.toLowerCase(),
        text: (el.innerText || el.value || '').trim().slice(0, 80),
        id: el.id || null,
        name: el.getAttribute('name') || null,
        type: el.getAttribute('type') || null,
        placeholder: el.getAttribute('placeholder') || null,
        ariaLabel: el.getAttribute('aria-label') || null,
        testId: el.getAttribute('data-testid') || null,
      });
      const buttons = Array.from(document.querySelectorAll('button')).map(pick);
      const links = Array.from(document.querySelectorAll('a[href]'))
        .map((a) => ({ ...pick(a), href: a.getAttribute('href') }))
        .filter((l) => l.text);
      const inputs = Array.from(document.querySelectorAll('input, select, textarea')).map(pick);
      return { url: location.href, title: document.title, buttons, links, inputs };
    });
    fs.writeFileSync(`${outBase}.summary.json`, JSON.stringify(summary, null, 2));
    console.log(`[sandbox]   wrote ${outBase}.{png,html,summary.json}`);
  }

    console.log(`\n[sandbox] UI map written to ${UI_MAP_DIR}`);
  });
}

// Optional local JSON fixture for deliberately testing shipping automation.
// No order, address, phone, or stock fixture is bundled with the application.
function getTestOrder() {
  const file = process.env.PIRATESHIP_TEST_ORDER_FILE;
  if (!file) throw new Error('Set PIRATESHIP_TEST_ORDER_FILE to your own local test-order JSON before running this command.');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

async function fillSingleLabelForm(page, order) {
  const typeInto = async (selector, value) => {
    const el = await page.$(selector);
    if (!el) throw new Error(`form field missing: ${selector}`);
    await el.click({ clickCount: 3 });
    await el.type(value, { delay: 20 });
  };

  await typeInto('input[name="shipToAddress.fullName"]', order.fullName);
  await typeInto('input[name="shipToAddress.address1"]', order.address1);
  await typeInto('input[name="shipToAddress.city"]', order.city);
  await typeInto('input[name="shipToAddress.regionCode"]', order.regionCode);
  await typeInto('input[name="shipToAddress.postcode"]', order.postcode);
  if (order.email) await typeInto('input[name="shipToAddress.email"]', order.email);
  if (order.phone) await typeInto('input[name="shipToAddress.phone"]', order.phone);

  const pkgText = PACKAGE_MAP[order.packageSize];
  if (!pkgText) throw new Error(`unknown package size: ${order.packageSize}`);
  const selected = await page.evaluate((text) => {
    const select = document.querySelector('select[name="packagePreset.shipmentPresetId"]');
    if (!select) return { ok: false, error: 'select not found' };
    for (const opt of select.options) {
      if (opt.textContent.includes(text)) {
        select.value = opt.value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, value: opt.value, label: opt.textContent };
      }
    }
    return { ok: false, error: `option not found: ${text}`, available: [...select.options].map(o => o.textContent) };
  }, pkgText);
  if (!selected.ok) throw new Error(`package select failed: ${selected.error}${selected.available ? ' — available: ' + JSON.stringify(selected.available) : ''}`);
  console.log(`[buy-test] selected package: ${selected.label}`);
  await delay(500);
}

// Fills the single-label form with the given order, clicks Get Rates,
// dismisses the "Is this address complete?" modal if Pirateship shows it,
// and waits until the rate-selection page is fully rendered. Returns the
// final page URL (e.g. /batch/{id}).
async function fillAndGetRates(page, order) {
  await page.goto(URLS.single, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('input[name="shipToAddress.fullName"]', { timeout: 30000 });
  await delay(1500);

  console.log('[buy-test] filling form with fake order:', order);
  await fillSingleLabelForm(page, order);
  await page.screenshot({ path: path.join(UI_MAP_DIR, 'buy-test-1-filled.png'), fullPage: true });

  console.log('[buy-test] clicking Get Rates');
  const clicked = await page.evaluate(() => {
    const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Get Rates');
    if (!b) return false;
    b.click();
    return true;
  });
  if (!clicked) throw new Error('Get Rates button not found');
  await delay(1500);

  // Address-validation modal appears for commercial addresses without a suite.
  const dismissed = await page.evaluate(() => {
    if (!(document.body.innerText || '').includes('Is this address complete?')) return false;
    const cont = [...document.querySelectorAll('button, a')].find((x) => x.textContent.trim() === 'Continue Anyway');
    if (cont) { cont.click(); return true; }
    return false;
  });
  if (dismissed) {
    console.log('[buy-test] dismissed address validation modal (Continue Anyway)');
    await delay(1500);
  }

  try {
    await page.waitForFunction(() => {
      const t = document.body.innerText || '';
      return t.includes('Buy Label') || t.includes('Total Cost') || t.includes('Choose a Service');
    }, { timeout: 45000 });
  } catch (e) {
    await page.screenshot({ path: path.join(UI_MAP_DIR, 'buy-test-rates-timeout.png'), fullPage: true });
    const snippet = await page.evaluate(() => (document.body.innerText || '').slice(0, 500));
    throw new Error(`rates page did not load. Body snippet: ${snippet}`);
  }
  await delay(2000);
  return page.url();
}

async function cmdBuyTestDry() {
  ensureDir(UI_MAP_DIR);
  await withBrowser(async (browser) => {
    const [page] = await browser.pages();
    await page.goto(URLS.base, { waitUntil: 'domcontentloaded' });
    await delay(2000);
    if (!(await isLoggedIn(page))) throw new Error('not logged in');

    const ratesUrl = await fillAndGetRates(page, getTestOrder());

    await page.screenshot({ path: path.join(UI_MAP_DIR, 'buy-test-2-rates.png'), fullPage: true });
    fs.writeFileSync(path.join(UI_MAP_DIR, 'buy-test-2-rates.html'), await page.content());

    const structure = await page.evaluate(() => {
      const pick = (el) => ({
        tag: el.tagName.toLowerCase(),
        text: (el.innerText || el.value || '').trim().slice(0, 120),
        id: el.id || null, name: el.getAttribute('name') || null,
        type: el.getAttribute('type') || null,
        ariaLabel: el.getAttribute('aria-label') || null,
        testId: el.getAttribute('data-testid') || null,
      });
      return {
        url: location.href, title: document.title,
        bodyText: (document.body.innerText || '').slice(0, 2500),
        buttons: [...document.querySelectorAll('button')].map(pick),
        links: [...document.querySelectorAll('a[href]')].map((a) => ({ ...pick(a), href: a.getAttribute('href') })).filter((l) => l.text),
      };
    });
    fs.writeFileSync(path.join(UI_MAP_DIR, 'buy-test-2-rates.structure.json'), JSON.stringify(structure, null, 2));
    console.log(`[buy-test] rates page url: ${ratesUrl}`);
    console.log('[buy-test] DRY RUN — no purchase made.');
  });
}

async function cmdBuyTest() {
  ensureDir(UI_MAP_DIR);
  await withBrowser(async (browser) => {
    const [page] = await browser.pages();
    await page.goto(URLS.base, { waitUntil: 'domcontentloaded' });
    await delay(2000);
    if (!(await isLoggedIn(page))) throw new Error('not logged in');

    const ratesUrl = await fillAndGetRates(page, getTestOrder());
    await page.screenshot({ path: path.join(UI_MAP_DIR, 'buy-test-2-rates.png'), fullPage: true });

    const summary = await page.evaluate(() => {
      const text = document.body.innerText || '';
      const totalMatch = text.match(/Total Cost\s*\$?(\d+\.\d{2})/);
      const serviceMatch = text.match(/(Ground Advantage|Priority Mail[^\n]*|UPS[^\n]*)/);
      return {
        total: totalMatch ? `$${totalMatch[1]}` : 'unknown',
        service: serviceMatch ? serviceMatch[1].trim() : 'unknown',
      };
    });
    console.log(`[buy-test] pre-purchase: service=${summary.service}, total=${summary.total}, batch=${ratesUrl}`);
    console.log('[buy-test] clicking Buy Label...');

    const buyClicked = await page.evaluate(() => {
      const btns = [...document.querySelectorAll('button')].filter((b) => b.textContent.trim() === 'Buy Label');
      if (btns.length !== 1) return { ok: false, count: btns.length };
      btns[0].click();
      return { ok: true };
    });
    if (!buyClicked.ok) throw new Error(`expected exactly 1 Buy Label button, found ${buyClicked.count}`);

    // Wait for the purchase to complete. Pirateship shows a processing state
    // then either a success view ("Your label") or navigates to the shipment
    // detail page (/batch/{id}/shipment/{id}).
    let outcome = null;
    try {
      await page.waitForFunction(() => {
        const t = document.body.innerText || '';
        const urlOk = /\/batch\/\d+\/shipment\/\d+/.test(location.href);
        const contentOk = t.includes('Print Label') || t.includes('Your label') || t.includes('Reprint Label') || /tracking/i.test(t);
        return urlOk || contentOk;
      }, { timeout: 60000 });
      outcome = 'ok';
    } catch (e) {
      outcome = 'timeout';
    }
    await delay(2000);

    await page.screenshot({ path: path.join(UI_MAP_DIR, 'buy-test-3-confirmation.png'), fullPage: true });
    fs.writeFileSync(path.join(UI_MAP_DIR, 'buy-test-3-confirmation.html'), await page.content());

    const result = await page.evaluate(() => {
      const text = document.body.innerText || '';
      // USPS tracking numbers for Ground Advantage are 22 digits starting with 9.
      const tracking = text.match(/\b9\d{21}\b/);
      return {
        url: location.href,
        title: document.title,
        trackingNumber: tracking ? tracking[0] : null,
        bodyExcerpt: text.slice(0, 1200),
      };
    });
    console.log(`[buy-test] outcome: ${outcome}`);
    console.log(`[buy-test] final url: ${result.url}`);
    console.log(`[buy-test] tracking number: ${result.trackingNumber || '(not found in page text)'}`);
    console.log(`[buy-test] confirmation screenshot + html written to ${UI_MAP_DIR}`);
    if (outcome === 'timeout') {
      console.log('[buy-test] ⚠ purchase may or may not have completed — inspect confirmation screenshot.');
    }
  });
}

// Hardcoded for now — the test label purchased in cmdBuyTest lives here.
// Takes a CLI override as the 3rd argv so we can aim at other batches later.
const TEST_BATCH_URL = process.env.PIRATESHIP_TEST_BATCH_URL || '';

function batchUrlFromArgv() {
  return process.argv[3] || TEST_BATCH_URL;
}

// Listens across the whole browser for any response that looks like the
// Pirateship label download (URL ends in label.pdf). Resolves with
// { url } — we only need the URL, since the initial request with /force/0/
// returns the HTML viewer wrapper, not the PDF. Caller re-fetches with
// /force/1/ to get actual PDF bytes.
function waitForLabelUrl(browser, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, val) => { if (!settled) { settled = true; fn(val); } };
    const t = setTimeout(() => finish(reject, new Error('no label URL observed within timeout')), timeoutMs);

    const attach = (page) => {
      page.on('response', (response) => {
        const url = response.url();
        if (/\/label\.pdf(\?|$)/i.test(url)) {
          clearTimeout(t);
          finish(resolve, { url });
        }
      });
    };

    browser.pages().then((pages) => pages.forEach(attach));
    browser.on('targetcreated', async (target) => {
      try {
        const p = await target.page();
        if (p) attach(p);
      } catch {}
    });
  });
}

async function cmdVerifyLabel() {
  ensureDir(UI_MAP_DIR);
  const batchUrl = batchUrlFromArgv();
  await withBrowser(async (browser) => {
    const [page] = await browser.pages();
    await page.goto(URLS.base, { waitUntil: 'domcontentloaded' });
    await delay(2000);
    if (!(await isLoggedIn(page))) throw new Error('not logged in');

    console.log(`[verify] navigating to shipment: ${batchUrl}`);
    await page.goto(batchUrl, { waitUntil: 'domcontentloaded' });
    // Pirateship flips "Print Label" → "Reprint Label" once the label has been
    // generated at least once, so accept either.
    await page.waitForFunction(() => {
      const t = document.body.innerText || '';
      return t.includes('Print Label') || t.includes('Reprint Label');
    }, { timeout: 30000 });
    await delay(1500);

    const labelUrlPromise = waitForLabelUrl(browser, 30000);

    console.log('[verify] clicking (Re)print Label (capturing download URL)...');
    const clicked = await page.evaluate(() => {
      const b = [...document.querySelectorAll('button')].find((x) => {
        const t = x.textContent.trim();
        return t === 'Print Label' || t === 'Reprint Label';
      });
      if (!b) return false;
      b.click();
      return true;
    });
    if (!clicked) throw new Error('Print/Reprint Label button not found');

    const { url: viewerUrl } = await labelUrlPromise;
    // Pirateship's /force/0/ serves the HTML viewer wrapper; /force/1/ returns
    // the raw PDF. Swap and fetch inside the page so session cookies ride along.
    const pdfUrl = viewerUrl.replace('/force/0/', '/force/1/');
    console.log(`[verify] viewer url: ${viewerUrl}`);
    console.log(`[verify] fetching force=1 variant for raw PDF...`);

    const pdfBytes = await page.evaluate(async (url) => {
      const r = await fetch(url, { credentials: 'include' });
      if (!r.ok) throw new Error(`fetch failed: ${r.status} ${r.statusText}`);
      const buf = await r.arrayBuffer();
      return Array.from(new Uint8Array(buf));
    }, pdfUrl);

    const buffer = Buffer.from(pdfBytes);
    const magic = buffer.slice(0, 5).toString('ascii');
    if (magic !== '%PDF-') {
      throw new Error(`response at ${pdfUrl} is not a PDF (magic bytes: ${JSON.stringify(magic)})`);
    }

    const outPath = path.join(UI_MAP_DIR, 'test-label.pdf');
    fs.writeFileSync(outPath, buffer);
    console.log(`[verify] ✓ label PDF captured (${buffer.length} bytes, magic %PDF-)`);
    console.log(`[verify] saved to: ${outPath}`);
    console.log('[verify] no physical print triggered — just fetched the PDF bytes.');
  });
}

async function cmdRefundLabel() {
  const batchUrl = batchUrlFromArgv();
  ensureDir(UI_MAP_DIR);
  await withBrowser(async (browser) => {
    const [page] = await browser.pages();
    await page.goto(URLS.base, { waitUntil: 'domcontentloaded' });
    await delay(2000);
    if (!(await isLoggedIn(page))) throw new Error('not logged in');

    console.log(`[refund] navigating to shipment: ${batchUrl}`);
    await page.goto(batchUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => (document.body.innerText || '').includes('Refund Label'), { timeout: 30000 });
    await delay(1500);

    await page.screenshot({ path: path.join(UI_MAP_DIR, 'refund-1-before.png'), fullPage: true });

    console.log('[refund] clicking Refund Label...');
    const clicked = await page.evaluate(() => {
      const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Refund Label');
      if (!b) return false;
      b.click();
      return true;
    });
    if (!clicked) throw new Error('Refund Label button not found');

    // Wait for a confirmation modal to actually open — Pirateship pre-renders
    // hidden Cancel/Continue buttons on the page, so we need to detect the
    // modal going visible rather than just the buttons existing.
    await page.waitForFunction(() => {
      const txt = document.body.innerText || '';
      return /refund/i.test(txt) && (txt.includes('Are you sure') || txt.includes('refund this') || /refund label\?/i.test(txt));
    }, { timeout: 15000 }).catch(() => null);
    await delay(1500);

    await page.screenshot({ path: path.join(UI_MAP_DIR, 'refund-2-modal.png'), fullPage: true });

    // Click Continue in the visible modal. Multiple Continue buttons may
    // exist in the DOM; target the one currently visible and inside a modal
    // that mentions refund.
    console.log('[refund] confirming (Continue in modal)...');
    const confirmed = await page.evaluate(() => {
      const isVisible = (el) => {
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
      };
      const modals = [...document.querySelectorAll('.modal, [role="dialog"], [class*="modal"]')].filter(isVisible);
      for (const m of modals) {
        if (!/refund/i.test(m.innerText || '')) continue;
        const btn = [...m.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Continue' && isVisible(b));
        if (btn) { btn.click(); return { via: 'modal' }; }
      }
      // Fallback: any visible Continue button on the page when text mentions refund.
      if (/refund/i.test(document.body.innerText || '')) {
        const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Continue' && isVisible(b));
        if (btn) { btn.click(); return { via: 'fallback' }; }
      }
      return null;
    });
    if (!confirmed) throw new Error('Continue button in refund modal not found');
    console.log(`[refund] clicked Continue (${confirmed.via})`);

    // Wait for refund success — the UI typically shows "Refunded" or the
    // Refund Label button disappears.
    let outcome = 'timeout';
    try {
      await page.waitForFunction(() => {
        const t = document.body.innerText || '';
        const refunded = /refunded/i.test(t) || /refund (pending|complete|requested)/i.test(t);
        const noLongerRefundable = !(t.includes('Refund Label'));
        return refunded || noLongerRefundable;
      }, { timeout: 30000 });
      outcome = 'ok';
    } catch {}

    await delay(1500);
    await page.screenshot({ path: path.join(UI_MAP_DIR, 'refund-3-after.png'), fullPage: true });

    const state = await page.evaluate(() => {
      const t = document.body.innerText || '';
      const refundMatch = t.match(/Refund[^\n]{0,80}/i);
      return {
        url: location.href,
        refundSnippet: refundMatch ? refundMatch[0] : null,
        stillHasRefundButton: t.includes('Refund Label'),
      };
    });
    console.log(`[refund] outcome: ${outcome}`);
    console.log(`[refund] state:`, state);
    console.log(`[refund] screenshots: refund-1-before.png, refund-2-modal.png, refund-3-after.png`);
  });
}

async function main() {
  const cmd = process.argv[2];
  const commands = { login: cmdLogin, status: cmdStatus, explore: cmdExplore, open: cmdOpen, 'buy-test-dry': cmdBuyTestDry, 'buy-test': cmdBuyTest, 'verify-label': cmdVerifyLabel, 'refund-label': cmdRefundLabel };
  const fn = commands[cmd];
  if (!fn) {
    console.log('Usage: node pirateship-sandbox.js <login|status|explore|open|buy-test-dry|buy-test|verify-label|refund-label> [batch-url]');
    process.exit(cmd ? 1 : 0);
  }
  try {
    await fn();
  } catch (e) {
    console.error('[sandbox] error:', e);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  launchBrowser,
  connectBrowser,
  isLoggedIn,
  URLS,
  PACKAGE_MAP,
  PROFILE_DIR,
};

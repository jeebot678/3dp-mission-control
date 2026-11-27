/**
 * Packing slip → PDF → PrintPi (Brother HL).
 *
 * Renders the packing-slip HTML through the existing Chrome at CDP_PORT 18800
 * (already used by pirateship-browser.js — keeps us on a single browser
 * instance) and POSTs the PDF to the Brother @ PrintPi relay.
 *
 * Callers gate this with order.packingSlipPrintedAt: stamp the timestamp
 * BEFORE calling printPackingSlipForOrders so concurrent triggers can't
 * double-print on the rare race where two requests land simultaneously.
 */

const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer-core');
const packingSlip = require('./packing-slip');
const printQueue = require('./print-queue');

const CDP_PORT = 18800;
let logFn = (...a) => console.log('[packing-slip-printer]', ...a);
function setLogger(fn) { if (typeof fn === 'function') logFn = fn; }

// Logo embed: puppeteer renders via setContent(), so the page's base URL is
// about:blank and `<img src="/PropsMenu_Logo.png">` resolves to nothing —
// the onerror handler hides the broken img and the slip prints with no logo.
// Read the file once and inline it as a data URL so the bytes ship with the
// HTML and never need to be fetched. ~88KB → ~117KB base64; negligible per
// print, and we cache so it's only read on the first slip after boot.
const LOGO_FILE = path.join(__dirname, 'public', 'PropsMenu_Logo.png');
let cachedLogoDataUrl = null;
function getLogoDataUrl() {
  if (cachedLogoDataUrl !== null) return cachedLogoDataUrl;
  try {
    const bytes = fs.readFileSync(LOGO_FILE);
    cachedLogoDataUrl = `data:image/png;base64,${bytes.toString('base64')}`;
  } catch (e) {
    logFn(`logo read failed (${e.message}); slip will render without it`);
    cachedLogoDataUrl = '';
  }
  return cachedLogoDataUrl;
}

// Shared HTML preparation for both the print path and the ?format=pdf preview
// path. Keeps both paths byte-identical so the preview faithfully shows what
// will land on the Brother.
function prepareSlipHtml(orders) {
  let html = packingSlip.renderPackingSlipsHtml(orders, { autoPrint: false })
    // Strip the screen-only toolbar; the CSS hides it under @media print
    // already but removing it from the DOM is defense-in-depth in case a
    // future PDF backend ignores @media rules.
    .replace(/<div class="preview-toolbar">[\s\S]*?<\/div>/, '');
  const dataUrl = getLogoDataUrl();
  if (dataUrl) {
    html = html.replace(/src="\/PropsMenu_Logo\.png"/g, `src="${dataUrl}"`);
  }
  return html;
}

// PDF page margin is 0 — content margin comes from .sheet's internal padding
// in packing-slip.js so the inner whitespace matches the screen preview.
// (Earlier code had .sheet { padding: 0 } in @media print which sat the
// logo + headers right on the Brother's unprintable hardware edge.)
async function renderHtmlToPdf(html) {
  const browser = await puppeteer.connect({
    browserURL: `http://127.0.0.1:${CDP_PORT}`,
    defaultViewport: null,
  });
  let page;
  try {
    page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'networkidle0', timeout: 15000 });
    // puppeteer-core ≥22 returns a Uint8Array from page.pdf(); printpi-client's
    // Buffer.isBuffer() guard rejects that, so wrap once at the boundary.
    const pdf = await page.pdf({
      format: 'Letter',
      printBackground: true,
      margin: { top: '0', right: '0', bottom: '0', left: '0' },
    });
    return Buffer.isBuffer(pdf) ? pdf : Buffer.from(pdf);
  } finally {
    if (page) try { await page.close(); } catch {}
    try { browser.disconnect(); } catch {}
  }
}

async function printPackingSlipForOrders(orders) {
  if (!Array.isArray(orders) || orders.length === 0) return null;
  const pdf = await renderHtmlToPdf(prepareSlipHtml(orders));
  // Persist the bytes via the queue and return immediately. The queue worker
  // owns retries — if the relay is down the job stays on disk and prints when
  // the relay comes back. Callers should NOT treat this as "printed already";
  // it's "queued and will print as soon as the relay accepts it." The
  // completion hook server.js wires up reads metadata.orderIds to stamp
  // packingSlipCompletedAt once CUPS confirms a successful print.
  const orderIds = orders.map(o => o.id || o.orderId).filter(Boolean);
  const label = 'packing-slip ' + orderIds.join(',');
  const jobId = printQueue.enqueue({
    printer: 'brother',
    pdfBuffer: pdf,
    label,
    metadata: { kind: 'packing-slip', orderIds },
  });
  logFn(`Queued slip(s) for ${orders.length} order(s) on Brother (${pdf.length} bytes, job ${jobId})`);
  return { bytes: pdf.length, count: orders.length, jobId };
}

// Render orders to PDF without printing. Used by the /api/packing-slips
// preview route when ?format=pdf is set so operators can see exactly what
// would land on the Brother before sending paper.
async function renderOrdersToPdf(orders) {
  if (!Array.isArray(orders) || orders.length === 0) return null;
  return renderHtmlToPdf(prepareSlipHtml(orders));
}

module.exports = { printPackingSlipForOrders, renderOrdersToPdf, setLogger };

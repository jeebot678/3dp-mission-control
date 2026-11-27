/**
 * Strip third-party branding from domestic USPS shipping labels and stamp
 * our logos in its place. Two overlay zones, both verified against a 4x6
 * USPS Ground Advantage label:
 *
 *   - Bottom strip (0..46 on y) — the "PirateShip.com / Make shipping fun"
 *     line and Pirateship's QR. Replaced with the example.com wordmark
 *     (PorpsMenu_Website.png), white-text-flipped-to-black at load time so
 *     it reads on a white label.
 *   - Top-right corner — the EasyPost wordmark + icon. Replaced with the
 *     packing-slip logo (PropsMenu_Logo.png).
 *
 * Eligibility is intentionally narrow — anything outside the verified shape
 * (page count, page size, carrier, destination) passes through unchanged so
 * we never risk corrupting a label we don't understand. Every applied or
 * skipped decision is logged with the tracking number so a Pirateship
 * layout change is easy to spot in the field.
 */

const fs = require('fs');
const path = require('path');
const { PDFDocument, rgb, degrees } = require('pdf-lib');
const { PNG } = require('pngjs');

const LOGO_BOTTOM_LEFT = process.env.SHIPPING_LABEL_BOTTOM_LOGO || '';
const LOGO_TOP_RIGHT = process.env.SHIPPING_LABEL_CORNER_LOGO || '';

// PorpsMenu_Website.png ships as white text + orange swoosh on transparent —
// designed for a dark website background. On a white shipping label the text
// vanishes, so we preprocess it once at module load:
//   - Pixels that are near-white (and grayscale) get flipped to black so the
//     wordmark reads on a white label.
//   - Colored pixels (the orange accent) are preserved as-is.
//   - Transparent pixels stay transparent.
//   - Output is cropped to the bounding box of non-transparent pixels so the
//     logo fills the strip without big surrounding margins.
//
// `flipWhiteToBlack` distinguishes "white-ish" via desaturation (max-min <
// SATURATION_TOL) so faintly-tinted antialiasing pixels around the orange
// edge don't get flipped and create a black halo. Threshold values were
// tuned against this specific logo; adjust if a future logo regresses.
const NEAR_WHITE_LUMA = 200;
const SATURATION_TOL = 30;

function flipWhiteToBlack(png) {
  const data = png.data;
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3];
    if (a === 0) continue;
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    if (maxC - minC > SATURATION_TOL) continue;
    if ((r + g + b) / 3 < NEAR_WHITE_LUMA) continue;
    data[i] = 0;
    data[i + 1] = 0;
    data[i + 2] = 0;
  }
}

function autoCrop(png) {
  const { width, height, data } = png;
  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const a = data[(y * width + x) * 4 + 3];
      if (a === 0) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < 0) return png;
  const cw = maxX - minX + 1;
  const ch = maxY - minY + 1;
  const out = new PNG({ width: cw, height: ch });
  for (let y = 0; y < ch; y++) {
    const srcRow = (minY + y) * width;
    const dstRow = y * cw;
    for (let x = 0; x < cw; x++) {
      const si = (srcRow + minX + x) * 4;
      const di = (dstRow + x) * 4;
      out.data[di]     = data[si];
      out.data[di + 1] = data[si + 1];
      out.data[di + 2] = data[si + 2];
      out.data[di + 3] = data[si + 3];
    }
  }
  return out;
}

let cachedBottomLogo = null;
function bottomLogoBytes() {
  if (cachedBottomLogo) return cachedBottomLogo;
  const raw = fs.readFileSync(LOGO_BOTTOM_LEFT);
  const png = PNG.sync.read(raw);
  flipWhiteToBlack(png);
  const cropped = autoCrop(png);
  cachedBottomLogo = PNG.sync.write(cropped);
  return cachedBottomLogo;
}

// Top-right logo (PropsMenu_Logo.png) is already dark-on-transparent — used
// as-is on packing slips. No preprocessing needed.
let cachedTopRightLogo = null;
function topRightLogoBytes() {
  if (cachedTopRightLogo) return cachedTopRightLogo;
  cachedTopRightLogo = fs.readFileSync(LOGO_TOP_RIGHT);
  return cachedTopRightLogo;
}

// 4x6 thermal label = 288 x 432 pts. Pirateship serves all 4x6 labels at
// exactly this size; anything else is an unfamiliar layout we shouldn't
// touch.
const EXPECTED_W = 288;
const EXPECTED_H = 432;
const PAGE_SIZE_TOL = 0.5;

// Bottom strip — Pirateship branding zone. y=0..46 sits below the divider
// line above the tracking barcode.
const BOTTOM = { x: 0, y: 0, width: EXPECTED_W, height: 46, padding: 6, align: 'center' };

// Top-right zone — EasyPost icon + wordmark.
//
// On domestic labels: top-right corner of an upright 4x6, no rotation.
//   - Data-matrix barcode in the same column starts at PDF y≈406, so y=410
//     is the safe lower edge.
//
// On intl labels: Pirateship rotates the whole shipping label 90° CCW
// inside the page to fit a CN22 customs form alongside. The EasyPost mark
// ends up as a vertical strip on the LEFT EDGE of the page, reading
// sideways. Coordinates were calibrated once via tesseract OCR on the
// reference Oliver intl PDF (image 001 = easypost wordmark, plus the
// hexagon icon below it). Logo gets rotated 90° to match the surrounding
// rotated content, so the package reads consistently when turned.
const TOP_RIGHT_DOMESTIC = { x: 200, y: 410, width: 86, height: 22, padding: 1, align: 'right' };
const TOP_RIGHT_INTL     = { x: 10,  y: 352, width: 20, height: 75, padding: 2, align: 'center', rotate: 90 };


// Two eligibility tiers:
//   - top-right (EasyPost replacement): all USPS labels. The corner block
//     sits in the same page coordinates on intl labels even though the rest
//     of the label is laid out 90° rotated alongside a customs form.
//   - bottom (PirateShip strip → example.com): domestic USPS only. On
//     intl labels the bottom half of the page is the CN22 customs form, so
//     the bottom strip overlay would draw on top of required postal data.
function isUSPS(order) {
  return String(order?.carrier || '').toUpperCase() === 'USPS';
}
function isDomestic(order) {
  return String(order?.shippingAddress?.country || 'US').toUpperCase() === 'US';
}

/**
 * @returns { buffer, modified: bool, applied: string[], reason?: string }
 *   `buffer` is always safe to use — original on skip, rewritten on apply.
 *   `applied` lists the regions that got stamped (subset of ['top-right', 'bottom']).
 */
async function rebrandIfEligible(pdfBuffer, order) {
  if (!LOGO_BOTTOM_LEFT || !LOGO_TOP_RIGHT) return { buffer: pdfBuffer, modified: false, applied: [], reason: 'custom-branding-not-configured' };
  if (!isUSPS(order)) {
    return { buffer: pdfBuffer, modified: false, applied: [], reason: `carrier=${String(order?.carrier || 'unknown').toUpperCase()}` };
  }

  let doc;
  try {
    doc = await PDFDocument.load(pdfBuffer);
  } catch (e) {
    return { buffer: pdfBuffer, modified: false, applied: [], reason: `pdf-parse: ${e.message}` };
  }
  if (doc.getPageCount() !== 1) {
    return { buffer: pdfBuffer, modified: false, applied: [], reason: `page-count=${doc.getPageCount()}` };
  }
  const page = doc.getPage(0);
  const { width, height } = page.getSize();
  if (Math.abs(width - EXPECTED_W) > PAGE_SIZE_TOL || Math.abs(height - EXPECTED_H) > PAGE_SIZE_TOL) {
    return { buffer: pdfBuffer, modified: false, applied: [], reason: `page-size=${width.toFixed(1)}x${height.toFixed(1)}` };
  }

  const applied = [];
  if (isDomestic(order)) {
    await stampOverlay(doc, page, TOP_RIGHT_DOMESTIC, topRightLogoBytes());
    applied.push('top-right');
    await stampOverlay(doc, page, BOTTOM, bottomLogoBytes());
    applied.push('bottom');
  } else {
    // Intl: only the EasyPost mark gets replaced. Bottom strip on intl is
    // the CN22 customs declaration, not Pirateship branding.
    await stampOverlay(doc, page, TOP_RIGHT_INTL, topRightLogoBytes());
    applied.push('top-right-intl');
  }

  const out = await doc.save();
  return { buffer: Buffer.from(out), modified: true, applied };
}

// White-out a region and stamp `logoBytes` (a PNG buffer) into it, scaled
// to fit with `region.padding` on every side. `region.align` controls
// horizontal placement: 'left' / 'right' / 'center'. `region.rotate`, when
// 90, draws the logo rotated 90° CCW so it reads sideways — used for the
// intl layout where surrounding label content is also rotated.
async function stampOverlay(doc, page, region, logoBytes) {
  page.drawRectangle({
    x: region.x, y: region.y,
    width: region.width, height: region.height,
    color: rgb(1, 1, 1),
  });
  const logo = await doc.embedPng(logoBytes);
  const aspect = logo.width / logo.height;

  if (region.rotate === 90) {
    // After 90° CCW rotation, logo's natural width becomes vertical extent
    // and natural height becomes horizontal extent. Fit pre-rotation
    // dimensions so the post-rotation result lands inside the padded region.
    const maxPostW = region.width  - region.padding * 2;   // horizontal target
    const maxPostH = region.height - region.padding * 2;   // vertical target
    // pre.height = post.width, pre.width = post.height
    let preH = maxPostW;
    let preW = preH * aspect;
    if (preW > maxPostH) {
      preW = maxPostH;
      preH = preW / aspect;
    }
    // pdf-lib rotates around the bottom-left of the pre-rotation image.
    // After 90° CCW, that point stays put; image extends UP (+preW in y)
    // and LEFT (-preH in x). To place the rotated rectangle centered
    // inside the region:
    const postW = preH;
    const postH = preW;
    const postLeft   = region.x + (region.width  - postW) / 2;
    const postBottom = region.y + (region.height - postH) / 2;
    // Image's pre-rotation bottom-left needs to be at (postLeft + postW, postBottom).
    page.drawImage(logo, {
      x: postLeft + postW,
      y: postBottom,
      width: preW,
      height: preH,
      rotate: degrees(90),
    });
    return;
  }

  const maxH = region.height - region.padding * 2;
  const maxW = region.width  - region.padding * 2;
  let drawW = maxH * aspect;
  let drawH = maxH;
  if (drawW > maxW) {
    drawW = maxW;
    drawH = drawW / aspect;
  }
  let drawX;
  if (region.align === 'right') {
    drawX = region.x + region.width - region.padding - drawW;
  } else if (region.align === 'center') {
    drawX = region.x + (region.width - drawW) / 2;
  } else {
    drawX = region.x + region.padding;
  }
  const drawY = region.y + (region.height - drawH) / 2;
  page.drawImage(logo, { x: drawX, y: drawY, width: drawW, height: drawH });
}

module.exports = { rebrandIfEligible };

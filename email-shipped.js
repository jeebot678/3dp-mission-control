/**
 * "Your order has shipped" email template.
 *
 * Pure renderer — returns { subject, html, text } from a small struct.
 * Caller is responsible for actually sending via emailer.send().
 *
 *   const { renderShippedEmail, trackingUrlFor } = require('./email-shipped');
 *
 * Styling mirrors the order-confirmation subscriber in the Medusa backend
 * (the storefront order-confirmation email template) so all
 * customer-facing transactional emails share one visual language: same
 * orange-bordered card, same logo, same item-row layout, same footer.
 *
 * Mirrors the carrier-detection regex from pirateship-browser.js
 * (_trackingUrlFor) so UPS labels link to ups.com and USPS labels link to
 * tools.usps.com — single source of truth for tracking URLs would be nice
 * eventually, but the duplication is two short regexes.
 */

const STORE_PUBLIC_URL = (process.env.STORE_PUBLIC_URL || 'http://localhost:3001').replace(/\/+$/, '');
const LOGO_URL = `${STORE_PUBLIC_URL}/logos/logo-stacked-dark.png`;
const SUPPORT_EMAIL = process.env.SUPPORT_EMAIL || '';
const BRAND_ORANGE = '#f05822';
const FONT_STACK = "'Helvetica Neue',Helvetica,Arial,sans-serif";

/**
 * Customer-facing display-id mask. Must stay in lockstep with the storefront's
 * util/mask-order-id and the Medusa backend's lib/mask-order-id — otherwise
 * the id printed in shipping emails will disagree with the id in the
 * customer's account dashboard.
 */
function maskOrderId(displayId) {
  const rawId = Number(displayId ?? 0);
  const prefix = ((rawId * 6271 + 100000) % 900000) + 100000;
  return `${prefix}${rawId}`;
}

/**
 * Carrier name + public tracking URL for a tracking number. Matches the
 * same heuristics Pirateship/Medusa fulfillment uses:
 *   • 1Z…           → UPS
 *   • XX#########XX → USPS international
 *   • everything else (incl. 20–22 digit USPS domestic) → USPS
 */
function trackingUrlFor(trackingNumber) {
  if (!trackingNumber) return { carrier: null, url: null };
  const tn = String(trackingNumber).trim();
  if (/^1Z/i.test(tn)) {
    return { carrier: 'UPS', url: `https://www.ups.com/track?tracknum=${encodeURIComponent(tn)}` };
  }
  if (/^[A-Z]{2}\d{9}[A-Z]{2}$/.test(tn)) {
    return { carrier: 'USPS', url: `https://tools.usps.com/go/TrackConfirmAction?tLabels=${encodeURIComponent(tn)}` };
  }
  return { carrier: 'USPS', url: `https://tools.usps.com/go/TrackConfirmAction?tLabels=${encodeURIComponent(tn)}` };
}

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function formatDate(dateInput) {
  if (!dateInput) return '';
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
}

function renderShippingLine(addr) {
  if (!addr) return '';
  const lines = [
    addr.name || [addr.first_name, addr.last_name].filter(Boolean).join(' ').trim(),
    [addr.line1 || addr.address_1, addr.line2 || addr.address_2].filter(Boolean).join(', '),
    [addr.city, [addr.state || addr.province, addr.zip || addr.postal_code].filter(Boolean).join(' ')]
      .filter(Boolean).join(', '),
    (addr.country || addr.country_code || '').toUpperCase(),
  ].filter(Boolean).map(escapeHtml);
  return lines.join('<br>');
}

/**
 * Build the shipped-notification email.
 *
 * @param {object} opts
 *   customerName       — first name (or full name) — header greeting.
 *   displayOrderNumber — Medusa display_id (numeric). Gets run through the
 *                        same mask the confirmation email uses.
 *   internalOrderId    — Medusa internal `order_01…` id used to build the
 *                        /account/orders/{id} link on the storefront.
 *   trackingNumber     — required. Renders the tracking link from it.
 *   carrier            — optional override (auto-detected by default).
 *   trackingUrl        — optional override (auto-built by default).
 *   shippedAt          — date/string for the shipped-on line. Defaults to now.
 *   items              — array of { title, variant_title|variant, thumbnail,
 *                        quantity }. Each item renders a row with the real
 *                        product thumbnail and variant subtitle.
 *   shippingAddress    — unified { name, line1, line2, city, state, zip,
 *                        country } shape (state.json convention) or Medusa-
 *                        native { first_name, address_1, … }.
 */
function renderShippedEmail(opts = {}) {
  const {
    customerName,
    displayOrderNumber,
    internalOrderId,
    trackingNumber,
    items = [],
    shippingAddress = null,
    shippedAt = new Date(),
  } = opts;

  if (!trackingNumber) {
    throw new Error('renderShippedEmail: trackingNumber is required');
  }

  const detected = trackingUrlFor(trackingNumber);
  const carrier = opts.carrier || detected.carrier || 'Carrier';
  const trackingUrl = opts.trackingUrl || detected.url;

  const maskedId = displayOrderNumber != null ? maskOrderId(displayOrderNumber) : null;
  const orderUrl = internalOrderId
    ? `${STORE_PUBLIC_URL}/account/orders/${encodeURIComponent(internalOrderId)}`
    : null;
  const dateLabel = formatDate(shippedAt);
  const greetingName = customerName ? `, ${escapeHtml(customerName)}` : '';

  const subject = maskedId
    ? `Order #${maskedId} has shipped`
    : 'Your order has shipped';

  // Items table (mirrors the confirmation email's row shape: 56px thumbnail,
  // title + variant subtitle, quantity. No price column — this is shipping
  // confirmation, not payment confirmation.)
  const itemsHtml = (items || []).map((item) => {
    const quantity = typeof item.quantity === 'number' ? item.quantity : 0;
    const thumb = item.thumbnail
      ? `<img src="${escapeHtml(item.thumbnail)}" alt="${escapeHtml(item.title || '')}" width="56" height="56" style="width:56px;height:56px;object-fit:cover;border-radius:6px;display:block;">`
      : `<div style="width:56px;height:56px;background:#f3f3f3;border-radius:6px;"></div>`;
    const title = item.product_title || item.title || '';
    const variantSource = item.variant_title
      || (Array.isArray(item.variations) && item.variations.length ? item.variations.join(' · ') : null);
    const variant = variantSource && variantSource !== 'Default Title'
      ? `<div style="font-size:13px;color:#888;margin-top:2px;">${escapeHtml(variantSource)}</div>`
      : '';
    return `
      <tr style="border-bottom:1px solid #f0f0f0;">
        <td style="padding:12px 8px 12px 0;width:64px;vertical-align:top;">${thumb}</td>
        <td style="padding:12px 8px;vertical-align:top;">
          <div style="font-size:14px;font-weight:600;color:#111;">${escapeHtml(title)}</div>
          ${variant}
        </td>
        <td style="padding:12px 0 12px 8px;vertical-align:top;text-align:right;white-space:nowrap;font-size:14px;color:#666;">×${quantity}</td>
      </tr>`;
  }).join('');

  const shippingBlock = shippingAddress ? `
          <hr style="border:none;border-top:1px solid #eee;margin:0 0 24px 0;">
          <p style="margin:0 0 10px 0;font-size:11px;font-weight:700;letter-spacing:1.5px;text-transform:uppercase;color:#888;">Shipping To</p>
          <p style="margin:0 0 24px 0;font-size:14px;color:#444;line-height:1.7;">${renderShippingLine(shippingAddress)}</p>
  ` : '';

  const viewOrderButton = orderUrl ? `
          <table width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 8px 0;">
            <tr>
              <td align="center">
                <a href="${escapeHtml(orderUrl)}"
                   style="display:inline-block;background:${BRAND_ORANGE};color:#ffffff;text-decoration:none;font-size:15px;font-weight:700;padding:14px 36px;border-radius:8px;font-family:${FONT_STACK};">
                  View Your Order
                </a>
              </td>
            </tr>
          </table>
  ` : '';

  const html = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin:0;padding:0;background:#ffffff;font-family:${FONT_STACK};">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;padding:40px 20px;">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;">

        <tr><td align="left" style="padding:0 0 24px 0;">
          <a href="${escapeHtml(STORE_PUBLIC_URL)}" style="text-decoration:none;display:inline-block;">
            <img src="${LOGO_URL}" alt="Mission Control" width="140" style="display:block;width:140px;height:auto;border:0;">
          </a>
        </td></tr>

        <tr><td style="background:#fff;border:2px solid ${BRAND_ORANGE};border-radius:12px;padding:40px;">

          <p style="margin:0 0 4px 0;font-size:28px;font-weight:700;color:${BRAND_ORANGE};">Your order is on its way${greetingName}!</p>
          <p style="margin:0 0 28px 0;font-size:15px;color:#555;">We just dropped it off with the carrier. Tracking details are below.</p>

          <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:24px;">
            ${maskedId ? `<tr>
              <td style="font-size:14px;color:#888;padding:4px 0;">Order</td>
              <td style="font-size:14px;color:#111;text-align:right;padding:4px 0;font-weight:600;">#${escapeHtml(maskedId)}</td>
            </tr>` : ''}
            ${dateLabel ? `<tr>
              <td style="font-size:14px;color:#888;padding:4px 0;">Shipped</td>
              <td style="font-size:14px;color:#111;text-align:right;padding:4px 0;">${escapeHtml(dateLabel)}</td>
            </tr>` : ''}
            <tr>
              <td style="font-size:14px;color:#888;padding:4px 0;">Carrier</td>
              <td style="font-size:14px;color:#111;text-align:right;padding:4px 0;">${escapeHtml(carrier)}</td>
            </tr>
            <tr>
              <td style="font-size:14px;color:#888;padding:4px 0;">Tracking</td>
              <td style="font-size:14px;text-align:right;padding:4px 0;">
                <a href="${escapeHtml(trackingUrl)}" style="color:${BRAND_ORANGE};text-decoration:none;font-weight:600;font-family:'SF Mono',Menlo,Consolas,monospace;word-break:break-all;">${escapeHtml(trackingNumber)}</a>
              </td>
            </tr>
          </table>

          <hr style="border:none;border-top:1px solid #eee;margin:0 0 24px 0;">

          <p style="margin:0 0 8px 0;font-size:11px;font-weight:700;letter-spacing:1.5px;text-transform:uppercase;color:#888;">Your Items</p>
          <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:24px;">
            <thead>
              <tr>
                <th style="width:64px;"></th>
                <th style="text-align:left;font-size:11px;font-weight:600;color:#aaa;text-transform:uppercase;letter-spacing:1px;padding:0 8px 8px;">Product</th>
                <th style="font-size:11px;font-weight:600;color:#aaa;text-transform:uppercase;letter-spacing:1px;padding:0 0 8px 8px;text-align:right;">Qty</th>
              </tr>
            </thead>
            <tbody>${itemsHtml || `<tr><td colspan="3" style="padding:12px 0;font-size:14px;color:#999;">No items.</td></tr>`}</tbody>
          </table>

${shippingBlock}
          <hr style="border:none;border-top:1px solid #eee;margin:0 0 24px 0;">
${viewOrderButton}
        </td></tr>

        <tr><td align="center" style="padding:28px 0 0 0;">
          <p style="margin:0 0 6px 0;font-size:13px;color:#888;">
            Questions? <a href="mailto:${escapeHtml(SUPPORT_EMAIL)}" style="color:${BRAND_ORANGE};text-decoration:none;">${escapeHtml(SUPPORT_EMAIL)}</a>
          </p>
          <p style="margin:0;font-size:12px;color:#aaa;">Mission Control</p>
        </td></tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;

  const textLines = [
    `Your order is on its way${customerName ? ', ' + customerName : ''}!`,
    '',
    maskedId ? `Order #${maskedId}` : null,
    dateLabel ? `Shipped: ${dateLabel}` : null,
    `Carrier: ${carrier}`,
    `Tracking: ${trackingNumber}`,
    `Track: ${trackingUrl}`,
  ].filter(Boolean);
  if (items.length > 0) {
    textLines.push('', 'Items:');
    for (const it of items) {
      const variantSource = it.variant_title
        || (Array.isArray(it.variations) && it.variations.length ? it.variations.join(' · ') : null);
      const variant = variantSource && variantSource !== 'Default Title' ? ` (${variantSource})` : '';
      textLines.push(`  • ${it.product_title || it.title || '(item)'}${variant} × ${it.quantity ?? 1}`);
    }
  }
  if (orderUrl) textLines.push('', `View your order: ${orderUrl}`);
  textLines.push('', `Questions? ${SUPPORT_EMAIL}`, '', 'Mission Control');

  return { subject, html, text: textLines.join('\n') };
}

module.exports = { renderShippedEmail, trackingUrlFor, maskOrderId };

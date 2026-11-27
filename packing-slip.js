/**
 * Packing slip HTML generator — one printable sheet per order,
 * styled to match public/packing-slip-preview.html.
 */

const SHOP = {
  logoPath: '/PropsMenu_Logo.png',
  note: process.env.PACKING_SLIP_NOTE || 'Thank you for your order.',
};

function esc(s) {
  if (s == null) return '';
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function fmtCurrency(val, code) {
  if (val == null || isNaN(val)) return '';
  const num = Number(val);
  const neg = num < 0;
  const n = Math.abs(num).toFixed(2);
  const c = (code || 'USD').toUpperCase();
  const body = c === 'USD' ? `$${n}` : `${n} ${c}`;
  return neg ? `−${body}` : body;
}

function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d)) return '';
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function addressLines(addr) {
  if (!addr) return '';
  const parts = [];
  if (addr.name) parts.push(esc(addr.name));
  if (addr.line1) parts.push(esc(addr.line1));
  if (addr.line2) parts.push(esc(addr.line2));
  const cityState = [addr.city, addr.state].filter(Boolean).join(', ');
  if (cityState) parts.push(esc(cityState.toUpperCase()));
  if (addr.zip) parts.push(esc(addr.zip));
  if (addr.country) parts.push(esc(addr.country === 'US' ? 'United States' : addr.country));
  return parts.join('<br>');
}

function parseTotal(order) {
  if (!order.totalPrice) return { amount: null, currency: 'USD' };
  const m = /^([\d.]+)\s+(\w+)/.exec(order.totalPrice);
  if (!m) return { amount: null, currency: 'USD' };
  return { amount: parseFloat(m[1]), currency: m[2] };
}

function platformPayment(platform) {
  const p = (platform || '').toLowerCase();
  if (p === 'etsy') return 'Paid via Etsy Payments';
  if (p === 'ebay') return 'Paid via eBay Payments';
  if (p === 'medusa') return 'Paid via Stripe';
  return '';
}

function renderItem(item, currency) {
  const title = esc(item.title || item.sku || 'Item');
  const vars = (item.variations || []).filter(Boolean).map(esc).join(' · ');
  const thumb = item.thumbnail || item.imageUrl;
  const qty = item.quantity || 1;
  const unit = item.unitPrice != null ? fmtCurrency(item.unitPrice, currency) : '';
  const line = item.lineTotal != null ? fmtCurrency(item.lineTotal, currency) : '';
  return `
    <div class="item">
      ${thumb
        ? `<img class="item-thumb" src="${esc(thumb)}" alt="">`
        : `<div class="item-thumb placeholder">📦</div>`
      }
      <div class="item-info">
        <div class="item-title">${title}</div>
        ${vars ? `<div class="item-style">Style: ${vars}</div>` : ''}
        ${unit ? `<div class="item-unit">${qty} × ${unit}</div>` : ''}
      </div>
      <div class="item-line">
        <span class="qty">${qty} ×</span>${line ? ` <span class="price">${line}</span>` : ''}
      </div>
    </div>
  `;
}

function renderSheet(order) {
  const payment = platformPayment(order.platform);
  const fallback = parseTotal(order);
  const pricing = order.pricing || {};
  const currency = (pricing.currency || fallback.currency || 'USD').toUpperCase();
  const items = order.items || [];
  const itemCount = items.reduce((s, i) => s + (i.quantity || 1), 0);

  // Compute subtotal as fallback if backend didn't provide one
  const derivedSubtotal = items.reduce((sum, it) =>
    sum + (it.lineTotal != null ? it.lineTotal : 0), 0) || null;
  const subtotal = pricing.subtotal != null ? pricing.subtotal : derivedSubtotal;
  const shipping = pricing.shipping;
  const tax      = pricing.tax;
  const discount = pricing.discount;
  const total    = pricing.total != null ? pricing.total : fallback.amount;

  // Etsy/Medusa report `subtotal` post-discount. The slip shows pre-discount
  // first ("Item total"), the discount, then the post-discount "Subtotal" so
  // the buyer can see exactly how the discount was applied. With no discount
  // we collapse to a single Subtotal row to avoid two identical lines.
  const hasDiscount = discount != null && Math.abs(discount) > 0;
  const itemTotal = hasDiscount && subtotal != null ? subtotal + Math.abs(discount) : null;

  const row = (label, value, cls = '') =>
    value != null
      ? `<div class="row ${cls}"><span class="label">${label}</span><span class="val">${fmtCurrency(value, currency)}</span></div>`
      : '';

  const totalsHtml = (subtotal != null || shipping != null || tax != null || hasDiscount || total != null) ? `
    <div class="totals">
      ${itemTotal != null ? row('Item total', itemTotal) : ''}
      ${hasDiscount ? row('Discount', -Math.abs(discount), 'discount') : ''}
      ${row('Subtotal', subtotal)}
      ${row('Shipping', shipping)}
      ${row('Sales tax', tax)}
      ${total != null ? `<div class="row grand"><span class="label">Order total</span><span class="val">${fmtCurrency(total, currency)}</span></div>` : ''}
    </div>` : '';

  // Gift orders go in the box with a "DO NOT SHIP" banner at top and bottom
  // so the picker sees it from either edge of the sheet. The slip itself
  // still has every line item — we still need to make the order — but the
  // operator knows not to enclose this page or attach a label.
  const giftBanner = order.isGift
    ? `<div class="gift-banner">Do Not Ship — Gift Order</div>`
    : '';

  return `
  <div class="sheet${order.isGift ? ' sheet-gift' : ''}">
    ${giftBanner}
    <div class="brand-row">
      <img src="${esc(SHOP.logoPath)}" alt="" onerror="this.style.display='none'">
    </div>
    <div class="body-grid">
      <div class="meta">
        <div class="label">Ship to</div>
        <address>${addressLines(order.shippingAddress)}</address>
        ${order.shipByDate ? `
        <div class="label">Scheduled to ship by</div>
        <div class="value">${esc(fmtDate(order.shipByDate))}</div>
        ` : ''}
        <div class="label">Order</div>
        <div class="value">#${esc(order.orderId)}</div>
        <div class="label">Order date</div>
        <div class="value">${esc(fmtDate(order.createdAt))}</div>
        <div class="label">Buyer</div>
        <div class="value">${esc(order.customerName || 'Unknown')}</div>
        ${payment ? `<div class="label">Payment method</div><div class="value">${esc(payment)}</div>` : ''}
      </div>
      <div>
        <div class="shop-note">
          <p>${esc(SHOP.note)}</p>
        </div>
        <div class="items-header">${itemCount} item${itemCount === 1 ? '' : 's'}</div>
        ${items.map(i => renderItem(i, currency)).join('')}
        ${totalsHtml}
      </div>
    </div>
    ${giftBanner}
  </div>`;
}

const STYLES = `@page{size:letter;margin:.5in}*{box-sizing:border-box}html,body{background:#efefef;margin:0}body{font-family:"Helvetica Neue",Helvetica,Arial,sans-serif;color:#111;font-size:11pt;line-height:1.4}.preview-toolbar{background:#fff;border-bottom:1px solid #ddd;padding:10px 16px;font-size:12px;color:#555;display:flex;gap:12px;align-items:center;position:sticky;top:0;z-index:10}.preview-toolbar button{background:#111;color:#fff;border:none;padding:6px 14px;border-radius:4px;cursor:pointer;font-size:12px}@media print{.preview-toolbar{display:none}html,body{background:#fff}}.sheet{background:#fff;width:8.5in;min-height:11in;margin:16px auto;padding:.5in;box-shadow:0 2px 12px rgba(0,0,0,.08)}@media print{.sheet{box-shadow:none;margin:0}.sheet+.sheet{page-break-before:always}}.brand-row{display:flex;align-items:flex-start;justify-content:flex-start;gap:14px;margin-bottom:24px}.brand-row img{height:.9in;width:auto;max-width:3.5in;object-fit:contain;display:block}.brand-name{font-size:22pt;font-weight:800;line-height:1;letter-spacing:-.01em}.brand-url{font-size:10pt;color:#555;margin-top:2px}.body-grid{display:grid;grid-template-columns:2.1in 1fr;gap:28px}.meta .label{font-size:9pt;font-weight:700;color:#111;margin-top:16px;margin-bottom:2px}.meta .label:first-child{margin-top:0}.meta .value{font-size:10pt;color:#222}.meta address{font-style:normal;font-size:10pt;line-height:1.5}.platform-tag{display:inline-block;font-size:8pt;text-transform:uppercase;letter-spacing:.06em;font-weight:700;padding:1px 6px;border-radius:3px;border:1px solid;margin-left:4px;vertical-align:2px}.platform-etsy{color:#c95413;border-color:#c95413}.platform-ebay{color:#4f8a17;border-color:#4f8a17}.platform-medusa{color:#5a3aa1;border-color:#5a3aa1}.shop-note h3{font-size:11pt;font-weight:700;margin:0 0 6px 0}.shop-note p{margin:0 0 6px 0;font-size:10pt;line-height:1.5}.items-header{font-size:11pt;font-weight:700;margin:22px 0 6px 0;border-bottom:1px solid #111;padding-bottom:4px}.item{display:grid;grid-template-columns:64px 1fr auto;gap:12px;padding:10px 0;border-bottom:1px solid #eee;align-items:flex-start}.item-thumb{width:64px;height:64px;background:#f3f3f3;border-radius:4px;object-fit:cover;flex-shrink:0}.item-thumb.placeholder{display:flex;align-items:center;justify-content:center;color:#aaa;font-size:22px}.item-info .item-title{font-size:10.5pt;font-weight:600;line-height:1.35}.item-info .item-style{font-size:9.5pt;color:#555;margin-top:3px}.item-info .item-sku{font-family:"SF Mono",Menlo,monospace;font-size:8.5pt;color:#888;margin-top:4px}.item-line{text-align:right;font-size:10pt;white-space:nowrap;padding-top:2px}.item-line .qty{font-weight:700;color:#111}.totals{margin-top:18px;margin-left:auto;width:3.2in;font-size:10pt}.totals .row{display:flex;justify-content:space-between;padding:3px 0}.totals .row .label{color:#444}.totals .val{color:#111;font-variant-numeric:tabular-nums}.totals .row.discount .val{color:#b00}.totals .grand{margin-top:6px;padding-top:6px;border-top:1.5px solid #111;font-weight:700;font-size:11.5pt}.item-unit{font-size:9pt;color:#555;margin-top:3px;white-space:nowrap}.item-line{display:flex;align-items:baseline;justify-content:flex-end;gap:6px;white-space:nowrap}.item-line .qty{white-space:nowrap}.item-line .price{color:#555;font-variant-numeric:tabular-nums;white-space:nowrap}.footer{margin-top:36px;padding-top:14px;border-top:1px solid #ddd;font-size:9pt;color:#777;display:flex;justify-content:space-between}.footer .order-id{font-family:"SF Mono",Menlo,monospace}.gift-banner{margin:0 0 18px 0;padding:18px 12px;border:4px solid #c00;background:#fff3f3;color:#c00;font-weight:900;font-size:34pt;letter-spacing:.02em;text-align:center;text-transform:uppercase;line-height:1.1;-webkit-print-color-adjust:exact;print-color-adjust:exact}.sheet-gift .gift-banner:last-child{margin:24px 0 0 0}`;

function renderPackingSlipsHtml(orders, { autoPrint = false } = {}) {
  const body = orders.length === 0
    ? '<div class="sheet"><p style="text-align:center;padding:2in 0;color:#888;">No matching orders.</p></div>'
    : orders.map(renderSheet).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Packing Slips</title>
<style>${STYLES}</style>
${autoPrint ? '<script>window.addEventListener("load",()=>setTimeout(()=>window.print(),400));</script>' : ''}
</head><body>
<div class="preview-toolbar"><strong>Packing slips</strong><span>· ${orders.length} order${orders.length === 1 ? '' : 's'}</span><button onclick="window.print()">🖨️ Print / Save as PDF</button></div>
${body}
</body></html>`;
}

function collectOrders(state, orderIds) {
  const idSet = new Set(orderIds);
  const all = [
    ...(state.orders?.etsy || []),
    ...(state.orders?.ebay || []),
    ...(state.orders?.medusa || []),
  ];
  return all.filter(o => idSet.has(o.id));
}

module.exports = { renderPackingSlipsHtml, collectOrders };

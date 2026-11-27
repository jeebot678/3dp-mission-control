/**
 * Pirateship Browser Automation
 *
 * Two rate-fetching paths:
 *   - getRatesForOrder(...)        → /import flow. For Etsy/eBay orders that
 *                                    Pirateship has already pulled in via its
 *                                    platform integrations. Search by name,
 *                                    click the row, get rates.
 *   - getRatesViaSingleShipment(...) → /ship/single flow. For Medusa orders
 *                                    (no Pirateship-Medusa integration). We
 *                                    fill the address ourselves via "Paste
 *                                    Address", pick a saved package preset,
 *                                    then get rates.
 *
 * Both stop at the rates page and click "Cancel & Delete Label" to bail
 * without buying. Purchase is a separate flow (phase 4).
 */

const puppeteer = require('puppeteer-core');

const PIRATESHIP_IMPORT_URL = 'https://ship.pirateship.com/import';
const PIRATESHIP_SINGLE_URL = 'https://ship.pirateship.com/ship/single';
// Past-shipments listing for fetching labels purchased outside our backend.
// Pirateship's "homepage" /ship doubles as the shipment history grid; the
// search box is hidden behind a "Search previous labels" toggle.
const PIRATESHIP_HISTORY_URL = process.env.PIRATESHIP_HISTORY_URL || 'https://ship.pirateship.com/ship';
const CDP_PORT = 18800;

const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function applyStealth(page) {
  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });
}

async function connectToBrowser() {
  const browser = await puppeteer.connect({
    browserURL: `http://127.0.0.1:${CDP_PORT}`,
    defaultViewport: null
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

// Map our package IDs to Pirateship dropdown option text
const PACKAGE_MAP = {
  '4x8-envelope': '4x8 Envelope',
  '7x4x4': 'Small 7x4x4',
  '8x6x6': 'Medium - 8x6x6',
  '9x9x9': 'Large - 9x9x9',
  '16x6x6': 'Medium Long- 16x6x6',
  '24x6x6': 'Medium Extra Long - 24x6x6',
  '12x12x12': 'XL - 12x12x12',
  '18x10x8': 'XL - 18x10x8'
};

function _isInternationalOrder(order) {
  const addr = order?.shippingAddress || {};
  const country = String(addr.country || '').trim().toUpperCase();
  const state = String(addr.state || addr.province || '').trim().toUpperCase();
  const city = String(addr.city || '').trim().toUpperCase();
  if (['AA', 'AE', 'AP'].includes(state) || ['APO', 'FPO', 'DPO'].includes(city)) return true;
  return !!country && !['US', 'USA', 'UNITED STATES', 'UNITED STATES OF AMERICA'].includes(country);
}

function _orderIossNumber(order) {
  return order?.iossNumber
    || order?.etsyIossNumber
    || order?.customs?.iossNumber
    || order?.marketplaceTax?.iossNumber
    || null;
}

function _orderRequiresIoss(order) {
  return _isInternationalOrder(order) && !!_orderIossNumber(order);
}

function _hasFreshIossApplication(order) {
  const expectsIoss = _isInternationalOrder(order)
    && (String(order?.etsyIossLookupStatus || '').toLowerCase() === 'present' || !!_orderIossNumber(order));
  if (!expectsIoss) return true;
  if (!_orderIossNumber(order)) return false;
  const checkedAt = Number(order?.etsyIossCheckedAt);
  const appliedAt = Number(order?.iossAppliedAt);
  return Number.isFinite(checkedAt)
    && checkedAt > 0
    && Number.isFinite(appliedAt)
    && appliedAt >= checkedAt;
}

// Default HS code for products not yet in the catalog. Covers the majority of
// our line: decorative / ornamental articles of plastics (3926.40.0090).
const DEFAULT_HS_CODE = '3926.40.0090';
const CUSTOMS_DESCRIPTION_MAX = 30;

// Resolve HS code for an order item. Prefers the catalog value (products.hs_code);
// falls back to the default decorative-article code.
function _hsCodeForItem(item) {
  if (item?.sku) {
    try {
      const db = require('./db');
      const candidates = [String(item.sku)];
      const base = String(item.sku).match(/^(\d{5})/);
      if (base && base[1] !== item.sku) candidates.push(base[1]);
      for (const sku of candidates) {
        const code = db.getHsCodeForSku(sku);
        if (code) return code;
      }
    } catch { /* db not available — use default */ }
  }
  return DEFAULT_HS_CODE;
}

function _moneyNumber(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const parsed = parseFloat(String(value).replace(/[^0-9.-]/g, ''));
  return Number.isFinite(parsed) ? parsed : null;
}
function _customsDescription(value) {
  const text = String(value || 'Decorative item').replace(/\s+/g, ' ').trim();
  if (text.length <= CUSTOMS_DESCRIPTION_MAX) return text;
  return `${text.slice(0, CUSTOMS_DESCRIPTION_MAX - 3).trimEnd()}...`;
}

function _customsDescriptionForItem(item) {
  const rawTitle = (item?.title || 'Decorative item').split(/[|,]/)[0].trim();
  const lower = rawTitle.toLowerCase();
  const materialPattern = /\b(plastic|resin|pla|metal|wood|paper|cotton|fabric|acrylic|rubber|glass|ceramic)\b/;
  if (materialPattern.test(lower)) return _customsDescription(rawTitle);

  const typeMap = [
    [/key\s*chain|keychain|key\s*ring/, 'plastic keychain'],
    [/magnet/, 'plastic magnet'],
    [/pin|badge/, 'plastic pin'],
    [/coaster/, 'plastic coaster'],
    [/ornament/, 'plastic ornament'],
    [/figure|figurine|statue|miniature/, 'plastic figurine'],
    [/sign|plaque/, 'plastic sign'],
    [/model|replica|prop/, 'plastic model'],
  ];
  const match = typeMap.find(([pattern]) => pattern.test(lower));
  if (match) return _customsDescription(match[1]);
  return _customsDescription('plastic decorative item');
}

// Build customs line-item data from order items. Package dimensions/weight come
// from the selected saved Pirate Ship package preset; this only supplies the
// customs declaration fields Pirate Ship asks for on international shipments.
function _buildCustomsData(order) {
  const rawItems = Array.isArray(order?.items) ? order.items.filter(Boolean) : [];
  const items = rawItems.length
    ? rawItems
    : [{
      title: order?.summary || order?.title || 'plastic decorative item',
      quantity: 1,
      unitPrice: _moneyNumber(order?.pricing?.subtotal ?? order?.pricing?.total) || 1,
    }];

  const totalQty = items.reduce((sum, it) => sum + (it.quantity || 1), 0);

  // Subtotal from pricing if available; otherwise sum line totals.
  let totalValue = _moneyNumber(order?.pricing?.subtotal);
  if (totalValue == null) totalValue = _moneyNumber(order?.pricing?.total);
  if (totalValue == null) {
    totalValue = items.reduce((sum, it) => {
      const qty = Number(it.quantity || 1);
      const line = _moneyNumber(it.lineTotal);
      if (line != null) return sum + line;
      const unit = _moneyNumber(it.unitPrice);
      return sum + ((unit == null ? 1 : unit) * (Number.isFinite(qty) && qty > 0 ? qty : 1));
    }, 0);
  }
  if (!Number.isFinite(totalValue) || totalValue <= 0) totalValue = 1;
  totalValue = Math.round(totalValue * 100) / 100;

  const hsCode = _hsCodeForItem(items[0]);

  // Build a concise description from item titles.
  const uniqueTitles = [...new Set(items.map(it => {
    return _customsDescriptionForItem(it);
  }))];
  const description = _customsDescription(uniqueTitles.length <= 2
    ? uniqueTitles.join(', ')
    : `${uniqueTitles[0]} + ${uniqueTitles.length - 1} more items`);

  return {
    description,
    quantity: totalQty,
    value: totalValue,
    hsCode,
    originCountry: 'US',
    contentsType: 'Merchandise',
    iossNumber: _orderIossNumber(order),
  };
}

async function _ensureUpdateSavedPackageUnchecked(page) {
  return page.evaluate(() => {
    const visible = (el) => {
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const compact = (value) => String(value || '').replace(/\s+/g, ' ').trim();
    const fieldText = (el) => {
      const bits = [
        el.name,
        el.id,
        el.getAttribute('aria-label'),
        el.getAttribute('aria-labelledby'),
      ];
      if (el.labels) {
        for (const label of el.labels) bits.push(label.textContent || '');
      }
      let p = el.parentElement;
      for (let depth = 0; p && depth < 3; depth++, p = p.parentElement) {
        const text = compact(p.innerText || '');
        if (text && text.length < 300) bits.push(text);
      }
      return compact(bits.filter(Boolean).join(' ')).toLowerCase();
    };
    let changed = 0;
    const controls = Array.from(document.querySelectorAll('input[type="checkbox"], [role="switch"], button[aria-pressed], button[aria-checked]')).filter(visible);
    for (const control of controls) {
      const text = fieldText(control);
      if (!/update\s+saved\s+package|update\s+package\s+preset|save\s+changes\s+to\s+package/i.test(text)) continue;
      if (/modify\s+package/i.test(text)) continue;

      const checked = control.checked === true
        || control.getAttribute('aria-checked') === 'true'
        || control.getAttribute('aria-pressed') === 'true';
      if (checked) {
        control.click();
        changed++;
      }
    }
    return changed;
  });
}

async function _ensureModifyPackageExpanded(page) {
  const state = await page.evaluate(() => {
    const visible = (el) => {
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const compact = (value) => String(value || '').replace(/\s+/g, ' ').trim();
    const controlFor = (el) => {
      if (!el) return null;
      if (/^(INPUT|BUTTON)$/i.test(el.tagName) || el.getAttribute('role')) return el;
      if (el.tagName === 'LABEL') return el.control || el.querySelector('input, button, [role="switch"], [role="button"]') || el;
      return el.querySelector?.('input, button, [role="switch"], [role="button"]') || el;
    };
    const stateOf = (el) => {
      const control = controlFor(el);
      if (!control) return null;
      if (control.checked === true) return true;
      if (control.checked === false && /checkbox|radio/i.test(control.type || '')) return false;
      const stateAttrs = ['aria-expanded', 'aria-checked', 'aria-pressed'];
      for (const attr of stateAttrs) {
        const value = control.getAttribute?.(attr);
        if (value === 'true') return true;
        if (value === 'false') return false;
      }
      return null;
    };
    const textFor = (el) => {
      const bits = [
        el.name,
        el.id,
        el.getAttribute?.('aria-label'),
        el.getAttribute?.('aria-labelledby'),
        el.getAttribute?.('title'),
        el.textContent,
      ];
      const labelledBy = el.getAttribute?.('aria-labelledby');
      if (labelledBy) {
        for (const id of labelledBy.split(/\s+/).filter(Boolean)) {
          const labelled = document.getElementById(id);
          if (labelled) bits.push(labelled.textContent || '');
        }
      }
      if (el.labels) {
        for (const label of el.labels) bits.push(label.textContent || '');
      }
      if (el.id) {
        const label = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (label) bits.push(label.textContent || '');
      }
      const wrappingLabel = el.closest?.('label');
      if (wrappingLabel) bits.push(wrappingLabel.textContent || '');
      let p = el.parentElement;
      for (let depth = 0; p && depth < 2; depth++, p = p.parentElement) {
        const text = compact(p.innerText || '');
        if (text && text.length < 240) bits.push(text);
      }
      return compact(bits.filter(Boolean).join(' '));
    };
    const packageDetailsVisible = () => {
      const text = document.body.innerText || '';
      if (/Customs Line Item|customs declaration|country of origin|contents type|item value|Harmonization|HS tariff/i.test(text)) {
        return true;
      }
      return Array.from(document.querySelectorAll('input, textarea, select, [role="combobox"]'))
        .filter(visible)
        .some(el => /customs|line item|declaration|country of origin|contents? type|item value|harmoni[sz]|hs\s*code|tariff|describe what you.re shipping|package contents/i.test(textFor(el)));
    };

    const candidates = Array.from(document.querySelectorAll('label, button, [role="button"], [role="switch"], input[type="checkbox"], [aria-expanded], [aria-pressed], [aria-checked]'))
      .filter(el => visible(el) || (el.tagName === 'LABEL' && visible(el)))
      .map(el => {
        const text = textFor(el);
        const direct = compact(el.textContent || el.getAttribute?.('aria-label') || '');
        const score = (/^modify\s+package$/i.test(direct) ? 1000 : 0)
          + (/modify\s+package/i.test(direct) ? 500 : 0)
          + (/modify\s+package/i.test(text) ? 100 : 0)
          - (/update\s+saved\s+package|update\s+package\s+preset|save\s+changes\s+to\s+package/i.test(text) ? 1000 : 0);
        return { el, text, direct, score };
      })
      .filter(c => c.score > 0)
      .sort((a, b) => b.score - a.score);

    for (const candidate of candidates) {
      const active = stateOf(candidate.el);
      if (active === true) return { found: true, clicked: false, active: true, text: candidate.direct || candidate.text };
      if (active == null && packageDetailsVisible()) {
        return { found: true, clicked: false, active: true, text: candidate.direct || candidate.text };
      }
      const target = controlFor(candidate.el) || candidate.el;
      if (target.disabled || target.getAttribute?.('aria-disabled') === 'true') continue;
      target.scrollIntoView({ block: 'center', inline: 'center' });
      target.click();
      return { found: true, clicked: true, active: false, text: candidate.direct || candidate.text };
    }

    return { found: false, clicked: false, active: false };
  });
  if (state?.clicked) await delay(1200);
  return state || { found: false, clicked: false, active: false };
}

async function _fillCustomsIossNumber(page, iossNumber) {
  if (!iossNumber) return false;
  const filled = await page.evaluate((value) => {
    const visible = (el) => {
      if (!el) return false;
      const type = String(el.getAttribute('type') || '').toLowerCase();
      if (type === 'hidden' || type === 'button' || type === 'submit') return false;
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const directFieldText = (el) => {
      const bits = [
        el.name,
        el.id,
        el.getAttribute('aria-label'),
        el.getAttribute('placeholder'),
        el.getAttribute('autocomplete'),
      ];
      if (el.labels) {
        for (const label of el.labels) bits.push(label.textContent || '');
      }
      if (el.id) {
        const label = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (label) bits.push(label.textContent || '');
      }
      return bits.filter(Boolean).join(' ').toLowerCase();
    };
    const fieldText = (el) => {
      const bits = [directFieldText(el)];
      let p = el.parentElement;
      for (let depth = 0; p && depth < 3; depth++, p = p.parentElement) {
        const text = (p.innerText || '').replace(/\s+/g, ' ').trim();
        if (text && text.length < 220) bits.push(text);
      }
      return bits.filter(Boolean).join(' ').toLowerCase();
    };
    const reject = /description|describe|quantity|\bqty\b|item value|price|pounds?|ounces?|\boz\b|weight|harmoni[sz]|tariff|commodity|origin|contents? type|phone|email/i;
    const fields = Array.from(document.querySelectorAll('input, textarea'))
      .filter(visible)
      .filter(el => !/checkbox|radio/i.test(el.type || ''));
    const field = fields.find(el => {
      const direct = directFieldText(el);
      const text = fieldText(el);
      const taxField = /\bioss\b|import.*one.*stop|tax.*id|vat.*number/;
      if (!taxField.test(text)) return false;
      return taxField.test(direct) || !reject.test(text);
    });
    if (!field) return false;
    const proto = field.tagName === 'TEXTAREA'
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
    const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    field.focus();
    nativeSetter.call(field, String(value));
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new Event('change', { bubbles: true }));
    field.blur();
    return true;
  }, iossNumber);
  if (filled) console.log('Filled customs IOSS number');
  return filled;
}

// Verify the controlled Pirate Ship input after its change/blur handlers have
// settled. Only a boolean leaves the page context; the identifier itself is
// never logged or copied into diagnostics.
async function _verifyCustomsIossConfiguration(page, expectedIossNumber) {
  if (!expectedIossNumber) return false;
  return page.evaluate((expected) => {
    const normalize = (value) => String(value || '')
      .trim()
      .toUpperCase()
      .replace(/[\s\u00a0]+/g, '');
    const expectedNormalized = normalize(expected);
    if (!/^IM\d{10}$/.test(expectedNormalized)) return false;
    const visible = (el) => {
      if (!el) return false;
      const type = String(el.getAttribute('type') || '').toLowerCase();
      if (type === 'hidden' || type === 'button' || type === 'submit') return false;
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const compact = (value) => String(value || '').replace(/\s+/g, ' ').trim();
    const directFieldText = (el) => {
      const bits = [
        el.name,
        el.id,
        el.getAttribute('aria-label'),
        el.getAttribute('aria-labelledby'),
        el.getAttribute('placeholder'),
        el.getAttribute('autocomplete'),
      ];
      const labelledBy = el.getAttribute('aria-labelledby');
      if (labelledBy) {
        for (const id of labelledBy.split(/\s+/).filter(Boolean)) {
          const labelled = document.getElementById(id);
          if (labelled) bits.push(labelled.textContent || '');
        }
      }
      if (el.labels) {
        for (const label of el.labels) bits.push(label.textContent || '');
      }
      return bits.filter(Boolean).join(' ').toLowerCase();
    };
    const fieldText = (el) => {
      const bits = [directFieldText(el)];
      let parent = el.parentElement;
      for (let depth = 0; parent && depth < 4; depth++, parent = parent.parentElement) {
        const text = compact(parent.innerText || '');
        if (text && text.length < 700) bits.push(text);
      }
      return bits.join(' ').toLowerCase();
    };
    const reject = /description|describe|quantity|\bqty\b|item value|price|pounds?|ounces?|\boz\b|weight|harmoni[sz]|tariff|commodity|origin|contents? type|phone|email/i;
    const taxField = /\bioss\b|import.*one.*stop|tax.*id|vat.*number/i;
    const field = Array.from(document.querySelectorAll('input, textarea'))
      .filter(visible)
      .filter(el => !/checkbox|radio/i.test(el.type || ''))
      .find(el => {
        const direct = directFieldText(el);
        const text = fieldText(el);
        if (!taxField.test(text)) return false;
        return taxField.test(direct) || !reject.test(text);
      });
    if (!field || normalize(field.value) !== expectedNormalized) return false;

    // Some forms label the value input itself as IOSS. Others expose a
    // generic Tax ID input plus a separate type selector. In the latter case
    // require the selector's *current* value to be IOSS; merely clicking an
    // option earlier is not sufficient positive evidence.
    const iossType = /\bioss\b|import.*one.*stop/i;
    if (iossType.test(directFieldText(field))) return true;

    const selectedNativeType = Array.from(document.querySelectorAll('select'))
      .some(select => {
        const identity = directFieldText(select);
        if (!/tax.*id.*type|id.*type|tax.*type|type.*tax/i.test(identity)) return false;
        const option = select.selectedOptions?.[0];
        return !!option && iossType.test(`${option.value || ''} ${option.textContent || ''}`);
      });
    if (selectedNativeType) return true;

    const selectedRadioType = Array.from(document.querySelectorAll('input[type="radio"]'))
      .some(radio => radio.checked && iossType.test(`${radio.value || ''} ${fieldText(radio)}`));
    if (selectedRadioType) return true;

    const selectedHiddenType = Array.from(document.querySelectorAll('input[type="hidden"]'))
      .some(input => /tax.*id.*type|id.*type|tax.*type|type.*tax/i.test(`${input.name || ''} ${input.id || ''}`)
        && iossType.test(input.value || ''));
    if (selectedHiddenType) return true;

    const selectedAccessibleOption = Array.from(document.querySelectorAll('[role="option"][aria-selected="true"], [role="menuitemradio"][aria-checked="true"]'))
      .some(option => iossType.test(option.textContent || option.getAttribute('aria-label') || ''));
    if (selectedAccessibleOption) return true;

    return Array.from(document.querySelectorAll('[role="combobox"], [aria-haspopup="listbox"]'))
      .filter(visible)
      .some(control => {
        const identity = directFieldText(control);
        if (!/tax.*id.*type|id.*type|tax.*type|type.*tax/i.test(identity)) return false;
        const currentValue = [
          control.value,
          control.getAttribute('aria-valuetext'),
          control.getAttribute('data-value'),
          control.textContent,
        ].filter(Boolean).join(' ');
        return iossType.test(currentValue);
      });
  }, expectedIossNumber);
}

async function _expandCustomsLineItemIfPresent(page) {
  let lastState = null;
  for (let i = 0; i < 6; i++) {
    const state = await page.evaluate(() => {
      const compact = (value) => String(value || '').replace(/\s+/g, ' ').trim();
      const visible = (el) => {
        if (!el) return false;
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
      };
      const fieldText = (el) => {
        const bits = [
          el.name,
          el.id,
          el.getAttribute('aria-label'),
          el.getAttribute('aria-labelledby'),
          el.getAttribute('placeholder'),
          el.getAttribute('data-testid'),
          el.getAttribute('data-test'),
        ];
        if (el.labels) {
          for (const label of el.labels) bits.push(label.textContent || '');
        }
        if (el.id) {
          const label = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
          if (label) bits.push(label.textContent || '');
        }
        let p = el.parentElement;
        for (let depth = 0; p && depth < 3; depth++, p = p.parentElement) {
          const text = compact(p.innerText || '');
          if (text && text.length < 700) bits.push(text);
        }
        return compact(bits.filter(Boolean).join(' ')).toLowerCase();
      };
      const editableSelector = 'input, textarea, select, [role="combobox"], [role="textbox"], [contenteditable="true"]';
      const fields = Array.from(document.querySelectorAll(editableSelector))
        .filter(visible)
        .filter(el => !/checkbox|radio/i.test(el.type || ''));
      const customsFields = fields.filter(el => /customs line item|customs declaration|country of origin|contents? type|item value|harmoni[sz]|hs\s*code|tariff|describe what you.re shipping|description|quantity|\bqty\b|package contents/i.test(fieldText(el)));
      if (customsFields.length >= 4) {
        return { ready: true, clicked: false, fieldCount: customsFields.length };
      }
      const lineFieldCount = Array.from(document.querySelectorAll('fieldset, form, section, article, [data-testid], [class*="custom"], [class*="line"], div'))
        .filter(visible)
        .map(el => {
          const text = compact(el.innerText || el.textContent || '');
          const inputCount = Array.from(el.querySelectorAll(editableSelector)).filter(visible).filter(field => !/checkbox|radio/i.test(field.type || '')).length;
          const lineOne = /customs line item\s*#?\s*1|line item\s*#?\s*1/i.test(text);
          const customsText = /customs|declaration|harmoni[sz]|hs\s*code|tariff|country of origin|contents type/i.test(text);
          return (lineOne || customsText) && text.length < 5000 ? inputCount : 0;
        })
        .reduce((max, count) => Math.max(max, count), 0);
      if (lineFieldCount >= 4) {
        return { ready: true, clicked: false, fieldCount: lineFieldCount };
      }

      const controls = Array.from(document.querySelectorAll('button, [role="button"], summary, [aria-expanded]'))
        .filter(visible)
        .map(el => ({
          el,
          text: compact(el.innerText || el.textContent || el.getAttribute('aria-label') || ''),
          expanded: el.getAttribute('aria-expanded'),
        }))
        .filter(({ text }) => text && text.length < 180);

      const lineControl = controls.find(({ text }) => /customs line item\s*#?\s*1|line item\s*#?\s*1/i.test(text));
      if (lineControl && lineControl.expanded !== 'true') {
        lineControl.el.scrollIntoView({ block: 'center', inline: 'center' });
        lineControl.el.click();
        return { ready: false, clicked: true, fieldCount: customsFields.length, clickedText: lineControl.text };
      }

      const addControl = controls.find(({ text }) => /add.*customs.*line|add.*line item|new.*customs.*item/i.test(text));
      if (addControl) {
        addControl.el.scrollIntoView({ block: 'center', inline: 'center' });
        addControl.el.click();
        return { ready: false, clicked: true, fieldCount: customsFields.length, clickedText: addControl.text };
      }

      return { ready: customsFields.length > 0, clicked: false, fieldCount: customsFields.length };
    });
    lastState = state;
    if (state?.ready || !state?.clicked) return state;
    await delay(900);
  }
  return lastState || { ready: false, clicked: false, fieldCount: 0 };
}

// Detect and fill the Pirateship customs form if it's showing. International
// pages should expose customs after "Modify package" is opened, but the older
// validation-triggered flow is still kept as a fallback. Returns true if a
// customs form was found and filled, false if no form was detected.
async function _fillCustomsFormIfPresent(page, order, opts = {}) {
  const expectedIntl = _isInternationalOrder(order);
  if (!expectedIntl) return false;

  let hasCustoms = false;
  const maxPolls = 30;
  for (let i = 0; i < maxPolls; i++) {
    const state = await page.evaluate((ratesRe) => {
      const text = document.body.innerText || '';
      if (new RegExp(ratesRe).test(text)) return { hasCustoms: false, ratesLoaded: true };
      const visible = (el) => {
        if (!el) return false;
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
      };
      const compact = (value) => String(value || '').replace(/\s+/g, ' ').trim();
      const fieldText = (el) => {
        const bits = [
          el.name,
          el.id,
          el.getAttribute('aria-label'),
          el.getAttribute('aria-labelledby'),
          el.getAttribute('placeholder'),
          el.getAttribute('autocomplete'),
        ];
        const labelledBy = el.getAttribute('aria-labelledby');
        if (labelledBy) {
          for (const id of labelledBy.split(/\s+/).filter(Boolean)) {
            const labelled = document.getElementById(id);
            if (labelled) bits.push(labelled.textContent || '');
          }
        }
        if (el.labels) {
          for (const label of el.labels) bits.push(label.textContent || '');
        }
        let p = el.parentElement;
        for (let depth = 0; p && depth < 4; depth++, p = p.parentElement) {
          const pText = compact(p.innerText || '');
          if (pText && pText.length < 700) bits.push(pText);
        }
        return bits.filter(Boolean).join(' ').toLowerCase();
      };
      const customsFields = Array.from(document.querySelectorAll('input, textarea, select, [role="combobox"]'))
        .filter(visible)
        .map(fieldText)
        .filter(Boolean)
        .filter(t => /customs line item|customs declaration|country of origin|contents? type|item value|harmoni[sz]|hs\s*code|tariff|describe what you.re shipping|package contents|tax id|\bioss\b|vat number/i.test(t));
      const pageSignals = /Customs Line Item|customs declaration|country of origin|contents type|item value|Harmonization|HS tariff/i.test(text);
      return { hasCustoms: customsFields.length > 0 || pageSignals, ratesLoaded: false };
    }, RATES_PAGE_RE.source);
    if (state.ratesLoaded) return false;
    hasCustoms = state.hasCustoms;
    if (hasCustoms) break;
    await delay(500);
  }
  if (!hasCustoms) {
    console.log('Customs form not found after polling (international address detected)');
    return false;
  }

  const expanded = await _expandCustomsLineItemIfPresent(page);
  if (expanded?.clicked) {
    console.log(`Expanded Pirate Ship customs line item: ${expanded.clickedText || 'Customs Line Item #1'}`);
  }
  await delay(700);

  const customs = _buildCustomsData(order);
  if (!customs) {
    console.log('Customs form detected but no item data to fill');
    return false;
  }
  console.log(`Filling customs form: "${customs.description}" qty=${customs.quantity} value=$${customs.value} hs=${customs.hsCode} origin=${customs.originCountry}${customs.iossNumber ? ' ioss=yes' : ''}`);

  const report = await page.evaluate((c) => {
    const report = { filled: {}, missing: [], debug: { lineRoot: '', lineRootIsDocument: false, fieldCount: 0, fields: [] } };
    const compact = (value) => String(value || '').replace(/\s+/g, ' ').trim();
    const visible = (el) => {
      if (!el) return false;
      const type = String(el.getAttribute('type') || '').toLowerCase();
      if (type === 'hidden' || type === 'button' || type === 'submit') return false;
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const directFieldText = (el) => {
      const bits = [
        el.name,
        el.id,
        el.getAttribute('aria-label'),
        el.getAttribute('aria-labelledby'),
        el.getAttribute('placeholder'),
        el.getAttribute('autocomplete'),
        el.getAttribute('data-testid'),
        el.getAttribute('data-test'),
        el.getAttribute('data-field'),
        el.getAttribute('data-name'),
      ];
      const labelledBy = el.getAttribute('aria-labelledby');
      if (labelledBy) {
        for (const id of labelledBy.split(/\s+/).filter(Boolean)) {
          const labelled = document.getElementById(id);
          if (labelled) bits.push(labelled.textContent || '');
        }
      }
      const describedBy = el.getAttribute('aria-describedby');
      if (describedBy) {
        for (const id of describedBy.split(/\s+/).filter(Boolean)) {
          const described = document.getElementById(id);
          if (described) bits.push(described.textContent || '');
        }
      }
      if (el.labels) {
        for (const label of el.labels) bits.push(label.textContent || '');
      }
      if (el.id) {
        const label = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (label) bits.push(label.textContent || '');
      }
      const wrappingLabel = el.closest('label');
      if (wrappingLabel) bits.push(wrappingLabel.textContent || '');
      return bits.filter(Boolean).join(' ').toLowerCase();
    };
    const fieldText = (el) => {
      const bits = [directFieldText(el)];
      for (const sibling of [el.previousElementSibling, el.nextElementSibling]) {
        const text = compact(sibling?.innerText || sibling?.textContent || '');
        if (text && text.length < 180) bits.push(text);
      }
      if (el.parentElement) {
        for (const child of Array.from(el.parentElement.children || [])) {
          if (child === el) continue;
          const text = compact(child.innerText || child.textContent || '');
          if (text && text.length < 180) bits.push(text);
        }
      }
      let p = el.parentElement;
      for (let depth = 0; p && depth < 4; depth++, p = p.parentElement) {
        const text = compact(p.innerText || '');
        if (text && text.length < 700) bits.push(text);
      }
      return bits.filter(Boolean).join(' ').toLowerCase();
    };
    const findLineItemRoot = () => {
      const candidates = Array.from(document.querySelectorAll('fieldset, form, section, article, [data-testid], [class*="custom"], [class*="line"], div'))
        .filter(visible)
        .map(el => {
          const text = compact(el.innerText || el.textContent || '');
          const rect = el.getBoundingClientRect();
          const inputCount = Array.from(el.querySelectorAll('input, textarea, [role="textbox"], [contenteditable="true"], select, [role="combobox"]')).filter(visible).length;
          const lineOne = /customs line item\s*#?\s*1|line item\s*#?\s*1/i.test(text);
          const customsText = /customs|declaration|harmoni[sz]|hs\s*code|tariff|country of origin|contents type/i.test(text);
          const fieldWords = (text.match(/description|describe|item value|\bvalue\b|quantity|\bqty\b|pounds?|\blbs?\b|ounces?|\boz\b|harmoni[sz]|hs\s*code|tariff|country of origin/gi) || []).length;
          const fieldFit = inputCount >= 4 && inputCount <= 10
            ? 500
            : Math.max(0, 500 - Math.abs(inputCount - 7) * 80);
          const score = (lineOne ? 1000 : 0)
            + (customsText ? 400 : 0)
            + fieldFit
            + fieldWords * 25
            - Math.min((rect.width * rect.height) / 100000, 80);
          return { el, text, area: rect.width * rect.height, inputCount, lineOne, customsText, fieldWords, score };
        })
        .filter(({ text, inputCount, lineOne, customsText, fieldWords }) => {
          if (!inputCount || !text || text.length > 5000) return false;
          return lineOne || (customsText && fieldWords >= 2) || (inputCount >= 5 && fieldWords >= 4);
        })
        .sort((a, b) => b.score - a.score || b.inputCount - a.inputCount || a.area - b.area);
      return candidates[0]?.el || document;
    };
    const lineRoot = findLineItemRoot();
    const fields = (scope = lineRoot) => Array.from(scope.querySelectorAll('input, textarea, [role="textbox"], [contenteditable="true"]'))
      .filter(visible)
      .filter(el => !/checkbox|radio/i.test(el.type || ''));
    const lineFields = () => lineRoot === document ? [] : fields(lineRoot);
    const allVisibleFields = Array.from(document.querySelectorAll('input, textarea, [role="textbox"], [contenteditable="true"]'))
      .filter(visible)
      .filter(el => !/checkbox|radio/i.test(el.type || ''));
    report.debug.lineRootIsDocument = lineRoot === document;
    report.debug.lineRoot = lineRoot === document
      ? 'document'
      : compact(lineRoot.innerText || lineRoot.textContent || '').slice(0, 220);
    report.debug.fieldCount = fields().length;
    report.debug.fields = fields().slice(0, 12).map((el, index) => ({
      index,
      tag: el.tagName,
      type: el.getAttribute('type') || '',
      name: el.getAttribute('name') || '',
      id: el.id || '',
      placeholder: el.getAttribute('placeholder') || '',
      label: fieldText(el).slice(0, 180),
    }));
    const usedFields = new Set();
    const findField = (patterns, rejects = []) => fields().find(el => {
      const text = fieldText(el);
      return patterns.some(re => re.test(text)) && !rejects.some(re => re.test(text));
    }) || (lineRoot !== document ? allVisibleFields
      .find(el => {
        const text = fieldText(el);
        return patterns.some(re => re.test(text)) && !rejects.some(re => re.test(text));
      }) : null);
    const findLineField = (patterns, rejects = []) => lineFields().find(el => {
      const text = fieldText(el);
      return patterns.some(re => re.test(text)) && !rejects.some(re => re.test(text));
    });
    const findIossField = () => Array.from(document.querySelectorAll('input, textarea')).filter(visible).filter(el => !/checkbox|radio/i.test(el.type || '')).find(el => {
      const direct = directFieldText(el);
      const text = fieldText(el);
      const taxPatterns = [/\bioss\b/, /import.*one.*stop/, /tax.*id/, /vat.*number/];
      const rejects = [/description/, /describe/, /quantity/, /\bqty\b/, /item.*value/, /\bprice\b/, /pounds?/, /ounces?/, /\boz\b/, /weight/, /harmoni[sz]/, /tariff/, /commodity/, /origin/, /contents?.*type/, /phone/, /email/];
      if (!taxPatterns.some(re => re.test(text))) return false;
      return taxPatterns.some(re => re.test(direct)) || !rejects.some(re => re.test(text));
    });
    function fillInput(key, el, value) {
      if (!el) return false;
      if (usedFields.has(el)) return false;
      if (el.isContentEditable || el.getAttribute('contenteditable') === 'true' || !/^(INPUT|TEXTAREA)$/.test(el.tagName)) {
        el.focus();
        el.textContent = String(value);
        const inputEvent = typeof InputEvent === 'function'
          ? new InputEvent('input', { bubbles: true, inputType: 'insertText', data: String(value) })
          : new Event('input', { bubbles: true });
        el.dispatchEvent(inputEvent);
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.blur();
        usedFields.add(el);
        report.filled[key] = true;
        return true;
      }
      const proto = el.tagName === 'TEXTAREA'
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
      const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      el.focus();
      nativeSetter.call(el, String(value));
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.blur();
      usedFields.add(el);
      report.filled[key] = true;
      return true;
    }
    function selectNative(key, fieldPattern, optionPattern) {
      for (const select of Array.from(document.querySelectorAll('select'))) {
        const text = fieldText(select);
        if (!fieldPattern.test(text)) continue;
        const opt = Array.from(select.options).find(o => optionPattern.test((o.textContent || '').trim()) || optionPattern.test(String(o.value || '').trim()));
        if (!opt) continue;
        select.value = opt.value;
        select.dispatchEvent(new Event('input', { bubbles: true }));
        select.dispatchEvent(new Event('change', { bubbles: true }));
        report.filled[key] = true;
        return true;
      }
      return false;
    }
    function clickRadio(key, optionPattern) {
      for (const radio of Array.from(document.querySelectorAll('input[type="radio"]')).filter(visible)) {
        const text = fieldText(radio);
        if (!optionPattern.test(text) && !optionPattern.test(String(radio.value || ''))) continue;
        if (!radio.checked) radio.click();
        report.filled[key] = true;
        return true;
      }
      return false;
    }
    const lineEditableFields = lineFields()
      .filter(el => {
        const text = fieldText(el);
        return !/tax id|\bioss\b|vat|phone|email|recipient|address|city|state|postcode|zip|pounds?|\blbs?\b|ounces?|\boz\b|weight/i.test(text);
      });
    const sequentialFallbackAllowed = lineRoot !== document && lineEditableFields.length >= 4 && lineEditableFields.length <= 12;
    const pickSequential = (predicate = () => true) => {
      if (!sequentialFallbackAllowed) return null;
      return lineEditableFields.find(el => !usedFields.has(el) && predicate(el, fieldText(el)));
    };
    const fillMissingFromOrder = () => {
      if (!report.filled.description) {
        fillInput('description', pickSequential((el, text) => /description|describe|contents?|item|what.*shipping/i.test(text) || /textarea|text|search|^$/i.test(String(el.type || 'text'))), c.description);
      }
      if (!report.filled.quantity) {
        fillInput('quantity', pickSequential((el, text) => /quantity|\bqty\b|units?|items?/i.test(text) || /number|tel|text|^$/i.test(String(el.type || 'text'))), c.quantity);
      }
      if (!report.filled.value) {
        fillInput('value', pickSequential((el, text) => /item.*value|declared.*value|total.*value|\bvalue\b|\bprice\b|cost/i.test(text) || /number|tel|text|^$/i.test(String(el.type || 'text'))), c.value);
      }
      if (!report.filled.hsCode) {
        fillInput('hsCode', pickSequential((el, text) => /harmoni[sz]|hs\s*code|tariff|commodity|code/i.test(text) || /text|search|number|tel|^$/i.test(String(el.type || 'text'))), c.hsCode);
      }
    };

    fillInput('description', findField([/description/, /describe/, /item.*contents?/, /what.*shipping/]), c.description);
    fillInput('quantity', findField([/quantity/, /\bqty\b/]), c.quantity);
    fillInput('value', findField([/item.*value/, /total.*value/, /\bvalue\b/, /\bprice\b/], [/retail/, /insurance/]), c.value);
    fillInput('hsCode', findField([/harmoni[sz]/, /hs\s*code/, /hs.*tariff/, /tariff/, /commodity/]), c.hsCode);
    fillMissingFromOrder();
    selectNative('originCountry', /country.*origin|origin.*country|origin/, /united states|^us$|^usa$/i);
    selectNative('contentsType', /contents?.*type|type.*contents?|customs.*type/, /merchandise/i);
    clickRadio('contentsType', /merchandise/i);
    if (c.iossNumber) {
      selectNative('taxIdType', /tax.*id.*type|id.*type|tax.*type|\bioss\b|vat/, /ioss|import.*one.*stop/i);
      clickRadio('taxIdType', /ioss|import.*one.*stop/i);
      fillInput('iossNumber', findIossField(), c.iossNumber);
    }

    for (const key of ['description', 'quantity', 'value', 'hsCode']) {
      if (!report.filled[key]) report.missing.push(key);
    }
    return report;
  }, customs);
  console.log(`Customs fill report: ${JSON.stringify(report)}`);
  const unchecked = await _ensureUpdateSavedPackageUnchecked(page);
  if (unchecked) console.log(`Unchecked Update saved package toggle (${unchecked})`);

  if (!report.filled.originCountry) {
    const selected = await _selectCustomsComboboxOption(page, /country.*origin|origin.*country|origin/, /united states|^us$|^usa$/);
    if (selected) console.log('Selected customs origin country via combobox');
  }
  if (!report.filled.contentsType) {
    const selected = await _selectCustomsComboboxOption(page, /contents?.*type|type.*contents?|customs.*type/, /merchandise/);
    if (selected) console.log('Selected customs contents type via combobox');
  }
  if (customs.iossNumber && !report.filled.taxIdType) {
    const selected = await _selectCustomsComboboxOption(page, /tax.*id.*type|id.*type|tax.*type|\bioss\b|vat/, /ioss|import.*one.*stop/);
    if (selected) {
      console.log('Selected customs tax ID type IOSS via combobox');
      await delay(600);
    }
  }
  if (customs.iossNumber && !report.filled.iossNumber) {
    const filled = await _fillCustomsIossNumber(page, customs.iossNumber);
    if (!filled) {
      throw new Error('Etsy IOSS number is required for this order, but Pirate Ship did not expose a visible IOSS/tax ID field to fill');
    }
  }

  if (report.missing.length) {
    const seenFields = (report.debug?.fields || [])
      .map(f => [f.name || f.id || f.placeholder || f.type || f.tag, f.label].filter(Boolean).join(': '))
      .filter(Boolean)
      .slice(0, 8)
      .join(' | ');
    const root = report.debug?.lineRoot ? ` Root: ${report.debug.lineRoot}` : '';
    const seen = seenFields ? ` Seen fields: ${seenFields}` : ` No visible customs inputs were found.${root}`;
    throw new Error(`Pirate Ship customs line item #1 could not be filled completely: missing ${report.missing.join(', ')}.${seen}`);
  }

  await delay(1000);

  if (customs.iossNumber) {
    const verified = await _verifyCustomsIossConfiguration(page, customs.iossNumber);
    if (!verified) {
      throw new Error('Pirate Ship did not retain the required Etsy IOSS number with the tax ID type set to IOSS');
    }
  }

  if (opts.submit !== false) {
    const submitted = await _clickVisibleButtonByText(page, /^(get rates|continue|save.*continue)$/, { timeoutMs: 10000 });
    if (submitted) console.log('Submitted customs form');
  }
  return true;
}

async function _completeCustomsAndGetRates(page, order) {
  const filled = await _fillCustomsFormIfPresent(page, order, { submit: false });
  if (!filled) return false;
  await delay(1000);
  const clicked = await _clickVisibleButtonByText(page, /^(get rates|continue|save.*continue)$/, { timeoutMs: 10000 });
  if (clicked) {
    console.log('Submitted customs form and clicked Get Rates');
    await delay(3000);
  }
  return clicked;
}

async function _prepareInternationalCustomsBeforeRates(page, order, context = 'shipment') {
  if (!_isInternationalOrder(order)) return false;

  const modified = await _ensureModifyPackageExpanded(page);
  if (modified.clicked) {
    console.log(`Clicked ${context} Modify package toggle before Get Rates`);
  } else if (!modified.found) {
    console.log(`${context} Modify package toggle not found before Get Rates; keeping validation fallback`);
  }

  const filled = await _fillCustomsFormIfPresent(page, order, { submit: false });
  if (filled) console.log(`Filled ${context} customs before Get Rates`);
  return filled;
}

async function _clickGetRatesThenHandleCustoms(page, order, context = 'shipment') {
  const iossRequired = _orderRequiresIoss(order);
  const before = await _checkRatesLoaded(page);
  if (before.loaded) {
    return iossRequired
      ? { ok: false, error: `${context} already has rates, so its Etsy IOSS field could not be positively verified` }
      : { ok: true };
  }

  const preparedCustoms = await _prepareInternationalCustomsBeforeRates(page, order, context);

  const clicked = await _clickVisibleButtonByText(page, /^(get rates|continue|save.*continue)$/, { timeoutMs: 10000 });
  if (!clicked) {
    const blocked = await _checkRatesLoaded(page);
    return { ok: false, error: blocked.reason || `${context} did not expose a Get Rates button` };
  }

  console.log(`Clicked ${context} Get Rates, checking for customs or validation blockers`);
  await delay(3000);

  const completed = await _completeCustomsAndGetRates(page, order);
  if (completed) console.log(`Re-clicked ${context} Get Rates after filling customs`);

  const loaded = await _waitForRatesLoaded(page, _isInternationalOrder(order) ? 120000 : 45000);
  if (!loaded.ok) return loaded;
  if (iossRequired && !preparedCustoms && !completed) {
    return { ok: false, error: `${context} generated rates without exposing a verifiable Etsy IOSS field` };
  }
  return {
    ok: true,
    iossAppliedAt: iossRequired ? Date.now() : null,
  };
}

async function _selectCustomsComboboxOption(page, fieldPattern, optionPattern) {
  const opened = await page.evaluate(({ fieldSource }) => {
    const fieldRe = new RegExp(fieldSource, 'i');
    const visible = (el) => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const fieldText = (el) => {
      const bits = [
        el.getAttribute('aria-label'),
        el.getAttribute('aria-labelledby'),
        el.getAttribute('placeholder'),
        el.textContent,
      ];
      let p = el.parentElement;
      for (let depth = 0; p && depth < 4; depth++, p = p.parentElement) {
        const text = (p.innerText || '').replace(/\s+/g, ' ').trim();
        if (text && text.length < 350) bits.push(text);
      }
      return bits.filter(Boolean).join(' ').toLowerCase();
    };
    const controls = Array.from(document.querySelectorAll('[role="combobox"], [aria-haspopup="listbox"], button'))
      .filter(visible);
    const control = controls.find(el => fieldRe.test(fieldText(el)));
    if (!control) return false;
    control.click();
    return true;
  }, { fieldSource: fieldPattern.source });
  if (!opened) return false;

  await delay(600);

  return page.evaluate(({ optionSource }) => {
    const optionRe = new RegExp(optionSource, 'i');
    const visible = (el) => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const options = Array.from(document.querySelectorAll('[role="option"], li, button, div'))
      .filter(visible)
      .filter(el => {
        const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
        return text && text.length < 120 && optionRe.test(text);
      });
    const option = options[0];
    if (!option) return false;
    option.click();
    return true;
  }, { optionSource: optionPattern.source });
}

// Detect whether the rates page has loaded. Returns { loaded: true } or
// { loaded: false, reason } where reason is a concise, human-readable
// explanation of what Pirateship is showing instead of rates.
const RATES_PAGE_RE = /Buy Label|Total Cost|Choose a Service|Ground Advantage|Priority Mail International|First.Class.*International|Priority Mail Express|Flat Rate|Simple Export Rate/i;

async function _checkRatesLoaded(page) {
  return page.evaluate((ratesRe) => {
    const text = document.body.innerText || '';
    if (new RegExp(ratesRe).test(text)) return { loaded: true };
    const visible = (el) => {
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const compact = (value) => String(value || '').replace(/\s+/g, ' ').trim();
    const fieldLabel = (el) => {
      const bits = [
        el.name,
        el.id,
        el.getAttribute('aria-label'),
        el.getAttribute('placeholder'),
      ];
      if (el.labels) {
        for (const label of el.labels) bits.push(label.textContent || '');
      }
      let p = el.parentElement;
      for (let depth = 0; p && depth < 3; depth++, p = p.parentElement) {
        const t = compact(p.innerText || '');
        if (t && t.length < 180) bits.push(t);
      }
      return compact(bits.filter(Boolean).join(' ')).slice(0, 140);
    };

    // Strip the Pirateship nav/sidebar chrome so diagnostics only capture
    // meaningful form content. The nav contains "Ship Single Upload Import
    // Rates Reports Settings Support Logout" — collapse it.
    const main = (() => {
      const el = document.querySelector('main') || document.querySelector('[role="main"]');
      return el ? (el.innerText || '') : text;
    })();
    const stripped = main.replace(/\s+/g, ' ').trim();

    // Detect known blockers in priority order and return a clear reason.
    const alertTexts = Array.from(document.querySelectorAll('[role="alert"]'))
      .filter(visible)
      .map(el => compact(el.innerText || el.textContent || ''))
      .filter(t => t && t.length < 300)
      .filter((t, i, arr) => arr.indexOf(t) === i)
      .slice(0, 3);
    if (alertTexts.length) {
      return { loaded: false, reason: `Pirateship form validation: ${alertTexts.join(' | ')}` };
    }

    const invalidFields = Array.from(document.querySelectorAll('input, textarea, select'))
      .filter(visible)
      .filter(el => el.matches(':invalid') || el.getAttribute('aria-invalid') === 'true' || !!el.validationMessage)
      .map(el => fieldLabel(el) || el.validationMessage || el.name || el.id || el.tagName)
      .filter(Boolean)
      .filter((t, i, arr) => arr.indexOf(t) === i)
      .slice(0, 5);
    if (invalidFields.length) {
      return { loaded: false, reason: `Pirateship form has invalid or missing fields: ${invalidFields.join(', ')}` };
    }

    const rateButtons = Array.from(document.querySelectorAll('button'))
      .filter(visible)
      .filter(b => /^(get rates|continue|save.*continue)$/i.test(compact(b.textContent || '')));
    const disabledRateButton = rateButtons.find(b => b.disabled || b.getAttribute('aria-disabled') === 'true');
    if (disabledRateButton) {
      return { loaded: false, reason: `Pirateship ${compact(disabledRateButton.textContent || 'Get Rates')} button is disabled; a required shipment/customs field is still missing` };
    }

    if (/customs information|package contents|customs declaration|HS tariff|commercial invoice|country of origin|contents type|item value/i.test(text)) {
      return { loaded: false, reason: 'Pirateship is asking for customs information — international orders may need manual customs details before rates can be generated' };
    }
    if (/prohibited|restricted.*item|can.t ship.*international|not available.*international|not eligible/i.test(text)) {
      return { loaded: false, reason: 'Pirateship says this shipment type is not available for international delivery' };
    }
    if (/address.*(invalid|error|not found|could not be verified|undeliverable)/i.test(text)) {
      const m = text.match(/address[^.!?\n]{0,80}(invalid|error|not found|could not be verified|undeliverable)[^.!?\n]{0,40}/i);
      return { loaded: false, reason: m ? `Address problem: ${m[0].trim()}` : 'Pirateship flagged the shipping address as invalid' };
    }
    if (/error|something went wrong|unable to/i.test(text)) {
      const m = text.match(/(error|something went wrong|unable to)[^.!?\n]{0,80}/i);
      return { loaded: false, reason: m ? `Pirateship error: ${m[0].trim()}` : 'Pirateship encountered an error' };
    }
    // Still on the shipment form (address filled, Get Rates not submitted or
    // Pirateship didn't advance). Detect by form-page markers.
    if (/Shipment Details|Package Details|Ship From|Get Rates/i.test(text)) {
      const isIntl = /Canada|Mexico|United Kingdom|Australia|France|Germany|Japan|international/i.test(text);
      if (isIntl) {
        return { loaded: false, reason: `International order — Pirateship did not advance past the shipment form. Page shows: ${stripped.slice(0, 250)}` };
      }
      return { loaded: false, reason: 'Pirateship stayed on the shipment form and did not show rates — the Get Rates click may not have registered' };
    }

    return { loaded: false, reason: `Pirateship showed an unexpected page: ${stripped.slice(0, 120)}` };
  }, RATES_PAGE_RE.source);
}

async function _reopenSavedDraftShipmentDetails(page, context = 'saved draft') {
  const clicked = await page.evaluate(() => {
    const visible = (el) => {
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const compact = (value) => String(value || '').replace(/\s+/g, ' ').trim();
    const controls = Array.from(document.querySelectorAll('button, a, [role="button"]'))
      .filter(visible)
      .filter(el => !el.disabled && el.getAttribute('aria-disabled') !== 'true')
      .map(el => ({ el, label: compact(el.textContent || el.getAttribute('aria-label') || '') }))
      .filter(({ label }) => /^(previous step|shipment details)$/i.test(label))
      .sort((a, b) => (/^previous step$/i.test(a.label) ? -1 : 1) - (/^previous step$/i.test(b.label) ? -1 : 1));
    const control = controls[0];
    if (!control) return null;
    control.el.scrollIntoView({ block: 'center', inline: 'center' });
    control.el.click();
    return /^previous step$/i.test(control.label) ? 'previous-step' : 'shipment-details';
  });
  if (!clicked) {
    return { ok: false, error: `${context} could not reopen Shipment Details to apply Etsy IOSS` };
  }

  const started = Date.now();
  while (Date.now() - started < 30000) {
    const state = await page.evaluate((ratesRe) => {
      const visible = (el) => {
        if (!el) return false;
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
      };
      const compact = (value) => String(value || '').replace(/\s+/g, ' ').trim();
      const text = document.body.innerText || '';
      const ratesLoaded = new RegExp(ratesRe).test(text);
      const actionReady = Array.from(document.querySelectorAll('button, [role="button"]'))
        .filter(visible)
        .some(el => /^(get rates|continue|save.*continue)$/i.test(compact(el.textContent || el.getAttribute('aria-label') || '')));
      const shipmentFieldReady = Array.from(document.querySelectorAll('input, textarea, select, [role="combobox"]'))
        .filter(visible)
        .some(el => /shipToAddress|destination|package|customs|tax|ioss/i.test([
          el.name,
          el.id,
          el.getAttribute('aria-label'),
          el.getAttribute('placeholder'),
        ].filter(Boolean).join(' ')));
      return { ratesLoaded, formReady: actionReady || shipmentFieldReady };
    }, RATES_PAGE_RE.source);
    if (!state.ratesLoaded && state.formReady) return { ok: true, control: clicked };
    await delay(500);
  }
  return { ok: false, error: `${context} did not return to an editable Shipment Details form` };
}

async function _refreshSavedDraftIossAndRates(page, order, context = 'saved draft') {
  if (!_orderRequiresIoss(order)) return { ok: true, iossAppliedAt: null };
  const reopened = await _reopenSavedDraftShipmentDetails(page, context);
  if (!reopened.ok) return reopened;
  const refreshed = await _clickGetRatesThenHandleCustoms(page, order, context);
  if (!refreshed.ok) return refreshed;
  if (!Number.isFinite(Number(refreshed.iossAppliedAt))) {
    return { ok: false, error: `${context} regenerated rates without proof that Etsy IOSS was applied` };
  }
  return { ok: true, iossAppliedAt: Number(refreshed.iossAppliedAt) };
}


async function _waitForRatesLoaded(page, timeoutMs = 120000) {
  const started = Date.now();
  let lastCheck = null;
  let stableBlocker = null;
  let stableBlockerCount = 0;
  while (Date.now() - started < timeoutMs) {
    lastCheck = await _checkRatesLoaded(page);
    const processing = await page.evaluate(() => /Getting Rates|Loading Rates|Calculating Rates/i.test(document.body.innerText || ''));
    if (lastCheck.loaded) {
      if (!processing) return { ok: true };
    } else if (!processing && lastCheck.reason && /Pirateship form validation|invalid or missing fields|button is disabled|asking for customs information|shipment type is not available|Address problem|Pirateship error/i.test(lastCheck.reason)) {
      if (lastCheck.reason === stableBlocker) {
        stableBlockerCount += 1;
      } else {
        stableBlocker = lastCheck.reason;
        stableBlockerCount = 1;
      }
      if (stableBlockerCount >= 2) return { ok: false, error: lastCheck.reason };
    } else {
      stableBlocker = null;
      stableBlockerCount = 0;
    }
    await delay(1000);
  }
  return { ok: false, error: lastCheck?.reason || 'Rates page did not load' };
}

async function _clickVisibleButtonByText(page, pattern, opts = {}) {
  const timeoutMs = Math.max(0, Number(opts.timeoutMs) || 0);
  const started = Date.now();
  let last = false;

  do {
    last = await page.evaluate((source) => {
      const re = new RegExp(source, 'i');
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
      };
      const enabled = (el) => !el.disabled && el.getAttribute('aria-disabled') !== 'true';
      const btn = Array.from(document.querySelectorAll('button'))
        .find(b => visible(b) && enabled(b) && re.test((b.textContent || '').trim()));
      if (btn) { btn.click(); return true; }
      return false;
    }, pattern.source);
    if (last || Date.now() - started >= timeoutMs) return last;
    await delay(300);
  } while (true);
}

async function _savedDraftMatchesOrder(page, order) {
  if (!order) return true;
  const rawId = String(order.orderId || order.id || '').trim();
  const platformPrefix = `${String(order.platform || '').trim()}-`;
  const id = !order.orderId && platformPrefix.length > 1 && rawId.startsWith(platformPrefix)
    ? rawId.slice(platformPrefix.length)
    : rawId;
  const address = order.shippingAddress || {};
  const tokens = {
    id,
    name: String(order.customerName || address.name || '').trim(),
    line1: String(address.line1 || '').trim(),
    postcode: String(address.zip || address.postcode || '').split('-')[0].trim(),
  };
  for (let attempt = 0; attempt < 10; attempt++) {
    const matches = await page.evaluate((expected) => {
      const text = (document.body.innerText || '').toLowerCase();
      if (expected.id && expected.id.length >= 4) {
        const escapedId = expected.id.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (new RegExp(`(^|[^a-z0-9])${escapedId}(?=[^a-z0-9]|$)`).test(text)) return true;
      }
      if (!expected.name || !text.includes(expected.name.toLowerCase())) return false;
      const addressTokens = [expected.line1, expected.postcode].filter(Boolean);
      return addressTokens.length > 0
        && addressTokens.some(token => text.includes(token.toLowerCase()));
    }, tokens);
    if (matches) return true;
    await delay(300);
  }
  return false;
}

// Re-scrape rates from a saved Pirateship rates/batch page URL. Used by the
// re-fetch path in getRatesForOrder — once Pirateship moves an order off
// /import the only stable handle is the URL we captured the first time. If
// the page still renders rates we return the same shape getRatesForOrder
// would, including the purchaseUrl (so the modal's "reopen" link stays
// valid). If the page no longer shows rates we return { error } and the
// caller falls back to the /import flow.
async function _fetchRatesFromSavedUrl(page, savedUrl, order = null) {
  await page.goto(savedUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });

  const bodyText = await page.evaluate(() => document.body.innerText.slice(0, 600));
  if (/Ahoy, Captain|log me in/i.test(bodyText)) {
    return { error: 'Not logged into Pirateship' };
  }

  let ratesLoaded = false;
  for (let i = 0; i < 10; i++) {
    await delay(1000);
    const check = await _checkRatesLoaded(page);
    if (check.loaded) { ratesLoaded = true; break; }
  }

  // Never reopen or mutate a saved draft until it is positively bound to
  // the requested order. A stale URL must not receive another order's IOSS.
  if (order && !(await _savedDraftMatchesOrder(page, order))) {
    const label = order.customerName || order.shippingAddress?.name || order.id;
    return { error: `Saved rates page does not match ${label}` };
  }

  let iossAppliedAt = null;
  if (ratesLoaded && order && _orderRequiresIoss(order)) {
    const refreshed = await _refreshSavedDraftIossAndRates(page, order, 'saved draft');
    if (!refreshed.ok) return { error: refreshed.error };
    ratesLoaded = true;
    iossAppliedAt = refreshed.iossAppliedAt;
  } else if (!ratesLoaded && order) {
    const recovered = await _clickGetRatesThenHandleCustoms(page, order, 'saved draft');
    if (!recovered.ok) return { error: recovered.error || 'Saved rates page did not render rates' };
    ratesLoaded = true;
    iossAppliedAt = recovered.iossAppliedAt || null;
  }
  if (!ratesLoaded) return { error: 'Saved rates page did not render rates' };
  if (order && _orderRequiresIoss(order) && !Number.isFinite(Number(iossAppliedAt))) {
    return { error: 'Saved rates page did not provide proof that Etsy IOSS was applied' };
  }

  const scraped = await _scrapeRatesPage(page);
  const result = _toRateResult(scraped);
  if (result.error) return result;
  // Preserve the URL we landed on so the operator can reopen the same page.
  result.purchaseUrl = page.url();
  result.pirateshipRateSource = 'saved-draft';
  if (Number.isFinite(Number(iossAppliedAt))) result.iossAppliedAt = Number(iossAppliedAt);
  return result;
}

// Last-ditch lookup for the rate re-fetch path. If we don't have a saved
// purchaseUrl (prior fetch never persisted one, e.g. crashed before return)
// AND /import no longer shows the order (Pirateship pulled it off after the
// previous Get Rates click), the row is sitting on /ship with status
// "Processing — Input Needed". That row exposes an anchor with text
// "Input Needed" and href "/batch/<id>" — navigating there re-renders the
// same rates page _fetchRatesFromSavedUrl already knows how to scrape.
// Returns the absolute batch URL or null.
async function _findInputNeededBatchUrl(page, customerName) {
  try {
    await page.goto('https://ship.pirateship.com/ship', { waitUntil: 'domcontentloaded', timeout: 30000 });
  } catch {
    return null;
  }
  for (let attempt = 0; attempt < 16; attempt++) {
    await delay(500);
    const href = await page.evaluate((name) => {
      const lower = name.toLowerCase();
      const anchors = Array.from(document.querySelectorAll('a[href^="/batch/"]'));
      for (const a of anchors) {
        const text = (a.textContent || '').trim();
        if (!/^Input Needed$/i.test(text)) continue;
        let cur = a;
        for (let depth = 0; depth < 12; depth++) {
          if (!cur.parentElement) break;
          cur = cur.parentElement;
          if ((cur.textContent || '').toLowerCase().includes(lower)) {
            return a.getAttribute('href');
          }
        }
      }
      return null;
    }, customerName);
    if (href) return new URL(href, page.url()).toString();
  }
  return null;
}

async function getRatesForOrder(page, order, config) {
  const { customerName, shippingAddress, packageSize } = order;
  const searchTerm = customerName || shippingAddress?.name || '';

  if (!searchTerm) {
    return { error: 'No customer name to search' };
  }

  // Re-fetch path. Once we've already pulled rates for this order, Pirateship
  // moves the row off /import onto a batch/rates page; searching /import for
  // the name will (correctly) return nothing. The rates page lives at the
  // saved purchaseUrl, so navigate there first and try to scrape. If it's
  // still a live rates page we're done — same prices, same purchaseUrl so the
  // operator can reopen it later. If the page doesn't render rates (draft
  // expired, redirect, etc.), fall through to the /import flow.
  if (order.purchaseUrl) {
    try {
      const reused = await _fetchRatesFromSavedUrl(page, order.purchaseUrl, order);
      if (reused && !reused.error) {
        console.log(`Reused saved rates page for ${searchTerm}`);
        return reused;
      }
      console.log(`Saved purchaseUrl did not render rates (${reused?.error || 'unknown'}); falling back to /import`);
    } catch (e) {
      console.log(`Saved purchaseUrl threw (${e.message}); falling back to /import`);
    }
  }

  try {
    // Navigate to import page
    await page.goto(PIRATESHIP_IMPORT_URL, { waitUntil: 'networkidle2', timeout: 30000 });
    await delay(2000);

    // Check if logged in
    const content = await page.content();
    if (content.includes('Ahoy, Captain') || content.includes('log me in')) {
      return { error: 'Not logged into Pirateship' };
    }

    // Search for the customer. Pirateship's /import page used to expose the
    // search input via placeholder="Search…" — that's gone now, and the live
    // input is keyed only by data-testid. Without a hit the search step
    // silently no-op'd, leaving us scanning whatever 10 rows the default page
    // size happened to show — so an order on page 2 (e.g. Daniel Silva,
    // 2026-05-10) would always return "not found" even though the entry was
    // sitting right there. Try the new selector first, fall back to the old
    // placeholder probe for older Pirateship deployments.
    const searchInput = await page.$('input[data-testid="search-bar"]')
                       || await page.$('input[placeholder*="Search"]');
    if (searchInput) {
      await searchInput.click({ clickCount: 3 });
      await searchInput.type(searchTerm);
      console.log(`Searching for: ${searchTerm}`);
    } else {
      console.log(`Warning: search input not found, scanning visible rows for ${searchTerm}`);
    }

    // Poll for the searched row to appear. Pirateship's /import page renders
    // asynchronously — sometimes the row isn't there after a fixed delay
    // (slow filter, just-imported order, etc.). Retry the row lookup up to
    // ~8s before giving up, so a one-off render race doesn't surface as
    // "not found" even though the entry is sitting in the table.
    let clicked = false;
    let diag = null;
    const maxAttempts = 16; // ~8s at 500ms each
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      await delay(500);
      const result = await page.evaluate((name) => {
        const rows = document.querySelectorAll('tr, [role="row"]');
        for (const row of rows) {
          if (row.textContent && row.textContent.includes(name)) {
            const getRatesBtn = row.querySelector('button');
            if (getRatesBtn && getRatesBtn.textContent.includes('Get Rates')) {
              getRatesBtn.click();
              return { clicked: true };
            }
          }
        }

        const allButtons = document.querySelectorAll('button');
        for (const btn of allButtons) {
          if (btn.textContent && btn.textContent.includes('Get Rates')) {
            const parent = btn.closest('tr') || btn.parentElement?.parentElement;
            if (parent && parent.textContent && parent.textContent.includes(name)) {
              btn.click();
              return { clicked: true };
            }
          }
        }

        // Never click an unmatched sole result. A retained Pirate Ship filter
        // can leave another customer's row as the only visible button.
        const getRatesBtns = Array.from(allButtons).filter(b => b.textContent?.includes('Get Rates'));
        return {
          clicked: false,
          rowCount: rows.length,
          getRatesBtnCount: getRatesBtns.length,
        };
      }, searchTerm);

      if (result.clicked) {
        clicked = true;
        break;
      }
      diag = result;
    }

    if (!clicked) {
      // /import came up empty. The order may have been Get-Rates'd previously
      // without a purchaseUrl persisting — check the /ship grid for an
      // "Input Needed" row matching this customer and reuse its batch URL.
      const inputNeededUrl = await _findInputNeededBatchUrl(page, searchTerm);
      if (inputNeededUrl) {
        console.log(`Found "${searchTerm}" on /ship as Input Needed → ${inputNeededUrl}`);
        const reused = await _fetchRatesFromSavedUrl(page, inputNeededUrl, order);
        if (reused && !reused.error) return reused;
        console.log(`Input Needed batch URL did not render rates (${reused?.error || 'unknown'})`);
      }
      const diagStr = diag
        ? ` (rows=${diag.rowCount}, getRatesBtns=${diag.getRatesBtnCount} after ${maxAttempts * 500}ms)`
        : '';
      return { error: `Order for "${searchTerm}" not found in Pirateship import${diagStr}` };
    }

    console.log('Clicked Get Rates on order row');
    await delay(2000);

    // Now on package selection page - select the right package size
    if (packageSize && packageSize !== 'suggested') {
      const pkgText = PACKAGE_MAP[packageSize];
      if (pkgText) {
        // Find and click the package dropdown, then select option
        const selected = await page.evaluate((text) => {
          const options = document.querySelectorAll('option');
          for (const opt of options) {
            if (opt.textContent && opt.textContent.includes(text)) {
              opt.selected = true;
              opt.parentElement.dispatchEvent(new Event('change', { bubbles: true }));
              return true;
            }
          }
          return false;
        }, pkgText);

        if (selected) {
          console.log(`Selected package: ${pkgText}`);
          await delay(500);
        }
      }
    }

    // International Etsy orders must expose an editable customs form so the
    // persisted IOSS value and the IOSS tax-ID type can both be verified
    // before the rates draft is generated.
    const rateStep = await _clickGetRatesThenHandleCustoms(page, order, 'import shipment');
    if (!rateStep.ok) return { error: rateStep.error || 'Rates page did not load' };

    // Scrape the rates via the DOM-based shared helper.
    const scraped = await _scrapeRatesPage(page);
    const result = _toRateResult(scraped);

    // Capture the rates-page URL so purchaseLabel can navigate straight here
    // later. We intentionally do NOT cancel/delete the draft — Pirateship
    // moves the row out of /import after Get Rates, so re-running the search
    // flow wouldn't find it. The saved URL is the only stable handle.
    if (!result.error) {
      result.purchaseUrl = page.url();
      result.pirateshipRateSource = 'import';
      if (Number.isFinite(Number(rateStep.iossAppliedAt))) {
        result.iossAppliedAt = Number(rateStep.iossAppliedAt);
      }
    }

    return result;

  } catch (e) {
    return { error: e.message };
  }
}

/**
 * Single-shipment rate fetch for orders Pirateship doesn't have via
 * integrations (Medusa today). Fills the recipient address via "Paste
 * Address", selects a saved package preset, clicks Get Rates, scrapes the
 * rates panel, then cancels & deletes so no label is ever purchased.
 *
 * `order` shape: {
 *   id, packageSize, customerName,
 *   shippingAddress: { name, line1, line2, city, state, zip, country, email?, phone?, company? }
 * }
 *
 * Returns: { rates: [{carrier, service, price, deliveryDate?}] } | { error: '...' }
 */
// Map a service name to its carrier. Pirateship doesn't label carrier
// separately on the selected rate card; we derive it from the prefix.
function _inferCarrier(service) {
  if (!service) return null;
  const s = service.toLowerCase();
  if (s.startsWith('ups')) return 'UPS';
  if (s.startsWith('fedex')) return 'FedEx';
  if (/ground advantage|priority mail|first[- ]class|usps/.test(s)) return 'USPS';
  return null;
}

// Adapter: turn the DOM-scraped record into the legacy { rates: [...] }
// shape the existing UI expects, plus the richer fields the new modal will
// use. `price` on the legacy entry is the discount price (what we actually
// pay), not the crossed-out retail figure.
function _toRateResult(scraped) {
  if (!scraped || (!scraped.totalPrice && !scraped.selected)) {
    return { error: 'Rates page rendered but no rates parsed' };
  }
  const sel = scraped.selected || {};
  const price = scraped.totalPrice || sel.discountPrice;
  const carrier = _inferCarrier(sel.service);
  const legacy = price ? [{
    carrier,
    service: sel.service || null,
    price,
    deliveryDate: sel.deliveryDate || null,
  }] : [];
  return {
    rates: legacy,
    selected: sel.service ? { ...sel, carrier } : null,
    alternatives: scraped.alternatives || [],
    totalPrice: scraped.totalPrice,
    retailPrice: scraped.retailPrice,
  };
}

/**
 * Scrape Pirateship's rates page into a structured record. Both /import and
 * /ship/single land on the same page after Get Rates, so this is shared.
 *
 * Returns the *selected* rate (Pirateship picks "Best" by default), the
 * canonical price Pirateship will charge (the discounted price, not the
 * crossed-out retail one), and the list of alternative service names so
 * the UI can surface context. If the page didn't render rates we return
 * { error }.
 *
 * Stable anchors used:
 *   [data-testid^="rate-group-select-"]   — the rate group wrapper
 *   [data-testid="complete-price-wrapper"] — the cost we will actually pay
 *   .rate[class*="rate-"]                  — the currently-selected rate card
 *
 * Emotion-css hashes (e.g. e1jna722) are deliberately avoided — they
 * change across Pirateship deployments and would break the scraper.
 */
async function _scrapeRatesPage(page) {
  return await page.evaluate(() => {
    const out = { selected: null, alternatives: [], totalPrice: null, retailPrice: null };

    // Canonical "this is what we will pay" — defended by testid.
    const wrap = document.querySelector('[data-testid="complete-price-wrapper"]');
    if (wrap) {
      const m = (wrap.textContent || '').match(/\$(\d+(?:\.\d{2})?)/);
      if (m) out.totalPrice = m[1];
    }

    // The currently-selected rate card (carries service name + delivery + tag).
    const selectedCard = document.querySelector('.rate[class*="rate-"]');
    if (selectedCard) {
      const text = (selectedCard.textContent || '').trim();
      // Service name is the text up to "Best" / "Cheapest" / a $ sign / "Zone".
      const nameMatch = text.match(/^(.+?)(?=Best|Cheapest|Zone|Save|\$)/);
      const service = nameMatch ? nameMatch[1].trim() : text.slice(0, 40);
      const tagMatch = text.match(/\b(Best|Cheapest)\b/);
      const deliveryMatch = text.match(/Estimated delivery\s+([^•$]+?)(?=\s*Save|\s*\$|$)/i);
      const retailMatch = text.match(/\$(\d+\.\d{2})\s*retail/i);
      // The non-retail $ amount on the card is the discounted price; matches totalPrice usually.
      const allDollar = [...text.matchAll(/\$(\d+\.\d{2})/g)].map(m => m[1]);
      const discount = allDollar.find(p => !retailMatch || p !== retailMatch[1]) || (allDollar[0] || null);

      out.selected = {
        service,
        tag: tagMatch ? tagMatch[1] : null,
        deliveryDate: deliveryMatch ? deliveryMatch[1].trim() : null,
        retailPrice: retailMatch ? retailMatch[1] : null,
        discountPrice: discount,
      };
      if (retailMatch) out.retailPrice = retailMatch[1];
    }

    // Alternative service names from the rate-group selector. Pirateship's
    // selector concatenates them with no separators, so we walk individual
    // option-like children rather than splitting the text.
    const group = document.querySelector('[data-testid^="rate-group-select-"]');
    if (group) {
      // Children that look like a service option: anything with text and not
      // a price. Pirateship uses div role=button or plain divs depending on
      // build, so we sample by visible direct descendants.
      const seen = new Set();
      const walker = document.createTreeWalker(group, NodeFilter.SHOW_ELEMENT, null);
      let n;
      while ((n = walker.nextNode())) {
        const t = (n.textContent || '').trim();
        if (!t || t.length > 60) continue;
        if (/^\$/.test(t) || /^Zone\b/.test(t) || /^Best$|^Cheapest$/.test(t)) continue;
        // A service-name leaf node typically has 1-3 word characters before "®" / digit
        if (/^(USPS|UPS|FedEx|Ground|Priority|First[- ]Class|Mail|Next Day|2nd Day|3 Day|Express|Saver)/i.test(t) && !seen.has(t)) {
          seen.add(t);
          out.alternatives.push(t);
        }
      }
    }

    return out;
  });
}

async function getRatesViaSingleShipment(page, order, _config) {
  const addr = order.shippingAddress || {};
  if (!addr.line1 || !addr.city || !addr.state || !addr.zip) {
    return { error: `Incomplete shipping address: ${JSON.stringify(addr)}` };
  }
  const recipientName = addr.name || order.customerName || '';
  if (!recipientName) {
    return { error: 'No recipient name' };
  }

  try {
    // 1. Land on /ship/single
    await page.goto(PIRATESHIP_SINGLE_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await delay(3000);

    const bodyText = await page.evaluate(() => document.body.innerText.slice(0, 600));
    if (/Ahoy, Captain|log me in/i.test(bodyText)) {
      return { error: 'Not logged into Pirateship' };
    }
    if (!/Create a Shipping Label/i.test(bodyText)) {
      return { error: 'Single-shipment page did not render — unexpected layout' };
    }

    // 2. Paste recipient address. Standard postal block; Pirateship's parser
    // fills name/company/address1/city/state/zip/country in one shot.
    const pasteText = [
      recipientName,
      addr.company || '',
      addr.line1,
      addr.line2 || '',
      `${addr.city}, ${addr.state} ${addr.zip}`,
      addr.country || 'US',
    ].filter(Boolean).join('\n');

    const pasteOpened = await page.evaluate(() => {
      const b = Array.from(document.querySelectorAll('button')).find(b => /paste address/i.test(b.textContent || ''));
      if (b) { b.click(); return true; }
      return false;
    });
    if (!pasteOpened) return { error: 'Paste Address button not found' };
    await delay(1000);

    const ta = await page.$('textarea[name="pasteAddress.address"]');
    if (!ta) return { error: 'Paste textarea did not render' };
    await ta.click();
    await ta.type(pasteText, { delay: 8 });
    // Pirateship parses on blur. Click outside to trigger, then settle.
    await page.evaluate(() => document.body.click());
    await delay(2500);

    // 3. Verify the parser actually filled the structured fields. If not,
    // bail loudly — better to surface a parse failure than ship to the
    // wrong address.
    const filled = await page.evaluate(() => ({
      fullName: document.querySelector('input[name="shipToAddress.fullName"]')?.value || '',
      address1: document.querySelector('input[name="shipToAddress.address1"]')?.value || '',
      city: document.querySelector('input[name="shipToAddress.city"]')?.value || '',
      regionCode: document.querySelector('input[name="shipToAddress.regionCode"]')?.value || '',
      postcode: document.querySelector('input[name="shipToAddress.postcode"]')?.value || '',
    }));
    if (!filled.fullName || !filled.address1 || !filled.city || !filled.postcode) {
      return { error: `Address paste did not parse: ${JSON.stringify(filled)}` };
    }
    // Postcode mismatch (e.g. ZIP+4 collapsed) is OK; city/state/zip mismatch is not.
    const zipPrefix = (filled.postcode || '').split('-')[0];
    const expectZip = (addr.zip || '').split('-')[0];
    if (zipPrefix !== expectZip) {
      return { error: `Parsed zip "${filled.postcode}" doesn't match expected "${addr.zip}"` };
    }

    // 4. Optional: fill phone/email if present. Both are optional on Pirateship.
    if (addr.phone) {
      await page.evaluate((v) => {
        const el = document.querySelector('input[name="shipToAddress.phone"]');
        if (el) {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(el, v);
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }, addr.phone);
    }
    if (addr.email) {
      await page.evaluate((v) => {
        const el = document.querySelector('input[name="shipToAddress.email"]');
        if (el) {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(el, v);
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }, addr.email);
    }

    // 5. Select package preset. If 'suggested' (or unset), keep Pirateship's
    // saved default — it's already showing in the combo.
    if (order.packageSize && order.packageSize !== 'suggested') {
      const pkgText = PACKAGE_MAP[order.packageSize];
      if (!pkgText) return { error: `Unknown package size: ${order.packageSize}` };

      // Open the package combo. It's a React Aria DIV[role=combobox] whose
      // text shows the current preset name + dimensions. Match it by text.
      const opened = await page.evaluate(() => {
        const combos = Array.from(document.querySelectorAll('[role="combobox"]'));
        const pkg = combos.find(c => /\d+x\d+x\d+|small|medium|large|xl/i.test(c.textContent || ''));
        if (!pkg) return false;
        pkg.click();
        return true;
      });
      if (!opened) return { error: 'Package combo not found' };
      await delay(900);

      const selected = await page.evaluate((target) => {
        const lbs = Array.from(document.querySelectorAll('[role="listbox"]')).filter(l => l.offsetParent !== null);
        for (const lb of lbs) {
          const opts = Array.from(lb.querySelectorAll('[role="option"]'));
          const opt = opts.find(o => (o.textContent || '').trim().startsWith(target));
          if (opt) { opt.click(); return true; }
        }
        return false;
      }, pkgText);
      if (!selected) return { error: `Package preset "${pkgText}" not in list` };
      await delay(1200);
    }

    // 6-7. Generate rates through the same customs/IOSS verifier as imported
    // orders. Replacement orders use this single-shipment path, so they must
    // return the same durable proof timestamp before purchase can proceed.
    const rateStep = await _clickGetRatesThenHandleCustoms(page, order, 'single shipment');
    if (!rateStep.ok) return { error: rateStep.error || 'Rates page did not load' };

    // 8. Scrape rates from the DOM (shared with /import flow).
    const scraped = await _scrapeRatesPage(page);
    const result = _toRateResult(scraped);

    // 9. Capture rates-page URL so purchaseLabel can navigate straight here
    // later. We deliberately leave the draft in place — Pirateship moves it
    // out of /ship/single after Get Rates, and the saved URL is the only
    // stable handle for the eventual Buy Label click.
    if (!result.error) {
      result.purchaseUrl = page.url();
      result.pirateshipRateSource = 'single';
      if (Number.isFinite(Number(rateStep.iossAppliedAt))) {
        result.iossAppliedAt = Number(rateStep.iossAppliedAt);
      }
    }

    return result;
  } catch (e) {
    return { error: e.message };
  }
}

// Tracking-number heuristics — same patterns the cost backfill scraper uses.
// Used to validate what we read from the success page actually looks like a
// real tracking number before we commit it to the order ledger.
const TRACKING_PATTERNS = [
  /\b9\d{21}\b/,                    // USPS domestic (22 digits, leading 9)
  /\b1Z[A-Z0-9]{16}\b/,             // UPS 1Z...
  /\b[A-Z]{2}\d{9}[A-Z]{2}\b/,      // USPS international LM...US
  /\b\d{20,22}\b/,                  // generic 20-22 digit fallback
];

function _extractTrackingNumber(text) {
  for (const re of TRACKING_PATTERNS) {
    const m = text.match(re);
    if (m) return m[0];
  }
  return null;
}

// Public tracking URL by carrier guess. Falls back to USPS if uncertain;
// the Medusa shipment endpoint requires a tracking_url string, so we always
// return one when we have a tracking number.
function _trackingUrlFor(trackingNumber) {
  if (!trackingNumber) return null;
  if (/^1Z/.test(trackingNumber)) return `https://www.ups.com/track?tracknum=${trackingNumber}`;
  if (/^[A-Z]{2}\d{9}[A-Z]{2}$/.test(trackingNumber)) return `https://tools.usps.com/go/TrackConfirmAction?tLabels=${trackingNumber}`;
  return `https://tools.usps.com/go/TrackConfirmAction?tLabels=${trackingNumber}`;
}

/**
 * Navigate to a Pirateship batch URL and capture the label PDF bytes.
 *
 * Pirateship's "Print Label" button on /batch/<id> opens a print modal that
 * triggers an automatic GET to
 *   https://ship.pirateship.com/download/download/download_id/<id>/force/0/label.pdf
 * returning Content-Type: application/pdf. We attach a response listener,
 * click the button, and resolve with the PDF buffer.
 *
 * Used both at the end of purchaseLabel (fresh purchase landed on /batch/<id>)
 * and for reprints driven from a saved purchaseUrl.
 *
 * Returns: { ok: true, pdfBuffer, url } | { ok: false, error }
 */
async function fetchLabelPdf(page, batchUrl) {
  // Pirateship's analytics keep firing forever, so networkidle2 times out
  // on slow connections. domcontentloaded + an explicit poll for the Print
  // Label button is the reliable signal that the React app has hydrated.
  await page.goto(batchUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });

  // Poll up to 15s for the Print Label button to mount. Also catch the
  // not-logged-in case so we surface it cleanly instead of timing out.
  let buttonReady = false;
  for (let i = 0; i < 30; i++) {
    const state = await page.evaluate(() => {
      const text = document.body.innerText.slice(0, 400);
      const notLoggedIn = /Ahoy, Captain|log me in/i.test(text);
      const hasBtn = Array.from(document.querySelectorAll('button'))
        .some(b => /^(re)?print label$/i.test((b.textContent || '').trim()));
      return { notLoggedIn, hasBtn };
    });
    if (state.notLoggedIn) return { ok: false, error: 'Not logged into Pirateship' };
    if (state.hasBtn) { buttonReady = true; break; }
    await delay(500);
  }
  if (!buttonReady) {
    return { ok: false, error: 'Print Label button did not render within 15s' };
  }

  // Capture only the PDF URL from network events. We can't use resp.buffer()
  // because Chrome's built-in PDF viewer extension claims the response body
  // before puppeteer can read it. Instead we re-fetch the URL via the page's
  // authenticated session, which bypasses the viewer hand-off.
  const pdfUrl = await new Promise(async (resolve) => {
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      page.off('response', onResp);
      clearTimeout(timer);
      resolve(val);
    };
    const onResp = (resp) => {
      const url = resp.url();
      const ct = (resp.headers()['content-type'] || '').toLowerCase();
      if (/\/download\/download_id\/\d+\/force\/0\/label\.pdf$/.test(url) && ct.includes('pdf')) {
        finish(url);
      }
    };
    page.on('response', onResp);
    const timer = setTimeout(() => finish(null), 20000);

    const clicked = await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button'))
        .find(b => /^(re)?print label$/i.test((b.textContent || '').trim()));
      if (btn) { btn.click(); return true; }
      return false;
    });
    if (!clicked) finish(null);
  });

  if (!pdfUrl) {
    return { ok: false, error: 'No label PDF URL observed within 20s of clicking Print Label' };
  }

  // Re-fetch with the page's cookies. force/1 forces Pirateship to return
  // the bytes inline rather than redirecting into the PDF viewer flow.
  const inlineUrl = pdfUrl.replace('/force/0/', '/force/1/');
  let bytes;
  try {
    bytes = await page.evaluate(async (u) => {
      const r = await fetch(u, { credentials: 'include' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const ab = await r.arrayBuffer();
      return Array.from(new Uint8Array(ab));
    }, inlineUrl);
  } catch (e) {
    return { ok: false, error: `Re-fetch of ${inlineUrl} failed: ${e.message}` };
  }
  const pdfBuffer = Buffer.from(bytes);
  // A real 4x6 thermal label is ≥10KB. Tiny responses are a sign Pirateship
  // served an error stub on application/pdf — refuse to print garbage.
  if (pdfBuffer.length < 5000 || !pdfBuffer.slice(0, 4).equals(Buffer.from('%PDF'))) {
    return { ok: false, error: `Label PDF body looked invalid (${pdfBuffer.length}B, head=${pdfBuffer.slice(0, 4).toString('hex')})` };
  }
  return { ok: true, pdfBuffer, url: pdfUrl };
}

/**
 * Re-fetch a Pirateship label PDF given its direct download URL.
 *
 * Used by the reprint-fallback path when a previously-purchased order has
 * `labelUrl` saved (a `/download/download_id/<id>/...` URL) but no longer has
 * a cached PDF in data/labels/. We piggyback on the open Chrome session's
 * cookies via in-page fetch, same trick fetchLabelPdf uses, but skip the
 * batch-page navigation since we already have the PDF URL itself.
 *
 * Returns: { ok: true, pdfBuffer, url } | { ok: false, error }
 */
async function fetchLabelPdfFromPdfUrl(page, pdfUrl) {
  if (!pdfUrl) return { ok: false, error: 'no labelUrl provided' };
  if (!/^https?:\/\/ship\.pirateship\.com\//.test(pdfUrl)) {
    return { ok: false, error: `labelUrl is not a Pirateship URL: ${pdfUrl}` };
  }
  // Ensure the page has Pirateship cookies. If we're not already on a
  // ship.pirateship.com page, navigate to root so credentials: 'include'
  // attaches the session cookie.
  if (!/^https:\/\/ship\.pirateship\.com\//.test(page.url())) {
    try {
      await page.goto('https://ship.pirateship.com/', { waitUntil: 'domcontentloaded', timeout: 20000 });
    } catch (e) {
      return { ok: false, error: `Pirateship session bootstrap failed: ${e.message}` };
    }
    const bodyText = await page.evaluate(() => document.body.innerText.slice(0, 600));
    if (/Ahoy, Captain|log me in/i.test(bodyText)) {
      return { ok: false, error: 'Not logged into Pirateship' };
    }
  }
  // force/1 returns the bytes inline rather than redirecting into the PDF
  // viewer; fetchLabelPdf does the same rewrite.
  const inlineUrl = pdfUrl.replace('/force/0/', '/force/1/');
  let bytes;
  try {
    bytes = await page.evaluate(async (u) => {
      const r = await fetch(u, { credentials: 'include' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const ab = await r.arrayBuffer();
      return Array.from(new Uint8Array(ab));
    }, inlineUrl);
  } catch (e) {
    return { ok: false, error: `PDF re-fetch ${inlineUrl} failed: ${e.message}` };
  }
  const pdfBuffer = Buffer.from(bytes);
  if (pdfBuffer.length < 5000 || !pdfBuffer.slice(0, 4).equals(Buffer.from('%PDF'))) {
    return { ok: false, error: `Label PDF body looked invalid (${pdfBuffer.length}B, head=${pdfBuffer.slice(0, 4).toString('hex')})` };
  }
  return { ok: true, pdfBuffer, url: pdfUrl };
}

/**
 * Find an already-purchased label on Pirateship and download its PDF, given
 * any search string Pirateship's "Search previous labels" box accepts —
 * tracking number, customer name, email, or order #. Tracking is the most
 * precise; name is the practical fallback when we don't have one.
 *
 * Pirateship's UI shape (as of 2026-05):
 *   - /ship is both the homepage and the shipment history grid
 *   - The search field is hidden behind a "Search previous labels" toggle
 *   - The field is `input[name="search"]`; submission requires Enter
 *   - Results are server-side filtered; each row exposes
 *     `a[href*="/batch/.../shipment/..."]` we can hand to fetchLabelPdf
 *
 * Returns: { ok: true, pdfBuffer, url } | { ok: false, error }
 */
async function findLabelOnPirateship(page, searchTerm) {
  const term = String(searchTerm || '').trim();
  if (!term) return { ok: false, error: 'No search term provided' };

  try {
    await page.goto(PIRATESHIP_HISTORY_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  } catch (e) {
    return { ok: false, error: `Pirateship history navigate (${PIRATESHIP_HISTORY_URL}) failed: ${e.message}` };
  }
  await delay(2000);

  const bodyText = await page.evaluate(() => document.body.innerText.slice(0, 600));
  if (/Ahoy, Captain|log me in/i.test(bodyText)) {
    return { ok: false, error: 'Not logged into Pirateship' };
  }

  // Reveal the search input. Pirateship gates it behind a "Search previous
  // labels" toggle on first visit; once opened in a tab it stays open, so
  // we no-op if the input is already present.
  let searchInput = await page.$('input[name="search"]');
  if (!searchInput) {
    await page.evaluate(() => {
      const els = Array.from(document.querySelectorAll('div, span, button, a'));
      for (const el of els) {
        if ((el.textContent || '').trim() === 'Search previous labels') { el.click(); return; }
      }
    });
    for (let i = 0; i < 12; i++) {
      await delay(300);
      searchInput = await page.$('input[name="search"]');
      if (searchInput) break;
    }
  }
  if (!searchInput) {
    return { ok: false, error: '"Search previous labels" input did not render' };
  }

  await searchInput.click({ clickCount: 3 });
  await searchInput.type(term);
  await delay(400);
  // Typing alone does not fire the search; Pirateship submits on Enter and
  // re-renders the results grid via an XHR. The grid count typically drops
  // to 0 mid-flight and then settles on the matching rows.
  await page.keyboard.press('Enter');

  let lastCount = -1;
  let stableTicks = 0;
  let batchHref = null;
  for (let i = 0; i < 30; i++) {
    await delay(500);
    const snap = await page.evaluate((needle) => {
      const lower = needle.toLowerCase();
      const anchors = Array.from(document.querySelectorAll('a[href*="/batch/"]'));
      const noResults = /No (results|labels|shipments)|nothing found|0 results/i.test(document.body.innerText);
      // Find an anchor whose containing row text includes the search term.
      // Pirateship's results page wraps each row in nested divs (no <tr>),
      // so we walk up until we hit a container that mentions the search
      // term — that's the row for this anchor.
      let hit = null;
      for (const a of anchors) {
        let p = a;
        for (let depth = 0; depth < 12; depth++) {
          if (!p.parentElement) break;
          p = p.parentElement;
          const t = (p.textContent || '');
          if (t.length > 50 && t.toLowerCase().includes(lower)) {
            hit = a.getAttribute('href');
            break;
          }
        }
        if (hit) break;
      }
      return { count: anchors.length, noResults, hit };
    }, term);

    if (snap.hit) { batchHref = snap.hit; break; }
    if (snap.noResults && snap.count === 0) break;
    if (snap.count === lastCount) {
      stableTicks++;
      // If anchors are stable for ~1.5s with non-zero count but none match the
      // term, we're done — there's no match. Don't loop forever.
      if (stableTicks >= 3 && snap.count > 0) break;
    } else {
      stableTicks = 0;
      lastCount = snap.count;
    }
  }

  if (!batchHref) {
    return { ok: false, error: `No Pirateship shipment matched "${term}" (final anchors=${lastCount})` };
  }

  const batchUrl = new URL(batchHref, page.url()).toString();
  return fetchLabelPdf(page, batchUrl);
}

// Back-compat alias: existing callers (and the export) used this name.
const findLabelByCustomerName = findLabelOnPirateship;

/**
 * Navigate to the rates-page URL that was saved during rate fetch, then
 * click Buy Label and scrape the resulting tracking number, label PDF URL,
 * and final price.
 *
 * Requires `order.purchaseUrl` to have been populated by a prior
 * getRatesForOrder / getRatesViaSingleShipment call.
 *
 * Returns:
 *   { ok: true, trackingNumber, trackingUrl, labelUrl, totalPrice, retailPrice,
 *     shippingCostCents, service, carrier }
 *   { ok: false, error: '...' }
 */
async function purchaseLabel(page, order, _config) {
  if (!order.purchaseUrl) {
    return { ok: false, error: 'No purchaseUrl saved for this order — re-fetch rates first' };
  }
  if (!_hasFreshIossApplication(order)) {
    return { ok: false, error: 'This Etsy order does not have proof that its saved Pirate Ship draft was regenerated with the persisted IOSS number — re-fetch rates first' };
  }

  try {
    await page.goto(order.purchaseUrl, { waitUntil: 'networkidle2', timeout: 30000 });
    await delay(2000);

    const bodyText = await page.evaluate(() => document.body.innerText.slice(0, 600));
    if (/Ahoy, Captain|log me in/i.test(bodyText)) {
      return { ok: false, error: 'Not logged into Pirateship' };
    }

    let ratesLoaded = false;
    for (let i = 0; i < 15; i++) {
      const has = await page.evaluate(() => /Buy Label|Total Cost|Choose a Service|Ground Advantage/i.test(document.body.innerText));
      if (has) { ratesLoaded = true; break; }
      await delay(1000);
    }
    if (!ratesLoaded) {
      return { ok: false, error: 'Saved purchase URL did not render rates page — draft may have expired' };
    }

    // Capture the rate that's about to be bought. We use this for the
    // ledger's shipping_cost_cents field and to detect success-page
    // discrepancies before clicking Buy.
    const ratesBefore = await _scrapeRatesPage(page);
    if (!ratesBefore.totalPrice) {
      return { ok: false, error: 'Rates page rendered but no price was visible — refusing to click Buy' };
    }
    const expectedPriceCents = Math.round(parseFloat(ratesBefore.totalPrice) * 100);

    // Click Buy Label / Finish Purchase. The button reads "Buy Label" when
    // arriving fresh from /import or /ship/single, but Pirateship relabels
    // it "Finish Purchase" on batch pages reached via the /ship "Input
    // Needed" fallback path.
    const clicked = await page.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('button'))
        .find(b => /^(buy label|finish purchase)$/i.test((b.textContent || '').trim()));
      if (btn) { btn.click(); return true; }
      return false;
    });
    if (!clicked) return { ok: false, error: 'Buy Label / Finish Purchase button not found on rates page' };

    // Wait for the success indicators. Pirateship's post-purchase view
    // typically lands on a label-detail URL and surfaces the tracking
    // number prominently. We poll for either a tracking pattern in body
    // text, or a Print/Download Label link.
    let success = null;
    for (let i = 0; i < 30; i++) {
      await delay(1000);
      success = await page.evaluate(() => {
        const text = document.body.innerText;
        const hasPurchased = /Label Purchased|Label has been purchased|Print Label|Download Label/i.test(text);
        const tracking = (text.match(/\b(9\d{21}|1Z[A-Z0-9]{16}|[A-Z]{2}\d{9}[A-Z]{2})\b/) || [])[0];
        const errorBanner = (text.match(/(Insufficient funds|payment.*failed|could not be purchased|address.*invalid)[^\n]*/i) || [])[0];
        const labelAnchor = Array.from(document.querySelectorAll('a')).find(a => {
          const t = (a.textContent || '').trim();
          const h = a.getAttribute('href') || '';
          return /Print Label|Download Label|View Label|Label PDF/i.test(t) || /\.pdf(\?|$)/i.test(h) || /\/labels?\//i.test(h);
        });
        return {
          hasPurchased,
          tracking: tracking || null,
          errorBanner: errorBanner || null,
          labelHref: labelAnchor ? labelAnchor.getAttribute('href') : null,
          url: window.location.href,
        };
      });
      if (success.errorBanner) {
        return { ok: false, error: `Pirateship returned: ${success.errorBanner}` };
      }
      if (success.tracking) break;
      if (success.hasPurchased && success.labelHref) break;
    }

    const trackingNumber = success?.tracking || _extractTrackingNumber(await page.evaluate(() => document.body.innerText));
    if (!trackingNumber) {
      return {
        ok: false,
        error: 'Buy Label clicked but no tracking number appeared within 30s — manual verification required on Pirateship',
      };
    }

    let labelUrl = success?.labelHref || null;
    if (labelUrl && !/^https?:/i.test(labelUrl)) {
      const u = new URL(labelUrl, page.url());
      labelUrl = u.toString();
    }

    // Capture the label PDF bytes via Pirateship's print-modal flow. The
    // post-purchase URL is the batch page; fetchLabelPdf re-navigates and
    // grabs the PDF response. Failure here is non-fatal — the label is
    // already bought and tracking is on the ledger; we just won't auto-print.
    const batchUrl = page.url();
    const labelPdf = await fetchLabelPdf(page, batchUrl).catch(e => ({ ok: false, error: e.message }));

    const sel = ratesBefore.selected || {};
    return {
      ok: true,
      trackingNumber,
      trackingUrl: _trackingUrlFor(trackingNumber),
      labelUrl: labelPdf.ok ? labelPdf.url : (labelUrl || null),
      labelPdfBase64: labelPdf.ok ? labelPdf.pdfBuffer.toString('base64') : null,
      labelPdfFetchError: labelPdf.ok ? null : labelPdf.error,
      totalPrice: ratesBefore.totalPrice,
      retailPrice: ratesBefore.retailPrice,
      shippingCostCents: expectedPriceCents,
      service: sel.service || null,
      carrier: sel.carrier || _inferCarrier(sel.service),
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function purchaseLabels(orders, config) {
  const browser = await connectToBrowser();
  const results = {};
  const page = await browser.newPage();
  try {
    for (const order of orders) {
      console.log(`Purchasing label for ${order.id} (${order.platform})...`);
      results[order.id] = await purchaseLabel(page, order, config);
      await delay(2000);
    }
  } finally {
    try { await page.close(); } catch {}
    try { browser.disconnect(); } catch {}
  }
  return results;
}

async function getRatesForOrders(orders, config) {
  const results = {};
  const runnableOrders = [];

  // The server performs the durable Etsy scan first. A failed lookup must
  // fail closed for that order without opening or mutating Pirate Ship.
  for (const order of orders || []) {
    if (order?.shippingPreflightError) {
      results[order.id] = { error: String(order.shippingPreflightError) };
    } else {
      runnableOrders.push(order);
    }
  }
  if (runnableOrders.length === 0) return results;

  const browser = await connectToBrowser();
  const page = await browser.newPage();

  try {
    for (const order of runnableOrders) {
      // Replacement orders are synthetic — they never get imported into
      // Pirateship via the platform integrations, so /import would return
      // "not found". Build the label fresh through /ship/single, the same
      // path Medusa orders use.
      const usesSingle = order.platform === 'medusa' || order.isReplacement === true;
      const fn = usesSingle ? getRatesViaSingleShipment : getRatesForOrder;
      console.log(`Fetching rates for ${order.id} via ${usesSingle ? '/ship/single' : '/import'}...`);
      results[order.id] = await fn(page, order, config);
      await delay(1500);
    }
  } finally {
    try { await page.close(); } catch {}
    try { browser.disconnect(); } catch {}
  }

  return results;
}

module.exports = {
  getRatesForOrders, getRatesForOrder, getRatesViaSingleShipment,
  purchaseLabel, purchaseLabels, fetchLabelPdf, fetchLabelPdfFromPdfUrl,
  findLabelOnPirateship, findLabelByCustomerName, connectToBrowser,
};

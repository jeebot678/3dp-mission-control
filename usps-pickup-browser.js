/**
 * USPS Schedule-a-Pickup Browser Automation
 *
 * Selectors below are NOT guesses — every id/class was confirmed by probing
 * the live https://tools.usps.com/schedule-pickup-steps.htm DOM via
 * /tmp/usps-probe.js. If USPS redesigns the form, re-run that probe and
 * update the constants in SEL below.
 *
 * Form flow:
 *   Step 1: pickup address (preset to shop), then Check Availability → No dog
 *   Step 2: package location = Front Door, instructions = "Front porch"
 *   Step 3: free pickup-during-regular-delivery radio, then click target day
 *           on the jQuery UI Datepicker (3 months visible side-by-side)
 *   Step 4: USPS Ground Advantage = <count>, weight = <lbs>, HAZMAT = No,
 *           accept T&C, click "Schedule a Pickup"
 */

const puppeteer = require('puppeteer-core');

const USPS_URL = 'https://tools.usps.com/schedule-pickup-steps.htm';
const CDP_PORT = 18800;

const delay = (ms) => new Promise(r => setTimeout(r, ms));

const PRESET = {
  firstName: process.env.USPS_PICKUP_FIRST_NAME || '',
  lastName: process.env.USPS_PICKUP_LAST_NAME || '',
  addressLineOne: process.env.USPS_PICKUP_ADDRESS1 || '',
  addressLineTwo: process.env.USPS_PICKUP_ADDRESS2 || '',
  city: process.env.USPS_PICKUP_CITY || '',
  state: process.env.USPS_PICKUP_STATE || '',
  zipCode: process.env.USPS_PICKUP_ZIP || '',
  phoneNumber: process.env.USPS_PICKUP_PHONE || '',
  emailAddress: process.env.USPS_PICKUP_EMAIL || '',
  packageLocation: process.env.USPS_PICKUP_LOCATION || 'Front_Door',
  specialInstructions: process.env.USPS_PICKUP_INSTRUCTIONS || '',
};

// All confirmed via probe — see /tmp/usps-form-dump-step{1,234,4}.json.
const SEL = {
  // Step 1
  firstName: '#firstName',
  lastName: '#lastName',
  addressLineOne: '#addressLineOne',
  addressLineTwo: '#addressLineTwo',
  city: '#city',
  state: '#state',
  zipCode: '#zipCode',
  phoneNumber: '#phoneNumber',
  emailAddress: '#emailAddress',
  checkAvailabilityBtn: '#webToolsAddressCheck',
  dogNoRadio: '#second-radio-verification',

  // Step 2
  packageLocation: '#packageLocation',
  specialInstructionsTextarea: '#step-two-desc-item-textarea',

  // Step 3
  pickupRegularRadio: '#pickup-regular-time',
  // Calendar cells: td[data-month][data-year] > a[data-date] (jQuery UI Datepicker).

  // Step 4
  countGroundAdvantage: '#countGroundAdvantage',
  totalPackageWeight: '#totalPackageWeight',
  hazmatNoRadio: '#hazmat-no',
  termsCheckbox: 'input.termsConditions',
  scheduleSubmitBtn: '#schedulePickupButton',
};

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// "Wednesday" → next upcoming Wednesday. If today is Wednesday, returns
// next week's Wednesday (we never schedule for today).
function nextOccurrenceOf(dayName) {
  const targetIdx = DAY_NAMES.indexOf(dayName);
  if (targetIdx < 0) throw new Error(`Unknown day name: ${dayName}`);
  const now = new Date();
  let diff = (targetIdx - now.getDay() + 7) % 7;
  if (diff === 0) diff = 7;
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + diff);
}

async function connectToBrowser() {
  // protocolTimeout defaults to 30s; bump to 60s so an overloaded CDP doesn't
  // throw an async ProtocolError that escapes the per-call try/catch and
  // crashes the whole daemon (happened during testing — see mission-control-error.log).
  return puppeteer.connect({
    browserURL: `http://127.0.0.1:${CDP_PORT}`,
    defaultViewport: null,
    protocolTimeout: 60000,
  });
}

// React-safe value setter for controlled inputs/textareas.
async function setControlledInputValue(page, selector, value) {
  const ok = await page.evaluate((sel, v) => {
    const el = document.querySelector(sel);
    if (!el) return false;
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, '');
    el.dispatchEvent(new Event('input', { bubbles: true }));
    setter.call(el, String(v));
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
    return true;
  }, selector, value);
  if (!ok) throw new Error(`Input not found: ${selector}`);
}

async function setSelectValue(page, selector, value) {
  const ok = await page.evaluate((sel, v) => {
    const el = document.querySelector(sel);
    if (!el) return false;
    el.value = v;
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return el.value === v;
  }, selector, value);
  if (!ok) throw new Error(`Select ${selector}: option value "${value}" not found or not selected`);
}

async function clickSelector(page, selector) {
  const ok = await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return false;
    el.click();
    return true;
  }, selector);
  if (!ok) throw new Error(`Click target not found: ${selector}`);
}

// ── Steps ────────────────────────────────────────────────────────────────────

async function fillStep1Address(page) {
  await setControlledInputValue(page, SEL.firstName, PRESET.firstName);
  await setControlledInputValue(page, SEL.lastName, PRESET.lastName);
  await setControlledInputValue(page, SEL.addressLineOne, PRESET.addressLineOne);
  if (PRESET.addressLineTwo) await setControlledInputValue(page, SEL.addressLineTwo, PRESET.addressLineTwo);
  await setControlledInputValue(page, SEL.city, PRESET.city);
  await setSelectValue(page, SEL.state, PRESET.state);
  await setControlledInputValue(page, SEL.zipCode, PRESET.zipCode);
  await setControlledInputValue(page, SEL.phoneNumber, PRESET.phoneNumber);
  await setControlledInputValue(page, SEL.emailAddress, PRESET.emailAddress);

  // USPS's React validation can need a beat after the last input before the
  // Check button accepts the click. Wait briefly, then click.
  await delay(1200);
  await clickSelector(page, SEL.checkAvailabilityBtn);

  // Poll up to 45s. USPS's backend address-check is usually <5s but can
  // spike. Two outcomes besides success:
  //   - "Sorry, this service is currently unavailable. Please try again later."
  //     (USPS Web Tools backend down — retryable)
  //   - field-level validation error (red asterisk text near a field)
  //   - hard ineligibility (address parses but isn't a pickup zone)
  // We look at the success panel via its known class, not just text, so we
  // don't trip on the always-present hidden "Sorry, this service…" template.
  const SUCCESS_SEL = 'p.schedule-a-pickup-validation.success';
  for (let i = 0; i < 65; i++) {  // 65 * 700ms = ~45s
    await delay(700);
    const state = await page.evaluate((successSel) => {
      const t = document.body.innerText;
      const successEl = document.querySelector(successSel);
      const successVisible = successEl && successEl.offsetParent !== null
        && /Service Available/i.test(successEl.textContent || '');
      // Detect the "currently unavailable" backend error only when it's
      // actually visible — the template is always in the DOM.
      const sorryEl = Array.from(document.querySelectorAll('h3, p, div'))
        .find(el => /Sorry,.*this service.*currently unavailable/i.test(el.textContent || '')
                    && el.offsetParent !== null);
      const sorryVisible = !!sorryEl;
      // Field validation errors — USPS adds 'has-error' or 'error' classes
      // to inputs or their wrappers when invalid.
      const visibleErrors = Array.from(document.querySelectorAll('.has-error, .error-message, [class*="errorMessage"], .schedule-a-pickup-validation.error'))
        .filter(el => el.offsetParent !== null)
        .map(el => (el.textContent || '').trim().slice(0, 120))
        .filter(Boolean);
      return { successVisible, sorryVisible, visibleErrors };
    }, SUCCESS_SEL);
    if (state.successVisible) return;
    if (state.sorryVisible) {
      throw new Error('USPS backend returned "Sorry, this service is currently unavailable. Please try again later." — retry in a few minutes');
    }
    if (state.visibleErrors.length > 0 && i > 5) {
      throw new Error(`Step 1: USPS validation error: ${state.visibleErrors.join(' | ')}`);
    }
  }
  throw new Error('Step 1: "Service Available" panel did not appear within 45s of Check Availability');
}

async function answerDogQuestion(page) {
  await clickSelector(page, SEL.dogNoRadio);
}

async function fillStep2Location(page) {
  await setSelectValue(page, SEL.packageLocation, PRESET.packageLocation);
  await delay(800);  // give USPS a beat to reveal Step 3
  // Special instructions textarea — optional. Skip on parse failure.
  try {
    await setControlledInputValue(page, SEL.specialInstructionsTextarea, PRESET.specialInstructions);
  } catch (e) {
    console.log(`USPS Step 2: instructions textarea missing (${e.message}) — non-fatal`);
  }
}

// Calendar is jQuery UI Datepicker; cells are
//   <td data-month="0..11" data-year="YYYY"><a data-date="D">D</a></td>
// Unavailable (e.g. Sundays) carry .ui-state-disabled or .ui-datepicker-unselectable.
async function pickStep3Date(page, targetDate) {
  // 1. Pick the free regular-delivery time radio so the calendar renders.
  await clickSelector(page, SEL.pickupRegularRadio);
  await delay(1200);

  const targetMonth = targetDate.getMonth();   // 0-indexed, matches data-month
  const targetYear = targetDate.getFullYear();
  const targetDay = targetDate.getDate();

  // 2. Advance the calendar if our target month isn't currently visible.
  //    The Datepicker shows 3 months side by side; "Next" arrow shifts by 1.
  for (let advance = 0; advance < 12; advance++) {
    const visible = await page.evaluate(() => {
      const cells = Array.from(document.querySelectorAll('td[data-month][data-year]'));
      const set = new Set();
      for (const c of cells) set.add(`${c.getAttribute('data-month')}/${c.getAttribute('data-year')}`);
      return [...set];
    });
    if (visible.includes(`${targetMonth}/${targetYear}`)) break;
    // Click next-month arrow. jQuery UI Datepicker renders it as
    // .ui-datepicker-next inside the multi-month group.
    const advanced = await page.evaluate(() => {
      const nx = document.querySelector('.ui-datepicker-next:not(.ui-state-disabled)');
      if (nx) { nx.click(); return true; }
      return false;
    });
    if (!advanced) {
      throw new Error(`Step 3: ${targetDate.toDateString()} is beyond the visible calendar range and Next arrow not clickable`);
    }
    await delay(400);
  }

  // 3. Click the day cell.
  const result = await page.evaluate((m, y, d) => {
    const a = document.querySelector(`td[data-month="${m}"][data-year="${y}"] a[data-date="${d}"]`);
    if (!a) {
      // The TD may be there but unselectable (e.g. Sunday) — no <a> child then.
      const td = document.querySelector(`td[data-month="${m}"][data-year="${y}"]`);
      if (!td) return { ok: false, reason: 'cell-not-found' };
      const cls = td.className || '';
      if (/ui-state-disabled|ui-datepicker-unselectable/.test(cls)) {
        return { ok: false, reason: 'day-unavailable', classes: cls };
      }
      return { ok: false, reason: 'no-anchor-in-cell' };
    }
    a.click();
    return { ok: true };
  }, targetMonth, targetYear, targetDay);

  if (!result.ok) {
    throw new Error(`Step 3: could not click ${targetDate.toDateString()} (${result.reason}${result.classes ? ' classes=' + result.classes : ''})`);
  }
  await delay(1000); // let Step 4 mount
}

async function fillStep4Packages(page, { packageCount, weightLbs }) {
  await setControlledInputValue(page, SEL.countGroundAdvantage, packageCount);
  await setControlledInputValue(page, SEL.totalPackageWeight, weightLbs);

  // HAZMAT → No (do not contain).
  await clickSelector(page, SEL.hazmatNoRadio);

  // T&C checkbox — has no id but is the only input.termsConditions.
  await clickSelector(page, SEL.termsCheckbox);

  // Submit.
  await clickSelector(page, SEL.scheduleSubmitBtn);
}

async function waitForConfirmation(page) {
  for (let i = 0; i < 40; i++) {
    await delay(1000);
    const state = await page.evaluate(() => {
      const t = document.body.innerText;
      return {
        ok: /Your Pickup is Scheduled|Pickup Confirmation|confirmation number/i.test(t),
        err: (t.match(/(error|cannot schedule|please try again|invalid)[^\n]*/i) || [])[0] || null,
        confirmation: (t.match(/confirmation\s*(?:number|#)?\s*[:#]?\s*([A-Z0-9]{6,20})/i) || [])[1] || null,
        url: location.href,
      };
    });
    if (state.ok) return { ok: true, confirmation: state.confirmation, url: state.url };
    if (state.err && i > 5) return { ok: false, error: state.err };
  }
  return { ok: false, error: 'No confirmation page appeared within 40s of clicking Schedule a Pickup' };
}

// ── Public entry point ───────────────────────────────────────────────────────

async function schedulePickup(input) {
  if (['firstName', 'lastName', 'addressLineOne', 'city', 'state', 'zipCode', 'phoneNumber', 'emailAddress'].some(key => !PRESET[key])) return { ok: false, error: 'Configure USPS_PICKUP_* contact and address fields before scheduling a pickup.' };
  const { dayOfWeek, packageCount, weightLbs } = input || {};
  if (!dayOfWeek || !DAY_NAMES.includes(dayOfWeek)) {
    return { ok: false, error: `dayOfWeek must be one of ${DAY_NAMES.join(', ')}` };
  }
  if (!Number.isFinite(packageCount) || packageCount < 1) {
    return { ok: false, error: 'packageCount must be a positive integer' };
  }
  if (!Number.isFinite(weightLbs) || weightLbs <= 0) {
    return { ok: false, error: 'weightLbs must be > 0' };
  }

  const pickupDate = nextOccurrenceOf(dayOfWeek);
  const roundedWeight = Math.max(1, Math.round(weightLbs));

  let browser, page;
  let step = 'connect';
  try {
    browser = await connectToBrowser();
    page = await browser.newPage();

    step = 'navigate';
    await page.goto(USPS_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await delay(1500);

    step = 'step-1-address';
    console.log('USPS: filling Step 1 (address)');
    await fillStep1Address(page);

    step = 'step-1-dog';
    console.log('USPS: answering dog question');
    await answerDogQuestion(page);
    await delay(800);

    step = 'step-2-location';
    console.log('USPS: setting package location (Step 2)');
    await fillStep2Location(page);

    step = 'step-3-date';
    console.log(`USPS: picking date ${pickupDate.toDateString()} (Step 3)`);
    await pickStep3Date(page, pickupDate);

    step = 'step-4-packages';
    console.log(`USPS: ${packageCount} Ground Advantage @ ${roundedWeight}lbs (Step 4)`);
    await fillStep4Packages(page, { packageCount, weightLbs: roundedWeight });

    step = 'confirmation';
    console.log('USPS: waiting for confirmation');
    const result = await waitForConfirmation(page);
    if (!result.ok) return { ok: false, error: result.error, step };

    return {
      ok: true,
      confirmation: result.confirmation,
      pickupDate: pickupDate.toISOString().slice(0, 10),
      url: result.url,
    };
  } catch (e) {
    return { ok: false, error: e.message, step };
  } finally {
    try { if (browser) browser.disconnect(); } catch {}
  }
}

module.exports = { schedulePickup, nextOccurrenceOf, PRESET, SEL };

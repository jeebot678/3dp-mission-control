// Bambu Connect job submitter.
//
// Drives the Bambu Connect Electron app via CDP-over-pipe to send print
// jobs and (in future phases) modify AMS slot settings + load/unload
// filament. This is the canonical send path for the backend — the LAN-
// direct MQTT route in lan-printer.js still exists for fallback but
// shouldn't be invoked by new code.
//
// Every public operation goes through the bambu-connect-queue, which
// serializes UI work so we never have two callers fighting over the
// renderer's modal state.
//
// Architecture is in bambu-connect-browser.js; this module encodes the
// concrete UI flow we mapped via live discovery:
//
//   1. window.electronAPI.openUrl('bambu-connect://import-file?path=…')
//   2. click "Import Gcode 3MF" (native button, synthetic click)
//   3. (optional) select plate thumbnail if plate ≠ 1
//   4. click "Print" → opens "Send to print" modal
//   5. (optional) change printer via dropdown — REAL CDP click required
//   6. (optional) assign AMS slots per filament tile — REAL CDP click
//   7. (optional) toggle Timelapse / Bed leveling — REAL CDP click
//   8. click "Send" (native button, synthetic click)
//   9. wait for #/devices/<serial> — success signal
//
// The "real click" vs "synthetic click" split is load-bearing. Semi Design
// (Bambu's React component library) wires its dropdown items, popover
// tiles, and radio labels to onMouseDown/onPointerDown listeners that
// only fire on hardware-trusted events (isTrusted=true). CDP's
// Input.dispatchMouseEvent produces those; el.click() does not. Native
// <button> elements accept either, so we use the cheaper synthetic path
// for those.

const bcb = require('./bambu-connect-browser.js');
const queue = require('./bambu-connect-queue.js');
const path = require('path');
const fs = require('fs');

const HASH_PRINT_PAGE = '#/print';
const HASH_DEVICE_PREFIX = '#/devices/';

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function log(...args) {
  console.log('[bambu-connect]', ...args);
}

// -- Click helpers -----------------------------------------------------------

async function _coordsBySelector(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el || el.offsetParent === null) return null;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }, selector);
}

async function _realClickBySelector(page, selector) {
  const pos = await _coordsBySelector(page, selector);
  if (!pos) throw new Error(`element not found: ${selector}`);
  await page.mouse.click(pos.x, pos.y, { delay: 25 });
}

async function _clickButtonByText(page, text) {
  const found = await page.evaluate((txt) => {
    const btns = Array.from(document.querySelectorAll('button'));
    const b = btns.find((b) => (b.innerText || '').trim() === txt && b.offsetParent !== null);
    if (!b) return false;
    b.scrollIntoView({ block: 'center' });
    b.click();
    return true;
  }, text);
  if (!found) throw new Error(`button "${text}" not found or not visible`);
}

async function _waitForHash(page, predicate, timeoutMs = 30000) {
  return page.waitForFunction(
    (pred) => (new Function('h', 'return ' + pred))(location.hash),
    { timeout: timeoutMs, polling: 200 },
    predicate
  );
}

async function _waitForVisible(page, selector, timeoutMs = 10000) {
  return page.waitForFunction(
    (sel) => {
      const el = document.querySelector(sel);
      return !!(el && el.offsetParent !== null);
    },
    { timeout: timeoutMs, polling: 100 },
    selector
  );
}

async function _waitForSendModal(page, timeoutMs = 8000) {
  await _waitForVisible(page, '.semi-modal-header h5', timeoutMs);
  await page.waitForFunction(
    () => {
      const h = document.querySelector('.semi-modal-header h5');
      const sendBtn = Array.from(document.querySelectorAll('.semi-modal-footer button'))
        .find((b) => (b.innerText || '').trim() === 'Send');
      return h && /Send to print/i.test(h.innerText || '') && sendBtn;
    },
    { timeout: timeoutMs, polling: 100 }
  );
}

// -- AMS slot label normalization --------------------------------------------

// Sentinel returned for "this filament is intentionally unassigned —
// leave Bambu Connect's auto-mapping alone for this tile". The dashboard's
// send-to-printer.js fills sparse amsSlots arrays with -1 in the gaps; in
// the LAN MQTT protocol -1 is a passthrough no-op. In the Bambu Connect
// UI we honor it by not clicking that filament's tile.
const SKIP_SLOT = Symbol.for('bambu-connect.skip-slot');

// Convert any of the formats the rest of the codebase uses for an AMS slot
// into a Bambu Connect friendly label ("A1"–"D4" / "Ext") or the SKIP_SLOT
// sentinel. Inputs:
//   • -1, null, undefined  → SKIP_SLOT (leave auto-mapping for this tile)
//   • { unit: 0, slot: 2 } → "A3"   (LAN MQTT shape used in lan-printer.js)
//   • 6 (tray index)       → "B3"   (unit*4 + slot; 255 → "Ext")
//   • "A3" (label string)  → "A3"   (passthrough)
function _slotToLabel(s) {
  if (s == null) return SKIP_SLOT;
  if (s === -1) return SKIP_SLOT;
  if (typeof s === 'string') return s.trim();
  if (typeof s === 'number') {
    if (s === 255 || s === 254) return 'Ext';
    const unit = Math.floor(s / 4);
    const slot = s % 4;
    if (unit < 0 || unit > 25 || slot < 0 || slot > 3) return null;
    return String.fromCharCode(65 + unit) + (slot + 1);
  }
  if (typeof s === 'object') {
    if (s.label) return String(s.label).trim();
    // Require both keys to be present and numeric. Using `|| 0` would mask
    // garbage objects ({foo:'bar'}) as A1 because Number(undefined||0)===0.
    if (!('unit' in s) || !('slot' in s)) return null;
    const unit = Number(s.unit);
    const slot = Number(s.slot);
    if (!Number.isFinite(unit) || !Number.isFinite(slot)) return null;
    if (unit < 0 || unit > 25 || slot < 0 || slot > 3) return null;
    return String.fromCharCode(65 + unit) + (slot + 1);
  }
  return null;
}

// -- Flow steps --------------------------------------------------------------

async function _importFile(page, filePath) {
  if (!fs.existsSync(filePath)) throw new Error(`File not found: ${filePath}`);

  // Reset state to #/devices before firing the URL scheme. A previous
  // failed send may have left the renderer on #/print with a file
  // already loaded — in that case the bambu-connect://import-file URL
  // becomes a no-op (BC doesn't re-show the import confirmation modal
  // for a file that's effectively already loaded), and we time out
  // waiting for the "Import Gcode 3MF" button. Navigating back to
  // /devices guarantees a clean slate.
  const currentHash = await page.evaluate(() => location.hash);
  if (currentHash !== '#/devices') {
    log('resetting renderer state from', currentHash, '→ #/devices');
    await page.evaluate(() => { location.hash = '#/devices'; });
    await page.waitForFunction(
      () => location.hash === '#/devices' && (document.body?.innerText || '').includes('My Printers'),
      { timeout: 5000, polling: 100 }
    );
  }

  const url = `bambu-connect://import-file?path=${encodeURIComponent(filePath)}&name=${encodeURIComponent(path.basename(filePath))}&version=1.0.0`;
  log('seed file', path.basename(filePath));
  await page.evaluate((u) => window.electronAPI.openUrl(u), url);
  await page.waitForFunction(
    () => Array.from(document.querySelectorAll('button')).some((b) => (b.innerText || '').trim() === 'Import Gcode 3MF'),
    { timeout: 8000, polling: 100 }
  );
  await _clickButtonByText(page, 'Import Gcode 3MF');
  await _waitForHash(page, `h === '${HASH_PRINT_PAGE}'`, 10000);
  await page.waitForFunction(
    () => Array.from(document.querySelectorAll('button')).some((b) => (b.innerText || '').trim() === 'Print'),
    { timeout: 5000, polling: 100 }
  );
}

// Select a specific plate from the /print page's plate strip. Each plate
// is a 128×128 thumbnail laid out left-to-right:
//
//   <div class="relative w-32 h-32 mb-1 bg-gray-300 cursor-pointer ...">   ← thumb
//     <div class="absolute w-full h-full z-10 ...">                        ← preview-image wrapper
//       <span class="inline-block absolute left-1 top-1 w-6 h-6 ...">N</span>  ← plate-number badge
//     </div>
//   </div>
//
// Verification is by inline border-color, not classList. BC marks the
// selected plate with `style="border-color: rgb(0, 217, 85)"` (green) on
// the thumb div; unselected thumbs have a transparent border
// (`rgba(0, 0, 0, 0)`). The classList is identical across all thumbs —
// the difference lives entirely in inline style — so any classList-based
// check (my earlier attempt) was always going to misfire. We capture
// this via getComputedStyle and verify the target plate's thumb is the
// one (and only one) showing the green border.
//
// Captured via the /api/bambu-connect/debug-plate-diff endpoint on
// 2026-05-12: before-click vs after-click delta showed only borderColor
// changed (rgb(0,217,85) ↔ rgba(0,0,0,0)) on the two affected thumbs.
async function _selectPlate(page, plate) {
  if (!plate) return;
  log(`select plate ${plate}`);

  // Helper: read which plate is currently selected (the one whose thumb
  // has a non-transparent inline border-color). Returns a list — empty
  // = none selected, length 1 = settled, length > 1 = mid-transition.
  const readSelected = () => page.evaluate(() => {
    const thumbs = Array.from(document.querySelectorAll('div.cursor-pointer'))
      .filter((el) => el.classList.contains('w-32') && el.classList.contains('h-32'));
    const colored = [];
    for (const t of thumbs) {
      const bc = getComputedStyle(t).borderColor;
      const isTransparent = /^rgba?\([^)]*,\s*0\s*\)$/.test(bc) || bc === 'transparent';
      if (!isTransparent) {
        const badge = t.querySelector('span.absolute.left-1.top-1');
        colored.push({
          plateNum: badge ? (badge.innerText || '').trim() : '',
          borderColor: bc,
        });
      }
    }
    return colored;
  });

  // Quick-exit: if the target plate is already the selected one (e.g.
  // BC defaulted to it after file import), skip the click.
  const before = await readSelected();
  if (before.length === 1 && before[0].plateNum === String(plate)) {
    log(`plate ${plate} already selected; skipping click`);
    return;
  }

  // Locate the target thumb. Three click strategies, tried in order
  // until verification passes. Plate 6+ failed with ElementHandle.click()
  // alone — likely because the thumb wraps to a second row and the
  // computed center sits behind a sibling/overlay, or because the React
  // handler is on a child element rather than the thumb itself.
  const handles = await page.$$('div.cursor-pointer.w-32.h-32');
  let targetHandle = null;
  let targetIdx = -1;
  const seenPlates = [];
  for (let i = 0; i < handles.length; i++) {
    const plateNum = await handles[i].evaluate((el) => {
      const badge = el.querySelector('span.absolute.left-1.top-1');
      return badge ? (badge.innerText || '').trim() : '';
    });
    seenPlates.push(plateNum);
    if (plateNum === String(plate) && !targetHandle) {
      targetHandle = handles[i];
      targetIdx = i;
    }
  }
  if (!targetHandle) {
    for (const h of handles) { try { await h.dispose(); } catch {} }
    throw new Error(
      `plate ${plate} thumbnail not found on /print page. ` +
      `File has plates: [${seenPlates.join(', ') || 'none'}]`
    );
  }

  // Diagnostic snapshot — bounding box + which element is actually at the
  // would-be click point. If they disagree, we KNOW the click would miss.
  const diag = await targetHandle.evaluate((el) => {
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'auto' });
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const atPoint = document.elementFromPoint(cx, cy);
    let atPointPlate = '';
    let cur = atPoint;
    for (let i = 0; i < 6 && cur; i++) {
      if (cur.classList && cur.classList.contains('w-32') && cur.classList.contains('h-32') && cur.classList.contains('cursor-pointer')) {
        const b = cur.querySelector('span.absolute.left-1.top-1');
        atPointPlate = b ? (b.innerText || '').trim() : '?';
        break;
      }
      cur = cur.parentElement;
    }
    // Also grab the parent container's computed overflow/scroll info so we
    // can tell whether plate 6 is in a scrollable area that needs scrolling.
    let parent = el.parentElement;
    const parentCs = parent ? getComputedStyle(parent) : null;
    return {
      x: cx, y: cy,
      width: r.width, height: r.height,
      visible: r.width > 0 && r.height > 0 && r.top < window.innerHeight && r.bottom > 0,
      atPointTag: atPoint ? atPoint.tagName : null,
      atPointPlate,
      parentOverflow: parentCs ? `${parentCs.overflow}/${parentCs.overflowX}/${parentCs.overflowY}` : null,
      parentScroll: parent ? `${parent.scrollLeft},${parent.scrollTop}` : null,
      windowSize: `${window.innerWidth}x${window.innerHeight}`,
    };
  });

  const tryClick = async (strategy) => {
    if (strategy === 'handle') {
      await targetHandle.click({ delay: 25 });
    } else if (strategy === 'mouse-fresh-rect') {
      // Re-read the bbox right before clicking so we don't use the stale
      // diag rect (in case layout shifted).
      const fresh = await targetHandle.evaluate((el) => {
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'auto' });
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      });
      await page.mouse.click(fresh.x, fresh.y, { delay: 25 });
    } else if (strategy === 'dispatch-mousedown-up') {
      // Some Semi widgets use onMouseDown rather than onClick. Synthetic
      // mousedown+mouseup events dispatched via JS have isTrusted=false
      // and Semi typically ignores those — but ElementHandle.click()
      // dispatches THROUGH CDP, which sets isTrusted=true. So we use
      // page.mouse.down/up explicitly at the badge's center (which is
      // smaller than the thumb and less likely to overlap a sibling).
      const badgeCenter = await targetHandle.evaluate((el) => {
        const badge = el.querySelector('span.absolute.left-1.top-1');
        if (!badge) return null;
        badge.scrollIntoView({ block: 'center', inline: 'center', behavior: 'auto' });
        const r = badge.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      });
      if (badgeCenter) {
        await page.mouse.move(badgeCenter.x, badgeCenter.y);
        await page.mouse.down();
        await delay(30);
        await page.mouse.up();
      }
    }
  };

  const strategies = ['handle', 'mouse-fresh-rect', 'dispatch-mousedown-up'];
  let lastObservation = null;
  let lastError = null;
  for (const strategy of strategies) {
    try {
      log(`plate ${plate}: click strategy=${strategy}`);
      await tryClick(strategy);
    } catch (e) {
      lastError = `click strategy=${strategy} threw: ${e.message}`;
      log(lastError);
      continue;
    }
    // Poll up to 2s for selection to stabilize on the target.
    let confirmed = false;
    for (let attempt = 0; attempt < 20; attempt++) {
      await delay(100);
      const colored = await readSelected();
      lastObservation = colored;
      if (colored.length === 1) {
        if (colored[0].plateNum === String(plate)) {
          log(`plate ${plate} confirmed selected via ${strategy} (borderColor=${colored[0].borderColor})`);
          confirmed = true;
          break;
        }
        // Wrong plate uniquely selected — strategy didn't work. Try next.
        log(`plate ${plate}: strategy=${strategy} ended up with plate ${colored[0].plateNum} selected; trying next strategy`);
        break;
      }
    }
    if (confirmed) {
      for (const h of handles) { try { await h.dispose(); } catch {} }
      await delay(300);  // right-side preview pane settle
      return;
    }
  }

  // All strategies failed. Dump everything we know.
  for (const h of handles) { try { await h.dispose(); } catch {} }
  throw new Error(
    `plate ${plate} selection failed after trying ${strategies.length} click strategies. ` +
    `Target thumb diag: ${JSON.stringify(diag)}. ` +
    `Final selection state: [${lastObservation ? lastObservation.map((c) => `plate ${c.plateNum}@${c.borderColor}`).join(', ') : 'unknown'}]. ` +
    `File plates: [${seenPlates.join(', ')}], target idx ${targetIdx}. ` +
    `Last error: ${lastError || 'none'}.`
  );
}

async function _openSendModal(page) {
  await _clickButtonByText(page, 'Print');
  await _waitForSendModal(page);
}

async function _selectPrinter(page, printerName) {
  log(`pick printer "${printerName}"`);
  const triggerSel = '.semi-modal-body div.cursor-pointer.max-w-80';
  await _realClickBySelector(page, triggerSel);
  await _waitForVisible(page, '.semi-dropdown-menu .semi-dropdown-item');
  const pick = await page.evaluate((name) => {
    const items = Array.from(document.querySelectorAll('.semi-dropdown-menu .semi-dropdown-item'));
    const match = items.find((i) => (i.innerText || '').trim() === name);
    if (!match) return { ok: false, available: items.map((i) => (i.innerText || '').trim()) };
    if (match.classList.contains('semi-dropdown-item-disabled')) {
      return { ok: false, reason: 'disabled (offline)' };
    }
    match.scrollIntoView({ block: 'center' });
    const r = match.getBoundingClientRect();
    return { ok: true, x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }, printerName);
  if (!pick.ok) {
    if (pick.reason) throw new Error(`Cannot select "${printerName}": ${pick.reason}`);
    throw new Error(`Printer "${printerName}" not in dropdown. Available: ${pick.available.join(', ')}`);
  }
  await page.mouse.click(pick.x, pick.y, { delay: 25 });
  await page.waitForFunction(
    (sel, expected) => {
      const t = document.querySelector(sel);
      return t && (t.innerText || '').trim() === expected;
    },
    { timeout: 3000, polling: 50 },
    triggerSel, printerName
  );
}

// Assign an AMS slot to the filament at `tileIndex` (0-based) in the Send
// modal's filament row. For single-color prints, tileIndex is always 0.
// For multi-color, each filament gets its own tile, indexed in file order.
async function _selectAmsSlot(page, tileIndex, slotLabel) {
  log(`pick AMS slot ${slotLabel} for filament #${tileIndex}`);
  const triggerCoords = await page.evaluate((idx) => {
    // The AMS slot tiles are the .cursor-pointer divs inside the modal body,
    // excluding the printer selector (which has .max-w-80). They appear in
    // file order, one per filament.
    const tiles = Array.from(document.querySelectorAll('.semi-modal-body div.cursor-pointer'))
      .filter((t) => !t.classList.contains('max-w-80'));
    const target = tiles[idx];
    if (!target) return null;
    target.scrollIntoView({ block: 'center' });
    const r = target.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, totalTiles: tiles.length };
  }, tileIndex);
  if (!triggerCoords) throw new Error(`AMS tile #${tileIndex} not found in Send modal`);
  await page.mouse.click(triggerCoords.x, triggerCoords.y, { delay: 25 });
  await _waitForVisible(page, '.semi-popover-content .cursor-pointer, .semi-popover-content .cursor-not-allowed');
  const slotPick = await page.evaluate((label) => {
    const popover = Array.from(document.querySelectorAll('.semi-popover-content'))
      .filter((p) => p.offsetParent !== null).pop();
    if (!popover) return { ok: false, reason: 'popover not visible' };
    const tiles = Array.from(popover.querySelectorAll('.cursor-pointer, .cursor-not-allowed'));
    const tileLabels = tiles.map((t) => {
      const span = t.querySelector('span.font-semibold');
      return span ? (span.innerText || '').trim() : '';
    });

    // 1) Exact label match (the common path).
    let matchIdx = tileLabels.findIndex((l) => l === label);

    // 2) Single-AMS fallback. A request like "A3" against a printer whose
    // popover only shows B-slots (after a second AMS was removed, but the
    // saved filament config still references the old unit number) used to
    // hard-fail. When all numeric tiles share a single letter prefix, we
    // treat the unit as redundant and match by slot number alone. "Ext"
    // is not a numeric tile so it never collides with this fallback.
    if (matchIdx === -1) {
      const wantedNum = (String(label).match(/^[A-Z](\d+)$/) || [])[1];
      const letters = new Set();
      for (const l of tileLabels) {
        const m = l.match(/^([A-Z])\d+$/);
        if (m) letters.add(m[1]);
      }
      if (wantedNum && letters.size === 1) {
        matchIdx = tileLabels.findIndex((l) => {
          const m = l.match(/^[A-Z](\d+)$/);
          return m && m[1] === wantedNum;
        });
      }
    }

    if (matchIdx === -1) {
      return { ok: false, reason: `slot ${label} not found`, available: tileLabels };
    }
    const match = tiles[matchIdx];
    if (match.classList.contains('cursor-not-allowed')) {
      return { ok: false, reason: `slot ${label} is empty (no filament loaded)` };
    }
    match.scrollIntoView({ block: 'center' });
    const r = match.getBoundingClientRect();
    return { ok: true, x: r.left + r.width / 2, y: r.top + r.height / 2, resolvedLabel: tileLabels[matchIdx] };
  }, slotLabel);
  if (!slotPick.ok) {
    throw new Error(`AMS slot ${slotLabel} for filament #${tileIndex}: ${slotPick.reason}${slotPick.available ? ` (available: ${slotPick.available.join(', ')})` : ''}`);
  }
  if (slotPick.resolvedLabel && slotPick.resolvedLabel !== slotLabel) {
    log(`  → resolved ${slotLabel} → ${slotPick.resolvedLabel} (single-AMS fallback)`);
  }
  await page.mouse.click(slotPick.x, slotPick.y, { delay: 25 });
  await delay(300);
}

async function _setRadio(page, groupLabel, value) {
  log(`set "${groupLabel}" = ${value}`);
  const coords = await page.evaluate((grpLabel, val) => {
    const groups = Array.from(document.querySelectorAll('.semi-radioGroup'));
    let target = null;
    for (const g of groups) {
      let p = g.parentElement;
      while (p) {
        if ((p.innerText || '').startsWith(grpLabel)) { target = g; break; }
        p = p.parentElement;
      }
      if (target) break;
    }
    if (!target) return null;
    const label = Array.from(target.querySelectorAll('label.semi-radio'))
      .find((l) => (l.innerText || '').trim() === val);
    if (!label) return null;
    if (label.classList.contains('semi-radio-checked')) return { alreadySet: true };
    label.scrollIntoView({ block: 'center' });
    const r = label.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }, groupLabel, value);
  if (!coords) throw new Error(`radio "${groupLabel}=${value}" not found`);
  if (coords.alreadySet) return;
  await page.mouse.click(coords.x, coords.y, { delay: 25 });
}

async function _clickSend(page) {
  log('click Send');
  await _clickButtonByText(page, 'Send');
  await _waitForHash(page, `h.indexOf('${HASH_DEVICE_PREFIX}') === 0`, 30000);
  const serial = await page.evaluate(() => location.hash.slice('#/devices/'.length));
  return serial;
}

async function _cancelModal(page) {
  try { await _clickButtonByText(page, 'Cancel'); } catch {}
}

// -- Public API (queue-wrapped) ----------------------------------------------

/**
 * Send a sliced .gcode.3mf to a printer via Bambu Connect. Queued.
 *
 * @param {object}                       opts
 * @param {string}                       opts.filePath     Absolute path to sliced file.
 * @param {string}                       opts.printerName  Display name as shown in Bambu Connect.
 * @param {number}                       [opts.plate=1]    Which plate (for multi-plate files).
 * @param {(string|number|object|Array)} [opts.amsSlots]   AMS slot per filament. Accepts:
 *                                                         single value or array of values
 *                                                         (string "A1"/"Ext", number tray-index,
 *                                                         or {unit,slot} object).
 * @param {boolean}                      [opts.timelapse]  Override default (off).
 * @param {boolean}                      [opts.bedLeveling] Override default (on).
 *
 * @returns {Promise<{ok:true, serial:string, jobId:string}>}
 */
function sendPrintJob(opts) {
  const { filePath, printerName, plate, amsSlots, timelapse, bedLeveling } = opts || {};
  if (!filePath) return Promise.reject(new Error('filePath required'));
  if (!printerName) return Promise.reject(new Error('printerName required'));

  // Normalize amsSlots into an array of labels-or-SKIP. null/-1 entries
  // are honored as "leave auto-mapped" (the dashboard fills sparse arrays
  // with -1). Only literal garbage (objects with NaN unit/slot, unrecognized
  // strings, etc.) rejects.
  let slotLabels = null;
  if (amsSlots != null) {
    const arr = Array.isArray(amsSlots) ? amsSlots : [amsSlots];
    slotLabels = arr.map(_slotToLabel);
    const bad = slotLabels.findIndex((l) => l == null);
    if (bad !== -1) {
      return Promise.reject(new Error(
        `Invalid amsSlots entry at index ${bad}. Got: ${JSON.stringify(arr[bad])} (full: ${JSON.stringify(amsSlots)})`
      ));
    }
    // If every entry is SKIP, drop the array entirely so we don't even open
    // the AMS popovers — Bambu Connect's auto-mapping is already correct.
    if (slotLabels.every((l) => l === SKIP_SLOT)) {
      slotLabels = null;
    }
  }

  const { id: jobId, promise } = queue.enqueue({
    kind: 'print',
    label: `print ${path.basename(filePath)} → ${printerName}`,
    params: { filePath, printerName, plate: plate || 1, amsSlots: slotLabels, timelapse, bedLeveling },
    fn: async () => {
      const page = await bcb.getPage();
      try {
        await _importFile(page, filePath);
        await _selectPlate(page, plate || 1);
        await _openSendModal(page);
        await _selectPrinter(page, printerName);
        if (slotLabels) {
          // Reconcile the dashboard's amsSlots array (indexed by filament
          // ID from the file's metadata) with Bambu Connect's visible
          // tiles (only filaments actually used on the selected plate).
          // BC drops unused filament tiles, so a sparse dashboard array
          // like [null, null, "A2"] for a single-color print becomes a
          // mismatch on the literal index but is semantically correct:
          // the one non-skip entry maps to the one visible tile.
          //
          // Strategy:
          //   1. If every entry in slotLabels fits a tile by index
          //      (length <= tile count), use index-based mapping —
          //      preserves explicit filament-ID-to-slot intent for
          //      multi-filament prints where some are auto-mapped.
          //   2. Otherwise, if the non-skip entries fit (count <= tile
          //      count), compact them and apply in order. This covers
          //      "sparse array, BC dropped unused tiles" cases.
          //   3. Otherwise, more non-skip entries than tiles — real
          //      mismatch; throw with diagnostics.
          //
          // Detect printer-side blockers that BC renders inline in the
          // modal body before we waste effort on the AMS pickers. The
          // most common one is "MicroSD card not available." on a P1S
          // whose card got pulled or corrupted — the modal still opens
          // but the filament pickers either don't render or render as
          // non-interactive plain text, and Send will fail anyway.
          const blocker = await page.evaluate(() => {
            const body = document.querySelector('.semi-modal-body');
            const text = body ? (body.innerText || '') : '';
            const m = text.match(/(MicroSD card not available|SD card.*not.*available|Network connection.*lost|Printer.*offline|Storage.*full)/i);
            return m ? m[0] : null;
          });
          if (blocker) {
            throw new Error(
              `Printer ${printerName} is reporting "${blocker}" in the Send modal. ` +
              `Send will not succeed in this state — investigate / clear the alert on the printer, ` +
              `then retry.`
            );
          }

          // Count filament tiles. BC renders each filament as a tile
          // (`.flex.flex-col.w-24.border.rounded` container) with a
          // `.cursor-pointer` slot-picker inside. Counting the picker
          // is reliable normally, but on printers where the picker has
          // been disabled (e.g. SD-card warning above suppressed the
          // pointer cursor), we fall back to counting the tile shell
          // itself, which BC renders regardless. Retry up to ~3s to
          // outrun the React render race after the modal opens.
          let visibleTileCount = 0;
          for (let attempt = 0; attempt < 20; attempt++) {
            visibleTileCount = await page.evaluate(() => {
              const modal = document.querySelector('.semi-modal-body');
              if (!modal) return 0;
              // Preferred signal: clickable slot-picker divs.
              const pickers = Array.from(modal.querySelectorAll('div.cursor-pointer'))
                .filter((t) => !t.classList.contains('max-w-80'));
              if (pickers.length > 0) return pickers.length;
              // Fallback: count filament tile shells. They carry .w-24
              // + border + rounded as their distinguishing layout
              // classes across both kunai (single-color) and wrench
              // (multi-color) modals.
              const tiles = Array.from(modal.querySelectorAll('div.w-24.border.rounded'));
              return tiles.length;
            });
            if (visibleTileCount > 0) break;
            await delay(150);
          }
          const nonSkip = slotLabels
            .map((label, idx) => ({ label, idx }))
            .filter((e) => e.label !== SKIP_SLOT);

          if (slotLabels.length <= visibleTileCount) {
            // Case 1: index-based, leaves SKIP slots auto-mapped.
            for (const { label, idx } of nonSkip) {
              await _selectAmsSlot(page, idx, label);
            }
          } else if (nonSkip.length <= visibleTileCount) {
            // Case 2: compact non-skip entries onto remaining tiles in
            // file order. Log so anyone reading the daemon log can see
            // the remap happened.
            log(
              `amsSlots length=${slotLabels.length} exceeds visible tile count=${visibleTileCount}; ` +
              `compacting ${nonSkip.length} non-skip entries [${nonSkip.map((e) => `${e.idx}:${e.label}`).join(', ')}] ` +
              `onto tiles 0..${nonSkip.length - 1}`
            );
            for (let t = 0; t < nonSkip.length; t++) {
              await _selectAmsSlot(page, t, nonSkip[t].label);
            }
          } else {
            // Case 3: genuinely more overrides than tiles — refuse with
            // diagnostic info so we can tell whether BC actually has 0
            // tiles (e.g., wrong plate selected, race condition that even
            // the retry couldn't outrun) vs. the count being right and
            // the dashboard sending an over-eager override.
            const diag = await page.evaluate(() => {
              const modal = document.querySelector('.semi-modal-body');
              const body = modal ? (modal.innerText || '').trim().slice(0, 400) : '<no modal>';
              const printerSel = document.querySelector('.semi-modal-body div.cursor-pointer.max-w-80');
              const currentPrinter = printerSel ? (printerSel.innerText || '').trim() : null;
              return { bodySnippet: body.replace(/\n/g, ' | '), currentPrinter };
            }).catch(() => ({ bodySnippet: '<eval failed>', currentPrinter: null }));
            throw new Error(
              `amsSlots has ${nonSkip.length} non-skip entries [${nonSkip.map((e) => `${e.idx}:${e.label}`).join(', ')}] ` +
              `but Send modal only has ${visibleTileCount} filament tile(s) on plate ${plate || 1}. ` +
              `Modal printer="${diag.currentPrinter}". Modal body: ${diag.bodySnippet}`
            );
          }
        }
        if (timelapse != null) await _setRadio(page, 'Timelapse', timelapse ? 'On' : 'Off');
        if (bedLeveling != null) await _setRadio(page, 'Bed leveling', bedLeveling ? 'On' : 'Off');
        const serial = await _clickSend(page);
        log(`send committed; printer serial ${serial}`);
        return { ok: true, serial };
      } catch (e) {
        log('send failed:', e.message);
        await _cancelModal(page);
        throw e;
      }
    },
  });

  return promise.then((r) => ({ ...r, jobId }));
}

/**
 * List printers as Bambu Connect currently sees them. Useful for the
 * dashboard to confirm which display names sendPrintJob can target.
 * Goes through the queue because it navigates the renderer.
 */
function listPrinters() {
  const { promise } = queue.enqueue({
    kind: 'list-printers',
    label: 'list printers',
    fn: async () => {
      const page = await bcb.getPage();
      const hash = await page.evaluate(() => location.hash);
      if (!hash.startsWith('#/devices')) {
        await page.evaluate(() => { location.hash = '#/devices'; });
        await page.waitForFunction(() => location.hash.startsWith('#/devices'), { timeout: 5000, polling: 100 });
      }
      await delay(500);
      return page.evaluate(() => {
        const lines = (document.body.innerText || '').split('\n').map((s) => s.trim()).filter(Boolean);
        const out = [];
        for (let i = 0; i < lines.length - 1; i++) {
          const n = lines[i], s = lines[i + 1];
          if (/^(ATL|WI)-P1S-[1-8]$/i.test(n) && /^(Bed:|Connecting|Offline|Idle|Printing)/i.test(s)) {
            out.push({ name: n, status: s });
          }
        }
        return out;
      });
    },
  });
  return promise;
}

function getQueueStatus() {
  return queue.status();
}

async function shutdown() {
  return bcb.shutdown();
}

module.exports = {
  sendPrintJob,
  listPrinters,
  getQueueStatus,
  shutdown,
  // Re-exported for advanced callers (e.g. dashboard event streaming).
  queueEvents: queue.events,
};

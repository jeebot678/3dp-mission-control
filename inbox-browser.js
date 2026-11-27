/**
 * Inbox Browser Automation
 *
 * Etsy and eBay don't expose messaging APIs, so we scrape via the same
 * CDP-attached Chrome instance that powers pirateship-browser.js (port 18800).
 *
 * Authentication is the operator's responsibility — they sign in once on the
 * host browser with "remember me", and the cookie jar persists in the profile.
 * Claude does not log in; if a poll/send detects a logged-out signal, we mark
 * the platform `failed` in inbox_auth_status and surface that to the UI banner.
 *
 * Per-platform tabs are reused across calls. A small per-platform mutex
 * serializes operations on a single Page (Puppeteer can't interleave them).
 */

const puppeteer = require('puppeteer-core');
const db = require('./db');

const CDP_PORT = 18800;
const NAV_TIMEOUT_MS = 30000;
const POST_NAV_SETTLE_MS = 1500;

const PLATFORMS = {
  etsy: {
    homeUrl: 'https://www.etsy.com/messages',
    threadUrl: (id) => `https://www.etsy.com/messages/${id}`,
    loginUrlSubstring: 'signin',
  },
  ebay: {
    // The /cnt/ViewMessage URL is what /mesgweb/ViewMessages/0 redirects to;
    // hitting it directly avoids the redirect hop on every poll.
    homeUrl: 'https://www.ebay.com/cnt/ViewMessage?_caprdt=1&group_type=CORE',
    threadUrl: null,  // eBay has no per-thread URL — we click into threads
    loginUrlSubstring: 'signin.ebay.com',
  },
};

let _browser = null;
const _pages = {};        // platform -> Page
const _mutexes = {};      // platform -> Promise (tail of the queue)

// Mask `navigator.webdriver` on every page Puppeteer touches. Akamai (Etsy's
// bot vendor) reads this property; without the mask, automated polls can
// flip the session into a refresh-loop challenge that bleeds onto the
// human's other Etsy tabs in this profile.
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
  for (const p of await _browser.pages()) await applyStealth(p);
  _browser.on('targetcreated', async (target) => {
    try {
      const p = await target.page();
      if (p) await applyStealth(p);
    } catch {}
  });
  _browser.on('disconnected', () => {
    _browser = null;
    for (const k of Object.keys(_pages)) delete _pages[k];
  });
  return _browser;
}

/**
 * Get-or-create a long-lived tab for the given platform. We try to reuse an
 * existing tab whose URL is on the platform's domain before opening a new one
 * — keeps the host browser tidy across restarts of this module.
 */
async function getPage(platform) {
  const cfg = PLATFORMS[platform];
  if (!cfg) throw new Error(`Unknown platform: ${platform}`);

  if (_pages[platform] && !_pages[platform].isClosed()) {
    return _pages[platform];
  }

  const browser = await getBrowser();
  const targetHost = new URL(cfg.homeUrl).host.replace(/^www\.|^mesg\./, '');

  let page = null;
  for (const p of await browser.pages()) {
    try {
      const u = p.url();
      if (u && u.includes(targetHost)) { page = p; break; }
    } catch (_) {}
  }
  if (!page) {
    page = await browser.newPage();
  }

  page.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);
  _pages[platform] = page;
  return page;
}

/**
 * Serialize all operations on a platform's Page. Callers wrap their work in
 * `withLock(platform, async () => { ... })` so polls and sends can't trample
 * each other on the same tab.
 */
function withLock(platform, fn) {
  const prev = _mutexes[platform] || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  _mutexes[platform] = next.catch(() => {});
  return next;
}

const delay = (ms) => new Promise(r => setTimeout(r, ms));

/**
 * Ensure the platform's tab is on a logged-in inbox-shell page. Navigates
 * if we're not already there. Returns the Page or throws an auth/connect
 * error string in `{ status: 'failed' }` form.
 *
 * Always called from inside withLock(platform).
 */
async function _ensureInboxLoaded(platform, { forceReload = false } = {}) {
  const cfg = PLATFORMS[platform];
  let page;
  try {
    page = await getPage(platform);
  } catch (e) {
    return { ok: false, status: 'failed', reason: 'unreachable', error: `Browser connect failed: ${e.message}` };
  }

  const onPlatformShell = (url) => {
    if (platform === 'etsy') return url.includes('etsy.com/messages');
    if (platform === 'ebay') return url.includes('ebay.com/cnt/ViewMessage') || url.includes('ebay.com/mesgweb');
    return false;
  };

  const currentUrl = page.url();
  const needsNav = forceReload || !onPlatformShell(currentUrl);

  if (needsNav) {
    try {
      await page.goto(cfg.homeUrl, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
      await delay(POST_NAV_SETTLE_MS);
    } catch (e) {
      return { ok: false, status: 'failed', reason: 'unreachable', error: `Navigation failed: ${e.message}` };
    }
  }

  const finalUrl = page.url();
  if (finalUrl.includes(cfg.loginUrlSubstring)) {
    return { ok: false, status: 'failed', reason: 'signed_out', error: 'Redirected to sign-in page' };
  }

  // Platform-specific logged-in marker. We need this because eBay can render
  // a partial signed-out shell on the inbox URL without a hard redirect.
  const loggedIn = await page.evaluate((p) => {
    if (p === 'etsy') {
      try { return !!window.Etsy?.Context?.data?.initial_data?.hasConversationsData; }
      catch { return false; }
    }
    if (p === 'ebay') {
      return !!document.querySelector('[data-testid="messages-inbox"]');
    }
    return false;
  }, platform).catch(() => false);

  if (!loggedIn) {
    return { ok: false, status: 'failed', reason: 'signed_out', error: 'Logged-in marker missing on inbox page' };
  }

  return { ok: true, page };
}

/**
 * Probe whether we're logged in on the given platform. Side effect:
 * updates inbox_auth_status. Returns { status: 'ok' } or { status: 'failed', reason, error }.
 */
async function checkAuth(platform) {
  if (!PLATFORMS[platform]) throw new Error(`Unknown platform: ${platform}`);

  const result = await withLock(platform, async () => {
    const r = await _ensureInboxLoaded(platform);
    if (!r.ok) return { status: 'failed', reason: r.reason, error: r.error };
    return { status: 'ok' };
  });

  recordAuthStatus(platform, result);
  return result;
}

// ---------------------------------------------------------------------------
// List scrapers — return an array of thread metadata. Caller persists.
// ---------------------------------------------------------------------------

/**
 * Scrape the inbox list for the given platform. Returns:
 *   { status: 'ok', threads: [{platform_thread_id, thread_url, participant_name,
 *                              participant_handle, subject, last_message_preview,
 *                              last_message_direction, is_unread, message_count,
 *                              relative_timestamp}, ...] }
 *   or { status: 'failed', reason, error }
 *
 * Side effect: updates inbox_auth_status (via _ensureInboxLoaded).
 */
async function listThreads(platform) {
  if (!PLATFORMS[platform]) throw new Error(`Unknown platform: ${platform}`);

  const result = await withLock(platform, async () => {
    // Force reload on Etsy because the embedded JSON only refreshes on hard
    // navigation; on eBay the conversation list updates live via SPA and we
    // can scrape whatever's currently rendered.
    const r = await _ensureInboxLoaded(platform, { forceReload: platform === 'etsy' });
    if (!r.ok) return { status: 'failed', reason: r.reason, error: r.error };

    const threads = platform === 'etsy'
      ? await _scrapeEtsyList(r.page)
      : await _scrapeEbayList(r.page);

    return { status: 'ok', threads };
  });

  recordAuthStatus(platform, result);
  return result;
}

async function _scrapeEtsyList(page) {
  // Etsy ships the conversation list as initial state on the page. Far more
  // reliable than DOM scraping the rendered list.
  return await page.evaluate(() => {
    const convos = window.Etsy?.Context?.data?.initial_data?.conversations || [];
    return convos.map(c => ({
      platform_thread_id: String(c.conversation_id),
      thread_url: `https://www.etsy.com${c.conversation_url}`,
      participant_name: c.other_user?.display_name || null,
      participant_handle: c.other_user?.username || null,
      subject: c.title || null,
      last_message_preview: c.excerpt || null,
      last_message_direction: c.has_replied ? 'outbound' : 'inbound',
      is_unread: !!c.is_unread,
      message_count: c.message_count || 0,
      relative_timestamp: c.timestamp || c.timestamp_short || null,
    }));
  });
}

async function _scrapeEbayList(page) {
  // eBay renders all conversations into the DOM (no virtualization on this
  // view in practice). We filter to from-member only — system notifications
  // from eBay itself are noise for a customer-support inbox.
  return await page.evaluate(() => {
    const items = document.querySelectorAll('[data-testid="conversation-item__from-member"]');
    return Array.from(items).map(btn => {
      const wrapper = btn.closest('tr') || btn.parentElement;
      const isUnread = !!btn.querySelector('.card__content-unread');
      const sentTitle = btn.querySelector('.card__latest-message svg title');
      const lastMessageDirection = (sentTitle && /sent/i.test(sentTitle.textContent)) ? 'outbound' : 'inbound';

      const text = (sel) => {
        const el = btn.querySelector(sel);
        return el ? el.textContent.trim() : null;
      };

      return {
        platform_thread_id: btn.getAttribute('data-conversation-id'),
        thread_url: null,  // eBay has no deep link; click required to open
        participant_name: text('.card__username .ux-textspans'),
        participant_handle: text('.card__username .ux-textspans'),
        subject: text('.card__conversation-title .ux-textspans'),
        last_message_preview: text('.card__latest-message .ux-textspans'),
        last_message_direction: lastMessageDirection,
        is_unread: isUnread,
        message_count: null,
        relative_timestamp: text('.card__time .ux-textspans'),
      };
    });
  });
}

// ---------------------------------------------------------------------------
// Thread scrapers — return ordered list of messages for one thread.
// ---------------------------------------------------------------------------

/**
 * Open a specific thread and scrape its message list. Returns:
 *   { status: 'ok', messages: [{platform_message_id, direction, body, timestamp_text}, ...] }
 *   or { status: 'failed', reason, error }
 *
 * For Etsy we navigate to the thread URL. For eBay we click the conversation-item
 * in the inbox, since there's no deep-link URL.
 */
async function fetchThread(platform, platformThreadId) {
  if (!PLATFORMS[platform]) throw new Error(`Unknown platform: ${platform}`);

  const result = await withLock(platform, async () => {
    if (platform === 'etsy') {
      return await _fetchEtsyThread(platformThreadId);
    }
    if (platform === 'ebay') {
      return await _fetchEbayThread(platformThreadId);
    }
  });

  recordAuthStatus(platform, result);
  return result;
}

async function _fetchEtsyThread(conversationId) {
  let page;
  try { page = await getPage('etsy'); }
  catch (e) { return { status: 'failed', reason: 'unreachable', error: e.message }; }

  const targetUrl = PLATFORMS.etsy.threadUrl(conversationId);
  const currentUrl = page.url();
  if (!currentUrl.endsWith(`/messages/${conversationId}`)) {
    try {
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
      await delay(POST_NAV_SETTLE_MS);
    } catch (e) {
      return { status: 'failed', reason: 'unreachable', error: `Navigation failed: ${e.message}` };
    }
  }

  if (page.url().includes(PLATFORMS.etsy.loginUrlSubstring)) {
    return { status: 'failed', reason: 'signed_out', error: 'Redirected to sign-in' };
  }

  // Wait for the message list to render (XHR-loaded after page mount).
  // We anchor on the SR-only "Message:" hints because the bubble's class
  // (`message-bubble-margin-left`) is reused for the timestamp footer
  // beneath each bubble — selecting on it produces double-counts.
  try {
    await page.waitForFunction(() => {
      return Array.from(document.querySelectorAll('.msg-list-container span.screen-reader-only'))
        .some(s => /^message:?$/i.test(s.textContent.trim()));
    }, { timeout: 8000 });
  } catch {
    // Empty conversation, attachment-only thread, or slow XHR.
    return { status: 'ok', messages: [] };
  }

  // Extract messages along with the date-separator context. The browser side
  // returns (currentDate, time, direction, body) tuples; the Node side parses
  // them into absolute unix timestamps. Date separators only appear when the
  // day changes — the topmost message in a thread may have no preceding date,
  // in which case sent_at remains null and the store falls back to observation
  // time.
  const rawMessages = await page.evaluate(() => {
    const root = document.querySelector('.msg-list-container');
    if (!root) return [];

    const out = [];
    let currentDate = null;

    const srOnlys = Array.from(root.querySelectorAll('span.screen-reader-only'));
    for (const sr of srOnlys) {
      const label = sr.textContent.trim().replace(/:$/, '').toLowerCase();

      if (label === 'date') {
        // Sibling div: <div>VISIBLE<span SR>HIDDEN</span></div>
        const sib = sr.nextElementSibling;
        if (sib) {
          const visibleNode = sib.childNodes[0];
          const visible = visibleNode && visibleNode.nodeType === Node.TEXT_NODE
            ? visibleNode.textContent.trim()
            : sib.textContent
                .replace(sib.querySelector('.screen-reader-only')?.textContent || '', '')
                .trim();
          if (visible) currentDate = visible;
        }
        continue;
      }

      if (label !== 'message') continue;

      const bodyEl = sr.nextElementSibling;
      const body = bodyEl ? bodyEl.textContent.trim() : '';
      if (!body) continue;

      // Direction marker is on the row container two levels up: it has
      // wt-justify-content-flex-{start|end} but NOT a wt-align-items-flex-*
      // class. flex-end => outbound (seller view), flex-start => inbound.
      let direction = 'unknown';
      let n = sr.parentElement;
      for (let i = 0; i < 12 && n; i++) {
        const cls = (typeof n.className === 'string') ? n.className : '';
        const flex = cls.match(/wt-justify-content-flex-(start|end)/);
        const hasAlignFlex = /wt-align-items-flex-(start|end)/.test(cls);
        if (flex && !hasAlignFlex) {
          direction = flex[1] === 'end' ? 'outbound' : 'inbound';
          break;
        }
        n = n.parentElement;
      }

      // Per-bubble time text — picked from the closest .timestamp-color that
      // comes AFTER the bubble in DOM order.
      let timeText = null;
      let p = sr.parentElement;
      for (let i = 0; i < 12 && p && !timeText; i++) {
        const candidates = p.querySelectorAll('.timestamp-color');
        for (const c of candidates) {
          if (sr.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING) {
            timeText = c.textContent.trim();
            break;
          }
        }
        p = p.parentElement;
      }

      out.push({ direction, body, date_text: currentDate, time_text: timeText });
    }
    return out;
  });

  // Parse (date, time) → unix ms on the Node side using the server's local TZ
  // (Etsy renders timestamps in the operator's browser timezone, which we
  // assume matches the server's). Year is inferred via "if it's >7d in the
  // future, use last year." Returns null on unparseable inputs; the store
  // then falls back to observation time so we never drop a message.
  const messages = rawMessages.map((m, idx) => ({
    platform_message_id: `etsy-${idx}-${m.body.slice(0, 30).replace(/\s+/g, '_')}`,
    direction: m.direction,
    body: m.body,
    timestamp_text: m.time_text,
    date_text: m.date_text,
    sent_at: _parseEtsyDateTime(m.date_text, m.time_text),
  }));

  return { status: 'ok', messages };
}

// Helper: combine "Wed, Mar 11" + "4:18 PM" → unix ms (local TZ). Returns
// null if either piece is missing or unparseable.
function _parseEtsyDateTime(dateStr, timeStr) {
  if (!dateStr || !timeStr) return null;

  const MONTHS = { jan:0, feb:1, mar:2, apr:3, may:4, jun:5, jul:6, aug:7, sep:8, oct:9, nov:10, dec:11 };
  const dateMatch = dateStr.trim().match(/(?:[A-Za-z]+,?\s+)?([A-Za-z]{3})[a-z]*\s+(\d{1,2})/);
  const timeMatch = timeStr.trim().match(/(\d{1,2}):(\d{2})\s*([AP]M)?/i);
  if (!dateMatch || !timeMatch) return null;

  const month = MONTHS[dateMatch[1].toLowerCase().slice(0, 3)];
  const day = parseInt(dateMatch[2], 10);
  if (month === undefined || isNaN(day)) return null;

  let hour = parseInt(timeMatch[1], 10);
  const minute = parseInt(timeMatch[2], 10);
  const ampm = (timeMatch[3] || '').toUpperCase();
  if (ampm === 'PM' && hour < 12) hour += 12;
  if (ampm === 'AM' && hour === 12) hour = 0;

  const now = new Date();
  let d = new Date(now.getFullYear(), month, day, hour, minute);
  // If the parsed date lands more than 7 days in the future, the message is
  // from last year (Etsy doesn't print the year on recent items).
  if (d.getTime() - now.getTime() > 7 * 24 * 60 * 60 * 1000) {
    d = new Date(now.getFullYear() - 1, month, day, hour, minute);
  }
  return d.getTime();
}

async function _fetchEbayThread(conversationId) {
  // eBay: ensure inbox is loaded, then click the conversation-item button.
  const r = await _ensureInboxLoaded('ebay');
  if (!r.ok) return { status: 'failed', reason: r.reason, error: r.error };
  const page = r.page;

  // Click the item if not already focused
  const clicked = await page.evaluate((id) => {
    const btn = document.querySelector(`button[data-conversation-id="${id}"]`);
    if (!btn) return false;
    btn.scrollIntoView({ block: 'center' });
    btn.click();
    return true;
  }, conversationId);

  if (!clicked) {
    return { status: 'failed', reason: 'not_found', error: `Conversation ${conversationId} not in inbox list` };
  }

  // Wait for the thread panel to render bubbles
  try {
    await page.waitForSelector('[data-testid="messages-thread"] [data-testid="message-bubble__wrapper"]', { timeout: 8000 });
  } catch {
    return { status: 'ok', messages: [] };
  }

  const messages = await page.evaluate(() => {
    const wrappers = document.querySelectorAll('[data-testid="messages-thread"] [data-testid="message-bubble__wrapper"]');
    return Array.from(wrappers).map((w, idx) => {
      // Inbound bubbles carry the __grey modifier; outbound do not.
      const cls = (typeof w.className === 'string') ? w.className : '';
      const direction = cls.includes('app-conversation__message-bubble__grey') ? 'inbound' : 'outbound';

      // Body: each text run is in a [data-testid="ux-textual-display"] span; eBay
      // also duplicates each into a sibling .clipped span for screen readers.
      // Take just the visible runs and join with \n.
      const runs = w.querySelectorAll('[data-testid="message-bubble__message"] [data-testid="ux-textual-display"] .ux-textspans');
      const body = Array.from(runs).map(r => r.textContent.trim()).filter(Boolean).join('\n').trim() || null;
      if (!body) return null;

      const tsEl = w.querySelector('[data-testid="message-bubble_posted-time"]');
      const timestampText = tsEl ? tsEl.textContent.trim() : null;

      return {
        platform_message_id: `ebay-${idx}-${body.slice(0, 30).replace(/\s+/g, '_')}`,
        direction,
        body,
        timestamp_text: timestampText,
      };
    }).filter(Boolean);
  });

  return { status: 'ok', messages };
}

// Only signed_out + unreachable are auth-relevant. not_found, timeout, and
// other logic errors don't tell us anything about login state, so we leave
// the existing auth_status row alone.
const AUTH_RELEVANT_REASONS = new Set(['signed_out', 'unreachable']);

function recordAuthStatus(platform, result) {
  const conn = db.getDb();
  const now = Date.now();
  if (result.status === 'ok') {
    conn.prepare(`
      UPDATE inbox_auth_status
         SET status = 'ok', checked_at = ?, failed_at = NULL, error_message = NULL
       WHERE platform = ?
    `).run(now, platform);
    return;
  }
  if (result.status === 'failed' && AUTH_RELEVANT_REASONS.has(result.reason)) {
    conn.prepare(`
      UPDATE inbox_auth_status
         SET status = 'failed', checked_at = ?, failed_at = ?, error_message = ?
       WHERE platform = ?
    `).run(now, now, `${result.reason}: ${result.error}`, platform);
  }
}

function getAuthStatus(platform) {
  const conn = db.getDb();
  return conn.prepare('SELECT * FROM inbox_auth_status WHERE platform = ?').get(platform);
}

function getAllAuthStatuses() {
  return db.getDb().prepare('SELECT * FROM inbox_auth_status').all();
}

module.exports = {
  PLATFORMS,
  getBrowser,
  getPage,
  withLock,
  checkAuth,
  listThreads,
  fetchThread,
  getAuthStatus,
  getAllAuthStatuses,
};

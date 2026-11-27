/**
 * Inbox Poller
 *
 * Sweep-driven scheduler. Each tick refreshes the messages-list page for a
 * platform and compares the per-thread fingerprint (unread, preview,
 * direction) against what we have stored. Only threads whose fingerprint
 * changed get opened — no time-tier walk through every conversation.
 *
 * The single exception is the UI-focused thread, which gets a 30s fast poll
 * so a buyer's reply lands in the open panel without waiting for the next
 * sweep.
 *
 * Tab contention model unchanged: each platform has a single Puppeteer tab,
 * serialized by inbox-browser.js's per-platform mutex.
 */

const browser = require('./inbox-browser');
const store = require('./inbox-store');
const db = require('./db');

const PLATFORMS = ['etsy', 'ebay'];

// Etsy needs a hard nav to refresh the embedded conversations JSON; eBay's
// SPA list updates live so we can sweep cheaper.
const SWEEP_INTERVAL_MS = {
  etsy: 60_000,
  ebay: 30_000,
};
const ACTIVE_POLL_MS = 30_000;
const TICK_BASE_MS = 5_000;
const TICK_JITTER_MS = 1_000;

const ACTIVE_FOCUS_TTL_MS = 5 * 60_000;

// When a platform's auth_status is failed, we quarantine that platform —
// no sweeps, no thread fetches — for this long. Stops the "login loop"
// pathology where every tick navigates the user's in-progress sign-in page
// back to /messages → bounced to login → cycle. The window expires
// automatically; the next tick then makes one attempt. If it fails,
// recordAuthStatus updates failed_at to now and the quarantine renews.
const AUTH_QUARANTINE_MS = 5 * 60_000;

const _state = {
  running: false,
  loops: {},                 // platform -> { running, lastSweepAt, lastActivePollAt }
  tickListeners: [],          // for tests: invoked after every tick
};

function _log(...args) {
  console.log('[inbox-poller]', ...args);
}

function _sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function _jitteredSleep(base, jitter) {
  const ms = base + Math.floor(Math.random() * jitter);
  return _sleep(ms);
}

function _isQuarantined(platform) {
  const status = browser.getAuthStatus(platform);
  if (!status || status.status !== 'failed' || !status.failed_at) return false;
  return (Date.now() - status.failed_at) < AUTH_QUARANTINE_MS;
}

function _getActiveThread(platform) {
  return db.getDb().prepare(`
    SELECT * FROM inbox_threads
     WHERE platform = ?
       AND ui_focused_at IS NOT NULL
       AND ui_focused_at > ?
     ORDER BY ui_focused_at DESC
     LIMIT 1
  `).get(platform, Date.now() - ACTIVE_FOCUS_TTL_MS);
}

// Has the list-page view of a thread changed since we last persisted it?
// `existing` is the inbox_threads row (or null for brand-new threads);
// `scraped` is the row coming back from listThreads().
function _fingerprintChanged(existing, scraped) {
  if (!existing) return true;
  const oldUnread = existing.unread_count > 0;
  const newUnread = !!scraped.is_unread;
  if (oldUnread !== newUnread) return true;
  if ((existing.last_message_preview || '') !== (scraped.last_message_preview || '')) return true;
  if ((existing.last_message_direction || '') !== (scraped.last_message_direction || '')) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Per-platform tick: do one unit of work, then return.
// ---------------------------------------------------------------------------

async function _tickPlatform(platform) {
  if (_isQuarantined(platform)) {
    return { kind: 'quarantined' };
  }

  const loop = _state.loops[platform];
  const active = _getActiveThread(platform);

  const sweepDue = !loop.lastSweepAt || (Date.now() - loop.lastSweepAt) >= SWEEP_INTERVAL_MS[platform];

  if (sweepDue) {
    const changed = await _doSweep(platform);
    loop.lastSweepAt = Date.now();

    let activeFetched = false;
    for (const t of changed) {
      await _pollThread(platform, t.platform_thread_id);
      if (active && t.platform_thread_id === active.platform_thread_id) {
        activeFetched = true;
        loop.lastActivePollAt = Date.now();
      }
    }

    // If the sweep moved the tab off the active thread, restore it so the
    // next active tick is cheap. Also acts as the active poll for this tick.
    if (active && !activeFetched) {
      await _pollThread(platform, active.platform_thread_id);
      loop.lastActivePollAt = Date.now();
    }

    return { kind: 'sweep', changed: changed.length };
  }

  // No sweep this tick — just keep the active thread fresh.
  const activePollDue = active && (!loop.lastActivePollAt || (Date.now() - loop.lastActivePollAt) >= ACTIVE_POLL_MS);
  if (activePollDue) {
    await _pollThread(platform, active.platform_thread_id);
    loop.lastActivePollAt = Date.now();
    return { kind: 'active-poll', threadId: active.platform_thread_id };
  }

  return { kind: 'idle' };
}

// Refresh the inbox list and return the scraped rows whose fingerprint
// differs from what we have stored. Always upserts every scraped row so the
// UI's thread list stays current; only the diff drives subsequent fetches.
async function _doSweep(platform) {
  const result = await browser.listThreads(platform);
  if (result.status !== 'ok') {
    _log(`${platform} sweep failed:`, result.reason, result.error);
    return [];
  }

  const changed = [];
  for (const t of result.threads) {
    const existing = store.getThreadByPlatformId(platform, t.platform_thread_id);
    if (_fingerprintChanged(existing, t)) changed.push(t);
    store.upsertThread(platform, t);
  }

  if (changed.length > 0) {
    _log(`${platform} sweep: ${result.threads.length} threads, ${changed.length} changed`);
  }
  return changed;
}

async function _pollThread(platform, platformThreadId) {
  const result = await browser.fetchThread(platform, platformThreadId);
  if (result.status !== 'ok') {
    _log(`${platform} fetchThread(${platformThreadId}) failed:`, result.reason, result.error);
    return;
  }
  const t = store.getThreadByPlatformId(platform, platformThreadId);
  if (!t) return;
  const append = store.appendMessagesViaTailMatch(t.id, result.messages);
  if (append.appended > 0 || append.status === 'no-overlap-skipped') {
    _log(`${platform} thread ${platformThreadId}: ${append.status}, appended=${append.appended}, overlap=${append.overlap}`);
  }
}

// ---------------------------------------------------------------------------
// Per-platform loop driver
// ---------------------------------------------------------------------------

async function _runLoop(platform) {
  _state.loops[platform].running = true;
  _log(`${platform} loop started`);

  while (_state.running) {
    try {
      const result = await _tickPlatform(platform);
      _state.tickListeners.forEach(fn => { try { fn(platform, result); } catch {} });
    } catch (e) {
      _log(`${platform} tick error:`, e.message);
    }
    await _jitteredSleep(TICK_BASE_MS, TICK_JITTER_MS);
  }
  _state.loops[platform].running = false;
  _log(`${platform} loop stopped`);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

function start() {
  if (_state.running) return;
  _state.running = true;
  for (const p of PLATFORMS) {
    _state.loops[p] = { running: false, lastSweepAt: null, lastActivePollAt: null };
    _runLoop(p);  // fire-and-forget; lifecycle managed via _state.running
  }
}

async function stop() {
  _state.running = false;
  while (PLATFORMS.some(p => _state.loops[p]?.running)) {
    await _sleep(100);
  }
}

/** Manually request a fresh poll on one thread. Returns the append summary. */
async function refreshNow(platform, platformThreadId) {
  const t = store.getThreadByPlatformId(platform, platformThreadId);
  if (!t) return { status: 'failed', error: 'unknown thread' };
  await _pollThread(platform, platformThreadId);
  return { status: 'ok' };
}

/**
 * Manually retry auth on one platform — runs a single checkAuth() outside
 * the tick cadence. Used after the operator (re-)launches the CDP browser
 * or signs in fresh. On success, the auth quarantine clears via
 * recordAuthStatus and the next tick proceeds normally.
 */
async function recheckAuth(platform) {
  if (!PLATFORMS.includes(platform)) return { status: 'failed', error: 'unknown platform' };
  return await browser.checkAuth(platform);
}

/** Add a hook called after every tick. For tests / observability. */
function onTick(fn) {
  _state.tickListeners.push(fn);
  return () => {
    const idx = _state.tickListeners.indexOf(fn);
    if (idx >= 0) _state.tickListeners.splice(idx, 1);
  };
}

module.exports = {
  start,
  stop,
  refreshNow,
  recheckAuth,
  onTick,
  // re-exports — convenient for the API layer
  markActive: store.markActive,
  listThreads: store.listThreads,
  getStoredMessages: store.getStoredMessages,
};

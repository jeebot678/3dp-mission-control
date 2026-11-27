/**
 * Inbox Store
 *
 * Pure SQLite-backed persistence for inbox threads + messages. The poller
 * (inbox-poller.js) calls into this module to record what the scraper
 * (inbox-browser.js) returned. The HTTP layer (inbox-api, future) reads
 * from this module — never invokes the scraper synchronously.
 *
 * Tail-matching is the dedup mechanism: scrapes return a sliding window of
 * the most recent visible messages, and we append only what extends our
 * stored transcript. See appendMessagesViaTailMatch() for the algorithm.
 */

const db = require('./db');

// A thread is `active` only while the UI is focused on it (heartbeat
// updates ui_focused_at).
const ACTIVE_HEARTBEAT_TTL_MS = 5 * 60_000;

// ---------------------------------------------------------------------------
// Thread upsert + lookup
// ---------------------------------------------------------------------------

/**
 * Insert or update a thread row from a scrape. Returns the thread's local ID.
 * The legacy poll_tier / next_poll_at columns are left untouched — the
 * sweep-driven poller doesn't use them.
 */
function upsertThread(platform, meta) {
  const conn = db.getDb();
  const now = Date.now();

  const existing = conn.prepare(`
    SELECT id FROM inbox_threads WHERE platform = ? AND platform_thread_id = ?
  `).get(platform, meta.platform_thread_id);

  if (existing) {
    conn.prepare(`
      UPDATE inbox_threads SET
        thread_url = COALESCE(?, thread_url),
        participant_name = COALESCE(?, participant_name),
        participant_handle = COALESCE(?, participant_handle),
        subject = COALESCE(?, subject),
        last_message_preview = COALESCE(?, last_message_preview),
        last_message_direction = COALESCE(?, last_message_direction),
        unread_count = ?,
        updated_at = ?
      WHERE id = ?
    `).run(
      meta.thread_url,
      meta.participant_name,
      meta.participant_handle,
      meta.subject,
      meta.last_message_preview,
      meta.last_message_direction,
      meta.is_unread ? 1 : 0,
      now,
      existing.id
    );
    return existing.id;
  }

  const result = conn.prepare(`
    INSERT INTO inbox_threads (
      platform, platform_thread_id, thread_url, participant_name,
      participant_handle, subject, last_message_preview, last_message_direction,
      unread_count, last_message_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    platform,
    meta.platform_thread_id,
    meta.thread_url,
    meta.participant_name,
    meta.participant_handle,
    meta.subject,
    meta.last_message_preview,
    meta.last_message_direction,
    meta.is_unread ? 1 : 0,
    now,    // last_message_at — provisional; bumped when we ingest a new message
    now,
    now
  );
  return result.lastInsertRowid;
}

function getThreadById(id) {
  return db.getDb().prepare('SELECT * FROM inbox_threads WHERE id = ?').get(id);
}

function getThreadByPlatformId(platform, platformThreadId) {
  return db.getDb().prepare(`
    SELECT * FROM inbox_threads WHERE platform = ? AND platform_thread_id = ?
  `).get(platform, platformThreadId);
}

function listThreads(platform = null) {
  const conn = db.getDb();
  if (platform) {
    return conn.prepare(`
      SELECT * FROM inbox_threads WHERE platform = ? ORDER BY last_message_at DESC
    `).all(platform);
  }
  return conn.prepare('SELECT * FROM inbox_threads ORDER BY last_message_at DESC').all();
}

// ---------------------------------------------------------------------------
// Messages — tail-matched append
// ---------------------------------------------------------------------------

/** Normalize body text so cosmetic whitespace differences between scrapes
 *  don't break tail-matching. */
function normalizeBody(s) {
  return (s || '').trim().replace(/\s+/g, ' ');
}

function messagesEqual(a, b) {
  return a.direction === b.direction
      && normalizeBody(a.body) === normalizeBody(b.body);
}

/**
 * Find the longest L >= 1 such that the last L messages of `stored` match
 * the first L messages of `scraped`. Returns 0 if no overlap.
 */
function findTailOverlap(stored, scraped) {
  const maxL = Math.min(stored.length, scraped.length);
  for (let L = maxL; L >= 1; L--) {
    let ok = true;
    for (let i = 0; i < L; i++) {
      if (!messagesEqual(stored[stored.length - L + i], scraped[i])) {
        ok = false;
        break;
      }
    }
    if (ok) return L;
  }
  return 0;
}

function getStoredMessages(threadId) {
  return db.getDb().prepare(`
    SELECT id, direction, body, sent_at, send_status, send_error,
           send_attempted_at, send_delivered_at
      FROM inbox_messages
     WHERE thread_id = ?
     ORDER BY id ASC
  `).all(threadId);
}

/**
 * Append messages from a scrape, deduplicating by tail-overlap with the
 * existing stored transcript.
 *
 * Returns { appended: N, overlap: L, status: 'first-seen' | 'overlap' | 'no-overlap-skipped' | 'no-op' }.
 *
 *   first-seen          stored is empty → all scraped messages appended
 *   overlap             L >= 1 → scraped[L..] appended
 *   no-overlap-skipped  stored is non-empty but no overlap found →
 *                         do NOT append; wait for the next scrape to overlap.
 *                         Protects against duplicating history if a window
 *                         drifts out of alignment.
 *   no-op               scraped is empty
 */
function appendMessagesViaTailMatch(threadId, scraped) {
  if (!scraped || scraped.length === 0) {
    return { appended: 0, overlap: 0, status: 'no-op', backfilled: 0 };
  }

  const stored = getStoredMessages(threadId);
  const conn = db.getDb();
  const now = Date.now();

  // Resolve sent_at for an inserted row: prefer the scraper-provided absolute
  // timestamp; fall back to "now" only when the scraper couldn't parse one
  // (typically the topmost message of a thread, which has no preceding date
  // separator). Never returns null — the column is NOT NULL in spirit.
  const resolveSentAt = (m) => (typeof m.sent_at === 'number' && !isNaN(m.sent_at)) ? m.sent_at : now;

  if (stored.length === 0) {
    const insert = conn.prepare(`
      INSERT INTO inbox_messages (
        thread_id, platform_message_id, direction, body, sent_at, created_at
      ) VALUES (?, NULL, ?, ?, ?, ?)
    `);
    const tx = conn.transaction((msgs) => {
      for (const m of msgs) {
        insert.run(threadId, m.direction, m.body, resolveSentAt(m), now);
      }
    });
    tx(scraped);
    bumpLastMessageAtFromScrape(threadId, scraped);
    return { appended: scraped.length, overlap: 0, status: 'first-seen', backfilled: 0 };
  }

  const L = findTailOverlap(stored, scraped);
  if (L === 0) {
    return { appended: 0, overlap: 0, status: 'no-overlap-skipped', backfilled: 0 };
  }

  // Backfill: where the scrape gave us a real sent_at but the stored row's
  // sent_at is wrong (older code stamped it at observation time), update it.
  // Only touch rows where the value actually differs to avoid pointless writes.
  const updateSentAt = conn.prepare(`UPDATE inbox_messages SET sent_at = ? WHERE id = ? AND sent_at != ?`);
  let backfilled = 0;
  const tx1 = conn.transaction(() => {
    for (let i = 0; i < L; i++) {
      const storedRow = stored[stored.length - L + i];
      const scrapedMsg = scraped[i];
      if (typeof scrapedMsg.sent_at === 'number' && !isNaN(scrapedMsg.sent_at)) {
        const r = updateSentAt.run(scrapedMsg.sent_at, storedRow.id, scrapedMsg.sent_at);
        if (r.changes > 0) backfilled++;
      }
    }
  });
  tx1();

  const newOnes = scraped.slice(L);
  if (newOnes.length > 0) {
    const insert = conn.prepare(`
      INSERT INTO inbox_messages (
        thread_id, platform_message_id, direction, body, sent_at, created_at
      ) VALUES (?, NULL, ?, ?, ?, ?)
    `);
    const tx2 = conn.transaction((msgs) => {
      for (const m of msgs) {
        insert.run(threadId, m.direction, m.body, resolveSentAt(m), now);
      }
    });
    tx2(newOnes);
  }

  bumpLastMessageAtFromScrape(threadId, scraped);
  return {
    appended: newOnes.length,
    overlap: L,
    status: 'overlap',
    backfilled,
  };
}

// Set the thread's last_message_at to the latest sent_at across the whole
// scrape window. If the scrape didn't include parseable timestamps, fall back
// to current time so the thread doesn't sort to "1970".
function bumpLastMessageAtFromScrape(threadId, scraped) {
  let latest = 0;
  for (const m of scraped) {
    if (typeof m.sent_at === 'number' && !isNaN(m.sent_at) && m.sent_at > latest) {
      latest = m.sent_at;
    }
  }
  const ts = latest > 0 ? latest : Date.now();
  db.getDb().prepare(`
    UPDATE inbox_threads SET last_message_at = ?, updated_at = ? WHERE id = ?
  `).run(ts, Date.now(), threadId);
}

// ---------------------------------------------------------------------------
// Active-thread heartbeat
// ---------------------------------------------------------------------------

/** UI calls this on thread-open and every ~30s while the thread is focused.
 *  Drives the active-thread fast-poll path; absence of heartbeats lets the
 *  thread drop back to sweep-driven polling. */
function markActive(threadId) {
  db.getDb().prepare(`
    UPDATE inbox_threads SET ui_focused_at = ? WHERE id = ?
  `).run(Date.now(), threadId);
}

function isActive(thread) {
  if (!thread.ui_focused_at) return false;
  return (Date.now() - thread.ui_focused_at) < ACTIVE_HEARTBEAT_TTL_MS;
}

module.exports = {
  // for tests
  normalizeBody,
  messagesEqual,
  findTailOverlap,
  // thread CRUD
  upsertThread,
  getThreadById,
  getThreadByPlatformId,
  listThreads,
  // messages
  getStoredMessages,
  appendMessagesViaTailMatch,
  // active-thread heartbeat
  markActive,
  isActive,
};

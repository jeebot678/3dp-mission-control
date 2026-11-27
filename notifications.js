// Toast notifications — sticky live-state model.
//
// Server holds a small FIFO queue of currently-active toasts (max 5). Each
// poll, clients render the full role-filtered set. A toast disappears only
// when (a) a user clicks its X (POST /api/notifications/:id/dismiss) or
// (b) FIFO eviction trims it because a newer one pushed the queue past 5.
// Dismissal is global — once anyone X's a toast, every client drops it on
// their next poll.
//
// The 5-cap also acts as the spam ceiling: a user who's been away for days
// never sees a wall of stale events, just at most the 5 newest.

const MAX_TOASTS = 5;

// Hardcoded role audience per type. Add new types here — the API filter
// keys off this map. A type with no entry raises in emit() so a typo can't
// silently fanout to everyone.
const AUDIENCE = Object.freeze({
  printer_job_finished:  ['root', 'cofounder'],
  printer_job_failed:    ['root', 'cofounder'],
  printer_job_cancelled: ['root', 'cofounder'],
  backup_started:        ['root', 'cofounder'],
  backup_completed:      ['root', 'cofounder'],
  backup_failed:         ['root', 'cofounder'],
});

let nextId = 1;
const queue = []; // [{ id, type, severity, title, body, audienceRoles, createdAt, context, dedupKey }]

// Emit a notification. dedupKey, when set, replaces any prior entry with the
// same key (no duplicate toasts stacking). Otherwise appends. FIFO trim
// happens after — if the queue would exceed MAX_TOASTS, the oldest is
// dropped silently.
function emit({ type, severity, title, body, context, dedupKey, ttlMs }) {
  const audienceRoles = AUDIENCE[type];
  if (!audienceRoles) {
    throw new Error(`notifications.emit: unknown type "${type}" — add it to AUDIENCE`);
  }
  if (dedupKey) {
    for (let i = queue.length - 1; i >= 0; i--) {
      if (queue[i].dedupKey === dedupKey) queue.splice(i, 1);
    }
  }
  // Optional TTL: caller passes ttlMs to make the toast self-evict from
  // listFor() once the window elapses, so transient events (printer
  // finished/failed/cancelled) don't sit on screen forever.
  const expiresAt = (typeof ttlMs === 'number' && ttlMs > 0) ? Date.now() + ttlMs : null;
  const record = {
    id: String(nextId++),
    type,
    severity: severity || 'info',
    title: title || '',
    body: body || '',
    audienceRoles,
    createdAt: new Date().toISOString(),
    expiresAt,
    context: context || {},
    dedupKey: dedupKey || null,
  };
  queue.push(record);
  while (queue.length > MAX_TOASTS) queue.shift();
  return record;
}

// Drop expired entries in-place. Called from listFor() so reads always see a
// fresh view; we don't need a background timer.
function pruneExpired() {
  const now = Date.now();
  for (let i = queue.length - 1; i >= 0; i--) {
    const e = queue[i].expiresAt;
    if (e && e <= now) queue.splice(i, 1);
  }
}

// Auto-dismiss by dedupKey. Used when an underlying condition resolves so
// the toast disappears for every user without anyone having to click X.
function clearByDedupKey(dedupKey) {
  if (!dedupKey) return 0;
  let removed = 0;
  for (let i = queue.length - 1; i >= 0; i--) {
    if (queue[i].dedupKey === dedupKey) {
      queue.splice(i, 1);
      removed++;
    }
  }
  return removed;
}

// User-initiated dismissal. Returns the removed record (or null) so the
// caller can authorise based on audience — a builder shouldn't be able to
// dismiss a printer_job_finished toast they can't even see.
function dismiss(id) {
  const sid = String(id);
  for (let i = 0; i < queue.length; i++) {
    if (queue[i].id === sid) {
      const [removed] = queue.splice(i, 1);
      return removed;
    }
  }
  return null;
}

// Return the current queue filtered to entries the supplied roles can see.
// Order matches insertion order (oldest first); the client renders top-to-
// bottom in the same order.
function listFor(roles) {
  pruneExpired();
  const userRoles = Array.isArray(roles) ? roles : [];
  return queue.filter(n => n.audienceRoles.some(r => userRoles.includes(r)));
}

function _snapshot() { return queue.slice(); }

module.exports = { emit, clearByDedupKey, dismiss, listFor, AUDIENCE, _snapshot };

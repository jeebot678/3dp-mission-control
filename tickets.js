/**
 * Tickets — operational issue tracking.
 *
 * Audience: root, cofounder, builder (see auth.PAGES.TICKETS).
 *
 * Permission model:
 *   - Anyone with TICKETS access can create tickets, view all tickets, and
 *     comment on any ticket.
 *   - Admins (root/cofounder) can edit any field on any ticket.
 *   - Builders can edit only tickets they created OR are assigned to.
 *   - Delete is admin-only.
 *
 * Status machine:
 *   open → in_progress → resolved → closed
 *                      ↘ blocked ↗  (blocked is a soft pause)
 *   Reopening (closed → open) is allowed via PATCH; the resolved_at /
 *   closed_at fields are recomputed each time the status transitions.
 *
 * Priority + SLA:
 *   critical: 4h    high: 24h    medium: 72h    low: 168h (7d)
 *   due_at is computed from created_at + SLA on insert. If priority changes
 *   later via update(), due_at is recomputed from the original created_at so
 *   bumping a 4-day-old Low ticket to Critical immediately marks it overdue.
 *
 * Activity log:
 *   Every status change, assignment, priority shift, and user comment is
 *   appended to ticket_comments. Activity entries carry an activity_type
 *   (status_changed | priority_changed | assigned | category_changed |
 *   order_link_changed | created) and activity_meta JSON with {from,to};
 *   user comments leave activity_type NULL and put text in body. Renderers
 *   key off activity_type to draw either a comment bubble or a thin
 *   "Alice changed status from Open to In Progress" line.
 *
 * Attachments are written to disk under data/ticket-attachments/<id>/ with
 * the on-disk filename "<attachment_id>.<ext>" so duplicate original names
 * don't collide. Mirrors the design_jobs attachment pattern.
 */

const fs = require('fs');
const path = require('path');
const db = require('./db');
const usersDb = require('./users-db');

const DATA_DIR = process.env.PRINTGEEK_DATA_DIR || path.join(__dirname, 'data');
const ATTACHMENT_DIR = path.join(DATA_DIR, 'ticket-attachments');
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024; // 25 MB per file

// Allowed enums. Anything not in these sets is rejected at the API layer
// before it can reach the DB.
const STATUSES   = ['open', 'in_progress', 'blocked', 'resolved', 'closed'];
const PRIORITIES = ['critical', 'high', 'medium', 'low'];
const CATEGORIES = ['order_replacement', 'equipment', 'supplies', 'customer_issue', 'bug', 'other'];
const ORDER_PLATFORMS = ['etsy', 'ebay', 'medusa'];

// SLA in milliseconds. Used both at create time (initial due_at) and during
// priority changes (recompute due_at from the original created_at).
const SLA_MS = Object.freeze({
  critical: 4 * 60 * 60 * 1000,
  high:     24 * 60 * 60 * 1000,
  medium:   72 * 60 * 60 * 1000,
  low:      168 * 60 * 60 * 1000,
});

const ACTIVITY_TYPES = Object.freeze({
  CREATED:            'created',
  STATUS_CHANGED:     'status_changed',
  PRIORITY_CHANGED:   'priority_changed',
  ASSIGNED:           'assigned',
  CATEGORY_CHANGED:   'category_changed',
  ORDER_LINK_CHANGED: 'order_link_changed',
});

function ensureAttachmentDir(ticketId) {
  const dir = path.join(ATTACHMENT_DIR, String(ticketId));
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function safeExt(originalName) {
  if (!originalName) return 'bin';
  const m = String(originalName).toLowerCase().match(/\.([a-z0-9]{1,8})$/);
  return m ? m[1] : 'bin';
}

function normEnum(value, allowed, fieldName) {
  if (value == null || value === '') return null;
  const v = String(value).toLowerCase();
  if (!allowed.includes(v)) throw new Error(`invalid ${fieldName}: ${value}`);
  return v;
}

function normalizeOrderLink(platform, orderId) {
  const p = normEnum(platform, ORDER_PLATFORMS, 'related_order_platform');
  const o = orderId == null || orderId === '' ? null : String(orderId).trim();
  // Either both or neither — half-linked state is a footgun.
  if ((p && !o) || (!p && o)) {
    throw new Error('related_order_platform and related_order_id must be set together');
  }
  return { platform: p, orderId: o };
}

function computeDueAt(priority, createdAt) {
  const ms = SLA_MS[priority];
  if (!ms) return null;
  return createdAt + ms;
}

// ---------- visibility ----------

function canSeeTickets(roles) {
  return (roles || []).some(r => r === 'root' || r === 'cofounder' || r === 'builder');
}

function isAdmin(roles) {
  return (roles || []).some(r => r === 'root' || r === 'cofounder');
}

/**
 * Can `user` edit (fields other than comments) on this ticket? Admins
 * always; builders only when they're the creator or the assignee.
 */
function canEditTicket(ticket, userId, roles) {
  if (isAdmin(roles)) return true;
  if (!(roles || []).includes('builder')) return false;
  return ticket.created_by_user_id === userId
      || ticket.assigned_to_user_id === userId;
}

// ---------- hydration ----------

const _userCache = new Map(); // id → {username,display_name} for the request lifetime
function lookupUser(id) {
  if (!id) return null;
  if (_userCache.has(id)) return _userCache.get(id);
  let u = null;
  try {
    const row = usersDb.getUserById(id);
    if (row) u = { id: row.id, username: row.username, display_name: row.display_name || row.username };
  } catch { /* best-effort */ }
  _userCache.set(id, u);
  return u;
}

function hydrate(row, { withComments = false, withAttachments = false } = {}) {
  if (!row) return null;
  const out = {
    ...row,
    creator: lookupUser(row.created_by_user_id),
    assignee: lookupUser(row.assigned_to_user_id),
    is_overdue: !!(row.due_at && row.due_at < Date.now()
                   && row.status !== 'resolved' && row.status !== 'closed'),
  };
  if (withComments) {
    out.comments = listComments(row.id);
  }
  if (withAttachments) {
    out.attachments = listAttachments(row.id);
  }
  return out;
}

function listComments(ticketId) {
  const rows = db.getDb().prepare(`
    SELECT id, ticket_id, user_id, body, activity_type, activity_meta, created_at
    FROM ticket_comments
    WHERE ticket_id = ?
    ORDER BY created_at ASC, id ASC
  `).all(ticketId);
  return rows.map(r => ({
    ...r,
    activity_meta: r.activity_meta ? safeJsonParse(r.activity_meta) : null,
    author: lookupUser(r.user_id),
  }));
}

function listAttachments(ticketId) {
  const rows = db.getDb().prepare(`
    SELECT id, ticket_id, filename, original_name, mime_type, size_bytes, uploaded_by_user_id, uploaded_at
    FROM ticket_attachments
    WHERE ticket_id = ?
    ORDER BY uploaded_at ASC, id ASC
  `).all(ticketId);
  return rows.map(r => ({ ...r, uploader: lookupUser(r.uploaded_by_user_id) }));
}

function safeJsonParse(s) {
  try { return JSON.parse(s); } catch { return null; }
}

// ---------- queries ----------

function getById(id, opts) {
  const row = db.getDb().prepare(`SELECT * FROM tickets WHERE id = ?`).get(id);
  return hydrate(row, opts);
}

/**
 * List tickets with filters. All filters optional; `mine` flips both
 * "assigned to me" and "created by me" so a builder's "mine" view shows
 * everything they're responsible for.
 *
 * Sort order: open tickets first (open + in_progress + blocked), then by
 * priority severity (critical → low), then by due_at ascending (soonest
 * deadline first), with id as the stable tiebreaker.
 */
function list(filters = {}) {
  const where = [];
  const params = {};
  if (filters.status) {
    if (!STATUSES.includes(filters.status)) throw new Error('invalid status filter');
    where.push(`status = @status`);
    params.status = filters.status;
  }
  if (filters.priority) {
    if (!PRIORITIES.includes(filters.priority)) throw new Error('invalid priority filter');
    where.push(`priority = @priority`);
    params.priority = filters.priority;
  }
  if (filters.category) {
    if (!CATEGORIES.includes(filters.category)) throw new Error('invalid category filter');
    where.push(`category = @category`);
    params.category = filters.category;
  }
  if (filters.assignedToUserId) {
    where.push(`assigned_to_user_id = @assignedToUserId`);
    params.assignedToUserId = Number(filters.assignedToUserId);
  }
  if (filters.createdByUserId) {
    where.push(`created_by_user_id = @createdByUserId`);
    params.createdByUserId = Number(filters.createdByUserId);
  }
  if (filters.mineUserId) {
    where.push(`(assigned_to_user_id = @mineUserId OR created_by_user_id = @mineUserId)`);
    params.mineUserId = Number(filters.mineUserId);
  }
  if (filters.openOnly) {
    where.push(`status NOT IN ('resolved', 'closed')`);
  }
  if (filters.relatedOrderPlatform && filters.relatedOrderId) {
    where.push(`related_order_platform = @rop AND related_order_id = @roi`);
    params.rop = String(filters.relatedOrderPlatform);
    params.roi = String(filters.relatedOrderId);
  }
  if (filters.search) {
    where.push(`(title LIKE @search OR description LIKE @search)`);
    params.search = `%${String(filters.search)}%`;
  }
  const sql = `
    SELECT * FROM tickets
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY
      (status IN ('open','in_progress','blocked')) DESC,
      CASE priority
        WHEN 'critical' THEN 0
        WHEN 'high'     THEN 1
        WHEN 'medium'   THEN 2
        WHEN 'low'      THEN 3
        ELSE 4
      END ASC,
      (due_at IS NULL) ASC,
      due_at ASC,
      id DESC
  `;
  const rows = db.getDb().prepare(sql).all(params);
  return rows.map(r => hydrate(r));
}

// ---------- mutations ----------

function logActivity(conn, ticketId, userId, activityType, meta) {
  conn.prepare(`
    INSERT INTO ticket_comments (ticket_id, user_id, body, activity_type, activity_meta, created_at)
    VALUES (?, ?, NULL, ?, ?, ?)
  `).run(ticketId, userId || null, activityType, meta ? JSON.stringify(meta) : null, Date.now());
}

function create({
  title, description, priority, category, status,
  assignedToUserId, relatedOrderPlatform, relatedOrderId,
  createdByUserId,
}) {
  if (!createdByUserId) throw new Error('createdByUserId is required');
  const titleTrim = String(title || '').trim();
  if (!titleTrim) throw new Error('title is required');
  if (titleTrim.length > 200) throw new Error('title too long (max 200)');

  const pri = normEnum(priority, PRIORITIES, 'priority') || 'medium';
  const cat = normEnum(category, CATEGORIES, 'category') || 'other';
  const st  = normEnum(status, STATUSES, 'status') || 'open';
  const { platform, orderId } = normalizeOrderLink(relatedOrderPlatform, relatedOrderId);

  // Validate assignee exists + has ticket-page access. Builders can be
  // assigned; collabs cannot (they don't have the page). Admins always
  // qualify. We accept any user_id and check role membership.
  let assignee = null;
  if (assignedToUserId != null && assignedToUserId !== '') {
    const u = usersDb.getUserById(Number(assignedToUserId));
    if (!u) throw new Error('assigned user not found');
    const roles = usersDb.getRoles(u.id);
    if (!canSeeTickets(roles)) throw new Error('assigned user has no tickets access');
    assignee = u.id;
  }

  const now = Date.now();
  const dueAt = computeDueAt(pri, now);
  const conn = db.getDb();
  const info = conn.prepare(`
    INSERT INTO tickets (
      title, description, status, priority, category,
      created_by_user_id, assigned_to_user_id,
      related_order_platform, related_order_id,
      due_at, created_at, updated_at,
      resolved_at, closed_at
    ) VALUES (
      @title, @description, @status, @priority, @category,
      @createdByUserId, @assignedToUserId,
      @relatedOrderPlatform, @relatedOrderId,
      @dueAt, @now, @now,
      NULL, NULL
    )
  `).run({
    title: titleTrim,
    description: description ? String(description) : '',
    status: st,
    priority: pri,
    category: cat,
    createdByUserId,
    assignedToUserId: assignee,
    relatedOrderPlatform: platform,
    relatedOrderId: orderId,
    dueAt,
    now,
  });
  const id = info.lastInsertRowid;
  logActivity(conn, id, createdByUserId, ACTIVITY_TYPES.CREATED, {
    title: titleTrim, priority: pri, category: cat, status: st,
    assigned_to_user_id: assignee,
  });
  return getById(id, { withComments: true, withAttachments: true });
}

/**
 * Update editable fields. Permission check is the caller's responsibility
 * (server passes the ticket + user/roles to canEditTicket before calling
 * this). Returns the freshly hydrated ticket, or null if id not found.
 *
 * Side effects we apply automatically:
 *   - status → resolved sets resolved_at; → closed sets closed_at;
 *     transitioning back out of resolved/closed clears the stamp.
 *   - priority change recomputes due_at from the original created_at.
 *   - every meaningful change appends an activity_log entry under the
 *     supplied `actingUserId`.
 */
function update(id, patch, actingUserId) {
  const conn = db.getDb();
  const cur = conn.prepare(`SELECT * FROM tickets WHERE id = ?`).get(id);
  if (!cur) return null;

  const fields = {};
  const activities = []; // [{type, meta}]

  if (patch.title !== undefined) {
    const t = String(patch.title || '').trim();
    if (!t) throw new Error('title cannot be empty');
    if (t.length > 200) throw new Error('title too long (max 200)');
    if (t !== cur.title) fields.title = t;
  }
  if (patch.description !== undefined) {
    const d = patch.description == null ? '' : String(patch.description);
    if (d !== cur.description) fields.description = d;
  }
  if (patch.priority !== undefined) {
    const p = normEnum(patch.priority, PRIORITIES, 'priority');
    if (p && p !== cur.priority) {
      fields.priority = p;
      fields.due_at = computeDueAt(p, cur.created_at);
      activities.push({ type: ACTIVITY_TYPES.PRIORITY_CHANGED, meta: { from: cur.priority, to: p } });
    }
  }
  if (patch.category !== undefined) {
    const c = normEnum(patch.category, CATEGORIES, 'category');
    if (c && c !== cur.category) {
      fields.category = c;
      activities.push({ type: ACTIVITY_TYPES.CATEGORY_CHANGED, meta: { from: cur.category, to: c } });
    }
  }
  if (patch.status !== undefined) {
    const s = normEnum(patch.status, STATUSES, 'status');
    if (s && s !== cur.status) {
      fields.status = s;
      // Stamp / clear resolution markers based on the transition.
      fields.resolved_at = (s === 'resolved' || s === 'closed') ? (cur.resolved_at || Date.now()) : null;
      fields.closed_at   = (s === 'closed') ? Date.now() : null;
      activities.push({ type: ACTIVITY_TYPES.STATUS_CHANGED, meta: { from: cur.status, to: s } });
    }
  }
  if (patch.assignedToUserId !== undefined) {
    let newAssignee = null;
    if (patch.assignedToUserId !== null && patch.assignedToUserId !== '') {
      const u = usersDb.getUserById(Number(patch.assignedToUserId));
      if (!u) throw new Error('assigned user not found');
      const roles = usersDb.getRoles(u.id);
      if (!canSeeTickets(roles)) throw new Error('assigned user has no tickets access');
      newAssignee = u.id;
    }
    if (newAssignee !== cur.assigned_to_user_id) {
      fields.assigned_to_user_id = newAssignee;
      activities.push({ type: ACTIVITY_TYPES.ASSIGNED, meta: { from: cur.assigned_to_user_id, to: newAssignee } });
    }
  }
  if (patch.relatedOrderPlatform !== undefined || patch.relatedOrderId !== undefined) {
    const { platform, orderId } = normalizeOrderLink(
      patch.relatedOrderPlatform !== undefined ? patch.relatedOrderPlatform : cur.related_order_platform,
      patch.relatedOrderId       !== undefined ? patch.relatedOrderId       : cur.related_order_id,
    );
    if (platform !== cur.related_order_platform || orderId !== cur.related_order_id) {
      fields.related_order_platform = platform;
      fields.related_order_id = orderId;
      activities.push({
        type: ACTIVITY_TYPES.ORDER_LINK_CHANGED,
        meta: {
          from: cur.related_order_platform ? { platform: cur.related_order_platform, order_id: cur.related_order_id } : null,
          to:   platform ? { platform, order_id: orderId } : null,
        },
      });
    }
  }

  if (Object.keys(fields).length === 0) {
    return getById(id, { withComments: true, withAttachments: true });
  }

  fields.updated_at = Date.now();
  const setClauses = Object.keys(fields).map(k => `${k} = @${k}`).join(', ');
  conn.transaction(() => {
    conn.prepare(`UPDATE tickets SET ${setClauses} WHERE id = @id`).run({ ...fields, id });
    for (const a of activities) {
      logActivity(conn, id, actingUserId, a.type, a.meta);
    }
  })();

  return getById(id, { withComments: true, withAttachments: true });
}

function remove(id) {
  const conn = db.getDb();
  const attDir = path.join(ATTACHMENT_DIR, String(id));
  const res = conn.prepare(`DELETE FROM tickets WHERE id = ?`).run(id);
  if (res.changes > 0) {
    try { fs.rmSync(attDir, { recursive: true, force: true }); } catch { /* missing is fine */ }
  }
  return res.changes > 0;
}

// ---------- comments ----------

function addComment(ticketId, userId, body) {
  const text = String(body || '').trim();
  if (!text) throw new Error('comment body is required');
  if (text.length > 10000) throw new Error('comment too long (max 10000 chars)');
  const conn = db.getDb();
  const exists = conn.prepare(`SELECT 1 FROM tickets WHERE id = ?`).get(ticketId);
  if (!exists) throw new Error('ticket not found');
  const info = conn.prepare(`
    INSERT INTO ticket_comments (ticket_id, user_id, body, activity_type, activity_meta, created_at)
    VALUES (?, ?, ?, NULL, NULL, ?)
  `).run(ticketId, userId, text, Date.now());
  // Touch the parent so list ordering / "recently active" UI reflects the
  // new comment.
  conn.prepare(`UPDATE tickets SET updated_at = ? WHERE id = ?`).run(Date.now(), ticketId);
  const row = conn.prepare(`SELECT * FROM ticket_comments WHERE id = ?`).get(info.lastInsertRowid);
  return { ...row, author: lookupUser(row.user_id), activity_meta: null };
}

function deleteComment(commentId, requesterUserId, requesterRoles) {
  const conn = db.getDb();
  const row = conn.prepare(`SELECT * FROM ticket_comments WHERE id = ?`).get(commentId);
  if (!row) return { deleted: false, reason: 'not_found' };
  if (row.activity_type) return { deleted: false, reason: 'activity_log' }; // never delete audit entries
  if (!isAdmin(requesterRoles) && row.user_id !== requesterUserId) {
    return { deleted: false, reason: 'forbidden' };
  }
  conn.prepare(`DELETE FROM ticket_comments WHERE id = ?`).run(commentId);
  return { deleted: true };
}

// ---------- attachments ----------

function addAttachment(ticketId, { originalName, mimeType, buffer, uploadedByUserId }) {
  if (!Buffer.isBuffer(buffer)) throw new Error('buffer is required');
  if (buffer.length === 0) throw new Error('empty file');
  if (buffer.length > MAX_ATTACHMENT_BYTES) {
    throw new Error(`attachment too large (max ${Math.floor(MAX_ATTACHMENT_BYTES / 1024 / 1024)} MB)`);
  }
  const conn = db.getDb();
  const exists = conn.prepare(`SELECT 1 FROM tickets WHERE id = ?`).get(ticketId);
  if (!exists) throw new Error('ticket not found');

  const ext = safeExt(originalName);
  const info = conn.prepare(`
    INSERT INTO ticket_attachments
      (ticket_id, filename, original_name, mime_type, size_bytes, uploaded_by_user_id, uploaded_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(ticketId, '', originalName || 'file', mimeType || null, buffer.length, uploadedByUserId || null, Date.now());
  const attachmentId = info.lastInsertRowid;
  const filename = `${attachmentId}.${ext}`;
  const dir = ensureAttachmentDir(ticketId);
  fs.writeFileSync(path.join(dir, filename), buffer);
  conn.prepare(`UPDATE ticket_attachments SET filename = ? WHERE id = ?`).run(filename, attachmentId);
  conn.prepare(`UPDATE tickets SET updated_at = ? WHERE id = ?`).run(Date.now(), ticketId);

  return {
    id: attachmentId,
    ticket_id: ticketId,
    filename,
    original_name: originalName || 'file',
    mime_type: mimeType || null,
    size_bytes: buffer.length,
    uploaded_by_user_id: uploadedByUserId || null,
    uploaded_at: Date.now(),
  };
}

function getAttachment(attachmentId) {
  const row = db.getDb().prepare(`SELECT * FROM ticket_attachments WHERE id = ?`).get(attachmentId);
  if (!row) return null;
  const filePath = path.join(ATTACHMENT_DIR, String(row.ticket_id), row.filename);
  return { ...row, filePath };
}

function deleteAttachment(attachmentId) {
  const conn = db.getDb();
  const row = conn.prepare(`SELECT * FROM ticket_attachments WHERE id = ?`).get(attachmentId);
  if (!row) return false;
  conn.prepare(`DELETE FROM ticket_attachments WHERE id = ?`).run(attachmentId);
  try {
    fs.unlinkSync(path.join(ATTACHMENT_DIR, String(row.ticket_id), row.filename));
  } catch { /* file missing is fine */ }
  return true;
}

// ---------- counts (for sidebar badges, dashboard widgets) ----------

function counts({ userId } = {}) {
  const conn = db.getDb();
  const now = Date.now();
  const totals = conn.prepare(`
    SELECT
      SUM(status NOT IN ('resolved','closed')) AS open_total,
      SUM(status NOT IN ('resolved','closed') AND priority = 'critical') AS open_critical,
      SUM(status NOT IN ('resolved','closed') AND due_at IS NOT NULL AND due_at < ?) AS overdue
    FROM tickets
  `).get(now);
  const mine = userId ? conn.prepare(`
    SELECT COUNT(*) AS c FROM tickets
    WHERE status NOT IN ('resolved','closed')
      AND (assigned_to_user_id = ? OR created_by_user_id = ?)
  `).get(userId, userId).c : 0;
  return {
    open_total:    Number(totals.open_total)    || 0,
    open_critical: Number(totals.open_critical) || 0,
    overdue:       Number(totals.overdue)       || 0,
    mine_open:     Number(mine) || 0,
  };
}

module.exports = {
  STATUSES, PRIORITIES, CATEGORIES, ORDER_PLATFORMS, SLA_MS, ACTIVITY_TYPES,
  MAX_ATTACHMENT_BYTES, ATTACHMENT_DIR,
  canSeeTickets, isAdmin, canEditTicket,
  list, getById,
  create, update, remove,
  addComment, deleteComment,
  addAttachment, getAttachment, deleteAttachment,
  counts,
};

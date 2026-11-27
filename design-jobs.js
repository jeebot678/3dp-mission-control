/**
 * Design Jobs — freelance design briefs posted by root, browsed by collab.
 *
 * Visibility rules (enforced in listForUser):
 *   - root, cofounder      → see every job, with the claimer hydrated
 *   - collab               → see open jobs + their own claimed job (if any)
 *   - everyone else        → no access (caller should 403 before reaching here)
 *
 * Claim rules (enforced in claim):
 *   - one open claim per collab — a second attempt while still holding a
 *     claim is rejected. root can claim too (useful for testing) but isn't
 *     subject to that limit since it'd block them from posting/admining.
 *   - claim is atomic: UPDATE WHERE status='open' so two collabs racing
 *     for the same job collapse to a single winner; the loser gets a 409.
 *
 * Stored fields:
 *   - title, description (free-form text)
 *   - sources (array of URLs) — JSON-encoded in sources_json
 *   - thumbnail (uploaded image) — file at data/thumbnails/jobs/<id>.<ext>;
 *     the row stores only the basename in thumbnail_filename
 *   - dimensions (length_in, width_in, height_in) — physical bounding box in inches
 *   - popularity_stars (1..5) — poster's expected-popularity estimate
 *   - price_min_cents / price_max_cents — estimated retail range
 *   - attachments (separate table) — uploaded reference files (3D, PDFs, …)
 *
 * (The V15 columns complexity / estimated_hours / deadline_ms are ignored —
 * see migration V16 in db.js.)
 */

const fs = require('fs');
const path = require('path');
const db = require('./db');
const usersDb = require('./users-db');

const DATA_DIR = process.env.PRINTGEEK_DATA_DIR || path.join(__dirname, 'data');
const THUMBNAIL_DIR = path.join(DATA_DIR, 'thumbnails', 'jobs');
const ATTACHMENT_DIR = path.join(DATA_DIR, 'job-attachments');
const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024; // 50 MB per file

const ALLOWED_IMAGE_MIMES = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

function ensureThumbnailDir() {
  if (!fs.existsSync(THUMBNAIL_DIR)) fs.mkdirSync(THUMBNAIL_DIR, { recursive: true });
}
function ensureAttachmentDir(jobId) {
  const dir = path.join(ATTACHMENT_DIR, String(jobId));
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// Pull a safe-ish file extension from the original filename. Falls back to
// 'bin' when there's no recognizable extension. Restricted to a-z0-9 and
// length-capped so a hostile name can't smuggle path traversal here.
function safeExt(originalName) {
  if (!originalName) return 'bin';
  const m = String(originalName).toLowerCase().match(/\.([a-z0-9]{1,8})$/);
  return m ? m[1] : 'bin';
}

function normalizeStars(v) {
  if (v == null || v === '') return null;
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return null;
  if (n < 1 || n > 5) return null;
  return n;
}
function normalizeDim(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}
function normalizeCents(v) {
  if (v == null || v === '') return null;
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

function normalizeSources(sources) {
  if (!Array.isArray(sources)) return [];
  // Trim, drop empties, dedupe while preserving order.
  const seen = new Set();
  const out = [];
  for (const s of sources) {
    if (typeof s !== 'string') continue;
    const trimmed = s.trim();
    if (!trimmed) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Write a base64 data URL to disk under THUMBNAIL_DIR/<jobId>.<ext>.
 * Removes any existing thumbnail for the same job (different extension, e.g.
 * .png → .jpg). Returns the basename to store in DB, or null if dataUrl is
 * falsy / unparseable.
 *
 * Also accepts the literal string '__remove__' to delete the existing
 * thumbnail without writing a new one (returns null + cleans up).
 */
function writeThumbnailFromDataUrl(jobId, dataUrl) {
  if (dataUrl === '__remove__') {
    cleanupThumbnails(jobId);
    return null;
  }
  if (!dataUrl || typeof dataUrl !== 'string') return null;
  const m = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
  if (!m) throw new Error('thumbnail must be a base64 data URL');
  const mime = m[1].toLowerCase();
  const ext = ALLOWED_IMAGE_MIMES[mime];
  if (!ext) throw new Error(`unsupported thumbnail mime type: ${mime}`);
  const buf = Buffer.from(m[2], 'base64');
  // Soft cap — JSON body parser doesn't enforce a limit, so bound thumbnail
  // size here. 8 MB is generous for an admin-tool reference image.
  if (buf.length > 8 * 1024 * 1024) {
    throw new Error('thumbnail too large (max 8 MB)');
  }
  ensureThumbnailDir();
  // Wipe any prior thumbnail with a different extension before writing the
  // new one — otherwise a .png → .jpg upload would leave the .png orphaned.
  cleanupThumbnails(jobId);
  const filename = `${jobId}.${ext}`;
  fs.writeFileSync(path.join(THUMBNAIL_DIR, filename), buf);
  return filename;
}

function cleanupThumbnails(jobId) {
  ensureThumbnailDir();
  for (const ext of new Set(Object.values(ALLOWED_IMAGE_MIMES))) {
    const f = path.join(THUMBNAIL_DIR, `${jobId}.${ext}`);
    try { fs.unlinkSync(f); } catch { /* not present is fine */ }
  }
}

function hydrate(row) {
  if (!row) return null;
  let claimedByName = null;
  if (row.claimed_by_user_id) {
    try {
      const u = usersDb.getUserById(row.claimed_by_user_id);
      if (u) claimedByName = u.display_name || u.username;
    } catch { /* user lookup is best-effort */ }
  }
  let sources = [];
  if (row.sources_json) {
    try { sources = JSON.parse(row.sources_json); } catch { sources = []; }
  }
  // Attachments hang off a separate table; pull them in so the API returns
  // the full job picture in one shot.
  const attachments = db.getDb().prepare(`
    SELECT id, original_name, mime_type, size_bytes, uploaded_at
    FROM design_job_attachments WHERE job_id = ?
    ORDER BY uploaded_at ASC, id ASC
  `).all(row.id);
  return { ...row, claimed_by_name: claimedByName, sources, attachments };
}

function getById(id) {
  const row = db.getDb().prepare('SELECT * FROM design_jobs WHERE id = ?').get(id);
  return hydrate(row);
}

/**
 * List jobs visible to the given user. `roles` is the auth.roles array;
 * `userId` is the user's id (used for collab self-claim filtering).
 *
 * For admins (root/cofounder) we return everything ordered by status (open
 * first) and then most-recently-created. For collab we return open jobs + any
 * job they themselves claimed; the UI decorates the latter with a "claimed by
 * you" badge.
 */
function listForUser({ roles, userId }) {
  const conn = db.getDb();
  const isAdmin = (roles || []).some(r => r === 'root' || r === 'cofounder');
  let rows;
  if (isAdmin) {
    rows = conn.prepare(`
      SELECT * FROM design_jobs
      ORDER BY (status = 'open') DESC, created_at DESC
    `).all();
  } else {
    rows = conn.prepare(`
      SELECT * FROM design_jobs
      WHERE status = 'open' OR claimed_by_user_id = ?
      ORDER BY (status = 'open') DESC, created_at DESC
    `).all(userId);
  }
  return rows.map(hydrate);
}

/**
 * Create a new job. Inserts the row first to get an ID, then writes the
 * thumbnail (filename keyed by id) and patches it onto the row. If the
 * thumbnail write fails, the job is still created — caller can retry the
 * upload via PATCH.
 */
function create({
  title, description, sources, thumbnailDataUrl,
  lengthIn, widthIn, heightIn, popularityStars, difficultyStars,
  priceMinCents, priceMaxCents,
  createdByUserId,
}) {
  if (!title || !String(title).trim()) throw new Error('title is required');
  if (!createdByUserId) throw new Error('createdByUserId is required');
  const now = Date.now();
  const conn = db.getDb();
  const sourcesArr = normalizeSources(sources);
  const info = conn.prepare(`
    INSERT INTO design_jobs (
      title, description, sources_json, status,
      length_in, width_in, height_in, popularity_stars, difficulty_stars,
      price_min_cents, price_max_cents,
      created_at, updated_at, created_by_user_id
    ) VALUES (
      @title, @description, @sources_json, 'open',
      @length_in, @width_in, @height_in, @popularity_stars, @difficulty_stars,
      @price_min_cents, @price_max_cents,
      @now, @now, @createdByUserId
    )
  `).run({
    title: String(title).trim(),
    description: description ? String(description) : null,
    sources_json: sourcesArr.length ? JSON.stringify(sourcesArr) : null,
    length_in: normalizeDim(lengthIn),
    width_in: normalizeDim(widthIn),
    height_in: normalizeDim(heightIn),
    popularity_stars: normalizeStars(popularityStars),
    difficulty_stars: normalizeStars(difficultyStars),
    price_min_cents: normalizeCents(priceMinCents),
    price_max_cents: normalizeCents(priceMaxCents),
    now,
    createdByUserId,
  });
  const jobId = info.lastInsertRowid;

  if (thumbnailDataUrl) {
    try {
      const filename = writeThumbnailFromDataUrl(jobId, thumbnailDataUrl);
      if (filename) {
        conn.prepare(`UPDATE design_jobs SET thumbnail_filename = ? WHERE id = ?`)
          .run(filename, jobId);
      }
    } catch (e) {
      // Don't fail the whole insert — log via thrown error string for caller
      // to surface, but keep the row. We re-throw so the API returns 400.
      throw e;
    }
  }
  return getById(jobId);
}

/**
 * Update a job's editable fields. Whitelisted to title/description/sources;
 * thumbnail is updated independently via thumbnailDataUrl (pass '__remove__'
 * to clear). Claim state isn't editable here — claims go through claim().
 */
function update(id, patch) {
  const fields = {};
  if (patch?.title !== undefined) {
    const t = String(patch.title || '').trim();
    if (!t) throw new Error('title cannot be empty');
    fields.title = t;
  }
  if (patch?.description !== undefined) {
    fields.description = patch.description === null ? null : String(patch.description);
  }
  if (patch?.sources !== undefined) {
    const arr = normalizeSources(patch.sources);
    fields.sources_json = arr.length ? JSON.stringify(arr) : null;
  }
  if (patch?.lengthIn !== undefined) fields.length_in = normalizeDim(patch.lengthIn);
  if (patch?.widthIn !== undefined) fields.width_in = normalizeDim(patch.widthIn);
  if (patch?.heightIn !== undefined) fields.height_in = normalizeDim(patch.heightIn);
  if (patch?.popularityStars !== undefined) fields.popularity_stars = normalizeStars(patch.popularityStars);
  if (patch?.difficultyStars !== undefined) fields.difficulty_stars = normalizeStars(patch.difficultyStars);
  if (patch?.priceMinCents !== undefined) fields.price_min_cents = normalizeCents(patch.priceMinCents);
  if (patch?.priceMaxCents !== undefined) fields.price_max_cents = normalizeCents(patch.priceMaxCents);

  const conn = db.getDb();
  if (Object.keys(fields).length > 0) {
    const setClauses = Object.keys(fields).map(k => `${k} = @${k}`).join(', ');
    const res = conn.prepare(`UPDATE design_jobs SET ${setClauses}, updated_at = @now WHERE id = @id`)
      .run({ ...fields, id, now: Date.now() });
    if (res.changes === 0) return null;
  } else {
    // Confirm the row exists even when only the thumbnail is being changed.
    const exists = conn.prepare(`SELECT 1 FROM design_jobs WHERE id = ?`).get(id);
    if (!exists) return null;
  }

  if (patch?.thumbnailDataUrl !== undefined) {
    const filename = writeThumbnailFromDataUrl(id, patch.thumbnailDataUrl);
    conn.prepare(`UPDATE design_jobs SET thumbnail_filename = ?, updated_at = ? WHERE id = ?`)
      .run(filename, Date.now(), id);
  }

  return getById(id);
}

function remove(id) {
  const conn = db.getDb();
  // Snapshot the attachment dir before the row goes — once the FK cascade
  // fires we lose the row but the disk files would otherwise orphan.
  const attDir = path.join(ATTACHMENT_DIR, String(id));
  const res = conn.prepare(`DELETE FROM design_jobs WHERE id = ?`).run(id);
  if (res.changes > 0) {
    cleanupThumbnails(id);
    try { fs.rmSync(attDir, { recursive: true, force: true }); } catch { /* missing is fine */ }
  }
  return res.changes > 0;
}

// ---------- attachments ----------

/**
 * Persist an uploaded file as a job attachment. The body buffer is written
 * verbatim — no transcoding — and the row metadata pins the original
 * filename / mime so downloads can restore them.
 *
 * Throws on >MAX_ATTACHMENT_BYTES; the caller's HTTP layer should turn that
 * into a 413 (or a friendly 400) for the client.
 */
function addAttachment(jobId, { originalName, mimeType, buffer }) {
  if (!Buffer.isBuffer(buffer)) throw new Error('buffer is required');
  if (buffer.length === 0) throw new Error('empty file');
  if (buffer.length > MAX_ATTACHMENT_BYTES) {
    throw new Error(`attachment too large (max ${Math.floor(MAX_ATTACHMENT_BYTES / 1024 / 1024)} MB)`);
  }
  const conn = db.getDb();
  const exists = conn.prepare(`SELECT 1 FROM design_jobs WHERE id = ?`).get(jobId);
  if (!exists) throw new Error('job not found');

  const ext = safeExt(originalName);
  // Insert first to get the attachment id, then write the file using id+ext
  // as the basename — that way two attachments with the same original name
  // can't collide on disk.
  const info = conn.prepare(`
    INSERT INTO design_job_attachments
      (job_id, filename, original_name, mime_type, size_bytes, uploaded_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(jobId, '', originalName || 'file', mimeType || null, buffer.length, Date.now());
  const attachmentId = info.lastInsertRowid;
  const filename = `${attachmentId}.${ext}`;
  const dir = ensureAttachmentDir(jobId);
  fs.writeFileSync(path.join(dir, filename), buffer);
  conn.prepare(`UPDATE design_job_attachments SET filename = ? WHERE id = ?`)
    .run(filename, attachmentId);

  return {
    id: attachmentId,
    filename,
    original_name: originalName || 'file',
    mime_type: mimeType || null,
    size_bytes: buffer.length,
    uploaded_at: Date.now(),
  };
}

/** Look up an attachment by id; returns the row + resolved disk path or null. */
function getAttachment(attachmentId) {
  const row = db.getDb().prepare(`
    SELECT * FROM design_job_attachments WHERE id = ?
  `).get(attachmentId);
  if (!row) return null;
  const filePath = path.join(ATTACHMENT_DIR, String(row.job_id), row.filename);
  return { ...row, filePath };
}

function deleteAttachment(attachmentId) {
  const conn = db.getDb();
  const row = conn.prepare(`SELECT * FROM design_job_attachments WHERE id = ?`).get(attachmentId);
  if (!row) return false;
  conn.prepare(`DELETE FROM design_job_attachments WHERE id = ?`).run(attachmentId);
  try {
    fs.unlinkSync(path.join(ATTACHMENT_DIR, String(row.job_id), row.filename));
  } catch { /* file missing is fine */ }
  return true;
}

/**
 * Claim a job for `userId`. Atomic: rejects if another claim exists for the
 * same user, or if the job is no longer open. Returns the updated row on
 * success.
 *
 * Throws Error with .code:
 *   - 'already_claimed_by_user'  — caller already has an open claim
 *   - 'not_open'                 — job is gone / already claimed by someone
 */
function claim(jobId, userId) {
  if (!userId) throw new Error('userId is required');
  const conn = db.getDb();
  const now = Date.now();

  // One claim per collab. Root/cofounder are exempt — root tests + cofounder
  // wouldn't claim in normal flow but shouldn't be blocked either.
  const existing = conn.prepare(`
    SELECT id FROM design_jobs WHERE claimed_by_user_id = ? AND status = 'claimed'
  `).get(userId);
  if (existing) {
    const e = new Error('You already have a claimed job — finish or release it first.');
    e.code = 'already_claimed_by_user';
    throw e;
  }

  // Atomic claim: only flips an open row. A racing claim from another user
  // means our UPDATE matches 0 rows; we surface that as 'not_open'.
  const res = conn.prepare(`
    UPDATE design_jobs
    SET claimed_by_user_id = ?, claimed_at = ?, status = 'claimed', updated_at = ?
    WHERE id = ? AND status = 'open' AND claimed_by_user_id IS NULL
  `).run(userId, now, now, jobId);
  if (res.changes === 0) {
    const e = new Error('This job is no longer available.');
    e.code = 'not_open';
    throw e;
  }
  return getById(jobId);
}

module.exports = {
  listForUser,
  getById,
  create,
  update,
  remove,
  claim,
  addAttachment,
  getAttachment,
  deleteAttachment,
  MAX_ATTACHMENT_BYTES,
  THUMBNAIL_DIR,
  ATTACHMENT_DIR,
};

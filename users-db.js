/**
 * Users / Sessions database.
 *
 * Separate SQLite file from catalog.db so auth state lives on its own
 * backup/rotation cycle and a catalog migration can't brick logins.
 *
 * Tables:
 *   users       — one row per account
 *   user_roles  — join table; a user can hold multiple roles (union semantics)
 *   sessions    — server-side sessions (cookie holds only the opaque id)
 *
 * Role invariants enforced at the DB layer:
 *   - username is UNIQUE
 *   - at most one row in user_roles may have role = 'root'
 *     (partial UNIQUE index; we deliberately never offer 'root' in the UI)
 */

const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const DATA_DIR = process.env.PRINTGEEK_DATA_DIR || path.join(__dirname, 'data');
const DB_PATH = path.join(DATA_DIR, 'users.db');

const SCHEMA_VERSION = 9;

let _db = null;

function getDb() {
  if (_db) return _db;
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  _db = new Database(DB_PATH);
  _db.pragma('journal_mode = WAL');
  _db.pragma('foreign_keys = ON');
  _db.pragma('busy_timeout = 5000');
  const v = _db.pragma('user_version', { simple: true });
  if (v < SCHEMA_VERSION) migrate(_db, v);
  return _db;
}

function migrate(db, from) {
  db.transaction(() => {
    if (from < 1) migrateV1(db);
    if (from < 2) migrateV2(db);
    if (from < 3) migrateV3(db);
    if (from < 4) migrateV4(db);
    if (from < 5) migrateV5(db);
    if (from < 6) migrateV6(db);
    if (from < 7) migrateV7(db);
    if (from < 8) migrateV8(db);
    if (from < 9) migrateV9(db);
    db.pragma(`user_version = ${SCHEMA_VERSION}`);
  })();
}

function migrateV1(db) {
  db.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      display_name TEXT,
      password_hash TEXT NOT NULL,
      password_salt TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      last_login_at INTEGER
    );

    CREATE TABLE user_roles (
      user_id INTEGER NOT NULL,
      role TEXT NOT NULL,
      PRIMARY KEY (user_id, role),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    -- Only one row in user_roles can ever have role = 'root'.
    CREATE UNIQUE INDEX uniq_root_role ON user_roles(role) WHERE role = 'root';

    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      user_agent TEXT,
      ip TEXT,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX idx_sessions_user_id ON sessions(user_id);
    CREATE INDEX idx_sessions_expires_at ON sessions(expires_at);
  `);
}

// v2 — add email column. Nullable to keep pre-v2 users valid after migration.
// Case-insensitive uniqueness when present (two users can't share the same
// email, but multiple NULLs are fine — SQLite's UNIQUE treats NULL as distinct).
function migrateV2(db) {
  db.exec(`
    ALTER TABLE users ADD COLUMN email TEXT;
    CREATE UNIQUE INDEX uniq_users_email ON users(LOWER(email)) WHERE email IS NOT NULL;
  `);
}

// v3 — user_credits join table. DEPRECATED: turned out the ledger's `credit`
// column is a one-person placeholder, not a collab-attribution concept.
// Kept as a no-op stub so fresh-DB chains still pass through the right
// version number; the actual table is dropped by v4.
function migrateV3(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_credits (
      user_id INTEGER NOT NULL,
      credit TEXT NOT NULL,
      PRIMARY KEY (user_id, credit),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
  `);
}

// v4 — drop user_credits. Royalty attribution now hangs off products.author
// matching a user's username; no join table needed in users.db.
function migrateV4(db) {
  db.exec(`
    DROP INDEX IF EXISTS idx_user_credits_credit;
    DROP TABLE IF EXISTS user_credits;
  `);
}

// v5 — onboarded users land with must_change_password = 1. The login flow
// honours the flag (route to /change-password.html) and PATCH /api/auth/me
// clears it on a successful self-service password change.
function migrateV5(db) {
  db.exec(`
    ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0;
  `);
}

// v6 — added pending_temp_password to support a "Reinvite" flow that resent
// the original temp credential. Reverted in v7 because storing plaintext
// credentials, even temporary ones, is the wrong call. Kept here as a no-op
// historical step so dbs that already ran it stay on a valid migration chain.
function migrateV6(db) {
  db.exec(`
    ALTER TABLE users ADD COLUMN pending_temp_password TEXT;
  `);
}

// v7 — drop pending_temp_password. Wipes any cached plaintext first so the
// values don't survive in WAL/freelist longer than they need to, then drops
// the column entirely. After v7, only salted hashes are stored for any user.
function migrateV7(db) {
  // Defensive: only act if the column actually exists. On a fresh db where
  // v6 ran moments earlier in the same transaction it does; on a db that
  // somehow skipped v6 it doesn't.
  const hasCol = db.prepare(`PRAGMA table_info(users)`).all()
    .some(c => c.name === 'pending_temp_password');
  if (!hasCol) return;
  db.exec(`UPDATE users SET pending_temp_password = NULL`);
  db.exec(`ALTER TABLE users DROP COLUMN pending_temp_password`);
}

// v8 — per-user to-do list. Lives here (not catalog.db) because it's tied to
// the user identity that this DB owns; same backup/rotation cycle as auth.
function migrateV8(db) {
  db.exec(`
    CREATE TABLE user_todos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      done INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX idx_user_todos_user_id ON user_todos(user_id, created_at);
  `);
}

// v9 — Venmo handle on each user + an immutable payout ledger.
//
// `users.venmo_username` is the @-handle root sends payments to. Optional;
// payment endpoint refuses to send if it's missing. Stored on users (not its
// own table) because it's a 1:1 attribute of the account.
//
// `user_payouts` is the audit trail of every payment root has sent. Treated
// as append-only — we never UPDATE or DELETE rows here. ON DELETE RESTRICT on
// user_id forces the operator to soft-delete (is_active=0) instead of losing
// payment history. handle_at_send is snapshotted so renaming someone's
// venmo_username later doesn't corrupt the historical record.
function migrateV9(db) {
  db.exec(`
    ALTER TABLE users ADD COLUMN venmo_username TEXT;

    CREATE TABLE user_payouts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      note TEXT,
      handle_at_send TEXT NOT NULL,
      venmo_target_user_id TEXT,
      sent_at INTEGER NOT NULL,
      sent_by_user_id INTEGER,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE RESTRICT,
      FOREIGN KEY (sent_by_user_id) REFERENCES users(id) ON DELETE SET NULL
    );
    CREATE INDEX idx_user_payouts_user ON user_payouts(user_id, sent_at);
  `);
}

// ---------- Users ----------

function createUser({ username, displayName, email, passwordHash, passwordSalt, mustChangePassword }) {
  const db = getDb();
  const now = Date.now();
  const info = db.prepare(`
    INSERT INTO users (username, display_name, email, password_hash, password_salt, is_active, created_at, must_change_password)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?)
  `).run(username, displayName || null, email || null, passwordHash, passwordSalt, now, mustChangePassword ? 1 : 0);
  return info.lastInsertRowid;
}

function setMustChangePassword(userId, value) {
  getDb().prepare(`UPDATE users SET must_change_password = ? WHERE id = ?`).run(value ? 1 : 0, userId);
}

function updatePassword(userId, { passwordHash, passwordSalt }) {
  getDb().prepare(`UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?`)
    .run(passwordHash, passwordSalt, userId);
}

// Used during first-login setup to swap the temp email-as-username out for
// the permanent username the user picked. Caller (auth.setOwnUsername) is
// responsible for normalising + validating; this layer just trusts and
// writes. The UNIQUE index throws on collision.
function updateUsername(userId, newUsername) {
  getDb().prepare(`UPDATE users SET username = ? WHERE id = ?`).run(newUsername, userId);
}

function setActive(userId, isActive) {
  getDb().prepare(`UPDATE users SET is_active = ? WHERE id = ?`).run(isActive ? 1 : 0, userId);
}

function updateDisplayName(userId, displayName) {
  getDb().prepare(`UPDATE users SET display_name = ? WHERE id = ?`).run(displayName || null, userId);
}

function updateEmail(userId, email) {
  getDb().prepare(`UPDATE users SET email = ? WHERE id = ?`).run(email || null, userId);
}

// Venmo handle is stored without the leading '@'. Caller passes whatever
// the operator typed; we strip a single leading '@' here so the rest of the
// system can assume bare handles.
function updateVenmoUsername(userId, handle) {
  const cleaned = (handle == null || handle === '')
    ? null
    : String(handle).trim().replace(/^@+/, '') || null;
  getDb().prepare(`UPDATE users SET venmo_username = ? WHERE id = ?`).run(cleaned, userId);
}

function touchLastLogin(userId) {
  getDb().prepare(`UPDATE users SET last_login_at = ? WHERE id = ?`).run(Date.now(), userId);
}

function getUserByUsername(username) {
  return getDb().prepare(`SELECT * FROM users WHERE username = ?`).get(username);
}

// Case-insensitive lookup — matches the unique index on LOWER(email).
function getUserByEmail(email) {
  if (!email) return null;
  return getDb().prepare(`SELECT * FROM users WHERE LOWER(email) = LOWER(?)`).get(email);
}

function getUserById(id) {
  return getDb().prepare(`SELECT * FROM users WHERE id = ?`).get(id);
}

function listUsers() {
  const db = getDb();
  const users = db.prepare(`SELECT * FROM users ORDER BY id ASC`).all();
  const rolesByUser = db.prepare(`SELECT user_id, role FROM user_roles`).all()
    .reduce((acc, r) => { (acc[r.user_id] ||= []).push(r.role); return acc; }, {});
  return users.map(u => ({ ...u, roles: rolesByUser[u.id] || [] }));
}

function countUsers() {
  return getDb().prepare(`SELECT COUNT(*) AS n FROM users`).get().n;
}

function deleteUser(userId) {
  // Sessions + roles cascade via FK. But guard against deleting the last root.
  const db = getDb();
  const isRoot = db.prepare(`SELECT 1 FROM user_roles WHERE user_id = ? AND role = 'root'`).get(userId);
  if (isRoot) throw new Error('Cannot delete the root user.');
  db.prepare(`DELETE FROM users WHERE id = ?`).run(userId);
}

// ---------- Roles ----------

function getRoles(userId) {
  return getDb().prepare(`SELECT role FROM user_roles WHERE user_id = ? ORDER BY role`)
    .all(userId).map(r => r.role);
}

function setRoles(userId, roles) {
  // Overwrites the role set. Skips 'root' as a safety rail — root is only
  // assignable via the CLI bootstrap path, never through this function.
  const db = getDb();
  db.transaction(() => {
    db.prepare(`DELETE FROM user_roles WHERE user_id = ? AND role != 'root'`).run(userId);
    const ins = db.prepare(`INSERT OR IGNORE INTO user_roles (user_id, role) VALUES (?, ?)`);
    for (const r of roles) {
      if (r === 'root') continue;
      ins.run(userId, r);
    }
  })();
}

function addRole(userId, role) {
  getDb().prepare(`INSERT OR IGNORE INTO user_roles (user_id, role) VALUES (?, ?)`).run(userId, role);
}

function rootExists() {
  return !!getDb().prepare(`SELECT 1 FROM user_roles WHERE role = 'root'`).get();
}

// ---------- Sessions ----------

function createSession({ id, userId, expiresAt, userAgent, ip }) {
  getDb().prepare(`
    INSERT INTO sessions (id, user_id, expires_at, created_at, user_agent, ip)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, userId, expiresAt, Date.now(), userAgent || null, ip || null);
}

function getSession(id) {
  return getDb().prepare(`SELECT * FROM sessions WHERE id = ?`).get(id);
}

function extendSession(id, expiresAt) {
  getDb().prepare(`UPDATE sessions SET expires_at = ? WHERE id = ?`).run(expiresAt, id);
}

function deleteSession(id) {
  getDb().prepare(`DELETE FROM sessions WHERE id = ?`).run(id);
}

function deleteSessionsForUser(userId) {
  getDb().prepare(`DELETE FROM sessions WHERE user_id = ?`).run(userId);
}

// Revoke every session for this user except one — used when the user changes
// their own password: we kick every *other* device but keep them signed in
// on the current one.
function deleteSessionsForUserExcept(userId, keepSessionId) {
  getDb().prepare(`DELETE FROM sessions WHERE user_id = ? AND id != ?`).run(userId, keepSessionId);
}

function purgeExpiredSessions() {
  getDb().prepare(`DELETE FROM sessions WHERE expires_at <= ?`).run(Date.now());
}

// ---------- Per-user to-dos ----------

function listTodos(userId) {
  return getDb().prepare(`
    SELECT id, title, done, created_at, updated_at
    FROM user_todos
    WHERE user_id = ?
    ORDER BY done ASC, created_at DESC
  `).all(userId).map(t => ({ ...t, done: !!t.done }));
}

function createTodo(userId, title) {
  const now = Date.now();
  const info = getDb().prepare(`
    INSERT INTO user_todos (user_id, title, done, created_at, updated_at)
    VALUES (?, ?, 0, ?, ?)
  `).run(userId, title, now, now);
  return getDb().prepare(`
    SELECT id, title, done, created_at, updated_at FROM user_todos WHERE id = ?
  `).get(info.lastInsertRowid);
}

function updateTodo(userId, id, { title, done }) {
  const db = getDb();
  const cur = db.prepare(`SELECT * FROM user_todos WHERE id = ? AND user_id = ?`).get(id, userId);
  if (!cur) return null;
  const nextTitle = typeof title === 'string' ? title : cur.title;
  const nextDone = typeof done === 'boolean' ? (done ? 1 : 0) : cur.done;
  db.prepare(`UPDATE user_todos SET title = ?, done = ?, updated_at = ? WHERE id = ?`)
    .run(nextTitle, nextDone, Date.now(), id);
  return db.prepare(`
    SELECT id, title, done, created_at, updated_at FROM user_todos WHERE id = ?
  `).get(id);
}

function deleteTodo(userId, id) {
  const info = getDb().prepare(`DELETE FROM user_todos WHERE id = ? AND user_id = ?`).run(id, userId);
  return info.changes > 0;
}

// ---------- Payout ledger ----------
//
// Append-only. Callers should only INSERT and SELECT — no update / delete
// helpers are exposed because the ledger doubles as the audit trail.

function recordPayout({ userId, amountCents, note, handleAtSend, venmoTargetUserId, sentByUserId }) {
  const info = getDb().prepare(`
    INSERT INTO user_payouts (user_id, amount_cents, note, handle_at_send, venmo_target_user_id, sent_at, sent_by_user_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(userId, amountCents, note || null, handleAtSend, venmoTargetUserId || null, Date.now(), sentByUserId || null);
  return info.lastInsertRowid;
}

function listPayoutsForUser(userId) {
  return getDb().prepare(`
    SELECT id, user_id, amount_cents, note, handle_at_send, venmo_target_user_id, sent_at, sent_by_user_id
    FROM user_payouts
    WHERE user_id = ?
    ORDER BY sent_at DESC
  `).all(userId);
}

function totalPaidToUser(userId) {
  const row = getDb().prepare(`
    SELECT COALESCE(SUM(amount_cents), 0) AS total
    FROM user_payouts
    WHERE user_id = ?
  `).get(userId);
  return row ? row.total : 0;
}

// Bulk variant for the admin rollup — one query, all users at once.
function totalPaidByUser() {
  const rows = getDb().prepare(`
    SELECT user_id, COALESCE(SUM(amount_cents), 0) AS total
    FROM user_payouts
    GROUP BY user_id
  `).all();
  const out = new Map();
  for (const r of rows) out.set(r.user_id, r.total);
  return out;
}

module.exports = {
  getDb,
  // users
  createUser, updatePassword, updateUsername, setActive, updateDisplayName, updateEmail, touchLastLogin,
  updateVenmoUsername,
  setMustChangePassword,
  getUserByUsername, getUserByEmail, getUserById, listUsers, countUsers, deleteUser,
  // roles
  getRoles, setRoles, addRole, rootExists,
  // sessions
  createSession, getSession, extendSession, deleteSession,
  deleteSessionsForUser, deleteSessionsForUserExcept, purgeExpiredSessions,
  // todos
  listTodos, createTodo, updateTodo, deleteTodo,
  // payouts ledger (append-only)
  recordPayout, listPayoutsForUser, totalPaidToUser, totalPaidByUser,
};

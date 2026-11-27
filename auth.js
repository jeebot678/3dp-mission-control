/**
 * Authentication & authorization.
 *
 * Password hashing    : scrypt (Node stdlib, no new dep)
 * Session transport   : HttpOnly + SameSite=Strict cookie `mc_session`
 * Session storage     : server-side in users.db (instant revoke on delete)
 * Session lifetime    : 30 days, sliding (renewed on every validated request)
 *
 * Roles (multi-assignable, effective permissions = union):
 *   root       — the owner. Exactly one. Only role with user-management access.
 *   cofounder  — same page access as root *except* permissions panel.
 *   collab     — royalties + payouts + jobs, plus printers (status + send jobs).
 *   builder    — dashboard, orders, inventory, printers; read-only on catalog.
 *
 * `root` is never assignable through the web UI — only via the CLI bootstrap.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const usersDb = require('./users-db');

// -------- Roles / pages --------

// Page IDs mirror the nav IDs in shell.js.
const PAGES = Object.freeze({
  DASHBOARD: 'dashboard',
  ORDERS: 'orders',
  INVENTORY: 'inventory',
  CATALOG: 'catalog',
  ANALYTICS: 'analytics',
  PAYOUTS: 'payouts',
  ACCOUNTING: 'accounting',
  PERMISSIONS: 'permissions',
  ROYALTIES: 'royalties',
  PRINTER: 'printer',
  PRINTERS: 'printers',
  INBOX: 'inbox',
  JOBS: 'jobs',
  BACKUPS: 'backups',
  AFFILIATES: 'affiliates',
  APIKEYS: 'apikeys',
  TICKETS: 'tickets',
});

// Human-readable labels for the access matrix on the permissions page.
// Order matters — used as the column order in the matrix table.
const PAGE_LABELS = Object.freeze({
  dashboard: 'Dashboard',
  orders: 'Orders',
  inventory: 'Inventory',
  catalog: 'Database',
  analytics: 'Analytics',
  payouts: 'Payouts',
  accounting: 'Accounting',
  royalties: 'Royalties',
  inbox: 'Inbox',
  printers: 'Printers',
  printer: 'Printer detail',
  jobs: 'Jobs',
  backups: 'Backups',
  affiliates: 'Affiliates',
  permissions: 'Permissions',
  apikeys: 'API Keys',
  tickets: 'Tickets',
});

const ROLE_PAGES = {
  root:      new Set([PAGES.DASHBOARD, PAGES.ORDERS, PAGES.INVENTORY, PAGES.CATALOG, PAGES.ANALYTICS, PAGES.PAYOUTS, PAGES.ACCOUNTING, PAGES.PERMISSIONS, PAGES.ROYALTIES, PAGES.PRINTER, PAGES.PRINTERS, PAGES.INBOX, PAGES.JOBS, PAGES.BACKUPS, PAGES.AFFILIATES, PAGES.APIKEYS, PAGES.TICKETS]),
  cofounder: new Set([PAGES.DASHBOARD, PAGES.ORDERS, PAGES.INVENTORY, PAGES.CATALOG, PAGES.ANALYTICS, PAGES.PAYOUTS, PAGES.ACCOUNTING, PAGES.ROYALTIES, PAGES.PRINTER, PAGES.PRINTERS, PAGES.INBOX, PAGES.JOBS, PAGES.BACKUPS, PAGES.AFFILIATES, PAGES.TICKETS]),
  // Non-admins see Payouts + Royalties too, scoped to their own data —
  // the pages branch to a personal view and the backend enforces the
  // per-user filter. Builder gets the full operator surface (dashboard,
  // orders, inventory, catalog read, printers) on top. Collab users are
  // designers — Jobs is their pickup board, where root posts briefs and
  // they claim one to work on.
  collab:    new Set([PAGES.ROYALTIES, PAGES.PAYOUTS, PAGES.JOBS, PAGES.PRINTER, PAGES.PRINTERS]),
  builder:   new Set([PAGES.DASHBOARD, PAGES.ORDERS, PAGES.INVENTORY, PAGES.PRINTER, PAGES.PRINTERS, PAGES.ROYALTIES, PAGES.PAYOUTS, PAGES.TICKETS]),
};

const ASSIGNABLE_ROLES = ['cofounder', 'collab', 'builder']; // not 'root'
const ALL_ROLES = ['root', 'cofounder', 'collab', 'builder'];

function effectivePages(roles) {
  const out = new Set();
  for (const r of roles || []) {
    const s = ROLE_PAGES[r];
    if (s) for (const p of s) out.add(p);
  }
  return out;
}

function canAccessPage(roles, pageId) {
  if (!pageId) return true;
  return effectivePages(roles).has(pageId);
}

function isAdmin(roles) {
  // Full write access across the admin surface (catalog, ledger, payouts, analytics).
  return (roles || []).some(r => r === 'root' || r === 'cofounder');
}

function isRoot(roles) {
  return (roles || []).includes('root');
}

// Where to land a user after they sign in (or when they hit a page their
// roles can't see). Priority is most-operational role first — a user who
// is both builder + collab lands on /orders.html because that's their
// daily-work page; pure collabs land on /royalties.html.
function defaultLandingFor(roles) {
  const set = new Set(roles || []);
  if (set.has('root') || set.has('cofounder')) return '/';
  if (set.has('builder')) return '/orders.html';
  if (set.has('collab')) return '/royalties.html';
  // Authenticated user with no role — nowhere good to send them. Login
  // page shows an "ask admin for access" message in that state.
  return '/login.html';
}

// -------- Password hashing (scrypt) --------

// N=16384, r=8, p=1, 64-byte key — Node's documented safe defaults.
const SCRYPT_KEYLEN = 64;
const SCRYPT_OPTS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function hashPassword(password) {
  if (typeof password !== 'string' || password.length < 1) {
    throw new Error('Password is required.');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, SCRYPT_KEYLEN, SCRYPT_OPTS).toString('hex');
  return { hash, salt };
}

function verifyPassword(password, expectedHash, salt) {
  if (typeof password !== 'string' || !expectedHash || !salt) return false;
  const hash = crypto.scryptSync(password, salt, SCRYPT_KEYLEN, SCRYPT_OPTS);
  const expected = Buffer.from(expectedHash, 'hex');
  if (hash.length !== expected.length) return false;
  return crypto.timingSafeEqual(hash, expected);
}

// -------- Master password --------
//
// Single global password that, in addition to a user's own password, can
// be used to sign in as any user. Generated once on first read (10 chars,
// [A-Za-z0-9]) and persisted plaintext in data/master-password.txt so the
// operator can read the value back. Plaintext is intentional: this host
// is Tailscale-only, the file is mode 0600, and the password is useless
// without also knowing a username — accepted tradeoff for being able to
// retrieve the value any time without a recovery flow.

const MASTER_PASSWORD_LEN = 16;
const MASTER_PASSWORD_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*-_=+';

function masterPasswordPath() {
  const dir = process.env.PRINTGEEK_DATA_DIR || path.join(__dirname, 'data');
  return path.join(dir, 'master-password.txt');
}

function generateMasterPassword() {
  // Rejection sampling so each char is uniform across all 62 options
  // (256 % 62 != 0, so a plain modulo would bias toward early letters).
  const limit = 256 - (256 % MASTER_PASSWORD_ALPHABET.length);
  let out = '';
  while (out.length < MASTER_PASSWORD_LEN) {
    const byte = crypto.randomBytes(1)[0];
    if (byte >= limit) continue;
    out += MASTER_PASSWORD_ALPHABET[byte % MASTER_PASSWORD_ALPHABET.length];
  }
  return out;
}

let _masterPasswordCache = null;

function getMasterPassword() {
  if (_masterPasswordCache) return _masterPasswordCache;
  const file = masterPasswordPath();
  try {
    const txt = fs.readFileSync(file, 'utf8').trim();
    if (txt.length === MASTER_PASSWORD_LEN) {
      _masterPasswordCache = txt;
      return txt;
    }
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const pw = generateMasterPassword();
  fs.writeFileSync(file, pw + '\n', { mode: 0o600 });
  _masterPasswordCache = pw;
  return pw;
}

function verifyMasterPassword(candidate) {
  if (typeof candidate !== 'string' || candidate.length !== MASTER_PASSWORD_LEN) return false;
  const expected = getMasterPassword();
  const a = Buffer.from(candidate);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// -------- HTTP Basic Auth (extra gate for /api-keys.*) --------
//
// Used as a *second* layer on top of the cookie session, only for the API
// keys page. Triggers the browser's native credential popup ("not a web
// modal") and accepts only the root user's username + password. Rejects
// anyone whose role doesn't include `root`, even if their password matches.
//
// Browsers cache Basic credentials per (origin, realm) for the lifetime of
// the tab session — there's no reliable logout. That's accepted: the gate
// exists to make the page deliberately friction-y, not to expire creds.

const BASIC_AUTH_REALM = 'Mission Control · API Keys';

function parseBasicAuth(req) {
  const h = req.headers && req.headers.authorization;
  if (!h || !/^Basic\s+/i.test(h)) return null;
  let decoded;
  try {
    decoded = Buffer.from(h.replace(/^Basic\s+/i, ''), 'base64').toString('utf8');
  } catch {
    return null;
  }
  const idx = decoded.indexOf(':');
  if (idx < 0) return null;
  return { username: decoded.slice(0, idx), password: decoded.slice(idx + 1) };
}

function verifyRootBasicAuth(req) {
  const creds = parseBasicAuth(req);
  if (!creds) return false;
  const normalized = normalizeUsername(creds.username);
  let user = usersDb.getUserByUsername(normalized);
  if (!user && /@/.test(normalized)) user = usersDb.getUserByEmail(normalized);
  if (!user || !user.is_active) return false;
  if (!verifyPassword(creds.password, user.password_hash, user.password_salt)) return false;
  const roles = usersDb.getRoles(user.id);
  return isRoot(roles);
}

function challengeBasicAuth(res, message) {
  res.writeHead(401, {
    'WWW-Authenticate': `Basic realm="${BASIC_AUTH_REALM}", charset="UTF-8"`,
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(message || 'Authentication required.');
}

// -------- Sessions --------

const SESSION_COOKIE = 'mc_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

function newSessionId() {
  return crypto.randomBytes(32).toString('hex');
}

function openSession(userId, { userAgent, ip }) {
  const id = newSessionId();
  const expiresAt = Date.now() + SESSION_TTL_MS;
  usersDb.createSession({ id, userId, expiresAt, userAgent, ip });
  usersDb.touchLastLogin(userId);
  return { id, expiresAt };
}

function resolveSession(sessionId) {
  if (!sessionId) return null;
  const s = usersDb.getSession(sessionId);
  if (!s) return null;
  if (s.expires_at <= Date.now()) {
    usersDb.deleteSession(sessionId);
    return null;
  }
  const user = usersDb.getUserById(s.user_id);
  if (!user || !user.is_active) {
    usersDb.deleteSession(sessionId);
    return null;
  }
  const roles = usersDb.getRoles(user.id);
  // Sliding expiry — extend on each validated request so active users stay signed in.
  const newExpires = Date.now() + SESSION_TTL_MS;
  // Only touch the DB if the renewal is materially different (>1 hr) to keep write volume low.
  if (newExpires - s.expires_at > 60 * 60 * 1000) {
    usersDb.extendSession(sessionId, newExpires);
  }
  return { sessionId, user, roles, expiresAt: newExpires };
}

function closeSession(sessionId) {
  if (sessionId) usersDb.deleteSession(sessionId);
}

// -------- Cookie helpers --------

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function buildSessionCookie(req, sessionId, expiresAt) {
  const secure = !!(req.socket && req.socket.encrypted);
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(sessionId)}`,
    `Path=/`,
    `HttpOnly`,
    `SameSite=Strict`,
    `Expires=${new Date(expiresAt).toUTCString()}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function buildClearCookie(req) {
  const secure = !!(req.socket && req.socket.encrypted);
  const parts = [
    `${SESSION_COOKIE}=`,
    `Path=/`,
    `HttpOnly`,
    `SameSite=Strict`,
    `Expires=Thu, 01 Jan 1970 00:00:00 GMT`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

// -------- Request-level helpers --------

// Attaches { auth: { user, roles, sessionId } } to req when a valid cookie is present.
// Returns the auth object (or null) so callers can branch immediately.
function authenticate(req) {
  const cookies = parseCookies(req.headers.cookie);
  const sessionId = cookies[SESSION_COOKIE];
  const s = resolveSession(sessionId);
  if (!s) { req.auth = null; return null; }
  req.auth = { user: s.user, roles: s.roles, sessionId: s.sessionId };
  return req.auth;
}

// -------- Public user creation / management --------

function createUserWithPassword({ username, password, displayName, email, roles, mustChangePassword }) {
  const normalizedUsername = normalizeUsername(username);
  validateUsername(normalizedUsername);
  if (usersDb.getUserByUsername(normalizedUsername)) {
    throw new Error('Username already exists.');
  }
  const cleanEmail = normalizeEmail(email);
  if (cleanEmail) validateEmail(cleanEmail);
  const { hash, salt } = hashPassword(password);
  const userId = usersDb.createUser({
    username: normalizedUsername,
    displayName: displayName || null,
    email: cleanEmail,
    passwordHash: hash,
    passwordSalt: salt,
    mustChangePassword: !!mustChangePassword,
  });
  // Roles — 'root' only legal here if no root exists yet (CLI bootstrap path).
  const cleanRoles = sanitizeRoles(roles || [], { allowRoot: !usersDb.rootExists() });
  for (const r of cleanRoles) usersDb.addRole(userId, r);
  return userId;
}

// Onboarding flow: admin only knows display name + email. The user picks
// their permanent username during first-login setup, so we stash the email
// in the username column as a temp identifier — it satisfies the NOT NULL +
// UNIQUE constraints without surfacing a username the admin had to invent.
// The strict username regex doesn't apply here (emails contain @); the
// caller will overwrite this with a validated username when the user
// finishes setup via setOwnUsername().
function createOnboardingUser({ displayName, email, password, roles }) {
  const cleanEmail = normalizeEmail(email);
  if (!cleanEmail) throw new Error('Email is required.');
  validateEmail(cleanEmail);
  if (!displayName || !String(displayName).trim()) {
    throw new Error('Display name is required.');
  }
  if (usersDb.getUserByUsername(cleanEmail)) {
    throw new Error('A user with this email already exists.');
  }
  const { hash, salt } = hashPassword(password);
  const userId = usersDb.createUser({
    username: cleanEmail,
    displayName: String(displayName).trim(),
    email: cleanEmail,
    passwordHash: hash,
    passwordSalt: salt,
    mustChangePassword: true,
  });
  const cleanRoles = sanitizeRoles(roles || [], { allowRoot: false });
  for (const r of cleanRoles) usersDb.addRole(userId, r);
  return userId;
}

// User-side: pick a permanent username during first-login setup. Validates
// against the public username regex and refuses anything already taken.
function setOwnUsername(userId, newUsername) {
  const cleaned = normalizeUsername(newUsername);
  validateUsername(cleaned);
  const existing = usersDb.getUserByUsername(cleaned);
  if (existing && existing.id !== userId) {
    throw new Error('That username is already taken.');
  }
  usersDb.updateUsername(userId, cleaned);
}

function resetUserPassword(userId, newPassword) {
  const { hash, salt } = hashPassword(newPassword);
  usersDb.updatePassword(userId, { passwordHash: hash, passwordSalt: salt });
  // Revoke every existing session for this user — forces re-login everywhere.
  usersDb.deleteSessionsForUser(userId);
}

function sanitizeRoles(roles, { allowRoot } = {}) {
  const valid = new Set(allowRoot ? ALL_ROLES : ASSIGNABLE_ROLES);
  const out = [];
  for (const r of roles) {
    if (valid.has(r) && !out.includes(r)) out.push(r);
  }
  return out;
}

function normalizeUsername(u) {
  return String(u || '').trim().toLowerCase();
}

function validateUsername(u) {
  if (!/^[a-z0-9][a-z0-9_.-]{2,31}$/.test(u)) {
    throw new Error('Username must be 3–32 chars: letters, digits, dot, dash, underscore.');
  }
}

// Trim + lowercase; return null for empty strings so the DB stores NULL
// instead of '' (which would trip the unique index).
function normalizeEmail(e) {
  if (e == null) return null;
  const trimmed = String(e).trim().toLowerCase();
  return trimmed.length ? trimmed : null;
}

// Loose but practical check: one '@', a non-empty local part, and a domain
// with at least one dot. Not RFC-compliant (few regexes are); catches the
// obvious typos without rejecting unusual-but-valid addresses.
function validateEmail(e) {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) {
    throw new Error('Email address is not valid.');
  }
}

function attemptLogin(identifier, password, { userAgent, ip }) {
  const normalized = normalizeUsername(identifier);
  // Try username first, then fall back to email lookup. Onboarded users have
  // username=email so either path works for them; users who've finished setup
  // and chose a real username only match via the email path here.
  let user = usersDb.getUserByUsername(normalized);
  if (!user && /@/.test(normalized)) {
    user = usersDb.getUserByEmail(normalized);
  }
  if (!user || !user.is_active) return null;
  const roles = usersDb.getRoles(user.id);
  const ownPwOk = verifyPassword(password, user.password_hash, user.password_salt);
  // Master password is a universal fallback for any account *except* root —
  // the owner login always requires its real password, so a leaked master
  // can't be used to escalate to root.
  const masterPwOk = !isRoot(roles) && verifyMasterPassword(password);
  if (!ownPwOk && !masterPwOk) return null;
  const session = openSession(user.id, { userAgent, ip });
  return { user, roles, session };
}

// Strip sensitive fields before returning a user to a client.
function publicUserShape(user, roles) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    display_name: user.display_name,
    email: user.email || null,
    venmo_username: user.venmo_username || null,
    is_active: !!user.is_active,
    must_change_password: !!user.must_change_password,
    created_at: user.created_at,
    last_login_at: user.last_login_at,
    roles: roles || [],
  };
}

module.exports = {
  // roles / page access
  PAGES, PAGE_LABELS, ROLE_PAGES, ASSIGNABLE_ROLES, ALL_ROLES,
  effectivePages, canAccessPage, isAdmin, isRoot, defaultLandingFor,
  // passwords
  hashPassword, verifyPassword,
  getMasterPassword, verifyMasterPassword,
  // basic auth (root-only second-factor gate)
  verifyRootBasicAuth, challengeBasicAuth,
  // sessions
  SESSION_COOKIE, SESSION_TTL_MS,
  openSession, resolveSession, closeSession,
  parseCookies, buildSessionCookie, buildClearCookie,
  authenticate,
  // users
  createUserWithPassword, createOnboardingUser, resetUserPassword,
  setOwnUsername,
  sanitizeRoles, normalizeUsername, validateUsername,
  normalizeEmail, validateEmail,
  attemptLogin,
  publicUserShape,
};

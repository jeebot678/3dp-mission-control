/**
 * QuickBooks Online OAuth 2.0 — bootstrap + token-exchange helpers.
 *
 * One-time authorization flow:
 *   1. User hits  GET /api/integrations/quickbooks/start
 *      → server generates state, redirects to Intuit's consent screen
 *   2. Intuit redirects back to /api/integrations/quickbooks/callback
 *      with ?code=...&state=...&realmId=...
 *   3. Server exchanges code for access+refresh tokens, persists to
 *      data/tokens.json (under `quickbooks` key) along with the realmId.
 *
 * Ongoing refresh is handled by token-manager.js (refreshQuickbooksToken).
 *
 * Token lifetimes (per Intuit docs):
 *   access  — 1 hour
 *   refresh — 100 days, ROTATES on every refresh (like Etsy)
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const tokenManager = require('./token-manager');

const DATA_DIR = process.env.PRINTGEEK_DATA_DIR || path.join(__dirname, 'data');
const TOKENS_PATH = path.join(DATA_DIR, 'tokens.json');

const AUTHORIZE_URL = 'https://appcenter.intuit.com/connect/oauth2';
const TOKEN_URL = 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer';

// Pending CSRF states. Map<state, expiresAtMs>. 10-minute window per state.
const STATE_TTL_MS = 10 * 60 * 1000;
const pendingStates = new Map();

// Reads happen directly off disk (not via tokenManager) since this module
// runs in both the LaunchDaemon process AND the bootstrap CLI process —
// only the daemon has tokenManager initialized in memory. Writes always
// go through tokenManager.persist() — that's the single writer.
function loadTokens() {
  return JSON.parse(fs.readFileSync(TOKENS_PATH, 'utf8'));
}

function getConfig() {
  const t = loadTokens();
  if (!t.quickbooks) {
    throw new Error('quickbooks section missing from tokens.json');
  }
  const { clientId, clientSecret, redirectUri, scopes } = t.quickbooks;
  if (!clientId || !clientSecret || !redirectUri || !scopes) {
    throw new Error('quickbooks config incomplete (need clientId, clientSecret, redirectUri, scopes)');
  }
  return { clientId, clientSecret, redirectUri, scopes };
}

function pruneExpiredStates() {
  const now = Date.now();
  for (const [state, exp] of pendingStates) {
    if (exp < now) pendingStates.delete(state);
  }
}

/**
 * Build the Intuit authorize URL and remember the state for CSRF check.
 */
function getAuthorizeUrl() {
  const { clientId, redirectUri, scopes } = getConfig();
  pruneExpiredStates();

  const state = crypto.randomBytes(24).toString('hex');
  pendingStates.set(state, Date.now() + STATE_TTL_MS);

  const params = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    scope: scopes,
    redirect_uri: redirectUri,
    state,
  });
  return `${AUTHORIZE_URL}?${params.toString()}`;
}

function consumeState(state) {
  pruneExpiredStates();
  if (!pendingStates.has(state)) return false;
  pendingStates.delete(state);
  return true;
}

/**
 * Exchange an authorization_code for access+refresh tokens, then persist.
 * Returns the merged `quickbooks` object that was written.
 */
async function exchangeAuthCode(code, realmId) {
  const { clientId, clientSecret, redirectUri } = getConfig();
  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

  const resp = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      'Authorization': `Basic ${basicAuth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Accept': 'application/json',
    },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
    }).toString(),
  });

  if (!resp.ok) {
    throw new Error(`QuickBooks token exchange HTTP ${resp.status}: ${await resp.text()}`);
  }
  const data = await resp.json();

  const onDisk = loadTokens();
  const newSection = {
    ...onDisk.quickbooks,
    realmId,
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: new Date(Date.now() + (data.expires_in || 3600) * 1000).toISOString(),
    refreshExpiresAt: new Date(Date.now() + (data.x_refresh_token_expires_in || 8726400) * 1000).toISOString(),
    lastRefresh: new Date().toISOString(),
  };
  // tokenManager.persist is the single writer for tokens.json — it does
  // merge-on-write, syncs in-memory state if running in the LaunchDaemon,
  // and (re)schedules the refresh timer.
  tokenManager.persist('quickbooks', newSection);
  return newSection;
}

/**
 * Parse a pasted callback URL — the address-bar value from the Pipedream
 * redirect — and pull out the OAuth params Intuit appends. Tolerates both
 * the bare URL form and a URL with no path (just `?code=...&state=...&realmId=...`).
 *
 * Returns `{ code, state, realmId }` or throws if any are missing.
 */
function parsePastedUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) throw new Error('Empty input');
  let parsed;
  try { parsed = new URL(trimmed); }
  catch { throw new Error('Not a valid URL'); }
  const code = parsed.searchParams.get('code');
  const state = parsed.searchParams.get('state');
  const realmId = parsed.searchParams.get('realmId');
  if (!code) throw new Error('Pasted URL is missing `code`');
  if (!realmId) throw new Error('Pasted URL is missing `realmId`');
  return { code, state, realmId };
}

module.exports = {
  AUTHORIZE_URL,
  TOKEN_URL,
  getAuthorizeUrl,
  consumeState,
  exchangeAuthCode,
  parsePastedUrl,
};

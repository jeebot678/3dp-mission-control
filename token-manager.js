/**
 * Token Manager — Native OAuth token lifecycle for Etsy & eBay
 *
 * Manages the full token lifecycle:
 *  1. On first run, migrates credentials from the legacy Python-based .env
 *  2. Persists credentials + rotating tokens to data/tokens.json
 *  3. Proactively refreshes access tokens before they expire (timer-based)
 *  4. Retries with exponential backoff on transient failures
 *
 * After initialization, consumers just call getEtsyCredentials() or
 * getEbayCredentials() — no file I/O, no shell-outs, no Python.
 *
 * Token lifetimes:
 *   Etsy        — access: ~1 hr,  refresh: ~90 days  (rotates on every refresh)
 *   eBay        — access: ~2 hrs, refresh: ~18 months (does NOT rotate)
 *   QuickBooks  — access: ~1 hr,  refresh: ~100 days (rotates on every refresh)
 */

const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const DATA_DIR = process.env.PRINTGEEK_DATA_DIR || path.join(__dirname, 'data');
const TOKENS_FILE = path.join(DATA_DIR, 'tokens.json');
// Migration complete (2026-04-07). If tokens.json is ever lost, recreate it
// manually from the credentials — there is no legacy fallback path.
const LEGACY_ENV_PATH = null;

// Refresh this many ms before the access token actually expires.
// 5 minutes gives us comfortable margin without being wasteful.
const REFRESH_BUFFER_MS = 5 * 60 * 1000;

// Exponential backoff for failed refreshes: 30s → 60s → 120s → … → cap at 5m
const RETRY_BASE_MS = 30 * 1000;
const RETRY_MAX_MS = 5 * 60 * 1000;
const MAX_CONSECUTIVE_FAILURES = 20; // stop retrying after this many in a row

// ---------------------------------------------------------------------------
// Internal state
// ---------------------------------------------------------------------------

let tokens = null;           // persisted credential + token data
let refreshTimers = {};      // platform → setTimeout handle
let retryCount = { etsy: 0, ebay: 0, quickbooks: 0 };
let initialized = false;

// ---------------------------------------------------------------------------
// Persistence helpers
// ---------------------------------------------------------------------------

function loadTokens() {
  try {
    tokens = JSON.parse(fs.readFileSync(TOKENS_FILE, 'utf8'));
    return true;
  } catch {
    return false;
  }
}

/**
 * Single source of truth for writing data/tokens.json.
 *
 * Every code path that needs to update a platform's section calls this
 * function — the long-running daemon's refresh loop, the OAuth-exchange
 * flow, the bootstrap CLI. Centralizing the write logic here means the
 * merge-on-write convention can never silently regress when a new writer
 * is added.
 *
 * Behavior:
 *   1. Re-read whatever's on disk right now.
 *   2. Overwrite ONLY the named section. Other sections (which a different
 *      process or this process's own earlier code may have touched) are
 *      preserved.
 *   3. Write back atomically.
 *   4. If we're inside the initialized daemon, sync in-memory state from
 *      the merged result and (re)schedule the refresh timer for this
 *      platform.
 *
 * Safe to call from any process — initialize() does NOT need to have run.
 * One-shot CLI tools can call persist() directly without standing up
 * timers; the file-write portion runs unconditionally.
 */
function persist(platform, sectionData) {
  if (!platform || !sectionData) {
    throw new Error('persist requires (platform, sectionData)');
  }
  let onDisk = {};
  try { onDisk = JSON.parse(fs.readFileSync(TOKENS_FILE, 'utf8')); } catch {}
  onDisk[platform] = sectionData;

  // Atomic write: stage to a temp file in the same directory, then rename
  // over the real file. POSIX guarantees rename is atomic on the same
  // filesystem, so a concurrent reader either sees the old file in full
  // or the new file in full — never a half-baked mixture (which is what
  // bit us when two writers raced fs.writeFileSync directly and produced
  // [short-content][tail-of-long-content] corruption).
  const tmp = TOKENS_FILE + '.tmp.' + process.pid + '.' + Date.now();
  fs.writeFileSync(tmp, JSON.stringify(onDisk, null, 2));
  fs.renameSync(tmp, TOKENS_FILE);

  if (initialized) {
    tokens = onDisk;
    if (retryCount[platform] !== undefined) retryCount[platform] = 0;
    if (sectionData.refreshToken && ['etsy', 'ebay', 'quickbooks'].includes(platform)) {
      scheduleRefresh(platform);
    }
  }
}

// ---------------------------------------------------------------------------
// Refresh logic
// ---------------------------------------------------------------------------

/**
 * Refresh Etsy access token using the current refresh token.
 *
 * IMPORTANT: Etsy issues a NEW refresh token on every refresh call.
 * We must persist it before the next refresh or we lose access permanently.
 */
async function refreshEtsyToken() {
  const { clientId, refreshToken } = tokens.etsy;

  if (!clientId || !refreshToken) {
    throw new Error('Etsy credentials incomplete — clientId or refreshToken missing');
  }

  const resp = await fetch('https://api.etsy.com/v3/public/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: refreshToken,
    }).toString(),
  });

  if (!resp.ok) {
    const body = await resp.text();
    throw new Error(`HTTP ${resp.status}: ${body}`);
  }

  const data = await resp.json();

  tokens.etsy.accessToken = data.access_token;
  if (data.refresh_token) {
    tokens.etsy.refreshToken = data.refresh_token;
  }
  tokens.etsy.expiresAt = new Date(
    Date.now() + (data.expires_in || 3600) * 1000
  ).toISOString();
  tokens.etsy.lastRefresh = new Date().toISOString();

  // Persist immediately — the old refresh token is now invalid
  persist('etsy', tokens.etsy);
}

/**
 * Refresh eBay access token.
 *
 * eBay uses HTTP Basic auth (base64 of clientId:clientSecret) and
 * form-encoded body. The refresh token does NOT rotate.
 */
async function refreshEbayToken() {
  const { clientId, clientSecret, refreshToken } = tokens.ebay;

  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error('eBay credentials incomplete — clientId, clientSecret, or refreshToken missing');
  }

  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

  const resp = await fetch('https://api.ebay.com/identity/v1/oauth2/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Authorization': `Basic ${basicAuth}`,
    },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    }).toString(),
  });

  if (!resp.ok) {
    const body = await resp.text();
    throw new Error(`HTTP ${resp.status}: ${body}`);
  }

  const data = await resp.json();

  tokens.ebay.accessToken = data.access_token;
  // eBay typically does NOT issue a new refresh token, but handle it if it does
  if (data.refresh_token) {
    tokens.ebay.refreshToken = data.refresh_token;
  }
  tokens.ebay.expiresAt = new Date(
    Date.now() + (data.expires_in || 7200) * 1000
  ).toISOString();
  tokens.ebay.lastRefresh = new Date().toISOString();

  persist('ebay', tokens.ebay);
}

/**
 * Refresh QuickBooks access token using the current refresh token.
 *
 * Like Etsy, QuickBooks rotates the refresh token on every successful refresh
 * — must persist the new one immediately or lose access.
 */
async function refreshQuickbooksToken() {
  const { clientId, clientSecret, refreshToken } = tokens.quickbooks || {};

  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error('QuickBooks credentials incomplete — clientId, clientSecret, or refreshToken missing');
  }

  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

  const resp = await fetch('https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer', {
    method: 'POST',
    headers: {
      'Authorization': `Basic ${basicAuth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Accept': 'application/json',
    },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    }).toString(),
  });

  if (!resp.ok) {
    const body = await resp.text();
    throw new Error(`HTTP ${resp.status}: ${body}`);
  }

  const data = await resp.json();

  tokens.quickbooks.accessToken = data.access_token;
  if (data.refresh_token) {
    tokens.quickbooks.refreshToken = data.refresh_token;
  }
  tokens.quickbooks.expiresAt = new Date(
    Date.now() + (data.expires_in || 3600) * 1000
  ).toISOString();
  if (data.x_refresh_token_expires_in) {
    tokens.quickbooks.refreshExpiresAt = new Date(
      Date.now() + data.x_refresh_token_expires_in * 1000
    ).toISOString();
  }
  tokens.quickbooks.lastRefresh = new Date().toISOString();

  // Persist immediately — the old refresh token is now invalid
  persist('quickbooks', tokens.quickbooks);
}

// ---------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------

/**
 * Schedule (or immediately trigger) the next refresh for a platform.
 *
 * If the token is already expired or has no known expiry, refreshes
 * immediately. Otherwise, sets a timer to fire REFRESH_BUFFER_MS before
 * the access token expires.
 */
function scheduleRefresh(platform) {
  if (refreshTimers[platform]) {
    clearTimeout(refreshTimers[platform]);
    refreshTimers[platform] = null;
  }

  const t = tokens[platform];
  let delay = 0;

  if (t && t.expiresAt) {
    const expiresMs = new Date(t.expiresAt).getTime();
    delay = Math.max(0, expiresMs - REFRESH_BUFFER_MS - Date.now());
  }

  const action = delay > 0 ? 'scheduled' : 'refreshing now';
  const delayDesc = delay > 0 ? `in ${Math.round(delay / 60000)}m` : 'immediately';
  console.log(`[TokenManager] ${platform} ${action} (${delayDesc})`);

  refreshTimers[platform] = setTimeout(async () => {
    const refreshFn =
      platform === 'etsy' ? refreshEtsyToken
      : platform === 'ebay' ? refreshEbayToken
      : refreshQuickbooksToken;

    try {
      await refreshFn();
      retryCount[platform] = 0;
      console.log(`[TokenManager] ${platform} refreshed — next expiry ${tokens[platform].expiresAt}`);
      scheduleRefresh(platform);
    } catch (e) {
      retryCount[platform]++;

      if (retryCount[platform] >= MAX_CONSECUTIVE_FAILURES) {
        console.error(
          `[TokenManager] ${platform} GAVE UP after ${MAX_CONSECUTIVE_FAILURES} consecutive failures.`
          + ' Manual intervention required (refresh token may have expired).'
        );
        return;
      }

      const backoff = Math.min(
        RETRY_BASE_MS * Math.pow(2, retryCount[platform] - 1),
        RETRY_MAX_MS,
      );
      console.error(
        `[TokenManager] ${platform} refresh failed (attempt ${retryCount[platform]}): ${e.message}`
      );
      console.error(`[TokenManager] ${platform} retrying in ${Math.round(backoff / 1000)}s`);

      refreshTimers[platform] = setTimeout(() => scheduleRefresh(platform), backoff);
    }
  }, delay);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Initialize the token manager. Call once at server startup.
 *
 * - Loads persisted tokens from data/tokens.json
 * - If no tokens exist, migrates from the legacy .env
 * - Starts background refresh timers for both platforms
 */
async function initialize() {
  if (initialized) return;

  if (!loadTokens()) {
    console.error('[TokenManager] No tokens found at ' + TOKENS_FILE);
    console.error('[TokenManager] Create data/tokens.json manually with your credentials.');
    return;
  }

  const etsyOk = tokens.etsy?.refreshToken ? 'ready' : 'missing credentials';
  const ebayOk = tokens.ebay?.refreshToken ? 'ready' : 'missing credentials';
  const medusaOk = tokens.medusa?.apiKey ? 'ready' : 'not configured';
  const tailscaleOk = tokens.tailscale?.apiKey ? 'ready' : 'not configured';
  const quickbooksOk = tokens.quickbooks?.refreshToken
    ? 'ready'
    : tokens.quickbooks?.clientId ? 'awaiting authorization' : 'not configured';
  const venmoOk = tokens.venmo?.accessToken ? 'ready' : 'not configured';
  console.log(`[TokenManager] Etsy: ${etsyOk}, eBay: ${ebayOk}, Medusa: ${medusaOk}, Tailscale: ${tailscaleOk}, QuickBooks: ${quickbooksOk}, Venmo: ${venmoOk}`);

  // Start background refresh for each configured platform
  if (tokens.etsy?.refreshToken) scheduleRefresh('etsy');
  if (tokens.ebay?.refreshToken) scheduleRefresh('ebay');
  if (tokens.quickbooks?.refreshToken) scheduleRefresh('quickbooks');

  initialized = true;
  console.log('[TokenManager] Initialized — background refresh active');
}

/**
 * Get current Etsy credentials for API calls.
 * Returns { accessToken, apiKey, shopId }.
 */
function getEtsyCredentials() {
  if (!tokens?.etsy) {
    throw new Error('Token manager not initialized or Etsy not configured');
  }
  return {
    accessToken: tokens.etsy.accessToken,
    apiKey: tokens.etsy.apiKey,
    shopId: tokens.etsy.shopId,
  };
}

/**
 * Get current eBay credentials for API calls.
 * Returns { accessToken }.
 */
function getEbayCredentials() {
  if (!tokens?.ebay) {
    throw new Error('Token manager not initialized or eBay not configured');
  }
  return {
    accessToken: tokens.ebay.accessToken,
  };
}

/**
 * Get an eBay application access token (client_credentials grant).
 *
 * User tokens are scoped to sell.* APIs; the Browse API (used for item
 * image lookups) requires an application token with the base api_scope.
 * Cached in-memory and refreshed on demand when expired.
 */
let ebayAppTokenCache = { accessToken: null, expiresAt: 0 };

async function getEbayAppToken() {
  if (ebayAppTokenCache.accessToken && ebayAppTokenCache.expiresAt > Date.now() + 60_000) {
    return ebayAppTokenCache.accessToken;
  }
  if (!tokens?.ebay?.clientId || !tokens?.ebay?.clientSecret) {
    throw new Error('eBay clientId/clientSecret missing');
  }

  const basicAuth = Buffer.from(`${tokens.ebay.clientId}:${tokens.ebay.clientSecret}`).toString('base64');
  const resp = await fetch('https://api.ebay.com/identity/v1/oauth2/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Authorization': `Basic ${basicAuth}`,
    },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      scope: 'https://api.ebay.com/oauth/api_scope',
    }).toString(),
  });

  if (!resp.ok) {
    throw new Error(`eBay app token HTTP ${resp.status}: ${await resp.text()}`);
  }
  const data = await resp.json();
  ebayAppTokenCache = {
    accessToken: data.access_token,
    expiresAt: Date.now() + (data.expires_in || 7200) * 1000,
  };
  return ebayAppTokenCache.accessToken;
}

/**
 * Get Medusa v2 credentials for API calls.
 * Returns { baseUrl, apiKey, authHeader }.
 * Medusa uses a static API key (no refresh needed).
 */
function getMedusaCredentials() {
  if (!tokens?.medusa) {
    throw new Error('Token manager not initialized or Medusa not configured');
  }
  return {
    baseUrl: tokens.medusa.baseUrl,
    apiKey: tokens.medusa.apiKey,
    authHeader: 'Basic ' + Buffer.from(tokens.medusa.apiKey + ':').toString('base64'),
    storefrontUrl: tokens.medusa.storefrontUrl || null,
  };
}

/**
 * Get current QuickBooks credentials for API calls.
 * Returns { accessToken, realmId, environment }.
 */
function getQuickbooksCredentials() {
  if (!tokens?.quickbooks) {
    throw new Error('Token manager not initialized or QuickBooks not configured');
  }
  if (!tokens.quickbooks.accessToken || !tokens.quickbooks.realmId) {
    throw new Error('QuickBooks not authorized yet — visit /api/integrations/quickbooks/start');
  }
  return {
    accessToken: tokens.quickbooks.accessToken,
    realmId: tokens.quickbooks.realmId,
    environment: tokens.quickbooks.environment || 'production',
  };
}

/**
 * Get Venmo credentials for the unofficial-API helper.
 *
 * Returns the long-lived access token, plus the username/user_id captured at
 * bootstrap so log lines can identify which Venmo account is in use. Throws
 * when not yet configured — caller (the /api/payouts/send endpoint) catches
 * this and surfaces a "run scripts/auth-venmo.js" error to the operator.
 *
 * The token does NOT auto-refresh: venmo-api access tokens are stable until
 * Venmo invalidates them (logout, password change, fraud lock). On invalid-
 * token errors during a send, the bootstrap script must be re-run.
 */
function getVenmoCredentials() {
  if (!tokens?.venmo?.accessToken) {
    throw new Error('Venmo not configured — run scripts/auth-venmo.js to authenticate.');
  }
  return {
    accessToken: tokens.venmo.accessToken,
    userId: tokens.venmo.userId || null,
    username: tokens.venmo.username || null,
  };
}

// Status snapshot for the dashboard / diagnostics. Mirrors the shape used by
// getStatus() for the OAuth platforms but omits expiry fields since the
// access token is non-rotating.
function getVenmoStatus() {
  if (!tokens?.venmo?.accessToken) return { configured: false };
  return {
    configured: true,
    valid: true,
    username: tokens.venmo.username || null,
    authedAt: tokens.venmo.authedAt || null,
    fundingSourceId: tokens.venmo.fundingSourceId || null,
    fundingSourceName: tokens.venmo.fundingSourceName || null,
  };
}

/**
 * Get Tailscale admin API credentials.
 * Returns { apiKey, tailnet }. Tailnet defaults to '-' which means
 * "the default tailnet associated with this API key" per Tailscale's API.
 */
function getTailscaleCredentials() {
  if (!tokens?.tailscale?.apiKey) {
    throw new Error('Tailscale not configured (data/tokens.json: tailscale.apiKey)');
  }
  return {
    apiKey: tokens.tailscale.apiKey,
    tailnet: tokens.tailscale.tailnet || '-',
  };
}

/**
 * Get token health status for both platforms.
 * Useful for dashboard display and diagnostics.
 */
function getStatus() {
  const now = Date.now();
  const status = {};

  for (const platform of ['etsy', 'ebay', 'quickbooks']) {
    const t = tokens?.[platform];
    if (!t || !t.refreshToken) {
      // For QuickBooks, distinguish "credentials present but not yet authorized"
      // from "not configured at all" — the former means a one-time auth dance
      // is pending, the latter means the section isn't in tokens.json.
      if (platform === 'quickbooks' && t?.clientId) {
        status[platform] = { configured: true, valid: false, awaitingAuthorization: true };
      } else {
        status[platform] = { configured: false };
      }
      continue;
    }

    const expiresAt = t.expiresAt ? new Date(t.expiresAt).getTime() : null;
    const isValid = expiresAt ? expiresAt > now : false;
    const expiresIn = expiresAt ? Math.max(0, Math.round((expiresAt - now) / 1000)) : null;

    status[platform] = {
      configured: true,
      valid: isValid && !!t.accessToken,
      expiresAt: t.expiresAt,
      expiresInSeconds: expiresIn,
      lastRefresh: t.lastRefresh,
      consecutiveFailures: retryCount[platform],
    };
  }

  // Medusa uses a static API key — always valid if configured
  status.medusa = tokens?.medusa?.apiKey
    ? { configured: true, valid: true, baseUrl: tokens.medusa.baseUrl }
    : { configured: false };

  return status;
}

/**
 * Return a deep copy of all persisted token data. Intended for the root-only
 * API keys admin page; callers must enforce their own auth gate before
 * exposing the contents to any client.
 */
function getAll() {
  return tokens ? JSON.parse(JSON.stringify(tokens)) : {};
}

/**
 * Update a single field within a platform's section, preserving every
 * other field. Goes through persist() so the single-writer convention
 * (atomic write + refresh-timer reschedule) still applies.
 *
 * Throws if the platform section doesn't exist in tokens.json — we don't
 * want callers silently creating new sections by typo.
 */
function updateField(platform, field, value) {
  if (!tokens || !tokens[platform]) {
    throw new Error(`Unknown platform: ${platform}`);
  }
  const next = { ...tokens[platform], [field]: value };
  persist(platform, next);
}

/**
 * Force an immediate refresh for a specific platform.
 * Useful for manual recovery or testing.
 */
async function forceRefresh(platform) {
  if (!['etsy', 'ebay', 'quickbooks'].includes(platform)) {
    throw new Error('Platform must be "etsy", "ebay", or "quickbooks"');
  }
  if (!tokens?.[platform]?.refreshToken) {
    throw new Error(`${platform} not configured`);
  }

  const refreshFn =
    platform === 'etsy' ? refreshEtsyToken
    : platform === 'ebay' ? refreshEbayToken
    : refreshQuickbooksToken;
  await refreshFn();
  retryCount[platform] = 0;
  scheduleRefresh(platform);
}


/**
 * Clean up timers. Call on server shutdown for a clean exit.
 */
function shutdown() {
  for (const [platform, timer] of Object.entries(refreshTimers)) {
    if (timer) clearTimeout(timer);
  }
  refreshTimers = {};
  console.log('[TokenManager] Shutdown — refresh timers cleared');
}

module.exports = {
  initialize,
  getEtsyCredentials,
  getEbayCredentials,
  getEbayAppToken,
  getMedusaCredentials,
  getTailscaleCredentials,
  getQuickbooksCredentials,
  getVenmoCredentials,
  getVenmoStatus,
  persist,
  getStatus,
  forceRefresh,
  shutdown,
  getAll,
  updateField,
};

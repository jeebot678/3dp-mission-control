/**
 * Inbox HTTP API
 *
 * All endpoints under /api/inbox/*. Reads come straight from inbox-store
 * (SQLite); writes go through inbox-poller for the few actions where the
 * UI explicitly drives the scraper:
 *
 *   GET  /api/inbox/threads                  list all threads + auth banner
 *   GET  /api/inbox/threads/:id/messages     ordered messages for one thread
 *   POST /api/inbox/threads/:id/active       heartbeat — marks thread active
 *   POST /api/inbox/threads/:id/refresh      manual immediate poll
 *   GET  /api/inbox/status                   per-platform auth status only
 */

const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const store = require('./inbox-store');
const poller = require('./inbox-poller');
const browser = require('./inbox-browser');

// Cheap probe: hit the CDP HTTP endpoint at /json/version. Doesn't initialize
// puppeteer or open a websocket — just confirms Chrome is listening on 18800.
function _isCdpReachable() {
  return new Promise((resolve) => {
    const req = http.get('http://127.0.0.1:18800/json/version', { timeout: 1500 }, (res) => {
      resolve(res.statusCode === 200);
      res.resume();
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

function _json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function _readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

/**
 * Returns true if the request was handled, false to let the caller's
 * default-route logic continue.
 */
async function route(req, res, urlPath) {
  if (!urlPath.startsWith('/api/inbox/') && urlPath !== '/api/inbox') return false;

  // GET /api/inbox/threads
  if (urlPath === '/api/inbox/threads' && req.method === 'GET') {
    const threads = store.listThreads();
    const auth = browser.getAllAuthStatuses();
    const authByPlatform = {};
    for (const a of auth) authByPlatform[a.platform] = a;
    _json(res, 200, {
      threads: threads.map(_threadToWire),
      auth: authByPlatform,
    });
    return true;
  }

  // GET /api/inbox/status — combined view: is the CDP browser reachable
  // (independent of sign-in state), plus per-platform auth status.
  if (urlPath === '/api/inbox/status' && req.method === 'GET') {
    const browserConnected = await _isCdpReachable();
    const auth = browser.getAllAuthStatuses();
    const platforms = {};
    for (const a of auth) platforms[a.platform] = a;
    _json(res, 200, { browser_connected: browserConnected, platforms });
    return true;
  }

  // POST /api/inbox/cdp-browser/launch — start (or restart with body.restart=true)
  // the CDP-controlled Chrome that backs the inbox + Pirateship integrations.
  // Shells out to scripts/start-cdp-browser.sh; the script handles the
  // root → user-session jump when the daemon runs as root.
  if (urlPath === '/api/inbox/cdp-browser/launch' && req.method === 'POST') {
    const body = await _readBody(req).catch(() => ({}));
    const result = await _launchCdpBrowser({ restart: !!body.restart });
    _json(res, result.ok ? 200 : 500, result);
    return true;
  }

  // POST /api/inbox/recheck-auth — kick the poller to re-probe both platforms
  // immediately, bypassing the 5min quarantine. Use this after signing in
  // on the host browser so the banner clears without waiting.
  if (urlPath === '/api/inbox/recheck-auth' && req.method === 'POST') {
    const [etsy, ebay] = await Promise.all([
      poller.recheckAuth('etsy').catch(e => ({ status: 'failed', error: e.message })),
      poller.recheckAuth('ebay').catch(e => ({ status: 'failed', error: e.message })),
    ]);
    _json(res, 200, { etsy, ebay });
    return true;
  }

  // /api/inbox/threads/:id/...
  const m = urlPath.match(/^\/api\/inbox\/threads\/(\d+)(?:\/(messages|active|refresh))?$/);
  if (!m) {
    _json(res, 404, { error: 'inbox endpoint not found' });
    return true;
  }

  const threadId = parseInt(m[1], 10);
  const sub = m[2];
  const thread = store.getThreadById(threadId);
  if (!thread) {
    _json(res, 404, { error: 'thread not found' });
    return true;
  }

  // GET /api/inbox/threads/:id/messages
  if (sub === 'messages' && req.method === 'GET') {
    _json(res, 200, {
      thread: _threadToWire(thread),
      messages: store.getStoredMessages(threadId).map(_messageToWire),
    });
    return true;
  }

  // POST /api/inbox/threads/:id/active — heartbeat from UI
  if (sub === 'active' && req.method === 'POST') {
    store.markActive(threadId);
    _json(res, 200, { ok: true, ui_focused_at: Date.now() });
    return true;
  }

  // POST /api/inbox/threads/:id/refresh — synchronous poll on demand
  if (sub === 'refresh' && req.method === 'POST') {
    const result = await poller.refreshNow(thread.platform, thread.platform_thread_id);
    _json(res, 200, result);
    return true;
  }

  _json(res, 405, { error: 'method not allowed' });
  return true;
}

function _threadToWire(t) {
  return {
    id: t.id,
    platform: t.platform,
    platform_thread_id: t.platform_thread_id,
    thread_url: t.thread_url,
    participant_name: t.participant_name,
    participant_handle: t.participant_handle,
    subject: t.subject,
    last_message_preview: t.last_message_preview,
    last_message_direction: t.last_message_direction,
    unread_count: t.unread_count,
    poll_tier: t.poll_tier,
    last_message_at: t.last_message_at,
    last_polled_at: t.last_polled_at,
    ui_focused_at: t.ui_focused_at,
  };
}

function _launchCdpBrowser({ restart }) {
  return new Promise((resolve) => {
    const scriptPath = path.join(__dirname, 'scripts', 'start-cdp-browser.sh');
    const args = restart ? ['--restart'] : [];
    const proc = spawn(scriptPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    proc.stdout.on('data', d => { stdout += d.toString(); });
    proc.stderr.on('data', d => { stderr += d.toString(); });
    const timer = setTimeout(() => {
      try { proc.kill(); } catch {}
      resolve({ ok: false, error: 'launch timed out after 15s', stdout, stderr });
    }, 15000);
    proc.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, exit_code: code, stdout: stdout.trim(), stderr: stderr.trim() });
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, error: err.message });
    });
  });
}

function _messageToWire(m) {
  return {
    id: m.id,
    direction: m.direction,
    body: m.body,
    sent_at: m.sent_at,
    send_status: m.send_status,
    send_error: m.send_error,
    send_attempted_at: m.send_attempted_at,
    send_delivered_at: m.send_delivered_at,
  };
}

module.exports = { route };

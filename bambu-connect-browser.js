// Bambu Connect Browser Automation — daemon-side CDP client.
//
// Connects to the helper LaunchAgent (bambu-connect-helper.js) over
// /tmp/bambu-connect.sock and gets back a Puppeteer Browser/Page driving
// the renderer of the helper-spawned Bambu Connect.
//
// We don't spawn Bambu Connect from here. The daemon runs as root and
// thus can't usefully spawn an Electron GUI app — see the long history
// of root-context issues in this module's git log: missing GUI session,
// /var/root user-data-dir, LaunchServices URL-scheme dispatch failures,
// TCC access denials. The helper (which is a per-user LaunchAgent
// running as UID 501 in the GUI session) owns BC's lifecycle; we just
// connect to its CDP bridge.
//
// If /tmp/bambu-connect.sock doesn't exist, the helper isn't loaded
// (e.g. user logged out, or fresh install). We surface a clear error
// telling the operator to run scripts/install-bambu-helper.sh.

const fs = require('fs');
const net = require('net');
const puppeteer = require('puppeteer-core');

const SOCKET_PATH = '/tmp/bambu-connect.sock';
const RENDERER_URL_FRAGMENT = 'main_window/index.html';

let _state = null;            // { socket, browser, page, readyAt }
let _connectPromise = null;

function log(...args) {
  console.log('[bambu-connect]', ...args);
}

async function _connectHelper() {
  if (!fs.existsSync(SOCKET_PATH)) {
    throw new Error(
      `Bambu Connect helper socket not found at ${SOCKET_PATH}. ` +
      `The LaunchAgent isn't running. Install / reload it with: ` +
      `scripts/install-bambu-helper.sh (run as the GUI user, not root). ` +
      `Logs: ~/Library/Logs/bambu-connect-helper.log`
    );
  }

  log('connecting to helper at', SOCKET_PATH);
  const socket = await new Promise((resolve, reject) => {
    const s = net.createConnection(SOCKET_PATH);
    s.once('connect', () => resolve(s));
    s.once('error', (e) => reject(new Error(
      `socket connect failed: ${e.message}. Is the helper running? ` +
      `Check ~/Library/Logs/bambu-connect-helper.log`
    )));
  });

  // Hook close so we can clear singleton state and force a fresh
  // connect on next call (e.g. after the helper restarted BC).
  socket.on('close', () => {
    log('helper socket closed');
    if (_state && _state.socket === socket) _state = null;
  });
  socket.on('error', (e) => log('helper socket error:', e.message));

  // puppeteer-core's PipeTransport takes (writeStream, readStream). For a
  // bidirectional Unix socket, both ends are the same Duplex — write()
  // sends, 'data' events receive. Passing the socket twice gives us a
  // working transport over a single FD pair.
  const transport = new puppeteer.PipeTransport(socket, socket);

  const browser = await puppeteer.connect({
    transport,
    defaultViewport: null,
  });

  // Wait for the renderer page target. If BC was already up before we
  // connected, the page is there immediately. If the helper just killed
  // BC on a previous disconnect and is mid-respawn, we may need to wait
  // for the full Electron startup (~3-5s including app code load), then
  // a beat more for the BrowserWindow + renderer process to be ready.
  // 15s covers the worst case.
  let page = null;
  for (let i = 0; i < 75; i++) {
    const pages = await browser.pages();
    page = pages.find((p) => (p.url() || '').includes(RENDERER_URL_FRAGMENT));
    if (page) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!page) {
    try { socket.destroy(); } catch {}
    throw new Error('Bambu Connect renderer target did not appear within 15s of helper attach.');
  }

  // Wait for React hydration before handing the page back. Routes are
  // hash-based; #/devices means logged in + ready, #/setup means we need
  // to surface a re-login error to the operator.
  const hydrated = await page.waitForFunction(
    () => location.hash.startsWith('#/') && (document.body?.innerText?.length || 0) > 0,
    { timeout: 15000, polling: 200 }
  ).then(() => true, () => false);
  if (!hydrated) {
    try { socket.destroy(); } catch {}
    throw new Error(`Bambu Connect renderer did not hydrate within 15s (url=${page.url()}).`);
  }

  const hash = await page.evaluate(() => location.hash);
  if (hash.startsWith('#/setup') || hash.startsWith('#/login')) {
    throw new Error(
      'Bambu Connect is showing the login screen. ' +
      'Sign in once via the visible BC window (it lives in your user session ' +
      'thanks to the helper). The session will then persist in ' +
      '~/Library/Application Support/Bambu Connect for future daemon calls.'
    );
  }

  log('attached to renderer', page.url());
  _state = { socket, browser, page, readyAt: Date.now() };
  return _state;
}

async function getPage() {
  if (_state && _state.page && !_state.page.isClosed()) {
    return _state.page;
  }
  if (!_connectPromise) {
    _connectPromise = _connectHelper().catch((e) => {
      _connectPromise = null;
      throw e;
    });
  }
  const s = await _connectPromise;
  _connectPromise = null;
  return s.page;
}

async function getBrowser() {
  await getPage();
  return _state.browser;
}

async function shutdown() {
  if (!_state) return;
  const { browser, socket } = _state;
  _state = null;
  try { await browser.disconnect(); } catch {}
  try { socket.destroy(); } catch {}
}

// Debug helper unchanged from before — returns a structured snapshot of
// the current renderer state.
async function debugSnapshot() {
  const page = await getPage();
  return page.evaluate(() => ({
    url: location.href,
    hash: location.hash,
    title: document.title,
    bodyText: (document.body && document.body.innerText || '').slice(0, 2000),
    buttons: Array.from(document.querySelectorAll('button, [role="button"], a'))
      .map((b) => (b.innerText || b.textContent || '').trim())
      .filter((t) => t && t.length < 80)
      .slice(0, 80),
  }));
}

module.exports = {
  getPage,
  getBrowser,
  shutdown,
  debugSnapshot,
};

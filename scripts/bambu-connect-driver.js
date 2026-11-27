#!/usr/bin/env node
// Bambu Connect Driver — long-running interactive control plane.
//
// Spawns Bambu Connect with CDP-pipe, installs IPC instrumentation, then
// exposes a small HTTP server on 127.0.0.1:7777 so we can poke the
// renderer step by step from Bash:
//
//   curl -s localhost:7777/snapshot
//     → returns current { url, hash, buttons, inputs, headings, bodyText }
//
//   curl -s -X POST localhost:7777/eval --data-binary @-  <<'EOF'
//     Array.from(document.querySelectorAll('button')).find(b => /Send/.test(b.textContent))?.click()
//   EOF
//     → evaluates the body as JS in the renderer context and returns result
//
//   curl -s localhost:7777/log?since=0
//     → returns all captured IPC events since the given index (default 0)
//
//   curl -s -X POST localhost:7777/openurl --data 'bambu-connect://import-file?…'
//     → calls window.electronAPI.openUrl(url) to fire the URL scheme handler
//
//   curl -s -X POST localhost:7777/shutdown
//     → cleanly tears down Bambu Connect and exits
//
// All IPC events captured via the bridgeInvoke/Emit/onBridgeEvent hooks
// are kept in memory and dumped to /tmp/bambu-driver-log.json on shutdown.

const http = require('http');
const fs = require('fs');
const bc = require('../bambu-connect-browser.js');

const PORT = 7777;
const LOG_PATH = '/tmp/bambu-driver-log.json';
const STARTED_AT = Date.now();
const events = [];
const t = () => Date.now() - STARTED_AT;

function record(e) {
  events.push({ t: t(), ...e });
}

async function installInstrumentation(page) {
  await page.evaluateOnNewDocument(() => {
    const out = (obj) => console.log('__BCD__' + JSON.stringify(obj));
    const safe = (v, d = 0) => {
      if (v == null) return v;
      if (typeof v === 'function') return '[fn]';
      if (typeof v !== 'object') return v;
      if (d > 3) return '[deep]';
      try { return JSON.parse(JSON.stringify(v)); } catch { return '[unserializable]'; }
    };
    const install = () => {
      if (!window.electronAPI || window.__BCD_INSTALLED__) return false;
      window.__BCD_INSTALLED__ = true;
      const api = window.electronAPI;
      const origInvoke = api.bridgeInvoke.bind(api);
      api.bridgeInvoke = function (channel, ...args) {
        const id = Math.random().toString(36).slice(2, 8);
        out({ type: 'invoke_start', id, channel, args: args.map((a) => safe(a)) });
        const p = origInvoke(channel, ...args);
        Promise.resolve(p).then(
          (r) => out({ type: 'invoke_ok', id, channel, result: safe(r) }),
          (e) => out({ type: 'invoke_err', id, channel, error: String(e && e.message || e) }),
        );
        return p;
      };
      const origEmit = api.bridgeEmit.bind(api);
      api.bridgeEmit = function (channel, ...args) {
        out({ type: 'emit', channel, args: args.map((a) => safe(a)) });
        return origEmit(channel, ...args);
      };
      const origOn = api.onBridgeEvent.bind(api);
      api.onBridgeEvent = function (handler) {
        const wrapped = (...args) => {
          out({ type: 'on_event', args: args.map((a) => safe(a)).slice(0, 4) });
          return handler(...args);
        };
        return origOn(wrapped);
      };
      out({ type: 'installed' });
      return true;
    };
    const tick = setInterval(() => { if (install()) clearInterval(tick); }, 50);
  });
}

async function takeSnapshot(page) {
  return page.evaluate(() => {
    const buttons = Array.from(document.querySelectorAll('button, [role="button"]'))
      .map((b, i) => ({
        i, text: (b.innerText || b.textContent || '').trim().slice(0, 100),
        aria: b.getAttribute('aria-label') || '',
        testid: b.getAttribute('data-testid') || '',
        disabled: b.disabled || b.getAttribute('aria-disabled') === 'true',
        className: (b.className || '').toString().slice(0, 120),
      }))
      .filter((b) => b.text || b.aria || b.testid)
      .slice(0, 80);
    const inputs = Array.from(document.querySelectorAll('input, select, textarea, [role="combobox"], [role="listbox"], [role="switch"], [role="checkbox"]'))
      .map((i, idx) => ({
        idx,
        tag: i.tagName.toLowerCase(),
        type: i.type || '',
        name: i.name || '',
        placeholder: i.placeholder || '',
        testid: i.getAttribute('data-testid') || '',
        role: i.getAttribute('role') || '',
        ariaLabel: i.getAttribute('aria-label') || '',
        checked: i.checked != null ? i.checked : (i.getAttribute('aria-checked') || ''),
        value: typeof i.value === 'string' ? i.value.slice(0, 60) : '',
        text: (i.innerText || '').trim().slice(0, 80),
      }))
      .slice(0, 60);
    const headings = Array.from(document.querySelectorAll('h1, h2, h3, h4, [class*="title"], [class*="Title"]'))
      .map((h) => (h.innerText || '').trim().slice(0, 100))
      .filter(Boolean)
      .slice(0, 30);
    const modals = Array.from(document.querySelectorAll('[role="dialog"], [class*="modal"], [class*="Modal"], [class*="dialog"]'))
      .map((m) => (m.innerText || '').trim().slice(0, 400))
      .filter(Boolean)
      .slice(0, 5);
    return {
      url: location.href,
      hash: location.hash,
      title: document.title,
      buttons, inputs, headings, modals,
      bodyText: (document.body && document.body.innerText || '').slice(0, 1500),
    };
  });
}

async function main() {
  console.log('[driver] launching Bambu Connect...');
  // Install hook BEFORE the page reloads so we catch the first invokes.
  const page = await bc.getPage();
  await installInstrumentation(page);
  // Reload to trigger evaluateOnNewDocument.
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(
    () => location.hash.startsWith('#/') && (document.body?.innerText?.length || 0) > 0,
    { timeout: 15000, polling: 200 }
  ).catch(() => {});

  page.on('console', (msg) => {
    const text = msg.text();
    if (text.startsWith('__BCD__')) {
      try { record(JSON.parse(text.slice(7))); } catch {}
    }
  });
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) record({ type: 'navigated', url: frame.url() });
  });

  console.log('[driver] ready. Bambu Connect is at', page.url());

  const server = http.createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(typeof body === 'string' ? body : JSON.stringify(body, null, 2));
    };
    try {
      const url = new URL(req.url, 'http://x');
      if (req.method === 'GET' && url.pathname === '/snapshot') {
        const snap = await takeSnapshot(page);
        return send(200, snap);
      }
      if (req.method === 'GET' && url.pathname === '/log') {
        const since = Number(url.searchParams.get('since') || 0);
        return send(200, { total: events.length, since, events: events.slice(since) });
      }
      if (req.method === 'POST' && url.pathname === '/eval') {
        let body = '';
        for await (const chunk of req) body += chunk.toString('utf8');
        const result = await page.evaluate(async (code) => {
          try {
            const out = await Function('return (async () => { ' + code + ' })()')();
            return { ok: true, value: out === undefined ? null : (() => {
              try { return JSON.parse(JSON.stringify(out)); } catch { return String(out); }
            })() };
          } catch (e) { return { ok: false, error: String(e && e.message || e), stack: e?.stack?.slice(0, 1000) }; }
        }, body);
        return send(200, result);
      }
      if (req.method === 'POST' && url.pathname === '/openurl') {
        let body = '';
        for await (const chunk of req) body += chunk.toString('utf8');
        const result = await page.evaluate((u) => {
          window.electronAPI?.openUrl(u);
          return true;
        }, body.trim());
        return send(200, { ok: true, openUrl: body.trim(), result });
      }
      if (req.method === 'POST' && url.pathname === '/click') {
        // Synthetic JS .click() — fine for native <button>s, but won't fire
        // React handlers attached via onMouseDown/onPointerDown (Semi Design
        // dropdown items, AMS slot tiles, etc.). Use /realclick for those.
        const selector = url.searchParams.get('selector');
        const text = url.searchParams.get('text');
        const i = url.searchParams.get('i');
        const result = await page.evaluate((sel, txt, ix) => {
          let el = null;
          if (sel) el = document.querySelector(sel);
          else if (txt) el = Array.from(document.querySelectorAll('button, [role="button"]')).find((b) => ((b.innerText || b.textContent || '').trim() === txt));
          else if (ix !== null) {
            const buttons = Array.from(document.querySelectorAll('button, [role="button"]')).filter((b) => (b.innerText || b.textContent || '').trim());
            el = buttons[Number(ix)];
          }
          if (!el) return { ok: false, reason: 'not found' };
          el.scrollIntoView();
          el.click();
          return { ok: true, text: (el.innerText || '').trim().slice(0, 80) };
        }, selector, text, i);
        return send(200, result);
      }
      if (req.method === 'POST' && url.pathname === '/realclick') {
        // Real mouse click via CDP Input.dispatchMouseEvent — fires the full
        // pointerdown/mousedown/mouseup/click sequence at hardware-event
        // level, which React libraries actually listen for.
        // Locate via ?selector= or ?text= (matches innerText exactly).
        const selector = url.searchParams.get('selector');
        const text = url.searchParams.get('text');
        const box = await page.evaluate((sel, txt) => {
          let el = null;
          if (sel) el = document.querySelector(sel);
          else if (txt) {
            const all = Array.from(document.querySelectorAll('*'));
            el = all.find((e) => (e.innerText || '').trim() === txt && e.offsetParent !== null);
          }
          if (!el) return null;
          el.scrollIntoView({ block: 'center' });
          const r = el.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2, found: true };
        }, selector, text);
        if (!box) return send(200, { ok: false, reason: 'not found' });
        await page.mouse.click(box.x, box.y, { delay: 30 });
        return send(200, { ok: true, x: box.x, y: box.y });
      }
      if (req.method === 'POST' && url.pathname === '/shutdown') {
        send(200, { ok: true, bye: true });
        setTimeout(async () => {
          try { fs.writeFileSync(LOG_PATH, JSON.stringify({ events }, null, 2)); } catch {}
          try { await bc.shutdown(); } catch {}
          process.exit(0);
        }, 100);
        return;
      }
      return send(404, { error: 'unknown route' });
    } catch (e) {
      return send(500, { error: String(e && e.message || e), stack: e?.stack?.slice(0, 800) });
    }
  });

  server.listen(PORT, '127.0.0.1', () => {
    console.log(`[driver] HTTP control plane on http://127.0.0.1:${PORT}`);
    console.log('[driver] routes: GET /snapshot, GET /log?since=N, POST /eval, POST /openurl, POST /click?text=…, POST /shutdown');
  });

  // Flush log periodically so a crash doesn't lose everything.
  setInterval(() => {
    try { fs.writeFileSync(LOG_PATH, JSON.stringify({ events }, null, 2)); } catch {}
  }, 4000);
}

main().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});

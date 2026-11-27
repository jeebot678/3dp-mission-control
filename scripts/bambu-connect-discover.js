#!/usr/bin/env node
// Bambu Connect Discovery Harness
//
// Spawns Bambu Connect with CDP, installs an instrumentation hook on
// window.electronAPI.bridgeInvoke / bridgeEmit / onBridgeEvent, and
// snapshots the renderer DOM whenever the URL hash or the button list
// changes. Writes the whole capture to /tmp/bambu-connect-discovery-<ts>.json.
//
// Usage:
//   node scripts/bambu-connect-discover.js
//   # ... click through one send-job in the Bambu Connect window ...
//   # ctrl-c to stop
//
// Optional:
//   node scripts/bambu-connect-discover.js --file=/path/to/sliced.gcode.3mf
//     Pre-seeds the file via the bambu-connect:// URL scheme so the app
//     opens straight into the "select printer" step. Otherwise drag the
//     file into the window manually.
//
// Output: a JSON log with entries:
//   { t: ms, type: 'invoke'|'emit'|'on'|'dom', channel?, args?, result?, ... }
// Plus an array of DOM snapshots tagged with the route hash that triggered
// them. Inspect the log afterward to identify channel names, argument
// shapes, and the selectors needed to drive each step.

const fs = require('fs');
const path = require('path');
const bc = require('../bambu-connect-browser.js');

const arg = (k) => {
  const m = process.argv.find((a) => a.startsWith(`--${k}=`));
  return m ? m.slice(k.length + 3) : null;
};

const outPath = arg('out') ||
  `/tmp/bambu-connect-discovery-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
const seedFile = arg('file');

const events = [];
const startedAt = Date.now();
const t = () => Date.now() - startedAt;

function record(entry) {
  events.push({ t: t(), ...entry });
}

async function main() {
  console.log('Launching Bambu Connect with discovery hooks...');
  const page = await bc.getPage();

  // Forward everything the page logs via console.* into our event log.
  // The instrumentation hook below uses console.log with a tagged prefix
  // so we can route IPC traces cleanly.
  page.on('console', (msg) => {
    const text = msg.text();
    if (text.startsWith('__BCD__')) {
      try {
        const payload = JSON.parse(text.slice(7));
        record(payload);
      } catch {
        record({ type: 'console_raw', text });
      }
    } else if (msg.type() === 'error' || msg.type() === 'warning') {
      record({ type: 'console_' + msg.type(), text: text.slice(0, 500) });
    }
  });

  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) {
      record({ type: 'navigated', url: frame.url() });
    }
  });

  // Install the IPC hook + DOM observer. Tagged-console exfiltration is the
  // simplest way to ship live data back through CDP without setting up
  // Runtime.bindings boilerplate.
  await page.evaluateOnNewDocument(() => {
    const out = (obj) => console.log('__BCD__' + JSON.stringify(obj));

    function safeStringify(v, depth = 0) {
      if (v == null) return v;
      if (typeof v === 'function') return '[fn]';
      if (typeof v !== 'object') return v;
      if (depth > 3) return '[deep]';
      try {
        return JSON.parse(JSON.stringify(v));
      } catch {
        return '[unserializable]';
      }
    }

    const install = () => {
      if (!window.electronAPI || window.__BCD_INSTALLED__) return false;
      window.__BCD_INSTALLED__ = true;
      const api = window.electronAPI;

      // Wrap bridgeInvoke: capture channel name, args, resolved result, and error.
      const origInvoke = api.bridgeInvoke.bind(api);
      api.bridgeInvoke = function (channel, ...args) {
        const id = Math.random().toString(36).slice(2, 8);
        out({ type: 'invoke_start', id, channel, args: args.map((a) => safeStringify(a)) });
        const p = origInvoke(channel, ...args);
        Promise.resolve(p).then(
          (result) => out({ type: 'invoke_ok', id, channel, result: safeStringify(result) }),
          (err) => out({ type: 'invoke_err', id, channel, error: String(err && err.message || err) }),
        );
        return p;
      };

      // Wrap bridgeEmit: fire-and-forget channels.
      const origEmit = api.bridgeEmit.bind(api);
      api.bridgeEmit = function (channel, ...args) {
        out({ type: 'emit', channel, args: args.map((a) => safeStringify(a)) });
        return origEmit(channel, ...args);
      };

      // Wrap onBridgeEvent: capture inbound events from main process.
      const origOn = api.onBridgeEvent.bind(api);
      api.onBridgeEvent = function (handler) {
        const wrapped = (...args) => {
          out({ type: 'on_event', args: args.map((a) => safeStringify(a)).slice(0, 4) });
          return handler(...args);
        };
        return origOn(wrapped);
      };

      out({ type: 'instrumentation_installed' });
      return true;
    };

    // electronAPI is contextBridge-exposed once the renderer's preload
    // finishes; that may be slightly after our evaluateOnNewDocument runs.
    // Poll until it appears, then patch once.
    const tick = setInterval(() => {
      if (install()) clearInterval(tick);
    }, 50);

    // DOM observer: snapshot whenever URL hash changes or significant
    // structural changes happen. We rate-limit so we don't drown the log.
    let lastSnapshot = '';
    const snapshot = () => {
      const buttons = Array.from(document.querySelectorAll('button, [role="button"]'))
        .map((b) => {
          const text = (b.innerText || b.textContent || '').trim().slice(0, 80);
          const aria = b.getAttribute('aria-label') || '';
          const testid = b.getAttribute('data-testid') || '';
          return { text, aria, testid };
        })
        .filter((b) => b.text || b.aria || b.testid)
        .slice(0, 60);
      const inputs = Array.from(document.querySelectorAll('input, select, [role="combobox"], [role="listbox"]'))
        .map((i) => ({
          tag: i.tagName.toLowerCase(),
          type: i.type || '',
          name: i.name || '',
          placeholder: i.placeholder || '',
          testid: i.getAttribute('data-testid') || '',
          role: i.getAttribute('role') || '',
          value: typeof i.value === 'string' ? i.value.slice(0, 60) : '',
          text: (i.innerText || '').trim().slice(0, 80),
        }))
        .slice(0, 40);
      const headings = Array.from(document.querySelectorAll('h1, h2, h3, [class*="title"]'))
        .map((h) => (h.innerText || '').trim().slice(0, 80))
        .filter(Boolean)
        .slice(0, 20);
      const sig = JSON.stringify({ hash: location.hash, buttons, inputs, headings });
      if (sig === lastSnapshot) return;
      lastSnapshot = sig;
      out({
        type: 'dom',
        hash: location.hash,
        buttons,
        inputs,
        headings,
        bodySample: (document.body && document.body.innerText || '').slice(0, 600),
      });
    };

    // Initial + reactive snapshots
    setTimeout(snapshot, 500);
    window.addEventListener('hashchange', () => setTimeout(snapshot, 100));
    const obs = new MutationObserver(() => {
      // Debounce: coalesce bursts of mutations into one snapshot.
      clearTimeout(obs._t);
      obs._t = setTimeout(snapshot, 400);
    });
    document.addEventListener('DOMContentLoaded', () => {
      obs.observe(document.body, { childList: true, subtree: true, attributes: false });
      snapshot();
    });
    if (document.readyState !== 'loading') {
      obs.observe(document.body, { childList: true, subtree: true, attributes: false });
      snapshot();
    }
  });

  // The hook is installed on every new document. The renderer is already
  // loaded by getPage(), so trigger a reload to apply.
  console.log('Reloading renderer to apply instrumentation hooks...');
  await page.reload({ waitUntil: 'load' });

  // Wait a beat for the React app to hydrate again post-reload.
  await page.waitForFunction(
    () => location.hash.startsWith('#/') && (document.body?.innerText?.length || 0) > 0,
    { timeout: 15000, polling: 200 },
  ).catch(() => {});

  if (seedFile) {
    if (!fs.existsSync(seedFile)) {
      console.error(`File not found: ${seedFile}`);
    } else {
      const url = `bambu-connect://import-file?path=${encodeURIComponent(seedFile)}&name=${encodeURIComponent(path.basename(seedFile))}&version=1.0.0`;
      console.log('Seeding file via URL scheme:', url);
      // Use the renderer's own openUrl bridge so the import event fires
      // through the same code path the app uses for OS-level URL handling.
      await page.evaluate((u) => window.electronAPI && window.electronAPI.openUrl(u), url).catch(() => {});
    }
  }

  console.log('');
  console.log('========================================================');
  console.log('  Discovery harness is recording.');
  console.log('  → Click through ONE complete send-job in Bambu Connect.');
  console.log('  → Then press Ctrl-C here to flush the log.');
  console.log(`  → Log will be written to: ${outPath}`);
  console.log('========================================================');
  console.log('');

  // Periodic flush so we don't lose everything on crash.
  const flush = () => {
    fs.writeFileSync(outPath, JSON.stringify({ startedAt, events }, null, 2));
  };
  const flushTimer = setInterval(flush, 5000);

  // Wait for SIGINT/SIGTERM.
  await new Promise((resolve) => {
    process.on('SIGINT', resolve);
    process.on('SIGTERM', resolve);
  });

  clearInterval(flushTimer);
  flush();
  console.log(`\nWrote ${events.length} events to ${outPath}`);

  await bc.shutdown();
  process.exit(0);
}

main().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});

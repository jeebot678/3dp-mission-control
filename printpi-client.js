/**
 * PrintPi relay client.
 *
 * The PrintPi relay (192.0.2.10 / `PrintPi`) exposes the wired Brother HL
 * and Rollo printers as HTTP endpoints anyone on the LAN/tailnet can POST to.
 *
 * !!! API DETAILS PENDING !!!
 * The exact relay route paths and headers were not available at the time of
 * writing this module. The defaults below assume the simplest plausible API:
 *   POST http://PrintPi/print/brother  (or /print/rollo)
 *   Content-Type: application/pdf
 *   <PDF bytes as raw body>
 *
 * If the actual relay differs, override via either:
 *   - PRINTPI_URL env var for the base URL
 *   - data/printpi.json with shape:
 *     {
 *       "baseUrl": "http://PrintPi:PORT",
 *       "brother": { "local": { "queue": "Brother", "server": "192.0.2.10" },
 *                    "path": "/print/brother", "method": "POST",
 *                    "contentType": "application/pdf", "headers": {...} },
 *       "rollo":   { "local": { "queue": "Rollo", "server": "192.0.2.10" },
 *                    "path": "/print/rollo",   ... }
 *     }
 *
 * Direct CUPS printing — when `local.queue` is set on a printer entry AND
 * the queue exists on the targeted CUPS server (`local.server` if set, else
 * localhost), the PDF is piped to `lp -d <queue>` directly and the relay
 * HTTP POST is skipped. Use `local.server: "<host>"` when CUPS lives on a
 * different machine than mission control (e.g. printers wired to PrintPi:
 * mission control runs on this Mac but the queues are on PrintPi's CUPS).
 * If the queue isn't reachable, we fall through to the HTTP relay so the
 * same config works regardless of where it's deployed.
 *
 * For multipart-style uploads or non-trivial envelopes, this module will need
 * to grow — keep that change isolated here.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const DATA_DIR = process.env.PRINTGEEK_DATA_DIR || path.join(__dirname, 'data');
const CONFIG_FILE = path.join(DATA_DIR, 'printpi.json');

const DEFAULT_CONFIG = {
  baseUrl: process.env.PRINTPI_URL || 'http://PrintPi',
  brother: { path: '/print/brother', method: 'POST', contentType: 'application/pdf' },
  rollo:   { path: '/print/rollo',   method: 'POST', contentType: 'application/pdf' },
};

let logFn = (...a) => console.log('[printpi-client]', ...a);
function setLogger(fn) { if (typeof fn === 'function') logFn = fn; }

function loadConfig() {
  let fileCfg = {};
  try {
    fileCfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch {
    // Optional file — defaults are fine.
  }
  return {
    ...DEFAULT_CONFIG,
    ...fileCfg,
    brother: { ...DEFAULT_CONFIG.brother, ...(fileCfg.brother || {}) },
    rollo:   { ...DEFAULT_CONFIG.rollo,   ...(fileCfg.rollo   || {}) },
  };
}

function postBuffer(targetUrl, buffer, route) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const opts = {
      hostname: u.hostname,
      port: u.port || 80,
      path: u.pathname + (u.search || ''),
      method: route.method || 'POST',
      headers: {
        'Content-Type': route.contentType || 'application/pdf',
        'Content-Length': buffer.length,
        ...(route.headers || {}),
      },
      timeout: 30000,
    };
    const target = `${opts.hostname}:${opts.port}${opts.path}`;
    const req = http.request(opts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve({ statusCode: res.statusCode, body });
        } else {
          reject(new Error(`PrintPi ${res.statusCode} from ${target}: ${body.slice(0, 200)}`));
        }
      });
    });
    // Surface socket-level failures with the underlying code (ECONNREFUSED,
    // EHOSTUNREACH, ENOTFOUND, etc.) — Node's bare error objects sometimes
    // come through with an empty message, which makes 500s opaque upstream.
    req.on('error', (err) => {
      const code = err && err.code ? `[${err.code}] ` : '';
      reject(new Error(`PrintPi POST ${target} failed: ${code}${err.message || 'no message'}`));
    });
    req.on('timeout', () => req.destroy(new Error(`PrintPi POST ${target} timed out`)));
    req.write(buffer);
    req.end();
  });
}

// Build the env for spawned lp/lpstat. CUPS_SERVER, when set, redirects the
// CUPS client to a remote server — this is what lets us print to the Pi's
// CUPS from this Mac without standing up a separate relay process.
function cupsEnv(server) {
  if (!server) return process.env;
  return { ...process.env, CUPS_SERVER: server };
}

// Returns true if a CUPS queue with this exact name is installed on the
// targeted server (localhost when `server` is omitted).  Uses `lpstat -p
// <queue>` because it exits 0 only when the queue exists; the generic
// `lpstat -p` listing is harder to parse robustly. Resolves false on any
// spawn error (e.g. lpstat not installed) so callers can fall through to
// the relay without a hard failure.
function localQueueExists(queue, server) {
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn('lpstat', ['-p', queue], {
        stdio: ['ignore', 'ignore', 'ignore'],
        env: cupsEnv(server),
      });
    } catch {
      return resolve(false);
    }
    proc.on('error', () => resolve(false));
    proc.on('close', (code) => resolve(code === 0));
  });
}

// Pipe the PDF buffer to `lp -d <queue>` against the targeted CUPS server.
// Resolves with `{ via, cupsJobId, queue, server, output }` on success — the
// job id is parsed from lp's stdout so the print-queue can verify completion
// later via lpstat. Rejects with stderr on non-zero exit.
//
// `lpOptions` is the array passed after `-d <queue>`. Brother packing slips
// need `-o media=Letter`; the Rollo's 4x6 thermal queue must NOT get a
// media override or CUPS will rescale into garbage. Defaults to Letter for
// backward compat — set `lpOptions: []` in printpi.json to suppress.
//
// `title`, when provided, is passed via `-t` so jobs show up with a
// meaningful name in operator tools. We do NOT rely on it for dedup
// because lpstat on this CUPS doesn't expose the title attribute.
function printLocal(queue, server, buffer, lpOptions, title) {
  return new Promise((resolve, reject) => {
    const args = ['-d', queue];
    if (title) args.push('-t', title);
    args.push(...lpOptions);
    let proc;
    try {
      proc = spawn('lp', args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: cupsEnv(server),
      });
    } catch (e) {
      return reject(new Error(`lp spawn failed: ${e.message}`));
    }
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    proc.on('error', (e) => reject(new Error(`lp error: ${e.message}`)));
    proc.on('close', (code) => {
      if (code === 0) {
        const out = stdout.trim();
        // lp prints e.g. "request id is Brother-42 (1 file(s))" on success.
        const m = out.match(/request id is (\S+)/);
        const cupsJobId = m ? m[1] : null;
        resolve({ via: 'cups', queue, server: server || 'localhost', cupsJobId, output: out });
      } else {
        reject(new Error(`lp -d ${queue}${server ? ` (CUPS_SERVER=${server})` : ''} exited ${code}: ${(stderr || stdout).trim() || 'no output'}`));
      }
    });
    proc.stdin.on('error', (e) => reject(new Error(`lp stdin error: ${e.message}`)));
    proc.stdin.end(buffer);
  });
}

// Run a command and capture stdout. Used by getCupsJobState / listRecentCupsJobs
// — `lpstat` on this version of CUPS produces all output on stdout, even when
// it returns non-zero. We resolve with whatever we got plus the exit code so
// callers can distinguish "queue is empty" from "lpstat blew up."
function runCmd(cmd, args, env) {
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env: env || process.env });
    } catch (e) {
      return resolve({ code: -1, stdout: '', stderr: e.message });
    }
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    proc.on('error', (e) => resolve({ code: -1, stdout, stderr: stderr || e.message }));
    proc.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function resolveLocalRoute(printer) {
  const cfg = loadConfig();
  const route = cfg[printer];
  if (!route || !route.local || !route.local.queue) return null;
  return { queue: route.local.queue, server: route.local.server || null };
}

// Look up the state of a specific CUPS job. Returns one of:
//   { state: 'active',    alert: null }   — pending/processing/held in CUPS
//   { state: 'completed', alert: <str> }  — terminal: alert tells you whether
//                                           it succeeded, was canceled, etc.
//   { state: 'unknown',   alert: null }   — CUPS doesn't know this id (rolled
//                                           out of history, or never existed)
//
// `alert` is the CUPS `Alerts:` string from lpstat (e.g.
// `job-completed-successfully`, `job-canceled-by-user`, `job-aborted-by-system`).
async function getCupsJobState(printer, cupsJobId) {
  const route = resolveLocalRoute(printer);
  if (!route || !cupsJobId) return { state: 'unknown', alert: null };
  const env = cupsEnv(route.server);

  const active = await runCmd('lpstat', ['-W', 'not-completed', '-o', route.queue], env);
  // lpstat lists jobs as "<jobid>  <user>  <size>  <date>" — match the id at
  // the start of any line so we don't false-positive on substrings.
  const idLine = new RegExp(`(?:^|\\n)${escapeRegex(cupsJobId)}\\s`);
  if (idLine.test(active.stdout)) return { state: 'active', alert: null };

  const completed = await runCmd('lpstat', ['-W', 'completed', '-l', '-o', route.queue], env);
  const idx = completed.stdout.search(idLine);
  if (idx >= 0) {
    // Block is `<jobid> ...\n\tStatus: ...\n\tAlerts: <alert>\n\tqueued for ...`
    // — slice out a window and pull the Alerts line.
    const slice = completed.stdout.slice(idx, idx + 800);
    const am = slice.match(/Alerts:\s*([^\n]+)/);
    return { state: 'completed', alert: am ? am[1].trim() : null };
  }
  return { state: 'unknown', alert: null };
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// List recent CUPS jobs on a printer's queue, returning [{ cupsJobId, ts }]
// sorted oldest → newest. Used by the print-queue's crash-recovery heuristic
// to match a stranded `state=submitting` manifest entry against a job that
// actually made it to CUPS just before we crashed.
async function listRecentCupsJobs(printer) {
  const route = resolveLocalRoute(printer);
  if (!route) return [];
  const env = cupsEnv(route.server);
  const r = await runCmd('lpstat', ['-W', 'all', '-o', route.queue], env);
  const out = [];
  for (const line of r.stdout.split('\n')) {
    // Format: "<jobid>  <user>  <size>  <date string up to end of line>"
    const m = line.match(/^(\S+)\s+\S+\s+\d+\s+(.+?)\s*$/);
    if (!m) continue;
    const ts = Date.parse(m[2]);
    if (Number.isNaN(ts)) continue;
    out.push({ cupsJobId: m[1], ts });
  }
  return out.sort((a, b) => a.ts - b.ts);
}

async function printPdf(printer, pdfBuffer, options = {}) {
  if (!Buffer.isBuffer(pdfBuffer)) throw new Error('printPdf requires a Buffer');
  const cfg = loadConfig();
  const route = cfg[printer];
  if (!route) {
    const known = Object.keys(cfg).filter(k => k !== 'baseUrl').join(', ');
    throw new Error(`Unknown PrintPi printer: ${printer}. Known: ${known}`);
  }

  // Direct path: configured CUPS queue exists on the targeted server →
  // bypass the relay entirely. `local.server` is the CUPS host (PrintPi for
  // queues physically attached there); omit it to target localhost. Falls
  // through to HTTP if the queue isn't reachable, so the same config works
  // anywhere.
  const localQueue = route.local && route.local.queue;
  const localServer = route.local && route.local.server;
  const lpOptions = Array.isArray(route.lpOptions) ? route.lpOptions : ['-o', 'media=Letter'];
  const title = options && options.title;
  if (localQueue && await localQueueExists(localQueue, localServer)) {
    logFn(`lp -d ${localQueue}${localServer ? ` @${localServer}` : ''}${title ? ` -t ${title}` : ''} (${pdfBuffer.length} bytes)`);
    return printLocal(localQueue, localServer, pdfBuffer, lpOptions, title);
  }
  if (localQueue) {
    logFn(`CUPS queue '${localQueue}'${localServer ? ` on ${localServer}` : ''} not reachable; using PrintPi relay`);
  }

  const url = String(cfg.baseUrl || '').replace(/\/$/, '') + route.path;
  logFn(`POST ${url} (${pdfBuffer.length} bytes)`);
  // HTTP relay path doesn't expose a CUPS job id; print-queue treats
  // cupsJobId === null as "fire-and-forget, can't verify completion."
  const r = await postBuffer(url, pdfBuffer, route);
  return { via: 'http', cupsJobId: null, ...r };
}

module.exports = {
  printPdf,
  loadConfig,
  setLogger,
  localQueueExists,
  getCupsJobState,
  listRecentCupsJobs,
};

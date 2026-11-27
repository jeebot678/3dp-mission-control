#!/usr/bin/env node
//
// Bambu Connect helper — runs as a per-user LaunchAgent.
//
// Lives in the active user's session (the signed-in user) so that:
//   - Bambu Connect runs with the user's UID, GUI bootstrap, Keychain,
//     and TCC permissions (the daemon's root context lacks all of these).
//   - The Electron user-data-dir resolves to
//     ~/Library/Application Support/Bambu Connect (the one
//     the operator is logged into via the Dock app), not /var/root.
//   - macOS LaunchServices can route bambu-connect:// URL events back to
//     this instance because it's a normal user-session process.
//
// The helper spawns Bambu Connect with --remote-debugging-pipe and owns
// the stdio FDs that carry the CDP protocol. It bridges that pipe to a
// Unix socket at /tmp/bambu-connect.sock so the root LaunchDaemon
// (com.printgeek.missioncontrol) can connect and drive BC over CDP
// without having to spawn BC itself.
//
// Lifecycle:
//   - Started by launchctl (LaunchAgent on user login).
//   - Spawns BC immediately on start, restarts BC if it exits unexpectedly
//     (5s backoff, then up to 60s).
//   - Accepts ONE active socket connection at a time (the daemon).
//     Concurrent connections are refused — only one CDP client can
//     reasonably drive the renderer.
//   - If BC dies while the daemon is connected, the daemon's socket
//     closes; the daemon's bambu-connect-browser.js will see a closed
//     transport and reconnect on next call.
//
// Logging: lines go to stderr; launchd routes that to
//   ~/Library/Logs/bambu-connect-helper.log via the plist's
//   StandardErrorPath setting.

'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn, execSync } = require('child_process');

const BIN = '/Applications/Bambu Connect.app/Contents/MacOS/Bambu Connect';
const SOCKET_PATH = '/tmp/bambu-connect.sock';
// The daemon runs as root, so it can connect regardless of socket perms;
// but we still chmod 0660 so non-root other users can't poke at it.
const SOCKET_MODE = 0o660;

const log = (...args) => {
  const ts = new Date().toISOString();
  console.error(`[${ts}] [helper]`, ...args);
};

// ---- Bambu Connect process management ---------------------------------

let bc = null;            // child_process for Bambu Connect
let restartTimer = null;
let restartBackoffMs = 1000;
const MAX_BACKOFF_MS = 60_000;
let activeConn = null;    // the single connected daemon socket

function killExistingBC() {
  // Don't try to kill BC instances we didn't spawn — they may be a
  // user-opened Dock instance. Just log them; Electron will refuse our
  // own spawn against a locked user-data-dir, which surfaces as a clear
  // exit code we can handle.
  try {
    const out = execSync('pgrep -fl "MacOS/Bambu Connect"', { encoding: 'utf8' });
    if (out.trim()) log('pre-existing BC processes (not killed):\n' + out.trim());
  } catch { /* none */ }
}

function spawnBC() {
  if (bc) return;  // already running
  // Chromium throttling switches: when the Mac mini's display sleeps,
  // AppKit fires NSWindowDidChangeOcclusionStateNotification for BC's
  // BrowserWindow and Chromium pauses RAF, throttles setTimeout to ~1Hz,
  // and deprioritizes the renderer. CDP clicks still get delivered, but
  // React's state-update → re-render pipeline runs on those throttled
  // timers, so the DOM doesn't reflect the click until someone wakes the
  // display (e.g. opens Screen Sharing). These three flags keep the
  // renderer fully active regardless of window-visibility / occlusion
  // state so send jobs complete without needing the display awake.
  const args = [
    '--remote-debugging-pipe',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling',
  ];
  log('spawning', BIN, args.join(' '));
  bc = spawn(BIN, args, {
    stdio: ['ignore', 'inherit', 'pipe', 'pipe', 'pipe'],
    detached: false,
  });
  bc.on('error', (e) => log('spawn error:', e.message));
  bc.on('exit', (code, signal) => {
    log(`BC exited code=${code} signal=${signal}`);
    bc = null;
    // Tear down any active socket connection so the daemon reconnects fresh.
    if (activeConn) {
      try { activeConn.end(); } catch {}
      activeConn = null;
    }
    scheduleRestart();
  });
  // Drain stderr (BC is noisy with Chromium messages); keep last bit for diagnostics.
  let stderrTail = '';
  bc.stdio[2].on('data', (c) => {
    const s = c.toString('utf8');
    stderrTail = (stderrTail + s).slice(-4000);
    // Surface errors only — skip routine GPU/keychain noise.
    for (const line of s.split('\n')) {
      if (!line) continue;
      if (/keychain_password|gpu_process_host|network_service_instance|MallocNanoZone/.test(line)) continue;
      if (/error|fail|denied|crash/i.test(line)) log('bc-stderr:', line.slice(0, 300));
    }
  });
  // Successful spawn → reset backoff.
  restartBackoffMs = 1000;
  log('BC spawned, pid=' + bc.pid);
}

function scheduleRestart() {
  if (restartTimer) return;
  restartTimer = setTimeout(() => {
    restartTimer = null;
    restartBackoffMs = Math.min(restartBackoffMs * 2, MAX_BACKOFF_MS);
    spawnBC();
  }, restartBackoffMs);
  log(`scheduled BC restart in ${restartBackoffMs}ms`);
}

// ---- Unix socket: CDP pipe bridge -------------------------------------

function startSocketServer() {
  try { fs.unlinkSync(SOCKET_PATH); } catch { /* stale or missing */ }

  const server = net.createServer((conn) => {
    if (activeConn) {
      log('refusing second concurrent connection');
      conn.end();
      return;
    }
    if (!bc) {
      log('client connected but BC is not running; refusing');
      conn.end();
      return;
    }
    log('daemon connected');
    activeConn = conn;

    const writePipe = bc.stdio[3];   // we write CDP to BC
    const readPipe  = bc.stdio[4];   // BC writes CDP to us

    // Forward bytes daemon → BC.
    const onClientData = (chunk) => {
      if (writePipe && writePipe.writable) writePipe.write(chunk);
    };
    conn.on('data', onClientData);

    // Forward bytes BC → daemon.
    const onBcData = (chunk) => {
      if (conn.writable) conn.write(chunk);
    };
    readPipe.on('data', onBcData);

    // Cleanup + force a BC restart. The CDP-over-pipe protocol is built
    // for a single session per browser lifetime: BC's main process keeps
    // per-connection target state, and its FD-4 buffer accumulates output
    // that the OLD client didn't drain. If we let BC live across daemon
    // reconnects, the next client gets a flood of stale CDP messages and
    // its handshake fails ("renderer target did not appear").
    //
    // Killing BC on disconnect guarantees the next daemon gets a fresh
    // CDP server. The existing bc.on('exit') handler will respawn BC
    // (1s backoff), so the next sendPrintJob → getPage call will see a
    // healthy renderer after ~3-5s.
    //
    // Trade-off: brief cold-start cost after each disconnect. Acceptable
    // because the daemon's singleton keeps the connection alive across
    // sends — disconnects should only happen on daemon restart, helper
    // restart, or transient socket errors.
    const cleanup = (why) => {
      if (activeConn !== conn) return;
      log('daemon disconnected:', why, '- recycling BC for clean reconnect state');
      activeConn = null;
      conn.off('data', onClientData);
      readPipe.off('data', onBcData);
      if (bc) {
        try { bc.kill('SIGTERM'); } catch {}
      }
    };
    conn.on('close', () => cleanup('close'));
    conn.on('error', (e) => cleanup('error: ' + e.message));
  });

  server.on('error', (e) => log('socket server error:', e.message));
  server.listen(SOCKET_PATH, () => {
    try { fs.chmodSync(SOCKET_PATH, SOCKET_MODE); } catch {}
    log('listening on', SOCKET_PATH);
  });
  return server;
}

// ---- Boot -------------------------------------------------------------

function main() {
  log('starting; uid=' + process.getuid() + ' home=' + (process.env.HOME || '<unset>'));
  killExistingBC();
  spawnBC();
  startSocketServer();

  // Clean shutdown on launchd-sent signals.
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.on(sig, () => {
      log(`received ${sig}, shutting down`);
      if (activeConn) try { activeConn.end(); } catch {}
      if (bc) try { bc.kill('SIGTERM'); } catch {}
      try { fs.unlinkSync(SOCKET_PATH); } catch {}
      setTimeout(() => process.exit(0), 500);
    });
  }
}

main();

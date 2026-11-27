/**
 * Thin wrapper around the venmo_send.py helper.
 *
 * The actual API call lives in Python (the unofficial venmo-api library is
 * Python-only). This module just owns the subprocess spawn + stdout JSON
 * parse so the server route handler stays narrow.
 *
 * Returns { ok: true, venmo_target_user_id } on success, or
 *         { ok: false, error: '...' } on any failure. Never throws — the
 * caller is the /api/payouts/send route, which wants a structured error to
 * forward to the client.
 */

const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');

const PYTHON = path.join(__dirname, '.venv', 'bin', 'python3');
const SCRIPT = path.join(__dirname, 'venmo_send.py');

// Send + Venmo's API + 2FA recovery flows can occasionally take a while.
// 30s leaves plenty of room without hanging an HTTPS request forever.
const TIMEOUT_MS = 30 * 1000;

function sendVenmoPayment({ handle, amountCents, note }) {
  return new Promise((resolve) => {
    if (!fs.existsSync(PYTHON)) {
      resolve({ ok: false, error: 'Python venv missing — run: python3 -m venv .venv && .venv/bin/pip install venmo-api' });
      return;
    }
    if (!fs.existsSync(SCRIPT)) {
      resolve({ ok: false, error: 'venmo_send.py missing from project root' });
      return;
    }

    execFile(
      PYTHON,
      [SCRIPT, String(handle), String(amountCents), String(note || '')],
      { timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        // The Python helper always prints a JSON envelope on its single line
        // of stdout, even on failure (and exits non-zero). Prefer that over
        // err/stderr so the operator gets the structured reason.
        const raw = (stdout || '').trim();
        if (raw) {
          try {
            const parsed = JSON.parse(raw);
            resolve(parsed);
            return;
          } catch {
            // fall through to err/stderr
          }
        }
        const reason = (stderr || '').trim() || (err && err.message) || 'venmo helper produced no output';
        resolve({ ok: false, error: reason });
      }
    );
  });
}

module.exports = { sendVenmoPayment };

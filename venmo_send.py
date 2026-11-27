#!/usr/bin/env python3
"""Send a Venmo P2P payment via the unofficial venmo-api library.

Invoked by Node (POST /api/payouts/send). Reads the access token from
data/tokens.json — written there by scripts/auth-venmo.js after the operator
completes the one-time interactive 2FA login.

Usage:
  venmo_send.py <handle> <amount_cents> <note>

Stdout: a single JSON object — { "ok": bool, "venmo_target_user_id"?: str,
                                  "error"?: str }
Exit code: 0 on success, non-zero on any failure (Node distinguishes between
"didn't run" and "ran but failed" via the JSON envelope).
"""

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
TOKENS_FILE = ROOT / 'data' / 'tokens.json'


def fail(msg, code=2):
    print(json.dumps({"ok": False, "error": msg}))
    sys.exit(code)


def main():
    if len(sys.argv) < 4:
        fail("usage: venmo_send.py <handle> <amount_cents> <note>", 1)

    handle = sys.argv[1].lstrip('@').strip()
    try:
        amount_cents = int(sys.argv[2])
    except ValueError:
        fail("amount_cents must be an integer", 1)
    note = sys.argv[3]

    if not handle:
        fail("recipient handle is empty", 1)
    if amount_cents <= 0:
        fail("amount must be > 0", 1)
    # Hard cap to keep a typo from sending the entire balance. Lift in code
    # if a legitimate single payment ever needs to exceed this.
    if amount_cents > 500000:
        fail("amount exceeds $5,000 single-payment cap", 1)

    try:
        tokens = json.loads(TOKENS_FILE.read_text())
    except FileNotFoundError:
        fail(f"tokens file missing at {TOKENS_FILE}", 2)
    except json.JSONDecodeError as e:
        fail(f"tokens.json is not valid JSON: {e}", 2)

    venmo_section = tokens.get('venmo') or {}
    access_token = venmo_section.get('accessToken')
    if not access_token:
        fail("no venmo access token — run scripts/auth-venmo.js", 2)
    # Optional — when set, payments draw from this funding source (e.g. the
    # bank account ending in a chosen last-4). When None, Venmo picks (usually
    # the balance). Configure via: node scripts/venmo-funding.js
    funding_source_id = venmo_section.get('fundingSourceId') or None

    try:
        from venmo_api import Client, PaymentPrivacy
    except ImportError:
        fail("venmo-api not installed: .venv/bin/pip install venmo-api", 2)

    try:
        client = Client(access_token=access_token)
        target = client.user.get_user_by_username(handle)
        if not target:
            fail(f"venmo user @{handle} not found")
        sent = client.payment.send_money(
            amount=amount_cents / 100.0,
            note=note or '',
            target_user_id=target.id,
            funding_source_id=funding_source_id,
            privacy_setting=PaymentPrivacy.PRIVATE,
        )
        if not sent:
            fail("send_money returned False")
        print(json.dumps({"ok": True, "venmo_target_user_id": str(target.id)}))
    except SystemExit:
        raise
    except Exception as e:
        fail(f"{type(e).__name__}: {e}")


if __name__ == '__main__':
    main()

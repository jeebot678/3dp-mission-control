/**
 * New-employee onboarding orchestration.
 *
 * Two side effects after a user is created via POST /api/users:
 *   1. Email the new user (Resend) with their temp password + setup steps.
 *   2. Invite their email to our Tailscale tailnet so they can reach the host.
 *
 * Both are best-effort — the user record is the source of truth, so a Resend
 * outage or a missing Tailscale key never rolls back the creation. Failures
 * come back as `warnings[]` so the admin UI can surface what didn't ship.
 */
const crypto = require('crypto');
const emailer = require('./emailer');
const tailscale = require('./tailscale');

// Hardcoded Tailscale Serve URL of the daemon host. Tailscale terminates
// HTTPS on 443 with a real Let's Encrypt cert and proxies to local :3001.
// Tailnet-only by design — only Tailscale members can resolve/reach it.
const SERVER_URL = process.env.PUBLIC_BASE_URL || 'http://localhost:3001';

// 8 random alphanumeric chars from a curated alphabet — visually-ambiguous
// characters (0/O, 1/l/I) are excluded so the password is easier to copy
// from the welcome email by hand. ~56^8 ≈ 9.7e13 combinations.
const TEMP_PASSWORD_ALPHABET =
  'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generatePassword() {
  let out = '';
  while (out.length < 8) {
    out += TEMP_PASSWORD_ALPHABET[crypto.randomInt(0, TEMP_PASSWORD_ALPHABET.length)];
  }
  return out;
}

function renderEmail({ email, password, displayName }) {
  const greeting = displayName ? `Hi ${displayName},` : 'Hi,';
  const html = `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#222;line-height:1.5;max-width:560px;">
  <p>${greeting}</p>
  <p>Welcome to Mission Control. Here's how to get set up.</p>

  <h3 style="margin-top:24px;">1. Join our Tailscale network</h3>
  <p>You'll receive a separate invitation email from Tailscale. Click the link in that email to join, then install the Tailscale app from <a href="https://tailscale.com/download">tailscale.com/download</a> and sign in with this same email address.</p>

  <h3 style="margin-top:24px;">2. Open Mission Control</h3>
  <p>Once Tailscale is connected, visit <a href="${SERVER_URL}">${SERVER_URL}</a> in your browser.</p>

  <h3 style="margin-top:24px;">3. Sign in and finish setup</h3>
  <p>Sign in with your email address and the temporary password below. Right after, you'll be asked to pick your own username and password — those become your permanent credentials.</p>
  <table style="border-collapse:collapse;margin-top:8px;">
    <tr><td style="padding:4px 16px 4px 0;color:#555;">Email</td><td style="font-family:ui-monospace,Menlo,monospace;font-weight:600;">${email}</td></tr>
    <tr><td style="padding:4px 16px 4px 0;color:#555;">Temporary password</td><td style="font-family:ui-monospace,Menlo,monospace;font-weight:600;">${password}</td></tr>
  </table>

  <p style="margin-top:24px;color:#888;font-size:12px;">If you weren't expecting this email, you can ignore it — without the Tailscale invite the link won't work anyway.</p>
</div>`;
  const text = [
    greeting, '',
    'Welcome to Mission Control. Here\'s how to get set up.',
    '',
    '1. Join our Tailscale network.',
    '   You\'ll receive a separate invitation email from Tailscale. Click the',
    '   link to join, then install the app from https://tailscale.com/download',
    '   and sign in with this same email address.',
    '',
    `2. Open Mission Control: ${SERVER_URL}`,
    '',
    '3. Sign in with the temporary credentials:',
    `     Email: ${email}`,
    `     Temporary password: ${password}`,
    '',
    'Right after sign-in you\'ll be asked to pick your own username and',
    'password — those become your permanent credentials.',
  ].join('\n');
  return { html, text };
}

async function runOnboarding({ email, displayName, password }) {
  const warnings = [];
  let emailSent = false;
  let tailscaleInvited = false;

  if (emailer.isConfigured()) {
    try {
      const { html, text } = renderEmail({ email, password, displayName });
      await emailer.send({
        to: email,
        subject: 'Welcome to Mission Control',
        html,
        text,
      });
      emailSent = true;
    } catch (e) {
      warnings.push('Email: ' + e.message);
    }
  } else {
    warnings.push('Email skipped — RESEND_API_KEY is not set.');
  }

  if (tailscale.isConfigured()) {
    try {
      await tailscale.inviteUser(email);
      tailscaleInvited = true;
    } catch (e) {
      warnings.push('Tailscale: ' + e.message);
    }
  } else {
    warnings.push('Tailscale invite skipped — credentials not configured in data/tokens.json.');
  }

  return { emailSent, tailscaleInvited, warnings };
}

module.exports = { runOnboarding, generatePassword };

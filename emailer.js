/**
 * Resend email client.
 *
 * Zero-dep: talks to the Resend REST API directly via `fetch` (Node 18+).
 * Matches the same auth / from-address convention used by the Medusa backend:
 *   RESEND_API_KEY              — API secret, starts with "re_…"
 *   MC_EMAIL_FROM  (optional)   — override default From address
 *
 * Usage:
 *   const emailer = require('./emailer');
 *   await emailer.send({
 *     to: 'user@example.com',
 *     subject: 'Welcome to Mission Control',
 *     html: '<p>...</p>',
 *   });
 *
 * If RESEND_API_KEY is not set, send() throws. Callers that want to degrade
 * gracefully should check `emailer.isConfigured()` first.
 *
 * Deliberately thin: no retry, no template engine, no queueing. When the
 * first real use case lands we can add whichever of those are actually
 * needed instead of guessing up front.
 */

const DEFAULT_FROM = '';
const RESEND_URL = 'https://api.resend.com/emails';

function isConfigured() {
  return !!(process.env.RESEND_API_KEY && process.env.MC_EMAIL_FROM);
}

function getApiKey() {
  const key = process.env.RESEND_API_KEY;
  if (!key) {
    throw new Error('RESEND_API_KEY is not set. Add it to .env and restart the daemon.');
  }
  return key;
}

/**
 * Send an email.
 *   to       — string or string[]
 *   subject  — required
 *   html     — required (Resend also accepts `text`; add here if needed)
 *   from     — optional override; defaults to MC_EMAIL_FROM or DEFAULT_FROM
 *   replyTo  — optional
 * Returns { id } on success (Resend's message id). Throws on HTTP error.
 */
async function send({ to, subject, html, text, from, replyTo }) {
  if (!to) throw new Error('emailer.send: `to` is required');
  if (!subject) throw new Error('emailer.send: `subject` is required');
  if (!html && !text) throw new Error('emailer.send: `html` or `text` is required');

  if (!(from || process.env.MC_EMAIL_FROM)) throw new Error('Set MC_EMAIL_FROM to a verified sender before sending email.');
  const payload = {
    from: from || process.env.MC_EMAIL_FROM || DEFAULT_FROM,
    to: Array.isArray(to) ? to : [to],
    subject,
  };
  if (html) payload.html = html;
  if (text) payload.text = text;
  if (replyTo) payload.reply_to = replyTo;

  const res = await fetch(RESEND_URL, {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + getApiKey(),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Resend send failed: ${res.status} ${res.statusText} ${body}`);
  }
  return res.json();
}

module.exports = { send, isConfigured };

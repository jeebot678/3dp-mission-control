/**
 * Tailscale admin API client.
 *
 * Currently exposes one operation: invite a user to the tailnet by email.
 * Tailscale itself sends the magic-link email; once the invitee accepts it
 * they show up as a member of the tailnet and can reach this host.
 *
 * Credentials live in data/tokens.json under `tailscale: { apiKey, tailnet }`.
 * Tailnet may be omitted to use the API key's default tailnet (Tailscale
 * accepts the literal string `-` as the "default tailnet" placeholder).
 *
 * Zero deps — uses fetch (Node 18+).
 */
const tokenManager = require('./token-manager');

const TAILSCALE_API = 'https://api.tailscale.com/api/v2';

function isConfigured() {
  try { tokenManager.getTailscaleCredentials(); return true; } catch { return false; }
}

async function inviteUser(email, { role = 'member' } = {}) {
  const { apiKey, tailnet } = tokenManager.getTailscaleCredentials();
  const tailnetId = encodeURIComponent(tailnet);
  const res = await fetch(`${TAILSCALE_API}/tailnet/${tailnetId}/user-invites`, {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + apiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify([{ role, email }]),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Tailscale invite failed: ${res.status} ${res.statusText} ${body}`);
  }
  return res.json();
}

module.exports = { isConfigured, inviteUser };

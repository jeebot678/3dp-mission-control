/* First-login account-setup page.
   The new user signs in with their email + temp password (delivered via the
   welcome email), lands here, and picks a permanent username + password in
   one shot. Submits to PATCH /api/auth/me which — when must_change_password
   is set — accepts both fields and skips the current-password re-auth. */
(function () {
  const $ = (id) => document.getElementById(id);
  const form = $('change-form');
  const greetingEl = $('greeting');
  const usernameEl = $('username');
  const new1El = $('new1');
  const new2El = $('new2');
  const submitBtn = $('submit-btn');
  const errorEl = $('error');
  const signoutBtn = $('signout-btn');

  // Mirror the server-side regex so we fail fast in the form.
  const USERNAME_RE = /^[a-z0-9][a-z0-9_.-]{2,31}$/;

  // Greet by display name. Doubles as a guard: if the session is gone, bounce
  // to login instead of letting the user fight a form that's going to 401.
  // And if must_change_password is already false, send them on — they shouldn't
  // be re-running setup.
  fetch('/api/auth/me').then(async (r) => {
    if (r.status === 401) { window.location.replace('/login.html'); return; }
    if (!r.ok) return;
    const data = await r.json().catch(() => ({}));
    const u = data.user || {};
    const name = u.display_name || u.username;
    if (name) greetingEl.textContent = 'Hi ' + name + '.';
    if (u && u.must_change_password === false) {
      window.location.replace(data.landing_url || '/');
    }
  }).catch(() => {});

  signoutBtn.addEventListener('click', async () => {
    try {
      await fetch('/api/auth/logout', { method: 'POST' });
    } catch {}
    window.location.replace('/login.html');
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errorEl.textContent = '';
    const username = usernameEl.value.trim().toLowerCase();
    const next = new1El.value;
    const confirm = new2El.value;
    if (!username) {
      errorEl.textContent = 'Pick a username.';
      return;
    }
    if (!USERNAME_RE.test(username)) {
      errorEl.textContent = 'Username must be 3–32 chars: lowercase letters, digits, dot, dash, underscore.';
      return;
    }
    if (next.length < 8) {
      errorEl.textContent = 'Password must be at least 8 characters.';
      return;
    }
    if (next !== confirm) {
      errorEl.textContent = 'Passwords don\'t match.';
      return;
    }
    submitBtn.disabled = true;
    submitBtn.textContent = 'Saving…';
    try {
      const r = await fetch('/api/auth/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, new_password: next }),
      });
      if (!r.ok) {
        const body = await r.json().catch(() => ({}));
        throw new Error(body.error || ('HTTP ' + r.status));
      }
      // Re-fetch /api/auth/me so the server tells us where to land now that
      // the gate has cleared.
      const me = await fetch('/api/auth/me').then((x) => x.json()).catch(() => ({}));
      window.location.replace(me.landing_url || '/');
    } catch (err) {
      errorEl.textContent = err.message;
      submitBtn.disabled = false;
      submitBtn.textContent = 'Finish setup';
      usernameEl.select();
    }
  });
})();

(function () {
  const form = document.getElementById('login-form');
  const errorEl = document.getElementById('error');
  const submitBtn = document.getElementById('submit-btn');
  const usernameEl = document.getElementById('username');
  const passwordEl = document.getElementById('password');
  const passwordToggle = document.getElementById('password-toggle');
  const eyeShow = document.getElementById('eye-show');
  const eyeHide = document.getElementById('eye-hide');

  // Visibility toggle — flips the input type and swaps which eye SVG is visible.
  passwordToggle.addEventListener('click', () => {
    const showing = passwordEl.type === 'text';
    passwordEl.type = showing ? 'password' : 'text';
    passwordToggle.setAttribute('aria-pressed', String(!showing));
    passwordToggle.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
    eyeShow.style.display = showing ? '' : 'none';
    eyeHide.style.display = showing ? 'none' : '';
  });

  // If the URL has ?next=<same-origin path>, return it — otherwise null.
  // The caller combines this with a server-provided landing_url: prefer
  // ?next= (deep-link after login) but let the middleware redirect to
  // landing if that path turns out to be forbidden for this user.
  function getNextParam() {
    const m = window.location.search.match(/[?&]next=([^&]+)/);
    if (!m) return null;
    try {
      const decoded = decodeURIComponent(m[1]);
      if (decoded.startsWith('/') && !decoded.startsWith('//')) return decoded;
    } catch {}
    return null;
  }

  // Where to send the signed-in user: deep-link target wins if present,
  // otherwise the server's per-role landing URL, otherwise a safe fallback.
  function destinationFor(landingUrl) {
    return getNextParam() || landingUrl || '/';
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errorEl.textContent = '';
    const username = usernameEl.value.trim();
    const password = passwordEl.value;
    if (!username || !password) {
      errorEl.textContent = 'Please fill in both fields.';
      return;
    }
    submitBtn.disabled = true;
    submitBtn.textContent = 'Signing in…';
    let r;
    try {
      r = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });
    } catch (netErr) {
      // fetch() rejects on network/TLS errors. Most common cause here is the
      // page being loaded from a stale origin (old IP with a self-signed
      // cert) — point the user at the canonical Tailscale URL.
      errorEl.textContent = 'Couldn\'t reach the server. Make sure you\'re connected to Tailscale and using the URL from your welcome email.';
      submitBtn.disabled = false;
      submitBtn.textContent = 'Sign in';
      return;
    }
    try {
      if (!r.ok) {
        const body = await r.json().catch(() => ({}));
        throw new Error(body.error || (r.status === 401 ? 'Wrong username/email or password.' : 'Sign-in failed.'));
      }
      const data = await r.json().catch(() => ({}));
      // First-login gate beats ?next= — we want the new user on the password
      // change page even if they bookmarked a deep link.
      const dest = (data.user && data.user.must_change_password)
        ? '/change-password.html'
        : destinationFor(data.landing_url);
      window.location.replace(dest);
    } catch (err) {
      errorEl.textContent = err.message;
      submitBtn.disabled = false;
      submitBtn.textContent = 'Sign in';
      passwordEl.select();
    }
  });

  // If the user already has a valid session and lands here, bounce them
  // to their role's landing page (or ?next= if set). Same first-login carve-
  // out as the submit handler.
  fetch('/api/auth/me').then(async (r) => {
    if (!r.ok) return;
    const data = await r.json().catch(() => ({}));
    const dest = (data.user && data.user.must_change_password)
      ? '/change-password.html'
      : destinationFor(data.landing_url);
    window.location.replace(dest);
  }).catch(() => {});
})();

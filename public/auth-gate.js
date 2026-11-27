/* Destructive-action confirmation.
   Callers: catalog.js, analytics.js (edit + delete flows).

   Usage:
     if (!(await window.authGate.requirePassword('Delete order'))) return;

   Despite the legacy name `requirePassword`, this is now a type-to-confirm
   modal — the user must type the phrase "yes im sure" exactly. Keeps the
   existing call sites working without a rename. Resolves true on confirm,
   false on cancel / Escape / overlay click. */
(function () {
  const CONFIRM_PHRASE = 'yes im sure';

  let overlayEl = null;
  let inputEl = null;
  let titleEl = null;
  let detailsEl = null;
  let confirmBtn = null;
  let cancelBtn = null;
  let pending = null; // { resolve }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function ensureModal() {
    if (overlayEl) return;
    overlayEl = document.createElement('div');
    overlayEl.id = 'auth-gate-overlay';
    overlayEl.style.cssText =
      'position:fixed;inset:0;background:rgba(0,0,0,0.6);backdrop-filter:blur(2px);' +
      'z-index:10000;display:none;align-items:center;justify-content:center;';
    overlayEl.innerHTML =
      '<div class="auth-gate-dialog" style="background:#1a1a1a;border:1px solid rgba(255,255,255,0.12);' +
        'border-radius:10px;padding:22px 22px 18px;min-width:340px;max-width:440px;' +
        'box-shadow:0 20px 60px rgba(0,0,0,0.5);font-family:inherit;">' +
        '<div style="font-size:13px;font-weight:600;letter-spacing:0.04em;text-transform:uppercase;' +
          'color:#ff9a9a;margin-bottom:4px;">Confirm destructive action</div>' +
        '<div id="auth-gate-title" style="font-size:15px;color:#fff;margin-bottom:6px;"></div>' +
        '<ul id="auth-gate-details" style="display:none;margin:6px 0 12px;padding:8px 12px 8px 26px;' +
          'background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);border-radius:6px;' +
          'max-height:180px;overflow-y:auto;font-size:13px;color:rgba(255,255,255,0.85);"></ul>' +
        '<div style="font-size:13px;color:rgba(255,255,255,0.65);margin-bottom:12px;">' +
          'Type <code style="background:rgba(255,255,255,0.08);padding:1px 6px;border-radius:4px;' +
          'font-family:ui-monospace,Menlo,monospace;color:#fff;">yes im sure</code> to confirm. ' +
          'Press Enter when the button lights up.' +
        '</div>' +
        '<input id="auth-gate-input" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" ' +
          'placeholder="type: yes im sure" ' +
          'style="width:100%;box-sizing:border-box;background:rgba(255,255,255,0.06);' +
          'border:1px solid rgba(255,255,255,0.15);border-radius:6px;padding:8px 10px;' +
          'color:#fff;font-size:14px;font-family:ui-monospace,Menlo,monospace;outline:none;">' +
        '<div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px;">' +
          '<button id="auth-gate-cancel" type="button" ' +
            'style="background:rgba(255,255,255,0.06);color:#fff;border:1px solid rgba(255,255,255,0.15);' +
            'border-radius:6px;padding:7px 14px;cursor:pointer;font-size:13px;font-family:inherit;">Cancel</button>' +
          '<button id="auth-gate-confirm" type="button" disabled ' +
            'style="background:#ff6b6b;color:#000;border:none;border-radius:6px;' +
            'padding:7px 14px;cursor:pointer;font-size:13px;font-weight:700;font-family:inherit;' +
            'opacity:0.4;">Confirm</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(overlayEl);

    titleEl = overlayEl.querySelector('#auth-gate-title');
    detailsEl = overlayEl.querySelector('#auth-gate-details');
    inputEl = overlayEl.querySelector('#auth-gate-input');
    confirmBtn = overlayEl.querySelector('#auth-gate-confirm');
    cancelBtn = overlayEl.querySelector('#auth-gate-cancel');

    confirmBtn.addEventListener('click', () => {
      if (matchesPhrase(inputEl.value)) close(true);
    });
    cancelBtn.addEventListener('click', () => close(false));
    overlayEl.addEventListener('click', (e) => {
      if (e.target === overlayEl) close(false);
    });
    inputEl.addEventListener('input', () => updateEnabled());
    inputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (matchesPhrase(inputEl.value)) close(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        close(false);
      }
    });
  }

  function matchesPhrase(v) {
    return v.trim().toLowerCase() === CONFIRM_PHRASE;
  }

  function updateEnabled() {
    const ok = matchesPhrase(inputEl.value);
    confirmBtn.disabled = !ok;
    confirmBtn.style.opacity = ok ? '1' : '0.4';
    confirmBtn.style.cursor = ok ? 'pointer' : 'not-allowed';
  }

  function close(ok) {
    if (!overlayEl) return;
    overlayEl.style.display = 'none';
    inputEl.value = '';
    updateEnabled();
    const p = pending;
    pending = null;
    if (p) p.resolve(ok);
  }

  function requireConfirm(actionLabel, details) {
    ensureModal();
    // If another prompt is already open, cancel it so we don't leak a pending promise.
    if (pending) { const p = pending; pending = null; p.resolve(false); }
    titleEl.textContent = actionLabel || 'Are you sure?';
    if (Array.isArray(details) && details.length > 0) {
      detailsEl.innerHTML = details.map(d => `<li>${escapeHtml(d)}</li>`).join('');
      detailsEl.style.display = '';
    } else {
      detailsEl.innerHTML = '';
      detailsEl.style.display = 'none';
    }
    inputEl.value = '';
    updateEnabled();
    overlayEl.style.display = 'flex';
    setTimeout(() => inputEl.focus(), 0);
    return new Promise((resolve) => { pending = { resolve }; });
  }

  // `requirePassword` kept as an alias so existing call sites keep working.
  window.authGate = { requirePassword: requireConfirm, requireConfirm };
})();

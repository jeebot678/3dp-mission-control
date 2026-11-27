/* API Keys page — root-only credential viewer/editor.
   Server already enforced the cookie session + Basic Auth challenge before
   it served this script, so the credentials popup will not re-prompt for
   the JSON fetch / PATCH calls below (browser reuses cached Basic creds
   for the same realm). */
(function () {
  // Fields the token manager rotates on its own. Edits are still allowed
  // (the user asked to keep all fields editable) but we warn loudly because
  // a manual edit either gets overwritten in minutes or breaks the next
  // refresh — especially for Etsy / QuickBooks where the refresh token
  // rotates on each call.
  const AUTO_MANAGED_FIELDS = new Set([
    'accessToken', 'refreshToken', 'expiresAt', 'lastRefresh', 'refreshExpiresAt',
  ]);

  const PLATFORM_LABEL = {
    etsy: 'Etsy', ebay: 'eBay', medusa: 'Medusa',
    tailscale: 'Tailscale', quickbooks: 'QuickBooks',
  };

  const tbody = document.getElementById('keys-tbody');
  const modal = document.getElementById('edit-modal');
  const elTarget = document.getElementById('edit-target');
  const elValue = document.getElementById('edit-value');
  const elWarning = document.getElementById('edit-warning');
  const elError = document.getElementById('edit-error');
  const btnSave = document.getElementById('edit-save');
  const btnCancel = document.getElementById('edit-cancel');

  let editing = null; // { platform, field, original }
  // Per-cell reveal state, keyed by `${platform}.${field}`. Persists across
  // re-renders during the page session — never written to storage.
  const revealed = new Set();

  const eyeOpenSvg =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
  const eyeOffSvg =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.94 10.94 0 0 1 12 19c-6.5 0-10-7-10-7a18.7 18.7 0 0 1 4.22-5.22"/><path d="M10.6 5.08A10.9 10.9 0 0 1 12 5c6.5 0 10 7 10 7a18.7 18.7 0 0 1-2.16 3.19"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/><line x1="2" y1="2" x2="22" y2="22"/></svg>';
  const copySvg =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></svg>';

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }

  function platformPillClass(p) {
    return PLATFORM_LABEL[p] ? `platform-pill platform-${p}` : 'platform-pill platform-default';
  }

  function censor(value) {
    if (value == null || value === '') return '';
    // Bullet count proportional but capped, so a 200-char token doesn't
    // produce a 200-bullet wall. 8 bullets feels "obviously hidden".
    return '•'.repeat(8);
  }

  function render(data) {
    const sections = data.tokens || {};
    const rows = [];
    for (const platform of Object.keys(sections)) {
      const section = sections[platform] || {};
      const fields = Object.keys(section).sort();
      for (const field of fields) {
        rows.push({ platform, field, value: section[field] });
      }
    }

    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="4" style="padding:24px;text-align:center;color:rgba(255,255,255,0.4);">No tokens configured.</td></tr>';
      return;
    }

    tbody.innerHTML = rows.map((r) => {
      const key = `${r.platform}.${r.field}`;
      const isRevealed = revealed.has(key);
      const isManaged = AUTO_MANAGED_FIELDS.has(r.field);
      const valueRaw = r.value == null ? '' : String(r.value);
      const isEmpty = valueRaw.length === 0;
      const valueHtml = isEmpty
        ? '<span class="value-empty">(empty)</span>'
        : escapeHtml(isRevealed ? valueRaw : censor(valueRaw));

      const eyeTitle = isRevealed ? 'Hide value' : 'Reveal value';
      const eyeIcon = isRevealed ? eyeOffSvg : eyeOpenSvg;
      const eyeBtn = isEmpty ? '' :
        `<button type="button" class="icon-btn js-toggle" data-key="${escapeHtml(key)}" title="${eyeTitle}" aria-label="${eyeTitle}">${eyeIcon}</button>`;
      const copyBtn = isEmpty ? '' :
        `<button type="button" class="icon-btn js-copy" data-key="${escapeHtml(key)}" title="Copy value" aria-label="Copy value">${copySvg}</button>`;

      return (
        '<tr>' +
          `<td><span class="${platformPillClass(r.platform)}">${escapeHtml(PLATFORM_LABEL[r.platform] || r.platform)}</span></td>` +
          `<td><span class="var-name">${escapeHtml(r.field)}</span>${isManaged ? '<span class="var-managed-tag" title="Rotated automatically by the token manager">auto-managed</span>' : ''}</td>` +
          `<td><span class="value-cell" data-key="${escapeHtml(key)}">${valueHtml}</span>` +
            `<span class="value-actions">${eyeBtn}${copyBtn}</span></td>` +
          `<td><button type="button" class="row-edit-btn js-edit" data-platform="${escapeHtml(r.platform)}" data-field="${escapeHtml(r.field)}">Edit</button></td>` +
        '</tr>'
      );
    }).join('');

    // Stash the raw values so the toggle handlers can flip without re-fetching.
    tbody.querySelectorAll('.value-cell').forEach((el) => {
      const [p, f] = el.dataset.key.split('.');
      el.dataset.raw = sections[p]?.[f] == null ? '' : String(sections[p][f]);
    });
  }

  async function load() {
    try {
      const r = await fetch('/api/api-keys', { credentials: 'same-origin' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const data = await r.json();
      render(data);
    } catch (e) {
      tbody.innerHTML = `<tr><td colspan="4" style="padding:24px;text-align:center;color:#ff8a8a;">Failed to load: ${escapeHtml(e.message)}</td></tr>`;
    }
  }

  function openEdit(platform, field) {
    const cell = tbody.querySelector(`.value-cell[data-key="${platform}.${field}"]`);
    const original = cell ? (cell.dataset.raw || '') : '';
    editing = { platform, field, original };
    elTarget.textContent = `${platform}.${field}`;
    elValue.value = original;
    elError.textContent = '';
    if (AUTO_MANAGED_FIELDS.has(field)) {
      elWarning.style.display = 'block';
      elWarning.textContent =
        'This field is rotated automatically by the token manager. A manual edit will be overwritten on the next refresh, or — for refresh tokens — break the refresh chain entirely. Save only if you know exactly what you are doing.';
    } else {
      elWarning.style.display = 'none';
      elWarning.textContent = '';
    }
    modal.style.display = 'flex';
    setTimeout(() => elValue.focus(), 0);
  }

  function closeEdit() {
    modal.style.display = 'none';
    editing = null;
  }

  async function save() {
    if (!editing) return;
    const { platform, field, original } = editing;
    const next = elValue.value;
    if (next === original) { closeEdit(); return; }

    if (AUTO_MANAGED_FIELDS.has(field)) {
      const ok = window.confirm(
        `"${field}" is auto-managed by the token manager.\n\n` +
        `Manual edits are usually clobbered on the next refresh and can break ` +
        `the next OAuth refresh entirely (the rotating refresh token is single-use).\n\n` +
        `Save anyway?`
      );
      if (!ok) return;
    }

    btnSave.disabled = true;
    btnSave.textContent = 'Saving…';
    elError.textContent = '';
    try {
      const r = await fetch(`/api/api-keys/${encodeURIComponent(platform)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ field, value: next }),
      });
      if (!r.ok) {
        const err = await r.json().catch(() => ({}));
        throw new Error(err.error || ('HTTP ' + r.status));
      }
      closeEdit();
      await load();
    } catch (e) {
      elError.textContent = e.message;
    } finally {
      btnSave.disabled = false;
      btnSave.textContent = 'Save';
    }
  }

  // Event delegation — single listener for all row buttons.
  tbody.addEventListener('click', (e) => {
    const editBtn = e.target.closest('.js-edit');
    if (editBtn) {
      openEdit(editBtn.dataset.platform, editBtn.dataset.field);
      return;
    }
    const toggleBtn = e.target.closest('.js-toggle');
    if (toggleBtn) {
      const key = toggleBtn.dataset.key;
      if (revealed.has(key)) revealed.delete(key); else revealed.add(key);
      const cell = tbody.querySelector(`.value-cell[data-key="${key}"]`);
      if (cell) {
        const raw = cell.dataset.raw || '';
        cell.textContent = revealed.has(key) ? raw : (raw === '' ? '' : '•'.repeat(8));
        if (raw === '') {
          cell.innerHTML = '<span class="value-empty">(empty)</span>';
        }
      }
      toggleBtn.innerHTML = revealed.has(key) ? eyeOffSvg : eyeOpenSvg;
      const t = revealed.has(key) ? 'Hide value' : 'Reveal value';
      toggleBtn.title = t;
      toggleBtn.setAttribute('aria-label', t);
      return;
    }
    const copyBtn = e.target.closest('.js-copy');
    if (copyBtn) {
      const cell = tbody.querySelector(`.value-cell[data-key="${copyBtn.dataset.key}"]`);
      if (cell && cell.dataset.raw) {
        navigator.clipboard.writeText(cell.dataset.raw).catch(() => {});
        const old = copyBtn.title;
        copyBtn.title = 'Copied!';
        setTimeout(() => { copyBtn.title = old; }, 900);
      }
    }
  });

  btnCancel.addEventListener('click', closeEdit);
  modal.addEventListener('click', (e) => { if (e.target === modal) closeEdit(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modal.style.display !== 'none') closeEdit();
  });
  btnSave.addEventListener('click', save);
  elValue.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); save(); }
  });

  load();
})();

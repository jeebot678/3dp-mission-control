/* Payouts — role-aware accounting dashboard.
 *
 * Admin (root / cofounder):
 *   One row per non-root user. Each row shows lifetime earned, lifetime paid,
 *   and currently owed (lifetime − paid). Root sees a "Pay" button that
 *   opens a modal; cofounder sees the same numbers with no payment trigger.
 *   Drill-down still shows the source breakdown + per-product earnings, plus
 *   a payment history table.
 *
 * Non-admin (collab / builder):
 *   Personal dashboard — hero with currently owed, lifetime earned, lifetime
 *   paid, source cards, sales line items in the active window, plus a
 *   payment history table.
 *
 * The window filter at the top still drives sources / sales drill-down. The
 * lifetime numbers (earned, paid, owed) deliberately ignore the window —
 * they are accumulative by design.
 */
(function () {
  const view = document.getElementById('payouts-view');
  const filterBar = document.getElementById('filter-bar');
  const fromInput = document.getElementById('filter-from');
  const toInput = document.getElementById('filter-to');
  const quickRanges = document.getElementById('quick-ranges');

  const payModal = document.getElementById('pay-modal');
  const payAmountEl = document.getElementById('pay-amount');
  const payNoteEl = document.getElementById('pay-note');
  const payErrorEl = document.getElementById('pay-modal-error');
  const paySubEl = document.getElementById('pay-modal-sub');
  const payCancelBtn = document.getElementById('pay-modal-cancel');
  const payConfirmBtn = document.getElementById('pay-modal-confirm');

  // Formatters.
  const fmt = (c) => {
    if (c == null) return '$0.00';
    return '$' + (Number(c) / 100).toLocaleString(undefined, {
      minimumFractionDigits: 2, maximumFractionDigits: 2,
    });
  };
  const num = (n) => (Number(n) || 0).toLocaleString();
  const esc = (s) => s == null ? '' : String(s).replace(/[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtDate = (ms) => {
    if (!ms) return '—';
    return new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
  };
  const fmtDateTime = (ms) => {
    if (!ms) return '—';
    const d = new Date(ms);
    return d.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }) +
      ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  };
  const platformPill = (p) => '<span class="pill pill-' + esc(p) + '">' + esc(p) + '</span>';
  const rolePill = (r) => '<span class="pill role-pill role-' + esc(r) + '">' + esc(r) + '</span>';

  let filters = { from: null, to: null, quickDays: 0 };
  let currentRole = null;       // 'admin' or 'personal'
  let canSendPayments = false;  // true only for root
  let currentAdminRows = [];    // last admin payload, for the Pay modal

  function readFiltersFromInputs() {
    const fromStr = fromInput.value;
    const toStr = toInput.value;
    filters = {
      from: fromStr ? new Date(fromStr + 'T00:00:00').getTime() : null,
      to: toStr ? new Date(toStr + 'T23:59:59').getTime() : null,
      quickDays: filters.quickDays,
    };
  }

  function applyQuickRange(days) {
    filters.quickDays = days;
    if (days === 0) {
      fromInput.value = '';
      toInput.value = '';
      filters.from = null;
      filters.to = null;
    } else {
      const now = Date.now();
      const fromMs = now - days * 86400000;
      filters.from = fromMs;
      filters.to = now;
      fromInput.value = new Date(fromMs).toISOString().slice(0, 10);
      toInput.value = new Date(now).toISOString().slice(0, 10);
    }
    [...quickRanges.querySelectorAll('.quick-range')]
      .forEach(b => b.classList.toggle('is-active', Number(b.dataset.days) === days));
  }

  function buildQuery() {
    const params = new URLSearchParams();
    if (filters.from) params.set('from', filters.from);
    if (filters.to) params.set('to', filters.to);
    const s = params.toString();
    return s ? '?' + s : '';
  }

  // ---- Admin view -------------------------------------------------------

  function renderAdmin(data) {
    const rows = (data && data.users) || [];
    currentAdminRows = rows;
    const summary = (data && data.summary) || {};
    const venmo = (data && data.venmo) || { configured: false };

    // Connection banner — only shown to root (cofounder doesn't act on it).
    const venmoBanner = canSendPayments ? renderVenmoBanner(venmo) : '';

    const hero =
      '<div class="po-hero">' +
        '<div class="po-eyebrow">Accounts payable</div>' +
        '<div class="po-title">Payouts across all users</div>' +
        '<div class="po-sub">Lifetime accounting per user — earned to date, paid out via Venmo, and what remains. Window filter drives the per-product drilldown only.</div>' +
        '<div class="po-total">' + fmt(summary.currently_owed_cents) + '</div>' +
        '<div class="po-stats">' +
          '<div class="po-stat"><div class="label">Users with balance</div><div class="value">' + num(rows.filter(r => r.currently_owed_cents > 0).length) + '</div></div>' +
          '<div class="po-stat"><div class="label">Lifetime earned</div><div class="value">' + fmt(summary.lifetime_earned_cents) + '</div></div>' +
          '<div class="po-stat"><div class="label">Lifetime paid</div><div class="value">' + fmt(summary.lifetime_paid_cents) + '</div></div>' +
          '<div class="po-stat"><div class="label">In window</div><div class="value">' + fmt(summary.total_cents) + '</div></div>' +
        '</div>' +
      '</div>';

    const userCards = rows.length
      ? '<div class="admin-user-list" id="admin-user-list">' +
          rows.map((r, i) => renderAdminUserCard(r, i)).join('') +
        '</div>'
      : '<div class="panel" style="text-align:center;color:rgba(255,255,255,0.5);">No non-root users in the system yet. Create one in Permissions.</div>';

    view.innerHTML = hero + venmoBanner + userCards;
    wireAdminCards(rows);
  }

  function renderVenmoBanner(venmo) {
    if (venmo.configured) {
      const fundingLine = venmo.fundingSourceName
        ? 'Funding from <strong>' + esc(venmo.fundingSourceName) + '</strong>'
        : '<span style="color:rgba(255,170,120,0.85);">Default funding source</span> · run <code>node scripts/venmo-funding.js</code> to pin a bank';
      return '<div class="venmo-banner">' +
        '<div><span class="venmo-dot"></span><strong>Venmo connected</strong>' +
          (venmo.username ? ' as <span style="color:#95baff;">@' + esc(venmo.username) + '</span>' : '') +
          (venmo.authedAt ? ' <span class="muted">since ' + esc(new Date(venmo.authedAt).toLocaleDateString()) + '</span>' : '') +
        '</div>' +
        '<div class="muted">' + fundingLine + '</div>' +
      '</div>';
    }
    return '<div class="venmo-banner is-disconnected">' +
      '<div><span class="venmo-dot"></span><strong>Venmo not connected</strong>' +
        ' <span class="muted">— payments cannot be sent until you authenticate.</span></div>' +
      '<div class="muted">Run <code>node scripts/auth-venmo.js</code> at the terminal.</div>' +
    '</div>';
  }

  function renderAdminUserCard(r, index) {
    const roles = (r.user.roles || []).map(rolePill).join('');
    const zero = r.currently_owed_cents === 0 ? ' is-zero' : '';
    const handleLine = r.user.venmo_username
      ? '<span class="muted">@' + esc(r.user.venmo_username) + '</span>'
      : '<span class="muted" style="color:rgba(255,170,120,0.7);">no Venmo handle</span>';

    return (
      '<div class="admin-user-card' + zero + '" data-idx="' + index + '">' +
        '<div class="row-top">' +
          '<div class="name">' + esc(r.user.display_name) + ' <span class="roles">' + roles + '</span><div style="font-size:11px;margin-top:3px;">' + handleLine + '</div></div>' +
          '<div><div class="cell-label">Lifetime earned</div><div class="cell-val">' + fmt(r.lifetime_earned_cents) + '</div></div>' +
          '<div><div class="cell-label">Lifetime paid</div><div class="cell-val">' + fmt(r.lifetime_paid_cents) + '</div></div>' +
          '<div><div class="cell-label">Currently owed</div><div class="cell-val owed">' + fmt(r.currently_owed_cents) + '</div></div>' +
          '<div>' + renderPayCell(r) + '</div>' +
          '<div class="expand-caret">▶</div>' +
        '</div>' +
        '<div class="detail-body"></div>' +
      '</div>'
    );
  }

  function renderPayCell(r) {
    if (!canSendPayments) return '';
    const reasons = [];
    if (r.currently_owed_cents <= 0) reasons.push('nothing owed');
    if (!r.user.venmo_username) reasons.push('no Venmo handle');
    if (!r.user.is_active) reasons.push('inactive');
    const disabled = reasons.length ? ' disabled' : '';
    const reasonLine = reasons.length
      ? '<div class="pay-btn-reason">' + esc(reasons.join(' · ')) + '</div>'
      : '';
    return '<button class="pay-btn" data-pay-idx="' + r.user.id + '"' + disabled + '>Pay</button>' + reasonLine;
  }

  function wireAdminCards(rows) {
    const list = document.getElementById('admin-user-list');
    if (!list) return;
    list.addEventListener('click', (e) => {
      // Pay button takes precedence — opens modal, doesn't toggle the card.
      const payBtn = e.target.closest('.pay-btn');
      if (payBtn) {
        e.stopPropagation();
        if (payBtn.disabled) return;
        const userId = Number(payBtn.dataset.payIdx);
        const row = rows.find(r => r.user.id === userId);
        if (row) openPayModal(row);
        return;
      }
      const card = e.target.closest('.admin-user-card');
      if (!card) return;
      const idx = Number(card.dataset.idx);
      const r = rows[idx];
      if (!r) return;
      const wasExpanded = card.classList.contains('is-expanded');
      card.classList.toggle('is-expanded');
      if (!wasExpanded) {
        card.querySelector('.detail-body').innerHTML = renderAdminUserDetail(r);
        // Lazy-fetch payment history to avoid bloating the rollup payload.
        loadAndRenderPaymentHistory(card, r.user.id);
      }
    });
  }

  function renderAdminUserDetail(r) {
    const sourceRows = (r.sources || []).map(s => {
      const policyLine = s.policy && s.policy.rate_pct != null
        ? s.policy.rate_pct + '% flat'
        : '';
      const noteLine = (s.total_cents === 0 && s.policy && s.policy.note)
        ? '<span class="src-note-text">' + esc(s.policy.note) + '</span>'
        : '';
      return '<div class="src-row">' +
        '<span><strong>' + esc(s.label) + '</strong>' + (policyLine ? ' <span class="muted">— ' + esc(policyLine) + '</span>' : '') + '</span>' +
        noteLine +
        '<span style="font-variant-numeric:tabular-nums;">' + fmt(s.total_cents) + '</span>' +
      '</div>';
    }).join('');

    const products = r.products || [];
    const soldFirst = [...products].sort((a, b) => (b.royalty_cents || 0) - (a.royalty_cents || 0));
    const productsTable = products.length
      ? '<table class="tbl">' +
          '<thead><tr>' +
            '<th>Product</th><th>Game</th>' +
            '<th class="col-num">Units</th>' +
            '<th class="col-num">Gross</th>' +
            '<th class="col-num">Royalty</th>' +
          '</tr></thead><tbody>' +
          soldFirst.map(p =>
            '<tr>' +
              '<td>' + esc(p.name || '') + '</td>' +
              '<td class="muted">' + esc(p.game || '—') + '</td>' +
              '<td class="col-num">' + num(p.units) + '</td>' +
              '<td class="col-num muted">' + fmt(p.gross_cents) + '</td>' +
              '<td class="col-num">' + fmt(p.royalty_cents) + '</td>' +
            '</tr>'
          ).join('') +
        '</tbody></table>'
      : '<div class="muted">No products assigned to this user yet.</div>';

    return (
      '<div class="detail-section">' +
        '<div class="detail-section-title">Breakdown by source (selected window)</div>' +
        (sourceRows || '<div class="muted">No active sources.</div>') +
      '</div>' +
      '<div class="detail-section">' +
        '<div class="detail-section-title">Payment history</div>' +
        '<div class="payment-history-slot muted">Loading…</div>' +
      '</div>' +
      '<div class="detail-section">' +
        '<div class="detail-section-title">Products</div>' +
        '<div class="scroll-y">' + productsTable + '</div>' +
      '</div>'
    );
  }

  async function loadAndRenderPaymentHistory(card, userId) {
    const slot = card.querySelector('.payment-history-slot');
    if (!slot) return;
    try {
      const r = await fetch('/api/payouts/history/' + userId);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const data = await r.json();
      slot.classList.remove('muted');
      slot.innerHTML = renderPaymentHistoryTable(data.payments || []);
    } catch (e) {
      slot.innerHTML = '<div class="muted" style="color:#ff9a9a;">Failed to load history: ' + esc(e.message) + '</div>';
    }
  }

  function renderPaymentHistoryTable(payments) {
    if (!payments.length) {
      return '<div class="muted">No payments recorded yet.</div>';
    }
    return '<table class="tbl">' +
      '<thead><tr>' +
        '<th>Sent</th><th>To handle</th><th>Note</th>' +
        '<th class="col-num">Amount</th>' +
      '</tr></thead><tbody>' +
      payments.map(p =>
        '<tr>' +
          '<td>' + esc(fmtDateTime(p.sent_at)) + '</td>' +
          '<td><span class="muted">@' + esc(p.handle_at_send) + '</span></td>' +
          '<td>' + esc(p.note || '') + '</td>' +
          '<td class="col-num">' + fmt(p.amount_cents) + '</td>' +
        '</tr>'
      ).join('') +
    '</tbody></table>';
  }

  // ---- Pay modal --------------------------------------------------------

  let payTargetRow = null;

  function openPayModal(row) {
    payTargetRow = row;
    paySubEl.textContent = 'To ' + (row.user.display_name || row.user.username) +
      ' @' + (row.user.venmo_username || '') +
      ' · currently owed ' + fmt(row.currently_owed_cents);
    payAmountEl.value = (row.currently_owed_cents / 100).toFixed(2);
    payNoteEl.value = 'Thank you';
    payErrorEl.textContent = '';
    payConfirmBtn.disabled = false;
    payConfirmBtn.textContent = 'Send via Venmo';
    payModal.style.display = 'flex';
    setTimeout(() => payAmountEl.focus(), 0);
  }

  function closePayModal() {
    payModal.style.display = 'none';
    payTargetRow = null;
  }

  async function confirmPay() {
    if (!payTargetRow) return;
    payErrorEl.textContent = '';
    const amountDollars = Number(payAmountEl.value);
    if (!Number.isFinite(amountDollars) || amountDollars <= 0) {
      payErrorEl.textContent = 'Enter a positive amount.';
      return;
    }
    const amountCents = Math.round(amountDollars * 100);
    if (amountCents > payTargetRow.currently_owed_cents) {
      payErrorEl.textContent = 'Amount exceeds currently owed (' + fmt(payTargetRow.currently_owed_cents) + ').';
      return;
    }
    if (!confirm('Send ' + fmt(amountCents) + ' to @' + payTargetRow.user.venmo_username + ' via Venmo?')) {
      return;
    }
    payConfirmBtn.disabled = true;
    payConfirmBtn.textContent = 'Sending…';
    try {
      const r = await fetch('/api/payouts/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          user_id: payTargetRow.user.id,
          amount_cents: amountCents,
          note: payNoteEl.value || '',
        }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || 'HTTP ' + r.status);
      closePayModal();
      loadAndRender();
    } catch (e) {
      payErrorEl.textContent = e.message;
      payConfirmBtn.disabled = false;
      payConfirmBtn.textContent = 'Send via Venmo';
    }
  }

  payCancelBtn.addEventListener('click', closePayModal);
  payConfirmBtn.addEventListener('click', confirmPay);
  payModal.addEventListener('click', (e) => { if (e.target === payModal) closePayModal(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && payModal.style.display !== 'none') closePayModal();
  });

  // ---- Personal view ----------------------------------------------------

  function renderPersonal(data) {
    const name = data.user && (data.user.display_name || data.user.username);
    const sources = data.sources || [];
    const items = data.items || [];
    const payments = data.payments || [];

    const sourceCards = sources.map(s => {
      const cents = Number(s.total_cents) || 0;
      const valClass = cents > 0 ? 'src-value' : 'src-value zero';
      const rateLine = s.policy && s.policy.rate_pct != null
        ? 'Policy: ' + s.policy.rate_pct + '% flat'
        : '';
      const detailParts = [];
      if (s.detail) {
        if (s.detail.units != null) detailParts.push(num(s.detail.units) + ' units');
        if (s.detail.orders != null) detailParts.push(num(s.detail.orders) + ' orders');
        if (s.detail.products != null) detailParts.push(num(s.detail.products) + ' products');
      }
      const detailLine = detailParts.join(' · ');
      const note = (cents === 0 && s.policy && s.policy.note && s.policy.rate_pct == null)
        ? '<div class="src-note">' + esc(s.policy.note) + '</div>' : '';
      return '<div class="pp-source">' +
        '<div class="src-label">' + esc(s.label) + '</div>' +
        '<div class="' + valClass + '">' + fmt(cents) + '</div>' +
        (rateLine ? '<div class="src-detail">' + esc(rateLine) + '</div>' : '') +
        (detailLine ? '<div class="src-detail">' + esc(detailLine) + '</div>' : '') +
        note +
      '</div>';
    }).join('');

    const hero =
      '<div class="po-hero">' +
        '<div class="po-eyebrow">Your payouts</div>' +
        '<div class="po-title">Hi' + (name ? ', ' + esc(name) : '') + '.</div>' +
        '<div class="po-sub">Lifetime earned minus what\'s been paid to you = currently owed.</div>' +
        '<div class="po-total">' + fmt(data.currently_owed_cents) + '</div>' +
        '<div class="po-stats">' +
          '<div class="po-stat"><div class="label">Lifetime earned</div><div class="value">' + fmt(data.lifetime_earned_cents) + '</div></div>' +
          '<div class="po-stat"><div class="label">Lifetime paid</div><div class="value">' + fmt(data.lifetime_paid_cents) + '</div></div>' +
          '<div class="po-stat"><div class="label">Earned in window</div><div class="value">' + fmt(data.total_cents) + '</div></div>' +
        '</div>' +
      '</div>';

    const sourcesPanel = sources.length
      ? '<div class="pp-sources">' + sourceCards + '</div>'
      : '';

    const paymentsPanel = '<div class="panel"><h3>Payment history</h3>' +
      '<div class="scroll-y">' + renderPaymentHistoryTable(payments) + '</div>' +
    '</div>';

    const salesPanel = items.length
      ? '<div class="panel"><h3>Sales in window</h3>' +
          '<div class="scroll-y"><table class="tbl">' +
            '<thead><tr>' +
              '<th>Shipped</th><th>Platform</th><th>Title</th>' +
              '<th class="col-num">Qty</th>' +
              '<th class="col-num">Earned</th>' +
            '</tr></thead><tbody>' +
            items.map(it =>
              '<tr>' +
                '<td>' + fmtDate(it.shipped_at) + '</td>' +
                '<td>' + platformPill(it.platform) + '</td>' +
                '<td>' + esc(it.title || '') + '</td>' +
                '<td class="col-num">' + num(it.quantity) + '</td>' +
                '<td class="col-num">' + fmt(it.royalty_cents) + '</td>' +
              '</tr>'
            ).join('') +
          '</tbody></table></div>' +
        '</div>'
      : '<div class="panel muted" style="text-align:center;">No sales in the selected window.</div>';

    view.innerHTML = hero + sourcesPanel + paymentsPanel + salesPanel;
  }

  // ---- Fetching + rendering --------------------------------------------

  async function loadAndRender() {
    view.innerHTML = '<div class="panel muted" style="text-align:center;">Loading…</div>';
    const endpoint = currentRole === 'admin' ? '/api/payouts/admin' : '/api/payouts/me';
    try {
      const r = await fetch(endpoint + buildQuery());
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const data = await r.json();
      if (currentRole === 'admin') {
        // canSendPayments derives from the server, not the cached /auth/me —
        // a freshly-promoted user shouldn't need to refresh for the button to appear.
        canSendPayments = !!(data.capabilities && data.capabilities.canSendPayments);
        renderAdmin(data);
      } else {
        renderPersonal(data);
      }
    } catch (e) {
      view.innerHTML = '<div class="panel muted" style="text-align:center;color:#ff9a9a;">Failed to load payouts: ' + esc(e.message) + '</div>';
    }
  }

  function wireFilters() {
    quickRanges.addEventListener('click', (e) => {
      const btn = e.target.closest('.quick-range');
      if (!btn) return;
      applyQuickRange(Number(btn.dataset.days));
      loadAndRender();
    });
    [fromInput, toInput].forEach(el => {
      el.addEventListener('change', () => {
        filters.quickDays = null;
        [...quickRanges.querySelectorAll('.quick-range')].forEach(b => b.classList.remove('is-active'));
        readFiltersFromInputs();
        loadAndRender();
      });
    });
  }

  fetch('/api/auth/me').then(async (r) => {
    if (!r.ok) return; // shell.js handles login redirect
    const me = await r.json();
    currentRole = (me.capabilities && me.capabilities.isAdmin) ? 'admin' : 'personal';
    filterBar.style.display = '';
    wireFilters();
    loadAndRender();
  }).catch(() => {
    view.innerHTML = '<div class="panel muted" style="text-align:center;">Couldn\'t load auth — refresh the page.</div>';
  });
})();

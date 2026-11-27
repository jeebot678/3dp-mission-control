/* Royalties — role-aware deep-dive page.
 *
 * Admin (root/cofounder): accounts-payable rollup per author, showing gross
 *   sales and royalty owed at the policy rate. Cross-references the user
 *   directory so each card shows which user the author string links to.
 *
 * Non-admin (collab/builder): personal royalty statement.
 *   - Policy banner (current rate).
 *   - Per-product breakdown: each authored product's lifetime units, gross
 *     sales, and royalty earned at the policy rate.
 *   - Line items list scoped to products the signed-in user authors.
 *
 * The scope guarantee is server-side: /api/royalties/me filters by the
 * session user — no query param widens it. Reading this file is enough to
 * understand what the UI shows, but not enough to bypass the filter.
 */
(function () {
  const mount = document.getElementById('royalties-view');

  function escapeHtml(s) {
    if (s == null) return '';
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function fmtMoney(cents) {
    if (cents == null) return '$0.00';
    return '$' + (Number(cents) / 100).toLocaleString(undefined, {
      minimumFractionDigits: 2, maximumFractionDigits: 2,
    });
  }
  // Count formatter — thousands separators on bare numbers (units, orders,
  // product counts). Same toLocaleString path as fmtMoney.
  function fmtNum(n) {
    if (n == null) return '0';
    return Number(n).toLocaleString();
  }
  function fmtDate(ms) {
    if (!ms) return '—';
    const d = new Date(ms);
    return d.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
  }
  function platformPill(p) {
    return '<span class="pill pill-' + escapeHtml(p) + '">' + escapeHtml(p) + '</span>';
  }

  function setLoading() {
    mount.innerHTML = '<div class="ry-empty">Loading…</div>';
  }

  function renderEmptyCollab(name) {
    mount.innerHTML =
      '<div class="ry-hero">' +
        '<div class="ry-eyebrow">Your royalty statement</div>' +
        '<div class="ry-title">Hi' + (name ? ', ' + escapeHtml(name) : '') + '.</div>' +
        '<div class="ry-sub">You don\'t have any products assigned to you yet.</div>' +
      '</div>';
  }

  // Per-product policy cache — keyed by product id so the "Show Contract"
  // click handler can look up the product's details without re-fetching.
  // Populated inside renderCollab and consumed by openContractModal.
  let _productIndex = {};
  let _defaultPolicy = { rate_pct: 5, note: '' };

  function renderCollab(data, name) {
    const products = data.products || [];
    const items = data.items || [];
    const summary = data.summary || { units: 0, royalty_cents: 0 };
    const policy = data.policy || { rate_pct: 5, note: '' };
    _defaultPolicy = policy;
    _productIndex = Object.fromEntries(products.map(p => [p.id, p]));

    const hero =
      '<div class="ry-hero">' +
        '<div class="ry-eyebrow">Your royalty statement</div>' +
        '<div class="ry-title">Hi' + (name ? ', ' + escapeHtml(name) : '') + '.</div>' +
        '<div class="ry-sub">Current policy: <strong>' + policy.rate_pct + '%</strong> on every sale of a product you author.</div>' +
        '<div class="ry-stats">' +
          '<div class="ry-stat"><div class="label">Earned (lifetime)</div><div class="value">' + fmtMoney(summary.royalty_cents) + '</div></div>' +
          '<div class="ry-stat"><div class="label">Units sold</div><div class="value muted-num">' + fmtNum(summary.units) + '</div></div>' +
          '<div class="ry-stat"><div class="label">Products</div><div class="value muted-num">' + fmtNum(products.length) + '</div></div>' +
        '</div>' +
      '</div>';

    // Per-product section. Show every product the author has, even zero-sale
    // ones, so the catalog is browseable and any product can open a contract.
    const productsPanelHtml = productsPanel(products, policy, 'Your products');
    const itemsPanelHtml = items.length
      ? salesPanel(items, 'Sales')
      : '<div class="ry-empty">No shipped items for your products yet.</div>';

    mount.innerHTML = hero + productsPanelHtml + itemsPanelHtml;
  }

  // Shared panel builders — same markup for the collab "me" view and the
  // admin per-author deep-dive. Both render against the same data shape
  // (products + items) returned by /api/royalties/me and /api/royalties/admin/author-detail.
  function productsPanel(products, policy, heading) {
    if (!products.length) return '';
    return '<div class="panel"><h3>' + escapeHtml(heading) + '</h3>' +
      '<div class="scroll-y"><table class="ry-table">' +
        '<thead><tr>' +
          '<th>Product</th>' +
          '<th>Game</th>' +
          '<th class="col-num">Units</th>' +
          '<th class="col-num">Rate</th>' +
          '<th class="col-num">Earned</th>' +
          '<th></th>' +
        '</tr></thead><tbody>' +
        products.map(p => {
          // Per-product effective rate (today). Falls back to the legacy
          // default for products without a signed contract.
          const rate = (p.current_rate_pct != null) ? p.current_rate_pct : policy.rate_pct;
          const btnLabel = p.contract_id ? 'View Contract' : 'Show Contract';
          return '<tr>' +
            '<td>' + escapeHtml(p.name || '') + '</td>' +
            '<td class="muted">' + escapeHtml(p.game || '—') + '</td>' +
            '<td class="col-num">' + fmtNum(p.units) + '</td>' +
            '<td class="col-num muted">' + rate + '%</td>' +
            '<td class="col-num">' + fmtMoney(p.royalty_cents) + '</td>' +
            '<td style="text-align:right;">' +
              '<button type="button" class="ry-contract-btn" data-product-id="' + p.id + '">' + btnLabel + '</button>' +
            '</td>' +
          '</tr>';
        }).join('') +
      '</tbody></table></div>' +
    '</div>';
  }

  function salesPanel(items, heading) {
    return '<div class="panel"><h3>' + escapeHtml(heading) + '</h3>' +
      '<div class="scroll-y"><table class="ry-table">' +
        '<thead><tr>' +
          '<th>Shipped</th>' +
          '<th>Platform</th>' +
          '<th>Title</th>' +
          '<th class="col-num">Qty</th>' +
          '<th class="col-num">Earned</th>' +
        '</tr></thead><tbody>' +
        items.map(it =>
          '<tr>' +
            '<td>' + fmtDate(it.shipped_at) + '</td>' +
            '<td>' + platformPill(it.platform) + '</td>' +
            '<td>' + escapeHtml(it.title || '') + '</td>' +
            '<td class="col-num">' + fmtNum(it.quantity) + '</td>' +
            '<td class="col-num">' + fmtMoney(it.royalty_cents) + '</td>' +
          '</tr>'
        ).join('') +
      '</tbody></table></div>' +
    '</div>';
  }

  // "Show Contract" handler. If the product has a signed contract, open the
  // formal PDF in a new tab — that's the authoritative legal document. For
  // legacy products with no contract on file, fall back to the placeholder
  // modal so the user still sees something explaining the default rate.
  function openContractModal(productId) {
    const p = _productIndex[productId];
    if (!p) return;
    if (p.contract_id) {
      window.open('/api/contracts/' + p.contract_id + '/pdf', '_blank', 'noopener');
      return;
    }
    const overlay = document.getElementById('contract-overlay');
    const titleEl = document.getElementById('contract-title');
    const bodyEl = document.getElementById('contract-body');
    if (!overlay || !titleEl || !bodyEl) return;

    titleEl.textContent = p.name || 'Product';
    const rate = (p.current_rate_pct != null) ? p.current_rate_pct : _defaultPolicy.rate_pct;
    bodyEl.innerHTML =
      '<div class="ry-contract-field"><span class="key">Royalty rate</span><span class="val">' + rate + '%</span></div>' +
      '<div class="ry-contract-field"><span class="key">Policy type</span><span class="val">Legacy default rate</span></div>' +
      '<div class="ry-contract-field"><span class="key">Game</span><span class="val">' + escapeHtml(p.game || '—') + '</span></div>' +
      '<div class="ry-contract-field"><span class="key">Lifetime units</span><span class="val">' + fmtNum(p.units) + '</span></div>' +
      '<div class="ry-contract-field"><span class="key">Lifetime earned</span><span class="val">' + fmtMoney(p.royalty_cents) + '</span></div>' +
      '<div class="ry-contract-note">' +
        'No signed royalty contract on file — this product is using the legacy default rate. ' +
        'New products go through the signing flow on the Jobs page, which produces a downloadable PDF.' +
      '</div>';
    overlay.style.display = 'flex';
  }

  function closeContractModal() {
    const overlay = document.getElementById('contract-overlay');
    if (overlay) overlay.style.display = 'none';
  }

  // Wire the modal once on script load — handlers delegate from the mount
  // point so they keep working after each renderCollab re-renders the table.
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('.ry-contract-btn');
    if (btn) {
      const id = Number(btn.getAttribute('data-product-id'));
      if (Number.isFinite(id)) openContractModal(id);
      return;
    }
    const overlay = document.getElementById('contract-overlay');
    if (overlay && e.target === overlay) closeContractModal();
    if (e.target && e.target.id === 'contract-close') closeContractModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const overlay = document.getElementById('contract-overlay');
      if (overlay && overlay.style.display === 'flex') closeContractModal();
    }
  });

  // Per-author item cache — avoid re-fetching when the same panel is
  // collapsed and re-expanded. Keyed by author_key. Future: invalidate on
  // a global refresh button.
  const _authorItemsCache = {};

  function renderAdmin(data) {
    const byAuthor = (data && data.byAuthor) || [];
    const policy = (data && data.policy) || { rate_pct: 5 };
    const totalGross = byAuthor.reduce((sum, r) => sum + (Number(r.gross_cents) || 0), 0);
    const totalPaid = byAuthor.reduce((sum, r) => sum + (Number(r.paid_cents) || 0), 0);
    const totalOwed = byAuthor.reduce((sum, r) => sum + (Number(r.owed_cents) || 0), 0);

    const hero =
      '<div class="ry-hero">' +
        '<div class="ry-eyebrow">Accounts payable</div>' +
        '<div class="ry-title">Royalty obligations</div>' +
        '<div class="ry-sub">Every shipped line item rolled up by the product\'s author, at the current policy rate of <strong>' + policy.rate_pct + '%</strong>.</div>' +
        '<div class="ry-stats">' +
          '<div class="ry-stat"><div class="label">Lifetime royalties paid</div><div class="value muted-num">' + fmtMoney(totalPaid) + '</div></div>' +
          '<div class="ry-stat"><div class="label">Royalties owed</div><div class="value">' + fmtMoney(totalOwed) + '</div></div>' +
          '<div class="ry-stat"><div class="label">Gross sales</div><div class="value muted-num">' + fmtMoney(totalGross) + '</div></div>' +
        '</div>' +
      '</div>';

    const chevron = '<svg class="chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 6 15 12 9 18"></polyline></svg>';

    const panels = byAuthor.length
      ? '<div class="ry-admin-list">' +
          byAuthor.map(r => {
            const linkedName = '<a href="?author=' + encodeURIComponent(r.author_key) + '" data-author-link="1">' +
              escapeHtml(r.author || '(none)') + '</a>';
            const nameWithLink = r.linked
              ? linkedName
              : linkedName + '<span class="no-owner">(no matching user)</span>';
            return '<div class="ry-author-panel" data-author-key="' + escapeHtml(r.author_key) + '">' +
              '<div class="ry-author-header">' +
                '<div class="credit-name">' + nameWithLink + '</div>' +
                '<div class="col">Owed<span class="num owed">' + fmtMoney(r.owed_cents) + '</span></div>' +
                '<div class="col">Gross<span class="num">' + fmtMoney(r.gross_cents) + '</span></div>' +
                '<div class="col">Units<span class="num">' + fmtNum(r.units) + '</span></div>' +
                chevron +
              '</div>' +
              '<div class="ry-author-body" data-body-for="' + escapeHtml(r.author_key) + '">' +
                '<div class="ry-empty">Loading…</div>' +
              '</div>' +
            '</div>';
          }).join('') +
        '</div>'
      : '<div class="ry-empty">No shipped items with an authored product yet.</div>';

    mount.innerHTML = hero + panels;
  }

  function renderAuthorItems(bodyEl, payload) {
    const items = (payload && payload.items) || [];
    if (!items.length) {
      bodyEl.innerHTML = '<div class="ry-empty">No shipped items for this author yet.</div>';
      return;
    }
    bodyEl.innerHTML =
      '<div class="scroll-y"><table class="ry-table">' +
        '<thead><tr>' +
          '<th>Shipped</th>' +
          '<th>Platform</th>' +
          '<th>Title</th>' +
          '<th class="col-num">Qty</th>' +
          '<th class="col-num">Earned</th>' +
        '</tr></thead><tbody>' +
        items.map(it =>
          '<tr>' +
            '<td>' + fmtDate(it.shipped_at) + '</td>' +
            '<td>' + platformPill(it.platform) + '</td>' +
            '<td>' + escapeHtml(it.title || '') + '</td>' +
            '<td class="col-num">' + fmtNum(it.quantity) + '</td>' +
            '<td class="col-num">' + fmtMoney(it.royalty_cents) + '</td>' +
          '</tr>'
        ).join('') +
      '</tbody></table></div>';
  }

  async function toggleAuthorPanel(panel) {
    const key = panel.getAttribute('data-author-key');
    const body = panel.querySelector('.ry-author-body');
    const wasExpanded = panel.classList.contains('expanded');
    panel.classList.toggle('expanded');
    if (wasExpanded || !body) return;

    if (_authorItemsCache[key]) {
      renderAuthorItems(body, _authorItemsCache[key]);
      return;
    }
    body.innerHTML = '<div class="ry-empty">Loading…</div>';
    try {
      const res = await fetch('/api/royalties/admin/author?key=' + encodeURIComponent(key));
      if (!res.ok) throw new Error('http ' + res.status);
      const payload = await res.json();
      _authorItemsCache[key] = payload;
      renderAuthorItems(body, payload);
    } catch (e) {
      body.innerHTML = '<div class="ry-empty">Couldn\'t load items — try again.</div>';
    }
  }

  // Delegated click handler — survives renderAdmin re-renders. Author-name
  // anchors inside the header navigate to the deep-dive page; we let the
  // browser handle that and skip the expand toggle for those clicks.
  document.addEventListener('click', (e) => {
    if (e.target.closest('a[data-author-link]')) return;
    const header = e.target.closest('.ry-author-header');
    if (!header) return;
    const panel = header.closest('.ry-author-panel');
    if (panel) toggleAuthorPanel(panel);
  });

  // Admin deep-dive on a single author. Same products + sales tables the
  // collab "me" view shows, plus a hero with admin-only revenue.
  function renderAdminAuthorDetail(data) {
    const products = data.products || [];
    const items = data.items || [];
    const summary = data.summary || { units: 0, royalty_cents: 0, gross_cents: 0 };
    const policy = data.policy || { rate_pct: 5 };
    // Populate product index + default policy so the contract modal click
    // handler (defined for the collab view) works on this page too.
    _defaultPolicy = policy;
    _productIndex = Object.fromEntries(products.map(p => [p.id, p]));

    const author = escapeHtml(data.author || '(unknown)');
    const hero =
      '<a class="ry-back-link" href="royalties.html">&larr; All authors</a>' +
      '<div class="ry-hero">' +
        '<div class="ry-eyebrow">Author deep-dive</div>' +
        '<div class="ry-title">' + author + '</div>' +
        '<div class="ry-sub">Royalties at the current policy rate of <strong>' + policy.rate_pct + '%</strong>. Admin view — includes gross revenue alongside the same product + sales breakdown the author sees.</div>' +
        '<div class="ry-stats cols-3">' +
          '<div class="ry-stat"><div class="label">Gross sales</div><div class="value muted-num">' + fmtMoney(summary.gross_cents) + '</div></div>' +
          '<div class="ry-stat"><div class="label">Royalties owed</div><div class="value">' + fmtMoney(summary.royalty_cents) + '</div></div>' +
          '<div class="ry-stat"><div class="label">Units sold</div><div class="value muted-num">' + fmtNum(summary.units) + '</div></div>' +
        '</div>' +
      '</div>';

    const productsPanelHtml = productsPanel(products, policy, 'Products');
    const itemsPanelHtml = items.length
      ? salesPanel(items, 'Sales')
      : '<div class="ry-empty">No shipped items for this author yet.</div>';

    mount.innerHTML = hero + productsPanelHtml + itemsPanelHtml;
  }

  // ---- entrypoint ----------------------------------------------------------
  setLoading();

  // Admin can drill into a specific author via ?author=<key>. Non-admins who
  // hit that URL fall through to their own /me view (the endpoint guards on
  // role anyway).
  const params = new URLSearchParams(window.location.search);
  const authorKey = params.get('author');

  fetch('/api/auth/me').then(async (r) => {
    if (!r.ok) return; // shell.js already redirects to login
    const me = await r.json();
    const name = me.user && (me.user.display_name || me.user.username);
    const isAdmin = me.capabilities && me.capabilities.isAdmin;

    if (isAdmin && authorKey) {
      const data = await fetch('/api/royalties/admin/author-detail?key=' + encodeURIComponent(authorKey))
        .then(x => x.ok ? x.json() : null);
      if (!data) {
        mount.innerHTML = '<div class="ry-empty">Couldn\'t load author — <a href="royalties.html">back to all authors</a>.</div>';
        return;
      }
      renderAdminAuthorDetail(data);
    } else if (isAdmin) {
      const data = await fetch('/api/royalties/admin').then(x => x.ok ? x.json() : null);
      renderAdmin(data);
    } else {
      const data = await fetch('/api/royalties/me').then(x => x.ok ? x.json() : null);
      if (!data || !data.products || !data.products.length) {
        renderEmptyCollab(name);
      } else {
        renderCollab(data, name);
      }
    }
  }).catch(() => {
    mount.innerHTML = '<div class="ry-empty">Couldn\'t load royalties — try refreshing.</div>';
  });
})();

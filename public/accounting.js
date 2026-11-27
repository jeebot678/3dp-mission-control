/* Accounting page — QuickBooks integration + ledger cross-check.
 *
 * Two data sources rendered side-by-side:
 *   1. QuickBooks P&L (from /api/accounting/summary's `quickbooks` field)
 *   2. Orders ledger summary (from the same response's `ledger` field)
 *
 * Connection card pulls QB status from /api/tokens/status. Reconnect button
 * opens a modal with a single URL paste — page parses, POSTs to
 * /api/integrations/quickbooks/exchange, server runs the exchange.
 */
(function () {
  // --- Helpers -------------------------------------------------------------

  function fmtMoney(value, currency) {
    if (value == null || isNaN(value)) return '—';
    const cur = currency || 'USD';
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: cur, maximumFractionDigits: 2 }).format(Number(value));
  }
  function fmtDate(d) {
    return d.toISOString().slice(0, 10);
  }
  function todayLocal() {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d;
  }
  function ymdToDate(s) {
    const [y, m, d] = s.split('-').map(Number);
    return new Date(y, m - 1, d);
  }

  // Map a preset key to {from, to} as YYYY-MM-DD strings.
  function presetRange(preset) {
    const today = todayLocal();
    const y = today.getFullYear();
    const m = today.getMonth();
    if (preset === 'this-month') {
      return { from: fmtDate(new Date(y, m, 1)), to: fmtDate(today) };
    }
    if (preset === 'last-month') {
      const start = new Date(y, m - 1, 1);
      const end = new Date(y, m, 0);
      return { from: fmtDate(start), to: fmtDate(end) };
    }
    if (preset === 'ytd') {
      return { from: fmtDate(new Date(y, 0, 1)), to: fmtDate(today) };
    }
    if (preset === 'last-30') {
      const start = new Date(today); start.setDate(start.getDate() - 29);
      return { from: fmtDate(start), to: fmtDate(today) };
    }
    return null;
  }

  function escapeHtml(s) {
    if (s == null) return '';
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  /**
   * Render an error box that includes a Reconnect button. We don't try to
   * sniff for auth-specific errors — if a QB call is failing for any reason,
   * a reconnect option is the recovery path the user is most likely to need.
   */
  function renderQbErrorBox(message) {
    return `<div class="err-box" style="display:flex;align-items:center;gap:12px;justify-content:space-between;flex-wrap:wrap;">
        <span>${escapeHtml(message)}</span>
        <button class="btn" data-reconnect="1">Reconnect QuickBooks</button>
      </div>`;
  }

  // Delegated click handler — any data-reconnect button anywhere on the page
  // opens the reconnect modal. Defined once at module load.
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-reconnect]');
    if (btn) openReconnectModal();
  });

  // --- Reconnect modal -----------------------------------------------------

  // The reconnect modal is hidden by default — it's only opened from the
  // inline "Reconnect" button that appears in QB error boxes when an API
  // call fails with what looks like an auth error.

  // Module-scoped poller handle so cancel/close can stop it.
  let rcPollHandle = null;
  let rcPollDeadline = 0;

  function setReconnectStage(stage) {
    document.getElementById('rc-stage-start').style.display = stage === 'start' ? '' : 'none';
    document.getElementById('rc-stage-waiting').style.display = stage === 'waiting' ? '' : 'none';
  }

  function openReconnectModal() {
    document.getElementById('rc-err').textContent = '';
    setReconnectStage('start');
    document.getElementById('reconnect-overlay').style.display = 'flex';
  }

  function closeReconnectModal() {
    document.getElementById('reconnect-overlay').style.display = 'none';
    if (rcPollHandle) { clearTimeout(rcPollHandle); rcPollHandle = null; }
  }

  /**
   * Poll /api/tokens/status until QuickBooks flips to valid (callback finished
   * server-side via Pipedream redirect → /api/integrations/quickbooks/callback)
   * or the 5-minute window times out. Re-checks every 2 seconds.
   */
  function startStatusPolling() {
    rcPollDeadline = Date.now() + 5 * 60 * 1000;
    const tick = async () => {
      try {
        const r = await fetch('/api/tokens/status');
        const data = await r.json().catch(() => ({}));
        const qb = data.quickbooks || {};
        if (qb.valid) {
          // Connection succeeded — close modal and refresh page data.
          closeReconnectModal();
          loadSummary();
          loadAccounts();
          return;
        }
      } catch { /* network blip — keep polling */ }
      if (Date.now() > rcPollDeadline) {
        document.getElementById('rc-err').textContent = 'Timed out waiting for authorization. Try again.';
        setReconnectStage('start');
        return;
      }
      rcPollHandle = setTimeout(tick, 2000);
    };
    rcPollHandle = setTimeout(tick, 2000);
  }

  async function rcOpenAuthorize() {
    const errEl = document.getElementById('rc-err');
    errEl.textContent = '';
    try {
      const r = await fetch('/api/integrations/quickbooks/start');
      if (!r.ok) {
        const e = await r.json().catch(() => ({}));
        throw new Error(e.error || 'HTTP ' + r.status);
      }
      const { authorizeUrl } = await r.json();
      window.open(authorizeUrl, '_blank', 'noopener');
      setReconnectStage('waiting');
      startStatusPolling();
    } catch (e) {
      errEl.textContent = 'Could not start auth: ' + e.message;
    }
  }

  // --- Summary fetch + render ---------------------------------------------

  function activeRange() {
    const from = document.getElementById('filter-from').value;
    const to = document.getElementById('filter-to').value;
    return { from, to };
  }

  function setRange(from, to) {
    document.getElementById('filter-from').value = from;
    document.getElementById('filter-to').value = to;
  }

  function setActivePreset(preset) {
    document.querySelectorAll('.quick-range').forEach(b => {
      b.classList.toggle('is-active', b.getAttribute('data-preset') === preset);
    });
  }

  /**
   * Compose an SVG pie chart from an array of segments. Each segment:
   *   { label: string, value: number, color: string }
   * Returns an HTML string with the pie + a legend.
   *
   * If all values are zero or the array is empty, renders a hollow placeholder
   * circle and a single muted legend row — keeps the layout stable.
   */
  function renderPie(segments, opts = {}) {
    const cur = opts.currency || 'USD';
    const total = segments.reduce((s, x) => s + (x.value || 0), 0);
    const size = 240;
    const cx = size / 2;
    const cy = size / 2;
    const r = (size / 2) - 4;

    let svgInner;
    if (total <= 0) {
      svgInner = `<circle class="pie-empty-circle" cx="${cx}" cy="${cy}" r="${r}"/>`;
    } else if (segments.length === 1) {
      // Single segment is just a full circle — SVG arcs can't draw a 360°
      // arc as a single path so special-case it.
      svgInner = `<circle class="pie-slice" cx="${cx}" cy="${cy}" r="${r}" fill="${segments[0].color}"/>`;
    } else {
      // Walk the segments, emitting one arc path per slice.
      let theta = -Math.PI / 2; // start at 12 o'clock
      svgInner = segments.map(s => {
        if (s.value <= 0) return '';
        const sweep = (s.value / total) * 2 * Math.PI;
        const x0 = cx + r * Math.cos(theta);
        const y0 = cy + r * Math.sin(theta);
        const x1 = cx + r * Math.cos(theta + sweep);
        const y1 = cy + r * Math.sin(theta + sweep);
        const largeArc = sweep > Math.PI ? 1 : 0;
        const d = `M ${cx} ${cy} L ${x0} ${y0} A ${r} ${r} 0 ${largeArc} 1 ${x1} ${y1} Z`;
        theta += sweep;
        return `<path class="pie-slice" d="${d}" fill="${s.color}"><title>${escapeHtml(s.label)}: ${fmtMoney(s.value, cur)}</title></path>`;
      }).join('');
    }

    const legendRows = segments.length === 0
      ? `<div class="legend-row is-empty">
           <span class="legend-swatch" style="background:rgba(255,255,255,0.1);"></span>
           <span class="legend-name">No data in this period</span>
           <span class="legend-pct"></span>
           <span class="legend-amount">${fmtMoney(0, cur)}</span>
         </div>`
      : segments.map(s => {
          const pct = total > 0 ? (s.value / total) * 100 : 0;
          const empty = s.value <= 0;
          return `<div class="legend-row${empty ? ' is-empty' : ''}">
            <span class="legend-swatch" style="background:${s.color};"></span>
            <span class="legend-name" title="${escapeHtml(s.label)}">${escapeHtml(s.label)}</span>
            <span class="legend-pct">${pct.toFixed(1)}%</span>
            <span class="legend-amount">${fmtMoney(s.value, cur)}</span>
          </div>`;
        }).join('');

    return `
      <div class="pie-row">
        <svg class="pie-svg" viewBox="0 0 ${size} ${size}" role="img" aria-label="${escapeHtml(opts.ariaLabel || 'Pie chart')}">
          ${svgInner}
        </svg>
        <div class="legend">
          ${legendRows}
          <div class="legend-divider"></div>
          <div class="legend-total">
            <span></span>
            <span class="legend-name">Total</span>
            <span class="legend-pct"></span>
            <span class="legend-amount">${fmtMoney(total, cur)}</span>
          </div>
        </div>
      </div>
    `;
  }

  // Color palettes. Income uses the same hues as the platform pills used
  // elsewhere in the app for consistency. Expense colors are picked from a
  // fixed palette in order — same category always gets the same color across
  // refreshes, which keeps the eye anchored.
  const PLATFORM_COLORS = {
    etsy: '#ff9a4a',
    ebay: '#5ab0ff',
    medusa: '#c29bff',
    tiktok: '#5fe5d0',
  };
  const EXPENSE_PALETTE = [
    '#ff9c80', '#ffbf3a', '#7aa8ff', '#c29bff', '#5fe5d0',
    '#6ddb8f', '#ff7ab8', '#a4d97a', '#88c4ff', '#ffa57a',
    '#bda0ff', '#7adfd1', '#ffd166', '#ef8a8a', '#9bbcff',
  ];

  async function loadSummary() {
    const { from, to } = activeRange();
    if (!from || !to) return;

    const errBox = document.getElementById('summary-error');
    errBox.innerHTML = '';
    document.getElementById('hero-income').textContent = '…';
    document.getElementById('hero-expenses').textContent = '…';
    document.getElementById('hero-net').textContent = '…';
    document.getElementById('hero-draws').textContent = '…';
    document.getElementById('income-content').innerHTML = '<div class="empty">Loading…</div>';
    document.getElementById('expenses-content').innerHTML = '<div class="empty">Loading…</div>';

    try {
      const r = await fetch(`/api/accounting/summary?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || 'HTTP ' + r.status);
      renderHero(data);
      renderIncome(data.income, data.currency);
      renderExpenses(data.expenses, data.currency);
      if (data.syncState) updateSyncIndicator(data.syncState);
    } catch (e) {
      errBox.innerHTML = `<div class="err-box">Couldn't load summary: ${escapeHtml(e.message)}</div>`;
    }
  }

  function renderHero(data) {
    const cur = data.currency || 'USD';
    const incomeEl = document.getElementById('hero-income');
    const expensesEl = document.getElementById('hero-expenses');
    const netEl = document.getElementById('hero-net');
    const incomeSubEl = document.getElementById('hero-income-sub');
    const expensesSubEl = document.getElementById('hero-expenses-sub');

    if (data.income?.error) {
      incomeEl.textContent = '—';
      incomeSubEl.textContent = data.income.error;
    } else {
      const dollars = (data.income.totalCents || 0) / 100;
      incomeEl.textContent = fmtMoney(dollars, cur);
      const orderInfo = data.income.ordersPlaced != null
        ? `${data.income.ordersPlaced} orders placed · post-platform-fees revenue`
        : 'post-platform-fees revenue from analytics';
      incomeSubEl.textContent = orderInfo;
    }

    if (data.expenses?.notSynced) {
      expensesEl.textContent = '—';
      expensesSubEl.textContent = 'Not synced — click Sync with QuickBooks';
    } else if (data.expenses?.error) {
      expensesEl.textContent = '—';
      expensesSubEl.textContent = data.expenses.error;
    } else {
      // Expenses are outflows — display as a negative number so the minus
      // sign matches the red color treatment.
      expensesEl.textContent = fmtMoney(-data.expenses.total, cur);
      expensesSubEl.textContent = `COGS ${fmtMoney(-data.expenses.cogsTotal, cur)} + Operating ${fmtMoney(-data.expenses.opexTotal, cur)}`;
    }

    if (data.net != null) {
      netEl.textContent = fmtMoney(data.net, cur);
      netEl.style.color = data.net >= 0 ? '#6ddb8f' : '#ff9c80';
    } else {
      netEl.textContent = '—';
    }

    // Owner draws — server returns bank-side net (positive = into business,
    // negative = out). Display the bank-side number directly so the sign
    // matches the bank account's perspective: a draw shows as -$X (red),
    // a contribution shows as +$X (green).
    const drawsEl = document.getElementById('hero-draws');
    const drawsSubEl = document.getElementById('hero-draws-sub');
    const od = data.ownerDraws;
    if (od?.notSynced) {
      drawsEl.textContent = '—';
      drawsEl.style.color = '';
      drawsSubEl.textContent = 'Not synced — click Sync with QuickBooks';
    } else if (!od || od.error) {
      drawsEl.textContent = '—';
      drawsEl.style.color = '';
      drawsSubEl.textContent = od?.error || 'no owner-equity activity in this period';
    } else {
      const odNet = od.net || 0;
      drawsEl.textContent = fmtMoney(odNet, od.currency || cur);
      drawsEl.style.color = odNet < 0 ? '#ff9c80' : (odNet > 0 ? '#6ddb8f' : '#ffbf3a');
      const accts = (od.accounts || []).filter(a => Math.abs(a.amount || 0) > 0.005);
      if (accts.length === 0) {
        drawsSubEl.textContent = 'no owner-equity activity in this period';
      } else if (odNet < 0) {
        drawsSubEl.textContent = `net withdrawn across ${accts.length} equity ${accts.length === 1 ? 'account' : 'accounts'}`;
      } else if (odNet > 0) {
        drawsSubEl.textContent = `net contributed across ${accts.length} equity ${accts.length === 1 ? 'account' : 'accounts'}`;
      } else {
        drawsSubEl.textContent = 'draws and contributions cancelled out';
      }
    }
  }

  function renderIncome(income, currency) {
    const root = document.getElementById('income-content');
    if (income?.error) {
      root.innerHTML = renderQbErrorBox(income.error);
      return;
    }
    const segments = (income.byPlatform || []).map(p => ({
      label: p.platform.charAt(0).toUpperCase() + p.platform.slice(1),
      value: p.postFeesCents / 100,
      color: PLATFORM_COLORS[p.platform] || '#888',
    }));
    root.innerHTML = renderPie(segments, { currency, ariaLabel: 'Income by platform' });
  }

  function renderExpenses(expenses, currency) {
    const root = document.getElementById('expenses-content');
    if (expenses?.notSynced) {
      root.innerHTML = renderNotSyncedEmpty('No expense data yet — sync with QuickBooks to load.');
      return;
    }
    if (expenses?.error) {
      root.innerHTML = renderQbErrorBox(expenses.error);
      return;
    }
    const cur = currency || expenses.currency || 'USD';
    // Top 12 categories by amount; bucket the rest into "Other" so the pie
    // stays readable. QB Ledger setups with very flat charts of accounts
    // typically have <10 leaf accounts, so this rarely fires.
    const allCats = expenses.byCategory || [];
    const visible = allCats.slice(0, 12);
    const otherTotal = allCats.slice(12).reduce((s, c) => s + (c.amount || 0), 0);
    const segments = visible.map((c, i) => ({
      label: c.name + (c.section === 'COGS' ? ' (COGS)' : ''),
      value: c.amount,
      color: EXPENSE_PALETTE[i % EXPENSE_PALETTE.length],
    }));
    if (otherTotal > 0) {
      segments.push({
        label: `Other (${allCats.length - 12} categories)`,
        value: otherTotal,
        color: 'rgba(255,255,255,0.25)',
      });
    }
    root.innerHTML = renderPie(segments, { currency: cur, ariaLabel: 'Expenses by category' });
  }

  // --- Account tabs + transaction explorer --------------------------------
  //
  // Three fixed tabs (Combined / Bank / Credit Card). The accounts list is
  // fetched on load and used to resolve which IDs each tab should request.
  // The "Combined" tab passes both account IDs to the transactions endpoint,
  // and the response carries a per-row accountName/accountType so we can show
  // an Account column.

  let accountsCache = null;       // [{id, name, type, currentBalance, currency}, ...]
  let activeView = 'combined';    // 'combined' | 'bank' | 'card'
  let lastTransactions = [];      // most recently rendered txns — used for tag suggestions

  function bankAccount() { return (accountsCache || []).find(a => a.type === 'Bank'); }
  function cardAccount() { return (accountsCache || []).find(a => a.type === 'Credit Card'); }

  function activeAccountIds() {
    const bank = bankAccount();
    const card = cardAccount();
    if (activeView === 'combined') return [bank?.id, card?.id].filter(Boolean);
    if (activeView === 'bank') return bank ? [bank.id] : [];
    if (activeView === 'card') return card ? [card.id] : [];
    return [];
  }

  async function loadAccounts() {
    const tabsEl = document.getElementById('acct-tabs');
    try {
      const r = await fetch('/api/accounting/accounts');
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || 'HTTP ' + r.status);
      accountsCache = data.accounts || [];
      if (accountsCache.length === 0) {
        tabsEl.innerHTML = '<div class="empty" style="width:100%;">Local QuickBooks ledger is empty — click <b>Sync with QuickBooks</b> to load accounts.</div>';
        document.getElementById('tx-content').innerHTML = renderNotSyncedEmpty('No transactions yet — sync to load.');
        return;
      }
      renderAccountTabs();
      loadTransactions();
    } catch (e) {
      tabsEl.innerHTML = renderQbErrorBox(`Couldn't load accounts: ${e.message}`);
    }
  }

  function renderAccountTabs() {
    const tabsEl = document.getElementById('acct-tabs');
    const bank = bankAccount();
    const card = cardAccount();
    const tabs = [
      { id: 'combined', name: 'Combined', meta: 'Bank + Credit Card' },
      { id: 'bank',     name: bank?.name || 'Bank',           meta: bank ? `Bank · ${fmtMoney(bank.currentBalance, bank.currency)}` : 'No bank account' },
      { id: 'card',     name: card?.name || 'Credit Card',    meta: card ? `Credit Card · ${fmtMoney(card.currentBalance, card.currency)}` : 'No credit card' },
    ];
    tabsEl.innerHTML = tabs.map(t => {
      const active = t.id === activeView ? ' is-active' : '';
      return `
        <button class="acct-tab${active}" data-view="${escapeHtml(t.id)}">
          <span class="tab-name">${escapeHtml(t.name)}</span>
          <span class="tab-meta">${escapeHtml(t.meta)}</span>
        </button>
      `;
    }).join('');
    tabsEl.querySelectorAll('.acct-tab').forEach(btn => {
      btn.addEventListener('click', () => {
        activeView = btn.getAttribute('data-view');
        renderAccountTabs();
        loadTransactions();
      });
    });
  }

  async function loadTransactions() {
    const ids = activeAccountIds();
    if (ids.length === 0) {
      document.getElementById('tx-content').innerHTML = '<div class="empty">No accounts to load.</div>';
      return;
    }
    const { from, to } = activeRange();
    if (!from || !to) return;

    const root = document.getElementById('tx-content');
    const periodEl = document.getElementById('tx-period');
    periodEl.textContent = `· ${from} → ${to}`;
    root.innerHTML = '<div class="empty">Loading…</div>';

    try {
      const url = `/api/accounting/transactions?accountIds=${encodeURIComponent(ids.join(','))}`
        + `&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
      const r = await fetch(url);
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || 'HTTP ' + r.status);
      renderTransactions(data);
    } catch (e) {
      root.innerHTML = renderQbErrorBox(e.message);
    }
  }

  function renderTransactions(data) {
    const root = document.getElementById('tx-content');
    const cur = data.currency || 'USD';
    const totals = data.totals || { count: 0, inflow: 0, outflow: 0, net: 0 };
    const txs = data.transactions || [];
    lastTransactions = txs;
    const showAccountColumn = activeView === 'combined';

    if (txs.length === 0) {
      // Could be either: (a) genuinely no txns this period, or (b) we haven't
      // synced this account/range yet. Either way, "click Sync" is the right
      // affordance — a successful sync that yields zero rows still shows a
      // synced timestamp afterward, so the user can tell the difference.
      root.innerHTML = renderNotSyncedEmpty('No transactions for this period — sync to confirm or load.');
      return;
    }

    const rows = txs.map(t => {
      const amtClass = t.amount >= 0 ? 'amt-pos' : 'amt-neg';
      const amtStr = (t.amount >= 0 ? '+' : '') + fmtMoney(t.amount, cur);
      const acctCell = showAccountColumn
        ? `<td class="col-acct"><span class="acct-pill acct-pill-${t.accountType === 'Credit Card' ? 'card' : 'bank'}">${escapeHtml(t.accountName || '')}</span></td>`
        : '';
      // Prefer the line-derived categories list (resolved server-side from
      // each txn's Line array). Falls back to the report's Split column if
      // enrichment didn't return anything for this row.
      const catText = (Array.isArray(t.categories) && t.categories.length)
        ? t.categories.join(' · ')
        : (t.splitAccount && t.splitAccount !== '-Split-' ? t.splitAccount : '');
      const catCell = catText
        ? `<span title="${escapeHtml(catText)}">${escapeHtml(catText)}</span>`
        : '<span class="empty-cat">—</span>';
      // Tag cell is editable. Click the chip → input. Saves on blur or Enter.
      // Only rows with a stable txnId are taggable; without one, persistence
      // would be ambiguous between QB pulls.
      const taggable = !!t.txnId;
      const tagInner = t.tag
        ? `<span class="tx-tag-display" data-role="tag-display">${escapeHtml(t.tag)}</span>`
        : `<span class="tx-tag-display is-empty" data-role="tag-display">add tag</span>`;
      const tagCell = taggable
        ? `<td class="col-tag" data-txn-type="${escapeHtml(t.type)}" data-txn-id="${escapeHtml(t.txnId)}">${tagInner}</td>`
        : `<td class="col-tag"><span class="muted">—</span></td>`;
      return `
        <tr>
          <td class="col-date">${escapeHtml(t.date)}</td>
          ${acctCell}
          <td class="col-type">${escapeHtml(t.type)}</td>
          <td>${escapeHtml(t.name) || '<span class="muted">—</span>'}</td>
          <td class="col-split">${catCell}</td>
          ${tagCell}
          <td class="col-memo" title="${escapeHtml(t.memo)}">${escapeHtml(t.memo)}</td>
          <td class="num ${amtClass}">${amtStr}</td>
        </tr>
      `;
    }).join('');

    const acctHeader = showAccountColumn ? '<th>Account</th>' : '';

    root.innerHTML = `
      <div class="tx-totals">
        <div class="tx-total"><div class="label">Transactions</div><div class="value">${totals.count}</div></div>
        <div class="tx-total"><div class="label">Inflow</div><div class="value in">${fmtMoney(totals.inflow, cur)}</div></div>
        <div class="tx-total"><div class="label">Outflow</div><div class="value out">${fmtMoney(totals.outflow, cur)}</div></div>
        <div class="tx-total"><div class="label">Net</div><div class="value net">${fmtMoney(totals.net, cur)}</div></div>
      </div>
      <div class="tx-scroll">
        <table class="tx-tbl">
          <thead>
            <tr>
              <th>Date</th>
              ${acctHeader}
              <th>Type</th>
              <th>Payee / Source</th>
              <th>Category</th>
              <th class="col-tag">Tag</th>
              <th>Memo</th>
              <th class="num">Amount</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `;
    wireTagEditing(root);
  }

  // Clicking a tag chip opens a popup modal — keeps the table layout fixed
  // (an inline input would expand the column). Modal collects an existing
  // tag from the suggestions list or accepts a new one via the text field.
  let tagEditState = null;

  function wireTagEditing(root) {
    root.addEventListener('click', (e) => {
      const display = e.target.closest('[data-role="tag-display"]');
      if (!display) return;
      const cell = display.closest('.col-tag');
      if (!cell) return;
      const txnType = cell.getAttribute('data-txn-type');
      const txnId = cell.getAttribute('data-txn-id');
      if (!txnType || !txnId) return;
      const current = display.classList.contains('is-empty') ? '' : display.textContent;
      openTagModal({ cell, txnType, txnId, current });
    });
  }

  function uniqueTags() {
    const set = new Set();
    for (const t of lastTransactions) {
      if (t.tag) set.add(t.tag);
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }

  function openTagModal({ cell, txnType, txnId, current }) {
    tagEditState = { cell, txnType, txnId, current };
    const overlay = document.getElementById('tag-overlay');
    const ctx = document.getElementById('tag-context');
    const input = document.getElementById('tag-input');
    const sugg = document.getElementById('tag-suggestions');
    const clearBtn = document.getElementById('tag-clear');

    // Look up the row's payee/source for context. Falls back to the txn id.
    const row = cell.closest('tr');
    const payee = row?.querySelector('td:nth-child(' + (activeView === 'combined' ? 4 : 3) + ')')?.textContent?.trim();
    ctx.innerHTML = current
      ? `Currently tagged <strong>${escapeHtml(current)}</strong>${payee ? ' · ' + escapeHtml(payee) : ''}`
      : `${payee ? escapeHtml(payee) : 'Untagged transaction'}`;

    input.value = current || '';
    clearBtn.hidden = !current;

    const tags = uniqueTags();
    if (tags.length === 0) {
      sugg.innerHTML = '<div class="tag-suggestions-empty">No tags yet — type one below.</div>';
    } else {
      sugg.innerHTML = tags.map(tag => {
        const active = tag === current ? ' is-active' : '';
        return `<button type="button" class="tag-suggestion${active}" data-tag="${escapeHtml(tag)}">${escapeHtml(tag)}</button>`;
      }).join('');
    }

    overlay.classList.add('is-open');
    setTimeout(() => input.focus(), 0);
  }

  function closeTagModal() {
    document.getElementById('tag-overlay').classList.remove('is-open');
    tagEditState = null;
  }

  async function commitTag(newTag) {
    if (!tagEditState) return;
    const { cell, txnType, txnId, current } = tagEditState;
    const tag = (newTag || '').trim();
    if (tag === (current || '').trim()) { closeTagModal(); return; }
    try {
      const r = await fetch('/api/accounting/transaction-tag', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ txnType, txnId, tag }),
      });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        throw new Error(d.error || 'HTTP ' + r.status);
      }
      // Update the cell in place and the cached transaction so the next
      // suggestions list reflects the change immediately.
      cell.innerHTML = tag
        ? `<span class="tx-tag-display" data-role="tag-display">${escapeHtml(tag)}</span>`
        : `<span class="tx-tag-display is-empty" data-role="tag-display">add tag</span>`;
      const cached = lastTransactions.find(t => String(t.txnId) === String(txnId) && t.type === txnType);
      if (cached) cached.tag = tag;
      closeTagModal();
    } catch (err) {
      alert('Could not save tag: ' + err.message);
    }
  }

  function wireTagModal() {
    const overlay = document.getElementById('tag-overlay');
    const input = document.getElementById('tag-input');
    const sugg = document.getElementById('tag-suggestions');
    document.getElementById('tag-cancel').addEventListener('click', closeTagModal);
    document.getElementById('tag-clear').addEventListener('click', () => commitTag(''));
    document.getElementById('tag-save').addEventListener('click', () => commitTag(input.value));
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeTagModal(); });
    sugg.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-tag]');
      if (!btn) return;
      input.value = btn.getAttribute('data-tag');
      commitTag(input.value);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); commitTag(input.value); }
      else if (e.key === 'Escape') { e.preventDefault(); closeTagModal(); }
    });
  }

  /**
   * Re-render every panel from the LOCAL ledger. No QuickBooks call. Cheap.
   * Use this after editing tags, switching ranges, etc. The "Sync with
   * QuickBooks" button is what actually pulls fresh data from QB.
   */
  async function refreshAll() {
    const btn = document.getElementById('btn-refresh');
    btn.disabled = true;
    btn.textContent = 'Refreshing…';
    try {
      await Promise.all([loadSummary(), loadTransactions(), loadAccounts()]);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Refresh';
    }
  }

  // --- Sync with QuickBooks ------------------------------------------------

  /**
   * Pull fresh data from QuickBooks into the local ledger for the active
   * date range. Each slice (accounts/transactions/p&l/owner-draws) succeeds
   * or fails independently; partial failures are surfaced via the inline
   * sync-warning banner AND a toast.
   */
  async function syncWithQb() {
    const btn = document.getElementById('btn-sync');
    btn.disabled = true;
    btn.textContent = 'Syncing…';
    const { from, to } = activeRange();
    try {
      const r = await fetch('/api/accounting/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from, to }),
      });
      const data = await r.json();
      if (!r.ok) {
        showSyncWarning('error', `Sync failed: ${data.error || 'HTTP ' + r.status}`);
        showToast('error', 'Sync failed', data.error || 'HTTP ' + r.status);
        return;
      }
      // Render warning + toast based on slice status
      if (data.status === 'ok') {
        clearSyncWarning();
        showToast('ok', 'Sync complete', `All slices refreshed in ${(data.durationMs / 1000).toFixed(1)}s.`);
      } else if (data.status === 'partial') {
        const failed = Object.entries(data.slices).filter(([, s]) => !s.ok);
        showSyncWarning('partial', 'Partial sync: some slices failed.', failed);
        showToast('partial', 'Partial sync',
          `${failed.length} slice${failed.length === 1 ? '' : 's'} failed — see banner above for details.`);
      } else {
        const failed = Object.entries(data.slices).filter(([, s]) => !s.ok);
        showSyncWarning('error', 'Sync failed across all slices.', failed);
        showToast('error', 'Sync failed', 'No slices succeeded — check QuickBooks connection.');
      }
      // Repaint everything from the now-fresh ledger.
      await Promise.all([loadSummary(), loadTransactions(), loadAccounts()]);
    } catch (e) {
      showSyncWarning('error', `Sync failed: ${e.message}`);
      showToast('error', 'Sync failed', e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Sync with QuickBooks';
    }
  }

  function updateSyncIndicator(state) {
    const el = document.getElementById('sync-indicator');
    if (!el) return;
    if (!state || !state.lastSyncAt) {
      el.textContent = 'Never synced';
      el.style.color = '';
      return;
    }
    const ago = humanizeAgo(state.lastSyncAt);
    const status = state.lastStatus || 'ok';
    const label = status === 'ok' ? 'Synced'
                : status === 'partial' ? 'Partial sync'
                : 'Sync failed';
    el.textContent = `${label} ${ago}`;
    el.style.color = status === 'ok' ? '#8aeaa8'
                   : status === 'partial' ? '#ffd089'
                   : '#ffb1a4';
  }

  function humanizeAgo(ts) {
    const diff = Date.now() - ts;
    if (diff < 60_000) return 'just now';
    const mins = Math.floor(diff / 60_000);
    if (mins < 60) return `${mins} min ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    const days = Math.floor(hrs / 24);
    return `${days}d ago`;
  }

  function renderNotSyncedEmpty(msg) {
    return `<div class="not-synced-empty">
      ${escapeHtml(msg)}
      <div><button class="btn primary" onclick="document.getElementById('btn-sync').click()">Sync with QuickBooks</button></div>
    </div>`;
  }

  // --- Sync warning banner + toast -----------------------------------------

  function showSyncWarning(kind, message, failedSlices) {
    const slot = document.getElementById('sync-warning-slot');
    if (!slot) return;
    const detailsHtml = (failedSlices && failedSlices.length > 0)
      ? `<ul>${failedSlices.map(([name, s]) =>
          `<li><b>${escapeHtml(name)}</b>: ${escapeHtml(s.error || 'unknown error')}</li>`
        ).join('')}</ul>`
      : '';
    slot.innerHTML = `
      <div class="sync-warning kind-${escapeHtml(kind)}">
        <div>
          <div>${escapeHtml(message)}</div>
          ${detailsHtml}
        </div>
        <button class="close" aria-label="Dismiss" onclick="document.getElementById('sync-warning-slot').innerHTML=''">&times;</button>
      </div>
    `;
  }

  function clearSyncWarning() {
    const slot = document.getElementById('sync-warning-slot');
    if (slot) slot.innerHTML = '';
  }

  let toastTimer = null;
  function showToast(kind, title, body) {
    const el = document.getElementById('acct-toast');
    if (!el) return;
    el.className = `acct-toast show kind-${kind}`;
    el.innerHTML = `
      <div class="toast-title">
        ${escapeHtml(title)}
        <button class="toast-close" aria-label="Dismiss"
                onclick="this.closest('.acct-toast').classList.remove('show')">&times;</button>
      </div>
      <div>${escapeHtml(body)}</div>
    `;
    clearTimeout(toastTimer);
    if (kind === 'ok') {
      toastTimer = setTimeout(() => el.classList.remove('show'), 4000);
    }
    // partial / error toasts stay until dismissed.
  }

  // --- Init ----------------------------------------------------------------

  function init() {
    // Default to This Month
    const r = presetRange('this-month');
    setRange(r.from, r.to);
    setActivePreset('this-month');

    document.querySelectorAll('.quick-range').forEach(btn => {
      btn.addEventListener('click', () => {
        const preset = btn.getAttribute('data-preset');
        const range = presetRange(preset);
        if (!range) return;
        setRange(range.from, range.to);
        setActivePreset(preset);
        loadSummary();
        loadTransactions();
      });
    });
    document.getElementById('btn-apply').addEventListener('click', () => {
      // Custom range — clear preset highlighting
      setActivePreset(null);
      loadSummary();
      loadTransactions();
    });
    document.getElementById('btn-refresh').addEventListener('click', refreshAll);
    document.getElementById('btn-sync').addEventListener('click', syncWithQb);
    document.getElementById('filter-from').addEventListener('change', () => setActivePreset(null));
    document.getElementById('filter-to').addEventListener('change', () => setActivePreset(null));

    wireTagModal();

    document.getElementById('rc-cancel').addEventListener('click', closeReconnectModal);
    document.getElementById('rc-open').addEventListener('click', rcOpenAuthorize);
    document.getElementById('reconnect-overlay').addEventListener('click', (e) => {
      if (e.target.id === 'reconnect-overlay') closeReconnectModal();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (document.getElementById('reconnect-overlay').style.display === 'flex') {
        closeReconnectModal();
      } else if (document.getElementById('tag-overlay').classList.contains('is-open')) {
        closeTagModal();
      }
    });

    // Bootstrap the sync indicator from /sync-state immediately so the user
    // sees "Synced 5 min ago" / "Never synced" before the first summary
    // payload (which also carries syncState) lands.
    fetch('/api/accounting/sync-state')
      .then(r => r.json())
      .then(updateSyncIndicator)
      .catch(() => {});

    loadSummary();
    loadAccounts();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();

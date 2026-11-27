/* Tickets page — operational issue tracker.
 *
 * Audience: root, cofounder, builder. Server enforces the permission model;
 * this file shapes the UI affordances (which fields are editable per
 * ticket / user) and posts back to /api/tickets/*.
 *
 * The page has three modal surfaces:
 *   1. New-ticket modal — title/description/priority/category/assignee +
 *      optional order link.
 *   2. Detail modal — full ticket view: inline-editable meta fields,
 *      description, attachments, activity/comments thread, comment composer.
 *   3. Delete confirmation (via window.authGate) — admin-only path.
 *
 * Refresh strategy: every successful mutation reloads the list silently in
 * the background so list ordering / counts stay consistent. The detail
 * modal patches itself in place from the server's response on each PATCH /
 * POST so the user sees the new activity entry without an extra round trip.
 */
(function () {
  // ---------- state ----------
  let enums = { statuses: [], priorities: [], categories: [], platforms: [] };
  let tickets = [];
  let assignees = []; // [{id, username, display_name, roles}]
  let currentUserId = null;
  let isAdmin = false;
  let activeTicket = null; // currently-open in detail modal
  // Recent shipped/delivered orders for the new-ticket order picker.
  // Cached on first modal open and reused for subsequent opens of the
  // same session — the list moves slowly enough that re-fetching on
  // every keystroke isn't worth the round trip.
  let recentOrders = null;
  let recentOrdersLoading = false;
  let pickerFocusIdx = -1;

  // ---------- helpers ----------
  function $(id) { return document.getElementById(id); }

  function escapeHtml(s) {
    if (s == null) return '';
    return String(s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // Linkify URLs inside escaped text. Used in descriptions and comments so
  // pasted Etsy/eBay links become clickable without exposing us to HTML
  // injection.
  function linkifyEscaped(html) {
    return html.replace(
      /(https?:\/\/[^\s<>"]+)/g,
      '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>'
    );
  }

  function titleCase(s) {
    return String(s || '').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  }

  function fmtBytes(n) {
    if (!Number.isFinite(n)) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
  }

  // Relative time formatter. Past = "5m ago", future = "in 2h", overdue
  // negative = "1h overdue". Coarse on purpose — operators don't need
  // second-precision.
  function relTime(ts) {
    if (!ts) return '—';
    const now = Date.now();
    const diff = ts - now;
    const past = diff < 0;
    const abs = Math.abs(diff);
    const s = Math.floor(abs / 1000);
    const m = Math.floor(s / 60);
    const h = Math.floor(m / 60);
    const d = Math.floor(h / 24);
    let label;
    if (s < 60) label = past ? 'just now' : 'in <1m';
    else if (m < 60) label = past ? `${m}m ago` : `in ${m}m`;
    else if (h < 24) label = past ? `${h}h ago` : `in ${h}h`;
    else if (d < 30) label = past ? `${d}d ago` : `in ${d}d`;
    else {
      const dt = new Date(ts);
      label = dt.toLocaleDateString();
    }
    return label;
  }

  function dueLabel(ticket) {
    if (!ticket.due_at) return '—';
    if (ticket.status === 'resolved' || ticket.status === 'closed') return relTime(ticket.due_at);
    const now = Date.now();
    if (ticket.due_at < now) {
      const overdueMs = now - ticket.due_at;
      const h = Math.floor(overdueMs / 3600000);
      const d = Math.floor(h / 24);
      if (d >= 1) return `${d}d overdue`;
      if (h >= 1) return `${h}h overdue`;
      return '<1h overdue';
    }
    return `due ${relTime(ticket.due_at)}`;
  }

  function authorInitials(u) {
    if (!u) return '?';
    const name = u.display_name || u.username || '';
    const parts = name.split(/\s+/).filter(Boolean);
    if (parts.length === 0) return '?';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }

  function authorLabel(u) {
    if (!u) return 'Unknown user';
    return u.display_name || u.username || 'Unknown user';
  }

  // ---------- API ----------
  async function api(path, { method = 'GET', body, headers } = {}) {
    const opts = { method, headers: headers || {}, credentials: 'same-origin' };
    if (body !== undefined && !(body instanceof Blob)) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    } else if (body instanceof Blob) {
      opts.body = body;
    }
    const r = await fetch(path, opts);
    let data = null;
    try { data = await r.json(); } catch { /* might be empty */ }
    if (!r.ok) {
      const msg = (data && data.error) || `${r.status} ${r.statusText}`;
      const e = new Error(msg);
      e.status = r.status;
      throw e;
    }
    return data;
  }

  function currentFilters() {
    const f = {};
    const status = $('filter-status').value;
    if (status) f.status = status;
    const priority = $('filter-priority').value;
    if (priority) f.priority = priority;
    const category = $('filter-category').value;
    if (category) f.category = category;
    const assignee = $('filter-assignee').value;
    // "__unassigned__" is filtered client-side after the fetch (see
    // loadTickets) — server doesn't have a first-class unassigned filter
    // and adding one for a single picker option isn't worth the schema
    // surface. We fetch everything matching the other filters and drop
    // assigned rows locally.
    if (assignee && assignee !== '__unassigned__') {
      f.assigned_to = assignee;
    }
    if ($('filter-mine').checked) f.mine = '1';
    if ($('filter-open').checked) f.open = '1';
    const search = $('filter-search').value.trim();
    if (search) f.search = search;
    return f;
  }

  async function loadTickets() {
    const f = currentFilters();
    const qs = new URLSearchParams(f).toString();
    const data = await api(`/api/tickets${qs ? '?' + qs : ''}`);
    enums = data.enums || enums;
    currentUserId = data.currentUserId;
    isAdmin = !!data.isAdmin;
    let list = data.tickets || [];
    // Client-side filter: "Unassigned" picker. See currentFilters() — we
    // didn't push a real server-side filter for this.
    if ($('filter-assignee').value === '__unassigned__') {
      list = list.filter(t => t.assigned_to_user_id == null);
    }
    tickets = list;
    renderTickets();
  }

  async function loadAssignees() {
    try {
      const data = await api('/api/tickets/users');
      assignees = data.users || [];
      populateAssigneeSelects();
    } catch (e) {
      // Non-fatal — page still works without assignee dropdowns populated.
      console.warn('Failed to load assignees:', e.message);
    }
  }

  async function loadCounts() {
    try {
      const c = await api('/api/tickets/counts');
      renderCounts(c);
    } catch { /* non-fatal */ }
  }

  // ---------- rendering ----------

  function populateFilterEnums() {
    const map = [
      ['filter-status', enums.statuses],
      ['filter-priority', enums.priorities],
      ['filter-category', enums.categories],
    ];
    for (const [id, vals] of map) {
      const sel = $(id);
      // Preserve current selection + the placeholder option.
      const cur = sel.value;
      const placeholder = sel.querySelector('option[value=""]');
      sel.innerHTML = '';
      if (placeholder) sel.appendChild(placeholder);
      for (const v of vals) {
        const opt = document.createElement('option');
        opt.value = v;
        opt.textContent = titleCase(v);
        sel.appendChild(opt);
      }
      sel.value = cur;
    }
  }

  function populateAssigneeSelects() {
    const filter = $('filter-assignee');
    // Preserve placeholder + "unassigned" options.
    const head = Array.from(filter.querySelectorAll('option')).slice(0, 2);
    filter.innerHTML = '';
    for (const o of head) filter.appendChild(o);
    for (const u of assignees) {
      const opt = document.createElement('option');
      opt.value = String(u.id);
      opt.textContent = u.display_name;
      filter.appendChild(opt);
    }
    // New-ticket modal assignee
    const newSel = $('new-assignee');
    const newHead = Array.from(newSel.querySelectorAll('option')).slice(0, 1);
    newSel.innerHTML = '';
    for (const o of newHead) newSel.appendChild(o);
    for (const u of assignees) {
      const opt = document.createElement('option');
      opt.value = String(u.id);
      opt.textContent = u.display_name;
      newSel.appendChild(opt);
    }
  }

  function populateNewModalEnums() {
    const priSel = $('new-priority');
    priSel.innerHTML = '';
    for (const p of enums.priorities) {
      const opt = document.createElement('option');
      opt.value = p;
      opt.textContent = titleCase(p);
      if (p === 'medium') opt.selected = true;
      priSel.appendChild(opt);
    }
    const catSel = $('new-category');
    catSel.innerHTML = '';
    for (const c of enums.categories) {
      const opt = document.createElement('option');
      opt.value = c;
      opt.textContent = titleCase(c);
      if (c === 'other') opt.selected = true;
      catSel.appendChild(opt);
    }
    // new-order-platform / new-order-id are now hidden inputs driven by the
    // recent-orders picker. Nothing to populate here.
  }

  function renderCounts(c) {
    const wrap = $('tickets-summary');
    wrap.innerHTML =
      `<div class="summary-pill"><span class="n">${c.open_total}</span> open</div>` +
      `<div class="summary-pill is-critical"><span class="n">${c.open_critical}</span> critical</div>` +
      `<div class="summary-pill is-overdue"><span class="n">${c.overdue}</span> overdue</div>` +
      `<div class="summary-pill"><span class="n">${c.mine_open}</span> mine</div>`;
  }

  function renderTickets() {
    const tbody = $('tickets-tbody');
    const empty = $('tickets-empty');
    if (!tickets.length) {
      tbody.innerHTML = '';
      empty.style.display = '';
      return;
    }
    empty.style.display = 'none';
    tbody.innerHTML = tickets.map(t => {
      const due = dueLabel(t);
      const dueCls = t.is_overdue ? 'is-overdue' : '';
      const assignee = t.assignee ? escapeHtml(t.assignee.display_name) : '<span style="color:var(--text-muted)">—</span>';
      const orderHint = t.related_order_platform
        ? `<div style="font-size:11px;color:var(--text-muted);margin-top:2px;">↳ ${escapeHtml(titleCase(t.related_order_platform))} #${escapeHtml(t.related_order_id)}</div>`
        : '';
      return `
        <tr data-ticket-id="${t.id}">
          <td><span class="pill pri-${t.priority}">${titleCase(t.priority)}</span></td>
          <td><span class="pill st-${t.status}">${titleCase(t.status)}</span></td>
          <td>
            <span class="ticket-id">#${t.id}</span>
            <span class="ticket-title">${escapeHtml(t.title)}</span>
            ${orderHint}
          </td>
          <td>${escapeHtml(titleCase(t.category))}</td>
          <td>${assignee}</td>
          <td class="ticket-due ${dueCls}">${escapeHtml(due)}</td>
        </tr>
      `;
    }).join('');
    // Row click → open detail modal. Delegated handler attached in init().
  }

  // ---------- new-ticket modal ----------

  function openNewModal() {
    populateNewModalEnums();
    $('new-title').value = '';
    $('new-description').value = '';
    $('new-priority').value = 'medium';
    $('new-category').value = 'other';
    $('new-assignee').value = '';
    clearOrderPicker();
    $('ticket-new-overlay').style.display = '';
    // Kick off the recent-orders fetch (cached after first open).
    ensureRecentOrdersLoaded();
    setTimeout(() => $('new-title').focus(), 0);
  }
  function closeNewModal() {
    $('ticket-new-overlay').style.display = 'none';
    hideOrderPickerResults();
  }

  // ---------- recent-orders picker ----------

  async function ensureRecentOrdersLoaded() {
    if (recentOrders || recentOrdersLoading) return;
    recentOrdersLoading = true;
    try {
      const data = await api('/api/orders/recent-completed');
      recentOrders = data.orders || [];
    } catch (e) {
      console.warn('Failed to load recent orders:', e.message);
      recentOrders = [];
    } finally {
      recentOrdersLoading = false;
    }
  }

  function clearOrderPicker() {
    $('new-order-platform').value = '';
    $('new-order-id').value = '';
    const sel = $('new-order-selected');
    sel.style.display = 'none';
    sel.innerHTML = '';
    const search = $('new-order-search');
    search.value = '';
    search.style.display = '';
    hideOrderPickerResults();
  }

  function hideOrderPickerResults() {
    const results = $('new-order-results');
    if (results) {
      results.style.display = 'none';
      results.innerHTML = '';
    }
    pickerFocusIdx = -1;
  }

  // Filter the cached recent-orders list by buyer name or item title.
  // Both fields are searched case-insensitively; an empty query returns
  // the most recent N to keep the list scannable.
  function filterRecentOrders(q) {
    if (!recentOrders) return [];
    const query = q.trim().toLowerCase();
    if (!query) return recentOrders.slice(0, 50);
    return recentOrders.filter(o => {
      if (o.buyerName && o.buyerName.toLowerCase().includes(query)) return true;
      for (const t of o.itemTitles || []) {
        if (t && t.toLowerCase().includes(query)) return true;
      }
      return false;
    }).slice(0, 100);
  }

  function renderOrderPickerResults(q) {
    const results = $('new-order-results');
    if (recentOrdersLoading && !recentOrders) {
      results.innerHTML = '<div class="loading">Loading recent orders…</div>';
      results.style.display = '';
      return;
    }
    const matches = filterRecentOrders(q);
    if (matches.length === 0) {
      results.innerHTML = '<div class="empty">No matching orders in the last 60 days.</div>';
      results.style.display = '';
      return;
    }
    results.innerHTML = matches.map((o, i) => {
      const buyer = escapeHtml(o.buyerName || 'Unknown buyer');
      const locBits = [o.city, o.state].filter(Boolean).join(', ');
      const platLabel = `${escapeHtml(titleCase(o.platform))} #${escapeHtml(o.platformOrderNumber || o.orderId)}`;
      const itemSummary = (o.itemTitles || []).slice(0, 3).join(' · ');
      const itemHtml = itemSummary
        ? `<div class="items">${escapeHtml(itemSummary)}${(o.itemTitles || []).length > 3 ? ' …' : ''}</div>`
        : '';
      return `
        <div class="row" data-idx="${i}">
          <div class="buyer">${buyer}</div>
          <div class="meta">${platLabel}${locBits ? ' · ' + escapeHtml(locBits) : ''}</div>
          ${itemHtml}
        </div>
      `;
    }).join('');
    results.style.display = '';
    pickerFocusIdx = -1;
    results.querySelectorAll('.row').forEach((el) => {
      el.addEventListener('mousedown', (e) => {
        e.preventDefault(); // keep focus on the input
        const idx = Number(el.getAttribute('data-idx'));
        selectOrder(matches[idx]);
      });
    });
    // Store the rendered slice on the results element so keyboard navigation
    // can pick the right item without re-filtering.
    results._matches = matches;
  }

  function selectOrder(order) {
    if (!order) return;
    $('new-order-platform').value = order.platform;
    $('new-order-id').value = order.orderId;
    const sel = $('new-order-selected');
    const locBits = [order.city, order.state].filter(Boolean).join(', ');
    const platLabel = `${escapeHtml(titleCase(order.platform))} #${escapeHtml(order.platformOrderNumber || order.orderId)}`;
    sel.innerHTML = `
      <div class="label">
        <div class="buyer">${escapeHtml(order.buyerName || 'Unknown buyer')}</div>
        <div class="meta">${platLabel}${locBits ? ' · ' + escapeHtml(locBits) : ''}</div>
      </div>
      <button type="button" class="clear" id="new-order-clear" title="Clear">×</button>
    `;
    sel.style.display = '';
    $('new-order-search').style.display = 'none';
    hideOrderPickerResults();
    $('new-order-clear').addEventListener('click', () => clearOrderPicker());
  }

  async function submitNewTicket() {
    const title = $('new-title').value.trim();
    if (!title) {
      $('new-title').focus();
      return;
    }
    // The picker writes both fields together (or neither). No half-linked
    // pairs possible from this UI, so no guard needed.
    const platform = $('new-order-platform').value || null;
    const orderId = $('new-order-id').value.trim() || null;
    const payload = {
      title,
      description: $('new-description').value,
      priority: $('new-priority').value,
      category: $('new-category').value,
      assignedToUserId: $('new-assignee').value || null,
      relatedOrderPlatform: platform,
      relatedOrderId: orderId,
    };
    const saveBtn = $('ticket-new-save');
    saveBtn.disabled = true;
    try {
      const { ticket } = await api('/api/tickets', { method: 'POST', body: payload });
      closeNewModal();
      await Promise.all([loadTickets(), loadCounts()]);
      openDetailModal(ticket.id);
    } catch (e) {
      alert('Failed to create ticket: ' + e.message);
    } finally {
      saveBtn.disabled = false;
    }
  }

  // ---------- detail modal ----------

  async function openDetailModal(id) {
    try {
      const { ticket } = await api(`/api/tickets/${id}`);
      activeTicket = ticket;
      renderDetailModal();
      $('ticket-detail-overlay').style.display = '';
    } catch (e) {
      alert('Failed to load ticket: ' + e.message);
    }
  }
  function closeDetailModal() {
    $('ticket-detail-overlay').style.display = 'none';
    activeTicket = null;
  }

  // Returns true if the signed-in user is allowed to edit fields on this
  // ticket (matches the server-side canEditTicket). Comments stay editable
  // for everyone with page access regardless.
  function canEditActive() {
    if (!activeTicket) return false;
    if (isAdmin) return true;
    return activeTicket.created_by_user_id === currentUserId
        || activeTicket.assigned_to_user_id === currentUserId;
  }

  function renderDetailModal() {
    const t = activeTicket;
    if (!t) return;
    const editable = canEditActive();
    $('ticket-detail-title').innerHTML =
      `<span class="ticket-id">#${t.id}</span> ${escapeHtml(t.title)}`;

    const body = $('ticket-detail-body');
    body.innerHTML = `
      <dl class="ticket-meta">
        <dt>Status</dt>
        <dd>${editable ? renderEnumSelect('field-status', enums.statuses, t.status) : `<span class="pill st-${t.status}">${titleCase(t.status)}</span>`}</dd>
        <dt>Priority</dt>
        <dd>${editable ? renderEnumSelect('field-priority', enums.priorities, t.priority) : `<span class="pill pri-${t.priority}">${titleCase(t.priority)}</span>`}</dd>
        <dt>Category</dt>
        <dd>${editable ? renderEnumSelect('field-category', enums.categories, t.category) : escapeHtml(titleCase(t.category))}</dd>
        <dt>Assignee</dt>
        <dd>${editable ? renderAssigneeSelect('field-assignee', t.assigned_to_user_id) : (t.assignee ? escapeHtml(t.assignee.display_name) : '<span style="color:var(--text-muted)">Unassigned</span>')}</dd>
        <dt>Order link</dt>
        <dd>${renderOrderLink(t, editable)}</dd>
        <dt>Created</dt>
        <dd>${escapeHtml(authorLabel(t.creator))} · ${escapeHtml(relTime(t.created_at))}</dd>
        <dt>Due</dt>
        <dd><span class="${t.is_overdue ? 'ticket-due is-overdue' : 'ticket-due'}">${escapeHtml(dueLabel(t))}</span></dd>
      </dl>

      <h4 class="section-h">Description</h4>
      ${editable
        ? `<textarea class="ticket-desc-edit" id="field-description" placeholder="Add a description…">${escapeHtml(t.description || '')}</textarea>
           <div style="display:flex;justify-content:flex-end;margin:6px 0 16px;"><button class="btn btn-link" id="save-description" style="display:none;">Save description</button></div>`
        : `<div class="ticket-desc ${t.description ? '' : 'is-empty'}">${t.description ? linkifyEscaped(escapeHtml(t.description)) : 'No description'}</div>`
      }

      <h4 class="section-h">Attachments</h4>
      <div class="att-list" id="att-list">${renderAttachmentsHtml(t)}</div>
      ${editable ? `
        <div class="att-add">
          <input type="file" id="att-input" multiple hidden>
          <button type="button" class="btn" id="att-pick">+ Add files</button>
          <span class="att-hint">Up to 25 MB per file (photos, screenshots, PDFs, etc.)</span>
        </div>
      ` : ''}

      <h4 class="section-h">Activity</h4>
      <div class="activity-list" id="activity-list">${renderActivityHtml(t)}</div>

      <div class="comment-input-wrap">
        <textarea id="comment-body" placeholder="Add a comment…"></textarea>
        <div class="comment-input-actions">
          <button type="button" class="btn btn-primary" id="comment-submit">Comment</button>
        </div>
      </div>
    `;

    // Footer actions
    const footer = $('ticket-detail-footer');
    footer.innerHTML = `
      ${isAdmin ? '<button type="button" class="btn btn-danger" id="detail-delete">Delete ticket</button>' : ''}
      <div style="flex:1;"></div>
      <button type="button" class="btn" id="detail-close-btn">Close</button>
    `;

    wireDetailHandlers();
  }

  function renderEnumSelect(id, values, current) {
    const opts = values.map(v =>
      `<option value="${escapeHtml(v)}"${v === current ? ' selected' : ''}>${escapeHtml(titleCase(v))}</option>`
    ).join('');
    return `<select id="${id}">${opts}</select>`;
  }

  function renderAssigneeSelect(id, current) {
    const opts = ['<option value="">— Unassigned —</option>'].concat(
      assignees.map(u =>
        `<option value="${u.id}"${current === u.id ? ' selected' : ''}>${escapeHtml(u.display_name)}</option>`
      )
    ).join('');
    return `<select id="${id}">${opts}</select>`;
  }

  function renderOrderLink(t, editable) {
    if (!editable) {
      if (!t.related_order_platform) return '<span style="color:var(--text-muted)">None</span>';
      return `${escapeHtml(titleCase(t.related_order_platform))} <span class="ticket-id">#${escapeHtml(t.related_order_id)}</span>`;
    }
    const opts = ['<option value="">— None —</option>'].concat(
      enums.platforms.map(p =>
        `<option value="${escapeHtml(p)}"${t.related_order_platform === p ? ' selected' : ''}>${escapeHtml(titleCase(p))}</option>`
      )
    ).join('');
    return `
      <div class="order-link-row">
        <select id="field-order-platform">${opts}</select>
        <input type="text" id="field-order-id" value="${escapeHtml(t.related_order_id || '')}" placeholder="Order ID">
      </div>
    `;
  }

  function renderAttachmentsHtml(t) {
    if (!t.attachments || !t.attachments.length) {
      return '<div style="font-size:13px;color:var(--text-muted);">No attachments yet.</div>';
    }
    return t.attachments.map(a => {
      const canDel = isAdmin;
      return `
        <div class="att-row">
          <a href="/api/ticket-attachments/${a.id}" target="_blank" rel="noopener">${escapeHtml(a.original_name || 'file')}</a>
          <span class="att-size">${fmtBytes(a.size_bytes)}</span>
          ${canDel ? `<button class="btn btn-link att-delete" data-att-id="${a.id}" title="Delete attachment">×</button>` : ''}
        </div>
      `;
    }).join('');
  }

  function renderActivityHtml(t) {
    const items = (t.comments || []).map(c => {
      const author = c.author;
      const isSystem = !!c.activity_type;
      if (isSystem) {
        return `
          <div class="activity-item">
            <div class="activity-avatar">${escapeHtml(authorInitials(author))}</div>
            <div class="activity-body">
              <div class="activity-system">
                <span class="author">${escapeHtml(authorLabel(author))}</span>
                ${escapeHtml(describeActivity(c))}
                <span class="ago">· ${escapeHtml(relTime(c.created_at))}</span>
              </div>
            </div>
          </div>
        `;
      }
      const canDelete = isAdmin || c.user_id === currentUserId;
      return `
        <div class="activity-item">
          <div class="activity-avatar">${escapeHtml(authorInitials(author))}</div>
          <div class="activity-body">
            <div class="activity-head">
              <span class="author">${escapeHtml(authorLabel(author))}</span>
              <span class="ago">${escapeHtml(relTime(c.created_at))}</span>
              ${canDelete ? `<button class="activity-delete" data-comment-id="${c.id}">delete</button>` : ''}
            </div>
            <div class="activity-bubble">${linkifyEscaped(escapeHtml(c.body || ''))}</div>
          </div>
        </div>
      `;
    });
    if (!items.length) return '<div style="font-size:13px;color:var(--text-muted);">No activity yet — be the first to comment.</div>';
    return items.join('');
  }

  function describeActivity(c) {
    const m = c.activity_meta || {};
    switch (c.activity_type) {
      case 'created':            return ` created this ticket`;
      case 'status_changed':     return ` changed status: ${titleCase(m.from)} → ${titleCase(m.to)}`;
      case 'priority_changed':   return ` changed priority: ${titleCase(m.from)} → ${titleCase(m.to)}`;
      case 'category_changed':   return ` changed category: ${titleCase(m.from)} → ${titleCase(m.to)}`;
      case 'assigned': {
        const from = m.from ? findUserById(m.from)?.display_name || `user #${m.from}` : 'no one';
        const to   = m.to   ? findUserById(m.to)?.display_name   || `user #${m.to}`   : 'no one';
        return ` reassigned: ${from} → ${to}`;
      }
      case 'order_link_changed': {
        const fmt = (v) => v ? `${titleCase(v.platform)} #${v.order_id}` : 'none';
        return ` changed order link: ${fmt(m.from)} → ${fmt(m.to)}`;
      }
      default: return ` ${c.activity_type}`;
    }
  }

  function findUserById(id) {
    return assignees.find(u => u.id === id) || null;
  }

  function wireDetailHandlers() {
    // Inline meta-field changes → PATCH.
    const sel = (id) => document.getElementById(id);
    const patchField = async (patch) => {
      try {
        const { ticket } = await api(`/api/tickets/${activeTicket.id}`, { method: 'PATCH', body: patch });
        activeTicket = ticket;
        renderDetailModal();
        loadTickets();
        loadCounts();
      } catch (e) {
        alert('Update failed: ' + e.message);
        renderDetailModal(); // revert select UI
      }
    };
    if (sel('field-status'))   sel('field-status').addEventListener('change', e => patchField({ status: e.target.value }));
    if (sel('field-priority')) sel('field-priority').addEventListener('change', e => patchField({ priority: e.target.value }));
    if (sel('field-category')) sel('field-category').addEventListener('change', e => patchField({ category: e.target.value }));
    if (sel('field-assignee')) sel('field-assignee').addEventListener('change', e => {
      const v = e.target.value;
      patchField({ assignedToUserId: v === '' ? null : Number(v) });
    });

    // Order link: edit committed when either field changes. We send both
    // together so the server's "both or neither" guard sees a consistent pair.
    const platEl = sel('field-order-platform');
    const orderIdEl = sel('field-order-id');
    const commitOrderLink = () => {
      const platform = platEl.value || null;
      const orderId = orderIdEl.value.trim() || null;
      if ((platform && !orderId) || (!platform && orderId)) return; // wait for the other half
      patchField({ relatedOrderPlatform: platform, relatedOrderId: orderId });
    };
    if (platEl) platEl.addEventListener('change', commitOrderLink);
    if (orderIdEl) {
      orderIdEl.addEventListener('blur', commitOrderLink);
      orderIdEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); commitOrderLink(); }
      });
    }

    // Description — Save button reveals when the textarea changes.
    const descEl = sel('field-description');
    const saveDescBtn = sel('save-description');
    if (descEl && saveDescBtn) {
      const original = activeTicket.description || '';
      descEl.addEventListener('input', () => {
        saveDescBtn.style.display = descEl.value !== original ? '' : 'none';
      });
      saveDescBtn.addEventListener('click', () => patchField({ description: descEl.value }));
    }

    // Attachments
    const attPick = sel('att-pick');
    const attInput = sel('att-input');
    if (attPick && attInput) {
      attPick.addEventListener('click', () => attInput.click());
      attInput.addEventListener('change', async () => {
        const files = Array.from(attInput.files || []);
        attInput.value = '';
        for (const f of files) {
          try {
            await uploadAttachment(f);
          } catch (e) {
            alert(`Failed to upload ${f.name}: ${e.message}`);
            break;
          }
        }
        await refreshActive();
      });
    }
    document.querySelectorAll('#att-list .att-delete').forEach(btn => {
      btn.addEventListener('click', async () => {
        const attId = btn.getAttribute('data-att-id');
        if (!window.authGate || !(await window.authGate.requireConfirm('Delete attachment'))) return;
        try {
          await api(`/api/ticket-attachments/${attId}`, { method: 'DELETE' });
          await refreshActive();
        } catch (e) {
          alert('Delete failed: ' + e.message);
        }
      });
    });

    // Comments
    const commentBody = sel('comment-body');
    const commentBtn = sel('comment-submit');
    if (commentBtn) {
      commentBtn.addEventListener('click', async () => {
        const text = commentBody.value.trim();
        if (!text) return;
        commentBtn.disabled = true;
        try {
          await api(`/api/tickets/${activeTicket.id}/comments`, { method: 'POST', body: { body: text } });
          commentBody.value = '';
          await refreshActive();
        } catch (e) {
          alert('Failed to post comment: ' + e.message);
        } finally {
          commentBtn.disabled = false;
        }
      });
    }
    document.querySelectorAll('#activity-list .activity-delete').forEach(btn => {
      btn.addEventListener('click', async () => {
        const cid = btn.getAttribute('data-comment-id');
        if (!confirm('Delete this comment?')) return;
        try {
          await api(`/api/ticket-comments/${cid}`, { method: 'DELETE' });
          await refreshActive();
        } catch (e) {
          alert('Delete failed: ' + e.message);
        }
      });
    });

    // Footer
    const delBtn = sel('detail-delete');
    if (delBtn) {
      delBtn.addEventListener('click', async () => {
        if (!window.authGate || !(await window.authGate.requireConfirm(`Delete ticket #${activeTicket.id}: ${activeTicket.title}`))) return;
        try {
          await api(`/api/tickets/${activeTicket.id}`, { method: 'DELETE' });
          closeDetailModal();
          await Promise.all([loadTickets(), loadCounts()]);
        } catch (e) {
          alert('Delete failed: ' + e.message);
        }
      });
    }
    const closeBtn = sel('detail-close-btn');
    if (closeBtn) closeBtn.addEventListener('click', closeDetailModal);
  }

  async function uploadAttachment(file) {
    const r = await fetch(`/api/tickets/${activeTicket.id}/attachments`, {
      method: 'POST',
      headers: {
        'Content-Type': file.type || 'application/octet-stream',
        'X-Original-Filename': encodeURIComponent(file.name),
      },
      body: file,
      credentials: 'same-origin',
    });
    if (!r.ok) {
      let msg = `${r.status} ${r.statusText}`;
      try { const j = await r.json(); if (j.error) msg = j.error; } catch {}
      throw new Error(msg);
    }
  }

  async function refreshActive() {
    if (!activeTicket) return;
    const { ticket } = await api(`/api/tickets/${activeTicket.id}`);
    activeTicket = ticket;
    renderDetailModal();
    loadTickets();
    loadCounts();
  }

  // ---------- init ----------

  function init() {
    // Filters → refetch.
    ['filter-status', 'filter-priority', 'filter-category', 'filter-assignee'].forEach(id => {
      $(id).addEventListener('change', loadTickets);
    });
    ['filter-mine', 'filter-open'].forEach(id => {
      $(id).addEventListener('change', loadTickets);
    });
    let searchTimer = null;
    $('filter-search').addEventListener('input', () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(loadTickets, 250);
    });
    $('filter-clear').addEventListener('click', () => {
      $('filter-status').value = '';
      $('filter-priority').value = '';
      $('filter-category').value = '';
      $('filter-assignee').value = '';
      $('filter-mine').checked = false;
      $('filter-open').checked = true;
      $('filter-search').value = '';
      loadTickets();
    });

    // Row → detail.
    $('tickets-tbody').addEventListener('click', (e) => {
      const row = e.target.closest('tr[data-ticket-id]');
      if (!row) return;
      openDetailModal(Number(row.getAttribute('data-ticket-id')));
    });

    // New-ticket modal
    $('tickets-new').addEventListener('click', openNewModal);
    $('ticket-new-close').addEventListener('click', closeNewModal);
    $('ticket-new-cancel').addEventListener('click', closeNewModal);
    $('ticket-new-save').addEventListener('click', submitNewTicket);
    $('ticket-new-overlay').addEventListener('click', (e) => {
      if (e.target.id === 'ticket-new-overlay') closeNewModal();
    });

    // Order picker
    const search = $('new-order-search');
    if (search) {
      search.addEventListener('focus', async () => {
        await ensureRecentOrdersLoaded();
        renderOrderPickerResults(search.value);
      });
      search.addEventListener('input', () => {
        renderOrderPickerResults(search.value);
      });
      search.addEventListener('blur', () => {
        // Defer so a mousedown on a result row fires first.
        setTimeout(hideOrderPickerResults, 150);
      });
      search.addEventListener('keydown', (e) => {
        const results = $('new-order-results');
        const rows = results.querySelectorAll('.row');
        if (e.key === 'ArrowDown' && rows.length) {
          e.preventDefault();
          pickerFocusIdx = Math.min(pickerFocusIdx + 1, rows.length - 1);
          rows.forEach((r, i) => r.classList.toggle('is-focused', i === pickerFocusIdx));
          rows[pickerFocusIdx].scrollIntoView({ block: 'nearest' });
        } else if (e.key === 'ArrowUp' && rows.length) {
          e.preventDefault();
          pickerFocusIdx = Math.max(pickerFocusIdx - 1, 0);
          rows.forEach((r, i) => r.classList.toggle('is-focused', i === pickerFocusIdx));
          rows[pickerFocusIdx].scrollIntoView({ block: 'nearest' });
        } else if (e.key === 'Enter' && pickerFocusIdx >= 0 && results._matches) {
          e.preventDefault();
          selectOrder(results._matches[pickerFocusIdx]);
        } else if (e.key === 'Escape') {
          hideOrderPickerResults();
        }
      });
    }

    // Detail modal close
    $('ticket-detail-close').addEventListener('click', closeDetailModal);
    $('ticket-detail-overlay').addEventListener('click', (e) => {
      if (e.target.id === 'ticket-detail-overlay') closeDetailModal();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if ($('ticket-detail-overlay').style.display !== 'none') closeDetailModal();
        else if ($('ticket-new-overlay').style.display !== 'none') closeNewModal();
      }
    });

    // Initial load. Load assignees first so the enum population on the
    // filter row includes assignee names if any tickets render.
    loadAssignees()
      .then(loadTickets)
      .then(() => { populateFilterEnums(); })
      .then(loadCounts)
      .catch(e => console.error('Tickets init failed:', e));
  }

  // Exposed for the inline boot script in tickets.html.
  window.initTicketsPage = init;
})();

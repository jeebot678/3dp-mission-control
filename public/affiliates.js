(function () {
  const EXAMPLE_AFFILIATES = [];

  const STATUS_LABELS = {
    reached: 'Reached out',
    discussion: 'In discussion',
    active: 'Active',
    pending: 'Pending',
    declined: 'Declined',
  };

  const PLATFORM_LABELS = {
    instagram: 'Instagram',
    tiktok: 'TikTok',
    youtube: 'YouTube',
    twitter: 'Twitter',
    twitch: 'Twitch',
  };

  const els = {
    summary: document.getElementById('aff-summary'),
    tbody: document.getElementById('aff-tbody'),
    search: document.getElementById('aff-search'),
    statusFilter: document.getElementById('aff-status-filter'),
    platformFilter: document.getElementById('aff-platform-filter'),
    addBtn: document.getElementById('aff-add'),
  };

  function escapeHtml(s) {
    if (s == null) return '';
    return String(s).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }

  function formatFollowers(n) {
    if (n == null) return '—';
    if (n >= 1_000_000) return (n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1) + 'M';
    if (n >= 1_000) return (n / 1_000).toFixed(n >= 10_000 ? 0 : 1) + 'K';
    return String(n);
  }

  function formatDate(iso) {
    if (!iso) return '—';
    const d = new Date(iso + 'T00:00:00');
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  }

  function contactLink(contact) {
    if (!contact) return '<span class="aff-dim">—</span>';
    if (contact.includes('@') && !contact.startsWith('DM')) {
      return '<a href="mailto:' + escapeHtml(contact) + '">' + escapeHtml(contact) + '</a>';
    }
    return '<span class="aff-dim">' + escapeHtml(contact) + '</span>';
  }

  function renderSummary(rows) {
    const total = rows.length;
    const active = rows.filter(r => r.status === 'active').length;
    const inFlight = rows.filter(r => r.status === 'reached' || r.status === 'discussion' || r.status === 'pending').length;
    const reach = rows
      .filter(r => r.status === 'active')
      .reduce((sum, r) => sum + (r.followers || 0), 0);

    els.summary.innerHTML = [
      { label: 'Total tracked', value: total, sub: '' },
      { label: 'Active deals', value: active, sub: active === 1 ? '1 partnership live' : active + ' partnerships live' },
      { label: 'In progress', value: inFlight, sub: 'reached / discussing / pending' },
      { label: 'Active reach', value: formatFollowers(reach), sub: 'combined audience of active partners' },
    ].map(s => (
      '<div class="aff-stat">' +
        '<div class="label">' + escapeHtml(s.label) + '</div>' +
        '<div class="value">' + escapeHtml(String(s.value)) + '</div>' +
        (s.sub ? '<div class="sub">' + escapeHtml(s.sub) + '</div>' : '') +
      '</div>'
    )).join('');
  }

  function renderRow(a) {
    const platformClass = 'aff-platform ' + a.platform;
    const platformLabel = PLATFORM_LABELS[a.platform] || a.platform;
    const statusClass = 'aff-pill ' + a.status;
    const statusLabel = STATUS_LABELS[a.status] || a.status;
    const agreement = a.agreement
      ? '<div class="aff-agreement">' + escapeHtml(a.agreement) + '</div>'
      : '<div class="aff-agreement"><span class="none">— not set —</span></div>';

    return (
      '<tr data-id="' + a.id + '">' +
        '<td>' +
          '<div class="aff-name">' + escapeHtml(a.name) + '</div>' +
          '<div class="aff-handle">' + escapeHtml(a.handle) + '</div>' +
        '</td>' +
        '<td><span class="' + platformClass + '"><span class="dot"></span>' + escapeHtml(platformLabel) + '</span></td>' +
        '<td class="aff-num">' + formatFollowers(a.followers) + '</td>' +
        '<td><span class="' + statusClass + '">' + escapeHtml(statusLabel) + '</span></td>' +
        '<td>' + agreement + '</td>' +
        '<td class="aff-contact">' + contactLink(a.contact) + '</td>' +
        '<td class="aff-num aff-dim">' + escapeHtml(formatDate(a.reachedOut)) + '</td>' +
        '<td><div class="aff-notes">' + escapeHtml(a.notes || '') + '</div></td>' +
        '<td class="aff-actions">' +
          '<button type="button" data-action="edit">Edit</button>' +
        '</td>' +
      '</tr>'
    );
  }

  function applyFilters(rows) {
    const q = (els.search.value || '').trim().toLowerCase();
    const status = els.statusFilter.value;
    const platform = els.platformFilter.value;

    return rows.filter(r => {
      if (status && r.status !== status) return false;
      if (platform && r.platform !== platform) return false;
      if (q) {
        const hay = (r.name + ' ' + r.handle + ' ' + (PLATFORM_LABELS[r.platform] || '')).toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function render() {
    const filtered = applyFilters(EXAMPLE_AFFILIATES);
    renderSummary(EXAMPLE_AFFILIATES);
    if (!filtered.length) {
      els.tbody.innerHTML = '<tr><td colspan="9" class="aff-empty">No affiliates match these filters.</td></tr>';
      return;
    }
    els.tbody.innerHTML = filtered.map(renderRow).join('');
  }

  els.search.addEventListener('input', render);
  els.statusFilter.addEventListener('change', render);
  els.platformFilter.addEventListener('change', render);
  els.addBtn.addEventListener('click', () => {
    alert('Adding affiliates is not wired up yet — this page is a placeholder layout.');
  });
  els.tbody.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    alert('Editing affiliates is not wired up yet — this page is a placeholder layout.');
  });

  render();
})();

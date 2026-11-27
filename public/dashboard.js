// Mission Control dashboard.
//
// Role-aware: routes to a different render path based on the signed-in user's
// roles fetched from /api/auth/me.
//   - root or cofounder → existing telemetry dashboard (untouched)
//   - collab            → royalty timeline + design-job list
//   - builder           → printer uptime/status + print queue
//   - both collab+builder → collab on top, builder below (per product spec)
//
// Each role section is self-contained — its own poll loop, its own DOM scope.
// Inline SVG for charts; no charting library.

(function () {
  if (window.location.pathname !== '/' && window.location.pathname !== '/index.html') return;

  // ===========================================================================
  // Shared formatting helpers
  // ===========================================================================
  const fmtInt = (n) => Number(n || 0).toLocaleString('en-US');
  const fmtMoney = (n) => '$' + (Number(n || 0)).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const fmtMoneyCents = (c) => fmtMoney((Number(c) || 0) / 100);
  const fmtGrams = (n) => {
    const v = Number(n || 0);
    if (v >= 1000) return (v / 1000).toFixed(2) + ' kg';
    return Math.round(v) + ' g';
  };
  const fmtPct = (n) => (Number(n || 0) * 100).toFixed(1) + '%';
  const fmtDuration = (ms) => {
    const s = Math.max(0, Math.floor((ms || 0) / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m`;
    return `${s}s`;
  };
  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  // ===========================================================================
  // Role-routing entry point
  // ===========================================================================

  async function fetchMe() {
    try {
      const res = await fetch('/api/auth/me');
      if (!res.ok) return null;
      return res.json();
    } catch { return null; }
  }

  function showOnly(ids) {
    const all = ['root-dashboard', 'collab-dashboard', 'builder-dashboard'];
    for (const id of all) {
      const el = document.getElementById(id);
      if (!el) continue;
      el.hidden = !ids.includes(id);
    }
  }

  async function start() {
    const me = await fetchMe();
    const roles = new Set((me && me.user && me.user.roles) || []);

    // Roles missing or page accessed unauthenticated → fall through to the
    // root view; the page-level auth guard will already have bounced
    // unauthenticated users elsewhere.
    const isRootView = roles.has('root') || roles.has('cofounder') || roles.size === 0;
    const isCollab = roles.has('collab') && !isRootView;
    const isBuilder = roles.has('builder') && !isRootView;

    const visible = [];
    if (isRootView) visible.push('root-dashboard');
    if (isCollab) visible.push('collab-dashboard');
    if (isBuilder) visible.push('builder-dashboard');
    showOnly(visible);

    bindCommonInteractions();

    if (isRootView) startRootDashboard();
    if (isCollab) startCollabDashboard();
    if (isBuilder) startBuilderDashboard();
  }

  function bindCommonInteractions() {
    const syncBtn = document.getElementById('sync-all');
    if (syncBtn) {
      // Same affordance as before — kick orders + inventory sync, then refresh
      // every active section.
      syncBtn.addEventListener('click', async () => {
        syncBtn.disabled = true;
        const orig = syncBtn.textContent;
        syncBtn.textContent = 'Syncing…';
        try {
          await Promise.all([
            fetch('/api/orders/sync', { method: 'POST' }).catch(() => {}),
            fetch('/api/inventory/sync', { method: 'POST' }).catch(() => {}),
          ]);
          window.dispatchEvent(new CustomEvent('dashboard:refresh'));
        } finally {
          syncBtn.disabled = false;
          syncBtn.textContent = orig;
        }
      });
    }
  }

  // ===========================================================================
  // Root / cofounder dashboard (existing behavior — preserved)
  // ===========================================================================

  function startRootDashboard() {
    const WINDOW_KEYS = ['day', '7d', '30d', 'all'];
    const WINDOW_LABELS = { day: 'Today', '7d': '7 days', '30d': '30 days', all: 'All time' };
    const WINDOW_MS = { day: 86400_000, '7d': 7 * 86400_000, '30d': 30 * 86400_000, all: null };

    let currentWindow = localStorage.getItem('dashboard.window') || 'day';
    if (!WINDOW_KEYS.includes(currentWindow)) currentWindow = 'day';

    // Heatmap is intentionally decoupled from the dashboard's main window
    // selector — it has its own toggle inside the panel that flips between
    // the recent (30d) and all-time views.
    const HEATMAP_WINDOW_KEYS = ['30d', 'all'];
    let heatmapWindow = localStorage.getItem('dashboard.heatmap.window') || '30d';
    if (!HEATMAP_WINDOW_KEYS.includes(heatmapWindow)) heatmapWindow = '30d';

    let pollHandle = null;

    async function fetchOverview(windowKey) {
      const res = await fetch(`/api/stats/overview?window=${encodeURIComponent(windowKey)}&days=30`);
      if (!res.ok) throw new Error(`stats fetch ${res.status}`);
      return res.json();
    }
    async function fetchOrderState() {
      try {
        const res = await fetch('/api/state');
        if (!res.ok) return null;
        return res.json();
      } catch { return null; }
    }

    // Heatmap data — client measures available width and asks the server
    // for that many cols so the grid fills the panel at any viewport.
    async function fetchHeatmap(windowKey, cols) {
      try {
        const params = new URLSearchParams({ window: windowKey });
        if (cols) params.set('cols', String(cols));
        const res = await fetch(`/api/stats/heatmap?${params.toString()}`);
        if (!res.ok) return null;
        return res.json();
      } catch { return null; }
    }

    // How many columns to request for the heatmap, derived from the panel
    // width and a target cell size. Uses the actual measured wrap element
    // when present so it adapts to the dashboard's split layout / sidebar
    // width, not just window.innerWidth.
    function computeHeatmapCols() {
      const wrap = document.getElementById('dash-heatmap');
      const TARGET_CELL_PX = 16;  // GitHub-ish density; gets a bit larger when there's room
      const GAP_PX = 3;
      const Y_LABELS_PX = 38;
      const PAD_X = 36;            // .heatmap-wrap padding (16 + 18)
      const BODY_GAP = 6;          // gap between y-labels column and grid
      // Fall back to viewport width if the wrap hasn't laid out yet.
      const wrapWidth = (wrap && wrap.clientWidth) || Math.min(1400, window.innerWidth || 1200);
      const usable = Math.max(160, wrapWidth - PAD_X - Y_LABELS_PX - BODY_GAP);
      return Math.max(10, Math.min(120, Math.round(usable / (TARGET_CELL_PX + GAP_PX))));
    }
    async function fetchTodos() {
      try {
        const res = await fetch('/api/todos');
        if (!res.ok) return null;
        return res.json();
      } catch { return null; }
    }

    // Business analytics. /api/analytics/summary already powers the full
    // analytics page; here we just feed it the dashboard's window and render
    // the headline numbers.
    async function fetchAnalytics(windowKey) {
      try {
        const windowMs = WINDOW_MS[windowKey];
        const qs = windowMs ? `?from=${Date.now() - windowMs}` : '';
        const res = await fetch('/api/analytics/summary' + qs);
        if (!res.ok) return null;
        return res.json();
      } catch { return null; }
    }

    function countOrdersInWindow(state, windowKey) {
      if (!state?.orders) return { total: 0, new: 0, shipped: 0, revenue: 0 };
      const windowMs = WINDOW_MS[windowKey];
      const cutoff = windowMs ? Date.now() - windowMs : 0;
      let total = 0, shipped = 0, revenue = 0;
      const platforms = Object.values(state.orders);
      for (const byPlatform of platforms) {
        if (!byPlatform || typeof byPlatform !== 'object') continue;
        for (const order of Object.values(byPlatform)) {
          const ts = Number(order.createdTimestamp) * 1000 || Date.parse(order.createdAt) || 0;
          if (ts < cutoff) continue;
          total += 1;
          if (order.isShipped) shipped += 1;
          const price = Number(order?.totalPrice?.amount ?? order?.totalPrice) || 0;
          revenue += price;
        }
      }
      return { total, new: total - shipped, shipped, revenue };
    }

    function renderWindowToggle(root) {
      root.innerHTML = WINDOW_KEYS.map(k => `
        <button type="button" class="window-tab ${k === currentWindow ? 'is-active' : ''}" data-window="${k}">
          ${WINDOW_LABELS[k]}
        </button>
      `).join('');
    }

    function outcomesHint(byOutcome) {
      if (!byOutcome) return '';
      const parts = [];
      if (byOutcome.succeeded) parts.push(`${byOutcome.succeeded} ✓`);
      if (byOutcome.failed) parts.push(`${byOutcome.failed} ✗`);
      if (byOutcome.pending) parts.push(`${byOutcome.pending} pending`);
      if (byOutcome.running) parts.push(`${byOutcome.running} running`);
      if (byOutcome['awaiting-confirmation']) parts.push(`${byOutcome['awaiting-confirmation']} awaiting`);
      return parts.join(' · ') || 'no jobs in this window';
    }

    function renderKpis(root, { overview, orders }) {
      const tiles = [
        { label: 'Plates printed', value: fmtInt(overview.plates), hint: outcomesHint(overview.jobsByOutcome) },
        { label: 'Filament used', value: fmtGrams(overview.grams), hint: overview.grams > 0 ? 'across all plates' : 'no plates yet' },
        { label: 'Filament cost', value: fmtMoney(overview.cost), hint: 'based on parts_list $/kg' },
        { label: 'Orders', value: fmtInt(orders.total), hint: `${fmtInt(orders.shipped)} shipped · ${fmtMoney(orders.revenue)}` },
      ];
      root.innerHTML = tiles.map(t => `
        <div class="kpi-tile">
          <div class="kpi-label">${esc(t.label)}</div>
          <div class="kpi-value">${t.value}</div>
          <div class="kpi-hint">${esc(t.hint || '')}</div>
        </div>
      `).join('');
    }

    function renderUptimeStrip(root, uptime) {
      if (!uptime || uptime.length === 0) {
        root.innerHTML = `<div class="dash-empty">No printer state data yet — telemetry starts recording on the next printer status change.</div>`;
        return;
      }
      root.innerHTML = uptime.map(u => {
        const total = (u.printing_ms || 0) + (u.idle_ms || 0) + (u.offline_ms || 0) + (u.failed_ms || 0);
        const window = u.window_ms || total || 1;
        const observed = total;
        const unknown = Math.max(0, window - observed);
        const segs = [
          { cls: 'printing', ms: u.printing_ms, label: 'Printing' },
          { cls: 'idle', ms: u.idle_ms, label: 'Idle' },
          { cls: 'offline', ms: u.offline_ms, label: 'Offline' },
          { cls: 'failed', ms: u.failed_ms, label: 'Failed' },
          { cls: 'unknown', ms: unknown, label: 'Unobserved' },
        ].filter(s => s.ms > 0);
        return `
          <div class="uptime-row">
            <div class="uptime-row-head">
              <span class="uptime-name">${esc(u.printer_name)}</span>
              <span class="uptime-pct">${fmtPct(u.printing_pct || 0)} printing</span>
            </div>
            <div class="uptime-bar" title="${fmtDuration(u.printing_ms)} printing · ${fmtDuration(u.idle_ms)} idle · ${fmtDuration(u.offline_ms)} offline">
              ${segs.map(s => `<span class="uptime-seg uptime-seg--${s.cls}" style="flex:${s.ms} 0 0" title="${s.label}: ${fmtDuration(s.ms)}"></span>`).join('')}
            </div>
          </div>
        `;
      }).join('');
    }

    function renderPerPrinter(root, { perPrinter, uptime }) {
      const uptimeMap = new Map((uptime || []).map(u => [u.printer_name, u]));
      const names = new Set([
        ...(perPrinter || []).map(p => p.printer_name),
        ...(uptime || []).map(u => u.printer_name),
      ]);
      if (names.size === 0) {
        root.innerHTML = `<div class="dash-empty">No per-printer data yet.</div>`;
        return;
      }
      const rows = [...names].map(name => {
        const pp = (perPrinter || []).find(p => p.printer_name === name) || { plates: 0, grams: 0, cost: 0 };
        const up = uptimeMap.get(name) || { printing_pct: 0 };
        return `
          <div class="printer-card">
            <div class="printer-card-head">
              <span class="printer-card-name">${esc(name)}</span>
              <span class="printer-card-uptime">${fmtPct(up.printing_pct || 0)} uptime</span>
            </div>
            <div class="printer-card-metrics">
              <div><div class="pc-label">Plates</div><div class="pc-value">${fmtInt(pp.plates)}</div></div>
              <div><div class="pc-label">Filament</div><div class="pc-value">${fmtGrams(pp.grams)}</div></div>
              <div><div class="pc-label">Cost</div><div class="pc-value">${fmtMoney(pp.cost)}</div></div>
            </div>
          </div>
        `;
      });
      root.innerHTML = rows.join('');
    }

    function renderSeries(root, series) {
      if (!series || series.length === 0) {
        root.innerHTML = `<div class="dash-empty">No history yet.</div>`;
        return;
      }
      const maxPlates = Math.max(1, ...series.map(s => s.plates));
      const maxCost = Math.max(0.01, ...series.map(s => s.cost));
      const w = 720, h = 140, pad = 8;
      const innerW = w - pad * 2;
      const barW = innerW / series.length;
      const bars = series.map((s, i) => {
        const x = pad + i * barW;
        const barH = (s.plates / maxPlates) * (h - pad * 2);
        const y = h - pad - barH;
        const date = new Date(s.date_ms).toISOString().slice(0, 10);
        return `<rect x="${x}" y="${y}" width="${barW - 1}" height="${barH}" class="spark-bar">
          <title>${date}: ${s.plates} plate(s), ${fmtGrams(s.grams)}, ${fmtMoney(s.cost)}</title>
        </rect>`;
      }).join('');
      const linePts = series.map((s, i) => {
        const x = pad + i * barW + barW / 2;
        const y = h - pad - (s.cost / maxCost) * (h - pad * 2);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      }).join(' ');
      root.innerHTML = `
        <div class="spark-head">
          <span class="spark-title">Daily plates (30d)</span>
          <span class="spark-legend"><span class="spark-swatch spark-swatch--bar"></span>plates <span class="spark-swatch spark-swatch--line"></span>cost</span>
        </div>
        <svg class="spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
          ${bars}
          <polyline class="spark-cost-line" points="${linePts}" fill="none" />
        </svg>
      `;
    }

    function renderLastUpdate(root, overview) {
      const when = overview?.now ? new Date(overview.now) : new Date();
      root.textContent = `Updated ${when.toLocaleTimeString()}`;
    }

    // Production density heatmap.
    //
    // Grid is FIXED at 7 rows × 53 cols (371 cells) for every window — the
    // dashboard never reflows when you change windows. What changes is the
    // axis labelling, which scales to the time frame:
    //   day  — y = hour-of-day,    x = (sub-day intervals, ~27 min/col)
    //   7d   — y = day-of-week,    x = (sub-week, ~3.17h/col)
    //   30d  — y = day-of-week,    x = (sub-month, ~13.6h/col)
    //   all  — y = day-of-week,    x = week-of-year (cell = 1 day)
    //
    // Bucketing: server returns 371 chronological buckets. Cell at
    // (row=i%7, col=floor(i/7)). For 'all' the server aligns to a Sunday so
    // this lays out as the canonical GitHub-style year heatmap.
    //
    // Numerator = printing_ms across all printers for the bucket.
    // Denominator = capacity_ms = sum of any non-offline state across all
    // printers for the bucket. A bucket where every printer was disconnected
    // shows as a "no signal" tile (different shade from low-utilization).
    const HM_ROWS = 7;
    // cols is now dynamic — set per-render from payload.cols (echoed by
    // the server so client and server agree on the bucket layout).

    function bucketTitle(b, windowKey) {
      const d = new Date(b.start_ms);
      const end = new Date(b.end_ms);
      const utilPct = b.capacity_ms > 0 ? (b.printing_ms / b.capacity_ms) : 0;
      const pctLabel = b.capacity_ms > 0 ? `${(utilPct * 100).toFixed(0)}%` : 'no printers connected';
      const printedH = (b.printing_ms / 3600_000);
      const capH = (b.capacity_ms / 3600_000);
      let when;
      if (windowKey === 'all') {
        // Daily cells — just the date.
        when = d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
      } else if ((b.end_ms - b.start_ms) >= 3600_000) {
        // Hour-or-larger cells — date + time range.
        when = d.toLocaleDateString([], { month: 'short', day: 'numeric' })
             + ' · ' + d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
             + '–' + end.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      } else {
        // Sub-hour cells (day / 7d windows) — minute-level range.
        when = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
             + '–' + end.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      }
      return `${when} · ${pctLabel} · ${printedH.toFixed(2)}h printed of ${capH.toFixed(2)}h capacity`;
    }

    // Y-axis labels (7 entries). Every other entry is blank to keep the
    // strip readable at the cell heights we use.
    function yLabelsFor(windowKey) {
      if (windowKey === 'day') {
        // 24h split into 7 bins → labels are the start-hour of each bin.
        const out = [];
        for (let r = 0; r < 7; r++) {
          const h = Math.round(r * 24 / 7);
          out.push(r % 2 === 0 ? formatHour12(h) : '');
        }
        return out;
      }
      // 7d / 30d / all: rows aren't strictly day-of-week (the bucketing is
      // chrono-flat for short windows), but row 0 of `all` lands on Sunday
      // and we keep the same labels for visual continuity across windows.
      return ['Sun', '', 'Tue', '', 'Thu', '', 'Sat'];
    }

    // X-axis labels: an HTML grid with `grid-column` placement, sparse so
    // labels don't overlap. Step is derived from the actual `cols` count so
    // labels stay readable across viewport sizes (more cols → wider step).
    function xLabelsHtml(windowKey, cellMap, cols) {
      const ticks = [];
      const dateAt = (col) => {
        for (let r = 0; r < HM_ROWS; r++) {
          const b = cellMap.get(r * cols + col);
          if (b) return new Date(b.start_ms);
        }
        return null;
      };
      // Aim for ~7 visible ticks regardless of cols.
      const sparseStep = Math.max(1, Math.round(cols / 7));
      if (windowKey === 'all') {
        // Month tick whenever a column's first day crosses into a new month.
        let lastMonth = -1;
        for (let c = 0; c < cols; c++) {
          const d = dateAt(c);
          if (!d) continue;
          if (d.getMonth() !== lastMonth) {
            lastMonth = d.getMonth();
            ticks.push(`<span style="grid-column: ${c + 1}">${d.toLocaleDateString([], { month: 'short' })}</span>`);
          }
        }
      } else if (windowKey === 'day') {
        for (let c = 0; c < cols; c += sparseStep) {
          const d = dateAt(c);
          if (!d) continue;
          ticks.push(`<span style="grid-column: ${c + 1}">${d.toLocaleTimeString([], { hour: 'numeric' })}</span>`);
        }
      } else if (windowKey === '7d') {
        // Label whenever the date changes — gives one tick per day across
        // the 7-day window, regardless of cols.
        let lastDay = -1;
        for (let c = 0; c < cols; c++) {
          const d = dateAt(c);
          if (!d) continue;
          if (d.getDate() !== lastDay) {
            lastDay = d.getDate();
            ticks.push(`<span style="grid-column: ${c + 1}">${d.toLocaleDateString([], { weekday: 'short' })}</span>`);
          }
        }
      } else {
        for (let c = 0; c < cols; c += sparseStep) {
          const d = dateAt(c);
          if (!d) continue;
          ticks.push(`<span style="grid-column: ${c + 1}">${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}</span>`);
        }
      }
      return ticks.join('');
    }

    function renderHeatmap(root, payload, windowKey) {
      if (!payload || !Array.isArray(payload.buckets) || payload.buckets.length === 0) {
        root.innerHTML = `<div class="dash-empty">No printer telemetry yet.</div>`;
        return;
      }
      const buckets = payload.buckets;
      // Trust the server's echo of cols — it controls how many buckets it
      // sent. Defaults to 53 if absent (legacy responses).
      const cols = Number(payload.cols) || 53;

      // Lay out buckets as row=i%7, col=floor(i/7). The server is in charge
      // of sending exactly 7×cols chronologically-ordered buckets.
      const cellMap = new Map();
      for (let i = 0; i < buckets.length && i < HM_ROWS * cols; i++) {
        const row = i % HM_ROWS;
        const col = Math.floor(i / HM_ROWS);
        cellMap.set(row * cols + col, buckets[i]);
      }

      const cellsHtml = [];
      for (let r = 0; r < HM_ROWS; r++) {
        for (let c = 0; c < cols; c++) {
          const b = cellMap.get(r * cols + c);
          if (!b) {
            cellsHtml.push(`<div class="hm-cell hm-cell--empty"></div>`);
            continue;
          }
          let cls = 'hm-cell';
          if (b.capacity_ms <= 0) {
            cls += ' hm-cell--no-signal';
          } else {
            const u = b.printing_ms / b.capacity_ms;
            if (u <= 0) cls += ' hm-cell--l0';
            else if (u < 0.25) cls += ' hm-cell--l1';
            else if (u < 0.5) cls += ' hm-cell--l2';
            else if (u < 0.75) cls += ' hm-cell--l3';
            else cls += ' hm-cell--l4';
          }
          cellsHtml.push(`<div class="${cls}" title="${esc(bucketTitle(b, windowKey))}"></div>`);
        }
      }

      const yLabels = yLabelsFor(windowKey);
      const xLabels = xLabelsHtml(windowKey, cellMap, cols);

      // Headline %: overall utilization across the entire window. Computed
      // here so the user gets a single anchoring number above the grid.
      const totalPrinting = buckets.reduce((s, b) => s + b.printing_ms, 0);
      const totalCapacity = buckets.reduce((s, b) => s + b.capacity_ms, 0);
      const overall = totalCapacity > 0 ? (totalPrinting / totalCapacity * 100).toFixed(1) + '%' : '—';

      // Inline grid-template-columns lets cols vary per render without
      // touching CSS. Aspect-ratio on the grid keeps cells square at any
      // col count: width / cols ≈ height / 7.
      root.innerHTML = `
        <div class="hm-head">
          <div class="hm-head-left">
            <span class="hm-title">Production density</span>
            <span class="hm-subtitle">${esc(overall)} of capacity used</span>
          </div>
          <div class="hm-toggle">
            <button type="button" class="hm-toggle-btn ${windowKey === '30d' ? 'is-active' : ''}" data-heatmap-window="30d">30 days</button>
            <button type="button" class="hm-toggle-btn ${windowKey === 'all' ? 'is-active' : ''}" data-heatmap-window="all">All time</button>
          </div>
        </div>
        <div class="hm-body">
          <div class="hm-y-labels">
            ${yLabels.map(l => `<span>${esc(l)}</span>`).join('')}
          </div>
          <div class="hm-grid" style="grid-template-columns: repeat(${cols}, 1fr); aspect-ratio: ${cols} / 7;">
            ${cellsHtml.join('')}
          </div>
          <div class="hm-x-labels" style="grid-template-columns: repeat(${cols}, 1fr);">
            ${xLabels}
          </div>
        </div>
      `;
    }

    function formatHour12(h) {
      const hh = ((h % 12) || 12);
      const ap = h < 12 ? 'a' : 'p';
      return `${hh}${ap}`;
    }

    // To-do list. Per-user (server gates by req.auth.user.id). All state
    // changes go through the server; we only render the response shape.
    function renderTodos(root, payload) {
      const todos = (payload && Array.isArray(payload.todos)) ? payload.todos : [];
      const open = todos.filter(t => !t.done);
      const done = todos.filter(t => t.done);
      const ordered = [...open, ...done];

      const rows = ordered.map(t => `
        <li class="todo-row ${t.done ? 'is-done' : ''}" data-id="${t.id}">
          <label class="todo-check">
            <input type="checkbox" ${t.done ? 'checked' : ''} data-action="toggle" />
            <span class="todo-check-box"></span>
          </label>
          <span class="todo-title">${esc(t.title)}</span>
          <button type="button" class="todo-delete" data-action="delete" title="Delete" aria-label="Delete">×</button>
        </li>
      `).join('');

      const empty = ordered.length === 0
        ? `<li class="todo-empty">Nothing yet — add your first to-do above.</li>`
        : '';

      root.innerHTML = `
        <div class="todo-head">
          <h3 class="dash-section-title">To-do</h3>
          <span class="todo-count">${open.length} open${done.length ? ` · ${done.length} done` : ''}</span>
        </div>
        <form class="todo-add" data-action="add">
          <input type="text" class="todo-input" placeholder="Add a to-do…" maxlength="500" autocomplete="off" />
          <button type="submit" class="todo-add-btn">Add</button>
        </form>
        <ul class="todo-list">
          ${empty}${rows}
        </ul>
      `;
    }

    // Local cache so optimistic updates can survive a refresh tick.
    let todosState = { todos: [] };

    async function reloadTodos() {
      const data = await fetchTodos();
      if (data) {
        todosState = data;
        const root = document.getElementById('dash-todos');
        if (root) renderTodos(root, todosState);
      }
    }

    function bindTodoInteractions() {
      const root = document.getElementById('dash-todos');
      if (!root || root.dataset.bound === '1') return;
      root.dataset.bound = '1';

      // Add — submit through the form so Enter works.
      root.addEventListener('submit', async (e) => {
        const form = e.target.closest('[data-action="add"]');
        if (!form) return;
        e.preventDefault();
        const input = form.querySelector('.todo-input');
        const title = (input.value || '').trim();
        if (!title) return;
        input.value = '';
        try {
          const res = await fetch('/api/todos', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title }),
          });
          if (res.ok) {
            const data = await res.json();
            todosState.todos = [data.todo, ...(todosState.todos || [])];
            renderTodos(root, todosState);
          }
        } catch (err) {
          console.error('Add todo failed:', err);
        }
      });

      // Toggle done / delete — both delegate off [data-action].
      root.addEventListener('click', async (e) => {
        const li = e.target.closest('.todo-row');
        if (!li) return;
        const id = Number(li.dataset.id);

        const del = e.target.closest('[data-action="delete"]');
        if (del) {
          li.classList.add('is-removing');
          // Wait for the slide-out animation, then refresh from the server
          // so the count + ordering reconcile.
          setTimeout(async () => {
            try {
              await fetch(`/api/todos/${id}`, { method: 'DELETE' });
              todosState.todos = (todosState.todos || []).filter(t => t.id !== id);
              renderTodos(root, todosState);
            } catch (err) { console.error('Delete failed:', err); }
          }, 180);
          return;
        }
      });

      root.addEventListener('change', async (e) => {
        const cb = e.target.closest('[data-action="toggle"]');
        if (!cb) return;
        const li = cb.closest('.todo-row');
        const id = Number(li.dataset.id);
        const done = cb.checked;
        try {
          const res = await fetch(`/api/todos/${id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ done }),
          });
          if (res.ok) {
            const data = await res.json();
            todosState.todos = (todosState.todos || []).map(t => t.id === id ? data.todo : t);
            renderTodos(root, todosState);
          }
        } catch (err) { console.error('Toggle failed:', err); }
      });
    }

    // Business snapshot tiles. Profit = total revenue minus COGS, shipping
    // cost, and platform fees. Several inputs are NULL until backfilled
    // (Pirateship shipping cost, platform fee settlement, COGS cache) — when
    // any are missing we render the tile as partial so a half-filled number
    // doesn't get mistaken for the truth.
    function renderBusiness(root, summary) {
      if (!summary) {
        root.innerHTML = `<div class="dash-empty">No analytics data yet.</div>`;
        return;
      }
      const revenueCents = Number(summary.totalCents) || 0;
      const cogsCents = summary.cogsCents;
      const shippingCostCents = summary.shippingCostCents;
      const feesCents = summary.platformFeesCents;

      const profitInputsKnown = cogsCents != null && shippingCostCents != null && feesCents != null;
      const profitCents = profitInputsKnown
        ? revenueCents - (cogsCents || 0) - (shippingCostCents || 0) - (feesCents || 0)
        : null;
      const profitMargin = (profitCents != null && revenueCents > 0)
        ? (profitCents / revenueCents)
        : null;

      function partialHint(known, total) {
        if (total === 0) return '';
        if (known >= total) return `${fmtInt(known)} of ${fmtInt(total)} orders`;
        return `partial — ${fmtInt(total - known)} unknown`;
      }

      const tiles = [
        {
          label: 'Revenue',
          value: fmtMoneyCents(revenueCents),
          hint: `${fmtInt(summary.ordersPlaced || 0)} order${summary.ordersPlaced === 1 ? '' : 's'} placed`,
        },
        {
          label: 'Net profit',
          value: profitCents != null ? fmtMoneyCents(profitCents) : '—',
          hint: profitMargin != null
            ? `${(profitMargin * 100).toFixed(1)}% margin`
            : 'awaiting cost data',
          tone: profitCents != null && profitCents < 0 ? 'negative' : 'positive',
        },
        {
          label: 'Shipping cost paid',
          value: shippingCostCents != null ? fmtMoneyCents(shippingCostCents) : '—',
          hint: shippingCostCents != null
            ? `customer paid ${fmtMoneyCents(summary.shippingChargedCents || 0)}`
            : partialHint(summary.shippingCostKnown || 0, summary.ordersShipped || 0),
        },
        {
          label: 'Platform fees',
          value: feesCents != null ? fmtMoneyCents(feesCents) : '—',
          hint: feesCents != null && revenueCents > 0
            ? `${(feesCents / revenueCents * 100).toFixed(1)}% of revenue`
            : partialHint(summary.feesKnown || 0, summary.ordersPlaced || 0),
        },
        {
          label: 'COGS',
          value: cogsCents != null ? fmtMoneyCents(cogsCents) : '—',
          hint: cogsCents != null
            ? `${fmtInt(summary.cogsKnown || 0)} of ${fmtInt(summary.ordersPlaced || 0)} priced`
            : partialHint(summary.cogsKnown || 0, summary.ordersPlaced || 0),
        },
      ];

      root.innerHTML = tiles.map(t => `
        <div class="kpi-tile ${t.tone === 'negative' ? 'kpi-tile--negative' : ''}">
          <div class="kpi-label">${esc(t.label)}</div>
          <div class="kpi-value">${esc(t.value)}</div>
          <div class="kpi-hint">${esc(t.hint || '')}</div>
        </div>
      `).join('');
    }

    // Per-platform horizontal bars — relative share of revenue across Etsy/
    // eBay/Medusa/TikTok. Hidden when there's a single platform or no data.
    function renderPlatformBars(root, summary) {
      const rows = (summary?.byPlatform || []).filter(p => (p.total_cents || 0) > 0);
      if (rows.length === 0) {
        root.innerHTML = `<div class="dash-empty">No sales in this window.</div>`;
        return;
      }
      const max = Math.max(1, ...rows.map(r => r.total_cents));
      const ordered = [...rows].sort((a, b) => b.total_cents - a.total_cents);
      root.innerHTML = ordered.map(r => {
        const pct = (r.total_cents / max) * 100;
        return `
          <div class="platform-bar-row">
            <span class="platform-bar-name">${esc(r.platform)}</span>
            <span class="platform-bar-value">${fmtMoneyCents(r.total_cents)}</span>
            <div class="platform-bar-track">
              <div class="platform-bar-fill" style="width: ${pct.toFixed(1)}%"></div>
            </div>
            <span class="platform-bar-orders">${fmtInt(r.orders_placed)} order${r.orders_placed === 1 ? '' : 's'}</span>
          </div>
        `;
      }).join('');
    }

    async function refresh() {
      const els = {
        toggle: document.getElementById('dash-window'),
        heatmap: document.getElementById('dash-heatmap'),
        kpis: document.getElementById('dash-kpis'),
        business: document.getElementById('dash-business'),
        platforms: document.getElementById('dash-platforms'),
        uptime: document.getElementById('dash-uptime'),
        perPrinter: document.getElementById('dash-per-printer'),
        series: document.getElementById('dash-series'),
        lastUpdate: document.getElementById('dash-last-update'),
      };
      try {
        const [stats, state, analytics, heatmap] = await Promise.all([
          fetchOverview(currentWindow),
          fetchOrderState(),
          fetchAnalytics(currentWindow),
          fetchHeatmap(heatmapWindow, computeHeatmapCols()),
        ]);
        const overview = stats.overview;
        const orders = countOrdersInWindow(state, currentWindow);
        if (els.toggle) renderWindowToggle(els.toggle);
        if (els.heatmap) renderHeatmap(els.heatmap, heatmap, heatmapWindow);
        if (els.kpis) renderKpis(els.kpis, { overview, orders });
        if (els.business) renderBusiness(els.business, analytics);
        if (els.platforms) renderPlatformBars(els.platforms, analytics);
        if (els.uptime) renderUptimeStrip(els.uptime, overview.uptime);
        if (els.perPrinter) renderPerPrinter(els.perPrinter, overview);
        if (els.series) renderSeries(els.series, stats.series);
        if (els.lastUpdate) renderLastUpdate(els.lastUpdate, overview);
      } catch (e) {
        console.error('Dashboard refresh failed:', e);
        if (els.lastUpdate) els.lastUpdate.textContent = 'Failed to refresh';
      }
    }

    function bindInteractions() {
      const toggle = document.getElementById('dash-window');
      if (toggle) {
        toggle.addEventListener('click', (e) => {
          const btn = e.target.closest('[data-window]');
          if (!btn) return;
          currentWindow = btn.dataset.window;
          localStorage.setItem('dashboard.window', currentWindow);
          refresh();
        });
      }
    }

    // Focused heatmap refresh — used by the in-panel toggle and the resize
    // observer so we don't refetch the rest of the dashboard for those.
    async function refreshHeatmap() {
      const el = document.getElementById('dash-heatmap');
      if (!el) return;
      const data = await fetchHeatmap(heatmapWindow, computeHeatmapCols());
      renderHeatmap(el, data, heatmapWindow);
    }

    renderWindowToggle(document.getElementById('dash-window'));
    bindInteractions();
    // Todos render once on boot and bind their own delegated handlers — we
    // don't want to wipe an in-progress text input every 15s on poll.
    reloadTodos().then(() => bindTodoInteractions());
    refresh();
    if (pollHandle) clearInterval(pollHandle);
    pollHandle = setInterval(refresh, 15000);
    window.addEventListener('dashboard:refresh', refresh);

    // Heatmap toggle (30d ↔ all) — delegated on the wrap so it survives
    // the renderHeatmap's full innerHTML rewrite.
    const heatmapEl = document.getElementById('dash-heatmap');
    if (heatmapEl) {
      heatmapEl.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-heatmap-window]');
        if (!btn) return;
        const next = btn.dataset.heatmapWindow;
        if (!HEATMAP_WINDOW_KEYS.includes(next) || next === heatmapWindow) return;
        heatmapWindow = next;
        localStorage.setItem('dashboard.heatmap.window', heatmapWindow);
        refreshHeatmap();
      });
    }

    // Re-fetch the heatmap when the panel width changes meaningfully (window
    // resize, sidebar toggle, dev-tools open, etc.). Debounced so a continuous
    // resize doesn't fire a request every animation frame; thresholded so
    // sub-pixel jitter doesn't trigger work.
    if (heatmapEl && typeof ResizeObserver !== 'undefined') {
      let lastCols = computeHeatmapCols();
      let resizeTimer = null;
      const ro = new ResizeObserver(() => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
          const next = computeHeatmapCols();
          if (Math.abs(next - lastCols) >= 2) {
            lastCols = next;
            refreshHeatmap();
          }
        }, 200);
      });
      ro.observe(heatmapEl);
    }
  }

  // ===========================================================================
  // Collab dashboard (royalty timeline)
  // ===========================================================================

  function startCollabDashboard() {
    const WINDOW_KEYS = ['1d', '7d', '30d', '90d', 'all'];
    const WINDOW_LABELS = { '1d': '24 hours', '7d': '7 days', '30d': '30 days', '90d': '90 days', all: 'All time' };

    let currentWindow = localStorage.getItem('dashboard.collab.window') || '30d';
    if (!WINDOW_KEYS.includes(currentWindow)) currentWindow = '30d';
    let pollHandle = null;

    function renderWindowToggle(root) {
      root.innerHTML = WINDOW_KEYS.map(k => `
        <button type="button" class="window-tab ${k === currentWindow ? 'is-active' : ''}" data-window="${k}">
          ${WINDOW_LABELS[k]}
        </button>
      `).join('');
    }

    function renderStats(root, summary, windowLabel) {
      const tiles = [
        { label: `Earnings (${windowLabel})`, value: fmtMoneyCents(summary.window_cents), hint: `${fmtInt(summary.units)} unit${summary.units === 1 ? '' : 's'} · ${fmtInt(summary.orders)} order${summary.orders === 1 ? '' : 's'}` },
        { label: 'Last 24 hours', value: fmtMoneyCents(summary.last_24h_cents), hint: 'royalties shipped today' },
        { label: '7-day rolling avg / day', value: fmtMoneyCents(summary.rolling_7d_avg_cents), hint: 'last 7 days ÷ 7' },
      ];
      root.innerHTML = tiles.map(t => `
        <div class="kpi-tile">
          <div class="kpi-label">${esc(t.label)}</div>
          <div class="kpi-value">${t.value}</div>
          <div class="kpi-hint">${esc(t.hint || '')}</div>
        </div>
      `).join('');
    }

    // Format an x-axis tick label appropriate to the bucket size. Day-or-shorter
    // buckets get short forms; week/month get a date that reads as "the start
    // of the period."
    function formatBucketLabel(ms, bucketSize) {
      const d = new Date(ms);
      if (bucketSize === 'hour') {
        return d.toLocaleTimeString([], { hour: 'numeric' });
      } else if (bucketSize === 'day') {
        return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
      } else if (bucketSize === 'week') {
        return 'Week of ' + d.toLocaleDateString([], { month: 'short', day: 'numeric' });
      } else {
        return d.toLocaleDateString([], { month: 'short', year: 'numeric' });
      }
    }

    // Hover-aware bar chart. Bars live inside a stretchy SVG (so they fill the
    // container width regardless of bucket count); tick labels live in an HTML
    // strip below the SVG so they aren't distorted by the SVG's horizontal
    // scaling.
    function renderChart(root, payload) {
      const series = payload.series || [];
      if (series.length === 0) {
        root.innerHTML = `<div class="dash-empty">No royalty activity in this window.</div>`;
        return;
      }
      const maxCents = Math.max(1, ...series.map(s => s.royalty_cents));
      const w = 1000, h = 200, padX = 0, padY = 4;
      const innerW = w - padX * 2;
      const barW = innerW / series.length;

      const bars = series.map((s, i) => {
        const x = padX + i * barW;
        const barH = (s.royalty_cents / maxCents) * (h - padY * 2);
        const y = h - padY - barH;
        const label = formatBucketLabel(s.bucket_start_ms, payload.bucket_size);
        return `<rect x="${x}" y="${y}" width="${Math.max(1, barW - 2)}" height="${barH}" class="collab-chart-bar">
          <title>${esc(label)}: ${fmtMoneyCents(s.royalty_cents)} · ${s.units} unit${s.units === 1 ? '' : 's'}</title>
        </rect>`;
      }).join('');

      // ~6 evenly-spaced tick labels in an HTML strip — flex layout spreads
      // them across the chart width so they line up with the bars they index.
      const targetTicks = Math.min(7, series.length);
      const tickStep = Math.max(1, Math.floor((series.length - 1) / Math.max(1, targetTicks - 1)));
      const tickHtml = series.map((s, i) => {
        const isFirst = i === 0;
        const isLast = i === series.length - 1;
        const onStep = (i % tickStep === 0);
        if (!isFirst && !isLast && !onStep) return '';
        const label = formatBucketLabel(s.bucket_start_ms, payload.bucket_size);
        return `<span class="collab-chart-tick">${esc(label)}</span>`;
      }).filter(Boolean).join('');

      const yMaxLabel = fmtMoneyCents(maxCents);

      root.innerHTML = `
        <div class="collab-chart-head">
          <span class="collab-chart-title">Royalties earned (${esc(WINDOW_LABELS[payload.window] || payload.window)})</span>
          <span class="collab-chart-meta">peak: ${esc(yMaxLabel)} per ${esc(payload.bucket_size)}</span>
        </div>
        <svg class="collab-chart-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
          <line x1="0" y1="${h - padY}" x2="${w}" y2="${h - padY}" class="collab-chart-axis" />
          ${bars}
        </svg>
        <div class="collab-chart-ticks">${tickHtml}</div>
      `;
    }

    function renderJobs(root, jobsResp) {
      const jobs = (jobsResp?.jobs || []).filter(j => j.status === 'open');
      if (jobs.length === 0) {
        root.innerHTML = `<div class="dash-empty">No open design jobs right now — check back later.</div>`;
        return;
      }
      // Most-recent first; cap at 5 so the dashboard doesn't run away.
      const top = jobs
        .sort((a, b) => (b.created_at || 0) - (a.created_at || 0))
        .slice(0, 5);
      root.innerHTML = top.map(j => {
        const priceRange = (j.price_min_cents != null && j.price_max_cents != null)
          ? `${fmtMoneyCents(j.price_min_cents)}–${fmtMoneyCents(j.price_max_cents)}`
          : null;
        const meta = [
          priceRange ? `est. ${priceRange}` : null,
          j.popularity_stars ? '★'.repeat(j.popularity_stars) + '☆'.repeat(5 - j.popularity_stars) : null,
        ].filter(Boolean).join(' · ');
        const thumbUrl = j.thumbnail_filename
          ? `/jobs-thumbnails/${j.thumbnail_filename}?v=${j.updated_at || 0}`
          : null;
        const thumbHtml = thumbUrl
          ? `<div class="collab-job-thumb"><img src="${esc(thumbUrl)}" alt="" /></div>`
          : `<div class="collab-job-thumb collab-job-thumb--placeholder">📋</div>`;
        return `
          <a class="collab-job-card" href="/jobs.html#job-${encodeURIComponent(j.id)}">
            ${thumbHtml}
            <div class="collab-job-body">
              <div class="collab-job-title">${esc(j.title || '(untitled)')}</div>
              ${meta ? `<div class="collab-job-meta">${esc(meta)}</div>` : ''}
              ${j.description ? `<div class="collab-job-desc">${esc(String(j.description).slice(0, 140))}${String(j.description).length > 140 ? '…' : ''}</div>` : ''}
            </div>
          </a>
        `;
      }).join('');
    }

    async function refresh() {
      const els = {
        toggle: document.getElementById('collab-window'),
        stats: document.getElementById('collab-stats'),
        chart: document.getElementById('collab-chart'),
        jobs: document.getElementById('collab-jobs'),
        lastUpdate: document.getElementById('dash-last-update'),
      };
      try {
        const [dashRes, jobsRes] = await Promise.all([
          fetch(`/api/dashboard/collab?window=${encodeURIComponent(currentWindow)}`),
          fetch('/api/jobs').catch(() => null),
        ]);
        const dash = dashRes.ok ? await dashRes.json() : null;
        const jobs = jobsRes && jobsRes.ok ? await jobsRes.json() : null;

        if (els.toggle) renderWindowToggle(els.toggle);
        if (els.stats && dash) renderStats(els.stats, dash.summary, WINDOW_LABELS[currentWindow] || currentWindow);
        if (els.chart && dash) renderChart(els.chart, dash);
        if (els.jobs) renderJobs(els.jobs, jobs);
        if (els.lastUpdate) els.lastUpdate.textContent = `Updated ${new Date().toLocaleTimeString()}`;
      } catch (e) {
        console.error('Collab dashboard refresh failed:', e);
      }
    }

    function bindInteractions() {
      const toggle = document.getElementById('collab-window');
      if (toggle) {
        toggle.addEventListener('click', (e) => {
          const btn = e.target.closest('[data-window]');
          if (!btn) return;
          currentWindow = btn.dataset.window;
          localStorage.setItem('dashboard.collab.window', currentWindow);
          refresh();
        });
      }
    }

    renderWindowToggle(document.getElementById('collab-window'));
    bindInteractions();
    refresh();
    if (pollHandle) clearInterval(pollHandle);
    pollHandle = setInterval(refresh, 30000);
    window.addEventListener('dashboard:refresh', refresh);
  }

  // ===========================================================================
  // Builder dashboard (printer ops)
  // ===========================================================================

  function startBuilderDashboard() {
    let pollHandle = null;

    async function fetchOverview() {
      const res = await fetch('/api/stats/overview?window=day&days=7');
      if (!res.ok) throw new Error(`stats fetch ${res.status}`);
      return res.json();
    }
    async function fetchOrderState() {
      try {
        const res = await fetch('/api/state');
        if (!res.ok) return null;
        return res.json();
      } catch { return null; }
    }

    function renderUptimeStrip(root, uptime) {
      if (!uptime || uptime.length === 0) {
        root.innerHTML = `<div class="dash-empty">No printer state data yet.</div>`;
        return;
      }
      root.innerHTML = uptime.map(u => {
        const total = (u.printing_ms || 0) + (u.idle_ms || 0) + (u.offline_ms || 0) + (u.failed_ms || 0);
        const window = u.window_ms || total || 1;
        const unknown = Math.max(0, window - total);
        const segs = [
          { cls: 'printing', ms: u.printing_ms, label: 'Printing' },
          { cls: 'idle', ms: u.idle_ms, label: 'Idle' },
          { cls: 'offline', ms: u.offline_ms, label: 'Offline' },
          { cls: 'failed', ms: u.failed_ms, label: 'Failed' },
          { cls: 'unknown', ms: unknown, label: 'Unobserved' },
        ].filter(s => s.ms > 0);
        return `
          <div class="uptime-row">
            <div class="uptime-row-head">
              <span class="uptime-name">${esc(u.printer_name)}</span>
              <span class="uptime-pct">${fmtPct(u.printing_pct || 0)} printing</span>
            </div>
            <div class="uptime-bar">
              ${segs.map(s => `<span class="uptime-seg uptime-seg--${s.cls}" style="flex:${s.ms} 0 0" title="${s.label}: ${fmtDuration(s.ms)}"></span>`).join('')}
            </div>
          </div>
        `;
      }).join('');
    }

    function renderPerPrinter(root, { perPrinter, uptime }) {
      const uptimeMap = new Map((uptime || []).map(u => [u.printer_name, u]));
      const names = new Set([
        ...(perPrinter || []).map(p => p.printer_name),
        ...(uptime || []).map(u => u.printer_name),
      ]);
      if (names.size === 0) {
        root.innerHTML = `<div class="dash-empty">No per-printer data yet.</div>`;
        return;
      }
      const rows = [...names].map(name => {
        const pp = (perPrinter || []).find(p => p.printer_name === name) || { plates: 0, grams: 0, cost: 0 };
        const up = uptimeMap.get(name) || { printing_pct: 0 };
        return `
          <div class="printer-card">
            <div class="printer-card-head">
              <span class="printer-card-name">${esc(name)}</span>
              <span class="printer-card-uptime">${fmtPct(up.printing_pct || 0)} uptime</span>
            </div>
            <div class="printer-card-metrics">
              <div><div class="pc-label">Plates today</div><div class="pc-value">${fmtInt(pp.plates)}</div></div>
              <div><div class="pc-label">Filament</div><div class="pc-value">${fmtGrams(pp.grams)}</div></div>
              <div><div class="pc-label">Cost</div><div class="pc-value">${fmtMoney(pp.cost)}</div></div>
            </div>
          </div>
        `;
      });
      root.innerHTML = rows.join('');
    }

    // The orders page filter "new" is `!o.printStatus || o.printStatus === 'new'`
    // (see public/app.js). Roll those orders up by item title so a builder
    // sees "8 of X to print" instead of a raw order list. Thumbnails come
    // from the same item.imageUrl/item.thumbnail fields the orders page uses.
    function renderQueue(root, state) {
      if (!state?.orders) {
        root.innerHTML = `<div class="dash-empty">No order data yet.</div>`;
        return;
      }
      const platforms = ['etsy', 'ebay', 'medusa', 'tiktok'];
      const newOrders = [];
      for (const p of platforms) {
        const arr = state.orders[p];
        if (!arr) continue;
        // state.orders[p] may be either an array or a map keyed by id
        const list = Array.isArray(arr) ? arr : Object.values(arr);
        for (const o of list) {
          if (!o) continue;
          const ps = o.printStatus;
          if (!ps || ps === 'new') newOrders.push(o);
        }
      }

      const groups = new Map();
      let orderCount = 0;
      for (const o of newOrders) {
        orderCount += 1;
        const items = o.items || o.lineItems || [];
        for (const it of items) {
          const sku = it.sku || it.SKU || '';
          const title = it.title || it.name || sku || '(unnamed item)';
          const thumb = it.imageUrl || it.thumbnail || null;
          const qty = Number(it.quantity || it.qty || 1) || 1;
          const key = sku + '|' + title;
          const cur = groups.get(key) || { title, qty: 0, thumb: null };
          cur.qty += qty;
          if (!cur.thumb && thumb) cur.thumb = thumb;
          groups.set(key, cur);
        }
      }

      if (groups.size === 0) {
        root.innerHTML = `<div class="dash-empty">No new orders waiting to print.</div>`;
        return;
      }

      const rows = [...groups.values()]
        .sort((a, b) => b.qty - a.qty)
        .map(r => {
          const thumbHtml = r.thumb
            ? `<img src="${esc(r.thumb)}" class="builder-queue-thumb" alt="" onerror="this.outerHTML='<div class=\\'builder-queue-thumb placeholder\\'>📦</div>'">`
            : `<div class="builder-queue-thumb placeholder">📦</div>`;
          return `
            <div class="builder-queue-row">
              ${thumbHtml}
              <span class="builder-queue-qty">${fmtInt(r.qty)}x</span>
              <span class="builder-queue-title">${esc(r.title)}</span>
            </div>
          `;
        }).join('');

      root.innerHTML = `
        <div class="builder-queue-summary">
          ${fmtInt(orderCount)} order${orderCount === 1 ? '' : 's'} waiting · ${fmtInt(groups.size)} unique item${groups.size === 1 ? '' : 's'}
        </div>
        ${rows}
      `;
    }

    async function refresh() {
      const els = {
        uptime: document.getElementById('builder-uptime'),
        perPrinter: document.getElementById('builder-per-printer'),
        queue: document.getElementById('builder-queue'),
        lastUpdate: document.getElementById('dash-last-update'),
      };
      try {
        const [stats, state] = await Promise.all([
          fetchOverview(),
          fetchOrderState(),
        ]);
        const overview = stats.overview;
        if (els.uptime) renderUptimeStrip(els.uptime, overview.uptime);
        if (els.perPrinter) renderPerPrinter(els.perPrinter, overview);
        if (els.queue) renderQueue(els.queue, state);
        // Stamp the last-update label only if collab isn't visible — otherwise
        // collab's poll already drives the same indicator.
        const collabEl = document.getElementById('collab-dashboard');
        const collabActive = collabEl && !collabEl.hidden;
        if (els.lastUpdate && !collabActive) {
          els.lastUpdate.textContent = `Updated ${new Date().toLocaleTimeString()}`;
        }
      } catch (e) {
        console.error('Builder dashboard refresh failed:', e);
      }
    }

    refresh();
    if (pollHandle) clearInterval(pollHandle);
    pollHandle = setInterval(refresh, 15000);
    window.addEventListener('dashboard:refresh', refresh);
  }

  // ===========================================================================
  // Boot
  // ===========================================================================

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();

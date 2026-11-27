/* Analytics page — reads /api/analytics/*, renders summary cards,
   time-series charts, ship-time histogram, hourly distribution, customer
   loyalty, and the per-product breakdown bars. Inline SVG charts keep it
   zero-dep. */
(function () {
  const $ = (id) => document.getElementById(id);

  // ---- formatting ------------------------------------------------------
  function fmtMoney(cents) {
    if (cents == null) return '—';
    return '$' + (cents / 100).toFixed(2);
  }
  function fmtMoneyShort(cents) {
    if (cents == null) return '—';
    const d = cents / 100;
    if (d >= 1000) return '$' + (d / 1000).toFixed(1) + 'k';
    return '$' + d.toFixed(0);
  }
  // Ship time comes pre-computed as calendar days from the backend
  // (julianday diff between placement and ship days; placement day itself
  // doesn't count). For averages the backend returns a fractional number;
  // we round up so 3.2 → 4d.
  function fmtShipDays(days) {
    if (days == null) return '—';
    return Math.max(0, Math.ceil(days)) + 'd';
  }
  function fmtDay(ms) {
    if (!ms) return '—';
    return new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric' });
  }
  function fmtWeekday(ms) {
    if (!ms) return '';
    return new Date(ms).toLocaleDateString([], { weekday: 'short' });
  }
  function escapeHtml(s) {
    if (s == null) return '';
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // ---- filter state ----------------------------------------------------
  function readFilters() {
    const fromStr = $('filter-from').value;
    const toStr = $('filter-to').value;
    // Page-wide filters: date + platform. shippedOnly is applied ONLY to the
    // orders table at the bottom of the page — every other panel (revenue
    // per day, orders per day, summary cards, per-platform) shows all orders
    // so an open order's revenue still counts on the day it was placed.
    const filters = {
      platform: $('filter-platform').value,
    };
    if (fromStr) filters.from = new Date(fromStr + 'T00:00:00').getTime();
    if (toStr) filters.to = new Date(toStr + 'T23:59:59').getTime();
    return filters;
  }
  function buildQuery(filters, extra) {
    const params = new URLSearchParams();
    if (filters.from) params.set('from', filters.from);
    if (filters.to) params.set('to', filters.to);
    if (filters.platform) params.set('platform', filters.platform);
    if (filters.shippedOnly) params.set('shippedOnly', '1');
    if (extra) for (const [k, v] of Object.entries(extra)) if (v != null && v !== '') params.set(k, v);
    const s = params.toString();
    return s ? '?' + s : '';
  }

  // ---- inline SVG bar chart --------------------------------------------
  // data: [{ label, values: [n1, n2, ...] }] where values[] is colored by
  // options.colors[]. Grouped bars side-by-side. Simple, no axis ticks.
  // 1-2-5 tick algorithm: returns [0, step, 2*step, ...] where step is the
  // round "nice" interval that produces ~`target` ticks covering [0, max].
  function niceTicks(max, target) {
    if (!(max > 0)) return [0, 1];
    const rawStep = max / Math.max(1, target);
    const mag = Math.pow(10, Math.floor(Math.log10(rawStep)));
    const norm = rawStep / mag;
    const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag;
    const niceMax = Math.ceil(max / step) * step;
    const out = [];
    for (let t = 0; t <= niceMax + 1e-9; t += step) out.push(Math.round(t * 1e6) / 1e6);
    return out;
  }

  // Grouped bar chart with a left-gutter y-axis and an instant custom
  // hover tooltip (no native-title delay). options:
  //   colors: [string]       — one per series
  //   height: number         — svg height in px
  //   tooltipFmt: fn(v, si, datum) → string   formatter for each series line
  //   yFmt: fn(tickValue) → string            axis label formatter
  // Non-zero bars get a minimum 2px height so tiny values are still visible.
  function renderGroupedBars(container, data, options) {
    const W = container.clientWidth || 720;
    const H = options.height || 200;
    const yFmt = options.yFmt || ((v) => String(v));
    // Extra bottom padding (was 28) to fit the two-line date/weekday labels.
    const pad = { top: 10, right: 8, bottom: 42, left: 44 };
    const innerW = W - pad.left - pad.right;
    const innerH = H - pad.top - pad.bottom;
    const colors = options.colors || ['#5ab0ff'];
    const seriesCount = colors.length;
    const tooltipFmt = options.tooltipFmt || ((v) => String(v));
    const MIN_BAR_H = 2;

    // yMax override: when stacking a current/prior compare overlay, both
    // layers must use an identical y-axis so the bar heights are visually
    // comparable. Caller pre-computes the max across both datasets and
    // passes it in. Falls back to per-call auto-fit otherwise.
    const allVals = data.flatMap(d => d.values);
    const rawMax = Math.max(options.yMax || 0, 0, ...allVals);
    const ticks = niceTicks(rawMax, 4);
    const niceMax = ticks[ticks.length - 1] || 1;

    const groupW = data.length > 0 ? innerW / data.length : 0;
    // overlapFrac: 0 = side-by-side bars (default), 0.5 = each subsequent
    // series is shifted so it covers half of the previous one. Wider bars
    // and tighter visual grouping per day, at the cost of partially hiding
    // the earlier series. Drawing order = z-order, so series N+1 sits on
    // top of series N — caller orders `colors` accordingly.
    const overlapFrac = options.overlap || 0;
    const useOverlap = overlapFrac > 0 && seriesCount > 1;
    let barW, slotShift, leftMargin;
    if (useOverlap) {
      // Total footprint per group = barW * (1 + (n-1) * (1 - overlapFrac)).
      // Reserve ~15% of groupW as gutter between adjacent days so the
      // overlap doesn't bleed into the neighbor day's bars.
      const totalSlots = 1 + (seriesCount - 1) * (1 - overlapFrac);
      barW = Math.max(4, (groupW * 0.85) / totalSlots);
      slotShift = barW * (1 - overlapFrac);
      leftMargin = (groupW - (barW + (seriesCount - 1) * slotShift)) / 2;
    } else {
      barW = Math.max(2, groupW / seriesCount - 2);
      slotShift = barW + 2;
      leftMargin = (groupW - seriesCount * barW - (seriesCount - 1) * 2) / 2;
    }

    const pieces = ['<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" height="' + H + '" preserveAspectRatio="none" style="display:block;">'];

    ticks.forEach((tick) => {
      const yPos = H - pad.bottom - (tick / niceMax) * innerH;
      pieces.push('<line x1="' + pad.left + '" y1="' + yPos + '" x2="' + (W - pad.right) + '" y2="' + yPos + '" stroke="rgba(255,255,255,0.08)"/>');
      pieces.push('<text x="' + (pad.left - 6) + '" y="' + (yPos + 3) + '" font-size="10" fill="rgba(255,255,255,0.5)" text-anchor="end">' + escapeHtml(yFmt(tick)) + '</text>');
    });

    data.forEach((d, i) => {
      const groupX = pad.left + i * groupW;
      d.values.forEach((v, si) => {
        if (v <= 0) return;
        const scaled = (v / niceMax) * innerH;
        const h = Math.max(MIN_BAR_H, scaled);
        const x = groupX + leftMargin + si * slotShift;
        const y = H - pad.bottom - h;
        pieces.push('<rect x="' + x + '" y="' + y + '" width="' + barW + '" height="' + h + '" fill="' + colors[si] + '" rx="2"></rect>');
      });
      const step = Math.max(1, Math.ceil(data.length / 8));
      if (i % step === 0) {
        const cx = groupX + groupW / 2;
        // Primary: date (e.g. "Apr 9"). Sub: weekday (e.g. "Tue") — when the
        // datum provides one. Showing every Nth tick auto-scales density so
        // labels don't collide at longer windows (1y, All).
        pieces.push('<text x="' + cx + '" y="' + (H - pad.bottom + 14) + '" font-size="10" fill="rgba(255,255,255,0.5)" text-anchor="middle">' + escapeHtml(d.label) + '</text>');
        if (d.sublabel) {
          pieces.push('<text x="' + cx + '" y="' + (H - pad.bottom + 26) + '" font-size="9" fill="rgba(255,255,255,0.35)" text-anchor="middle">' + escapeHtml(d.sublabel) + '</text>');
        }
      }
    });

    pieces.push('</svg>');
    // Only force `position: relative` when the container has no
    // positioning context yet. We have to check the COMPUTED style
    // because compare-overlay layer divs get their `position: absolute`
    // from a CSS class, not an inline style — checking `style.position`
    // would see empty and clobber the absolute layout, collapsing both
    // layers into normal flow and doubling the chart's height.
    if (getComputedStyle(container).position === 'static') {
      container.style.position = 'relative';
    }
    container.innerHTML = pieces.join('') +
      '<div class="chart-crosshair" style="display:none;"></div>' +
      '<div class="chart-tooltip" style="display:none;"></div>';

    // ---- custom instant tooltip + crosshair ----
    // Uses the SVG's bounding rect to map page-x → viewBox-x → bar index.
    // preserveAspectRatio="none" means the SVG stretches linearly with the
    // container, so ratio math works regardless of actual width.
    const svg = container.querySelector('svg');
    const tip = container.querySelector('.chart-tooltip');
    const cross = container.querySelector('.chart-crosshair');

    const onMove = (ev) => {
      const rect = svg.getBoundingClientRect();
      const pxX = ev.clientX - rect.left;
      const viewX = (pxX / rect.width) * W;
      let idx = Math.floor((viewX - pad.left) / Math.max(1, groupW));
      if (idx < 0) idx = 0;
      if (idx >= data.length) idx = data.length - 1;
      const d = data[idx];
      if (!d) { tip.style.display = 'none'; cross.style.display = 'none'; return; }

      const lines = d.values.map((v, si) => tooltipFmt(v, si, d)).map(escapeHtml).join('<br>');
      tip.innerHTML = '<div class="tip-day">' + escapeHtml(d.label) + '</div>' + lines;
      tip.style.display = 'block';
      // Clamp so the tooltip never hangs off the container's right edge.
      const tipW = tip.offsetWidth;
      let leftPx = pxX + 14;
      if (leftPx + tipW > rect.width - 4) leftPx = pxX - tipW - 14;
      if (leftPx < 4) leftPx = 4;
      tip.style.left = leftPx + 'px';
      let topPx = ev.clientY - rect.top + 14;
      if (topPx + tip.offsetHeight > rect.height - 4) topPx = ev.clientY - rect.top - tip.offsetHeight - 14;
      tip.style.top = Math.max(4, topPx) + 'px';

      // Crosshair sits over the center of the hovered day's group.
      const centerView = pad.left + idx * groupW + groupW / 2;
      const centerPx = (centerView / W) * rect.width;
      cross.style.display = 'block';
      cross.style.left = centerPx + 'px';
    };
    const onLeave = () => {
      tip.style.display = 'none';
      cross.style.display = 'none';
    };
    svg.addEventListener('mousemove', onMove);
    svg.addEventListener('mouseleave', onLeave);
  }

  function renderHorizontalBars(container, data, options) {
    const W = container.clientWidth || 400;
    const rowH = options?.rowHeight || 34;
    const H = Math.max(60, data.length * rowH + 10);
    const labelW = 60;
    const valueW = 40;
    const barArea = W - labelW - valueW - 12;
    const max = Math.max(1, ...data.map(d => d.value));
    const color = options?.color || '#7aa8ff';

    const pieces = ['<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" height="' + H + '">'];
    data.forEach((d, i) => {
      const y = i * rowH + 4;
      const barW = (d.value / max) * barArea;
      pieces.push('<text x="0" y="' + (y + rowH / 2 + 4) + '" font-size="12" fill="rgba(255,255,255,0.65)">' + escapeHtml(d.label) + '</text>');
      pieces.push('<rect x="' + labelW + '" y="' + y + '" width="' + barArea + '" height="' + (rowH - 8) + '" fill="rgba(255,255,255,0.04)" rx="3"/>');
      if (barW > 0) pieces.push('<rect x="' + labelW + '" y="' + y + '" width="' + barW + '" height="' + (rowH - 8) + '" fill="' + color + '" rx="3"/>');
      pieces.push('<text x="' + (W - 4) + '" y="' + (y + rowH / 2 + 4) + '" font-size="12" font-variant-numeric="tabular-nums" fill="rgba(255,255,255,0.85)" text-anchor="end">' + d.value + '</text>');
    });
    pieces.push('</svg>');
    container.innerHTML = pieces.join('');
  }

  // Fill in zero-count days inside a window so the chart shows gaps honestly
  function densifyTimeseries(series, from, to) {
    const map = new Map(series.map(r => [r.day, r]));
    const days = [];
    const start = from ? new Date(from) : (series.length ? new Date(series[0].day + 'T00:00:00') : new Date());
    const end = to ? new Date(to) : new Date();
    const d = new Date(start);
    d.setHours(0, 0, 0, 0);
    const last = new Date(end);
    last.setHours(23, 59, 59, 0);
    while (d <= last) {
      const key = d.toISOString().slice(0, 10);
      days.push(map.get(key) || { day: key, ordersPlaced: 0, ordersShipped: 0, subtotalCents: 0, totalCents: 0 });
      d.setDate(d.getDate() + 1);
    }
    return days;
  }

  // Compute the prior window of equal length immediately preceding `from`.
  // Returns null when no `from` (all-time view) — there's no defensible
  // prior window for that case, so we hide deltas instead of inventing one.
  function priorWindow(filters) {
    if (filters.from == null) return null;
    const to = filters.to != null ? filters.to : Date.now();
    const len = to - filters.from;
    if (!(len > 0)) return null;
    return { from: filters.from - len, to: filters.from - 1, platform: filters.platform };
  }

  // Derive the metrics that aren't returned by the backend directly so the
  // summary card and the prior-period delta both reuse the same math.
  function deriveMetrics(s) {
    const placed = s.ordersPlaced || 0;
    const shipped = s.ordersShipped || 0;
    const total = s.totalCents || 0;
    const subtotal = s.subtotalCents || 0;
    // Best-effort net: NULL components count as zero, matching the way the
    // ribbon already treats partial data. The cards' tooltips warn the user.
    const cogs = s.cogsCents || 0;
    const fees = s.platformFeesCents || 0;
    const shipIn = s.shippingChargedCents || 0;
    const shipOut = s.shippingCostCents || 0;
    const net = total - cogs - fees - shipOut;
    const aov = placed > 0 ? Math.round(total / placed) : null;
    const margin = total > 0 ? (net / total) * 100 : null;
    const linesPerOrder = placed > 0 ? (s.lineCount || 0) / placed : null;
    const shipSubsidy = shipIn - shipOut;
    // Effective fee % = fees / subtotal. Subtotal is pre-tax / pre-shipping,
    // matching how Etsy/eBay actually compute their take.
    const effFeeRate = subtotal > 0 && fees > 0 ? (fees / subtotal) * 100 : null;
    // On-time % is over shipped denominator (an unshipped order can't be
    // on-time yet), not placed.
    const onTimePct = shipped > 0 ? ((s.slaWithin3dCount || 0) / shipped) * 100 : null;
    return { aov, net, margin, linesPerOrder, shipSubsidy, effFeeRate, onTimePct };
  }

  // ---- load + render ---------------------------------------------------
  async function loadAll({ silent = false } = {}) {
    const filters = readFilters();
    const qs = buildQuery(filters);
    // Background auto-refreshes keep the last "Loaded X at HH:MM:SS" label in
    // place until the new data arrives — only explicit loads show "Loading…".
    if (!silent) $('last-sync-info').textContent = 'Loading…';

    try {
      const prior = priorWindow(filters);
      // Products and Customer Loyalty intentionally ignore the page-wide
      // date range — they show all-time data so we can see top performers
      // and repeat customers across the full history of every connected
      // platform. Platform filter still applies so the user can narrow
      // by Etsy / eBay.
      const allTimeFilters = { platform: filters.platform };
      const [summary, priorSummary, ts, priorTs, productsRes, shipTimes, shippingGeo, hourly, customers] = await Promise.all([
        fetch('/api/analytics/summary' + qs).then(r => r.json()),
        // Prior window summary fuels the period-over-period deltas. Resolves
        // to null when there's no comparable window (All / no `from`); the
        // delta renderer treats null as "hide arrows."
        prior ? fetch('/api/analytics/summary' + buildQuery(prior)).then(r => r.json()) : Promise.resolve(null),
        fetch('/api/analytics/timeseries' + qs).then(r => r.json()),
        // Prior-window timeseries powers the compare overlay on the three
        // daily charts (orders / revenue / profit). Same null fallback as
        // priorSummary; the chart renderers hide the toggle when prior is
        // unavailable rather than rendering an empty layer.
        prior ? fetch('/api/analytics/timeseries' + buildQuery(prior)).then(r => r.json()) : Promise.resolve(null),
        fetch('/api/analytics/product-economics' + buildQuery(allTimeFilters)).then(r => r.json()),
        fetch('/api/analytics/ship-times' + buildQuery(filters)).then(r => r.json()),
        // Geo-split shipping totals + top regions per side.
        fetch('/api/analytics/shipping-geo' + buildQuery(filters)).then(r => r.json()),
        fetch('/api/analytics/hourly' + qs).then(r => r.json()),
        // Pull a wider set than we display so re-sorting client-side
        // (orders / spend / AOV / last seen) can surface real top
        // performers even when the default Orders-DESC cut would clip
        // them.
        fetch('/api/analytics/customers' + buildQuery(allTimeFilters, { topLimit: 50 })).then(r => r.json()),
      ]);

      // Customer Loyalty is all-time, so there's no "prior window" to
      // diff against. The ribbon's deltas hide themselves when prior is
      // null.
      const priorCustomers = null;

      renderSummary(summary, priorSummary, prior);
      renderCharts(ts.series || [], filters, priorTs && priorTs.series || null, prior);
      renderProfitChart(ts.series || [], filters, priorTs && priorTs.series || null, prior);
      renderShipTimes(shipTimes.buckets || []);
      renderHourly(hourly.hours || []);
      renderCustomers(customers || {}, priorCustomers, allTimeFilters);
      renderProducts(productsRes.products || []);
      renderShippingGeo(shippingGeo);

      const productCount = (productsRes.products || []).length;
      $('last-sync-info').textContent = 'Loaded ' + productCount + ' products at ' + new Date().toLocaleTimeString();
    } catch (e) {
      $('last-sync-info').textContent = 'Error: ' + e.message;
      console.error(e);
    }
  }

  // Auto-refresh so the page reflects orders the 5-min server sync has put
  // into the ledger since the user opened the tab. Skips while a manual
  // load is still in flight or when the tab is backgrounded. Fires once
  // immediately on visibility-regained so a user coming back to the tab
  // sees fresh data.
  const AUTO_REFRESH_MS = 60 * 1000;
  let _autoRefreshBusy = false;
  async function autoRefresh() {
    if (_autoRefreshBusy) return;
    if (document.visibilityState !== 'visible') return;
    _autoRefreshBusy = true;
    try { await loadAll({ silent: true }); }
    finally { _autoRefreshBusy = false; }
  }

  // Format a percentage delta. Returns { text, cls } where cls is one of
  // is-up / is-down / is-flat for color coding. `lowerIsBetter` flips the
  // up/down color polarity so e.g. ship time getting longer reads red.
  // Hides entirely (returns blanks) when prior is null or zero — there's
  // no defensible % change against a missing or zero baseline.
  function fmtDelta(curr, prior, opts = {}) {
    if (prior == null || curr == null) return { text: '', cls: '' };
    const a = Number(curr), b = Number(prior);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return { text: '', cls: '' };
    if (b === 0) {
      if (a === 0) return { text: 'flat', cls: 'is-flat' };
      // Going from 0 to anything is infinite %; show the absolute direction
      // so the user gets *some* signal. Prefix with "new" to make clear it's
      // not a percentage.
      return { text: '↑ new', cls: opts.lowerIsBetter ? 'is-down' : 'is-up' };
    }
    const pct = ((a - b) / Math.abs(b)) * 100;
    if (Math.abs(pct) < 0.1) return { text: 'flat', cls: 'is-flat' };
    const arrow = pct > 0 ? '↑' : '↓';
    const goingUp = pct > 0;
    const cls = (goingUp === !opts.lowerIsBetter) ? 'is-up' : 'is-down';
    return { text: `${arrow} ${Math.abs(pct).toFixed(pct >= 100 ? 0 : 1)}%`, cls };
  }

  function setDelta(elId, curr, prior, opts) {
    const el = $(elId);
    if (!el) return;
    const { text, cls } = fmtDelta(curr, prior, opts);
    el.textContent = text;
    el.classList.remove('is-up', 'is-down', 'is-flat');
    if (cls) el.classList.add(cls);
  }

  function renderSummary(s, prior, priorWin) {
    $('s-placed').textContent = s.ordersPlaced;
    $('s-revenue').textContent = fmtMoney(s.totalCents);
    $('s-units').textContent = s.unitsSold || 0;

    const m = deriveMetrics(s);
    $('s-aov').textContent = m.aov != null ? fmtMoney(m.aov) : '—';
    $('s-net').textContent = m.net != null && (s.totalCents > 0) ? fmtMoney(m.net) : '—';

    // Caveat Profit when any cost component is partial for the window —
    // otherwise a fresh batch of orders reads like "+30% margin!" simply
    // because fees haven't posted yet.
    const placedTotal = s.ordersPlaced || 0;
    const partial = (s.cogsKnown < placedTotal) || (s.feesKnown < placedTotal) ||
                    (s.shippingCostKnown < (s.ordersShipped || 0));
    $('s-net').title = partial
      ? 'Best estimate: some orders are missing COGS / fee / shipping-cost data, so Profit is overstated.'
      : 'Profit = Revenue − COGS − Platform Fees − Shipping Out.';

    // Period-over-period deltas. The prior summary may be null (All / no
    // `from`); setDelta handles that as "render nothing."
    const priorMetrics = prior ? deriveMetrics(prior) : null;
    setDelta('d-placed', s.ordersPlaced, prior?.ordersPlaced);
    setDelta('d-units', s.unitsSold, prior?.unitsSold);
    setDelta('d-revenue', s.totalCents, prior?.totalCents);
    setDelta('d-aov', m.aov, priorMetrics?.aov);
    setDelta('d-net', m.net, priorMetrics?.net);

    // Tooltip on each delta describes the comparison window so the % isn't
    // a mystery — "+12.3%" is meaningless unless you know vs. what.
    if (priorWin) {
      const len = Math.round((priorWin.to - priorWin.from) / (24 * 3600 * 1000));
      const tip = `vs prior ${len}d (${new Date(priorWin.from).toLocaleDateString()} – ${new Date(priorWin.to).toLocaleDateString()})`;
      document.querySelectorAll('.summary-delta').forEach(el => { el.title = tip; });
    } else {
      document.querySelectorAll('.summary-delta').forEach(el => { el.title = ''; });
    }

    const container = $('platform-breakdown');
    // Always render every platform we know about, even ones the backend
    // returned nothing for — zero cards are better than missing ones because
    // they document which integrations exist. Each card now also shows the
    // derived per-platform margin metrics (AOV, fee rate, profit, margin %)
    // so the user can see at a glance which channel is actually profitable
    // — the platforms with the highest revenue aren't always the highest
    // margin once Etsy / eBay fees are netted out.
    const KNOWN_PLATFORMS = ['etsy', 'ebay', 'medusa', 'tiktok'];
    const byKey = new Map((s.byPlatform || []).map(p => [p.platform, p]));
    const priorByKey = new Map(((prior && prior.byPlatform) || []).map(p => [p.platform, p]));

    // "+20 (20%)" / "−$3.45 (5%)" / "0%" — change-vs-prior badge for one
    // metric. fmt is the absolute-value formatter (Math.round + String for
    // counts, fmtMoney for cents, percent suffix for rate metrics).
    // Returns null when a delta isn't computable (no prior data, or
    // current value missing) — callers omit the badge in that case.
    const platformDelta = (curr, prior, fmt) => {
      if (curr == null || !Number.isFinite(curr)) return null;
      if (prior == null || !Number.isFinite(prior)) return null;
      const diff = curr - prior;
      if (Math.abs(diff) < 0.001) return { html: '0%', cls: 'is-flat' };
      const cls = diff > 0 ? 'is-up' : 'is-down';
      const sign = diff > 0 ? '+' : '−';
      const absStr = sign + fmt(Math.abs(diff));
      if (prior === 0) return { html: absStr, cls };
      const pct = Math.abs((diff / Math.abs(prior)) * 100);
      const pctStr = (pct >= 100 ? Math.round(pct) : pct.toFixed(1)) + '%';
      return { html: absStr + ' (' + pctStr + ')', cls };
    };
    const renderDelta = (d) => d
      ? '<span class="row-delta ' + d.cls + '">' + escapeHtml(d.html) + '</span> '
      : '';
    const fmtCount = (v) => String(Math.round(v));
    const fmtPctVal = (v) => v.toFixed(1) + '%';

    container.innerHTML = KNOWN_PLATFORMS.map(key => {
      const p = byKey.get(key) || {};
      const pp = priorByKey.get(key) || null;
      // Current values
      const placed = p.orders_placed || 0;
      const shipped = p.orders_shipped || 0;
      const total = p.total_cents || 0;
      const subtotal = p.subtotal_cents || 0;
      const cogs = p.cogs_cents || 0;
      const fees = p.platform_fees_cents || 0;
      const shipOut = p.shipping_cost_cents || 0;
      const profit = total - cogs - fees - shipOut;
      const aov = placed > 0 ? Math.round(total / placed) : null;
      const margin = total > 0 ? (profit / total) * 100 : null;
      const feeRate = subtotal > 0 && fees > 0 ? (fees / subtotal) * 100 : null;
      // Prior values for the same metrics. We only compute a delta when
      // both current and prior are real numbers — derived metrics like
      // AOV/Margin gracefully fall back to null when their inputs are 0.
      const pPlaced = pp ? (pp.orders_placed || 0) : null;
      const pShipped = pp ? (pp.orders_shipped || 0) : null;
      const pTotal = pp ? (pp.total_cents || 0) : null;
      const pSubtotal = pp ? (pp.subtotal_cents || 0) : null;
      const pCogs = pp ? (pp.cogs_cents || 0) : null;
      const pFees = pp ? (pp.platform_fees_cents || 0) : null;
      const pShipOut = pp ? (pp.shipping_cost_cents || 0) : null;
      const pProfit = pp ? (pTotal - pCogs - pFees - pShipOut) : null;
      const pAov = pp && pPlaced > 0 ? Math.round(pTotal / pPlaced) : null;
      const pMargin = pp && pTotal > 0 ? (pProfit / pTotal) * 100 : null;
      const pFeeRate = pp && pSubtotal > 0 && pFees > 0 ? (pFees / pSubtotal) * 100 : null;

      const dPlaced = renderDelta(platformDelta(placed, pPlaced, fmtCount));
      const dShipped = renderDelta(platformDelta(shipped, pShipped, fmtCount));
      const dRevenue = renderDelta(platformDelta(total, pTotal, fmtMoney));
      const dAov = renderDelta(platformDelta(aov, pAov, fmtMoney));
      const dFee = renderDelta(platformDelta(feeRate, pFeeRate, fmtPctVal));
      const dProfit = renderDelta(platformDelta(profit, pProfit, fmtMoney));
      const dMargin = renderDelta(platformDelta(margin, pMargin, fmtPctVal));

      return (
        '<div class="platform-card">' +
        '<h4>' + key + '</h4>' +
        '<div class="row"><span>Placed</span><span>' + dPlaced + placed + '</span></div>' +
        '<div class="row"><span>Shipped</span><span>' + dShipped + shipped + '</span></div>' +
        '<div class="row"><span>Revenue</span><span>' + dRevenue + fmtMoney(total) + '</span></div>' +
        '<div class="row"><span>AOV</span><span>' + dAov + (aov != null ? fmtMoney(aov) : '<span class="muted">—</span>') + '</span></div>' +
        '<div class="row"><span>Fee %</span><span>' + dFee + (feeRate != null ? feeRate.toFixed(1) + '%' : '<span class="muted">—</span>') + '</span></div>' +
        '<div class="row"><span>Profit</span><span>' + dProfit + (total > 0 ? fmtMoney(profit) : '<span class="muted">—</span>') + '</span></div>' +
        '<div class="row"><span>Margin</span><span>' + dMargin + (margin != null ? margin.toFixed(1) + '%' : '<span class="muted">—</span>') + '</span></div>' +
        // Avg Ship deliberately has no delta — per the user, ship time
        // shouldn't read as a "% change" trend; the absolute days value
        // is the right at-a-glance number.
        '<div class="row"><span>Avg Ship</span><span>' + fmtShipDays(p.avg_ship_days) + '</span></div>' +
        '</div>'
      );
    }).join('');
  }

  // ---- Stats ribbon ----------------------------------------------------
  // Computes total / daily-average / peak-day per metric and renders them
  // as cards above the chart. The peak ("best day") is the third stat —
  // total and average alone hide whether the period was steady or spiky;
  // peak surfaces that quickly. Each card includes a "vs prior" line so
  // current and previous numbers sit next to each other.

  function tsAggregate(values) {
    if (!values || !values.length) return { total: 0, avg: 0, peak: 0 };
    const total = values.reduce((s, v) => s + (Number(v) || 0), 0);
    return { total, avg: total / values.length, peak: Math.max(0, ...values) };
  }

  // statCardHtml builds one summary-stat card. fmt is the value formatter
  // applied to BOTH current and prior. lowerIsBetter flips the up/down
  // color polarity — none of the time-series metrics are cost-shaped, so
  // we leave the default (higher = good).
  function statCardHtml(label, currVal, priorVal, fmt) {
    const delta = priorVal != null ? fmtDelta(currVal, priorVal) : { text: '', cls: '' };
    const priorTail = priorVal != null
      ? '<span class="stats-prior">from ' + escapeHtml(fmt(priorVal)) + '</span>'
      : '';
    return (
      '<div class="summary-stat">' +
        '<span class="summary-value">' + escapeHtml(fmt(currVal)) + '</span>' +
        '<span class="summary-label">' + escapeHtml(label) + '</span>' +
        '<span class="summary-delta ' + delta.cls + '">' +
          (delta.text ? '<span>' + escapeHtml(delta.text) + '</span>' : '') +
          priorTail +
        '</span>' +
      '</div>'
    );
  }

  // Render a 3-card block (total / daily avg / peak) for one metric. Used
  // composably — Orders panel calls it twice (placed + shipped), Revenue
  // once, Profit twice (revenue + profit).
  function metricStatCards(label, currVals, priorVals, fmts) {
    const c = tsAggregate(currVals);
    const p = priorVals ? tsAggregate(priorVals) : null;
    return (
      statCardHtml('Total ' + label, c.total, p ? p.total : null, fmts.total) +
      statCardHtml(label + ' / day', c.avg, p ? p.avg : null, fmts.avg) +
      statCardHtml('Peak ' + label, c.peak, p ? p.peak : null, fmts.peak)
    );
  }

  // Integer / float / money formatter triplets so each metric uses the
  // right precision per stat type. Daily averages are fractional even
  // when totals are integers (3 orders / 7 days = 0.4/day), so avg
  // formatters always show 1 decimal.
  const COUNT_FMTS = {
    total: (v) => String(Math.round(v)),
    avg: (v) => v.toFixed(1),
    peak: (v) => String(Math.round(v)),
  };
  const MONEY_FMTS = {
    total: (v) => fmtMoney(Math.round(v)),
    avg: (v) => fmtMoney(Math.round(v)),
    peak: (v) => fmtMoney(Math.round(v)),
  };

  function renderOrdersStats(currentDense, priorDense) {
    const placedCurr = currentDense.map(d => d.ordersPlaced || 0);
    const shippedCurr = currentDense.map(d => d.ordersShipped || 0);
    const placedPrior = priorDense ? priorDense.map(d => d.ordersPlaced || 0) : null;
    const shippedPrior = priorDense ? priorDense.map(d => d.ordersShipped || 0) : null;
    $('orders-stats').innerHTML =
      metricStatCards('Placed', placedCurr, placedPrior, COUNT_FMTS) +
      metricStatCards('Shipped', shippedCurr, shippedPrior, COUNT_FMTS);
  }

  function renderRevenueStats(currentDense, priorDense) {
    const revCurr = currentDense.map(d => d.totalCents || 0);
    const revPrior = priorDense ? priorDense.map(d => d.totalCents || 0) : null;
    $('revenue-stats').innerHTML =
      metricStatCards('Revenue', revCurr, revPrior, MONEY_FMTS);
  }

  function renderProfitStats(currentDense, priorDense) {
    const revCurr = currentDense.map(d => d.totalCents || 0);
    const revPrior = priorDense ? priorDense.map(d => d.totalCents || 0) : null;
    // Same partial-data caveat as the rest of the page: missing cost
    // components count as zero, so profit can be overstated. The chart's
    // coverage hint already warns about that.
    const profitOf = (d) =>
      (d.totalCents || 0) - (d.cogsCents || 0) - (d.feesCents || 0) - (d.shippingCostCents || 0);
    const profCurr = currentDense.map(profitOf);
    const profPrior = priorDense ? priorDense.map(profitOf) : null;
    $('profit-stats').innerHTML =
      metricStatCards('Revenue', revCurr, revPrior, MONEY_FMTS) +
      metricStatCards('Profit', profCurr, profPrior, MONEY_FMTS);
  }

  // Render a current/prior compare overlay into a `.chart-compare`
  // container. Both series get rendered into stacked absolute-positioned
  // child divs that share a y-axis max so the bar heights are comparable.
  // The CSS handles the cross-fade — this function just paints the bars
  // and toggles the panel's compare-disabled class when prior is absent.
  //
  // mapper: a (denseRow → groupedBarsDatum) function reused for both
  // periods so the data shape stays consistent.
  function renderCompareLayered(panelEl, container, currentDense, priorDense, mapper, options) {
    const currentData = currentDense.map(mapper);
    const priorData = priorDense ? priorDense.map(mapper) : null;
    const sharedMax = Math.max(
      0,
      ...currentData.flatMap(d => d.values),
      ...(priorData ? priorData.flatMap(d => d.values) : [0]),
    );
    container.innerHTML = '';
    if (priorData) {
      const priorLayer = document.createElement('div');
      priorLayer.className = 'chart-layer chart-layer-prior';
      container.appendChild(priorLayer);
      renderGroupedBars(priorLayer, priorData, { ...options, yMax: sharedMax });
    }
    const currentLayer = document.createElement('div');
    currentLayer.className = 'chart-layer chart-layer-current';
    container.appendChild(currentLayer);
    renderGroupedBars(currentLayer, currentData, { ...options, yMax: sharedMax });
    // The container needs an explicit height to host absolutely-positioned
    // children. SVG inside renderGroupedBars renders at `height: options.height`
    // px — mirror that on the outer container so the panel doesn't collapse.
    container.style.height = options.height + 'px';
    if (priorData) {
      panelEl.classList.remove('compare-disabled');
    } else {
      panelEl.classList.add('compare-disabled');
    }
  }

  function renderCharts(series, filters, priorSeries, prior) {
    const dense = densifyTimeseries(series, filters.from, filters.to);
    const priorDense = priorSeries
      ? densifyTimeseries(priorSeries, prior.from, prior.to)
      : null;
    renderOrdersStats(dense, priorDense);
    renderRevenueStats(dense, priorDense);
    // In shipped-only mode, ordersPlaced == ordersShipped (the timeseries is
    // already filtered to shipped rows), so we show a single shipped bar
    // rather than a duplicate pair.
    // Two-series chart: placed (blue) as the revenue driver, shipped (green)
    // as the fulfillment progress indicator. Days where everything shipped
    // show equal-height bars; days with a backlog show a taller blue bar.
    const orderMapper = (d) => {
      const ms = new Date(d.day + 'T00:00:00').getTime();
      return {
        label: fmtDay(ms),
        sublabel: fmtWeekday(ms),
        values: [d.ordersPlaced || 0, d.ordersShipped || 0],
      };
    };
    renderCompareLayered($('panel-orders'), $('chart-orders'), dense, priorDense, orderMapper, {
      colors: ['#5ab0ff', '#6ddb8f'], height: 240,
      tooltipFmt: (v, si) => v + (v === 1 ? ' order' : ' orders') + (si === 0 ? ' placed' : ' shipped'),
      yFmt: (v) => String(v),
    });

    const revMapper = (d) => {
      const ms = new Date(d.day + 'T00:00:00').getTime();
      return {
        label: fmtDay(ms),
        sublabel: fmtWeekday(ms),
        values: [d.totalCents || 0],
      };
    };
    renderCompareLayered($('panel-revenue'), $('chart-revenue'), dense, priorDense, revMapper, {
      colors: ['#c29bff'], height: 200,
      tooltipFmt: (cents) => fmtMoney(cents),
      yFmt: (cents) => fmtMoneyShort(cents),
    });
  }

  // Profit per Day: revenue (purple) alongside net profit (green) per
  // placed-day. Net is best-effort — partial cost data overstates it, so
  // the coverage hint in the panel header tells the user how complete the
  // cost components are for this window. Tooltip shows the full Revenue /
  // COGS / Fees / Shipping breakdown so the eye can sanity-check.
  function renderProfitChart(series, filters, priorSeries, prior) {
    const dense = densifyTimeseries(series, filters.from, filters.to);
    const priorDense = priorSeries
      ? densifyTimeseries(priorSeries, prior.from, prior.to)
      : null;
    renderProfitStats(dense, priorDense);
    // Coverage hint is scoped to the CURRENT period only — the prior
    // overlay is for visual comparison, not for assessing "is data
    // complete?". Compute totals here, separate from the bar mapper.
    let totalRevenue = 0, totalKnownCosts = 0;
    for (const d of dense) {
      totalRevenue += d.totalCents || 0;
      totalKnownCosts += (d.cogsCents || 0) + (d.feesCents || 0) + (d.shippingCostCents || 0);
    }
    const profitMapper = (d) => {
      const ms = new Date(d.day + 'T00:00:00').getTime();
      const rev = d.totalCents || 0;
      const cogs = d.cogsCents || 0;
      const fees = d.feesCents || 0;
      const shipOut = d.shippingCostCents || 0;
      const net = rev - cogs - fees - shipOut;
      return {
        label: fmtDay(ms),
        sublabel: fmtWeekday(ms),
        // Two side-by-side bars: revenue (left) and net profit (right).
        // Net is clamped at 0 — we don't render loss days as negative bars
        // since (per the user) those don't happen on this business.
        values: [rev, Math.max(0, net)],
        _breakdown: { rev, cogs, fees, shipOut, net },
      };
    };
    renderCompareLayered($('panel-profit'), $('chart-profit'), dense, priorDense, profitMapper, {
      // Revenue (purple) drawn first / sits behind; Profit (green) drawn
      // second / sits on top, overlapping revenue's right half. Gives each
      // day a chunkier silhouette and a clearer break between adjacent days
      // than a side-by-side pair would.
      colors: ['#c29bff', '#6ddb8f'], height: 220, overlap: 0.5,
      tooltipFmt: (v, si, datum) => {
        const b = datum._breakdown;
        const lines = [
          `Revenue: ${fmtMoney(b.rev)}`,
          `− COGS: ${fmtMoney(b.cogs)}`,
          `− Fees: ${fmtMoney(b.fees)}`,
          `− Shipping Out: ${fmtMoney(b.shipOut)}`,
          `Net: ${fmtMoney(b.net)}`,
        ];
        return lines.join('\n');
      },
      yFmt: (cents) => fmtMoneyShort(cents),
    });

    // Coverage hint: ratio of "cost cents observed" to "revenue cents" gives
    // a rough sense of how many cost components are filled in. Not exact
    // (Net Profit isn't strictly proportional) but enough to flag a window
    // where most fees haven't posted yet.
    const hintEl = $('profit-coverage-hint');
    if (totalRevenue > 0) {
      const pct = Math.round((totalKnownCosts / totalRevenue) * 100);
      hintEl.textContent = `· cost data ~${pct}% of revenue`;
      hintEl.title = pct < 30
        ? 'Very partial cost data in this window — Net is mostly Revenue minus zero. Wait for fees / shipping costs to fill in, or run Fill Shipping Costs.'
        : pct < 80
        ? 'Some cost components are still pending for this window — Net is overstated.'
        : 'Most cost data is in for this window.';
    } else {
      hintEl.textContent = '';
      hintEl.title = '';
    }
  }

  function renderShippingGeo(data) {
    const dom = (data && data.domestic) || { ordersCount: 0, topRegions: [] };
    const intl = (data && data.international) || { ordersCount: 0, topRegions: [] };
    renderShipGeoSide('dom', dom);
    renderShipGeoSide('intl', intl);
  }

  function renderShipGeoSide(prefix, side) {
    $('s-ship-' + prefix + '-rev').textContent = fmtMoney(side.shippingChargedCents);

    const costEl = $('s-ship-' + prefix + '-cost');
    if (side.shippingCostCents != null && side.shippingCostKnown > 0) {
      costEl.textContent = fmtMoney(side.shippingCostCents);
      costEl.title = side.shippingCostUnknown > 0
        ? `${side.shippingCostKnown} of ${side.shippingCostKnown + side.shippingCostUnknown} shipments have known Pirateship cost. ${side.shippingCostUnknown} still pending.`
        : 'All shipments have known Pirateship cost.';
    } else {
      costEl.textContent = '—';
      costEl.title = 'No Pirateship shipping cost data yet for this window.';
    }

    // Net = In − Out, shown under Shipping Out. Green when customer charges
    // cover the label, red when we're subsidizing. Hidden until we have a
    // shipping cost to compare against.
    const netEl = $('d-ship-' + prefix + '-net');
    netEl.classList.remove('is-up', 'is-down', 'is-flat');
    if (side.shippingCostCents != null && side.shippingCostKnown > 0) {
      const netCents = (side.shippingChargedCents || 0) - side.shippingCostCents;
      const sign = netCents > 0 ? '+' : netCents < 0 ? '−' : '';
      netEl.textContent = sign + fmtMoney(Math.abs(netCents)) + ' net';
      netEl.classList.add(netCents > 0 ? 'is-up' : netCents < 0 ? 'is-down' : 'is-flat');
    } else {
      netEl.textContent = '';
    }

    const ordersEl = $('ship-' + prefix + '-orders');
    ordersEl.textContent = `${side.ordersCount} ${side.ordersCount === 1 ? 'order' : 'orders'}`;

    const tbody = $('ship-' + prefix + '-tbody');
    if (!side.topRegions || side.topRegions.length === 0) {
      const colspan = 4;
      tbody.innerHTML = `<tr class="empty-row"><td colspan="${colspan}">No ${prefix === 'dom' ? 'domestic' : 'international'} orders in this window.</td></tr>`;
      return;
    }
    tbody.innerHTML = side.topRegions.map(r => (
      '<tr>' +
        '<td>' + escapeHtml(r.region || '—') + '</td>' +
        '<td class="col-num">' + r.ordersCount + '</td>' +
        '<td class="col-num">' + fmtMoney(r.shippingChargedCents) + '</td>' +
        '<td class="col-num">' + (r.shippingCostCents != null ? fmtMoney(r.shippingCostCents) : '—') + '</td>' +
      '</tr>'
    )).join('');
  }

  function renderShipTimes(buckets) {
    const container = $('chart-shiptime');
    if (!buckets.length || buckets.every(b => b.count === 0)) {
      container.innerHTML = '<div class="muted" style="padding:24px;text-align:center;">No shipped orders yet.</div>';
      return;
    }
    // Measure the chart container's resolved height (set by flex:1 inside
    // the half-panel, which itself flex:1's into the grid cell that
    // matches By Platform's height). Divide by bucket count to get a
    // rowHeight that proportionally scales the bars to fill, with
    // sensible clamps so very short or very tall containers still look
    // reasonable. Each row gets ~10px of vertical chrome (top/bottom
    // padding inside renderHorizontalBars), so we subtract before
    // dividing.
    const buckCount = buckets.length;
    const containerH = container.clientHeight || 110;
    const rowHeight = Math.max(20, Math.min(64, Math.floor((containerH - 10) / buckCount)));
    renderHorizontalBars(container, buckets.map(b => ({ label: b.label, value: b.count })), { color: '#6ddb8f', rowHeight });
  }

  // ---- Products panel: per-variant unit-economics with stacked bar -----
  //
  // Each row's bar fills its cell width and represents one unit's subtotal.
  // Segments left-to-right are cost / shipping / fees; the empty space on
  // the right reads as profit. When cost+ship+fees > subtotal (loss),
  // segments are clipped to the bar width and the bar tints red.
  //
  // Pro-rata math: shipping and fees are stored at the order level. The
  // backend pro-rates each line by its share of the order subtotal, sums
  // the allocations across all lines for this SKU, and we divide by units
  // here to get per-unit averages.

  // Decorate raw rows with derived per-unit metrics + missing-data flags.
  function decorateProducts(rows) {
    return rows.map(r => {
      const units = r.units || 0;
      const revenue = r.revenueCents || 0;
      const costMissing = (r.missingCostLines || 0) > 0;
      const feesMissing = (r.missingFeesLines || 0) > 0;
      // Cost / fees denominators use *known* units only — a missing value
      // there means "we haven't computed/fetched it yet" (genuine unknown),
      // and dividing by total units would dilute the per-unit number.
      // Shipping is different: the SQL already excludes customer-paid and
      // international orders by design (those aren't OUR expense), so the
      // remaining shippingAllocCents represents what we actually ate, and
      // we divide by ALL units to get the true per-unit shipping burden
      // across the SKU's full sales history. A SKU that always charges
      // shipping (e.g. GMOd error) lands at exactly $0 here.
      const knownCostUnits = units - (r.missingCostUnits || 0);
      const knownFeesUnits = units - (r.missingFeesUnits || 0);
      const unitSubtotalCents = units > 0 ? Math.round(revenue / units) : 0;
      const unitCostCents = knownCostUnits > 0 ? Math.round((r.cogsKnownCents || 0) / knownCostUnits) : 0;
      const unitShipCents = units > 0 ? Math.round((r.shippingAllocCents || 0) / units) : 0;
      const unitFeesCents = knownFeesUnits > 0 ? Math.round((r.feesAllocCents || 0) / knownFeesUnits) : 0;
      const unitProfitCents = unitSubtotalCents - unitCostCents - unitShipCents - unitFeesCents;
      const marginPct = unitSubtotalCents > 0 ? (unitProfitCents / unitSubtotalCents) * 100 : null;
      return {
        ...r,
        unitSubtotalCents, unitCostCents, unitShipCents, unitFeesCents, unitProfitCents,
        marginPct, costMissing, feesMissing,
      };
    });
  }

  // Collapse variants into one row per Medusa listing. Volume-weighted
  // averages — sum cents and units, then divide. Variants without a
  // medusaProductId stay as standalone rows (they're not part of any
  // grouped listing).
  function groupByListing(rows) {
    const groups = new Map();
    const standalone = [];
    for (const r of rows) {
      if (!r.medusaProductId) { standalone.push(r); continue; }
      let g = groups.get(r.medusaProductId);
      if (!g) {
        g = {
          medusaProductId: r.medusaProductId,
          listingTitle: r.listingTitle || r.title,
          listingThumbnail: r.listingThumbnail,
          productThumbnail: r.productThumbnail,
          variantThumbnail: r.variantThumbnail,
          variantCount: 0,
          units: 0, orders: 0, lineCount: 0,
          revenueCents: 0, cogsKnownCents: 0, shippingAllocCents: 0, feesAllocCents: 0,
          missingCostLines: 0, missingCostUnits: 0,
          missingShippingLines: 0, missingShippingUnits: 0,
          missingFeesLines: 0, missingFeesUnits: 0,
          // For grouped rows we don't carry per-variant fields like sku /
          // variant1 / variant2 — the listing IS the row.
        };
        groups.set(r.medusaProductId, g);
      }
      g.variantCount++;
      g.units += r.units || 0;
      g.orders += r.orders || 0;
      g.lineCount += r.lineCount || 0;
      g.revenueCents += r.revenueCents || 0;
      g.cogsKnownCents += r.cogsKnownCents || 0;
      g.shippingAllocCents += r.shippingAllocCents || 0;
      g.feesAllocCents += r.feesAllocCents || 0;
      g.missingCostLines += r.missingCostLines || 0;
      g.missingCostUnits += r.missingCostUnits || 0;
      g.missingShippingLines += r.missingShippingLines || 0;
      g.missingShippingUnits += r.missingShippingUnits || 0;
      g.missingFeesLines += r.missingFeesLines || 0;
      g.missingFeesUnits += r.missingFeesUnits || 0;
    }
    return [...groups.values(), ...standalone];
  }

  // Variant label from the products row's variant1 / variant2 columns.
  // Falls back to the raw title when neither variant column is set (older
  // imports; not all products have been linked back to Medusa yet).
  function variantLabel(p) {
    const bits = [p.variant1, p.variant2].filter(Boolean);
    if (bits.length) return bits.join(' · ');
    return p.title || '';
  }

  // Render the stacked bar for one row. Widths are % of subtotal; if
  // cost+ship+fees > subtotal we clip at 100% and tint the bar red.
  function renderPbar(p) {
    const sub = p.unitSubtotalCents || 0;
    if (sub <= 0) {
      return '<div class="pbar"></div>' +
        '<div class="pbar-legend muted">no subtotal in window</div>';
    }
    // True percentages (segment ÷ subtotal). costPct/shipPct/feesPct can
    // exceed 100% individually in a loss row; profit's "true" pct is
    // 100 − cost − ship − fees and may be negative. Bar widths get clipped
    // separately so they always sum to 100% visually.
    const costPct = (p.unitCostCents / sub) * 100;
    const shipPct = (p.unitShipCents / sub) * 100;
    const feesPct = (p.unitFeesCents / sub) * 100;
    const profitTruePct = 100 - costPct - shipPct - feesPct;
    const fillTotal = Math.max(0, costPct) + Math.max(0, shipPct) + Math.max(0, feesPct);
    const isLoss = fillTotal > 100;
    const scale = isLoss ? 100 / fillTotal : 1;
    const cw = Math.max(0, costPct) * scale;
    const sw = Math.max(0, shipPct) * scale;
    const fw = Math.max(0, feesPct) * scale;
    const profitBarPct = isLoss ? 0 : 100 - fillTotal;
    const fmtPct = (n) => Math.round(n) + '%';
    const profitCents = p.unitSubtotalCents - p.unitCostCents - p.unitShipCents - p.unitFeesCents;
    const tip =
      'Subtotal: ' + fmtMoney(sub) + ' / unit\n' +
      'Cost: ' + fmtMoney(p.unitCostCents) + ' (' + fmtPct(costPct) + ')' + (p.costMissing ? ' *' : '') + '\n' +
      'Ship: ' + fmtMoney(p.unitShipCents) + ' (' + fmtPct(shipPct) + ')\n' +
      'Fees: ' + fmtMoney(p.unitFeesCents) + ' (' + fmtPct(feesPct) + ')' + (p.feesMissing ? ' *' : '') + '\n' +
      'Profit: ' + (profitCents < 0 ? '-' : '') + fmtMoney(Math.abs(profitCents)) + ' (' + fmtPct(profitTruePct) + ')';
    return (
      '<div class="pbar' + (isLoss ? ' is-loss' : '') + '" title="' + escapeHtml(tip) + '">' +
        (cw > 0 ? '<div class="pbar-seg pbar-cost" style="width:' + cw.toFixed(2) + '%"></div>' : '') +
        (sw > 0 ? '<div class="pbar-seg pbar-ship" style="width:' + sw.toFixed(2) + '%"></div>' : '') +
        (fw > 0 ? '<div class="pbar-seg pbar-fees" style="width:' + fw.toFixed(2) + '%"></div>' : '') +
        (profitBarPct > 0 ? '<div class="pbar-seg pbar-profit" style="width:' + profitBarPct.toFixed(2) + '%"></div>' : '') +
      '</div>' +
      '<div class="pbar-legend">' +
        '<span><span class="pbar-legend-swatch pbar-cost"></span>' + fmtMoney(p.unitCostCents) + ' <span class="pbar-legend-pct">' + fmtPct(costPct) + '</span>' + (p.costMissing ? '<span class="muted-star" title="Some lines lack cached cost.">*</span>' : '') + '</span>' +
        '<span><span class="pbar-legend-swatch pbar-ship"></span>' + fmtMoney(p.unitShipCents) + ' <span class="pbar-legend-pct">' + fmtPct(shipPct) + '</span></span>' +
        '<span><span class="pbar-legend-swatch pbar-fees"></span>' + fmtMoney(p.unitFeesCents) + ' <span class="pbar-legend-pct">' + fmtPct(feesPct) + '</span>' + (p.feesMissing ? '<span class="muted-star" title="Some orders lack platform fees.">*</span>' : '') + '</span>' +
        '<span><span class="pbar-legend-swatch pbar-profit"></span>' + fmtMoney(profitCents) + ' <span class="pbar-legend-pct">' + fmtPct(profitTruePct) + '</span></span>' +
      '</div>'
    );
  }

  function renderProducts(rawRows) {
    _lastProducts = rawRows;
    const grouped = _groupByListing ? groupByListing(rawRows) : rawRows;
    const decorated = decorateProducts(grouped);
    const tbody = $('products-tbody');
    const hint = $('products-count-hint');
    if (!decorated.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="muted" style="text-align:center;padding:20px;">No shipped items yet.</td></tr>';
      hint.textContent = 'All time';
      updateSortArrows('products-table', _productsSort);
      return;
    }
    const sorted = [...decorated].sort(makeComparator(PRODUCTS_GETTERS[_productsSort.key] || PRODUCTS_GETTERS.units, _productsSort.dir));
    updateSortArrows('products-table', _productsSort);
    hint.textContent = 'All time · ' + decorated.length + (_groupByListing ? ' listings' : ' variants');
    tbody.innerHTML = sorted.map(p => {
      const isGrouped = _groupByListing && p.variantCount > 0;
      const titleHtml = isGrouped
        ? escapeHtml(p.listingTitle || '') + '<span class="variant-chip">' + p.variantCount + ' variant' + (p.variantCount === 1 ? '' : 's') + '</span>'
        : escapeHtml(p.title || '');
      const subHtml = isGrouped
        ? ''
        : '<span class="product-sub">' + (p.sku ? '<code>' + escapeHtml(p.sku) + '</code>' : '') + (p.variant1 || p.variant2 ? '  ·  ' + escapeHtml(variantLabel(p)) : '') + '</span>';
      // Prefer the per-product thumbnail when set, then fall through to the
      // listing-level thumbnail (matched by medusa_product_id), then to the
      // variant-SKU lookup against listings.variants_json. Empty placeholder
      // div only when none of the three sources have anything.
      const thumbUrl = p.productThumbnail || p.listingThumbnail || p.variantThumbnail || '';
      const thumb = thumbUrl
        ? '<img class="product-thumb" src="' + escapeHtml(thumbUrl) + '" alt="" loading="lazy">'
        : '<div class="product-thumb"></div>';
      const lowMargin = p.marginPct != null && p.marginPct < 25;
      const marginCell = p.marginPct != null
        ? (p.marginPct.toFixed(1) + '%')
        : '<span class="muted">—</span>';
      return (
        '<tr' + (lowMargin ? ' style="background:rgba(232,150,150,0.05);"' : '') + '>' +
        '<td><div class="product-cell">' + thumb + '<div class="product-meta">' +
          '<span class="product-title">' + titleHtml + '</span>' + subHtml +
        '</div></div></td>' +
        '<td class="col-num">' + p.units + '</td>' +
        '<td class="col-num">' + p.orders + '</td>' +
        '<td class="col-num">' + fmtMoney(p.unitSubtotalCents) + '</td>' +
        '<td class="col-num"' + (lowMargin ? ' style="color:#e89696;font-weight:600;"' : '') + '>' + marginCell + '</td>' +
        '<td>' + renderPbar(p) + '</td>' +
        '</tr>'
      );
    }).join('');
  }

  // Hour-of-day chart: 24 bars, one per hour. Reuses renderGroupedBars in
  // single-series mode so the styling matches the daily charts. Tooltip
  // shows orders + revenue together so the panel pulls double duty.
  function renderHourly(hours) {
    const container = $('chart-hourly');
    if (!hours.length || hours.every(h => (h.orders || 0) === 0)) {
      container.innerHTML = '<div class="muted" style="padding:24px;text-align:center;">No orders in this window.</div>';
      return;
    }
    const data = hours.map(h => ({
      label: String(h.hour).padStart(2, '0'),
      sublabel: h.hour === 0 ? 'mid' : h.hour === 12 ? 'noon' : '',
      values: [h.orders || 0],
      _revenue: h.revenueCents || 0,
    }));
    // Use the resolved chart-container height (set by flex:1 in the
    // half-panel) so the SVG renders at the actual pixel size — bars
    // and gaps scale proportionally. Clamped to a sane range so the
    // chart doesn't collapse on very short viewports or render absurd
    // pixel heights on huge screens.
    const containerH = container.clientHeight || 110;
    const chartHeight = Math.max(110, Math.min(400, containerH));
    renderGroupedBars(container, data, {
      colors: ['#5ab0ff'], height: chartHeight,
      tooltipFmt: (v, si, datum) => {
        return [
          v + (v === 1 ? ' order' : ' orders'),
          'Revenue: ' + fmtMoney(datum._revenue),
        ].join('\n');
      },
      yFmt: (v) => String(v),
    });
  }

  // Customer Loyalty panel: a top-line ribbon of cohort + retention stats
  // followed by the top customers table. Default sort is order count DESC;
  // every numeric column is sortable. Last-seen / customer-for columns
  // surface churn risk and tenure at a glance. Per-row platform ribbon
  // marks the customer's most-frequent platform (see getCustomerStats).
  let _lastCustomers = null;
  let _lastCustomersPrior = null;
  let _lastCustomersFilters = null;
  const _customersSort = { key: 'orders', dir: 'desc' };
  // Decorated rows carry derived fields (aovCents, lastDays, firstDays)
  // so the comparator can pull straight values without recomputing.
  const CUSTOMERS_GETTERS = {
    orders: (t) => t.orders,
    spendCents: (t) => t.spendCents,
    aovCents: (t) => t.aovCents,
    // Negate days fields so the visual "best is largest" pattern reads
    // naturally — most recently seen first in DESC, longest customers
    // first in DESC.
    lastDays: (t) => -t.lastDays,
    firstDays: (t) => t.firstDays,
  };

  function platformRibbon(p) {
    const safe = (p && /^[a-z]+$/i.test(p)) ? p.toLowerCase() : 'unknown';
    return '<span class="cust-source-ribbon cust-source-' + safe + '" title="' + escapeHtml(safe) + '"></span>';
  }

  // "5d ago", "2 mo", "1 yr" — compact friendly age formatter for last-seen
  // and customer-for columns. Avoids the cluttered exact dates that don't
  // help at-a-glance scanning.
  function fmtAgeDays(days) {
    if (days == null || !Number.isFinite(days)) return '—';
    if (days < 1) return 'today';
    if (days < 30) return Math.round(days) + 'd';
    if (days < 365) return Math.round(days / 30) + ' mo';
    const yr = days / 365;
    return (yr >= 10 ? Math.round(yr) : yr.toFixed(1)) + ' yr';
  }

  // Days between a timestamp and the window's "now". Window-aware so a
  // user looking at a 30-day window in the past sees "X days ago" relative
  // to the END of that window, not absolute today — which matters for
  // last-seen analysis on retroactive ranges.
  function daysSince(ms, referenceMs) {
    if (ms == null || !Number.isFinite(ms)) return null;
    const ref = referenceMs != null ? referenceMs : Date.now();
    return Math.max(0, (ref - ms) / (1000 * 60 * 60 * 24));
  }

  function decorateCustomers(rows, referenceMs) {
    return rows.map(t => {
      const orders = t.orders || 0;
      const aovCents = orders > 0 ? Math.round((t.spendCents || 0) / orders) : 0;
      return {
        ...t,
        aovCents,
        lastDays: daysSince(t.last_at, referenceMs),
        firstDays: daysSince(t.first_at, referenceMs),
      };
    });
  }

  // The cohort + retention ribbon at the top of the panel. Each card
  // shows the current value, optional "from N" prior, and a delta arrow.
  // Order of cards is "what to know first" → "deeper context":
  //   acquisition (new customers / new orders) →
  //   retention (returning customers / repeat % / avg orders) →
  //   monetization (AOV, total spend).
  function renderCustomerRibbon(curr, prior) {
    const ribbon = $('customer-ribbon');
    const orders = curr.ordersInWindow || 0;
    if (orders === 0) {
      ribbon.innerHTML = '<span class="muted" style="padding:8px 4px;">No orders in window.</span>';
      return;
    }
    const unique = curr.uniqueCustomers || 0;
    const newCust = curr.newCustomers || 0;
    const retCust = curr.returningCustomers || 0;
    const newOrd = curr.newOrders || 0;
    const repeatOrd = curr.repeatOrders || 0;
    const totalSpend = curr.totalSpendCents || 0;
    const repeatPct = orders > 0 ? (repeatOrd / orders) * 100 : 0;
    const avgOrders = unique > 0 ? orders / unique : 0;
    const aov = orders > 0 ? totalSpend / orders : 0;

    // Same metrics for prior window so we can show period-over-period
    // deltas where it makes sense.
    const p = prior || null;
    const pUnique = p ? (p.uniqueCustomers || 0) : null;
    const pNewCust = p ? (p.newCustomers || 0) : null;
    const pRetCust = p ? (p.returningCustomers || 0) : null;
    const pRepeatPct = p && (p.ordersInWindow || 0) > 0
      ? ((p.repeatOrders || 0) / p.ordersInWindow) * 100
      : null;
    const pAvgOrders = p && (p.uniqueCustomers || 0) > 0
      ? (p.ordersInWindow || 0) / p.uniqueCustomers
      : null;
    const pAov = p && (p.ordersInWindow || 0) > 0
      ? (p.totalSpendCents || 0) / p.ordersInWindow
      : null;

    ribbon.innerHTML =
      statCardHtml('New customers', newCust, pNewCust, COUNT_FMTS.total) +
      statCardHtml('Returning customers', retCust, pRetCust, COUNT_FMTS.total) +
      statCardHtml('Unique customers', unique, pUnique, COUNT_FMTS.total) +
      statCardHtml('Repeat order %', repeatPct, pRepeatPct, (v) => v.toFixed(1) + '%') +
      statCardHtml('Avg orders / customer', avgOrders, pAvgOrders, (v) => v.toFixed(2)) +
      statCardHtml('AOV', aov, pAov, MONEY_FMTS.total);
  }

  function renderCustomers(c, priorC, filters) {
    if (c) _lastCustomers = c;
    if (priorC !== undefined) _lastCustomersPrior = priorC;
    if (filters !== undefined) _lastCustomersFilters = filters;
    const data = _lastCustomers || {};
    const tbody = $('top-customers-tbody');
    const hint = $('customer-hint');
    const orders = data.ordersInWindow || 0;
    const unique = data.uniqueCustomers || 0;
    const repeatPct = orders > 0 ? Math.round(((data.repeatOrders || 0) / orders) * 100) : 0;
    // Customer Loyalty is always all-time. Prepend the lifetime context so
    // the user doesn't read the page-wide date filter into this panel.
    const lifetimeStats = orders > 0
      ? unique + (unique === 1 ? ' customer · ' : ' customers · ') + repeatPct + '% repeat orders'
      : '';
    hint.textContent = 'All time' + (lifetimeStats ? ' · ' + lifetimeStats : '');

    renderCustomerRibbon(data, _lastCustomersPrior);

    const top = Array.isArray(data.topCustomers) ? data.topCustomers : [];
    if (!top.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="muted" style="text-align:center;padding:16px;">—</td></tr>';
      updateSortArrows('top-customers-table', _customersSort);
      return;
    }
    // Reference timestamp for "X days ago": window's `to` if explicitly
    // set, otherwise now. Keeps retroactive ranges honest.
    const refMs = (_lastCustomersFilters && _lastCustomersFilters.to) || Date.now();
    const decorated = decorateCustomers(top, refMs);
    const sorted = [...decorated].sort(makeComparator(CUSTOMERS_GETTERS[_customersSort.key] || CUSTOMERS_GETTERS.orders, _customersSort.dir));
    updateSortArrows('top-customers-table', _customersSort);
    tbody.innerHTML = sorted.map(t => (
      '<tr>' +
      '<td>' + platformRibbon(t.topPlatform) + escapeHtml(t.name || '—') + '</td>' +
      '<td class="col-num">' + (t.orders || 0) + '</td>' +
      '<td class="col-num">' + fmtMoney(t.spendCents) + '</td>' +
      '<td class="col-num">' + fmtMoney(t.aovCents) + '</td>' +
      '<td class="col-num">' + fmtAgeDays(t.lastDays) + '</td>' +
      '<td class="col-num">' + fmtAgeDays(t.firstDays) + '</td>' +
      '</tr>'
    )).join('');
  }

  // Module-scope cache of the most recent products list so the listings
  // toggle and column-sort can re-render without a network round-trip.
  let _lastProducts = [];
  let _groupByListing = false;

  const _productsSort = { key: 'units', dir: 'desc' };

  // Generic comparator: null/undefined always sinks to the bottom (regardless
  // of direction), strings sort via localeCompare, everything else numerically.
  function makeComparator(getter, dir) {
    const mul = dir === 'asc' ? 1 : -1;
    return (a, b) => {
      const av = getter(a), bv = getter(b);
      if (av == null && bv == null) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      if (typeof av === 'string' || typeof bv === 'string') {
        return String(av).localeCompare(String(bv)) * mul;
      }
      return (av - bv) * mul;
    };
  }

  const PRODUCTS_GETTERS = {
    units: (r) => r.units,
    orders: (r) => r.orders,
    unitSubtotalCents: (r) => r.unitSubtotalCents,
    marginPct: (r) => r.marginPct,
  };

  // Paint arrows on the current-sort column and clear them elsewhere.
  function updateSortArrows(tableId, sort) {
    const table = $(tableId);
    if (!table) return;
    for (const th of table.querySelectorAll('th.sortable')) {
      const key = th.getAttribute('data-sort');
      const arrow = th.querySelector('.sort-arrow');
      if (key === sort.key) {
        th.classList.add('is-sorted');
        if (arrow) arrow.textContent = sort.dir === 'asc' ? '▲' : '▼';
      } else {
        th.classList.remove('is-sorted');
        if (arrow) arrow.textContent = '';
      }
    }
  }

  // Wire thead click handlers once. Subsequent body re-renders don't rebind.
  function bindSortHeader(tableId, sort, getters, onResort) {
    const thead = $(tableId)?.querySelector('thead');
    if (!thead || thead.dataset.sortBound === '1') return;
    thead.dataset.sortBound = '1';
    thead.addEventListener('click', (e) => {
      const th = e.target.closest('th.sortable');
      if (!th) return;
      const key = th.getAttribute('data-sort');
      if (!key || !getters[key]) return;
      if (sort.key === key) {
        sort.dir = sort.dir === 'asc' ? 'desc' : 'asc';
      } else {
        sort.key = key;
        // Text fields default to ascending (A-Z feels natural); numeric to
        // descending (biggest first).
        sort.dir = key === 'platform' ? 'asc' : 'desc';
      }
      onResort();
    });
  }

  // ---- quick ranges + wiring -------------------------------------------
  function applyQuickRange(days) {
    const now = new Date();
    if (days <= 0) {
      $('filter-from').value = '';
      $('filter-to').value = '';
      return;
    }
    const from = new Date(now);
    from.setDate(from.getDate() - days);
    $('filter-from').value = from.toISOString().slice(0, 10);
    $('filter-to').value = now.toISOString().slice(0, 10);
  }

  document.addEventListener('DOMContentLoaded', () => {
    applyQuickRange(30);

    $('refresh-btn').addEventListener('click', loadAll);
    $('backfill-btn').addEventListener('click', async () => {
      const btn = $('backfill-btn');
      btn.disabled = true;
      btn.textContent = 'Backfilling…';
      try {
        const r = await fetch('/api/ledger/backfill?perPlatform=3', { method: 'POST' }).then(r => r.json());
        btn.textContent = r.inserted != null ? 'Backfilled +' + r.inserted : 'Backfill done';
        await loadAll();
      } catch (e) {
        btn.textContent = 'Error';
        console.error(e);
      } finally {
        setTimeout(() => { btn.disabled = false; btn.textContent = 'Backfill'; }, 2000);
      }
    });
    $('fill-costs-btn').addEventListener('click', async () => {
      const btn = $('fill-costs-btn');
      const pendingRes = await fetch('/api/shipping-costs/pending?limit=100').then(r => r.json()).catch(() => ({ count: 0 }));
      const count = pendingRes.count || 0;
      if (count === 0) {
        btn.textContent = 'Nothing pending';
        setTimeout(() => { btn.textContent = 'Fill Shipping Costs'; }, 2500);
        return;
      }
      btn.disabled = true;
      btn.textContent = 'Scraping ' + count + '… (may take ' + Math.ceil(count * 8 / 60) + 'm)';
      try {
        const r = await fetch('/api/shipping-costs/fill?limit=' + Math.min(count, 30), { method: 'POST' }).then(r => r.json());
        btn.textContent = 'Filled ' + (r.filled || 0) + ' / ' + (r.attempted || 0);
        await loadAll();
      } catch (e) {
        btn.textContent = 'Error: ' + e.message;
        console.error(e);
      } finally {
        setTimeout(() => { btn.disabled = false; btn.textContent = 'Fill Shipping Costs'; }, 5000);
      }
    });

    document.querySelectorAll('.quick-range').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.quick-range').forEach(b => b.classList.remove('is-active'));
        btn.classList.add('is-active');
        applyQuickRange(Number(btn.getAttribute('data-days')));
        loadAll();
      });
    });
    ['filter-from', 'filter-to', 'filter-platform'].forEach(id => {
      $(id).addEventListener('change', () => {
        document.querySelectorAll('.quick-range').forEach(b => b.classList.remove('is-active'));
        loadAll();
      });
    });

    bindSortHeader('products-table', _productsSort, PRODUCTS_GETTERS, () => renderProducts(_lastProducts));
    bindSortHeader('top-customers-table', _customersSort, CUSTOMERS_GETTERS, () => renderCustomers());

    // Compare overlay: hovering a panel's "vs prior" toggle adds the
    // .compare-active class to the panel, which the CSS uses to cross-fade
    // between the current-period and prior-period chart layers. Idempotent
    // wiring — safe to call once on DOMContentLoaded since panel IDs are
    // fixed and the toggle elements aren't re-created on each render.
    document.querySelectorAll('.panel .compare-toggle').forEach((tog) => {
      const panel = tog.closest('.panel');
      if (!panel) return;
      tog.addEventListener('mouseenter', () => panel.classList.add('compare-active'));
      tog.addEventListener('mouseleave', () => panel.classList.remove('compare-active'));
    });


    // Listings toggle: re-render the cached products list with grouping on/off.
    // No network round-trip — the raw rows already include the medusaProductId
    // we need to group by.
    $('products-group-listings').addEventListener('change', (e) => {
      _groupByListing = !!e.target.checked;
      renderProducts(_lastProducts);
    });

    loadAll();

    // Keep the page continuously in sync with the server-side ledger.
    setInterval(autoRefresh, AUTO_REFRESH_MS);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') autoRefresh();
    });
  });
})();

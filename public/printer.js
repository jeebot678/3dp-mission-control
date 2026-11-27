// Per-printer detail page.
//
// Two panels:
//   1. Live printer panel (wide, multi-column — not card-sized). Reuses the
//      same data/helpers as the dropdown card (snapshotUrlFor, renderAMSTrays,
//      STATE_CONFIG) so the live state stays in sync via printers.js polling.
//   2. Manual-print panel: upload → parse → pick plate → map filaments to
//      AMS slots → start print. Nothing is sent to the printer until the
//      user hits Start Print.

const PRINTER_NAME = new URLSearchParams(window.location.search).get('name') || '';

// Local flow state — kept separate from send-to-printer.js's modal state
// even though we borrow its pure helpers (color matching, getPrinterTrays).
const pagePrint = {
  file: null,          // { fileName, size }
  plates: [],          // parsed plate metadata
  selectedPlate: null, // plate number
  selectedSlots: new Set(),  // `${printer}:${unit}:${slot}` — same format as getPrinterTrays keys
  bedType: 'auto',
  useAms: true,
  bedLevelling: true,
  timelapse: false,
  sending: false,
};

function findCurrentPrinter() {
  return (window.printersData || []).find(p => p.name === PRINTER_NAME) || null;
}

// ---------------------------------------------------------------------------
// LIVE PRINTER PANEL (wide, desktop-first layout)
// ---------------------------------------------------------------------------

function formatTime(minutes) {
  if (!minutes || minutes <= 0) return '--';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function formatFan(val) {
  const n = parseInt(val) || 0;
  return Math.round((n / 15) * 100);
}

// Remembered snapshot of the printer that produced the current panel DOM.
// Used to decide whether the next poll can update values in place or needs
// to rebuild the layout (which blanks the camera for one frame).
let pagePrevPrinter = null;

// The panel layout depends on several "state category" flags: connected,
// whether there's a snapshot to show, and whether we're actively printing
// (which adds the progress overlay + hides the fans row and changes the
// control buttons). When any of those flip we rebuild; otherwise we just
// poke values into the existing DOM.
function needsPanelRebuild(printer) {
  if (!pagePrevPrinter) return true;
  if (pagePrevPrinter.name !== printer.name) return true;
  if (!!pagePrevPrinter.connected !== !!printer.connected) return true;
  if (!!pagePrevPrinter.has_snapshot !== !!printer.has_snapshot) return true;
  const controlling = s => s === 'RUNNING' || s === 'PAUSE' || s === 'PREPARE';
  const prevCat = controlling(pagePrevPrinter.gcode_state) ? pagePrevPrinter.gcode_state : 'IDLE';
  const curCat = controlling(printer.gcode_state) ? printer.gcode_state : 'IDLE';
  // Switching between IDLE ↔ RUNNING ↔ PAUSE ↔ PREPARE changes what controls
  // render (pause vs. resume vs. nothing) and the progress overlay.
  return prevCat !== curCat;
}

// Swap an <img>'s src only once the replacement image has finished loading,
// so the camera never renders a blank frame between snapshots. Each img
// gets a data-pending-src guard so rapid polls don't fight each other.
// Probe failures propagate to the camera-backoff helpers so a dead camera
// stops generating fresh probe requests on every poll.
function smoothSwapImg(img, newSrc, printerName) {
  if (!img || !newSrc) return;
  if (img.src === newSrc) return;
  if (img.dataset.pendingSrc === newSrc) return;
  // Placeholder data-URI loads instantly with no network — skip the probe
  // and assign directly so the live img picks up the img-failed visual.
  if (newSrc.startsWith('data:')) {
    img.src = newSrc;
    delete img.dataset.pendingSrc;
    return;
  }
  img.dataset.pendingSrc = newSrc;
  const probe = new Image();
  probe.onload = () => {
    if (img.dataset.pendingSrc === newSrc) {
      img.src = newSrc;
      delete img.dataset.pendingSrc;
    }
  };
  probe.onerror = () => {
    if (img.dataset.pendingSrc !== newSrc) return;
    delete img.dataset.pendingSrc;
    if (printerName && typeof noteCameraFail === 'function') {
      noteCameraFail(printerName);
      const parent = img.parentElement;
      if (parent) parent.classList.add('img-failed');
    }
  };
  probe.src = newSrc;
}

function buildSnapshotBlock(printer, connected, canControl, stateKey) {
  if (!(connected && printer.has_snapshot)) {
    return `<div class="panel-snapshot panel-snapshot-empty">${connected ? 'No camera snapshot' : 'Printer offline'}</div>`;
  }
  const overlay = canControl || stateKey === 'PREPARE';
  return `
    <div class="panel-snapshot ${overlay ? 'has-overlay' : ''}">
      <img src="${snapshotUrlFor(printer)}" alt="Bed camera" class="snapshot-img"
           onload="handleSnapshotLoad(this, '${printer.name}')"
           onerror="handleSnapshotError(this, '${printer.name}')" />
      ${overlay ? `
        <div class="print-info print-info-overlay">
          <div class="print-file" title="${printer.subtask_name || printer.gcode_file || ''}">${printer.subtask_name || printer.gcode_file || 'Unknown file'}</div>
          <div class="progress-bar-container">
            <div class="progress-bar" style="width: ${printer.print_percent}%"></div>
            <span class="progress-text">${printer.print_percent}%</span>
          </div>
          <div class="print-meta">
            <span>Layer ${printer.current_layer}/${printer.total_layers}</span>
            <span>${formatTime(printer.remaining_time)} remaining</span>
          </div>
        </div>` : ''}
    </div>`;
}

function buildFullPanel(printer) {
  const stateKey = printer.gcode_state || 'UNKNOWN';
  const sc = (typeof STATE_CONFIG !== 'undefined' && STATE_CONFIG[stateKey]) || { label: stateKey, color: '#555', dot: '#555' };
  const isRunning = stateKey === 'RUNNING';
  const isPaused = stateKey === 'PAUSE';
  const canControl = isRunning || isPaused;
  const connected = !!printer.connected;

  const effectiveBedTarget = (printer.bed_target > 0) ? printer.bed_target : (printer.last_bed_target || 0);
  const plate = (typeof getPlateType === 'function') ? getPlateType(effectiveBedTarget) : null;
  const statusClass = (typeof ribbonStatusFor === 'function') ? `panel-status--${ribbonStatusFor(printer)}` : '';

  const lightOn = printer.chamber_light === 'on';
  const lightBtn = connected ? `
    <button class="ctrl-btn-inline light ${lightOn ? 'on' : ''}"
            onclick="toggleChamberLight()"
            title="${lightOn ? 'Turn chamber light off' : 'Turn chamber light on'}">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="${lightOn ? '#ffd166' : 'white'}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M9 18h6"/><path d="M10 22h4"/>
        <path d="M15.09 14c.18-.98.65-1.74 1.41-2.5A4.65 4.65 0 0 0 18 8 6 6 0 0 0 6 8c0 1 .23 2.23 1.5 3.5A4.61 4.61 0 0 1 8.91 14"/>
      </svg>
    </button>` : '';
  const printControls = connected && canControl ? `
    ${isRunning ? `
      <button class="ctrl-btn-inline pause" onclick="sendCommand('${printer.name}', 'pause')" title="Pause">
        <svg width="16" height="16" viewBox="0 0 16 16"><rect x="3" y="2" width="4" height="12" rx="1" fill="white"/><rect x="9" y="2" width="4" height="12" rx="1" fill="white"/></svg>
      </button>` : ''}
    ${isPaused ? `
      <button class="ctrl-btn-inline resume" onclick="sendCommand('${printer.name}', 'resume')" title="Resume">
        <svg width="16" height="16" viewBox="0 0 16 16"><polygon points="3,2 14,8 3,14" fill="white"/></svg>
      </button>` : ''}
    <button class="ctrl-btn-inline stop" onclick="if(confirm('Stop this print?')) sendCommand('${printer.name}', 'stop')" title="Stop">
      <svg width="16" height="16" viewBox="0 0 16 16"><rect x="2" y="2" width="12" height="12" rx="2" fill="white"/></svg>
    </button>` : '';
  const controls = lightBtn + printControls;

  if (printer.ams) printer.ams._printerName = printer.name;
  const amsBlock = connected && printer.ams && typeof renderAMSTrays === 'function'
    ? renderAMSTrays(printer.ams)
    : '';

  const tempsBlock = connected ? `
    <div class="panel-stats-temps">
      <div class="temp-item">
        <span class="temp-label">Nozzle</span>
        <span class="temp-value ${printer.nozzle_target > 0 ? 'heating' : ''}">${Math.round(printer.nozzle_temp)}°<span class="temp-target">/${Math.round(printer.nozzle_target)}°</span></span>
      </div>
      <div class="temp-item">
        <span class="temp-label">Bed</span>
        <span class="temp-value ${printer.bed_target > 0 ? 'heating' : ''}">${Math.round(printer.bed_temp)}°<span class="temp-target">/${Math.round(printer.bed_target)}°</span></span>
      </div>
      <div class="temp-item">
        <span class="temp-label">Chamber</span>
        <span class="temp-value">${Math.round(printer.chamber_temp)}°</span>
      </div>
    </div>` : '';

  const fansBlock = connected && !isRunning ? `
    <div class="panel-stats-fans">
      <span class="fan-item" title="Part cooling fan">Part ${formatFan(printer.cooling_fan)}%</span>
      <span class="fan-item" title="Aux fan">Aux ${formatFan(printer.aux_fan)}%</span>
      <span class="fan-item" title="Chamber fan">Chamber ${formatFan(printer.chamber_fan)}%</span>
    </div>` : '';

  const hmsTip = (printer.hms && printer.hms.length && typeof hmsTooltipFor === 'function')
    ? hmsTooltipFor(printer.hms)
    : 'HMS alert active';
  const hmsTipAttr = hmsTip.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const metaBlock = connected ? `
    <div class="panel-meta">
      <span class="wifi-signal">${printer.wifi_signal || ''}</span>
      <span class="nozzle-size">${printer.nozzle_diameter || '0.4'}mm nozzle</span>
      ${printer.hms && printer.hms.length ? `<span class="hms-warning" title="${hmsTipAttr}">⚠️ HMS alert</span>` : ''}
    </div>` : '';

  return `
    <div class="printer-panel-head ${statusClass}">
      <div class="printer-panel-title">
        <span class="printer-status-dot" style="background:${connected ? sc.dot : '#ff4444'}"></span>
        <span class="printer-panel-name">${(typeof formatPrinterName === 'function' ? formatPrinterName(printer.name) : printer.name)}</span>
        <span class="printer-panel-state" style="color:${connected ? sc.color : '#ff4444'}">${connected ? sc.label : 'Offline'}</span>
        ${plate ? `<span class="plate-badge-inline" style="color:${plate.color};border-color:${plate.color}33">🛏️ ${plate.name}</span>` : ''}
      </div>
      <div class="printer-panel-controls">${controls}</div>
    </div>
    <div class="printer-panel-grid">
      <div class="printer-panel-snapshot-col">
        ${buildSnapshotBlock(printer, connected, canControl, stateKey)}
        ${metaBlock}
      </div>
      <div class="printer-panel-stats-col">
        ${tempsBlock}
        ${fansBlock}
        ${amsBlock}
      </div>
    </div>
  `;
}

// In-place update for the common case where the layout is stable — no full
// innerHTML rewrite means the <img> element (and its already-loaded frame)
// persists between polls. Only the snapshot src gets swapped when the
// cache-bust timestamp advances, and that swap is gated on preload.
function updatePanelInPlace(host, printer) {
  const stateKey = printer.gcode_state || 'UNKNOWN';
  const sc = (typeof STATE_CONFIG !== 'undefined' && STATE_CONFIG[stateKey]) || { label: stateKey, color: '#555', dot: '#555' };
  const isRunning = stateKey === 'RUNNING';
  const isPaused = stateKey === 'PAUSE';
  const canControl = isRunning || isPaused;
  const connected = !!printer.connected;

  const effectiveBedTarget = (printer.bed_target > 0) ? printer.bed_target : (printer.last_bed_target || 0);
  const plate = (typeof getPlateType === 'function') ? getPlateType(effectiveBedTarget) : null;

  // Status class on the head for dot color parity with the ribbon.
  const head = host.querySelector('.printer-panel-head');
  if (head && typeof ribbonStatusFor === 'function') {
    head.classList.remove('panel-status--idle', 'panel-status--printing', 'panel-status--failed', 'panel-status--offline');
    head.classList.add(`panel-status--${ribbonStatusFor(printer)}`);
  }

  const dot = host.querySelector('.printer-status-dot');
  if (dot) dot.style.background = connected ? sc.dot : '#ff4444';

  const stateEl = host.querySelector('.printer-panel-state');
  if (stateEl) {
    stateEl.textContent = connected ? sc.label : 'Offline';
    stateEl.style.color = connected ? sc.color : '#ff4444';
  }

  // Plate badge: add/remove/update without redrawing its siblings.
  const titleRow = host.querySelector('.printer-panel-title');
  if (titleRow) {
    let badge = titleRow.querySelector('.plate-badge-inline');
    if (plate) {
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'plate-badge-inline';
        titleRow.appendChild(badge);
      }
      badge.textContent = `🛏️ ${plate.name}`;
      badge.style.color = plate.color;
      badge.style.borderColor = `${plate.color}33`;
    } else if (badge) {
      badge.remove();
    }
  }

  // Temps
  const tempValues = host.querySelectorAll('.panel-stats-temps .temp-value');
  if (tempValues.length >= 3) {
    tempValues[0].innerHTML = `${Math.round(printer.nozzle_temp)}°<span class="temp-target">/${Math.round(printer.nozzle_target)}°</span>`;
    tempValues[0].className = `temp-value ${printer.nozzle_target > 0 ? 'heating' : ''}`;
    tempValues[1].innerHTML = `${Math.round(printer.bed_temp)}°<span class="temp-target">/${Math.round(printer.bed_target)}°</span>`;
    tempValues[1].className = `temp-value ${printer.bed_target > 0 ? 'heating' : ''}`;
    tempValues[2].innerHTML = `${Math.round(printer.chamber_temp)}°`;
  }

  // Fans (only rendered when not running — state transitions trigger a
  // full rebuild, so we only care about value updates here).
  const fanItems = host.querySelectorAll('.panel-stats-fans .fan-item');
  if (fanItems.length >= 3) {
    fanItems[0].textContent = `Part ${formatFan(printer.cooling_fan)}%`;
    fanItems[1].textContent = `Aux ${formatFan(printer.aux_fan)}%`;
    fanItems[2].textContent = `Chamber ${formatFan(printer.chamber_fan)}%`;
  }

  // Progress overlay (only when canControl || PREPARE — rebuild guard
  // means it's either always present or always absent for this layout).
  const progressBar = host.querySelector('.panel-snapshot .progress-bar');
  const progressText = host.querySelector('.panel-snapshot .progress-text');
  const printFile = host.querySelector('.panel-snapshot .print-file');
  const printMeta = host.querySelector('.panel-snapshot .print-meta');
  if (progressBar) progressBar.style.width = `${printer.print_percent}%`;
  if (progressText) progressText.textContent = `${printer.print_percent}%`;
  if (printFile) {
    const fname = printer.subtask_name || printer.gcode_file || 'Unknown file';
    printFile.textContent = fname;
    printFile.title = fname;
  }
  if (printMeta) {
    printMeta.innerHTML = `<span>Layer ${printer.current_layer}/${printer.total_layers}</span><span>${formatTime(printer.remaining_time)} remaining</span>`;
  }

  // Light toggle — keep on/off styling in sync without a full rebuild.
  const lightBtnEl = host.querySelector('.ctrl-btn-inline.light');
  if (lightBtnEl) {
    const lightOn = printer.chamber_light === 'on';
    lightBtnEl.classList.toggle('on', lightOn);
    lightBtnEl.title = lightOn ? 'Turn chamber light off' : 'Turn chamber light on';
    const stroke = lightBtnEl.querySelector('svg');
    if (stroke) stroke.setAttribute('stroke', lightOn ? '#ffd166' : 'white');
  }

  // Snapshot src — the key fix. Swap only after the new frame has loaded.
  const snapImg = host.querySelector('.snapshot-img');
  if (snapImg) smoothSwapImg(snapImg, snapshotUrlFor(printer), printer.name);

  // AMS row: re-render the row contents (trays + humidity badge) so pending
  // spinners, color changes, and humidity-level updates all show up on poll.
  // Replacing innerHTML on .ams-row keeps the outer wrapper's inline onclick.
  const amsRow = host.querySelector('.ams-row');
  if (amsRow && printer.ams && typeof renderAMSTrays === 'function') {
    printer.ams._printerName = printer.name;
    const scratch = document.createElement('div');
    scratch.innerHTML = renderAMSTrays(printer.ams);
    const fresh = scratch.querySelector('.ams-row');
    if (fresh && amsRow.innerHTML !== fresh.innerHTML) {
      amsRow.innerHTML = fresh.innerHTML;
    }
  }

  // Meta strip (wifi, nozzle size, HMS flag).
  const wifiEl = host.querySelector('.panel-meta .wifi-signal');
  if (wifiEl) wifiEl.textContent = printer.wifi_signal || '';
  const metaEl = host.querySelector('.panel-meta');
  if (metaEl) {
    let hmsEl = metaEl.querySelector('.hms-warning');
    if (printer.hms && printer.hms.length) {
      const tip = (typeof hmsTooltipFor === 'function') ? hmsTooltipFor(printer.hms) : 'HMS alert active';
      if (!hmsEl) {
        hmsEl = document.createElement('span');
        hmsEl.className = 'hms-warning';
        hmsEl.textContent = '⚠️ HMS alert';
        metaEl.appendChild(hmsEl);
      }
      // Keep the tooltip in sync every poll — codes can change as the
      // printer clears or raises alerts mid-print.
      if (hmsEl.title !== tip) hmsEl.title = tip;
    } else if (hmsEl) {
      hmsEl.remove();
    }
  }
}

function renderPrinterPanel() {
  const host = document.getElementById('printer-panel');
  if (!host) return;

  if (!PRINTER_NAME) {
    host.innerHTML = `<div class="printer-detail-loading">No printer specified. Add <code>?name=&lt;printer&gt;</code>.</div>`;
    pagePrevPrinter = null;
    return;
  }

  const printer = findCurrentPrinter();
  if (!printer) {
    host.innerHTML = (window.printersData && window.printersData.length)
      ? `<div class="printer-detail-loading">Printer "${PRINTER_NAME}" not found. <a href="/">← Back</a></div>`
      : `<div class="printer-detail-loading">Loading printer…</div>`;
    pagePrevPrinter = null;
    return;
  }

  const titleEl = document.getElementById('page-title');
  const displayName = (typeof formatPrinterName === 'function') ? formatPrinterName(printer.name) : printer.name;
  if (titleEl && titleEl.textContent !== displayName) titleEl.textContent = displayName;

  if (needsPanelRebuild(printer)) {
    host.innerHTML = buildFullPanel(printer);
  } else {
    updatePanelInPlace(host, printer);
  }
  pagePrevPrinter = { ...printer };
}

async function toggleChamberLight() {
  const printer = findCurrentPrinter();
  if (!printer || !printer.connected) return;
  const turnOn = printer.chamber_light !== 'on';
  // Optimistic flip so the button reacts before the next poll lands.
  printer.chamber_light = turnOn ? 'on' : 'off';
  renderPrinterPanel();
  try {
    const res = await fetch(`/api/lan-printers/${encodeURIComponent(PRINTER_NAME)}/light`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ on: turnOn }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      alert(`Light command failed: ${err.error || `HTTP ${res.status}`}`);
      // Revert local state; next poll will reconcile from MQTT.
      printer.chamber_light = turnOn ? 'off' : 'on';
      renderPrinterPanel();
    } else if (typeof fetchPrinters === 'function') {
      setTimeout(fetchPrinters, 800);
    }
  } catch (e) {
    alert('Failed to toggle chamber light');
    printer.chamber_light = turnOn ? 'off' : 'on';
    renderPrinterPanel();
  }
}

// ---------------------------------------------------------------------------
// MANUAL PRINT: upload → parse → configure → start
// ---------------------------------------------------------------------------

function showUploadStatus(msg, level /* 'uploading' | 'ok' | 'error' */) {
  const el = document.getElementById('upload-status');
  if (!el) return;
  el.style.display = 'block';
  el.className = `upload-status upload-status--${level || 'uploading'}`;
  el.textContent = msg;
}

function clearUploadStatus() {
  const el = document.getElementById('upload-status');
  if (!el) return;
  el.style.display = 'none';
  el.textContent = '';
  el.className = 'upload-status';
}

function fmtBytes(n) {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${n} B`;
}

function renderFileInfo() {
  const el = document.getElementById('upload-file-info');
  if (!el) return;
  if (!pagePrint.file) {
    el.style.display = 'none';
    el.innerHTML = '';
    return;
  }
  el.style.display = 'block';
  el.innerHTML = `
    <div class="upload-file-row">
      <span class="upload-file-name" title="${pagePrint.file.fileName}">${pagePrint.file.fileName}</span>
      <span class="upload-file-size">${fmtBytes(pagePrint.file.size || 0)}</span>
    </div>
    <button class="btn upload-clear-btn" onclick="clearUploadedFile()">Replace file</button>
  `;
}

function clearUploadedFile() {
  pagePrint.file = null;
  pagePrint.plates = [];
  pagePrint.selectedPlate = null;
  pagePrint.selectedSlots.clear();
  clearUploadStatus();
  renderFileInfo();
  renderConfigurePanel();
  const input = document.getElementById('upload-input');
  if (input) input.value = '';
}

async function handleFileChosen(file) {
  if (!file) return;
  if (!/\.(gcode\.3mf|3mf|gcode)$/i.test(file.name)) {
    showUploadStatus(`Only .3mf / .gcode.3mf / .gcode files are accepted (got "${file.name}").`, 'error');
    return;
  }
  if (!/\.gcode\.3mf$/i.test(file.name)) {
    // Preslice / raw 3MF won't actually print — the printer needs a sliced
    // .gcode.3mf. Warn early rather than later in the flow.
    showUploadStatus(`This looks like a preslice — only sliced .gcode.3mf files can be sent to the printer.`, 'error');
    return;
  }

  showUploadStatus(`Uploading ${file.name} (${fmtBytes(file.size)})…`, 'uploading');
  try {
    const upRes = await fetch(
      `/api/printers/${encodeURIComponent(PRINTER_NAME)}/upload?filename=${encodeURIComponent(file.name)}`,
      { method: 'POST', body: file, headers: { 'Content-Type': 'application/octet-stream' } }
    );
    const upJson = await upRes.json().catch(() => ({}));
    if (!upRes.ok || upJson.error) {
      throw new Error(upJson.error || `Upload failed (HTTP ${upRes.status})`);
    }

    showUploadStatus(`Parsing plates…`, 'uploading');
    const parseRes = await fetch(`/api/parse-3mf?filename=${encodeURIComponent(upJson.fileName || file.name)}`);
    const parseJson = await parseRes.json().catch(() => ({}));
    if (!parseRes.ok || parseJson.error) {
      throw new Error(parseJson.error || `Parse failed (HTTP ${parseRes.status})`);
    }

    pagePrint.file = { fileName: upJson.fileName || file.name, size: upJson.size || file.size };
    pagePrint.plates = Array.isArray(parseJson.plates) ? parseJson.plates : [];
    // Auto-pick the first plate so the mapping panel isn't empty on load.
    pagePrint.selectedPlate = pagePrint.plates[0]?.number || null;
    pagePrint.selectedSlots.clear();
    autoAssignSlotsForSelectedPlate();

    clearUploadStatus();
    renderFileInfo();
    renderConfigurePanel();
  } catch (e) {
    showUploadStatus(`Failed: ${e.message}`, 'error');
  }
}

// Pure helpers reused from send-to-printer.js (loaded on this page):
//   - getPrinterTrays(printer) → tray rows with { unit, slot, key, hex, ... }
//   - colorDistance(hexA, hexB)
//   - nearestPaletteName(hex)
//   - colorsMatchWellEnough(hexA, hexB)

function currentPlate() {
  return pagePrint.plates.find(p => p.number === pagePrint.selectedPlate) || null;
}

function plateFilaments() {
  const plate = currentPlate();
  return (plate?.filaments || []).slice().sort((a, b) => (a.id || 0) - (b.id || 0));
}

// Cap = number of distinct (color, type) pairs in the selected plate. Users
// shouldn't be able to pick more AMS slots than that — duplicate filaments
// share a single source tray. Uses uniqueFilamentCount() from send-to-printer.js
// which is loaded on this page.
function maxSelectableSlotsForPage() {
  return typeof uniqueFilamentCount === 'function'
    ? uniqueFilamentCount(plateFilaments())
    : plateFilaments().length;
}

// Greedy nearest-color match across this printer's filled trays. Writes
// the chosen slot keys into pagePrint.selectedSlots. No-op when the
// printer isn't connected or the plate has no filaments. Dedupes the
// filament list by (color, type) so identical filaments share one slot
// instead of claiming separate trays.
function autoAssignSlotsForSelectedPlate() {
  pagePrint.selectedSlots.clear();
  const printer = findCurrentPrinter();
  if (!printer || !printer.connected) return;
  const filaments = plateFilaments();
  if (!filaments.length) return;
  const trays = (typeof getPrinterTrays === 'function' ? getPrinterTrays(printer) : [])
    .filter(t => !t.empty && t.hex);
  if (!trays.length) return;

  const seen = new Set();
  const uniqueFils = [];
  for (const f of filaments) {
    const k = `${(f.color || '').toLowerCase()}|${(f.type || '').toLowerCase()}`;
    if (seen.has(k)) continue;
    seen.add(k);
    uniqueFils.push(f);
  }

  const available = trays.slice();
  for (const fil of uniqueFils) {
    let bestIdx = -1, bestDist = Infinity;
    for (let i = 0; i < available.length; i++) {
      const d = colorDistance(fil.color, available[i].hex);
      if (d < bestDist) { bestDist = d; bestIdx = i; }
    }
    if (bestIdx >= 0) {
      pagePrint.selectedSlots.add(available.splice(bestIdx, 1)[0].key);
    }
  }
}

// Build the filament → tray preview the same way send-to-printer.js does.
// First-pass bucket by (color, type) so duplicate filaments share one tray.
function computeLocalMapping() {
  const filaments = plateFilaments();
  if (!filaments.length) return null;
  const printer = findCurrentPrinter();
  if (!printer) return null;
  const trays = (typeof getPrinterTrays === 'function' ? getPrinterTrays(printer) : []);
  const byKey = Object.fromEntries(trays.map(t => [t.key, t]));
  const picked = [...pagePrint.selectedSlots]
    .map(k => byKey[k])
    .filter(t => t && !t.empty && t.hex);

  const buckets = new Map();
  for (const f of filaments) {
    const k = `${(f.color || '').toLowerCase()}|${(f.type || '').toLowerCase()}`;
    if (!buckets.has(k)) buckets.set(k, { color: f.color, type: f.type });
  }

  const available = picked.slice();
  const bucketTray = new Map();
  const bucketDist = new Map();
  for (const [k, b] of buckets) {
    let bestIdx = -1, bestDist = Infinity;
    for (let i = 0; i < available.length; i++) {
      const d = colorDistance(b.color, available[i].hex);
      if (d < bestDist) { bestDist = d; bestIdx = i; }
    }
    if (bestIdx >= 0) {
      bucketTray.set(k, available.splice(bestIdx, 1)[0]);
      bucketDist.set(k, bestDist);
    }
  }

  const assignments = filaments.map(f => {
    const k = `${(f.color || '').toLowerCase()}|${(f.type || '').toLowerCase()}`;
    const tray = bucketTray.get(k) || null;
    const distance = tray ? (bucketDist.get(k) ?? Infinity) : Infinity;
    return { filament: f, tray, distance };
  });
  return { assignments };
}

function togglePageSlot(key) {
  if (pagePrint.selectedSlots.has(key)) {
    pagePrint.selectedSlots.delete(key);
  } else {
    const max = maxSelectableSlotsForPage();
    if (max > 0 && pagePrint.selectedSlots.size >= max) return;
    pagePrint.selectedSlots.add(key);
  }
  renderConfigurePanel();
}

function selectPagePlate(num) {
  pagePrint.selectedPlate = num;
  autoAssignSlotsForSelectedPlate();
  renderConfigurePanel();
}

function setPageOption(key, value) {
  pagePrint[key] = value;
  renderConfigurePanel();
}

function renderConfigurePanel() {
  const host = document.getElementById('print-panel-configure');
  if (!host) return;

  if (!pagePrint.file) {
    host.innerHTML = `<div class="configure-empty">Drop a file to pick a plate and map filaments.</div>`;
    return;
  }

  const printer = findCurrentPrinter();
  const printerOffline = !printer || !printer.connected;

  // --- Plates list ---
  const platesHtml = pagePrint.plates.length === 0
    ? '<div class="configure-empty configure-empty-sub">No plate metadata found in this file.</div>'
    : pagePrint.plates.map(p => {
        const selected = p.number === pagePrint.selectedPlate;
        const time = p.time_min ? (p.time_min < 60 ? `${p.time_min}m` : `${Math.floor(p.time_min / 60)}h ${p.time_min % 60}m`) : '';
        const wt = p.weight_g ? `${Math.round(p.weight_g)}g` : '';
        const meta = [time, wt].filter(Boolean).join(' · ');
        const swatches = (p.filaments || []).slice(0, 6).map(f =>
          `<span class="plate-swatch" style="background:${f.color}" title="${f.color}"></span>`
        ).join('');
        return `
          <button class="plate-chip ${selected ? 'selected' : ''}" onclick="selectPagePlate(${p.number})">
            <span class="plate-chip-num">Plate ${p.number}</span>
            <span class="plate-chip-swatches">${swatches}</span>
            <span class="plate-chip-meta">${meta}</span>
          </button>
        `;
      }).join('');

  // --- Filament → AMS mapping ---
  const mapping = computeLocalMapping();
  const filaments = plateFilaments();
  const mappingHtml = !filaments.length
    ? '<div class="configure-empty-sub">Selected plate has no filament metadata.</div>'
    : (mapping?.assignments || []).map(a => {
        const f = a.filament;
        const fHex = f.color;
        const fName = typeof nearestPaletteName === 'function' ? nearestPaletteName(fHex) : null;
        const fLabel = fName ? `${fName}` : fHex;
        if (!a.tray) {
          return `
            <div class="map-row map-row-missing">
              <span class="map-swatch" style="background:${fHex}"></span>
              <span class="map-filament">F${f.id} · ${fLabel}</span>
              <span class="map-arrow">→</span>
              <span class="map-slot-empty">click an AMS slot ↓</span>
            </div>`;
        }
        const warn = typeof colorsMatchWellEnough === 'function'
          ? !colorsMatchWellEnough(fHex, a.tray.hex)
          : false;
        return `
          <div class="map-row ${warn ? 'map-row-warn' : ''}">
            <span class="map-swatch" style="background:${fHex}"></span>
            <span class="map-filament">F${f.id} · ${fLabel}</span>
            <span class="map-arrow">→</span>
            <span class="map-swatch" style="background:${a.tray.hex}"></span>
            <span class="map-slot">Slot ${a.tray.unit + 1}.${a.tray.slot + 1}${a.tray.name ? ` · ${a.tray.name}` : ''}</span>
            ${warn ? '<span class="map-warn">color mismatch</span>' : ''}
          </div>`;
      }).join('');

  // --- AMS slot picker (click slots to add/remove from the mapping pool) ---
  const trays = (printer && typeof getPrinterTrays === 'function') ? getPrinterTrays(printer) : [];
  const maxSlots = maxSelectableSlotsForPage();
  const capReached = maxSlots > 0 && pagePrint.selectedSlots.size >= maxSlots;
  const amsPickerHtml = printerOffline ? '' : `
    <div class="configure-ams-picker">
      <div class="configure-sub-label">AMS slots (click to toggle)${maxSlots > 0 ? ` — ${pagePrint.selectedSlots.size}/${maxSlots}` : ''}</div>
      <div class="configure-ams-slots">
        ${trays.map(t => {
          const selected = pagePrint.selectedSlots.has(t.key);
          const disabled = capReached && !selected;
          const bg = t.empty ? 'transparent' : t.hex;
          const border = t.empty ? '1px dashed rgba(255,255,255,0.2)' : 'none';
          const title = disabled
            ? `Max ${maxSlots} slot${maxSlots === 1 ? '' : 's'} for this plate — deselect one first`
            : (t.name || (t.empty ? 'Empty' : t.type || 'Filament'));
          return `
            <button type="button"
                    class="ams-slot-btn ${t.empty ? 'empty' : ''} ${selected ? 'selected' : ''} ${disabled ? 'disabled' : ''}"
                    onclick="togglePageSlot('${t.key}')"
                    title="${title}">
              <span class="ams-slot-swatch" style="background:${bg}; border:${border}"></span>
              <span class="ams-slot-label">${t.unit + 1}.${t.slot + 1}</span>
            </button>
          `;
        }).join('')}
      </div>
    </div>`;

  // --- Options ---
  const optionsHtml = `
    <div class="configure-options">
      <label class="configure-option">
        <span>Bed type</span>
        <select onchange="setPageOption('bedType', this.value)">
          <option value="auto" ${pagePrint.bedType === 'auto' ? 'selected' : ''}>Auto</option>
          <option value="supertak" ${pagePrint.bedType === 'supertak' ? 'selected' : ''}>SuperTack</option>
          <option value="textured" ${pagePrint.bedType === 'textured' ? 'selected' : ''}>Textured</option>
        </select>
      </label>
      <label class="configure-option configure-option-check">
        <input type="checkbox" ${pagePrint.useAms ? 'checked' : ''}
               onchange="setPageOption('useAms', this.checked)">
        <span>Use AMS</span>
      </label>
      <label class="configure-option configure-option-check">
        <input type="checkbox" ${pagePrint.bedLevelling ? 'checked' : ''}
               onchange="setPageOption('bedLevelling', this.checked)">
        <span>Bed levelling</span>
      </label>
      <label class="configure-option configure-option-check">
        <input type="checkbox" ${pagePrint.timelapse ? 'checked' : ''}
               onchange="setPageOption('timelapse', this.checked)">
        <span>Timelapse</span>
      </label>
    </div>`;

  // --- Start button readiness ---
  const missing = filaments.length - (mapping?.assignments.filter(a => a.tray).length || 0);
  let startLabel, startDisabled;
  if (printerOffline) {
    startLabel = `${PRINTER_NAME} is offline`;
    startDisabled = true;
  } else if (!pagePrint.selectedPlate) {
    startLabel = 'Pick a plate';
    startDisabled = true;
  } else if (missing > 0) {
    startLabel = `Map ${missing} more filament${missing === 1 ? '' : 's'}`;
    startDisabled = true;
  } else if (pagePrint.sending) {
    startLabel = '⏳ Sending…';
    startDisabled = true;
  } else {
    startLabel = `🖨️ Start Print on ${PRINTER_NAME}`;
    startDisabled = false;
  }

  host.innerHTML = `
    <div class="configure-section">
      <div class="configure-sub-label">Plate</div>
      <div class="configure-plates">${platesHtml}</div>
    </div>
    <div class="configure-section">
      <div class="configure-sub-label">Filament → AMS slot</div>
      <div class="configure-mapping">${mappingHtml}</div>
      ${amsPickerHtml}
    </div>
    <div class="configure-section">${optionsHtml}</div>
    <button class="btn configure-start-btn" ${startDisabled ? 'disabled' : ''}
            onclick="startManualPrint()">${startLabel}</button>
    <div id="configure-send-status" class="upload-status" style="display:none"></div>
  `;
}

async function startManualPrint() {
  if (pagePrint.sending) return;
  if (!pagePrint.file || !pagePrint.selectedPlate) return;
  const mapping = computeLocalMapping();
  if (!mapping) return;

  // Build ams_slots positioned by filament id. Same scheme the modal uses.
  const assignments = mapping.assignments;
  const maxId = Math.max(...assignments.map(a => a.filament.id || 1), 1);
  const amsSlots = Array(maxId).fill(-1);
  for (const a of assignments) {
    if (a.tray) amsSlots[(a.filament.id || 1) - 1] = { unit: a.tray.unit, slot: a.tray.slot };
  }

  pagePrint.sending = true;
  renderConfigurePanel();
  const status = document.getElementById('configure-send-status');
  const show = (msg, level) => {
    if (!status) return;
    status.style.display = 'block';
    status.className = `upload-status upload-status--${level}`;
    status.textContent = msg;
  };
  show(`Sending to ${PRINTER_NAME}…`, 'uploading');

  try {
    const res = await fetch('/api/send-to-printer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileName: pagePrint.file.fileName,
        printerName: PRINTER_NAME,
        plate: pagePrint.selectedPlate,
        useAms: pagePrint.useAms,
        bedLevelling: pagePrint.bedLevelling,
        timelapse: pagePrint.timelapse,
        amsSlots,
        bedType: pagePrint.bedType === 'auto' ? null : pagePrint.bedType,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error || data.success === false) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    show(`✓ Print started on ${PRINTER_NAME}.`, 'ok');
    if (typeof fetchPrinters === 'function') setTimeout(fetchPrinters, 500);
  } catch (e) {
    show(`Failed: ${e.message}`, 'error');
  } finally {
    pagePrint.sending = false;
    // Don't re-render the whole panel (would clobber the status); just
    // refresh the button state.
    const btn = document.querySelector('.configure-start-btn');
    if (btn) {
      btn.disabled = false;
      btn.textContent = `🖨️ Start Print on ${PRINTER_NAME}`;
    }
  }
}

// ---------------------------------------------------------------------------
// Drop-zone wiring + boot
// ---------------------------------------------------------------------------

function setupUploadZone() {
  const zone = document.getElementById('upload-zone');
  const input = document.getElementById('upload-input');
  if (!zone || !input) return;

  zone.addEventListener('click', () => input.click());
  input.addEventListener('change', () => {
    const f = input.files && input.files[0];
    if (f) handleFileChosen(f);
    input.value = '';
  });

  let depth = 0;
  zone.addEventListener('dragenter', (e) => {
    e.preventDefault(); depth++; zone.classList.add('dragover');
  });
  zone.addEventListener('dragover', (e) => {
    e.preventDefault(); e.dataTransfer.dropEffect = 'copy';
  });
  zone.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (depth === 0) zone.classList.remove('dragover');
  });
  zone.addEventListener('drop', (e) => {
    e.preventDefault(); depth = 0; zone.classList.remove('dragover');
    const f = e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) handleFileChosen(f);
  });

  // Swallow stray drops so the browser doesn't navigate.
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());
}

document.addEventListener('DOMContentLoaded', () => {
  setupUploadZone();
  renderPrinterPanel();
  // Live-state polling — printers.js already fetches at 5s. This cheap 1s
  // re-render keeps the snapshot + temps in sync without adding requests.
  setInterval(renderPrinterPanel, 1000);
  // Load the filament palette so nearestPaletteName() resolves tray color
  // names on first render. send-to-printer.js lazy-loads it on modal open;
  // here we kick it off immediately.
  if (typeof loadFilamentColors === 'function') loadFilamentColors();
});

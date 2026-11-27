// Mission Control - Printers Module

let printersData = [];
let refreshInterval = null;

// Strip the site-prefix (SITE- / LAB- / future N-letter site codes) from a
// printer name for display. Internal identifiers — fetch URLs, data
// attributes, state keys, send-to-printer payloads — KEEP the full name;
// the prefix is meaningful to the backend (LAN config, BC dropdown match)
// and to historical print_jobs_log analytics. Only the rendered text
// drops the prefix so operators see "P1S-3" instead of "SITE-P1S-3".
//
// Attached to window so send-to-printer.js (loaded after printers.js per
// public/orders.html script order) can reuse it.
function formatPrinterName(name) {
  if (typeof name !== 'string') return name;
  return name.replace(/^(ATL|WI)-/, '');
}
window.formatPrinterName = formatPrinterName;

// State labels and colors
const STATE_CONFIG = {
  'IDLE':     { label: 'Idle',      color: '#666',    dot: '#555' },
  'RUNNING':  { label: 'Printing',  color: '#00ff88', dot: '#00ff88' },
  'PAUSE':    { label: 'Paused',    color: '#ffaa00', dot: '#ffaa00' },
  'PREPARE':  { label: 'Preparing', color: '#88aaff', dot: '#88aaff' },
  'FINISH':   { label: 'Finished',  color: '#333',    dot: '#00ff88' },
  'FAILED':   { label: 'Failed',    color: '#ff4444', dot: '#ff4444' },
  'SLICING':  { label: 'Slicing',   color: '#88aaff', dot: '#88aaff' },
  'UNKNOWN':  { label: 'Unknown',   color: '#555',    dot: '#555' },
};

// Detect plate type from bed target temperature
// --- Pending AMS slot changes (shared across printer card + send-to-printer + AMS modal) ---
// Keyed by `${printerName}:${amsUnit}:${slotIdx}` → { targetHex: 'RRGGBBAA', startedAt }
window.__pendingAmsChanges = window.__pendingAmsChanges || {};
const PENDING_TIMEOUT_MS = 15000;

function pendingAmsKey(printerName, unit, slot) {
  return `${printerName}:${unit}:${slot}`;
}
function markAmsSlotPending(printerName, unit, slot, targetHex) {
  window.__pendingAmsChanges[pendingAmsKey(printerName, unit, slot)] = {
    targetHex: (targetHex || 'FFFFFFFF').toUpperCase(),
    startedAt: Date.now(),
  };
}
function clearAmsSlotPending(printerName, unit, slot) {
  delete window.__pendingAmsChanges[pendingAmsKey(printerName, unit, slot)];
}
function isAmsSlotPending(printerName, unit, slot) {
  return !!window.__pendingAmsChanges[pendingAmsKey(printerName, unit, slot)];
}
function pendingAmsTarget(printerName, unit, slot) {
  return (window.__pendingAmsChanges[pendingAmsKey(printerName, unit, slot)] || {}).targetHex || '';
}
// Clear any pending slot whose printer now reports matching color (confirmed)
// or whose deadline has elapsed. Returns true if any were cleared.
function reconcileAmsPending() {
  let changed = false;
  const now = Date.now();
  for (const [key, info] of Object.entries(window.__pendingAmsChanges)) {
    const [printerName, unitStr, slotStr] = key.split(':');
    const unit = Number(unitStr), slot = Number(slotStr);
    const printer = (window.printersData || []).find(p => p.name === printerName);
    const actual = printer?.ams?.ams?.[unit]?.tray?.[slot]?.tray_color;
    const expire = now - info.startedAt > PENDING_TIMEOUT_MS;
    if ((actual && actual.toUpperCase() === info.targetHex) || expire) {
      delete window.__pendingAmsChanges[key];
      changed = true;
    }
  }
  return changed;
}

// Per-printer camera-fetch backoff. When an <img> errors out (camera dead,
// relay returning 502/503), we freeze that printer's URL to a tiny inline
// data-URI placeholder for an exponentially-growing window so the browser
// stops hammering a known-broken endpoint on every render. State resets on
// the first successful load. Without this, four dead cameras × renders
// every 1–3s = nonstop 502 spam in the console.
const CAMERA_BACKOFF_LADDER_MS = [15000, 60000, 300000, 600000, 1800000];
const SNAPSHOT_PLACEHOLDER = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
const cameraBackoff = {}; // name -> { fails, frozenUntil }

function noteCameraFail(name) {
  const bs = cameraBackoff[name] || { fails: 0 };
  const idx = Math.min(bs.fails, CAMERA_BACKOFF_LADDER_MS.length - 1);
  bs.fails += 1;
  bs.frozenUntil = Date.now() + CAMERA_BACKOFF_LADDER_MS[idx];
  cameraBackoff[name] = bs;
}
function noteCameraOk(name) {
  delete cameraBackoff[name];
}
// Inline handlers used by the snapshot <img>. Distinguishes a real-network
// success (clears backoff) from the placeholder loading instantly (keeps
// img-failed visual). Exposed on window so the inline `onload` / `onerror`
// attributes generated in template strings can reach them.
function handleSnapshotLoad(img, name) {
  if (img.src.startsWith('data:')) {
    img.parentElement.classList.add('img-failed');
  } else {
    noteCameraOk(name);
    img.parentElement.classList.remove('img-failed');
  }
}
function handleSnapshotError(img, name) {
  noteCameraFail(name);
  img.parentElement.classList.add('img-failed');
}
window.noteCameraFail = noteCameraFail;
window.noteCameraOk = noteCameraOk;
window.handleSnapshotLoad = handleSnapshotLoad;
window.handleSnapshotError = handleSnapshotError;

// Snapshot URL: LAN printers go through our own proxy. Cache-bust at a
// faster cadence while the printer is active so the camera feels live.
// The backend's ffmpeg-grab cache (3s) protects against over-fetching.
// Returns a no-network data-URI placeholder while a printer's camera is
// in backoff so the browser doesn't re-issue 502s on every render.
function snapshotUrlFor(printer) {
  const bs = cameraBackoff[printer.name];
  if (bs && bs.frozenUntil > Date.now()) return SNAPSHOT_PLACEHOLDER;
  const state = printer?.gcode_state || '';
  const active = ['RUNNING', 'PAUSE', 'PREPARE'].includes(state);
  const bustMs = active ? 10000 : 30000;
  const bust = Math.floor(Date.now() / bustMs);
  return `/api/lan-printers/${encodeURIComponent(printer.name)}/snapshot?t=${bust}`;
}

// SuperTack = lower temps (~35°C), Textured PEI = higher temps (~55°C+)
function getPlateType(bedTarget) {
  if (!bedTarget || bedTarget <= 0) return null;
  if (bedTarget <= 45) return { name: 'SuperTack', color: '#88aaff' };
  return { name: 'Textured PEI', color: '#ffaa33' };
}

// Fetch LAN-direct printer data from mission control. Offline pills appear
// immediately for any configured-but-not-yet-connected printer.
async function fetchPrinters() {
  try {
    const res = await fetch('/api/lan-printers');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    printersData = data.printers || [];
  } catch (e) {
    console.error('LAN printer fetch error:', e);
    printersData = [];
  }
  window.printersData = printersData;
  // Clear any pending slot spinners whose color change has been confirmed
  // (or timed out). Do this BEFORE render so the spinner vanishes in the
  // same frame the new color appears.
  reconcileAmsPending();
  renderPrinters();

  // If the AMS modal's main view is open for a printer that just got fresh
  // data, re-render it. Never touch the modal when the user is editing or
  // has already closed it — that was hijacking the edit view and popping the
  // modal back up after close.
  if (typeof amsModalState !== 'undefined'
      && amsModalState.view === 'main'
      && amsModalState.printerName) {
    const current = printersData.find(p => p.name === amsModalState.printerName);
    if (current && current.ams) {
      const a = JSON.stringify(current.ams);
      const b = JSON.stringify(amsModalState.amsData);
      if (a !== b) {
        amsModalState.amsData = current.ams;
        if (typeof renderAMSModal === 'function') renderAMSModal();
      }
    }
  }
}

// Send command to a LAN printer
async function sendCommand(printerName, command, params = {}) {
  try {
    const res = await fetch(`/api/lan-printers/${encodeURIComponent(printerName)}/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command, ...params })
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      alert(`Command failed: ${err.error || 'Unknown error'}`);
      return false;
    }
    setTimeout(fetchPrinters, 1000);
    return true;
  } catch (e) {
    console.error('Command error:', e);
    alert('Failed to send command');
    return false;
  }
}

// Format minutes to human readable
function formatTime(minutes) {
  if (!minutes || minutes <= 0) return '--';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

// Format fan speed (0-15 PWM scale → %)
function formatFan(val) {
  const num = parseInt(val) || 0;
  return Math.round((num / 15) * 100);
}

// Render AMS tray colors
// Compact humidity badge shared by the printer card, ribbon dropdown, and
// per-printer page. Bambu's `humidity` field is an INVERTED 1–5 level:
//   5 = bone dry      ← matches Bambu Studio's "ams_drying" icon
//   4 = dry
//   3 = normal
//   2 = humid
//   1 = very wet      ← matches Bambu Studio's worst-warning icon
// When the AMS firmware also exposes a relative-humidity sensor reading
// (`humidity_raw`, %RH), prefer that for the displayed number since the
// level field only updates periodically while %RH is continuous.
function classifyHumidity(level, rawPct) {
  // Prefer %RH thresholds when we have them — keeps the label honest if the
  // discrete level is stale (Bambu sometimes hangs on a level for minutes
  // after the lid opens). Fall back to the discrete level otherwise.
  if (Number.isFinite(rawPct)) {
    if (rawPct <= 20) return { label: 'Dry',    color: '#00ff88' };
    if (rawPct <= 35) return { label: 'Normal', color: '#ffaa00' };
    return                  { label: 'Humid',  color: '#ff4444' };
  }
  if (level >= 4) return { label: 'Dry',    color: '#00ff88' };
  if (level >= 3) return { label: 'Normal', color: '#ffaa00' };
  return                 { label: 'Humid',  color: '#ff4444' };
}

function renderHumidityBadge(amsUnit) {
  if (!amsUnit) return '';
  const levelRaw = amsUnit.humidity;
  const pctRaw = amsUnit.humidity_raw;
  const level = parseInt(levelRaw, 10);
  const pct = parseInt(pctRaw, 10);
  const hasLevel = !Number.isNaN(level);
  const hasPct = !Number.isNaN(pct);
  if (!hasLevel && !hasPct) return '';
  const { label, color } = classifyHumidity(hasLevel ? level : NaN, hasPct ? pct : NaN);
  const display = hasPct ? `${pct}% RH` : `${level}/5`;
  const tipParts = [];
  if (hasPct) tipParts.push(`${pct}% RH`);
  if (hasLevel) tipParts.push(`Bambu level ${level}/5 (5 = driest)`);
  tipParts.push(label);
  return `<span class="ams-humidity-badge" style="color: ${color}; border-color: ${color}55" title="${tipParts.join(' · ')}">💧 ${display} · ${label}</span>`;
}

function renderAMSTrays(ams) {
  if (!ams || !ams.ams || !ams.ams.length) return '';

  const printerName = ams._printerName || '';
  const amsUnit = ams.ams[0] || {};
  const trays = amsUnit.tray || [];
  return `
    <div class="ams-row" onclick="event.stopPropagation(); openAMSForPrinter('${printerName}')" style="cursor: pointer;" title="Click to manage AMS">
      <span class="ams-label">AMS</span>
      <div class="ams-trays">
        ${trays.map((tray, i) => {
          const color = tray.tray_color ? '#' + tray.tray_color.substring(0, 6) : 'transparent';
          const type = tray.tray_type || '';
          const isEmpty = !tray.tray_type;
          const isActive = ams.tray_now == (i).toString();
          const isPending = isAmsSlotPending(printerName, 0, i);
          const pendingColor = isPending ? '#' + pendingAmsTarget(printerName, 0, i).substring(0,6) : null;
          return `
            <div class="ams-tray ${isEmpty ? 'empty' : ''} ${isActive ? 'active' : ''} ${isPending ? 'pending' : ''}"
                 title="${isPending ? 'Updating…' : (type || 'Empty') + (isActive ? ' (active)' : '')}">
              <div class="ams-tray-color" style="background: ${isPending ? pendingColor : (isEmpty ? 'transparent' : color)}; ${isEmpty && !isPending ? 'border: 1px dashed rgba(255,255,255,0.2)' : ''}"></div>
              ${isPending ? '<div class="ams-tray-spinner"></div>' : (isActive ? '<div class="ams-tray-indicator">▼</div>' : '')}
            </div>
          `;
        }).join('')}
      </div>
      ${renderHumidityBadge(amsUnit)}
    </div>
  `;
}

// Render a single printer card
function renderPrinterCard(printer) {
  const stateKey = printer.gcode_state || 'UNKNOWN';
  const sc = STATE_CONFIG[stateKey] || STATE_CONFIG['UNKNOWN'];
  const isRunning = stateKey === 'RUNNING';
  const isPaused = stateKey === 'PAUSE';
  const canControl = isRunning || isPaused;

  // Plate detection: use current bed target, fall back to last known
  const effectiveBedTarget = (printer.bed_target > 0) ? printer.bed_target : (printer.last_bed_target || 0);
  const plate = getPlateType(effectiveBedTarget);

  return `
    <div class="printer-card ${isRunning ? 'printing' : ''} ${isPaused ? 'paused' : ''} ${!printer.connected ? 'offline' : ''}" data-printer="${printer.name}">
      <!-- Header -->
      <div class="printer-header">
        <div class="printer-name-row">
          <span class="printer-status-dot" style="background: ${printer.connected ? sc.dot : '#ff4444'};"></span>
          <span class="printer-name">${formatPrinterName(printer.name)}</span>
          ${plate ? `<span class="plate-badge-inline" style="color: ${plate.color}; border-color: ${plate.color}33;">🛏️ ${plate.name}</span>` : ''}
        </div>
        <div class="printer-header-right">
          ${canControl ? `
            ${isRunning ? `
              <button class="ctrl-btn-inline pause" onclick="event.stopPropagation(); sendCommand('${printer.name}', 'pause')" title="Pause">
                <svg width="16" height="16" viewBox="0 0 16 16"><rect x="3" y="2" width="4" height="12" rx="1" fill="white"/><rect x="9" y="2" width="4" height="12" rx="1" fill="white"/></svg>
              </button>
            ` : ''}
            ${isPaused ? `
              <button class="ctrl-btn-inline resume" onclick="event.stopPropagation(); sendCommand('${printer.name}', 'resume')" title="Resume">
                <svg width="16" height="16" viewBox="0 0 16 16"><polygon points="3,2 14,8 3,14" fill="white"/></svg>
              </button>
            ` : ''}
            <button class="ctrl-btn-inline stop" onclick="event.stopPropagation(); if(confirm('Stop this print?')) sendCommand('${printer.name}', 'stop')" title="Stop">
              <svg width="16" height="16" viewBox="0 0 16 16"><rect x="2" y="2" width="12" height="12" rx="2" fill="white"/></svg>
            </button>
          ` : `
            <span class="printer-state" style="color: ${sc.color}">${printer.connected ? sc.label : 'Offline'}</span>
          `}
        </div>
      </div>

      ${printer.connected ? `
        <!-- Temperatures -->
        <div class="temp-grid">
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
        </div>

        <!-- Fans (only when not printing) -->
        ${!isRunning ? `
        <div class="fans-row">
          <span class="fan-item" title="Part cooling fan">Part ${formatFan(printer.cooling_fan)}%</span>
          <span class="fan-item" title="Aux fan">Aux ${formatFan(printer.aux_fan)}%</span>
          <span class="fan-item" title="Chamber fan">Chamber ${formatFan(printer.chamber_fan)}%</span>
        </div>
        ` : ''}

        <!-- AMS -->
        ${(() => { if (printer.ams) printer.ams._printerName = printer.name; return renderAMSTrays(printer.ams); })()}

        <!-- Footer meta -->
        <div class="printer-footer">
          <span class="wifi-signal">${printer.wifi_signal || ''}</span>
          <span class="nozzle-size">${printer.nozzle_diameter}mm</span>
          ${printer.hms && printer.hms.length > 0 ? (() => {
            const tip = (typeof hmsTooltipFor === 'function') ? hmsTooltipFor(printer.hms) : 'HMS alert active';
            const safeTip = tip.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
            return `<span class="hms-warning" title="${safeTip}">⚠️</span>`;
          })() : ''}
        </div>

        <!-- Camera snapshot with print-progress overlay (overlay only when printing) -->
        ${printer.has_snapshot ? `
          <div class="printer-snapshot ${canControl || stateKey === 'PREPARE' ? 'has-overlay' : ''}">
            <img src="${snapshotUrlFor(printer)}"
                 alt="Bed camera"
                 class="snapshot-img"
                 loading="lazy"
                 onload="handleSnapshotLoad(this, '${printer.name}')"
                 onerror="handleSnapshotError(this, '${printer.name}')" />
            ${canControl || stateKey === 'PREPARE' ? `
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
              </div>
            ` : ''}
          </div>
        ` : (canControl || stateKey === 'PREPARE') ? `
          <div class="print-info">
            <div class="print-file" title="${printer.subtask_name || printer.gcode_file || ''}">${printer.subtask_name || printer.gcode_file || 'Unknown file'}</div>
            <div class="progress-bar-container">
              <div class="progress-bar" style="width: ${printer.print_percent}%"></div>
              <span class="progress-text">${printer.print_percent}%</span>
            </div>
            <div class="print-meta">
              <span>Layer ${printer.current_layer}/${printer.total_layers}</span>
              <span>${formatTime(printer.remaining_time)} remaining</span>
            </div>
          </div>
        ` : ''}
      ` : `
        <div class="offline-message">
          <p>Printer is not responding</p>
        </div>
      `}
    </div>
  `;
}

// Track previous state per printer for diffing
let prevPrinterState = {};

// Update a single printer card in-place (no flicker)
function updatePrinterCardInPlace(card, printer) {
  const stateKey = printer.gcode_state || 'UNKNOWN';
  const sc = STATE_CONFIG[stateKey] || STATE_CONFIG['UNKNOWN'];
  const isRunning = stateKey === 'RUNNING';
  const isPaused = stateKey === 'PAUSE';
  const canControl = isRunning || isPaused;
  const effectiveBedTarget = (printer.bed_target > 0) ? printer.bed_target : (printer.last_bed_target || 0);
  const plate = getPlateType(effectiveBedTarget);

  // Update card classes
  card.className = `printer-card ${isRunning ? 'printing' : ''} ${isPaused ? 'paused' : ''} ${!printer.connected ? 'offline' : ''}`;

  // Status dot
  const dot = card.querySelector('.printer-status-dot');
  if (dot) dot.style.background = printer.connected ? sc.dot : '#ff4444';

  // Plate badge inline
  const nameRow = card.querySelector('.printer-name-row');
  let plateBadge = nameRow?.querySelector('.plate-badge-inline');
  if (plate) {
    if (!plateBadge) {
      plateBadge = document.createElement('span');
      plateBadge.className = 'plate-badge-inline';
      nameRow.appendChild(plateBadge);
    }
    plateBadge.style.color = plate.color;
    plateBadge.style.borderColor = plate.color + '33';
    plateBadge.textContent = '🛏️ ' + plate.name;
  } else if (plateBadge) {
    plateBadge.remove();
  }

  // State label (only shown when no controls)
  const stateEl = card.querySelector('.printer-state');
  if (stateEl && !canControl) {
    stateEl.style.color = sc.color;
    stateEl.textContent = printer.connected ? sc.label : 'Offline';
  }

  // Temperatures
  const tempValues = card.querySelectorAll('.temp-value');
  if (tempValues.length >= 3) {
    tempValues[0].innerHTML = `${Math.round(printer.nozzle_temp)}°<span class="temp-target">/${Math.round(printer.nozzle_target)}°</span>`;
    tempValues[0].className = `temp-value ${printer.nozzle_target > 0 ? 'heating' : ''}`;
    tempValues[1].innerHTML = `${Math.round(printer.bed_temp)}°<span class="temp-target">/${Math.round(printer.bed_target)}°</span>`;
    tempValues[1].className = `temp-value ${printer.bed_target > 0 ? 'heating' : ''}`;
    tempValues[2].innerHTML = `${Math.round(printer.chamber_temp)}°`;
  }

  // Fans (hide during print, show otherwise)
  let fansRow = card.querySelector('.fans-row');
  if (isRunning) {
    if (fansRow) fansRow.style.display = 'none';
  } else {
    if (fansRow) {
      fansRow.style.display = '';
      const fanItems = fansRow.querySelectorAll('.fan-item');
      if (fanItems.length >= 3) {
        fanItems[0].textContent = `Part ${formatFan(printer.cooling_fan)}%`;
        fanItems[1].textContent = `Aux ${formatFan(printer.aux_fan)}%`;
        fanItems[2].textContent = `Chamber ${formatFan(printer.chamber_fan)}%`;
      }
    }
  }

  // Progress bar
  const progressBar = card.querySelector('.progress-bar');
  const progressText = card.querySelector('.progress-text');
  const printFile = card.querySelector('.print-file');
  const printMeta = card.querySelector('.print-meta');
  if (progressBar) progressBar.style.width = printer.print_percent + '%';
  if (progressText) progressText.textContent = printer.print_percent + '%';
  if (printFile) {
    const fname = printer.subtask_name || printer.gcode_file || 'Unknown file';
    printFile.textContent = fname;
    printFile.title = fname;
  }
  if (printMeta) {
    printMeta.innerHTML = `<span>Layer ${printer.current_layer}/${printer.total_layers}</span><span>${formatTime(printer.remaining_time)} remaining</span>`;
  }

  // Camera snapshot - update timestamp to refresh
  const snapImg = card.querySelector('.snapshot-img');
  if (snapImg) {
    const newSrc = snapshotUrlFor(printer);
    if (snapImg.src !== newSrc) snapImg.src = newSrc;
  }

  // Wifi signal
  const wifiEl = card.querySelector('.wifi-signal');
  if (wifiEl) wifiEl.textContent = printer.wifi_signal || '';

  // AMS row — re-render the whole row contents (trays + humidity badge) so
  // spinners, new colors, and humidity-level changes all update on poll.
  // Replacing innerHTML on .ams-row preserves the outer wrapper's inline
  // onclick handler so the modal still opens.
  const amsRow = card.querySelector('.ams-row');
  if (amsRow && printer.ams) {
    printer.ams._printerName = printer.name;
    const scratch = document.createElement('div');
    scratch.innerHTML = renderAMSTrays(printer.ams);
    const fresh = scratch.querySelector('.ams-row');
    if (fresh && amsRow.innerHTML !== fresh.innerHTML) {
      amsRow.innerHTML = fresh.innerHTML;
    }
  }
}

// Check if printer state changed enough to need a full re-render
function needsFullRerender(name, printer) {
  const prev = prevPrinterState[name];
  if (!prev) return true;
  // Full re-render if state category changed (affects layout: controls, snapshot vs progress)
  const prevState = prev.gcode_state || 'UNKNOWN';
  const curState = printer.gcode_state || 'UNKNOWN';
  if (prevState !== curState) return true;
  if (prev.connected !== printer.connected) return true;
  if (prev.has_snapshot !== printer.has_snapshot) return true;
  return false;
}

// Map gcode_state + connected → ribbon status bucket.
//   idle     → static green  (connected, ready for a job)
//   printing → static orange (RUNNING/PAUSE/PREPARE)
//   failed   → pulsing red   (connected but FAILED / stopped abnormally)
//   offline  → static gray   (no connection to the printer at all)
function ribbonStatusFor(printer) {
  if (!printer.connected) return 'offline';
  const s = printer.gcode_state || 'UNKNOWN';
  if (s === 'RUNNING' || s === 'PAUSE' || s === 'PREPARE') return 'printing';
  if (s === 'FAILED') return 'failed';
  return 'idle';
}

// Render the header ribbon: one pill per printer with a status dot + name.
// Each pill contains a hover-activated dropdown holding the full printer card.
// Minimizes DOM churn so the hovered dropdown isn't destroyed between polls.
// Printer whose detail page the ribbon is currently living on, or null on
// every other page. Used to mark that pill as "selected" so the user can
// tell at a glance which printer they're viewing.
const CURRENT_RIBBON_PRINTER = (() => {
  if (typeof window === 'undefined') return null;
  if (window.location.pathname !== '/printer.html') return null;
  return new URLSearchParams(window.location.search).get('name') || null;
})();

function renderPrinterRibbon() {
  const ribbon = document.getElementById('printer-ribbon');
  if (!ribbon) return;

  // Delegated click: a click on a pill (but NOT inside its hover dropdown,
  // where the AMS row / control buttons live) navigates to the per-printer
  // detail page. Bound once per ribbon element.
  if (!ribbon._clickBound) {
    ribbon.addEventListener('click', (e) => {
      if (e.target.closest('.ribbon-dropdown')) return;
      const pill = e.target.closest('.ribbon-pill');
      if (!pill) return;
      const name = pill.getAttribute('data-printer');
      if (!name) return;
      window.location.href = `/printer.html?name=${encodeURIComponent(name)}`;
    });
    ribbon._clickBound = true;
  }

  if (!printersData.length) {
    ribbon.innerHTML = '';
    return;
  }

  // Stable alphabetical order so pills don't jump around between polls.
  const sorted = [...printersData].sort((a, b) => a.name.localeCompare(b.name));
  const currentNames = new Set(sorted.map(p => p.name));

  // Drop pills for printers that disappeared
  ribbon.querySelectorAll('.ribbon-pill').forEach(el => {
    const name = el.getAttribute('data-printer');
    if (!currentNames.has(name)) el.remove();
  });

  const existingPills = new Map();
  ribbon.querySelectorAll('.ribbon-pill').forEach(el => {
    existingPills.set(el.getAttribute('data-printer'), el);
  });

  sorted.forEach((printer, idx) => {
    const status = ribbonStatusFor(printer);
    let pill = existingPills.get(printer.name);
    let isNew = false;
    if (!pill) {
      pill = document.createElement('div');
      pill.className = 'ribbon-pill';
      pill.setAttribute('data-printer', printer.name);
      pill.innerHTML = `
        <span class="ribbon-dot"></span>
        <span class="ribbon-name"></span>
        <div class="ribbon-dropdown"></div>
      `;
      isNew = true;
    }
    pill.classList.remove('ribbon-pill--idle', 'ribbon-pill--printing', 'ribbon-pill--failed', 'ribbon-pill--offline');
    pill.classList.add(`ribbon-pill--${status}`);
    pill.classList.toggle('ribbon-pill--current', printer.name === CURRENT_RIBBON_PRINTER);
    pill.querySelector('.ribbon-name').textContent = formatPrinterName(printer.name);

    // Dropdown holds the exact card from the old printers page — render once
    // or on structural state change; otherwise update values in-place so
    // hovering the card doesn't get yanked on each 5s poll.
    const dropdown = pill.querySelector('.ribbon-dropdown');
    const existingCard = dropdown.querySelector('.printer-card');
    const needsFull = !existingCard || needsFullRerender(printer.name, printer);
    if (needsFull) {
      dropdown.innerHTML = renderPrinterCard(printer);
      const card = dropdown.querySelector('.printer-card');
      if (card) card.setAttribute('data-printer', printer.name);
    } else {
      updatePrinterCardInPlace(existingCard, printer);
    }

    // Insert or move into correct position
    const targetChild = ribbon.children[idx];
    if (isNew || targetChild !== pill) {
      ribbon.insertBefore(pill, targetChild || null);
    }

    prevPrinterState[printer.name] = { ...printer };
  });
}

// Render all printers (with diffing)
function renderPrinters() {
  renderPrinterRibbon();

  const grid = document.getElementById('printer-grid');
  const empty = document.getElementById('printers-empty');

  if (!grid) return;

  if (printersData.length === 0) {
    grid.style.display = 'none';
    if (empty) empty.style.display = 'block';
    return;
  }

  grid.style.display = 'grid';
  if (empty) empty.style.display = 'none';

  const existingCards = grid.querySelectorAll('.printer-card');
  const existingMap = {};
  existingCards.forEach(card => {
    const name = card.getAttribute('data-printer');
    if (name) existingMap[name] = card;
  });

  // First render or printer count changed → full rebuild
  if (existingCards.length !== printersData.length || existingCards.length === 0) {
    grid.innerHTML = printersData.map(p => renderPrinterCard(p)).join('');
    // Add data-printer attributes
    grid.querySelectorAll('.printer-card').forEach((card, i) => {
      if (printersData[i]) card.setAttribute('data-printer', printersData[i].name);
    });
    printersData.forEach(p => { prevPrinterState[p.name] = { ...p }; });
    return;
  }

  // Diff update each card
  printersData.forEach((printer, i) => {
    const card = existingMap[printer.name];
    if (!card || needsFullRerender(printer.name, printer)) {
      // State category changed — swap out this card's HTML
      const tmp = document.createElement('div');
      tmp.innerHTML = renderPrinterCard(printer);
      const newCard = tmp.firstElementChild;
      newCard.setAttribute('data-printer', printer.name);
      if (card) {
        card.replaceWith(newCard);
      } else {
        grid.appendChild(newCard);
      }
    } else {
      // Just update values in-place
      updatePrinterCardInPlace(card, printer);
    }
    prevPrinterState[printer.name] = { ...printer };
  });
}

// Open AMS modal for a printer by looking up live data
function openAMSForPrinter(name) {
  const printer = printersData.find(p => p.name === name);
  if (printer && printer.ams) {
    openAMSModal(name, printer.ams);
  }
}

// Initialize
document.addEventListener('DOMContentLoaded', () => {
  fetchPrinters();
  refreshInterval = setInterval(fetchPrinters, 5000);

  const refreshBtn = document.getElementById('refresh-printers');
  if (refreshBtn) {
    refreshBtn.addEventListener('click', fetchPrinters);
  }
});

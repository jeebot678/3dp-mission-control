/**
 * AMS Filament Management Modal
 * Mirrors Bambu Studio AMS tray editing functionality.
 */

// PLA filament defaults
const PLA_DEFAULTS = { type: 'PLA', idx: 'GFA00', minTemp: 190, maxTemp: 230 };

// Live inventory pulled from catalog parts_list (category = '3d_filament').
// Populated by loadFilamentInventory() on first use; refreshed when the
// AMS modal opens so newly-added filaments appear without a reload.
let INVENTORY_FILAMENTS = [];   // [{ id, name, brand, color, material, hex, minTemp, maxTemp, typeIdx }]

// Map Bambu material -> Bambu tray_info_idx and default temp range.
const MATERIAL_META = {
  'PLA':        { idx: 'GFA00', minTemp: 190, maxTemp: 230 },
  'PLA Basic':  { idx: 'GFA00', minTemp: 190, maxTemp: 230 },
  'PLA Matte':  { idx: 'GFA01', minTemp: 190, maxTemp: 230 },
  'Matte PLA':  { idx: 'GFA01', minTemp: 190, maxTemp: 230 },
  'PLA Silk':   { idx: 'GFA05', minTemp: 200, maxTemp: 230 },
  'PLA Pro':    { idx: 'GFA00', minTemp: 200, maxTemp: 240 },
  'PETG':       { idx: 'GFG00', minTemp: 230, maxTemp: 260 },
  'ABS':        { idx: 'GFB00', minTemp: 240, maxTemp: 270 },
  'TPU':        { idx: 'GFU01', minTemp: 210, maxTemp: 240 },
};

function materialMeta(material) {
  if (!material) return { idx: 'GFA00', minTemp: 190, maxTemp: 230 };
  const m = MATERIAL_META[material];
  if (m) return m;
  // Fallback: look for any key that appears in the material string
  for (const k of Object.keys(MATERIAL_META)) {
    if (material.toLowerCase().includes(k.toLowerCase())) return MATERIAL_META[k];
  }
  return MATERIAL_META['PLA'];
}

// Normalize a #RRGGBB or RRGGBBAA into 8-char RRGGBBAA (Bambu format).
function normalizeHex(hex) {
  if (!hex) return 'FFFFFFFF';
  let h = hex.replace('#', '').toUpperCase();
  if (h.length === 6) h += 'FF';
  if (h.length === 8) return h;
  return 'FFFFFFFF';
}

async function loadFilamentInventory() {
  try {
    const res = await fetch('/api/catalog/parts_list');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const rows = (data.rows || []).filter(r => r.category === '3d_filament' && r.hex);
    INVENTORY_FILAMENTS = rows.map(r => {
      const meta = materialMeta(r.material);
      return {
        id: r.id,
        name: r.name,
        brand: r.brand,
        color: r.color,
        material: r.material,
        hex: normalizeHex(r.hex),
        typeIdx: meta.idx,
        minTemp: meta.minTemp,
        maxTemp: meta.maxTemp,
      };
    });
    // Sort by color family then by name for a predictable grid
    INVENTORY_FILAMENTS.sort((a, b) => (a.color || '').localeCompare(b.color || '') || a.name.localeCompare(b.name));
  } catch (e) {
    console.error('[ams] failed to load filament inventory:', e);
  }
}

// Order brands so the printer's manufacturer comes first; everything else
// (third-party "generic PLA"-style merchants) gets bucketed under "Other".
const BRAND_ORDER = ['Bambu Lab', 'Overture', 'Polymaker'];
function brandRank(brand) {
  const i = BRAND_ORDER.indexOf(brand);
  return i === -1 ? BRAND_ORDER.length : i;
}

// Material order mirrors how operators think about spool selection: plain PLA
// first, then variants, then non-PLA. Unknown materials sort to the bottom.
const MATERIAL_ORDER = ['PLA', 'PLA Basic', 'Matte PLA', 'PLA Matte', 'Silk PLA', 'PLA Silk', 'PLA Pro', 'PETG', 'ABS', 'TPU'];
function materialRank(material) {
  const i = MATERIAL_ORDER.indexOf(material);
  return i === -1 ? MATERIAL_ORDER.length : i;
}

// Render filament swatches grouped by brand → material, with a section header
// per group so the operator can scan by manufacturer ("Bambu Lab") and type
// ("PLA Pro") instead of one flat color blob.
function renderFilamentGroups(filaments, currentColor) {
  const byBrand = new Map();
  for (const f of filaments) {
    const brand = f.brand || 'Other';
    if (!byBrand.has(brand)) byBrand.set(brand, new Map());
    const materialMap = byBrand.get(brand);
    const material = f.material || 'Other';
    if (!materialMap.has(material)) materialMap.set(material, []);
    materialMap.get(material).push(f);
  }
  const brands = [...byBrand.keys()].sort((a, b) => brandRank(a) - brandRank(b) || a.localeCompare(b));
  return brands.map(brand => {
    const materialMap = byBrand.get(brand);
    const materials = [...materialMap.keys()].sort((a, b) => materialRank(a) - materialRank(b) || a.localeCompare(b));
    const groupsHtml = materials.map(material => {
      const items = materialMap.get(material);
      const swatchesHtml = items.map(f => {
        const isSelected = f.hex === currentColor;
        const label = `${f.brand || ''} ${f.material || ''} — ${f.color || f.name}`.trim();
        return `
          <button class="ams-color-btn ${isSelected ? 'selected' : ''}"
                  onclick='selectFilamentByHex(${JSON.stringify(f.hex)}, ${JSON.stringify(f)}, this)'
                  title="${label.replace(/"/g,'&quot;')}">
            <div class="ams-color-dot" style="background: #${f.hex.substring(0,6)}"></div>
            <span class="ams-color-label">${(f.color || f.name).replace(/</g,'&lt;')}</span>
          </button>
        `;
      }).join('');
      return `
        <div class="ams-filament-material">
          <div class="ams-filament-material-label">${material.replace(/</g,'&lt;')}</div>
          <div class="ams-color-grid">${swatchesHtml}</div>
        </div>
      `;
    }).join('');
    return `
      <div class="ams-filament-brand">
        <div class="ams-filament-brand-label">${brand.replace(/</g,'&lt;')}</div>
        ${groupsHtml}
      </div>
    `;
  }).join('');
}

let amsModalState = {
  printerName: '',
  amsData: null,
  selectedTray: null,
  view: 'closed',  // 'closed' | 'main' | 'edit' — blocks auto-refresh from hijacking edit/closed state
};

function amsCommandUrl(printerName) {
  return `/api/lan-printers/${encodeURIComponent(printerName)}/command`;
}

function openAMSModal(printerName, amsData) {
  amsModalState.printerName = printerName;
  amsModalState.amsData = amsData;
  amsModalState.selectedTray = null;
  amsModalState.view = 'main';
  renderAMSModal();
  // Refresh the filament inventory in the background so Edit shows current stock.
  loadFilamentInventory();
}

function renderAMSModal() {
  amsModalState.view = 'main';
  const { printerName, amsData } = amsModalState;
  const displayName = (typeof formatPrinterName === 'function') ? formatPrinterName(printerName) : printerName;
  if (!amsData || !amsData.ams || !amsData.ams.length) {
    showAMSOverlay(`
      <div class="ams-modal">
        <div class="ams-modal-header">
          <h3>AMS — ${displayName}</h3>
          <button class="stp-close" onclick="closeAMSModal()">✕</button>
        </div>
        <div class="stp-error"><p>No AMS data available</p></div>
      </div>
    `);
    return;
  }

  const amsUnit = amsData.ams[0];
  const trays = amsUnit.tray || [];
  // Bambu's `humidity` field is INVERTED: 5 = driest, 1 = wettest. Prefer
  // `humidity_raw` (relative-humidity %) when present because the discrete
  // level lags real-time sensor reads. classifyHumidity is the shared
  // interpretation used by the printer-card badge — keep them in lockstep.
  const humidityLevel = parseInt(amsUnit.humidity, 10);
  const humidityPct = parseInt(amsUnit.humidity_raw, 10);
  const hasLevel = !Number.isNaN(humidityLevel);
  const hasPct = !Number.isNaN(humidityPct);
  const cls = (typeof classifyHumidity === 'function' && (hasLevel || hasPct))
    ? classifyHumidity(hasLevel ? humidityLevel : NaN, hasPct ? humidityPct : NaN)
    : { label: '?', color: '#888' };
  const humidityLabel = cls.label;
  const humidityColor = cls.color;
  const humidityDisplay = hasPct
    ? `${humidityPct}% RH${hasLevel ? ` (lvl ${humidityLevel}/5)` : ''}`
    : (hasLevel ? `${humidityLevel}/5` : '?');

  showAMSOverlay(`
    <div class="ams-modal">
      <div class="ams-modal-header">
        <h3>AMS — ${displayName}</h3>
        <div class="ams-humidity" style="color: ${humidityColor}" title="5 = driest, 1 = wettest">
          💧 ${humidityLabel} · ${humidityDisplay}
        </div>
        <button class="stp-close" onclick="closeAMSModal()">✕</button>
      </div>

      <div class="ams-tray-grid">
        ${trays.map((tray, i) => {
          const color = tray.tray_color ? '#' + tray.tray_color.substring(0, 6) : 'transparent';
          const isEmpty = !tray.tray_type;
          const isActive = amsData.tray_now == i.toString();
          const remain = tray.remain >= 0 ? tray.remain : null;
          const isBBL = tray.tag_uid && tray.tag_uid !== '0000000000000000';
          const subBrand = tray.tray_sub_brands || tray.tray_type || '';
          const isPending = (typeof isAmsSlotPending === 'function') && isAmsSlotPending(printerName, 0, i);
          const pendHex = isPending ? '#' + (pendingAmsTarget(printerName, 0, i) || 'FFFFFFFF').substring(0, 6) : null;
          const shownBg = isPending ? pendHex : (isEmpty ? 'transparent' : color);

          // Empty slots: keep them clickable for selection (Load/Unload still
          // operate on the selected slot), but suppress the dblclick→edit
          // binding and the "Double-click to edit" tooltip so the operator
          // doesn't try to assign a color to a slot the printer reports as
          // unloaded. Color edits are gated server-side too via amsEditTray.
          const dblBinding = isEmpty ? '' : `ondblclick="amsEditTray(${i})"`;
          const cardTitle = isEmpty ? 'Empty — load a spool to edit' : 'Double-click to edit';
          return `
            <div class="ams-tray-card ${isEmpty && !isPending ? 'empty' : ''} ${isActive ? 'active' : ''} ${isPending ? 'pending' : ''}"
                 onclick="selectAMSTray(${i})"
                 ${dblBinding}
                 title="${cardTitle}">
              <div class="ams-tray-slot">Slot ${i + 1}</div>
              <div class="ams-tray-swatch" style="background: ${shownBg}; ${isEmpty && !isPending ? 'border: 2px dashed rgba(255,255,255,0.15)' : ''}">
                ${isPending ? '<div class="ams-tray-spinner-lg"></div>' : (isActive ? '<div class="ams-tray-active-dot"></div>' : '')}
              </div>
              ${!isEmpty ? `
                <div class="ams-tray-type">${subBrand || tray.tray_type}</div>
                ${remain !== null ? `
                  <div class="ams-tray-remain">
                    <div class="ams-remain-bar-bg">
                      <div class="ams-remain-bar" style="width: ${remain}%; background: ${color}"></div>
                    </div>
                    <span class="ams-remain-pct">${remain}%</span>
                  </div>
                ` : ''}
                <div class="ams-tray-temps">${tray.nozzle_temp_min}–${tray.nozzle_temp_max}°C</div>
                ${isBBL ? '<div class="ams-tray-rfid">RFID</div>' : ''}
              ` : `
                <div class="ams-tray-type" style="color: var(--text-muted)">Empty</div>
              `}
            </div>
          `;
        }).join('')}
      </div>

      <p class="ams-edit-hint">Double-click a slot to edit its color.</p>
      <div class="ams-actions-bar">
        <button class="btn ams-action-btn" onclick="amsLoadFilament()" title="Load selected tray">
          <svg width="14" height="14" viewBox="0 0 16 16"><path d="M8 1v10M4 7l4 4 4-4" stroke="white" stroke-width="2" fill="none" stroke-linecap="round"/><line x1="2" y1="14" x2="14" y2="14" stroke="white" stroke-width="2" stroke-linecap="round"/></svg>
          Load
        </button>
        <button class="btn ams-action-btn" onclick="amsUnloadFilament()" title="Unload current filament">
          <svg width="14" height="14" viewBox="0 0 16 16"><path d="M8 11V1M4 5l4-4 4 4" stroke="white" stroke-width="2" fill="none" stroke-linecap="round"/><line x1="2" y1="14" x2="14" y2="14" stroke="white" stroke-width="2" stroke-linecap="round"/></svg>
          Unload
        </button>
      </div>
    </div>
  `);
}

function selectAMSTray(trayIdx) {
  amsModalState.selectedTray = trayIdx;
  // Highlight selected
  document.querySelectorAll('.ams-tray-card').forEach((card, i) => {
    card.classList.toggle('selected', i === trayIdx);
  });
}

async function amsLoadFilament() {
  const { printerName, selectedTray } = amsModalState;
  if (selectedTray === null) { alert('Select a tray first'); return; }

  const tray = amsModalState.amsData.ams[0].tray[selectedTray];
  const tarTemp = parseInt(tray.nozzle_temp_max) || 220;

  try {
    const res = await fetch(`${amsCommandUrl(printerName)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        command: 'ams_change_filament',
        target: selectedTray,  // ams_id * 4 + tray_id (single AMS = tray_id)
        curr_temp: 0,
        tar_temp: tarTemp,
      })
    });
    const data = await res.json();
    if (data.success) {
      showAMSToast('Loading filament from slot ' + (selectedTray + 1));
      schedulePostCommandRefresh();
    } else {
      alert('Failed: ' + (data.error || 'Unknown'));
    }
  } catch (e) {
    alert('Error: ' + e.message);
  }
}

async function amsUnloadFilament() {
  const { printerName } = amsModalState;
  try {
    const res = await fetch(`${amsCommandUrl(printerName)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'unload_filament' })
    });
    const data = await res.json();
    if (data.success) {
      showAMSToast('Unloading filament...');
      schedulePostCommandRefresh();
    } else {
      alert('Failed: ' + (data.error || 'Unknown'));
    }
  } catch (e) {
    alert('Error: ' + e.message);
  }
}

// Pull fresh printer+AMS data a few times over the next several seconds so
// the open modal picks up the printer's response without a manual refresh.
function schedulePostCommandRefresh() {
  [500, 1500, 3000, 5000].forEach(ms => setTimeout(() => {
    if (typeof fetchPrinters === 'function') fetchPrinters();
  }, ms));
}

function amsEditTray(trayIdx) {
  if (typeof trayIdx === 'number') amsModalState.selectedTray = trayIdx;
  const { selectedTray, amsData, printerName } = amsModalState;
  if (selectedTray === null) { alert('Select a tray first'); return; }

  const tray = amsData.ams[0].tray[selectedTray];
  // Bambu reports `tray_type` only when a spool is physically detected in
  // the slot (RFID + presence sensor). No type → no spool → don't let the
  // operator assign a color, since the printer would just discard it on the
  // next AMS poll and the UI's "pending" spinner would hang forever.
  if (!tray || !tray.tray_type) {
    alert(`Slot ${selectedTray + 1} is empty. Load a spool before assigning a color.`);
    // Bounce back to the main view if the user got here some other way.
    if (amsModalState.view === 'edit') {
      amsModalState.view = 'main';
      renderAMSModal();
    }
    return;
  }
  amsModalState.view = 'edit';

  const currentColor = tray.tray_color || 'FFFFFFFF';

  // If inventory hasn't loaded yet, fetch it and re-run ONLY if the user is
  // still on the edit view (they may have navigated away during the load).
  if (INVENTORY_FILAMENTS.length === 0) {
    loadFilamentInventory().then(() => {
      if (amsModalState.view === 'edit') amsEditTray();
    });
  }

  const filaments = INVENTORY_FILAMENTS;
  const colorsHtml = filaments.length === 0
    ? '<p class="stp-no-printers" style="margin:0">Loading inventory…</p>'
    : renderFilamentGroups(filaments, currentColor);

  // Seed the material/temp editors from what the printer currently reports
  // on this tray. Inventory picks overwrite these via selectFilamentByHex.
  const currentMaterial = canonicalMaterialName(tray.tray_type) || 'PLA';
  const currentTypeIdx = tray.tray_info_idx || materialMeta(currentMaterial).idx;
  const currentTmin = Number(tray.nozzle_temp_min) || materialMeta(currentMaterial).minTemp;
  const currentTmax = Number(tray.nozzle_temp_max) || materialMeta(currentMaterial).maxTemp;
  // tray.k is the pressure-advance K factor. Bambu firmware reports it when
  // available; fall back to blank so we don't overwrite an unset tray.
  const currentK = (typeof tray.k === 'number' && tray.k > 0) ? tray.k : '';

  const materialOptions = Object.keys(MATERIAL_META)
    .map(m => `<option value="${m}" ${m === currentMaterial ? 'selected' : ''}>${m}</option>`)
    .join('');

  showAMSOverlay(`
    <div class="ams-modal ams-edit-modal">
      <div class="ams-modal-header">
        <h3>Edit Slot ${selectedTray + 1} — ${(typeof formatPrinterName === 'function' ? formatPrinterName(printerName) : printerName)}</h3>
        <button class="stp-close" onclick="renderAMSModal()">✕</button>
      </div>

      <div class="ams-edit-section">
        <label class="stp-label">Filament (from inventory)</label>
        <div class="ams-filament-groups">${colorsHtml}</div>
        <div class="ams-custom-color-row">
          <span class="ams-custom-color-label">Custom hex:</span>
          <div class="ams-custom-color">
            <input type="color" id="ams-custom-color-input" value="#${currentColor.substring(0,6)}"
                   onchange="selectFilamentColorCustom(this.value)">
            <label for="ams-custom-color-input" class="ams-color-btn custom" title="Custom color (won't use inventory metadata)">
              <div class="ams-color-dot custom-dot">✎</div>
            </label>
          </div>
        </div>
      </div>

      <div class="ams-edit-section">
        <label class="stp-label" for="ams-edit-type">Material</label>
        <select id="ams-edit-type" class="ams-edit-select"
                onchange="onMaterialChange(this.value)">
          ${materialOptions}
        </select>
      </div>

      <div class="ams-edit-section ams-edit-row">
        <div class="ams-edit-col">
          <label class="stp-label" for="ams-edit-tmin">Min temp (°C)</label>
          <input type="number" id="ams-edit-tmin" class="ams-edit-input"
                 min="150" max="320" step="1" value="${currentTmin}">
        </div>
        <div class="ams-edit-col">
          <label class="stp-label" for="ams-edit-tmax">Max temp (°C)</label>
          <input type="number" id="ams-edit-tmax" class="ams-edit-input"
                 min="150" max="320" step="1" value="${currentTmax}">
        </div>
        <div class="ams-edit-col">
          <label class="stp-label" for="ams-edit-k" title="Pressure advance K factor. Leave blank to keep the printer's current value.">Pressure advance (K)</label>
          <input type="number" id="ams-edit-k" class="ams-edit-input"
                 min="0" max="0.3" step="0.001" placeholder="e.g. 0.02"
                 value="${currentK}">
        </div>
      </div>

      <input type="hidden" id="ams-edit-color"    value="${currentColor}">
      <input type="hidden" id="ams-edit-type-idx" value="${currentTypeIdx}">

      <div class="ams-edit-actions">
        <button class="btn" onclick="renderAMSModal()">Cancel</button>
        <button class="btn ams-save-btn" onclick="saveAMSTray()">Save</button>
      </div>
    </div>
  `);
}

// Strip suffixes the tray-side uses so the material select can find a
// matching <option> (Bambu reports e.g. "PLA Basic" which is our first
// MATERIAL_META key). Returns null for unknown/empty.
function canonicalMaterialName(raw) {
  if (!raw) return null;
  if (MATERIAL_META[raw]) return raw;
  // Fuzzy: any key contained in the raw string wins.
  const lower = raw.toLowerCase();
  for (const k of Object.keys(MATERIAL_META)) {
    if (lower.includes(k.toLowerCase())) return k;
  }
  return null;
}

// When the material dropdown changes, refresh the tray_info_idx + default
// temp range. The user can still override temps manually afterward.
function onMaterialChange(material) {
  const meta = materialMeta(material);
  const idxEl = document.getElementById('ams-edit-type-idx');
  const tMinEl = document.getElementById('ams-edit-tmin');
  const tMaxEl = document.getElementById('ams-edit-tmax');
  if (idxEl) idxEl.value = meta.idx;
  if (tMinEl) tMinEl.value = meta.minTemp;
  if (tMaxEl) tMaxEl.value = meta.maxTemp;
}

// Edit modal helpers
let editState = {};

// Picked a filament from inventory — also remember its material/temp metadata
// so saveAMSTray forwards the right tray_info_idx and temp range. The
// material <select> is now visible, so we map the inventory's material string
// to the closest <option> instead of writing a raw string the UI can't show.
function selectFilamentByHex(hex, filament, el) {
  document.querySelectorAll('.ams-color-btn').forEach(b => b.classList.remove('selected'));
  if (el) el.classList.add('selected');
  document.getElementById('ams-edit-color').value = hex;
  if (filament) {
    const typeEl = document.getElementById('ams-edit-type');
    const typeIdxEl = document.getElementById('ams-edit-type-idx');
    const tMinEl = document.getElementById('ams-edit-tmin');
    const tMaxEl = document.getElementById('ams-edit-tmax');
    const canonical = canonicalMaterialName(filament.material) || 'PLA';
    if (typeEl) typeEl.value = canonical;
    if (typeIdxEl) typeIdxEl.value = filament.typeIdx || materialMeta(canonical).idx;
    if (tMinEl) tMinEl.value = filament.minTemp || materialMeta(canonical).minTemp;
    if (tMaxEl) tMaxEl.value = filament.maxTemp || materialMeta(canonical).maxTemp;
  }
}

// Kept for back-compat (any older callers) and custom hex picker
function selectFilamentColor(hex, el) {
  selectFilamentByHex(hex, null, el);
}

function selectFilamentColorCustom(hexVal) {
  // hexVal is #RRGGBB from color picker
  const color = hexVal.replace('#', '') + 'FF';
  document.querySelectorAll('.ams-color-btn').forEach(b => b.classList.remove('selected'));
  document.getElementById('ams-edit-color').value = color;
}

async function saveAMSTray() {
  const { printerName, selectedTray, amsData } = amsModalState;
  // Re-check spool presence at save time — covers the race where the spool
  // was unloaded after the edit form opened (operator at the printer pulled
  // the spool, AMS poll updated, our modal still has the old form). Don't
  // ship an `ams_filament_setting` command into a now-empty slot.
  const liveTray = amsData?.ams?.[0]?.tray?.[selectedTray];
  if (!liveTray || !liveTray.tray_type) {
    alert(`Slot ${selectedTray + 1} is empty. Load a spool before assigning a color.`);
    amsModalState.view = 'main';
    renderAMSModal();
    return;
  }
  const trayColor = document.getElementById('ams-edit-color').value;
  const trayType = document.getElementById('ams-edit-type')?.value || PLA_DEFAULTS.type;
  const trayInfoIdx = document.getElementById('ams-edit-type-idx')?.value || PLA_DEFAULTS.idx;
  const minTemp = Number(document.getElementById('ams-edit-tmin')?.value) || PLA_DEFAULTS.minTemp;
  const maxTemp = Number(document.getElementById('ams-edit-tmax')?.value) || PLA_DEFAULTS.maxTemp;
  const kRaw = document.getElementById('ams-edit-k')?.value;
  const kValue = kRaw === '' || kRaw == null ? null : Number(kRaw);

  try {
    const res = await fetch(`${amsCommandUrl(printerName)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        command: 'ams_filament_setting',
        ams_id: 0,
        tray_id: selectedTray,
        tray_type: trayType,
        tray_color: trayColor,
        tray_info_idx: trayInfoIdx,
        nozzle_temp_min: minTemp,
        nozzle_temp_max: maxTemp,
      })
    });
    const data = await res.json();
    if (!data.success) {
      alert('Failed: ' + (data.error || 'Unknown'));
      return;
    }

    // Pressure advance is a separate MQTT command targeting the same tray.
    // Only fire it when the user actually typed a value so we never clobber
    // the printer's existing calibration with a zero.
    if (kValue !== null && Number.isFinite(kValue) && kValue > 0) {
      const printer = (window.printersData || []).find(p => p.name === printerName);
      const nozzleDiameter = Number(printer?.nozzle_diameter) || 0.4;
      try {
        await fetch(`${amsCommandUrl(printerName)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            command: 'extrusion_cali_set',
            tray_id: selectedTray,
            nozzle_diameter: nozzleDiameter,
            k_value: kValue,
            n_coef: 1.4,
          })
        });
      } catch (e) {
        console.warn('[ams] pressure-advance set failed:', e);
      }
    }

    showAMSToast(`Slot ${selectedTray + 1} updating to ${trayType}…`);
    // Mark this slot as pending — printer cards, AMS modal, and send-to-printer
    // UI will all show a loading spinner on this slot until the printer
    // reports back the new color (or the timeout elapses).
    if (typeof markAmsSlotPending === 'function') {
      markAmsSlotPending(printerName, 0, selectedTray, trayColor);
    }
    // Immediately refresh the main printer grid so the spinner appears.
    if (typeof renderPrinters === 'function') renderPrinters();
    // Re-render the AMS modal tray grid so the pending slot shows its spinner.
    renderAMSModal();
    schedulePostCommandRefresh();
  } catch (e) {
    alert('Error: ' + e.message);
  }
}

function showAMSToast(msg) {
  let toast = document.getElementById('ams-toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'ams-toast';
    toast.className = 'ams-toast';
    document.body.appendChild(toast);
  }
  toast.textContent = msg;
  toast.classList.add('show');
  setTimeout(() => toast.classList.remove('show'), 3000);
}

function showAMSOverlay(html) {
  let overlay = document.getElementById('ams-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'ams-overlay';
    overlay.className = 'stp-overlay';
    overlay.onclick = (e) => { if (e.target === overlay) closeAMSModal(); };
    document.body.appendChild(overlay);
  }
  overlay.innerHTML = html;
  overlay.style.display = 'flex';
}

function closeAMSModal() {
  const overlay = document.getElementById('ams-overlay');
  if (overlay) {
    overlay.style.display = 'none';
    overlay.innerHTML = '';  // drop modal DOM so any lingering query finds nothing
  }
  amsModalState.selectedTray = null;
  amsModalState.view = 'closed';
  amsModalState.printerName = '';
  amsModalState.amsData = null;
}

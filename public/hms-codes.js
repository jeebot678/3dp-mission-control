// Bambu Lab HMS (Health Management System) code lookup.
//
// Each raw HMS entry from the printer arrives as { attr, code } — two
// 32-bit integers. Bambu formats these as HMS_<AAAA>_<BBBB>_<CCCC>_<DDDD>
// (uppercase hex, zero-padded) which is the same key their public query
// tool uses at https://e.bambulab.com/query.php.
//
// Descriptions below are paraphrased from Bambu's own query responses and
// the widely-referenced community HMS index. They're intentionally short
// and action-oriented so they fit in a tooltip. When a code isn't in the
// table we fall back to a category guess from the module prefix.

const HMS_SEVERITY = {
  0x0001: 'Fatal',
  0x0002: 'Serious',
  0x0003: 'Common',
  0x0004: 'Info',
};

// Module prefix → rough category (used as a fallback description).
const HMS_MODULES = {
  0x0300: 'AMS',
  0x0500: 'Motion / Calibration',
  0x0700: 'Printer',
  0x0C00: 'Temperature / Fan',
  0x0B00: 'Print job',
  0x1200: 'Toolhead',
  0x1300: 'Filament',
  0x07FF: 'Maintenance',
  0x05FF: 'Maintenance',
};

// Known codes — high-signal subset focused on the alerts users hit often.
// Keys are the full HMS code; values are one-line plain-English summaries.
const HMS_DESCRIPTIONS = {
  // --- AMS ---
  'HMS_0300_0100_0001_0001': 'AMS slot has no filament loaded — please insert filament before starting the print.',
  'HMS_0300_0100_0002_0001': 'AMS slot is empty. Load filament and refeed it.',
  'HMS_0300_0200_0001_0001': 'AMS filament broke or was consumed mid-print. Reload the spool.',
  'HMS_0300_0200_0002_0001': 'AMS filament is running low — reload a fresh spool soon.',
  'HMS_0300_0300_0001_0001': 'AMS could not retract filament. Cut the filament tip and try again.',
  'HMS_0300_0400_0001_0001': 'AMS filament is tangled on the spool. Untangle and retry.',
  'HMS_0300_0500_0001_0001': 'AMS detected the filament is stuck. Check the tubing and buffer.',
  'HMS_0300_0D00_0003_0001': 'AMS did not feed filament in time. Check the spool / PTFE tube.',
  'HMS_0300_1200_0002_0001': 'AMS humidity is high — replace the desiccant.',
  'HMS_0300_1C00_0001_0001': 'AMS RFID could not be read. The filament may not be Bambu-branded (safe to ignore).',

  // --- Hotend / temperature ---
  'HMS_0500_0200_0001_0001': 'Nozzle temperature anomaly — the hotend heater or thermistor may be loose.',
  'HMS_0500_0200_0001_0002': 'Nozzle temperature too high. The hotend will cut power to protect itself.',
  'HMS_0500_0200_0001_0003': 'Nozzle is heating too slowly. Check the heater cable and thermistor.',
  'HMS_0C00_0100_0001_0001': 'Heatbed temperature anomaly — the heatbed cable may be loose.',
  'HMS_0C00_0100_0001_0003': 'Heatbed is heating too slowly. Check the bed cable and thermistor.',
  'HMS_0C00_0200_0001_0002': 'Chamber temperature is too high. Open the door and front cover to cool down.',

  // --- Fans ---
  'HMS_0C00_0400_0003_0003': 'Hotend part-cooling fan is not spinning normally.',
  'HMS_0C00_0500_0003_0003': 'Auxiliary part-cooling fan is not spinning normally.',
  'HMS_0C00_0600_0003_0003': 'Chamber fan is not spinning normally.',
  'HMS_0C00_0700_0003_0003': 'MC board cooling fan is not spinning normally.',

  // --- Motion / calibration ---
  'HMS_0500_0100_0001_0001': 'Print-head module is loose or obstructed — nothing should touch the toolhead during calibration.',
  'HMS_0500_0300_0003_0001': 'Bed levelling failed. Clean the plate and nozzle, then retry.',
  'HMS_0500_0400_0003_0001': 'XY axis motion looks blocked. Check for loose belts or obstacles on the gantry.',
  'HMS_0500_0500_0003_0001': 'Z-axis motion failed. Confirm the lead screws are free and the bed is level.',
  'HMS_0500_0600_0003_0001': 'First-layer inspection flagged a possible failure. Pause and check.',
  'HMS_0500_0700_0003_0001': 'Vibration calibration failed.',
  'HMS_0500_0B00_0003_0001': 'Print stopped due to power loss or user interruption.',

  // --- Toolhead / nozzle ---
  'HMS_1200_0100_0001_0001': 'Nozzle may be clogged. Run a cold pull or replace the nozzle.',
  'HMS_1200_0200_0001_0001': 'Nozzle type mismatch — sliced file expects a different nozzle diameter.',

  // --- Maintenance (odometer / due) ---
  'HMS_07FF_8000_0004_0001': 'Scheduled maintenance is due (hotend hours).',
  'HMS_05FF_8000_0004_0001': 'Scheduled maintenance is due (motion hours).',
};

// Format a raw HMS pair into Bambu's canonical string key.
// Handles entries that already arrive pre-formatted as a string.
function formatHmsCode(entry) {
  if (!entry) return '';
  if (typeof entry === 'string') return entry.toUpperCase();
  const { attr, code } = entry;
  if (attr == null || code == null) return '';
  const hx = (n, off) => ((Number(n) >>> off) & 0xFFFF).toString(16).toUpperCase().padStart(4, '0');
  return `HMS_${hx(attr, 16)}_${hx(attr, 0)}_${hx(code, 16)}_${hx(code, 0)}`;
}

// Return a short plain-English description for an HMS entry.
// Unknown codes fall back to their module category; missing modules get
// a generic "HMS alert" label so the tooltip always says *something*.
function describeHmsEntry(entry) {
  const key = formatHmsCode(entry);
  if (!key) return '';
  if (HMS_DESCRIPTIONS[key]) return HMS_DESCRIPTIONS[key];

  // Fallback: derive a category from the attr hex prefix.
  const parts = key.split('_');
  const attrHi = parseInt(parts[1] || '0', 16);
  const module = HMS_MODULES[attrHi];
  if (module) return `${module} alert — details at ${bambuQueryUrl(key)}`;
  return `Unrecognized HMS alert — details at ${bambuQueryUrl(key)}`;
}

// Severity label when the code field encodes one in its high 16 bits.
function hmsSeverity(entry) {
  if (!entry || entry.code == null) return '';
  const sev = (Number(entry.code) >>> 16) & 0xFFFF;
  return HMS_SEVERITY[sev] || '';
}

function bambuQueryUrl(key) {
  return `https://e.bambulab.com/query.php?lang=en&e=${encodeURIComponent(key)}`;
}

// Build a single tooltip string summarizing all alerts on a printer.
// Newlines render as line breaks in native browser title tooltips, which
// is enough detail for a hover — no custom UI needed.
function hmsTooltipFor(hms) {
  if (!Array.isArray(hms) || hms.length === 0) return '';
  const lines = hms.map((entry) => {
    const key = formatHmsCode(entry);
    const sev = hmsSeverity(entry);
    const desc = describeHmsEntry(entry);
    const prefix = sev ? `[${sev}] ` : '';
    return `• ${prefix}${key}\n  ${desc}`;
  });
  return `HMS alerts (${hms.length}):\n${lines.join('\n')}`;
}

// Expose on window so printers.js / printer.js (plain script includes,
// no module system) can reach them.
window.formatHmsCode = formatHmsCode;
window.describeHmsEntry = describeHmsEntry;
window.hmsSeverity = hmsSeverity;
window.hmsTooltipFor = hmsTooltipFor;

'use strict';
// bambu-cloud-status.js — read-only printer status via Bambu Cloud MQTT.
//
// LAN MQTT auth started failing for the P1S group after printer renames /
// LAN-only-mode toggles invalidated the cached access codes (2026-05-09).
// This module subscribes to each device's `device/<serial>/report` topic on
// the Bambu cloud broker (us.mqtt.bambulab.com:8883), using credentials from
// data/bambu-cloud-tokens.json. The push reports are the same JSON shape as
// LAN MQTT, so we mirror lan-printer.js's parser and expose getPrinters() in
// the same shape — server.js merges these into /api/lan-printers so the
// existing dashboard renders them with no frontend change.
//
// Scope: status only. No commands / snapshots / uploads. The X1C-Local
// stays on its existing LAN-direct path.

const mqtt = require('mqtt');
const { EventEmitter } = require('events');
const { ensureToken, apiRequest } = require('./bambu-cloud');
const lanPrinter = require('./lan-printer');

const MQTT_HOST = 'us.mqtt.bambulab.com';
const MQTT_PORT = 8883;
// Optional filter for the printers belonging to the configured account.
const NAME_PATTERN = new RegExp(process.env.BAMBU_CLOUD_PRINTER_PATTERN || '.*');

// Status-transition emitter, identical shape to lan-printer.js's events.
// print-job-tracker.js subscribes to both this and lanPrinter.events so
// it sees gcode_state transitions regardless of whether the printer is
// reachable via LAN MQTT or only via Bambu's cloud broker. Without this
// the tracker stays in registration-only mode and FINISH credits never
// fire.
//   'status' payload: { printerName, gcodeState, prevGcodeState,
//                       subtaskName, prevSubtaskName }
//   'connection' payload: { printerName, connected, gcodeState? }
const events = new EventEmitter();
events.setMaxListeners(50);

const state = {
  printers: [],   // [{ name, serial, model }]
  status: {},     // { name: { connected, gcode_state, ... } }
  client: null,
  userId: null,
};

function log(...args) { console.log('[bambu-cloud-status]', ...args); }

function subscribeAll(client) {
  for (const p of state.printers) {
    client.subscribe(`device/${p.serial}/report`, { qos: 0 }, (err) => {
      if (err) log(`${p.name}: subscribe error: ${err.message}`);
    });
    // Ask for a full push so we don't have to wait for the next periodic
    // delta. Cloud accepts pushall on the per-device request topic the same
    // way LAN does — broker routes it through to the printer.
    const req = { pushing: { sequence_id: '0', command: 'pushall' } };
    client.publish(`device/${p.serial}/request`, JSON.stringify(req), { qos: 0 });
  }
}

function applyReport(name, msg) {
  const p = msg.print || {};
  const cur = state.status[name] || {};
  const wasConnected = cur.connected === true;
  const next = { ...cur, connected: true, last_report_ts: Date.now() };
  if (p.gcode_state) next.gcode_state = p.gcode_state;
  if (p.subtask_name !== undefined) next.subtask_name = p.subtask_name;
  if (p.gcode_file !== undefined) next.gcode_file = p.gcode_file;
  if (typeof p.nozzle_temper === 'number') next.nozzle_temp = p.nozzle_temper;
  if (typeof p.nozzle_target_temper === 'number') next.nozzle_target = p.nozzle_target_temper;
  if (typeof p.bed_temper === 'number') next.bed_temp = p.bed_temper;
  if (typeof p.bed_target_temper === 'number') {
    next.bed_target = p.bed_target_temper;
    if (p.bed_target_temper > 0) next.last_bed_target = p.bed_target_temper;
  }
  if (typeof p.chamber_temper === 'number') next.chamber_temp = p.chamber_temper;
  if (typeof p.mc_percent === 'number') {
    next.mc_percent = p.mc_percent;
    next.print_percent = p.mc_percent;
  }
  if (typeof p.mc_remaining_time === 'number') {
    next.mc_remaining_time = p.mc_remaining_time;
    next.remaining_time = p.mc_remaining_time;
  }
  if (typeof p.layer_num === 'number') next.current_layer = p.layer_num;
  if (typeof p.total_layer_num === 'number') next.total_layers = p.total_layer_num;
  const fanNum = (v) => (v == null ? null : Number(v));
  if (p.cooling_fan_speed !== undefined) next.cooling_fan = fanNum(p.cooling_fan_speed);
  if (p.big_fan1_speed !== undefined) next.aux_fan = fanNum(p.big_fan1_speed);
  if (p.big_fan2_speed !== undefined) next.chamber_fan = fanNum(p.big_fan2_speed);
  if (p.wifi_signal) next.wifi_signal = p.wifi_signal;
  if (p.nozzle_diameter) next.nozzle_diameter = p.nozzle_diameter;
  if (Array.isArray(p.hms)) next.hms = p.hms;
  if (p.ams) {
    const prevAms = cur.ams || {};
    const mergedAms = { ...prevAms, ...p.ams };
    if (Array.isArray(p.ams.ams) || Array.isArray(prevAms.ams)) {
      const prevUnits = prevAms.ams || [];
      const newUnits = p.ams.ams || [];
      const mergedUnits = prevUnits.map((u, i) => {
        const nu = newUnits[i];
        if (!nu) return u;
        const prevTrays = u.tray || [];
        const newTrays = nu.tray || [];
        const mergedTrays = prevTrays.map((t, j) => ({ ...t, ...(newTrays[j] || {}) }));
        for (let j = prevTrays.length; j < newTrays.length; j++) mergedTrays.push(newTrays[j]);
        return { ...u, ...nu, tray: mergedTrays };
      });
      for (let i = prevUnits.length; i < newUnits.length; i++) mergedUnits.push(newUnits[i]);
      mergedAms.ams = mergedUnits;
    }
    next.ams = mergedAms;
  }
  if (Array.isArray(p.lights_report)) {
    const cl = p.lights_report.find((l) => l && l.node === 'chamber_light');
    if (cl && cl.mode) next.chamber_light = cl.mode;
  }
  state.status[name] = next;

  // Emit transitions for the print-job-tracker (same payload shape as
  // lan-printer.js). Only fire when gcode_state OR subtask_name actually
  // changed, so we don't spam handlers with every push (Bambu reports
  // every ~1s while a print is running).
  const stateChanged = cur.gcode_state !== next.gcode_state;
  const subtaskChanged = cur.subtask_name !== next.subtask_name;
  if (stateChanged || subtaskChanged) {
    events.emit('status', {
      printerName: name,
      gcodeState: next.gcode_state || null,
      prevGcodeState: cur.gcode_state || null,
      subtaskName: next.subtask_name || null,
      prevSubtaskName: cur.subtask_name || null,
    });
  }
  if (!wasConnected) {
    events.emit('connection', {
      printerName: name,
      connected: true,
      gcodeState: next.gcode_state || null,
    });
  }
}

async function initialize() {
  let token;
  try {
    token = await ensureToken();
  } catch (e) {
    log(`token unavailable: ${e.message} — cloud status disabled`);
    return;
  }
  state.userId = token.userId;

  let bind;
  try {
    bind = await apiRequest({ path: '/v1/iot-service/api/user/bind', accessToken: token.accessToken });
  } catch (e) {
    log(`bind lookup failed: ${e.message} — cloud status disabled`);
    return;
  }
  const devices = (bind.body && bind.body.devices) || [];
  state.printers = devices
    .filter(d => NAME_PATTERN.test(d.name || ''))
    .map(d => {
      // Inherit camera routing (ip / host / cameraPort) from the matching
      // LAN config entry by serial. The PrintPi camera proxy still works;
      // only the access code rotated, so we use the fresh dev_access_code
      // from the cloud bind response instead of the stale env var.
      const lanCfg = lanPrinter.findBySerial(d.dev_id) || {};
      // Push the fresh code into the LAN config so MQTT (control plane)
      // and FTPS (file upload) authenticate against the rotated value
      // instead of the stale BAMBU_ACCESS_CODE_* env var. Without this,
      // sendPrintCommand and uploadFile both fail with auth errors.
      if (d.dev_id && d.dev_access_code) {
        lanPrinter.updateAccessCode(d.dev_id, d.dev_access_code);
      }
      return {
        name: d.name,
        serial: d.dev_id,
        model: d.dev_product_name || 'P1S',
        online_hint: d.online,
        access_code: d.dev_access_code,
        ip: lanCfg.ip || null,
        host: lanCfg.host || null,
        cameraPort: lanCfg.cameraPort || null,
      };
    });

  if (state.printers.length === 0) {
    log('no matching cloud printers');
    return;
  }
  log(`tracking ${state.printers.length} cloud printer(s): ${state.printers.map(p => p.name).join(', ')}`);

  for (const p of state.printers) {
    state.status[p.name] = { connected: false };
  }

  const client = mqtt.connect(`mqtts://${MQTT_HOST}:${MQTT_PORT}`, {
    username: `u_${token.userId}`,
    password: token.accessToken,
    clientId: `printgeek-cloud-${Math.random().toString(16).slice(2, 10)}`,
    reconnectPeriod: 30000,
    connectTimeout: 15000,
    rejectUnauthorized: true,
    protocolVersion: 4,
  });
  state.client = client;

  client.on('connect', () => {
    log('cloud MQTT connected');
    // Mark all tracked printers as connected (broker is up). Per-printer
    // online/offline becomes apparent when reports do or don't arrive.
    for (const p of state.printers) {
      const cur = state.status[p.name] || {};
      state.status[p.name] = { ...cur, connected: !!p.online_hint };
    }
    subscribeAll(client);
  });

  client.on('message', (topic, payload) => {
    const m = topic.match(/^device\/([^/]+)\/report$/);
    if (!m) return;
    const serial = m[1];
    const printer = state.printers.find(p => p.serial === serial);
    if (!printer) return;
    try {
      const msg = JSON.parse(payload.toString('utf8'));
      applyReport(printer.name, msg);
    } catch {}
  });

  client.on('error', (e) => log(`cloud MQTT error: ${e.message}`));
  client.on('close', () => {
    for (const p of state.printers) {
      const cur = state.status[p.name] || {};
      state.status[p.name] = { ...cur, connected: false };
    }
  });
}

function findPrinter(name) {
  return state.printers.find((p) => p.name === name);
}

// Snapshot is reachable when we have routing (host:cameraPort or direct ip)
// AND a fresh access code from the cloud bind. P1S camera stream lives on
// :6000 of the printer subnet — the PrintPi proxy maps cameraPort 1600x to
// that, so cloud-bound printers can still pull frames as long as the proxy
// is up.
function canSnapshot(p) {
  if (!p || !p.access_code) return false;
  return !!(p.host || p.ip);
}

// Delegate to lan-printer's snapshot helper. It accepts any { name, ip,
// host, cameraPort, access_code, model } object — model is used to pick the
// P1 stream vs RTSPS path, and the routing fields drive endpointFor().
function getSnapshot(printer) {
  return lanPrinter.getSnapshot(printer);
}

function getPrinters() {
  return state.printers.map((p) => {
    const s = state.status[p.name] || {};
    return {
      name: p.name,
      ip: p.ip || '',
      model: p.model || 'P1S',
      serial: p.serial || null,
      type: 'cloud',
      connected: !!s.connected,
      gcode_state: s.gcode_state || 'UNKNOWN',
      subtask_name: s.subtask_name || '',
      gcode_file: s.gcode_file || '',
      nozzle_temp: s.nozzle_temp || 0,
      nozzle_target: s.nozzle_target || 0,
      bed_temp: s.bed_temp || 0,
      bed_target: s.bed_target || 0,
      chamber_temp: s.chamber_temp || 0,
      last_bed_target: s.last_bed_target || 0,
      cooling_fan: s.cooling_fan ?? 0,
      aux_fan: s.aux_fan ?? 0,
      chamber_fan: s.chamber_fan ?? 0,
      wifi_signal: s.wifi_signal || '',
      nozzle_diameter: s.nozzle_diameter || '0.4',
      hms: s.hms || [],
      ams: s.ams || null,
      print_percent: s.print_percent || 0,
      mc_percent: s.mc_percent || 0,
      remaining_time: s.remaining_time || 0,
      mc_remaining_time: s.mc_remaining_time || 0,
      current_layer: s.current_layer || 0,
      total_layers: s.total_layers || 0,
      has_snapshot: !!s.connected && canSnapshot(p),
      last_report_ts: s.last_report_ts || 0,
      chamber_light: s.chamber_light || null,
    };
  });
}

function getSerials() {
  return state.printers.map(p => p.serial).filter(Boolean);
}

module.exports = {
  initialize,
  getPrinters,
  getSerials,
  findPrinter,
  getSnapshot,
  events,
};

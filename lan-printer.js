// LAN-direct Bambu printer client.
// Upload 3MF via FTPS, start print via MQTT, subscribe to push reports.
//
// Config: data/lan-printers.json
//   [{ "name": "X1C-Local", "ip": "192.0.2.20", "access_code": "xxx",
//      "serial": null,    // optional — will be auto-discovered via SSDP if missing
//      "model": "X1C" }]

const fs = require('fs');
const path = require('path');
const tls = require('tls');
const { EventEmitter } = require('events');
const mqtt = require('mqtt');
const ftp = require('basic-ftp');
const { Readable } = require('stream');

const DATA_DIR = process.env.PRINTGEEK_DATA_DIR || path.join(__dirname, 'data');
const CONFIG_PATH = path.join(DATA_DIR, 'lan-printers.json');
// Persisted slice of state.status that needs to survive a server restart.
// Currently just `last_bed_target` per printer so the build-plate badge
// shows immediately on boot instead of going dark until the next print.
const STATE_PATH = path.join(DATA_DIR, 'lan-printer-state.json');

const state = {
  printers: [],        // [{ name, ip, access_code, serial, model, ... }]
  status: {},          // { name: { connected, gcode_state, ams, last_bed_target, last_report_ts } }
  clients: {},         // { name: mqttClient }
};

// Fires 'status' whenever gcode_state or subtask_name changes for a printer.
// Payload: { printerName, gcodeState, prevGcodeState, subtaskName, prevSubtaskName }.
// Subscribers: print-job-tracker correlates jobs by subtask_name.
const events = new EventEmitter();
events.setMaxListeners(50);

function log(...args) {
  console.log('[lan-printer]', ...args);
}

// Derive a canonical env-var suffix from a printer name:
//   "X1C-Local" → "X1C_LOCAL"
// Used to match printers in lan-printers.json with their access code in
// process.env (which comes from either the shell, the launchd plist, or
// the project-local .env file loaded at startup).
function envKeyForName(name) {
  return String(name || '').toUpperCase().replace(/[^A-Z0-9]/g, '_');
}

function accessCodeEnv(name) {
  return `BAMBU_ACCESS_CODE_${envKeyForName(name)}`;
}

function loadConfig() {
  try {
    if (!fs.existsSync(CONFIG_PATH)) {
      fs.writeFileSync(CONFIG_PATH, '[]');
      return [];
    }
    // ${VAR} placeholders are resolved from process.env at load time. This
    // keeps Bambu access codes out of the JSON file itself so the config
    // can live in source control while credentials stay in .env / plist.
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    const substituted = raw.replace(/\$\{([A-Z_][A-Z0-9_]*)\}/g, (_, key) => {
      const v = process.env[key];
      if (v == null || v === '') {
        log(`warning: env var ${key} referenced in lan-printers.json is not set`);
        return '';
      }
      return v;
    });
    return JSON.parse(substituted);
  } catch (e) {
    log('config load failed:', e.message);
    return [];
  }
}

function loadPersistedState() {
  try {
    if (!fs.existsSync(STATE_PATH)) return {};
    return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) || {};
  } catch (e) {
    log('persisted state load failed:', e.message);
    return {};
  }
}

// Debounced writer — MQTT updates land in bursts and the only field we
// persist (last_bed_target) is stable across a run, so coalesce writes.
let persistTimer = null;
function persistState() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    try {
      const out = {};
      for (const name of Object.keys(state.status)) {
        const s = state.status[name];
        if (s && typeof s.last_bed_target === 'number' && s.last_bed_target > 0) {
          out[name] = { last_bed_target: s.last_bed_target };
        }
      }
      fs.writeFileSync(STATE_PATH, JSON.stringify(out, null, 2));
    } catch (e) {
      log('persisted state save failed:', e.message);
    }
  }, 500);
}

function saveConfig() {
  try {
    // Never persist a resolved access_code back to disk — re-insert the
    // ${BAMBU_ACCESS_CODE_<NAME>} placeholder so the committed file stays
    // credential-free. Serial auto-discovery is still persisted normally.
    const onDisk = state.printers.map(p => ({
      ...p,
      access_code: `\${${accessCodeEnv(p.name)}}`,
    }));
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(onDisk, null, 2));
  } catch (e) {
    log('config save failed:', e.message);
  }
}

// Discover serial from the printer's MQTT TLS server cert. Bambu issues each
// printer a self-signed cert whose subject CN is the device serial. Works
// through any TCP-forwarding relay, unlike SSDP multicast.
function discoverSerial(targetIp, timeoutMs = 3000) {
  return new Promise((resolve) => {
    let done = false;
    let sock;
    const timer = setTimeout(() => finish(null), timeoutMs);
    function finish(val) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { sock && sock.destroy(); } catch {}
      resolve(val);
    }
    sock = tls.connect({
      host: targetIp,
      port: 8883,
      rejectUnauthorized: false,
    }, () => {
      const cert = sock.getPeerCertificate();
      finish((cert && cert.subject && cert.subject.CN) || null);
    });
    sock.on('error', () => finish(null));
  });
}

// Resolve the actual TCP endpoint for a printer's MQTT / FTPS connection.
// Defaults to the printer's IP and Bambu's stock ports, but can be redirected
// via per-printer overrides in lan-printers.json — used when the Mac→printer
// WiFi path is unreliable and we want to route through a wired LAN gateway
// (e.g. the PrintPi running socat / iptables DNAT). Example config:
//   { "name": "P1S-5", "ip": "192.0.2.21", "access_code": "${...}",
//     "host": "192.0.2.10", "mqttPort": 18831, "ftpsPort": 19901 }
function endpointFor(printer, kind) {
  const host = printer.host || printer.ip;
  if (kind === 'mqtt')   return { host, port: Number(printer.mqttPort)   || 8883 };
  if (kind === 'ftps')   return { host, port: Number(printer.ftpsPort)   || 990 };
  if (kind === 'camera') return { host, port: Number(printer.cameraPort) || 6000 };
  throw new Error(`endpointFor: unknown kind ${kind}`);
}

function connectMqtt(printer) {
  const { name, access_code, serial } = printer;
  if (!serial) {
    log(`${name}: no serial, skipping MQTT`);
    return null;
  }
  const ep = endpointFor(printer, 'mqtt');
  const url = `mqtts://${ep.host}:${ep.port}`;
  if (printer.host && printer.host !== printer.ip) {
    log(`${name}: MQTT routed via ${ep.host}:${ep.port} (printer ip=${printer.ip})`);
  }
  const client = mqtt.connect(url, {
    username: 'bblp',
    password: access_code,
    clientId: `printgeek-${Math.random().toString(16).slice(2, 10)}`,
    rejectUnauthorized: false,
    reconnectPeriod: 10000,
    connectTimeout: 8000,
  });

  const reportTopic = `device/${serial}/report`;
  client.on('connect', () => {
    log(`${name}: MQTT connected`);
    const cur = state.status[name] || {};
    const wasConnected = cur.connected === true;
    state.status[name] = { ...cur, connected: true };
    client.subscribe(reportTopic, { qos: 0 }, (err) => {
      if (err) log(`${name}: subscribe error:`, err.message);
      // Ask for a full push on connect
      const req = { pushing: { sequence_id: '0', command: 'pushall' } };
      client.publish(`device/${serial}/request`, JSON.stringify(req), { qos: 0 });
    });
    // Telemetry: announce the connection so capacity bookkeeping can flip the
    // printer back from offline. Emitted only on the offline→online edge so
    // we don't double-log the initial connect.
    if (!wasConnected) {
      events.emit('connection', {
        printerName: name,
        connected: true,
        gcodeState: cur.gcode_state || null,
      });
    }
  });

  client.on('message', (topic, payload) => {
    try {
      const msg = JSON.parse(payload.toString('utf8'));
      const p = msg.print || {};
      const cur = state.status[name] || {};
      const next = { ...cur, connected: true, last_report_ts: Date.now() };
      // State
      if (p.gcode_state) next.gcode_state = p.gcode_state;
      if (p.subtask_name !== undefined) next.subtask_name = p.subtask_name;
      if (p.gcode_file !== undefined) next.gcode_file = p.gcode_file;
      // Temps
      if (typeof p.nozzle_temper === 'number') next.nozzle_temp = p.nozzle_temper;
      if (typeof p.nozzle_target_temper === 'number') next.nozzle_target = p.nozzle_target_temper;
      if (typeof p.bed_temper === 'number') next.bed_temp = p.bed_temper;
      if (typeof p.bed_target_temper === 'number') {
        next.bed_target = p.bed_target_temper;
        if (p.bed_target_temper > 0 && p.bed_target_temper !== cur.last_bed_target) {
          next.last_bed_target = p.bed_target_temper;
          persistState();
        }
      }
      if (typeof p.chamber_temper === 'number') next.chamber_temp = p.chamber_temper;
      // Progress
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
      // Fans (Bambu sends strings like "100")
      const fanNum = (v) => (v == null ? null : Number(v));
      if (p.cooling_fan_speed !== undefined) next.cooling_fan = fanNum(p.cooling_fan_speed);
      if (p.big_fan1_speed !== undefined) next.aux_fan = fanNum(p.big_fan1_speed);
      if (p.big_fan2_speed !== undefined) next.chamber_fan = fanNum(p.big_fan2_speed);
      // Misc
      if (p.wifi_signal) next.wifi_signal = p.wifi_signal;
      if (p.nozzle_diameter) next.nozzle_diameter = p.nozzle_diameter;
      if (Array.isArray(p.hms)) next.hms = p.hms;
      if (p.ams) {
        // Deep-merge AMS updates: partial reports (e.g. humidity-only, or
        // a single tray change) must not wipe out previously-known trays.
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
            // append any extra new trays that weren't in prev
            for (let j = prevTrays.length; j < newTrays.length; j++) mergedTrays.push(newTrays[j]);
            return { ...u, ...nu, tray: mergedTrays };
          });
          for (let i = prevUnits.length; i < newUnits.length; i++) mergedUnits.push(newUnits[i]);
          mergedAms.ams = mergedUnits;
        }
        next.ams = mergedAms;
      }
      if (p.print_type) next.print_type = p.print_type;
      if (Array.isArray(p.lights_report)) {
        const cl = p.lights_report.find((l) => l && l.node === 'chamber_light');
        if (cl && cl.mode) next.chamber_light = cl.mode;
      }
      state.status[name] = next;

      // Detect transitions that other modules care about. We compare against
      // the previous snapshot BEFORE overwriting state.status[name] above.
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
    } catch (e) {
      // ignore malformed
    }
  });

  client.on('error', (e) => {
    log(`${name}: MQTT error:`, e.message);
  });
  client.on('close', () => {
    const cur = state.status[name] || {};
    if (cur.connected === false) return;
    state.status[name] = { ...cur, connected: false };
    // Mirror of the connect-side emit so telemetry can mark the printer
    // offline immediately. Without this, the last-known printing/idle
    // interval stays open forever and capacity numbers get inflated.
    events.emit('connection', { printerName: name, connected: false });
  });

  return client;
}

// Hard wall-clock timeout per upload attempt. Bambu's LAN-only-mode FTPS
// server is the bottleneck — measured at ~95 KB/s regardless of which
// radio path we use, which puts a typical 20 MB sliced 3MF around ~3.5
// min and a worst-case 50 MB file around ~9 min. 10 minutes is the
// firm ceiling we accept. After this watchdog fires, the print-queue
// rolls the job back to `pending` and retries on the next 60s sweep —
// no jobs are dropped, just delayed until upload eventually succeeds.
//
// If you raise this, also raise the Pi-side relay's FTP_TIMEOUT so both
// sides cap at the same point:
//   sudo sed -i 's/^FTP_TIMEOUT = .*/FTP_TIMEOUT = N/' /usr/local/bin/printpi-ftp-relay
//   sudo systemctl restart printpi-ftp-relay
const UPLOAD_TIMEOUT_MS = 600 * 1000;
// Pi-side HTTP→FTPS relay port. The relay listens here and performs the
// actual FTPS upload locally on the printer's subnet, sidestepping the
// FTP-PASV-through-proxy problem that breaks naive socat forwarding.
const FTP_RELAY_PORT = 8079;
// Pi-side camera relay port. PrintFarm holds one persistent TLS stream per
// printer's :6000 camera and exposes the latest JPEG over HTTP at
// /snapshot/<name>. Used instead of direct TLS-from-Mac when a printer has
// a `host` proxy configured. See scripts/printpi-camera-relay for the
// service source and scripts/install-camera-relay.sh for setup.
const CAMERA_RELAY_PORT = 8078;

// Upload a local file to a printer's FTPS root. When `host` differs from
// `ip` the printer is reachable only through a Pi-side proxy — direct FTPS
// fails because PASV embeds the printer's actual LAN IP, which we can't
// reach. POST the file body to the Pi's HTTP relay instead, which does the
// FTPS handshake from inside the printer subnet.
async function uploadFile(printer, localPath, remoteName) {
  if (printer.host && printer.host !== printer.ip) {
    return uploadFileViaRelay(printer, localPath, remoteName);
  }
  const client = new ftp.Client(30000);
  client.ftp.verbose = false;
  let watchdog;
  try {
    const watchdogP = new Promise((_, reject) => {
      watchdog = setTimeout(() => {
        try { client.close(); } catch {}
        reject(new Error(`FTPS upload to ${printer.name} timed out after ${UPLOAD_TIMEOUT_MS / 1000}s`));
      }, UPLOAD_TIMEOUT_MS);
    });
    const ep = endpointFor(printer, 'ftps');
    if (printer.host && printer.host !== printer.ip) {
      log(`${printer.name}: FTPS routed via ${ep.host}:${ep.port} (printer ip=${printer.ip})`);
    }
    await Promise.race([
      (async () => {
        await client.access({
          host: ep.host,
          port: ep.port,
          user: 'bblp',
          password: printer.access_code,
          secure: 'implicit',
          secureOptions: { rejectUnauthorized: false },
        });
        // Bambu FTPS root IS the SD card. The firmware won't let us create /cache/
        // (hence 553 on "cache/filename"), but it will accept an upload directly
        // to root. The printer also accepts nested paths that already exist on
        // the card. Safest is root-level upload, which Studio itself uses.
        await client.uploadFrom(localPath, remoteName);
      })(),
      watchdogP,
    ]);
    return remoteName;
  } finally {
    if (watchdog) clearTimeout(watchdog);
    client.close();
  }
}

// HTTP-relay upload path. POSTs the local file's bytes to a Python service
// running on the proxy host, which performs the FTPS upload locally. Used
// only when `printer.host` is set and differs from `printer.ip` — i.e. the
// printer is reachable only through a Pi-side proxy where naive socat
// can't bridge FTPS's data channel because PASV embeds the printer's
// (proxy-unreachable) LAN IP. The relay endpoint contract is documented
// in scripts/printpi-ftp-relay (the Python source); see that file for the
// query string and header conventions.
async function uploadFileViaRelay(printer, localPath, remoteName) {
  const fs = require('fs');
  const http = require('http');
  const stat = fs.statSync(localPath);
  const relayPort = Number(printer.uploadRelayPort) || FTP_RELAY_PORT;
  // The printer's ACTUAL FTPS port — what the relay will dial locally on
  // the printer subnet. Default 990 (Bambu standard). Distinct from
  // printer.ftpsPort which is the Mac-side proxy port we no longer use
  // for uploads.
  const printerFtpsPort = 990;
  const params = new URLSearchParams({
    ip: printer.ip,
    port: String(printerFtpsPort),
    user: 'bblp',
    filename: remoteName,
  });
  const path = `/upload?${params.toString()}`;
  log(`${printer.name}: HTTP-relay FTPS via ${printer.host}:${relayPort} (printer ip=${printer.ip}, ${stat.size} bytes)`);

  return new Promise((resolve, reject) => {
    let watchdog;
    const req = http.request({
      method: 'POST',
      hostname: printer.host,
      port: relayPort,
      path,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': stat.size,
        'X-Bambu-Access-Code': printer.access_code,
      },
      timeout: UPLOAD_TIMEOUT_MS,
    }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c.toString('utf8'); });
      res.on('end', () => {
        if (watchdog) clearTimeout(watchdog);
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(remoteName);
        } else {
          reject(new Error(`HTTP-relay FTPS to ${printer.name} returned ${res.statusCode}: ${body.slice(0, 300)}`));
        }
      });
    });
    req.on('error', (e) => {
      if (watchdog) clearTimeout(watchdog);
      reject(new Error(`HTTP-relay FTPS to ${printer.name} failed: ${e.message}`));
    });
    req.on('timeout', () => {
      try { req.destroy(); } catch {}
      reject(new Error(`HTTP-relay FTPS to ${printer.name} timed out after ${UPLOAD_TIMEOUT_MS / 1000}s`));
    });
    // Wall-clock guard duplicates `timeout`'s behavior so a stalled body
    // pump (rare) still bails out instead of hanging forever.
    watchdog = setTimeout(() => {
      try { req.destroy(); } catch {}
      reject(new Error(`HTTP-relay FTPS to ${printer.name} watchdog tripped at ${UPLOAD_TIMEOUT_MS / 1000}s`));
    }, UPLOAD_TIMEOUT_MS);
    fs.createReadStream(localPath).pipe(req);
  });
}

// Map UI-provided { unit, slot } objects into Bambu's tray-index array.
// Bambu numbers trays as AMS-index * 4 + slot (ams 0 slot 0 = 0, ams 1 slot 0 = 4).
function amsSlotsToMapping(slots) {
  if (!Array.isArray(slots) || slots.length === 0) return [255]; // external spool / no AMS
  return slots.map(s => {
    if (typeof s === 'number') return s;
    const unit = Number(s.unit || 0);
    const slot = Number(s.slot || 0);
    return unit * 4 + slot;
  });
}

// Bambu expects specific enum strings, not "auto"
function normalizeBedType(raw) {
  const v = (raw || '').toLowerCase();
  if (v.includes('super') || v.includes('cool')) return 'cool_plate';
  if (v.includes('engine')) return 'eng_plate';
  if (v.includes('hot')) return 'hot_plate';
  if (v.includes('textur')) return 'textured_plate';
  return 'auto_plate';
}

function sendPrintCommand(printer, remoteFileName, opts = {}) {
  return new Promise((resolve, reject) => {
    const client = state.clients[printer.name];
    if (!client || !client.connected) {
      return reject(new Error('MQTT not connected — cannot send print command'));
    }
    const {
      plate = 1,
      useAms = true,
      bedLevelling = true,
      timelapse = false,
      amsMapping,
      bedType,
    } = opts;

    const seq = String(Date.now() & 0xffffff);
    const subtaskName = remoteFileName.replace(/\.gcode\.3mf$/i, '').replace(/\.3mf$/i, '');

    const req = {
      print: {
        sequence_id: seq,
        command: 'project_file',
        param: `Metadata/plate_${plate}.gcode`,
        project_id: '0',
        profile_id: '0',
        task_id: '0',
        subtask_id: '0',
        subtask_name: subtaskName,
        file: '',
        url: `file:///mnt/sdcard/${remoteFileName}`,
        md5: '',
        timelapse,
        bed_type: normalizeBedType(bedType),
        bed_leveling: bedLevelling,
        flow_cali: false,
        vibration_cali: true,
        layer_inspect: false,
        ams_mapping: amsSlotsToMapping(amsMapping),
        use_ams: useAms,
      },
    };

    // Watch for the printer's reply to this sequence_id so we can surface
    // errors like "file not found", "busy", etc. instead of silent failure.
    const reportTopic = `device/${printer.serial}/report`;
    let settled = false;
    const replyHandler = (topic, payload) => {
      if (topic !== reportTopic || settled) return;
      try {
        const m = JSON.parse(payload.toString('utf8'));
        const body = m.print || {};
        if (body.sequence_id !== seq && body.command !== 'project_file') return;
        settled = true;
        client.removeListener('message', replyHandler);
        if (body.result === 'success' || body.msg === 0 || body.msg === undefined) {
          resolve({ ok: true, reply: body });
        } else {
          reject(new Error(`Printer rejected job: ${body.reason || body.msg || JSON.stringify(body)}`));
        }
      } catch {}
    };
    client.on('message', replyHandler);

    log(`${printer.name}: publishing project_file seq=${seq} file=${remoteFileName} plate=${plate} bed=${req.print.bed_type} ams_mapping=${JSON.stringify(req.print.ams_mapping)}`);
    client.publish(
      `device/${printer.serial}/request`,
      JSON.stringify(req),
      { qos: 0 },
      (err) => {
        if (err) {
          settled = true;
          client.removeListener('message', replyHandler);
          return reject(err);
        }
      }
    );

    // Bambu often doesn't send a direct reply; fall back to success after
    // a short grace period if no error came through.
    setTimeout(() => {
      if (settled) return;
      settled = true;
      client.removeListener('message', replyHandler);
      resolve({ ok: true, reply: null, note: 'no reply within 6s' });
    }, 6000);
  });
}

function getPrinters() {
  return state.printers.map((p) => {
    const s = state.status[p.name] || {};
    // Zero-fill numerics the UI expects so Math.round doesn't NaN
    return {
      name: p.name,
      ip: p.ip,
      model: p.model || 'P1S',
      serial: p.serial || null,
      type: 'lan',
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
      has_snapshot: !!s.connected,
      last_report_ts: s.last_report_ts || 0,
      chamber_light: s.chamber_light || null,
    };
  });
}

// Camera snapshot. P1S/P1P expose a custom TLS stream on :6000 that emits
// raw JPEG frames after an 80-byte auth handshake.
// snapshotCache holds three things per printer to keep dashboards healthy
// even when one printer's camera is wedged:
//   - {buf, ts}    : positive cache, valid for SNAPSHOT_TTL_MS
//   - {err, errTs} : negative cache, fast-fails for SNAPSHOT_FAIL_TTL_MS so
//                    a dead camera doesn't tie up the fetch path on each poll
//   - {inflight}   : pending Promise so concurrent requests share one socket
const snapshotCache = {};
const SNAPSHOT_TTL_MS = 3000;
const SNAPSHOT_FAIL_TTL_MS = 30000;
// Stale-fallback window: if the latest fetch fails but we have a successful
// frame within this many ms, getSnapshotOrStale serves it instead of throwing.
// Masks transient PrintPi-proxy / camera-port-busy errors so the dashboard
// keeps showing the last known frame instead of a 502.
const SNAPSHOT_STALE_MAX_MS = 120000;

// Pull a single JPEG from the P1-series camera stream. 80-byte auth header:
// magic(0x40) | len(0x3000) | 0 | 0 | "bblp"\0…(32) | access_code\0…(32).
// Each frame is then prefixed by a 16-byte header whose first u32 LE is the
// JPEG payload length.
function snapshotViaP1Stream(printer, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    let done = false;
    let sock;
    const timer = setTimeout(() => finish(new Error('p1 snapshot timeout'), null), timeoutMs);
    function finish(err, buf) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { sock && sock.destroy(); } catch {}
      if (err) reject(err); else resolve(buf);
    }
    const camEp = endpointFor(printer, 'camera');
    sock = tls.connect({
      host: camEp.host,
      port: camEp.port,
      rejectUnauthorized: false,
    }, () => {
      const auth = Buffer.alloc(80);
      auth.writeUInt32LE(0x40, 0);
      auth.writeUInt32LE(0x3000, 4);
      Buffer.from('bblp').copy(auth, 16);
      Buffer.from(String(printer.access_code || '')).copy(auth, 48);
      sock.write(auth);
    });
    let recv = Buffer.alloc(0);
    let expected = null;
    sock.on('data', (c) => {
      recv = Buffer.concat([recv, c]);
      if (expected === null && recv.length >= 16) {
        expected = recv.readUInt32LE(0);
        recv = recv.slice(16);
      }
      if (expected !== null && recv.length >= expected) {
        finish(null, recv.slice(0, expected));
      }
    });
    sock.on('error', (e) => finish(e, null));
    sock.on('end', () => finish(new Error('p1 stream closed before frame'), null));
  });
}

// Pull the latest JPEG from PrintFarm's camera relay. Used for any printer
// whose `host` is set (i.e. proxied through the Pi) — PrintFarm already
// holds a persistent TLS stream to the printer's :6000, so this is a plain
// HTTP GET with no TLS handshake from the Mac side. A 503 from the relay
// means the per-printer worker hasn't decoded its first frame yet (still
// connecting / wrong access_code on the Pi); treat as a normal failure
// and let the cache + stale-fallback handle the UI side.
function snapshotViaCameraRelay(printer, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const http = require('http');
    const relayPort = Number(printer.cameraRelayPort) || CAMERA_RELAY_PORT;
    const reqPath = `/snapshot/${encodeURIComponent(printer.name)}`;
    const req = http.request({
      method: 'GET',
      hostname: printer.host,
      port: relayPort,
      path: reqPath,
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (res.statusCode === 200) {
          resolve(Buffer.concat(chunks));
        } else {
          const body = Buffer.concat(chunks).toString('utf8').slice(0, 200);
          reject(new Error(`camera relay ${printer.host}:${relayPort} returned ${res.statusCode}: ${body}`));
        }
      });
    });
    req.on('error', (e) => reject(new Error(`camera relay ${printer.host}:${relayPort} failed: ${e.message}`)));
    req.on('timeout', () => {
      try { req.destroy(); } catch {}
      reject(new Error(`camera relay ${printer.host}:${relayPort} timeout after ${timeoutMs}ms`));
    });
    req.end();
  });
}

function getSnapshot(printer) {
  const entry = snapshotCache[printer.name] || (snapshotCache[printer.name] = {});
  const now = Date.now();
  if (entry.buf && now - entry.ts < SNAPSHOT_TTL_MS) {
    return Promise.resolve(entry.buf);
  }
  if (entry.err && now - entry.errTs < SNAPSHOT_FAIL_TTL_MS) {
    return Promise.reject(entry.err);
  }
  if (entry.inflight) return entry.inflight;
  // Printers with a `host` proxy go through PrintFarm's camera relay
  // (single persistent TLS stream per printer, served as plain HTTP).
  // Direct-LAN printers fall back to the per-request TLS path.
  const useRelay = printer.host && printer.host !== printer.ip;
  const fetcher = useRelay
    ? snapshotViaCameraRelay(printer)
    : snapshotViaP1Stream(printer);
  entry.inflight = fetcher.then((buf) => {
    entry.buf = buf;
    entry.ts = Date.now();
    entry.err = null;
    entry.errTs = 0;
    entry.inflight = null;
    return buf;
  }, (err) => {
    entry.err = err;
    entry.errTs = Date.now();
    entry.inflight = null;
    throw err;
  });
  return entry.inflight;
}

// Wrapper around getSnapshot that falls back to the last-good frame on
// failure. Returns { buf, stale, ageMs } so the HTTP layer can tag the
// response. Cloud-status snapshots delegate here too, so this is the single
// entry point for the dashboard's camera images.
async function getSnapshotOrStale(printer) {
  try {
    const buf = await getSnapshot(printer);
    return { buf, stale: false, ageMs: 0 };
  } catch (err) {
    const entry = snapshotCache[printer.name];
    if (entry && entry.buf && entry.ts) {
      const ageMs = Date.now() - entry.ts;
      if (ageMs < SNAPSHOT_STALE_MAX_MS) {
        return { buf: entry.buf, stale: true, ageMs };
      }
    }
    throw err;
  }
}

// Background snapshot pollers: keep one timer per printer so the cache stays
// warm even when no dashboard is open. First viewer after a quiet period
// gets an immediate fresh frame instead of triggering the first fetch.
// Cadence: 10s while the printer is actively printing (RUNNING/PAUSE/PREPARE),
// 30s otherwise. Polls are skipped while MQTT is disconnected since the
// camera path is unlikely to respond either.
const snapshotPollers = {};
const POLL_INTERVAL_ACTIVE_MS = 10000;
const POLL_INTERVAL_IDLE_MS = 30000;

function startSnapshotPoller(printer) {
  if (snapshotPollers[printer.name]) return;
  let timer = null;
  let stopped = false;
  const tick = () => {
    if (stopped) return;
    const s = state.status[printer.name] || {};
    const isActive = ['RUNNING', 'PAUSE', 'PREPARE'].includes(s.gcode_state);
    const interval = isActive ? POLL_INTERVAL_ACTIVE_MS : POLL_INTERVAL_IDLE_MS;
    if (s.connected) {
      // Errors are already cached by getSnapshot; nothing to log here.
      getSnapshot(printer).catch(() => {});
    }
    timer = setTimeout(tick, interval);
  };
  // Stagger first tick so all printers don't fire at once on boot.
  timer = setTimeout(tick, 5000 + Math.floor(Math.random() * 5000));
  snapshotPollers[printer.name] = {
    stop: () => { stopped = true; if (timer) clearTimeout(timer); },
  };
}

function stopAllSnapshotPollers() {
  for (const name of Object.keys(snapshotPollers)) {
    snapshotPollers[name].stop();
    delete snapshotPollers[name];
  }
}

// Nudge the printer to emit a full status report — used after commands so
// our cached state (and by extension the UI) reflects changes quickly.
function requestPushall(printer) {
  const client = state.clients[printer.name];
  if (!client || !client.connected) return;
  const req = { pushing: { sequence_id: String(Date.now() & 0xffffff), command: 'pushall' } };
  client.publish(`device/${printer.serial}/request`, JSON.stringify(req), { qos: 0 });
}

// Per-printer "operator stop sent at" timestamps. Bambu's gcode_state
// reports both real failures and user-initiated cancellations as 'FAILED'
// — we use this to distinguish: any FAILED arriving within
// STOP_CORRELATION_WINDOW_MS of a stop command we issued is a cancel.
const lastStopAtByPrinter = {};
const STOP_CORRELATION_WINDOW_MS = 15000;

function wasRecentlyStopped(printerName, withinMs = STOP_CORRELATION_WINDOW_MS) {
  const ts = lastStopAtByPrinter[printerName];
  if (!ts) return false;
  return Date.now() - ts < withinMs;
}

// Generic command passthrough — handles simple control verbs (pause/resume/stop)
// and AMS commands (ams_change_filament, unload_filament, ams_filament_setting, etc.).
// Any extra fields on `params` are forwarded verbatim as siblings of `command`
// inside the `print` object, which matches Bambu's LAN MQTT protocol.
function sendControlCommand(printer, cmd, params = {}) {
  return new Promise((resolve, reject) => {
    const client = state.clients[printer.name];
    if (!client || !client.connected) return reject(new Error('MQTT not connected'));
    if (!cmd || typeof cmd !== 'string') return reject(new Error('command required'));
    if (cmd === 'stop') lastStopAtByPrinter[printer.name] = Date.now();
    const seq = String(Date.now() & 0xffffff);
    const req = { print: { sequence_id: seq, command: cmd, param: '', ...params } };
    log(`${printer.name}: ${cmd} ${Object.keys(params).length ? JSON.stringify(params) : ''}`);
    client.publish(`device/${printer.serial}/request`, JSON.stringify(req), { qos: 0 },
      (err) => {
        if (err) return reject(err);
        // Ask for a fresh pushall shortly after so the UI sees the new state.
        setTimeout(() => requestPushall(printer), 800);
        setTimeout(() => requestPushall(printer), 2500);
        resolve({ ok: true });
      });
  });
}

// Chamber light toggle — uses Bambu's `system.ledctrl` command (different
// namespace from sendControlCommand's `print` envelope).
function sendLightCommand(printer, on) {
  return new Promise((resolve, reject) => {
    const client = state.clients[printer.name];
    if (!client || !client.connected) return reject(new Error('MQTT not connected'));
    const seq = String(Date.now() & 0xffffff);
    const req = {
      system: {
        sequence_id: seq,
        command: 'ledctrl',
        led_node: 'chamber_light',
        led_mode: on ? 'on' : 'off',
        led_on_time: 500,
        led_off_time: 500,
        loop_times: 0,
        interval_time: 0,
      },
    };
    log(`${printer.name}: chamber_light ${on ? 'on' : 'off'}`);
    client.publish(`device/${printer.serial}/request`, JSON.stringify(req), { qos: 0 },
      (err) => {
        if (err) return reject(err);
        // Optimistic local update so the UI flips immediately; a pushall
        // shortly after confirms the printer's actual state.
        const cur = state.status[printer.name] || {};
        state.status[printer.name] = { ...cur, chamber_light: on ? 'on' : 'off' };
        setTimeout(() => requestPushall(printer), 800);
        resolve({ ok: true });
      });
  });
}

function findPrinter(name) {
  return state.printers.find((p) => p.name === name);
}

// Used by bambu-cloud-status to inherit per-printer camera routing (host /
// cameraPort to the PrintPi proxy) when a cloud-bound printer matches a LAN
// config entry by serial. The MQTT path is broken post-rename but the camera
// proxy still works fine — we just need the fresh access_code from cloud.
function findBySerial(serial) {
  if (!serial) return null;
  return state.printers.find((p) => p.serial === serial);
}

// Replace a printer's access_code in-memory and bounce its MQTT client so
// the next connection authenticates with the new password. Called from
// bambu-cloud-status once the cloud bind response arrives — the access
// codes in lan-printers.json (resolved from BAMBU_ACCESS_CODE_* env vars)
// rotate whenever a printer is rebound to the cloud account, and the
// cloud bind response is the only place the fresh value is exposed.
// Affects MQTT (control plane) and FTPS (file upload) on subsequent calls.
function updateAccessCode(serial, newCode) {
  if (!serial || !newCode) return false;
  const printer = state.printers.find((p) => p.serial === serial);
  if (!printer) return false;
  if (printer.access_code === newCode) return false;
  log(`${printer.name}: access_code refreshed from cloud bind`);
  printer.access_code = newCode;
  const old = state.clients[printer.name];
  if (old) {
    try { old.end(true); } catch {}
  }
  if (printer.serial) state.clients[printer.name] = connectMqtt(printer);
  return true;
}

async function initialize() {
  state.printers = loadConfig();
  if (state.printers.length === 0) return;
  log(`loaded ${state.printers.length} LAN printer(s)`);
  // Seed last_bed_target from disk so the build-plate badge survives a
  // restart instead of vanishing until the next print warms the bed.
  const persisted = loadPersistedState();
  for (const p of state.printers) {
    const e = persisted[p.name];
    if (e && typeof e.last_bed_target === 'number' && e.last_bed_target > 0) {
      state.status[p.name] = { ...(state.status[p.name] || {}), last_bed_target: e.last_bed_target };
    }
  }
  for (const p of state.printers) {
    if (!p.serial) {
      log(`${p.name}: discovering serial via TLS cert...`);
      const s = await discoverSerial(p.ip, 3000).catch(() => null);
      if (s) {
        p.serial = s;
        saveConfig();
        log(`${p.name}: discovered serial ${s}`);
      } else {
        log(`${p.name}: serial discovery failed — set "serial" in lan-printers.json manually`);
      }
    }
    if (p.serial) state.clients[p.name] = connectMqtt(p);
    startSnapshotPoller(p);
  }
}

async function shutdown() {
  stopAllSnapshotPollers();
  for (const name of Object.keys(state.clients)) {
    try { state.clients[name].end(true); } catch {}
  }
}

// Normalize a Bambu subtask_name the same way sendPrintCommand does, so
// callers (print-job-tracker) can register jobs by filename and still match
// the string the printer actually reports back on MQTT.
function subtaskNameForFile(fileName) {
  if (!fileName) return '';
  return String(fileName).replace(/\.gcode\.3mf$/i, '').replace(/\.3mf$/i, '');
}

module.exports = {
  initialize,
  shutdown,
  getPrinters,
  findPrinter,
  findBySerial,
  updateAccessCode,
  uploadFile,
  sendPrintCommand,
  sendControlCommand,
  sendLightCommand,
  wasRecentlyStopped,
  discoverSerial,
  getSnapshot,
  getSnapshotOrStale,
  events,
  subtaskNameForFile,
};

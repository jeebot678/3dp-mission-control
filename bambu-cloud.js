'use strict';
// bambu-cloud.js — Bambu Cloud print submission client.
//
// Why this exists: LAN FTPS to Bambu printers caps around 95 KB/s. Bambu's
// own cloud upload runs ~50x faster (verified: 5MB in 1.16s vs 56s on FTPS),
// so for cloud-mode printers we route through api.bambulab.com + S3 +
// mqtts://us.mqtt.bambulab.com:8883 instead of the slow LAN path.
//
// Reverse-engineered from libbambu_networking.dylib + live API probes
// 2026-05-08. Pinned to api version this date; if Bambu changes shapes
// we'll see 4xx responses with field-name hints from their validator.

const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const crypto = require('crypto');
const { URL } = require('url');
const mqtt = require('mqtt');

const TOKEN_FILE = path.join(process.env.PRINTGEEK_DATA_DIR || path.join(__dirname, 'data'), 'bambu-cloud-tokens.json');
const API_HOST = 'api.bambulab.com';
const MQTT_HOST = 'us.mqtt.bambulab.com';
const MQTT_PORT = 8883;
const USER_AGENT = 'bambu_network_agent/01.09.05.01';
const UPLOAD_TIMEOUT_MS = 600 * 1000; // wall-clock cap, mirrors lan-printer.js

let cachedToken = null;       // { accessToken, refreshToken, expiresAt, userId }

function log(line) { console.log(`[bambu-cloud] ${line}`); }

// --- Token management -----------------------------------------------------

function loadTokenFile() {
  if (!fs.existsSync(TOKEN_FILE)) return null;
  try { return JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8')); } catch { return null; }
}
function saveTokenFile(obj) {
  fs.writeFileSync(TOKEN_FILE, JSON.stringify(obj, null, 2));
  try { fs.chmodSync(TOKEN_FILE, 0o600); } catch {}
}

async function ensureToken() {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken;
  const f = loadTokenFile();
  if (!f) throw new Error('No Bambu cloud token saved. Run a one-time login first.');
  // We don't have expiresAt stamped yet on the existing file (initial-probe
  // shape) — derive from expiresIn if present, else assume 30 days remaining.
  const userId = f.userId || await fetchUserId(f.accessToken);
  const expiresAt = f.expiresAt || (Date.now() + (f.expiresIn || 30 * 86400) * 1000);
  cachedToken = { accessToken: f.accessToken, refreshToken: f.refreshToken, expiresAt, userId };
  if (!f.userId || !f.expiresAt) {
    saveTokenFile({ ...f, userId, expiresAt });
  }
  return cachedToken;
}

function apiRequest({ method = 'GET', path, accessToken, body, query }) {
  return new Promise((resolve, reject) => {
    let urlPath = path;
    if (query) {
      const qs = new URLSearchParams(query).toString();
      urlPath += (urlPath.includes('?') ? '&' : '?') + qs;
    }
    const headers = {
      'User-Agent': USER_AGENT,
    };
    if (accessToken) headers['Authorization'] = `Bearer ${accessToken}`;
    let payload = null;
    if (body !== undefined) {
      payload = typeof body === 'string' ? body : JSON.stringify(body);
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = https.request({ host: API_HOST, method, path: urlPath, headers }, (res) => {
      let chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve({ statusCode: res.statusCode, body: parsed });
        } else {
          const err = new Error(`Bambu API ${method} ${urlPath} -> ${res.statusCode}: ${typeof parsed === 'string' ? parsed.slice(0,300) : JSON.stringify(parsed).slice(0,300)}`);
          err.statusCode = res.statusCode;
          err.body = parsed;
          reject(err);
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(30_000, () => { req.destroy(new Error('API request timeout')); });
    if (payload) req.write(payload);
    req.end();
  });
}

async function fetchUserId(accessToken) {
  const r = await apiRequest({ path: '/v1/user-service/my/profile', accessToken });
  return String(r.body.uid);
}

// --- Upload to S3 ---------------------------------------------------------

function md5OfFile(filePath) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('md5');
    fs.createReadStream(filePath).on('data', d => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

function s3PutFile(presignedUrl, filePath) {
  return new Promise((resolve, reject) => {
    const u = new URL(presignedUrl);
    const size = fs.statSync(filePath).size;
    const t0 = Date.now();
    const opts = {
      host: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      method: 'PUT',
      path: u.pathname + u.search,
      headers: { 'Content-Length': size },
    };
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(opts, (res) => {
      let body = '';
      res.on('data', (c) => body += c.toString('utf8'));
      res.on('end', () => {
        const ms = Date.now() - t0;
        if (res.statusCode === 200) resolve({ ms, bytes: size });
        else reject(new Error(`S3 PUT ${res.statusCode}: ${body.slice(0,300)}`));
      });
    });
    req.on('error', reject);
    const watchdog = setTimeout(() => req.destroy(new Error(`S3 upload watchdog tripped at ${UPLOAD_TIMEOUT_MS/1000}s`)), UPLOAD_TIMEOUT_MS);
    fs.createReadStream(filePath).on('end', () => clearTimeout(watchdog)).pipe(req);
  });
}

// Create a project (cloud-side container for the upload), PUT file to its
// presigned URL, notify completion. Returns { projectId, profileId,
// downloadUrl, md5 }. The Studio path; mirrors what BambuStudio does on
// "Send to printer (cloud)".
async function uploadToCloud(token, filePath, displayName) {
  const fileSize = fs.statSync(filePath).size;
  const md5 = await md5OfFile(filePath);

  // 1. Create project
  const createResp = await apiRequest({
    method: 'POST',
    path: '/v1/iot-service/api/user/project',
    accessToken: token.accessToken,
    body: { name: displayName, content: '{}' },
  });
  const projectId = createResp.body.project_id;
  const modelId = createResp.body.model_id;
  const profileId = createResp.body.profile_id;
  const uploadUrl = createResp.body.upload_url;
  const uploadTicket = createResp.body.upload_ticket;
  log(`project created id=${projectId} profile=${profileId} model=${modelId}`);

  // 2. PUT file to upload_url
  log(`uploading ${(fileSize/1024/1024).toFixed(2)} MB to S3...`);
  const upRes = await s3PutFile(uploadUrl, filePath);
  log(`S3 PUT done in ${upRes.ms}ms (${(fileSize / upRes.ms * 1000 / 1024 / 1024).toFixed(1)} MB/s)`);

  // 3. Notify upload completion
  await apiRequest({
    method: 'PUT',
    path: '/v1/iot-service/api/user/notification',
    accessToken: token.accessToken,
    query: { action: 'upload', ticket: uploadTicket },
    body: {
      upload: {
        ticket: uploadTicket,
        status: 'success',
        md5,
        size: fileSize,
        origin_file_name: path.basename(filePath),
      },
    },
  });
  log(`upload notification accepted`);

  return { projectId, profileId, modelId, md5, fileSize, uploadUrl };
}

// --- MQTT --------------------------------------------------------------

function connectCloudMqtt(token) {
  return new Promise((resolve, reject) => {
    const url = `mqtts://${MQTT_HOST}:${MQTT_PORT}`;
    const client = mqtt.connect(url, {
      username: `u_${token.userId}`,
      password: token.accessToken,
      clientId: `bambu-cloud-${Date.now()}-${Math.random().toString(36).slice(2,8)}`,
      connectTimeout: 15_000,
      reconnectPeriod: 0,
      rejectUnauthorized: true,
      protocolVersion: 4,
    });
    const t = setTimeout(() => { client.end(true); reject(new Error('Cloud MQTT connect timeout')); }, 20_000);
    client.once('connect', () => { clearTimeout(t); resolve(client); });
    client.once('error', (e) => { clearTimeout(t); reject(e); });
  });
}

function amsSlotsToMapping(slots) {
  if (!Array.isArray(slots) || slots.length === 0) return [255];
  return slots.map(s => {
    if (typeof s === 'number') return s;
    const unit = Number(s.unit || 0);
    const slot = Number(s.slot || 0);
    return unit * 4 + slot;
  });
}

function normalizeBedType(raw) {
  const v = (raw || '').toLowerCase();
  if (v.includes('super') || v.includes('cool')) return 'cool_plate';
  if (v.includes('engine')) return 'eng_plate';
  if (v.includes('hot')) return 'hot_plate';
  if (v.includes('textur')) return 'textured_plate';
  return 'auto_plate';
}

// Send the project_file MQTT command to a cloud-bound printer. opts:
//   plate       — plate number to print (default 1)
//   useAms      — boolean
//   bedLevelling, timelapse, flowCali, vibrationCali, layerInspect — booleans
//   amsMapping  — array of {unit,slot} per project filament index
//   bedType     — 'supertak', 'cool', 'textured', etc.
//   subtaskName — display name shown on printer
async function publishProjectFile(client, serial, userId, upload, opts) {
  const seq = String(Date.now() & 0xffffff);
  const plate = opts.plate || 1;
  const subtaskName = opts.subtaskName || `cloud-print-${plate}`;
  const req = {
    print: {
      sequence_id: seq,
      command: 'project_file',
      param: `Metadata/plate_${plate}.gcode`,
      project_id: String(upload.projectId),
      profile_id: String(upload.profileId),
      task_id: '0',
      subtask_id: '0',
      subtask_name: subtaskName,
      file: '',
      // The S3 upload_url is PUT-only and 60s-validity, so the printer can't
      // use it. Cloud-mode printers resolve the file via project_id +
      // profile_id against Bambu's API using their own bound credentials.
      url: '',
      md5: upload.md5,
      timelapse: !!opts.timelapse,
      bed_type: normalizeBedType(opts.bedType),
      bed_levelling: opts.bedLevelling !== false,
      flow_cali: !!opts.flowCali,
      vibration_cali: opts.vibrationCali !== false,
      layer_inspect: !!opts.layerInspect,
      ams_mapping: amsSlotsToMapping(opts.amsMapping),
      use_ams: opts.useAms !== false,
    },
    // user/-topic delivery: broker routes by dev_id to the target printer.
    dev_id: serial,
    user_id: String(userId),
  };

  return new Promise((resolve, reject) => {
    // Cloud-mode prints route through the per-user request topic, not the
    // per-device topic (which is LAN-only). The cloud broker resolves the
    // target printer from the project's bound device.
    const reportTopic = `device/${serial}/report`;
    const userRequestTopic = `user/u_${userId}/request`;
    const deviceRequestTopic = `device/${serial}/request`;
    const requestTopic = userRequestTopic;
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
          reject(new Error(`Printer rejected: ${body.reason || body.msg || JSON.stringify(body)}`));
        }
      } catch {}
    };

    client.subscribe(reportTopic, { qos: 0 }, (err) => {
      if (err) return reject(err);
      client.on('message', replyHandler);
      log(`publishing project_file seq=${seq} serial=${serial} plate=${plate} bed=${req.print.bed_type} ams_mapping=${JSON.stringify(req.print.ams_mapping)}`);
      log(`payload preview: ${JSON.stringify(req).slice(0, 600)}...`);
      client.publish(requestTopic, JSON.stringify(req), { qos: 0 }, (e) => {
        if (e) { settled = true; client.removeListener('message', replyHandler); reject(e); }
      });
    });
    setTimeout(() => {
      if (settled) return;
      settled = true;
      client.removeListener('message', replyHandler);
      resolve({ ok: true, reply: null, note: 'no reply within 8s — assumed accepted' });
    }, 8_000);
  });
}

// Public entry. printer is a {serial, name} from data/lan-printers.json.
async function submitPrint(printer, localPath, opts = {}) {
  const t0 = Date.now();
  const token = await ensureToken();
  const displayName = opts.subtaskName || path.basename(localPath, '.gcode.3mf');
  log(`submitPrint ${printer.name} (serial=${printer.serial}) ← ${path.basename(localPath)} plate=${opts.plate}`);

  const upload = await uploadToCloud(token, localPath, displayName);

  log(`connecting to cloud MQTT...`);
  const client = await connectCloudMqtt(token);
  log(`connected; publishing project_file`);
  try {
    const res = await publishProjectFile(client, printer.serial, token.userId, upload, opts);
    const ms = Date.now() - t0;
    log(`done in ${ms}ms — ${JSON.stringify(res).slice(0,200)}`);
    return { success: true, ms, upload, mqttReply: res };
  } finally {
    client.end(true);
  }
}

module.exports = {
  ensureToken,
  uploadToCloud,
  submitPrint,
  // exposed for tests / debug
  apiRequest,
  connectCloudMqtt,
  publishProjectFile,
};

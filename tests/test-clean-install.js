'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');

test('fresh installation starts empty and supports owner sign-in', {timeout: 20000}, async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mission-control-clean-'));
  process.env.PRINTGEEK_DATA_DIR = dataDir;
  const db = require('../db').getDb();
  assert.equal(db.prepare('SELECT count(*) AS n FROM products').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM order_ledger').get().n, 0);
  assert.equal(db.pragma('integrity_check', {simple: true}), 'ok');
  const password = 'Only-a-test-password-123!';
  require('../auth').createUserWithPassword({username: 'testowner', password, displayName: 'Test Owner', roles: ['root']});
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {...process.env, PORT: '0', PUBLIC_BASE_URL: '', HOST: '127.0.0.1', MC_ENABLE_BACKGROUND_WORKERS: '0'},
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const ready = new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => {
      output += chunk.toString();
      const match = output.match(/Mission Control started: (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) resolve(match[1]);
    });
    child.stderr.on('data', chunk => { output += chunk.toString(); });
    child.on('error', reject);
    child.on('exit', code => reject(new Error(`Server exited before readiness (${code}): ${output}`)));
  });
  try {
    const base = await ready;
    assert.equal((await fetch(base + '/api/health')).status, 200);
    assert.equal((await fetch(base + '/', {redirect: 'manual'})).status, 302);
    const login = await fetch(base + '/api/auth/login', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({username: 'testowner', password}),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const state = await (await fetch(base + '/api/state', {headers: {cookie}})).json();
    assert.equal(Object.values(state.orders).flat().length, 0);
    assert.equal((await fetch(base + '/', {headers: {cookie}})).status, 200);
    const statsResponse = await fetch(base + '/api/catalog/stats', {headers: {cookie}});
    const stats = await statsResponse.json();
    assert.equal(statsResponse.status, 200, JSON.stringify(stats));
    assert.equal(stats.counts.products, 0);
    assert.equal(stats.counts.parts, 0);
    for (const route of ['/api/stats/overview?window=day', '/api/stats/heatmap?window=30d', '/api/todos', '/api/analytics/summary', '/api/lan-printers']) {
      const response = await fetch(base + route, {headers: {cookie}});
      assert.equal(response.status, 200, route + ': ' + (await response.text()).slice(0, 300));
    }
    assert.match(output, /Background workers are disabled/);
  } finally {
    child.kill('SIGTERM');
    await new Promise(resolve => child.exitCode !== null ? resolve() : child.once('exit', resolve));
    db.close();
    require('../users-db').getDb().close();
    fs.rmSync(dataDir, {recursive: true, force: true});
  }
});

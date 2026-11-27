#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const dataDir = process.env.PRINTGEEK_DATA_DIR || path.join(root, 'data');
fs.mkdirSync(dataDir, {recursive: true, mode: 0o700});
const defaults = {
  'state.json': {orders: {etsy: [], ebay: [], medusa: [], tiktok: []}, inventory: [], lastSync: {orders: null, inventory: null}},
  'config.json': {packageSizes: [{id: 'suggested', label: 'Suggested', dimensions: null}], pirateship: {url: 'https://ship.pirateship.com/ship', profile: 'mission-control'}},
  'lan-printers.json': [],
  'tokens.json': JSON.parse(fs.readFileSync(path.join(root, 'config', 'tokens.example.json'), 'utf8')),
};
for (const [name, content] of Object.entries(defaults)) {
  const target = path.join(dataDir, name);
  if (!fs.existsSync(target)) {
    fs.writeFileSync(target, JSON.stringify(content, null, 2) + '\n', {mode: 0o600});
    console.log(`Created empty ${name}`);
  }
}
const envPath = path.join(root, '.env');
if (!fs.existsSync(envPath)) fs.copyFileSync(path.join(root, '.env.example'), envPath);
require('../db').getDb();
require('../users-db').getDb();
console.log('Setup complete. Run npm run create-user -- owner --role root --name "Your Name", then npm start.');

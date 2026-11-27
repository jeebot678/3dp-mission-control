#!/usr/bin/env node
/**
 * Create or update a Mission Control user.
 *
 * Usage:
 *   node scripts/create-user.js <username> [--role root|cofounder|collab|builder] [--name "Display Name"]
 *   node scripts/create-user.js <username> --reset-password
 *   node scripts/create-user.js --list
 *
 * Flags:
 *   --role <r>         Role to assign. Repeatable. Defaults to none if omitted.
 *                      'root' is only legal if no root user exists yet.
 *   --name "Display"   Human-friendly name shown in the UI.
 *   --reset-password   Prompt for a new password on an existing user.
 *   --deactivate       Set is_active = 0 (keeps rows; blocks login).
 *   --activate         Set is_active = 1.
 *   --list             Print all users and exit.
 *
 * Password is read interactively with stdin echo off.
 * Must be run with write access to the users.db — same user/perms as the server.
 */

const path = require('path');
const readline = require('readline');

// Load from repo root regardless of how this is invoked.
process.chdir(path.join(__dirname, '..'));
const usersDb = require('../users-db');
const auth = require('../auth');

function parseArgs(argv) {
  const out = { positionals: [], roles: [], name: null, email: null,
                resetPassword: false, deactivate: false, activate: false, list: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--role') out.roles.push(argv[++i]);
    else if (a === '--name') out.name = argv[++i];
    else if (a === '--email') out.email = argv[++i];
    else if (a === '--reset-password') out.resetPassword = true;
    else if (a === '--deactivate') out.deactivate = true;
    else if (a === '--activate') out.activate = true;
    else if (a === '--list') out.list = true;
    else if (a === '-h' || a === '--help') { printHelp(); process.exit(0); }
    else out.positionals.push(a);
  }
  return out;
}

function printHelp() {
  console.log(`
Usage:
  node scripts/create-user.js <username> [--role <r> ...] [--name "Display"] [--email addr@host]
  node scripts/create-user.js <username> --email addr@host
  node scripts/create-user.js <username> --reset-password
  node scripts/create-user.js <username> --deactivate | --activate
  node scripts/create-user.js --list

Roles: ${auth.ALL_ROLES.join(', ')}   (root only if none exists yet)
`.trim());
}

// Control character codes we handle in raw-mode password entry.
const CTRL_C = '';
const BACKSPACE = ''; // DEL on macOS/Linux terminals
const ASCII_BS = '\b';      // ctrl-H; some terminals

// Persistent readline for non-TTY (piped) input. Buffers lines so that if
// multiple newlines arrive before the next prompt is set up (common when
// stdin is a file/pipe), none are dropped.
let _nonTtyRl = null;
const _pendingLines = [];
const _pendingResolvers = [];
function initNonTtyReader() {
  if (_nonTtyRl) return;
  _nonTtyRl = readline.createInterface({ input: process.stdin, terminal: false });
  _nonTtyRl.on('line', (line) => {
    if (_pendingResolvers.length) _pendingResolvers.shift()(line);
    else _pendingLines.push(line);
  });
}
function readNonTtyLine() {
  initNonTtyReader();
  return new Promise((resolve) => {
    if (_pendingLines.length) resolve(_pendingLines.shift());
    else _pendingResolvers.push(resolve);
  });
}

// Prompt for a password with echo disabled. Falls back to plain readline if
// stdin isn't a TTY (e.g. piped in from a file) so CI / automation works.
function promptPassword(prompt) {
  return new Promise((resolve) => {
    process.stdout.write(prompt);
    if (!process.stdin.isTTY) {
      readNonTtyLine().then(resolve);
      return;
    }
    const stdin = process.stdin;
    stdin.resume();
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    let buf = '';
    const onData = (ch) => {
      if (ch === '\n' || ch === '\r') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener('data', onData);
        process.stdout.write('\n');
        resolve(buf);
      } else if (ch === CTRL_C) {
        process.stdout.write('\n');
        process.exit(130);
      } else if (ch === BACKSPACE || ch === ASCII_BS) {
        buf = buf.slice(0, -1);
      } else {
        buf += ch;
      }
    };
    stdin.on('data', onData);
  });
}

async function promptNewPassword() {
  for (;;) {
    const a = await promptPassword('New password: ');
    if (a.length < 8) { console.log('Password must be at least 8 characters.'); continue; }
    const b = await promptPassword('Confirm password: ');
    if (a !== b) { console.log('Passwords did not match. Try again.'); continue; }
    return a;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.list) {
    const users = usersDb.listUsers();
    if (!users.length) { console.log('(no users)'); return; }
    for (const u of users) {
      const active = u.is_active ? '' : ' [inactive]';
      const last = u.last_login_at ? new Date(u.last_login_at).toISOString() : 'never';
      const email = u.email || '-';
      console.log(`#${u.id}  ${u.username}${active}  roles=${u.roles.join(',') || '-'}  email=${email}  last_login=${last}`);
    }
    return;
  }

  const username = args.positionals[0];
  if (!username) { printHelp(); process.exit(1); }

  const normalized = auth.normalizeUsername(username);
  try { auth.validateUsername(normalized); }
  catch (e) { console.error('Error: ' + e.message); process.exit(1); }

  const existing = usersDb.getUserByUsername(normalized);

  if (args.deactivate || args.activate) {
    if (!existing) { console.error(`No such user: ${normalized}`); process.exit(1); }
    usersDb.setActive(existing.id, args.activate);
    if (args.deactivate) usersDb.deleteSessionsForUser(existing.id);
    console.log(`User ${normalized} ${args.deactivate ? 'deactivated' : 'activated'}.`);
    return;
  }

  if (args.resetPassword) {
    if (!existing) { console.error(`No such user: ${normalized}`); process.exit(1); }
    const pw = await promptNewPassword();
    auth.resetUserPassword(existing.id, pw);
    console.log(`Password reset for ${normalized}. All existing sessions revoked.`);
    return;
  }

  // Update-only path: if the user exists and we got --email (and no other
  // create-mode flags), just update the email and exit. Lets operators set
  // an email on an existing user without touching the password.
  if (existing && args.email !== null && args.roles.length === 0 && args.name === null) {
    const clean = auth.normalizeEmail(args.email);
    if (clean) auth.validateEmail(clean);
    usersDb.updateEmail(existing.id, clean);
    console.log(`Email ${clean ? 'set to ' + clean : 'cleared'} for ${normalized}.`);
    return;
  }

  if (existing) {
    console.error(`User ${normalized} already exists. Use --reset-password, --email, --deactivate, or --activate.`);
    process.exit(1);
  }

  const wantsRoot = args.roles.includes('root');
  if (wantsRoot && usersDb.rootExists()) {
    console.error('A root user already exists. root is not re-assignable.');
    process.exit(1);
  }
  const cleanRoles = auth.sanitizeRoles(args.roles, { allowRoot: !usersDb.rootExists() });
  if (cleanRoles.length !== args.roles.length) {
    const dropped = args.roles.filter(r => !cleanRoles.includes(r));
    console.error(`Ignoring unknown/disallowed roles: ${dropped.join(', ')}`);
  }

  const pw = await promptNewPassword();
  const id = auth.createUserWithPassword({
    username: normalized,
    password: pw,
    displayName: args.name,
    email: args.email,
    roles: cleanRoles,
  });
  console.log(`Created user #${id} ${normalized} with roles: ${cleanRoles.join(',') || '-'}`);
}

main()
  .then(() => { if (_nonTtyRl) _nonTtyRl.close(); })
  .catch((e) => { console.error('Error: ' + e.message); process.exit(1); });

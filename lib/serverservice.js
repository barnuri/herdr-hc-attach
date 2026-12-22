'use strict';
// herdr-server as a WinSW service: runs `herdr.exe [--session S] server` as the installing user.
const fs = require('fs');
const path = require('path');
const ws = require('./winservice');

const SERVER_SERVICE_NAME = ws.DEPENDENCY_SERVICE;
const SERVER_COMMANDS = ['install', 'uninstall', 'status'];

function parseServerArgs(argv, env = {}) {
  const opts = { command: null, dryRun: false, elevate: false, disabled: false, force: false, errors: [], name: env.HERDR_SERVER_SERVICE_NAME || SERVER_SERVICE_NAME, session: null, herdr: env.HERDR_BIN_PATH || null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    const flag = arg.startsWith('--') && eq > 0 ? arg.slice(0, eq) : arg;
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--elevate') opts.elevate = true;
    else if (arg === '--disabled') opts.disabled = true;
    else if (arg === '--force') opts.force = true;
    else if (['--name', '--session', '--herdr'].includes(flag)) {
      const value = eq > 0 ? arg.slice(eq + 1) : argv[(i += 1)];
      if (!value) opts.errors.push(`${flag} needs a value`);
      else opts[flag.slice(2)] = value;
    } else if (arg.startsWith('--')) opts.errors.push(`unknown option ${arg}`);
    else if (!opts.command && SERVER_COMMANDS.includes(arg)) opts.command = arg;
    else opts.errors.push(`unknown argument ${arg}`);
  }
  if (!opts.command && !opts.errors.length) opts.errors.push(`missing command (${SERVER_COMMANDS.join('|')})`);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(opts.name)) opts.errors.push(`invalid service name ${opts.name}`);
  if (opts.session !== null && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(opts.session)) opts.errors.push(`invalid session ${opts.session}`);
  return opts;
}

// Newest standalone release under ~/.herdr, else herdr.exe on PATH.
function resolveHerdrExe({ env, fsImpl = fs, pathImpl = path }) {
  const isFile = (p) => { try { return fsImpl.statSync(p).isFile(); } catch { return false; } };
  const home = env.USERPROFILE || env.HOME;
  if (home) {
    const rel = pathImpl.join(home, '.herdr', 'packages', 'standalone', 'releases');
    let names = [];
    try { names = fsImpl.readdirSync(rel).sort().reverse(); } catch {}
    for (const n of names) { const c = pathImpl.join(rel, n, 'herdr.exe'); if (isFile(c)) return c; }
  }
  for (const dir of (env.PATH || '').split(pathImpl.delimiter).filter(Boolean)) {
    const c = pathImpl.join(dir, 'herdr.exe');
    if (isFile(c)) return c;
  }
  return null;
}

function serverArgs(session) {
  return [...(session ? ['--session', session] : []), 'server'];
}

function buildServerXml({ herdrPath, session, logDir, env, name = SERVER_SERVICE_NAME, disabled = false }) {
  const x = ws.xmlEscape;
  const lines = ['<service>'];
  const add = (l) => lines.push(`  ${l}`);
  add(`<id>${x(name)}</id>`);
  add(`<name>herdr server${session ? ` (${x(session)})` : ''}</name>`);
  add('<description>Headless herdr server (herdr server)</description>');
  add(`<executable>${x(herdrPath)}</executable>`);
  add(`<arguments>${serverArgs(session).map(x).join(' ')}</arguments>`);
  add(`<startmode>${disabled ? 'Disabled' : 'Automatic'}</startmode>`);
  add('<stoptimeout>15 sec</stoptimeout>');
  for (const [k, v] of Object.entries(env)) add(`<env name="${x(k)}" value="${x(v)}"/>`);
  for (let i = 0; i < 3; i += 1) add('<onfailure action="restart" delay="10 sec"/>');
  add('<onfailure action="restart" delay="60 sec"/>');
  add('<resetfailure>1 hour</resetfailure>');
  add(`<logpath>${x(logDir)}</logpath>`);
  add('<log mode="roll-by-size">');
  add('  <sizeThreshold>10240</sizeThreshold>');
  add('  <keepFiles>8</keepFiles>');
  add('</log>');
  lines.push('</service>');
  return `${lines.join('\n')}\n`;
}

function buildServerEnv(env) {
  const out = {};
  for (const k of ['PATH', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA']) if (env[k]) out[k] = env[k];
  if (!out.HOME && env.USERPROFILE) out.HOME = env.USERPROFILE;
  return out;
}

// Live panes block an enabled install: a second server would fight the running one for the socket.
function planServerActions(command, { installed, disabled, livePanes, force }) {
  if (command === 'install') {
    const off = disabled || (livePanes > 0 && !force);
    return [
      { type: 'write-files', disabled: off },
      ...(installed ? [{ type: 'wrapper', arg: 'stop', ignoreFail: true }, { type: 'wrapper', arg: 'uninstall', ignoreFail: true }] : []),
      { type: 'wrapper', arg: 'install' },
      { type: 'set-account' },
      ...(off ? [] : [{ type: 'wrapper', arg: 'start' }]),
    ];
  }
  if (command === 'uninstall') return installed ? [{ type: 'wrapper', arg: 'stop', ignoreFail: true }, { type: 'wrapper', arg: 'uninstall' }] : [];
  return [];
}

function countPanes(json) {
  try { return JSON.parse(json).result.panes.length; } catch { return 0; }
}

module.exports = { SERVER_SERVICE_NAME, SERVER_COMMANDS, parseServerArgs, resolveHerdrExe, serverArgs, buildServerXml, buildServerEnv, planServerActions, countPanes };

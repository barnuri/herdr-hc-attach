'use strict';

const fs = require('fs');
const path = require('path');

const SERVICE_NAME = 'herdr-hc-attach-sync';
const DEPENDENCY_SERVICE = 'herdr-server';
const WINSW_VERSION = '2.12.0';
const WINSW_URL = `https://github.com/winsw/winsw/releases/download/v${WINSW_VERSION}/WinSW-x64.exe`;
const WINSW_SHA256 = '05b82d46ad331cc16bdc00de5c6332c1ef818df8ceefcd49c726553209b3a0da';
const COMMANDS = ['install', 'uninstall', 'status', 'retire-task'];
const TOOLS = ['hc.exe', 'herdr-app.exe'];

function parseArgs(argv, env = {}) {
  const opts = { command: null, dryRun: false, elevate: false, errors: [], name: env.HC_SYNC_SERVICE_NAME || SERVICE_NAME, pathAdd: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    const flag = arg.startsWith('--') && eq > 0 ? arg.slice(0, eq) : arg;
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--elevate') opts.elevate = true;
    else if (flag === '--name' || flag === '--path-add') {
      const value = eq > 0 ? arg.slice(eq + 1) : argv[(i += 1)];
      if (!value) opts.errors.push(`${flag} needs a value`);
      else if (flag === '--name') opts.name = value;
      else opts.pathAdd.push(value);
    } else if (arg.startsWith('--')) opts.errors.push(`unknown option ${arg}`);
    else if (!opts.command && COMMANDS.includes(arg)) opts.command = arg;
    else opts.errors.push(`unknown argument ${arg}`);
  }
  if (!opts.command && !opts.errors.length) opts.errors.push(`missing command (${COMMANDS.join('|')})`);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(opts.name)) opts.errors.push(`invalid service name ${opts.name}`);
  return opts;
}

function xmlEscape(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Directories that hold hc.exe and herdr-app.exe: explicit extras first, then wherever PATH finds them.
function resolveToolDirs({ env, extra = [], fsImpl = fs, pathImpl = path }) {
  const isFile = (p) => {
    try {
      return fsImpl.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  const pathDirs = (env.PATH || '').split(pathImpl.delimiter).filter(Boolean);
  const dirs = [...extra];
  for (const tool of TOOLS) {
    const dir = pathDirs.find((d) => isFile(pathImpl.join(d, tool)));
    if (dir) dirs.push(dir);
  }
  return [...new Set(dirs)];
}

function buildPath(env, toolDirs, pathImpl = path) {
  const rest = (env.PATH || '').split(pathImpl.delimiter).filter(Boolean);
  return [...new Set([...toolDirs, ...rest])].join(pathImpl.delimiter);
}

function buildEnv(env, toolDirs, pathImpl = path) {
  const out = { PATH: buildPath(env, toolDirs, pathImpl) };
  for (const key of ['USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'HC_SYNC_MS', 'HERDR_PLUGIN_STATE_DIR']) {
    if (env[key]) out[key] = env[key];
  }
  if (!out.HOME && env.USERPROFILE) out.HOME = env.USERPROFILE;
  return out;
}

function buildServiceXml({ nodePath, repoRoot, logDir, env, name = SERVICE_NAME, dependsOn = [] }) {
  const lines = ['<service>'];
  const add = (line) => lines.push(`  ${line}`);
  add(`<id>${xmlEscape(name)}</id>`);
  add('<name>herdr hc-attach sync</name>');
  add('<description>Keeps herdr TUI panes in step with herdr-app terminals (node bin/sync.js)</description>');
  add(`<executable>${xmlEscape(nodePath)}</executable>`);
  add('<arguments>bin/sync.js</arguments>');
  add(`<workingdirectory>${xmlEscape(repoRoot)}</workingdirectory>`);
  add('<startmode>Automatic</startmode>');
  for (const dep of dependsOn) add(`<depend>${xmlEscape(dep)}</depend>`);
  for (const [key, value] of Object.entries(env)) add(`<env name="${xmlEscape(key)}" value="${xmlEscape(value)}"/>`);
  for (let i = 0; i < 3; i += 1) add('<onfailure action="restart" delay="10 sec"/>');
  add('<onfailure action="restart" delay="60 sec"/>');
  add('<resetfailure>1 hour</resetfailure>');
  add(`<logpath>${xmlEscape(logDir)}</logpath>`);
  add('<log mode="roll-by-size">');
  add('  <sizeThreshold>10240</sizeThreshold>');
  add('  <keepFiles>8</keepFiles>');
  add('</log>');
  lines.push('</service>');
  return `${lines.join('\n')}\n`;
}

// fnm/nvm multishell dirs are per-session and vanish; a service needs a durable node.exe.
function resolveNodePath({ execPath, env, fsImpl = fs, pathImpl = path, version = process.version }) {
  if (env.NODE_EXE) return env.NODE_EXE;
  if (!/fnm_multishells/i.test(execPath)) return execPath;
  const isFile = (p) => {
    try {
      return fsImpl.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  for (const dir of (env.PATH || '').split(pathImpl.delimiter).filter(Boolean)) {
    if (/fnm_multishells/i.test(dir)) continue;
    const candidate = pathImpl.join(dir, 'node.exe');
    if (isFile(candidate)) return candidate;
  }
  const fnmRoot = env.FNM_DIR || (env.APPDATA ? pathImpl.join(env.APPDATA, 'fnm') : '');
  if (fnmRoot) {
    const versionsDir = pathImpl.join(fnmRoot, 'node-versions');
    let names = [];
    try {
      names = fsImpl.readdirSync(versionsDir);
    } catch {}
    for (const name of [version, ...names.filter((n) => n !== version)].filter((n) => /^v\d/.test(n))) {
      const candidate = pathImpl.join(versionsDir, name, 'installation', 'node.exe');
      if (isFile(candidate)) return candidate;
    }
  }
  return execPath;
}

function wrapperPaths(programData, pathImpl = path.win32, name = SERVICE_NAME) {
  const dir = pathImpl.join(programData, name);
  return { dir, exe: pathImpl.join(dir, `${name}.exe`), xml: pathImpl.join(dir, `${name}.xml`), logDir: pathImpl.join(dir, 'logs') };
}

// Ordered action list; each action is data so --dry-run can print it. Install never removes the task.
function planActions(command, { installed }) {
  switch (command) {
    case 'install':
      return [
        { type: 'write-files' },
        ...(installed ? [{ type: 'wrapper', arg: 'stop', ignoreFail: true }, { type: 'wrapper', arg: 'uninstall', ignoreFail: true }] : []),
        { type: 'wrapper', arg: 'install' },
        { type: 'set-account' },
        { type: 'wrapper', arg: 'start' },
      ];
    case 'uninstall':
      return installed
        ? [{ type: 'wrapper', arg: 'stop', ignoreFail: true }, { type: 'wrapper', arg: 'uninstall' }]
        : [];
    case 'retire-task':
      return [{ type: 'verify-running' }, { type: 'remove-scheduled-task' }];
    default:
      return [];
  }
}

module.exports = {
  SERVICE_NAME, DEPENDENCY_SERVICE, WINSW_URL, WINSW_SHA256, COMMANDS,
  parseArgs, xmlEscape, resolveToolDirs, buildPath, buildEnv, buildServiceXml, resolveNodePath, wrapperPaths, planActions,
};

'use strict';
// Install/manage the hc-attach sync watcher as a Windows service (WinSW wrapper). Windows only.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const ws = require('../lib/winservice');

const repoRoot = path.resolve(__dirname, '..');
const opts = ws.parseArgs(process.argv.slice(2), process.env);
const log = (msg) => process.stdout.write(`${msg}\n`);

function fail(msg, code = 1) {
  process.stderr.write(`hc-attach service: ${msg}\n`);
  process.exit(code);
}

const sc = (...args) => spawnSync('sc.exe', args, { encoding: 'utf8' });
const queryService = (name) => sc('query', name);
const isInstalled = () => queryService(opts.name).status === 0;
const isRunning = () => /STATE\s*:\s*4\s+RUNNING/.test(queryService(opts.name).stdout || '');
const isElevated = () => spawnSync('net.exe', ['session'], { stdio: 'ignore' }).status === 0;
const currentAccount = () => `${process.env.USERDOMAIN || os.hostname()}\\${os.userInfo().username}`;
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function relaunchElevated() {
  const quote = (s) => `'${s.replace(/'/g, "''")}'`;
  const args = [path.join(__dirname, 'service.js'), ...process.argv.slice(2).filter((a) => a !== '--elevate')];
  const script = `Start-Process -Verb RunAs -Wait -FilePath ${quote(process.execPath)} -ArgumentList ${args.map(quote).join(',')}`;
  process.exit(spawnSync('powershell.exe', ['-NoProfile', '-Command', script], { stdio: 'inherit' }).status ?? 1);
}

// An empty password is valid (SERVICE_PASSWORD="", Enter at the prompt, or no terminal).
function promptPassword() {
  if (process.env.SERVICE_PASSWORD !== undefined) return Promise.resolve(process.env.SERVICE_PASSWORD);
  if (!process.stdin.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    process.stdout.write(`Password for ${currentAccount()} (not echoed, empty allowed): `);
    let value = '';
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', function onData(chunk) {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdin.off('data', onData);
          process.stdout.write('\n');
          return resolve(value);
        }
        if (ch === '\u0003') process.exit(130);
        if (ch === '\b' || ch === '\u007f') value = value.slice(0, -1);
        else value += ch;
      }
    });
  });
}

async function ensureWrapper(paths) {
  if (fs.existsSync(paths.exe) && sha256(fs.readFileSync(paths.exe)) === ws.WINSW_SHA256) return;
  const cache = path.join(os.tmpdir(), 'WinSW-x64-2.12.0.exe');
  let buf = fs.existsSync(cache) ? fs.readFileSync(cache) : null;
  if (!buf || sha256(buf) !== ws.WINSW_SHA256) {
    log(`downloading ${ws.WINSW_URL}`);
    const res = await fetch(ws.WINSW_URL);
    if (!res.ok) fail(`download failed: HTTP ${res.status}`);
    buf = Buffer.from(await res.arrayBuffer());
    if (sha256(buf) !== ws.WINSW_SHA256) fail('WinSW checksum mismatch, refusing to install it');
    fs.writeFileSync(cache, buf);
  }
  fs.copyFileSync(cache, paths.exe);
}

function buildXml(paths, dependencyPresent) {
  const env = process.env;
  const toolDirs = ws.resolveToolDirs({ env, extra: opts.pathAdd });
  if (!toolDirs.length) process.stderr.write('warning: hc.exe and herdr-app.exe not found on PATH; use --path-add <dir>\n');
  return ws.buildServiceXml({
    name: opts.name,
    nodePath: ws.resolveNodePath({ execPath: process.execPath, env }),
    repoRoot,
    logDir: paths.logDir,
    env: ws.buildEnv(env, toolDirs),
    dependsOn: dependencyPresent ? [ws.DEPENDENCY_SERVICE] : [],
  });
}

function removeScheduledTask() {
  if (spawnSync('schtasks.exe', ['/Query', '/TN', opts.name], { stdio: 'ignore' }).status !== 0) return log(`no scheduled task ${opts.name}`);
  log(`removing scheduled task ${opts.name}`);
  spawnSync('schtasks.exe', ['/End', '/TN', opts.name], { stdio: 'ignore' });
  spawnSync('schtasks.exe', ['/Delete', '/TN', opts.name, '/F'], { stdio: 'inherit' });
}

async function main() {
  if (opts.errors.length) fail(`${opts.errors.join('; ')}\nusage: node scripts/service.js <${ws.COMMANDS.join('|')}> [--name N] [--path-add DIR] [--dry-run] [--elevate]`, 2);
  const paths = ws.wrapperPaths(process.env.ProgramData || 'C:\\ProgramData', path.win32, opts.name);
  const onWindows = process.platform === 'win32';
  const dependencyPresent = onWindows && queryService(ws.DEPENDENCY_SERVICE).status === 0;

  if (opts.dryRun) {
    const installed = onWindows ? isInstalled() : false;
    log(`# dry run: ${opts.command} (nothing is changed)\nwrapper: ${paths.exe}\nconfig:  ${paths.xml}`);
    for (const action of ws.planActions(opts.command, { installed })) log(`action: ${JSON.stringify(action)}`);
    if (opts.command === 'install') {
      log(`account: ${currentAccount()} (empty password allowed)`);
      log(buildXml(paths, dependencyPresent));
    }
    return;
  }

  if (!onWindows) fail('Windows only');
  if (opts.command === 'status') {
    if (!isInstalled()) return log(`${opts.name}: not installed`);
    return process.stdout.write(queryService(opts.name).stdout);
  }
  if (!isElevated()) {
    if (opts.elevate) return relaunchElevated();
    fail('administrator rights required: run from an elevated terminal, or add --elevate', 3);
  }
  const installed = isInstalled();
  if (opts.command === 'retire-task' && !installed) fail('service is not installed (run install first)');

  const password = opts.command === 'install' ? await promptPassword() : null;
  for (const action of ws.planActions(opts.command, { installed })) {
    if (action.type === 'verify-running') {
      if (!isRunning()) fail(`service ${opts.name} is not running; keeping the scheduled task`);
    } else if (action.type === 'remove-scheduled-task') removeScheduledTask();
    else if (action.type === 'write-files') {
      fs.mkdirSync(paths.logDir, { recursive: true });
      await ensureWrapper(paths);
      fs.writeFileSync(paths.xml, buildXml(paths, dependencyPresent));
    } else if (action.type === 'wrapper') {
      const res = spawnSync(paths.exe, [action.arg], { stdio: 'inherit' });
      if (res.status !== 0 && !action.ignoreFail) fail(`wrapper ${action.arg} failed (exit ${res.status})`);
    } else if (action.type === 'set-account') {
      const res = spawnSync('sc.exe', ['config', opts.name, 'obj=', currentAccount(), 'password=', password], { encoding: 'utf8' });
      if (res.status !== 0) fail('could not set the service account (wrong password, or blank-password logon blocked by policy?)');
    }
  }
  if (opts.command === 'install' && !isRunning()) fail(`service ${opts.name} installed but is not running; check ${paths.logDir}`);
  log(`${opts.name}: ${opts.command} done`);
}

main();

'use strict';
// Install/manage the herdr server as a Windows service (WinSW). Windows only.
// Empty password: SERVICE_PASSWORD="" or SERVICE_PASSWORD_EMPTY=1.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const ws = require('../lib/winservice');
const ss = require('../lib/serverservice');

const opts = ss.parseServerArgs(process.argv.slice(2), process.env);
const log = (m) => process.stdout.write(`${m}\n`);
const fail = (m, code = 1) => { process.stderr.write(`herdr-server service: ${m}\n`); process.exit(code); };
const sc = (...a) => spawnSync('sc.exe', a, { encoding: 'utf8' });
const isInstalled = () => sc('query', opts.name).status === 0;
const isRunning = () => /STATE\s*:\s*4\s+RUNNING/.test(sc('query', opts.name).stdout || '');
const isElevated = () => spawnSync('net.exe', ['session'], { stdio: 'ignore' }).status === 0;
const account = () => `.\\${os.userInfo().username}`;
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

function password() {
  if (process.env.SERVICE_PASSWORD_EMPTY === '1') return '';
  if (process.env.SERVICE_PASSWORD !== undefined) return process.env.SERVICE_PASSWORD;
  fail('set SERVICE_PASSWORD, or SERVICE_PASSWORD_EMPTY=1 for an account with no password', 2);
}

function livePanes(herdr) {
  const r = spawnSync(herdr, [...(opts.session ? ['--session', opts.session] : []), 'pane', 'list'], { encoding: 'utf8', timeout: 10000 });
  return r.status === 0 ? ss.countPanes(r.stdout) : 0;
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
    if (sha256(buf) !== ws.WINSW_SHA256) fail('WinSW checksum mismatch');
    fs.writeFileSync(cache, buf);
  }
  fs.copyFileSync(cache, paths.exe);
}

async function waitRunning() {
  for (let i = 0; i < 30; i += 1) {
    if (isRunning()) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

async function main() {
  if (opts.errors.length) fail(`${opts.errors.join('; ')}\nusage: node scripts/server-service.js <${ss.SERVER_COMMANDS.join('|')}> [--name N] [--session S] [--herdr PATH] [--disabled] [--force] [--dry-run] [--elevate]`, 2);
  const paths = ws.wrapperPaths(process.env.ProgramData || 'C:\\ProgramData', path.win32, opts.name);
  const onWindows = process.platform === 'win32';
  const herdr = opts.herdr || ss.resolveHerdrExe({ env: process.env });
  if (opts.command === 'install' && !herdr) fail('herdr.exe not found; pass --herdr PATH');
  const panes = opts.command === 'install' && onWindows && herdr ? livePanes(herdr) : 0;
  const installed = onWindows && isInstalled();
  const plan = ss.planServerActions(opts.command, { installed, disabled: opts.disabled, livePanes: panes, force: opts.force });
  const write = plan.find((a) => a.type === 'write-files');
  const xml = () => ss.buildServerXml({ herdrPath: herdr, session: opts.session, logDir: paths.logDir, env: ss.buildServerEnv(process.env), name: opts.name, disabled: write.disabled });

  if (opts.dryRun) {
    log(`# dry run: ${opts.command} (nothing is changed)\nwrapper: ${paths.exe}\nlive panes: ${panes}`);
    for (const a of plan) log(`action: ${JSON.stringify(a)}`);
    if (write) log(xml());
    return;
  }
  if (!onWindows) fail('Windows only');
  if (opts.command === 'status') return log(installed ? sc('query', opts.name).stdout : `${opts.name}: not installed`);
  if (!isElevated()) {
    if (opts.elevate) {
      const q = (s) => `'${s.replace(/'/g, "''")}'`;
      const args = [__filename, ...process.argv.slice(2).filter((a) => a !== '--elevate')];
      process.exit(spawnSync('powershell.exe', ['-NoProfile', '-Command', `Start-Process -Verb RunAs -Wait -FilePath ${q(process.execPath)} -ArgumentList ${args.map(q).join(',')}`], { stdio: 'inherit' }).status ?? 1);
    }
    fail('administrator rights required: run elevated, or add --elevate', 3);
  }
  const pw = opts.command === 'install' ? password() : null;
  for (const a of plan) {
    if (a.type === 'write-files') {
      fs.mkdirSync(paths.logDir, { recursive: true });
      await ensureWrapper(paths);
      fs.writeFileSync(paths.xml, xml());
    } else if (a.type === 'wrapper') {
      const r = spawnSync(paths.exe, [a.arg], { stdio: 'inherit' });
      if (r.status !== 0 && !a.ignoreFail) fail(`wrapper ${a.arg} failed (exit ${r.status})`);
    } else if (a.type === 'set-account') {
      if (sc('config', opts.name, 'obj=', account(), 'password=', pw).status !== 0) fail('could not set the service account');
    }
  }
  if (write && write.disabled) log(`${opts.name}: installed disabled${panes ? ` (${panes} live pane(s); enable with sc config ${opts.name} start= auto after stopping the desktop server, or reinstall with --force)` : ''}`);
  else if (opts.command === 'install' && !(await waitRunning())) fail(`installed but not running; check ${paths.logDir}`);
  log(`${opts.name}: ${opts.command} done`);
}

main();

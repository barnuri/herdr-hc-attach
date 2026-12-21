'use strict';
// Node equivalent of ensure-sync.sh. Windows: do nothing while the sync service runs (it owns
// restarts), else start bin/sync.js detached (it takes the pid file itself). Elsewhere: run the bash script.
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { SERVICE_NAME } = require('../lib/winservice');

const root = path.resolve(__dirname, '..');

function serviceRunning(name = SERVICE_NAME, run = spawnSync) {
  const res = run('sc.exe', ['query', name], { encoding: 'utf8' });
  return res.status === 0 && /STATE\s*:\s*4\s+RUNNING/.test(res.stdout || '');
}

function main() {
  if (process.platform !== 'win32') {
    process.exit(spawnSync('bash', [path.join(__dirname, 'ensure-sync.sh')], { stdio: 'inherit' }).status ?? 0);
  }
  if (serviceRunning(process.env.HC_SYNC_SERVICE_NAME || SERVICE_NAME)) return;
  const dir = process.env.HERDR_PLUGIN_STATE_DIR || path.join(require('os').homedir(), '.local', 'state', 'herdr', 'plugins', 'barnuri.hc-attach');
  fs.mkdirSync(dir, { recursive: true });
  const out = fs.openSync(path.join(dir, 'sync.log'), 'a');
  spawn(process.execPath, [path.join(root, 'bin', 'sync.js')], { cwd: root, detached: true, windowsHide: true, stdio: ['ignore', out, out] }).unref();
}

if (require.main === module) main();
module.exports = { serviceRunning };

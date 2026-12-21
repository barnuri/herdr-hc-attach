'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const ws = require('../lib/winservice');
const { serviceRunning } = require('../scripts/ensure-sync');

const fakeFs = (files) => ({ statSync: (p) => { if (!files.has(p)) throw new Error('ENOENT'); return { isFile: () => true }; }, readdirSync: () => { throw new Error('ENOENT'); } });

test('parseArgs reads command, flags and defaults', () => {
  const o = ws.parseArgs(['install', '--dry-run', '--elevate', '--name=x1', '--path-add', 'C:\\t']);
  assert.deepEqual([o.command, o.dryRun, o.elevate, o.name, o.pathAdd, o.errors], ['install', true, true, 'x1', ['C:\\t'], []]);
  assert.equal(ws.parseArgs(['status']).name, 'herdr-hc-attach-sync');
  assert.equal(ws.parseArgs(['status'], { HC_SYNC_SERVICE_NAME: 'e' }).name, 'e');
});

test('parseArgs reports bad input', () => {
  for (const argv of [[], ['bogus'], ['start'], ['status', '--nope'], ['status', '--name'], ['status', '--name', 'a b']]) {
    assert.ok(ws.parseArgs(argv).errors.length, argv.join(' '));
  }
});

test('buildServiceXml runs node bin/sync.js with dependency, restart policy and escaping', () => {
  const xml = ws.buildServiceXml({ nodePath: 'C:\\n\\node.exe', repoRoot: 'D:\\r&d', logDir: 'C:\\PD\\logs', env: { PATH: 'a"b' }, dependsOn: ['herdr-server'] });
  assert.match(xml, /<id>herdr-hc-attach-sync<\/id>/);
  assert.match(xml, /<arguments>bin\/sync.js<\/arguments>/);
  assert.match(xml, /<workingdirectory>D:\\r&amp;d<\/workingdirectory>/);
  assert.match(xml, /<depend>herdr-server<\/depend>/);
  assert.match(xml, /value="a&quot;b"/);
  assert.equal((xml.match(/delay="10 sec"/g) || []).length, 3);
  assert.doesNotMatch(ws.buildServiceXml({ nodePath: 'n', repoRoot: 'r', logDir: 'l', env: {} }), /<depend>/);
});

test('resolveToolDirs finds hc and herdr-app on PATH; PATH puts them first without duplicates', () => {
  const p = path.win32;
  const files = new Set(['C:\\a\\hc.exe', 'C:\\b\\herdr-app.exe']);
  const dirs = ws.resolveToolDirs({ env: { PATH: 'C:\\x;C:\\a;C:\\b' }, extra: ['C:\\e'], fsImpl: fakeFs(files), pathImpl: p });
  assert.deepEqual(dirs, ['C:\\e', 'C:\\a', 'C:\\b']);
  assert.equal(ws.buildPath({ PATH: 'C:\\x;C:\\a' }, dirs, p), 'C:\\e;C:\\a;C:\\b;C:\\x');
  assert.equal(ws.buildEnv({ USERPROFILE: 'C:\\u', PATH: '' }, [], p).HOME, 'C:\\u');
});

test('planActions is idempotent and install never removes the task', () => {
  const types = (cmd, installed) => ws.planActions(cmd, { installed }).map((a) => a.arg || a.type);
  assert.deepEqual(types('install', false), ['write-files', 'install', 'set-account', 'start']);
  assert.deepEqual(types('install', true), ['write-files', 'stop', 'uninstall', 'install', 'set-account', 'start']);
  assert.deepEqual(types('uninstall', false), []);
  assert.deepEqual(types('uninstall', true), ['stop', 'uninstall']);
  assert.deepEqual(types('retire-task', true), ['verify-running', 'remove-scheduled-task']);
});

test('wrapperPaths uses the service name', () => {
  assert.equal(ws.wrapperPaths('C:\\PD').xml, 'C:\\PD\\herdr-hc-attach-sync\\herdr-hc-attach-sync.xml');
});

test('resolveNodePath avoids fnm shims', () => {
  const p = path.win32;
  const shim = 'C:\\x\\fnm_multishells\\1\\node.exe';
  const fsImpl = fakeFs(new Set(['C:\\nodejs\\node.exe']));
  assert.equal(ws.resolveNodePath({ execPath: shim, env: { PATH: 'C:\\x\\fnm_multishells\\1;C:\\nodejs' }, fsImpl, pathImpl: p }), 'C:\\nodejs\\node.exe');
  assert.equal(ws.resolveNodePath({ execPath: 'C:\\n\\node.exe', env: {}, fsImpl, pathImpl: p }), 'C:\\n\\node.exe');
});

test('serviceRunning is true only for a RUNNING service', () => {
  assert.equal(serviceRunning('s', () => ({ status: 0, stdout: 'STATE              : 4  RUNNING' })), true);
  assert.equal(serviceRunning('s', () => ({ status: 0, stdout: 'STATE              : 1  STOPPED' })), false);
  assert.equal(serviceRunning('s', () => ({ status: 1060, stdout: '' })), false);
});

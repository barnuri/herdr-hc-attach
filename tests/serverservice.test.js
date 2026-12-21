'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const ss = require('../lib/serverservice');

test('parseServerArgs reads flags and rejects bad input', () => {
  const o = ss.parseServerArgs(['install', '--session=t1', '--disabled', '--name', 'hs-test', '--dry-run']);
  assert.deepEqual([o.command, o.session, o.disabled, o.name, o.dryRun, o.errors], ['install', 't1', true, 'hs-test', true, []]);
  assert.equal(ss.parseServerArgs(['status']).name, 'herdr-server');
  for (const a of [[], ['start'], ['install', '--session', 'a b'], ['install', '--x']]) assert.ok(ss.parseServerArgs(a).errors.length, a.join(' '));
});

test('buildServerXml runs herdr server with session, start mode and escaping', () => {
  const xml = ss.buildServerXml({ herdrPath: 'C:\\h&r\\herdr.exe', session: 's1', logDir: 'L', env: { HOME: 'C:\\u' } });
  assert.match(xml, /<id>herdr-server<\/id>/);
  assert.match(xml, /<executable>C:\\h&amp;r\\herdr.exe<\/executable>/);
  assert.match(xml, /<arguments>--session s1 server<\/arguments>/);
  assert.match(xml, /<startmode>Automatic<\/startmode>/);
  assert.match(xml, /<onfailure action="restart"/);
  assert.match(ss.buildServerXml({ herdrPath: 'h', logDir: 'L', env: {}, disabled: true }), /<arguments>server<\/arguments>[\s\S]*<startmode>Disabled<\/startmode>/);
});

test('planServerActions installs disabled and does not start while panes are live', () => {
  const t = (o) => ss.planServerActions('install', { installed: false, ...o }).map((a) => a.arg || a.type);
  assert.deepEqual(t({ livePanes: 0 }), ['write-files', 'install', 'set-account', 'start']);
  assert.deepEqual(t({ livePanes: 2 }), ['write-files', 'install', 'set-account']);
  assert.equal(ss.planServerActions('install', { livePanes: 2 })[0].disabled, true);
  assert.deepEqual(t({ livePanes: 2, force: true }), ['write-files', 'install', 'set-account', 'start']);
  assert.deepEqual(t({ livePanes: 0, disabled: true }), ['write-files', 'install', 'set-account']);
  assert.deepEqual(ss.planServerActions('uninstall', { installed: true }).map((a) => a.arg), ['stop', 'uninstall']);
});

test('resolveHerdrExe prefers the newest standalone release', () => {
  const p = path.win32;
  const files = new Set(['C:\\u\\.herdr\\packages\\standalone\\releases\\0.9.5-x\\herdr.exe', 'C:\\bin\\herdr.exe']);
  const fsImpl = { statSync: (f) => { if (!files.has(f)) throw new Error('ENOENT'); return { isFile: () => true }; }, readdirSync: () => ['0.9.4-x', '0.9.5-x'] };
  assert.equal(ss.resolveHerdrExe({ env: { USERPROFILE: 'C:\\u', PATH: 'C:\\bin' }, fsImpl, pathImpl: p }), 'C:\\u\\.herdr\\packages\\standalone\\releases\\0.9.5-x\\herdr.exe');
  assert.equal(ss.countPanes('{"result":{"panes":[{},{}]}}'), 2);
  assert.equal(ss.countPanes('garbage'), 0);
});

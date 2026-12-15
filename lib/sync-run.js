'use strict';

// I/O side of the sync: the state file and its lock, reading the app and the TUI,
// and running the ops from lib/sync.js.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { attachArgv } = require('./hc');
const { hcBinary, hiddenAddresses, listTerminals, liveTerminals } = require('./hc-cli');
const { PLUGIN_ID, runHerdr, findPaneId } = require('./herdr');
const { createHealTracker, dropTerminals, isAutoTabLabel, nameKey, normalizeState, paneAgents, parseAppLs, parseTui, planHeal } = require('./sync');

// herdr passes this to panes the plugin opens itself, so bin/hc-shell (the TUI's
// default shell) starts a plain shell there instead of a new hc terminal.
const PLAIN_ENV = ['--env', 'HC_SYNC_PLAIN=1'];
const ADDRESS_RE = /\b(t[0-9a-z]+)\b/;

const STATE_FILE = 'sync-state.json';
const LOCK_NAME = 'sync.lock';
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 5_000;

function stateDir() {
  return process.env.HERDR_PLUGIN_STATE_DIR || path.join(os.homedir(), '.local', 'state', 'herdr', 'plugins', PLUGIN_ID);
}

function loadState() {
  try {
    return normalizeState(JSON.parse(fs.readFileSync(path.join(stateDir(), STATE_FILE), 'utf8')));
  } catch {
    return normalizeState(null);
  }
}

function saveState(state) {
  fs.mkdirSync(stateDir(), { recursive: true });
  const file = path.join(stateDir(), STATE_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

// Runs fn(state) under a directory lock, then saves the state. The watcher and the
// actions both write the mapping, so neither may lose the other's change.
function withState(fn) {
  fs.mkdirSync(stateDir(), { recursive: true });
  const lock = path.join(stateDir(), LOCK_NAME);
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const age = Date.now() - fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs;
      if (age > LOCK_STALE_MS) {
        fs.rmdirSync(lock);
        continue;
      }
      if (Date.now() > deadline) throw new Error(`state lock busy: ${lock}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try {
    const state = loadState();
    const result = fn(state);
    saveState(state);
    return result;
  } finally {
    fs.rmdirSync(lock);
  }
}

function appBinary() {
  return process.env.HERDR_APP_BIN_PATH || 'herdr-app';
}

// The app's local spaces, or null when the app is not reachable (then nothing changes).
function readApp() {
  // The app sometimes drops the call ("the window hung up"). Retry once before giving up.
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const stdout = execFileSync(appBinary(), ['ls'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 });
      return parseAppLs(stdout);
    } catch (error) {
      // Log the cause: a silent null hides why the app read fails.
      const reason = [error.code, error.signal, error.stderr || error.message].filter(Boolean).join(' ');
      process.stderr.write(`${new Date().toISOString()} hc-sync: herdr-app ls error (attempt ${attempt}): ${String(reason).trim().slice(0, 300)}\n`);
    }
  }
  return null;
}

function runApp(command, args) {
  const argv = ['do', command];
  for (const [key, value] of Object.entries(args)) argv.push(`--${key}`, value);
  execFileSync(appBinary(), argv, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 });
}

// Runs `hc <argv>` (a `run --bg --json`) and returns the new terminal's address.
function startTerminal(argv, { timeout } = {}) {
  const stdout = execFileSync(hcBinary(), argv, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout });
  try {
    const data = JSON.parse(stdout);
    if (typeof data.address === 'string') return data.address;
  } catch {
    // text output: fall through
  }
  const match = stdout.match(ADDRESS_RE);
  if (!match) throw new Error(`hc run printed no address: ${stdout.trim()}`);
  return match[1];
}

function readTui() {
  return parseTui({
    workspaces: runHerdr(['workspace', 'list']),
    tabs: runHerdr(['tab', 'list']),
    panes: runHerdr(['pane', 'list']),
  });
}

function attachCommand(terminal) {
  return [hcBinary(), ...attachArgv(terminal)].join(' ');
}

// Process names and terminal titles in one TUI tab, to spot herdr's automatic labels.
function tabActivity(tui, tuiTabId) {
  const processNames = [];
  const titles = [];
  for (const [paneId, pane] of tui.panes) {
    if (pane.tabId !== tuiTabId) continue;
    if (pane.title) titles.push(pane.title);
    try {
      const info = runHerdr(['pane', 'process-info', '--pane', paneId]).process_info || {};
      for (const proc of info.foreground_processes || []) processNames.push(proc.argv?.[0] || proc.name);
    } catch {
      // pane gone
    }
  }
  return { processNames, titles };
}

// A pane of this TUI tab to split from: a synced pane in it, else any pane in it.
// Runs one op and updates state and the tui view. `free` holds root panes of new tabs
// that are still empty (tabId -> paneId), so the first terminal uses that pane.
function runOp(op, ctx) {
  const { state, tui, free } = ctx;
  switch (op.type) {
    case 'forget':
      delete state.panes[op.terminal];
      delete state.detached[op.terminal];
      delete state.asked[op.terminal];
      return;
    case 'healPane':
    case 'closePane':
      try {
        runHerdr(['pane', 'close', op.paneId]);
      } catch {
        // already gone
      }
      tui.panes.delete(op.paneId);
      delete state.panes[op.terminal];
      return;
    case 'reopen':
      delete state.panes[op.terminal];
      return;
    case 'unmapSpace':
      delete state.spaces[op.spaceId];
      return;
    case 'unmapTab':
      delete state.tabs[op.tabId];
      return;
    case 'createWorkspace': {
      const args = ['workspace', 'create', '--no-focus', '--label', op.name || 'hc', ...PLAIN_ENV];
      if (op.folder && fs.existsSync(op.folder)) args.push('--cwd', op.folder);
      const result = runHerdr(args);
      const workspaceId = result.workspace?.workspace_id;
      const tuiTabId = result.tab?.tab_id;
      const rootPane = findPaneId(result);
      if (!workspaceId || !tuiTabId || !rootPane) throw new Error('herdr workspace create returned no ids');
      state.spaces[op.spaceId] = workspaceId;
      state.names[nameKey('space', op.spaceId)] = op.name || 'hc';
      tui.workspaces.set(workspaceId, op.name);
      tui.tabs.set(tuiTabId, { label: '', workspaceId });
      tui.panes.set(rootPane, { tabId: tuiTabId, workspaceId });
      // The first app tab of this space takes the workspace's first tab.
      ctx.unclaimedTab.set(op.spaceId, { tuiTabId, rootPane });
      return;
    }
    case 'renameWorkspace':
      runHerdr(['workspace', 'rename', op.workspaceId, op.name]);
      tui.workspaces.set(op.workspaceId, op.name);
      state.names[nameKey('space', op.spaceId)] = op.name;
      return;
    case 'renameAppSpace':
      runApp('space.rename', { id: op.spaceId, name: op.name });
      // Pins the TUI label, which otherwise follows the folder.
      runHerdr(['workspace', 'rename', op.workspaceId, op.name]);
      state.names[nameKey('space', op.spaceId)] = op.name;
      return;
    case 'renameAppTab':
      if (isAutoTabLabel(op.name, tabActivity(tui, op.tuiTabId))) {
        state.names[nameKey('tab', op.tabId)] = op.name;
        return;
      }
      runApp('tab.rename', { id: op.tabId, name: op.name });
      // Pins the TUI label, which otherwise follows the running program.
      runHerdr(['tab', 'rename', op.tuiTabId, op.name]);
      state.names[nameKey('tab', op.tabId)] = op.name;
      return;
    case 'recordName':
      state.names[op.key] = op.name;
      return;
    case 'createTab': {
      const workspaceId = state.spaces[op.spaceId];
      if (!workspaceId) throw new Error(`no TUI workspace for space ${op.spaceId}`);
      let claimed = ctx.unclaimedTab.get(op.spaceId);
      ctx.unclaimedTab.delete(op.spaceId);
      if (!claimed) {
        const args = ['tab', 'create', '--workspace', workspaceId, ...PLAIN_ENV];
        if (op.folder && fs.existsSync(op.folder)) args.push('--cwd', op.folder);
        const result = runHerdr(args);
        claimed = { tuiTabId: result.tab?.tab_id, rootPane: findPaneId(result) };
        if (!claimed.tuiTabId || !claimed.rootPane) throw new Error('herdr tab create returned no ids');
        tui.panes.set(claimed.rootPane, { tabId: claimed.tuiTabId, workspaceId });
      }
      if (op.name) runHerdr(['tab', 'rename', claimed.tuiTabId, op.name]);
      tui.tabs.set(claimed.tuiTabId, { label: op.name, workspaceId });
      state.tabs[op.tabId] = { tuiTabId: claimed.tuiTabId, spaceId: op.spaceId };
      state.names[nameKey('tab', op.tabId)] = op.name || '';
      free.set(op.tabId, claimed.rootPane);
      return;
    }
    case 'renameTab':
      runHerdr(['tab', 'rename', op.tuiTabId, op.name]);
      tui.tabs.get(op.tuiTabId).label = op.name;
      state.names[nameKey('tab', op.tabId)] = op.name;
      return;
    case 'openPane': {
      const workspaceId = state.spaces[op.spaceId];
      if (!workspaceId) throw new Error(`no TUI workspace for space ${op.spaceId}`);
      // One terminal per TUI tab: a free root pane of a new tab, else a new tab. Never a split.
      let paneId = free.get(op.tabId);
      free.delete(op.tabId);
      if (!paneId) {
        const result = runHerdr(['tab', 'create', '--workspace', workspaceId, ...PLAIN_ENV]);
        paneId = findPaneId(result);
        if (!paneId) throw new Error('herdr tab create returned no pane id');
        tui.panes.set(paneId, { tabId: result.tab?.tab_id, workspaceId });
      }
      runHerdr(['pane', 'run', paneId, attachCommand(op.terminal)]);
      runHerdr(['pane', 'rename', paneId, `${op.terminal} (synced)`]);
      state.panes[op.terminal] = { paneId, tabId: op.tabId, recordedAt: Date.now() };
      return;
    }
    default:
      throw new Error(`unknown op ${op.type}`);
  }
}

// The agent last reported on each synced pane, by terminal address. Kept in the watcher only:
// a watcher restart reports again, which is harmless.
const reportedAgents = new Map();

// Makes each synced pane show the agent the app sees in its terminal. Reports on change only.
// Returns error strings; one failing pane does not stop the others.
function reportAgents(spaces, state) {
  const errors = [];
  const wanted = paneAgents(spaces);
  for (const [terminal, entry] of Object.entries(state.panes)) {
    const want = wanted.get(terminal);
    const have = reportedAgents.get(terminal);
    try {
      if (want) {
        if (have && have.paneId === entry.paneId && have.agent === want.agent && have.state === want.state) continue;
        runHerdr(['pane', 'report-agent', entry.paneId, '--source', PLUGIN_ID, '--agent', want.agent, '--state', want.state]);
        reportedAgents.set(terminal, { paneId: entry.paneId, agent: want.agent, state: want.state });
      } else if (have) {
        runHerdr(['pane', 'release-agent', have.paneId, '--source', PLUGIN_ID, '--agent', have.agent]);
        reportedAgents.delete(terminal);
      }
    } catch (error) {
      errors.push(`report-agent ${terminal}: ${error.message}`);
    }
  }
  for (const [terminal, have] of reportedAgents) {
    if (state.panes[terminal]) continue;
    reportedAgents.delete(terminal);
    try {
      runHerdr(['pane', 'release-agent', have.paneId, '--source', PLUGIN_ID, '--agent', have.agent]);
    } catch {
      // the pane is gone already
    }
  }
  return errors;
}

const healTracker = createHealTracker();

// Foreground argv lists of one pane, or null when herdr cannot say.
function readPaneProcesses(paneId) {
  try {
    const info = runHerdr(['pane', 'process-info', '--pane', paneId]).process_info || {};
    return (info.foreground_processes || []).map((proc) => proc.argv || [proc.name]);
  } catch {
    return null;
  }
}

// Panes whose attach is not running are closed here, so the plan that follows opens them again.
function healPanes(state, tui, guard, commit) {
  return planHeal({ tracker: healTracker, state, tui, liveTerminals: guard.liveTerminals, now: Date.now(), readProcesses: readPaneProcesses, commit });
}

// A live hc terminal with no herdr.space label is in no app tab, so the watcher never shows it.
// Each one gets its own new app tab (in the space matching its folder, else a new space) and is
// labeled into it. One terminal per tab, so the TUI opens each in its own tab.
function adoptUnlabeledTerminals(spaces) {
  const notes = [];
  let terminals;
  try {
    terminals = liveTerminals(listTerminals().terminals);
  } catch {
    return notes;
  }
  for (const terminal of terminals) {
    const labels = hcLabels(terminal.address);
    if (labels === null || labels['herdr.space']) continue;
    const folder = terminal.cwd;
    const space = matchingSpace(spaces, folder);
    const created = space ? newAppTab(space.spaceId, folder) : newAppSpace(folder);
    if (!created) continue;
    try {
      execFileSync(hcBinary(), ['label', terminal.address, `herdr.space=${created.spaceId}`, `herdr.tab=${created.tabId}`], { stdio: 'ignore', timeout: 10_000 });
      // tab.new also starts a shell in that tab; it would share the tab with this terminal.
      if (created.shellAddress) {
        waitUntilAppShows(created.tabId, terminal.address);
        execFileSync(hcBinary(), ['kill', created.shellAddress], { stdio: 'ignore', timeout: 10_000 });
        execFileSync(hcBinary(), ['rm', created.shellAddress], { stdio: 'ignore', timeout: 10_000 });
      }
      notes.push(`adopted: ${terminal.address} into its own tab ${created.tabId}`);
    } catch (error) {
      notes.push(`adopt ${terminal.address} failed: ${String(error.message).trim().slice(0, 200)}`);
    }
  }
  return notes;
}

// One sync pass. Returns { ops, errors, notes }. With dryRun nothing changes.
// Labels of one hc terminal (`hc get <t> --json`), or null when the read fails.
function hcLabels(address) {
  try {
    const stdout = execFileSync(hcBinary(), ['get', address, '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 });
    return JSON.parse(stdout).labels || {};
  } catch {
    return null;
  }
}

// The app space for a folder: the one with that folder that has the most tabs (a fresh
// "Welcome" space has one), or null.
function matchingSpace(spaces, folder) {
  const matches = spaces.filter((space) => space.folder === folder);
  matches.sort((a, b) => b.tabs.length - a.tabs.length);
  return matches[0] || null;
}

// Blocks until herdr-app lists terminal in tab (5 s at most, 100 ms steps), so the tab is not
// dropped as empty when its own shell is killed.
function waitUntilAppShows(tabId, terminal) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {
      const data = JSON.parse(execFileSync(appBinary(), ['ls'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 }));
      const tab = data.spaces.flatMap((space) => space.tabs).find((candidate) => candidate.id === tabId);
      if (tab && tab.terminals.some((entry) => entry.terminal === terminal)) return true;
    } catch {
      // retry
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  return false;
}

// Makes a tab in an app space with a shell in folder. Returns { spaceId, tabId, shellAddress } or null.
function newAppTab(spaceId, folder) {
  try {
    const stdout = execFileSync(appBinary(), ['do', 'tab.new', '--space', spaceId, '--folder', folder, '--name', path.basename(folder), '--focus', 'false'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10_000,
    });
    const data = JSON.parse(stdout);
    return data.tab ? { spaceId, tabId: data.tab, shellAddress: data.terminal || null } : null;
  } catch {
    return null;
  }
}

// Makes an app space for folder with its first tab. Returns { spaceId, tabId } or null.
function newAppSpace(folder) {
  try {
    const stdout = execFileSync(appBinary(), ['do', 'space.new', '--name', path.basename(folder), '--folder', folder, '--focus', 'false'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10_000,
    });
    const data = JSON.parse(stdout);
    return data.space && data.tab ? { spaceId: data.space, tabId: data.tab, shellAddress: data.terminal || null } : null;
  } catch {
    return null;
  }
}

function syncOnce({ dryRun = false, plan } = {}) {
  if (dryRun) {
    const snapshot = readSnapshot(true);
    if (!snapshot) return { ops: [], errors: ['herdr-app ls failed; nothing changed'], notes: [] };
    const tui = readTui();
    const state = loadState();
    const heal = healPanes(state, tui, snapshot.guard, false);
    for (const op of heal.ops) {
      tui.panes.delete(op.paneId);
      delete state.panes[op.terminal];
    }
    return { ops: [...heal.ops, ...plan(snapshot.spaces, tui, state, snapshot.guard)], errors: [], notes: [] };
  }
  return withState((state) => {
    // Read the app under the lock: the shell hook records new panes under it too.
    const snapshot = readSnapshot();
    if (!snapshot) return { ops: [], errors: ['herdr-app ls failed; nothing changed'], notes: [] };
    const adoptNotes = adoptUnlabeledTerminals(snapshot.spaces);
    const tui = readTui();
    const heal = healPanes(state, tui, snapshot.guard, true);
    const ctx = { state, tui, free: new Map(), unclaimedTab: new Map() };
    const errors = [];
    const healed = [];
    for (const op of heal.ops) {
      try {
        runOp(op, ctx);
        healed.push(op);
      } catch (error) {
        errors.push(`${op.type} ${op.terminal}: ${error.message}`);
      }
    }
    const ops = [...healed, ...plan(snapshot.spaces, tui, state, snapshot.guard)];
    for (const op of ops.slice(healed.length)) {
      try {
        runOp(op, ctx);
      } catch (error) {
        errors.push(`${op.type} ${op.terminal || op.tabId || op.spaceId || ''}: ${error.message}`);
      }
    }
    errors.push(...reportAgents(snapshot.spaces, state));
    return { ops, errors, notes: [...adoptNotes, ...heal.notes] };
  });
}

// Keeps hidden (orch) terminals out of the plan. In a real pass it also takes them out of the app:
// it removes their herdr.space and herdr.tab labels, which this plugin once added, and parks their pane.
// A parked terminal keeps running.
function hideTerminals(spaces, apply) {
  const hidden = hiddenAddresses();
  if (hidden.size === 0) return;
  const dropped = dropTerminals(spaces, hidden);
  if (!apply) return;
  for (const address of dropped) {
    try {
      execFileSync(hcBinary(), ['label', address, 'herdr.space=', 'herdr.tab='], { stdio: 'ignore', timeout: 10_000 });
      runApp('terminal.park', { terminal: address });
    } catch (error) {
      process.stderr.write(`${new Date().toISOString()} hc-sync: hide ${address} failed: ${String(error.message).trim().slice(0, 200)}\n`);
    }
  }
}

// Reads the app with the guard planSync needs before it closes a pane. Null when the app read failed.
function readSnapshot(dryRun = false) {
  const snapshotAt = Date.now();
  const spaces = readApp();
  if (spaces === null) return null;
  hideTerminals(spaces, !dryRun);
  return { spaces, guard: { snapshotAt, liveTerminals: readLiveTerminals() } };
}

// Addresses hc lists as live, or null when hc ls fails (the time guard still applies).
function readLiveTerminals() {
  try {
    return new Set(liveTerminals(listTerminals().terminals).map((terminal) => terminal.address));
  } catch {
    return null;
  }
}

module.exports = { PLAIN_ENV, stateDir, loadState, withState, readApp, readTui, attachCommand, startTerminal, syncOnce };

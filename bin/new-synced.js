'use strict';

// Action: start a kept shell in hc, in its own new TUI tab, labelled with its own new app tab
// (one terminal per tab, never a split). The herdr app adopts the terminal into that tab.

const { runHerdr, findPaneId } = require('../lib/herdr');
const { PLAIN_ENV, attachCommand, startTerminal, withState } = require('../lib/sync-run');
const { placeForPane } = require('../lib/sync');

function main() {
  const origin = process.env.HERDR_PANE_ID;
  if (!origin) throw new Error('HERDR_PANE_ID is unset; run this action from a herdr pane');
  const pane = runHerdr(['pane', 'get', origin]).pane || {};
  if (!pane.workspace_id || !pane.tab_id) throw new Error(`herdr pane get ${origin} returned no workspace or tab`);

  withState((state) => {
    const cwd = pane.foreground_cwd || pane.cwd || '';
    const tab = runHerdr(['tab', 'create', '--workspace', pane.workspace_id, ...(cwd ? ['--cwd', cwd] : []), ...PLAIN_ENV]);
    const paneId = findPaneId(tab);
    const tuiTabId = tab.tab?.tab_id;
    if (!paneId || !tuiTabId) throw new Error('herdr tab create returned no ids');
    const { tabId, argv } = placeForPane(state, { workspaceId: pane.workspace_id, tuiTabId, cwd, shell: process.env.SHELL, ownTab: true });
    const address = startTerminal(argv);
    runHerdr(['pane', 'run', paneId, attachCommand(address)]);
    runHerdr(['pane', 'rename', paneId, `${address} (synced)`]);
    state.panes[address] = { paneId, tabId, recordedAt: Date.now() };
  });
}

try {
  main();
} catch (error) {
  process.stderr.write(`hc new synced terminal: ${error.message}\n`);
  process.exit(1);
}

'use strict';

const { execFileSync } = require('node:child_process');

const { parseLs, liveTerminals } = require('./hc');

class HcMissingError extends Error {}

function hcBinary() {
  return process.env.HC_BIN_PATH || 'hc';
}

// Labels that keep a terminal out of the herdr app, the TUI and every hc-attach list.
// orch=1 and orch-skill=1 are set on every terminal the orch skill starts. herdr.hide=1 hides any other one.
const HIDDEN_LABELS = ['orch=1', 'orch-skill=1', 'herdr.hide=1'];

// Addresses of the hidden terminals (live or not). An empty set when hc cannot list them.
function hiddenAddresses() {
  const hidden = new Set();
  for (const label of HIDDEN_LABELS) {
    try {
      const stdout = execFileSync(hcBinary(), ['ls', '--json', '--label', label], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 });
      for (const terminal of parseLs(stdout).terminals) hidden.add(terminal.address);
    } catch {
      // A failed lookup hides nothing: showing a terminal is safer than losing one.
    }
  }
  return hidden;
}

// Lists the terminals through `hc ls --json`. Throws HcMissingError when hc is not installed.
function listTerminals() {
  let stdout;
  try {
    stdout = execFileSync(hcBinary(), ['ls', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new HcMissingError(`hc not found on PATH (looked for "${hcBinary()}"). Install herdr-core, then reopen.`);
    }
    const detail = (error.stderr || error.message || '').toString().trim();
    throw new Error(`hc ls failed: ${detail}`);
  }
  const parsed = parseLs(stdout);
  const hidden = hiddenAddresses();
  return hidden.size === 0 ? parsed : { ...parsed, terminals: parsed.terminals.filter((terminal) => !hidden.has(terminal.address)) };
}

module.exports = { HcMissingError, hcBinary, listTerminals, liveTerminals, hiddenAddresses, HIDDEN_LABELS };

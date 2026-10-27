#!/usr/bin/env node
'use strict';
/**
 * PreToolUse (Bash): before an agent installs a package, ask the public
 * registry whether the name is real. A name that does not exist is the
 * signature of a hallucinated dependency, and the one an attacker registers
 * afterwards ("slopsquatting").
 *
 * OFF BY DEFAULT (plan ledger D-AO: querying npm / PyPI / crates.io is a
 * third-party service the owner has not approved). Opt in with
 * GATETEST_INSTALL_CHECK=1, or the plugin's `install_check` option. Off, this
 * hook makes no registry call, prints nothing, and the install proceeds.
 *
 * On:
 *   a name that does not exist       -> deny
 *   first published < 30 days ago, or almost no downloads -> ask (a human decides)
 *   registry unreachable / unreadable -> "not checked": a message, never a deny
 */
const path = require('path');
const { main, denyTool, askTool, note } = require(path.join(__dirname, '..', 'lib', 'hook-io'));
const { installActions } = require(path.join(__dirname, '..', 'lib', 'install-command'));
const registry = require(path.join(__dirname, '..', 'lib', 'registry'));

const MAX_PACKAGES = 10;
const ECOSYSTEM_LABEL = { npm: 'npm', pypi: 'PyPI', crates: 'crates.io' };

/** Opt-in switch. Unset = off. */
function installCheckEnabled(env = process.env) {
  const v = env.GATETEST_INSTALL_CHECK !== undefined ? env.GATETEST_INSTALL_CHECK : env.CLAUDE_PLUGIN_OPTION_INSTALL_CHECK;
  return /^(?:1|true|yes|on)$/i.test(String(v === undefined ? '' : v).trim());
}

const label = (r) => `${r.name} (${ECOSYSTEM_LABEL[r.ecosystem]})`;

/** Turn the per-package answers into the hook's one output. */
function decide(results, skippedNotes) {
  const missing = results.filter((r) => r.status === 'missing');
  if (missing.length) {
    const names = missing.map((r) => `"${r.name}" on ${ECOSYSTEM_LABEL[r.ecosystem]}`).join(', ');
    return denyTool(`GateTest: not installing — ${names} ${missing.length === 1 ? 'does' : 'do'} not exist. A made-up package name is the usual cause, and the one an attacker registers next. Check the exact name, then retry.`);
  }
  const flagged = results.filter((r) => r.status === 'exists' && r.flags && r.flags.length);
  if (flagged.length) {
    return askTool(`GateTest: check before installing — ${flagged.map((r) => `${label(r)} ${r.flags.join(' and ')}`).join('; ')}. Brand-new or barely used packages are how slopsquatting lands.`);
  }
  const unknown = results.filter((r) => r.status === 'unknown');
  const parts = [];
  if (unknown.length) parts.push(`${unknown.map(label).join(', ')} (registry unreachable)`);
  parts.push(...skippedNotes);
  return parts.length ? note(`GateTest: install not checked — ${parts.join('; ')}.`) : null;
}

async function run(input, deps = {}) {
  const env = deps.env || process.env;
  if (!installCheckEnabled(env)) return null; // off by default: no registry call, no output
  if (!input || input.tool_name !== 'Bash') return null;
  const command = input.tool_input && input.tool_input.command;
  const actions = installActions(command);
  if (!actions.length) return null;

  const check = deps.checkPackage || registry.checkPackage;
  const wanted = [];
  const skippedNotes = [];
  for (const a of actions) {
    for (const name of a.names) wanted.push({ ecosystem: a.ecosystem, name });
    if (a.skipped.length) skippedNotes.push(`${a.skipped.slice(0, 3).join(', ')} (${a.note || 'not a registry name'})`);
  }
  if (wanted.length > MAX_PACKAGES) skippedNotes.push(`${wanted.length - MAX_PACKAGES} more package(s) over the limit of ${MAX_PACKAGES}`);
  const results = await Promise.all(wanted.slice(0, MAX_PACKAGES).map((w) => check(w.ecosystem, w.name, { fetchJson: deps.fetchJson, env })));
  return decide(results, skippedNotes);
}

const HELP = `GateTest package-install check (PreToolUse hook, Bash)

OFF BY DEFAULT. It asks the public npm / PyPI / crates.io registry whether a
package exists, which sends package names to a third-party service the project
has not approved. Off, it makes no network call and prints nothing.

Turn it on:  GATETEST_INSTALL_CHECK=1   or the plugin option install_check
On: a name that does not exist is denied; a package first published in the last
30 days or with almost no downloads asks you to confirm; an unreachable registry
is "not checked" and the install proceeds.
`;

if (require.main === module) {
  if (process.argv.includes('--help')) process.stdout.write(HELP);
  else main(run);
}

module.exports = { run, installCheckEnabled, decide };

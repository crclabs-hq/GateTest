'use strict';
/**
 * How a customer runs GateTest without installing it: the one definition of
 * the commands the CLI recap, the baseline wizard and the website print
 * (docs/onboarding-audit/05-synthesis.md §7, PR 8 — "one baseline
 * vocabulary").
 *
 * Before this file each surface typed its own: the wizard printed
 * `node bin/gatetest.js …` (a path that only exists inside this repo), the
 * recap said `gatetest --baseline`, and the quickstart piped a curl installer
 * from a private repository. A customer's CI has none of those. It has npm,
 * so every line it is told to paste starts with `npx -p @gatetest/cli`.
 *
 * Pure strings, no fs and no ambient env (the caller passes env in), so the
 * website imports it through website/app/lib/cli-invocation.js and both
 * render the same bytes.
 */

/** The npm package that ships the `gatetest` bin (package.json `name`). */
const CLI_PACKAGE = '@gatetest/cli';

/** Runs the CLI with no install step: what a CI job or a first visitor types. */
const NPX_GATETEST = `npx -p ${CLI_PACKAGE} gatetest`;

/** The onboarding wizard's arguments (bin/gatetest-baseline.js). */
const BASELINE_INIT = 'baseline --init';

/** The first local scan on the quickstart. */
const FIRST_SCAN_SUITE = 'quick';

/**
 * Days of report-only grace the wizard proposes after a baseline capture
 * (`reportOnlyUntil`, src/core/onboarding-mode.js). Policy, not a
 * measurement: the website quotes this constant rather than typing it.
 */
const REPORT_ONLY_GRACE_DAYS = 14;

/** `npx -p @gatetest/cli gatetest <args>`; no args gives the bare prefix. */
function npxCommand(args = '') {
  const rest = String(args).trim();
  return rest ? `${NPX_GATETEST} ${rest}` : NPX_GATETEST;
}

/**
 * Was this process started by `npx` (npm 7+ sets `npm_command=exec` for
 * `npx` and `npm exec`)? Then `gatetest` is not on the operator's PATH and
 * a hint that says `gatetest …` would fail with "command not found".
 */
function invokedViaNpx(env = {}) {
  return env.npm_command === 'exec';
}

/** The command prefix a recap hint should print for this invocation. */
function cliPrefix(env = {}) {
  return invokedViaNpx(env) ? NPX_GATETEST : 'gatetest';
}

/**
 * The CI line that enforces on NEW findings once `.gatetest/baseline.json`
 * is committed. `projectArg` is the project's path relative to the
 * repository root; '' or '.' (the root itself) leaves `--project` out,
 * because a CI job already starts there.
 */
function ciScanLine({ suite = 'standard', projectArg = '' } = {}) {
  const project = projectArg && projectArg !== '.' ? ` --project ${projectArg}` : '';
  return npxCommand(`--suite ${suite} --sarif --junit --parallel${project}`);
}

module.exports = {
  CLI_PACKAGE,
  NPX_GATETEST,
  BASELINE_INIT,
  FIRST_SCAN_SUITE,
  REPORT_ONLY_GRACE_DAYS,
  npxCommand,
  ciScanLine,
  invokedViaNpx,
  cliPrefix,
};

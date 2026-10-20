'use strict';

/**
 * The worst case of a healthy secrets apply, READ FROM THE DEPLOY SCRIPTS —
 * every timed wait between platform.env being written and the old process
 * leaving service (the proxy switch verified), so the medic's
 * SECRETS_APPLY_WORST_CASE can be compared term by term against the code
 * that actually runs on the box.
 *
 * The chain: gatetest-secrets-apply.service → secrets-apply.sh (flock, the
 * active-commit curl) → exec blue-green-restart.sh (the PREV_BODY curl, the
 * health loop, the route checks) → switch-proxy.sh (the verify loop). After
 * the switch verifies, the new process serves; the post-switch smoke and the
 * old unit's stop do not keep the old process in front of the medic.
 *
 * It is also an inventory: every curl, sleep and flock on a code line of
 * those segments must be one this model names, every curl must carry `-m`,
 * and no other blocking command (timeout, wait, read) may appear. A wait
 * added to a script without being added to the bound throws here, so the
 * test fails before the medic pages a healthy restart.
 *
 * Review of #6528 (2026-10-16): the bound read only flock -w and the health
 * timeout (1920 s) while the scripts' own worst case was about 2070 s — an
 * apply 1921 s old paged "restart overdue" with a healthy restart in flight.
 */
const fs = require('node:fs');
const path = require('node:path');

const DEPLOY_DIR = path.join(__dirname, '..', '..', 'scripts', 'deploy');
const SWITCH_LINE = 'if ! "$SWITCH_CMD" "$NEW_PORT"';

function readDeployScripts() {
  const read = (name) => fs.readFileSync(path.join(DEPLOY_DIR, name), 'utf8').replace(/\r\n/g, '\n');
  return {
    apply: read('secrets-apply.sh'),
    restart: read('blue-green-restart.sh'),
    switchProxy: read('switch-proxy.sh'),
    unit: read('systemd/gatetest-secrets-apply.service'),
  };
}

/** Code lines only: full-line comments carry words like "wait" and "sleep". */
function codeLines(text) {
  return text.split('\n').filter((l) => l.trim() !== '' && !/^\s*#/.test(l));
}

function must(match, what) {
  if (!match) throw new Error(`deploy scripts: ${what}`);
  return match;
}

/** `NAME="${ENV_NAME:-default}"` at the start of a line → default. */
function envDefault(text, name) {
  const re = new RegExp(`^${name}="\\$\\{[A-Z0-9_]+:-([^}]*)\\}"`, 'm');
  return must(re.exec(text), `no ${name} default`)[1];
}

/**
 * `word` in command position — line start, after ; | & $( if ! then do
 * else — so a log line that merely mentions "wait" or "curl" is not a wait.
 */
function runs(word) {
  return new RegExp(String.raw`(^\s*|[;|&]\s*|\$\(\s*|\bif\s+!?\s*|\b(?:then|do|else)\s+)` + word + String.raw`\b`);
}

/** Every curl on a code line, each with its `-m` cap; an uncapped curl throws. */
function curls(lines, where) {
  return lines
    .filter((l) => runs('curl').test(l))
    .map((l) => ({ line: l, max: Number(must(/\s-m\s+(\d+(?:\.\d+)?)/.exec(l), `curl without -m in ${where}: ${l.trim()}`)[1]) }));
}

/** Exactly one curl matching `marker` in a segment's curl list. */
function theCurl(list, marker, where) {
  const hits = list.filter((c) => marker.test(c.line));
  must(hits.length === 1, `expected one ${marker} curl in ${where}, found ${hits.length}`);
  return hits[0].max;
}

function inventory(lines, where, { curlCount, sleeps, flocks }) {
  const blocking = lines.filter((l) => runs('(?:timeout|wait|read)').test(l));
  must(blocking.length === 0, `a blocking command the bound does not model in ${where}: ${blocking.map((l) => l.trim()).join(' | ')}`);
  const c = curls(lines, where);
  must(c.length === curlCount, `${where} has ${c.length} curl calls, the bound models ${curlCount}`);
  const s = lines.filter((l) => runs('sleep').test(l)).map((l) => l.trim());
  must(JSON.stringify(s) === JSON.stringify(sleeps), `${where} sleeps ${JSON.stringify(s)}, the bound models ${JSON.stringify(sleeps)}`);
  const f = lines.filter((l) => runs('flock').test(l)).length;
  must(f === flocks, `${where} has ${f} flock calls, the bound models ${flocks}`);
  return c;
}

/**
 * Same keys as SECRETS_APPLY_WORST_CASE in website/app/lib/medic/cases.js.
 * `scripts` is injectable so the control can hand it an edited script.
 */
function deployWorstCase(scripts = readDeployScripts()) {
  const { apply, restart, switchProxy } = scripts;
  must(/exec \/bin\/bash "\$APP_DIR\/scripts\/deploy\/blue-green-restart\.sh"/.test(apply), 'secrets-apply.sh no longer execs blue-green-restart.sh');
  must(restart.includes('PULL_DEPLOY_PROXY_SWITCH_CMD:-$APP_DIR/scripts/deploy/switch-proxy.sh'), 'blue-green-restart.sh no longer defaults to switch-proxy.sh');
  const cut = restart.indexOf(SWITCH_LINE);
  must(cut > 0, `blue-green-restart.sh has no \`${SWITCH_LINE}\``);

  const applyLines = codeLines(apply);
  const restartLines = codeLines(restart.slice(0, cut));
  const switchLines = codeLines(switchProxy);
  const applyCurls = inventory(applyLines, 'secrets-apply.sh', { curlCount: 1, sleeps: [], flocks: 1 });
  const restartCurls = inventory(restartLines, 'blue-green-restart.sh before the switch', {
    curlCount: 3,
    sleeps: ['sleep "$HEALTH_INTERVAL_S"'],
    flocks: 0,
  });
  const switchCurls = inventory(switchLines, 'switch-proxy.sh', { curlCount: 1, sleeps: ['sleep "$INTERVAL_S"'], flocks: 0 });

  return {
    lockWaitSeconds: Number(must(/flock -w (\d+) 200/.exec(apply), 'no `flock -w N 200` in secrets-apply.sh')[1]),
    activeCommitCurlSeconds: theCurl(applyCurls, /ACTIVE_PORT/, 'secrets-apply.sh'),
    prevCommitCurlSeconds: theCurl(restartCurls, /PREV_BODY/, 'blue-green-restart.sh'),
    healthTimeoutSeconds: Number(envDefault(restart, 'HEALTH_TIMEOUT_S')),
    healthCurlSeconds: theCurl(restartCurls, /^\s*if ! BODY=.*NEW_PORT/, 'blue-green-restart.sh'),
    healthIntervalSeconds: Number(envDefault(restart, 'HEALTH_INTERVAL_S')),
    routeCheckCount: envDefault(restart, 'ROUTE_CHECKS').trim().split(/\s+/).length,
    routeCurlSeconds: theCurl(restartCurls, /ROUTE_CODE/, 'blue-green-restart.sh'),
    switchVerifyAttempts: Number(envDefault(switchProxy, 'ATTEMPTS')),
    switchVerifyCurlSeconds: switchCurls[0].max,
    switchVerifyIntervalSeconds: Number(envDefault(switchProxy, 'INTERVAL_S')),
  };
}

/** systemd's own kill for the apply unit: no apply outlives it. */
function applyUnitTimeoutSeconds(scripts = readDeployScripts()) {
  return Number(must(/^TimeoutStartSec=(\d+)$/m.exec(scripts.unit), 'no TimeoutStartSec in gatetest-secrets-apply.service')[1]);
}

module.exports = { deployWorstCase, applyUnitTimeoutSeconds, readDeployScripts, SWITCH_LINE };

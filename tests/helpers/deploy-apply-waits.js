'use strict';

/**
 * The worst case of a healthy secrets apply, READ FROM THE DEPLOY SCRIPTS AND
 * THE WEB UNIT — every timed wait between platform.env being written and the
 * old process leaving service, so the medic's SECRETS_APPLY_WORST_CASE can be
 * compared term by term against the code that actually runs on the box.
 *
 * The chain on gatetest-1 (one web unit, restarted in place; the blue/green
 * cutover of the retired box 161 is gone): gatetest-secrets-apply.service →
 * secrets-apply.sh (the flock) → exec blue-green-restart.sh (`systemctl
 * restart gatetest-web`). The old process leaves service when systemd's
 * SIGTERM-then-SIGKILL stop finishes, bounded by the unit's TimeoutStopSec
 * (infra/systemd/gatetest-web.service).
 *
 * It is also an inventory: every curl, sleep and flock on a code line of
 * those scripts must be one this model names (none but the one flock), and no
 * other blocking command (timeout, wait, read) may appear. A wait added to a
 * script without being added to the bound throws here, so the test fails
 * before the medic pages a healthy restart.
 *
 * Review of #6528 (2026-10-16): the bound read only flock -w and the health
 * timeout while the scripts' own worst case was larger — an apply 1921 s old
 * paged "restart overdue" with a healthy restart in flight. The lesson stands:
 * every wait, not the first two, is a term.
 */
const fs = require('node:fs');
const path = require('node:path');

const DEPLOY_DIR = path.join(__dirname, '..', '..', 'scripts', 'deploy');
// The one action the restart script takes; the medic test inserts waits before it.
const RESTART_LINE = 'systemctl restart "$UNIT"';
const WEB_UNIT_PATH = path.join(__dirname, '..', '..', 'infra', 'systemd', 'gatetest-web.service');

function readDeployScripts() {
  const read = (name) => fs.readFileSync(path.join(DEPLOY_DIR, name), 'utf8').replace(/\r\n/g, '\n');
  return {
    apply: read('secrets-apply.sh'),
    restart: read('blue-green-restart.sh'),
    unit: read('systemd/gatetest-secrets-apply.service'),
    webUnit: fs.readFileSync(WEB_UNIT_PATH, 'utf8').replace(/\r\n/g, '\n'),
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
  const { apply, restart, webUnit } = scripts;
  must(/exec \/bin\/bash "\$APP_DIR\/scripts\/deploy\/blue-green-restart\.sh"/.test(apply), 'secrets-apply.sh no longer execs blue-green-restart.sh');
  must(restart.includes(RESTART_LINE), `blue-green-restart.sh has no \`${RESTART_LINE}\``);
  must(envDefault(restart, 'UNIT') === 'gatetest-web', 'blue-green-restart.sh no longer restarts the gatetest-web unit the model reads');

  const applyCurls = inventory(codeLines(apply), 'secrets-apply.sh', { curlCount: 0, sleeps: [], flocks: 1 });
  inventory(codeLines(restart), 'blue-green-restart.sh', { curlCount: 0, sleeps: [], flocks: 0 });
  must(applyCurls.length === 0, 'secrets-apply.sh grew a curl');

  return {
    lockWaitSeconds: Number(must(/flock -w (\d+) 200/.exec(apply), 'no `flock -w N 200` in secrets-apply.sh')[1]),
    restartStopSeconds: Number(must(/^TimeoutStopSec=(\d+)$/m.exec(webUnit), 'no TimeoutStopSec in infra/systemd/gatetest-web.service')[1]),
  };
}

/** systemd's own kill for the apply unit: no apply outlives it. */
function applyUnitTimeoutSeconds(scripts = readDeployScripts()) {
  return Number(must(/^TimeoutStartSec=(\d+)$/m.exec(scripts.unit), 'no TimeoutStartSec in gatetest-secrets-apply.service')[1]);
}

module.exports = { deployWorstCase, applyUnitTimeoutSeconds, readDeployScripts, RESTART_LINE };

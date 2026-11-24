'use strict';

/**
 * deploy-lag — is production on Merjax main, and if not, for how long has main
 * been green? One definition, used by scripts/ops/deploy-lag.js (CLI, Stop hook)
 * and /api/platform-status (`deploy`).
 *
 * Why: production sat on 16e1e12c for 4+ hours while main moved on and nothing
 * said so (the deployer waited silently on a CI lookup that found 0 runs).
 *
 * Three states, never a silent pass (Doctrine 1):
 *   ok          live == main, or main went green less than THRESHOLD_MINUTES ago
 *   behind      main has been green THRESHOLD_MINUTES or more and live differs
 *   not_checked a source could not be read (`reason` says which)
 */

const THRESHOLD_MINUTES = 30;
const LIVE_URL = 'https://gatetest.io/api/platform-status';
const FORGE = 'https://merjax.com/api/v2/repos/ccantynz/gatetest';
const GATE_NAME = 'CI — merge gate';
// The same credential pull-deploy.sh reads on the box (its default path and variable); one name here.
const { merjaxEnv } = require('./git-host-config');

const TOKEN_FILE_DEFAULT = '/etc/gatetest/gluecron-ci-read.token'; // retired-ok: the box file keeps its pre-rename name

/** The forge read token: MERJAX_PAT (alias GLUECRON_PAT; retired-ok: compatibility env name), else the pull-deploy token file; '' when neither is readable. */
function forgeToken(env = process.env, readFile = require('fs').readFileSync) {
  const pat = merjaxEnv('PAT', env);
  if (pat) return pat.trim();
  try {
    return String(readFile(env.PULL_DEPLOY_GLUECRON_TOKEN_FILE || TOKEN_FILE_DEFAULT, 'utf8')).trim(); // retired-ok: compatibility env name
  } catch {
    return '';
  }
}

async function getJson(fetchImpl, url, { headers, timeoutMs, init }) {
  const res = await fetchImpl(url, { ...(init || {}), headers, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

const notChecked = (source, err) => ({
  state: 'not_checked',
  live: null,
  main: null,
  behind_minutes: null,
  reason: `${source} unreadable: ${err && err.message ? err.message : String(err)}`,
  code: 'unreadable',
});

/**
 * @param {{fetchImpl?: Function, now?: Date, pat?: string, timeoutMs?: number,
 *          liveUrl?: string, liveCommit?: string, forge?: string, init?: object}} [opts]
 *   `init` is merged into the Merjax requests only (the website passes a revalidate hint).
 */
async function readDeployLag(opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const now = opts.now || new Date();
  const timeoutMs = opts.timeoutMs || 8000;
  const pat = opts.pat === undefined ? forgeToken() : opts.pat;
  if (!pat) {
    return { state: 'not_checked', live: null, main: null, behind_minutes: null, code: 'no_forge_token', reason: 'no forge token (MERJAX_PAT / GLUECRON_PAT or the pull-deploy token file); the forge answers 404 without one' }; // retired-ok: compatibility env name
  }
  const forge = opts.forge || FORGE;
  const auth = pat ? { authorization: `Bearer ${pat}` } : {};
  const headers = { accept: 'application/json', ...auth };

  let live = opts.liveCommit || null;
  try {
    if (live) throw Object.assign(new Error('given'), { given: true });
    const body = await getJson(fetchImpl, opts.liveUrl || LIVE_URL, { headers: { accept: 'application/json' }, timeoutMs });
    live = body && body.commit;
    if (typeof live !== 'string' || !/^[0-9a-f]{7,40}$/.test(live)) throw new Error('no commit field in the answer');
  } catch (err) {
    if (!err.given) return notChecked('live /api/platform-status', err);
  }

  let main;
  try {
    const body = await getJson(fetchImpl, `${forge}/commits?ref=main&limit=1`, { headers, timeoutMs, init: opts.init });
    main = Array.isArray(body) && body[0] ? body[0].sha : null;
    if (typeof main !== 'string' || !/^[0-9a-f]{40}$/.test(main)) throw new Error('no sha in the answer');
  } catch (err) {
    return { ...notChecked('Merjax main head', err), live };
  }
  if (main.startsWith(live) || live.startsWith(main)) return { state: 'ok', live, main, behind_minutes: 0, code: null };

  let greenAt = null;
  try {
    const body = await getJson(fetchImpl, `${forge}/actions/runs?head_sha=${main}`, { headers, timeoutMs, init: opts.init });
    if (!body || !Array.isArray(body.workflow_runs)) throw new Error('no workflow_runs array');
    const greens = body.workflow_runs.filter((r) => r && r.name === GATE_NAME && r.head_sha === main
      && r.status === 'success' && r.conclusion === 'success');
    const times = greens.map((r) => Date.parse(r.updated_at || r.created_at)).filter(Number.isFinite);
    if (times.length) greenAt = Math.min(...times);
  } catch (err) {
    return { ...notChecked('Merjax CI runs', err), live, main };
  }
  // No green merge-gate run on main's head (or no run at all): we cannot tell, and that is the incident's shape.
  if (greenAt === null) {
    return { state: 'not_checked', live, main, behind_minutes: null, code: 'no_green_gate_run', reason: 'main has no green merge-gate run (none, or the runs list is empty)' };
  }

  const minutes = Math.max(0, Math.floor((now.getTime() - greenAt) / 60000));
  return { state: minutes >= THRESHOLD_MINUTES ? 'behind' : 'ok', live, main, behind_minutes: minutes, code: null };
}

/** The one-line verdict and the process exit code (0 ok, 1 behind, 3 not_checked). */
function describe(r) {
  if (r.state === 'ok') return { code: 0, line: `ok: live ${String(r.live).slice(0, 8)}, main ${String(r.main).slice(0, 8)}${r.note ? ` (${r.note})` : ''}` };
  if (r.state === 'behind') {
    return { code: 1, line: `behind: main has been green ${r.behind_minutes} min and live differs (live ${r.live}, main ${r.main})` };
  }
  return { code: 3, line: `not_checked: ${r.reason}` };
}

module.exports = { readDeployLag, forgeToken, describe, THRESHOLD_MINUTES, LIVE_URL, FORGE, GATE_NAME };

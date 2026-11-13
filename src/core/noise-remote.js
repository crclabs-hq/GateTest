'use strict';
/**
 * Website dismissals as an extra softening source for the noise model
 * (GT-F.44 part 2).
 *
 * A dismissal made on gatetest.io by the owner of GATETEST_API_KEY softens the
 * same module here. The server returns that owner's rule ids and counts only
 * (website/app/lib/noise-dismissals.js); this file asks for them, once per
 * process, and hands the model a per-module count.
 *
 * Network happens ONLY when all of these hold, otherwise nothing is sent and
 * the output is identical to a build without this file:
 *   - GATETEST_API_KEY is set to a single printable token,
 *   - telemetry is allowed (the same switches as everything else:
 *     GATETEST_NO_TELEMETRY, GATETEST_TELEMETRY, .gatetest.json),
 *   - the target is the telemetry host (or GATETEST_TELEMETRY_ALLOW_HOST=1,
 *     in which case the key is still withheld, as for uploads).
 *
 * noise-model.js is synchronous and runs in the runner's constructor, so the
 * fetch runs in a short-lived child `node` (this same file, `--fetch`) with a
 * hard timeout. The key travels on the child's stdin, never argv or env, never
 * logged. Any failure is a not-checked reason, never a thrown error.
 */

const { spawnSync } = require('child_process');
const { apiBaseUrl } = require('./site-url');

const REASON_PREFIX = 'website dismissals: ';
const PATH = '/api/noise/dismissals';
const TIMEOUT_MS = 3000;
const MAX_RULES = 500;
const RULE_SHAPE = /^[A-Za-z0-9_.-]+(:[A-Za-z0-9_.-]+){0,3}$/;

let _runner = null; // test seam only
const _memo = new Map(); // per CLI process only: one fetch per scan, not state across requests

/**
 * Where to ask and with which key, or null when no call may be made.
 * Pure: takes the environment.
 */
function resolveRemote(projectRoot, env = process.env) {
  const raw = typeof env.GATETEST_API_KEY === 'string' ? env.GATETEST_API_KEY.trim() : '';
  if (!raw || !/^[\x21-\x7e]{8,200}$/.test(raw)) return null;
  let telemetry;
  let uploader;
  try {
    telemetry = require('./scan-telemetry').resolveTelemetry(projectRoot, env);
    uploader = require('./telemetry-uploader');
  } catch { return null; } // error-ok: cannot prove the switches, so no call
  if (!telemetry.enabled) return null;
  const url = `${apiBaseUrl(env)}${PATH}`;
  const host = new URL(url).host;
  if (host !== uploader.TELEMETRY_HOST) return null;
  return { url, key: raw };
}

/** Validate a server body into { byModule } or a fixed not-checked reason. */
function parseBody(body) {
  if (!body || typeof body !== 'object') return { reason: 'unexpected answer' };
  if (body.status === 'not_checked') return { reason: 'the website could not read them' };
  if (body.status !== 'ok' || !Array.isArray(body.rules)) return { reason: 'unexpected answer' };
  const byModule = {};
  for (const r of body.rules.slice(0, MAX_RULES)) {
    if (!r || typeof r.rule !== 'string' || !RULE_SHAPE.test(r.rule)) continue;
    const n = Number(r.count);
    if (!Number.isInteger(n) || n < 1 || n > 1e6) continue;
    const mod = r.rule.split(':')[0];
    byModule[mod] = (byModule[mod] || 0) + n;
  }
  return { byModule };
}

/** Async fetch of the answer body; throws a fixed-text Error on any failure. */
async function fetchBody(url, key, timeoutMs = TIMEOUT_MS - 500) {
  let res;
  try {
    res = await fetch(url, {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch { throw new Error('unreachable'); } // error-ok: fixed text only
  if (res.status === 401 || res.status === 403) throw new Error('key not accepted');
  let body = null;
  try { body = await res.json(); } catch { /* handled below */ } // error-ok
  if (!res.ok && !(body && body.status === 'not_checked')) throw new Error(`answered HTTP ${res.status}`);
  return body;
}

/** The default synchronous runner: a child node running `--fetch`. */
function runChild({ url, key }) {
  const child = spawnSync(process.execPath, [__filename, '--fetch'], {
    input: JSON.stringify({ url, key }), // stdin: never argv, never a logged env
    env: {},
    encoding: 'utf-8',
    timeout: TIMEOUT_MS,
    maxBuffer: 1 << 20,
  });
  if (child.error) return { error: 'timed out or could not start' };
  try { return JSON.parse(child.stdout); } catch { return { error: 'no usable answer' }; } // error-ok
}

/**
 * @param {string} projectRoot
 * @param {{env?: object, run?: Function}} [opts]  run: test seam, ({url,key}) => {body}|{error}
 * @returns {{state: 'skipped'|'ok'|'not_checked', byModule: Record<string, number>, reason: string|null}}
 */
function remoteDismissals(projectRoot, opts = {}) {
  const env = opts.env || process.env;
  const target = resolveRemote(projectRoot, env);
  if (!target) return { state: 'skipped', byModule: {}, reason: null };
  const memoKey = `${projectRoot}\0${target.url}`;
  if (!opts.run && !_runner && _memo.has(memoKey)) return _memo.get(memoKey);
  let out;
  try {
    const got = (opts.run || _runner || runChild)(target);
    const parsed = got && got.body !== undefined ? parseBody(got.body) : { reason: (got && got.error) || 'no usable answer' };
    out = parsed.byModule
      ? { state: 'ok', byModule: parsed.byModule, reason: null }
      : { state: 'not_checked', byModule: {}, reason: parsed.reason };
  } catch { out = { state: 'not_checked', byModule: {}, reason: 'no usable answer' }; } // error-ok
  if (!opts.run && !_runner) _memo.set(memoKey, out);
  return out;
}

function _resetForTests(runner) { _memo.clear(); _runner = runner || null; }

if (require.main === module && process.argv[2] === '--fetch') {
  let req = {};
  try { req = JSON.parse(require('fs').readFileSync(0, 'utf-8')); } catch { /* error-ok: fetchBody then fails with a fixed reason */ }
  fetchBody(String(req.url || ''), String(req.key || ''))
    .then((body) => { process.stdout.write(JSON.stringify({ body })); })
    .catch((e) => { process.stdout.write(JSON.stringify({ error: e && e.message ? e.message : 'failed' })); });
}

module.exports = { REASON_PREFIX, remoteDismissals, resolveRemote, parseBody, fetchBody, _resetForTests };

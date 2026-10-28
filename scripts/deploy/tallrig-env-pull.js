#!/usr/bin/env node
'use strict';
/**
 * tallrig-env-pull.js — the box pulls GateTest's runtime secrets from Tallrig.
 *
 * Run by gatetest-env-pull.service (timer every 5 min, plus the .path unit
 * when the admin panel touches .pull-request). Docs: docs/ops/tallrig-env-pull.md.
 *
 *   1. whoami first: the key's tenant slug must equal GATETEST_TALLRIG_TENANT
 *      (default "gatetest"). A Tallrig key resolves to its owner's OLDEST
 *      tenant, which may be another product, so a mismatch (or a whoami with
 *      no tenant identity) pulls NOTHING and writes NOTHING.
 *   2. GET /api/platform/self/env, 10 s timeout, TLS verification on. It
 *      returns the tenant's secrets PLUS the owner's account-level rows (which
 *      every tenant of that owner receives), so only names in GateTest's env
 *      catalogue (or GATETEST_TALLRIG_EXTRA_NAMES) are accepted.
 *   3. Validate every entry; a refused entry is listed and skipped, never fatal.
 *      A catalogued name whose Tallrig VALUE is invalid (value_*) keeps its last
 *      good value on the box, like an `unreadable` name, and is still listed.
 *   4. ok:true with a valid map is authoritative: a name absent from it (and
 *      not in `unreadable`) leaves the box. Dropping ALL or more than half of
 *      the current keys is refused (`would_drop_keys`) unless the pull-request
 *      file says exactly `allow-drop` (one-shot, ten minutes).
 *   5. Write ENV_FILE atomically, only when the entries changed (compared as
 *      entries, not bytes; no timestamp inside the file), so an unchanged pull
 *      never wakes the apply path unit and never restarts the site.
 *   6. After every real attempt write STATUS_FILE: names and fingerprints,
 *      never a value.
 *
 * `--dry-run` runs steps 1-4 and writes NOTHING (no env file, no status file,
 * no consumed confirmation) and prints names and reasons: see
 * tallrig-env-pull-dryrun.js. It honours the rate limit but never records an attempt.
 *
 * It prints reason codes and counts only: never a value, never the key.
 * Paths and the status shape come from the contract (one definition).
 */

const fs = require('node:fs');
const path = require('node:path');

const LIB = path.join(__dirname, '..', '..', 'website', 'app', 'lib');
const contract = require(path.join(LIB, 'secrets', 'tallrig-pull-contract.js'));
const { escapeValue, parseEnvFile } = require(path.join(LIB, 'secrets', 'render-env.js'));
const { NAME_RE, checkValue, isReserved } = require(path.join(LIB, 'secrets', 'reserved.js'));
const { tierOf } = require(path.join(LIB, 'env-catalogue.js'));
const { fingerprint } = require(path.join(LIB, 'secrets', 'crypto.js'));
const { platformEnv, platformEnvNames, PLATFORM_API_URL } = require(path.join(LIB, 'platform-config.js'));
const dry = require('./tallrig-env-pull-dryrun.js');

const WHOAMI_PATH = '/api/platform/whoami';
const SELF_ENV_PATH = '/api/platform/self/env';
const TENANT_ENV = 'GATETEST_TALLRIG_TENANT';
const DEFAULT_TENANT = 'gatetest';
const TIMEOUT_MS = 10000;
const MIN_INTERVAL_MS = 120000; // budget: timer 2 + pull-now 5 + boot 1 = about 8 per 10 min (Tallrig alarms above 20)
const EXTRA_NAMES_ENV = 'GATETEST_TALLRIG_EXTRA_NAMES';
const CONFIRM_DROP = 'allow-drop';
const CONFIRM_TTL_MS = 10 * 60 * 1000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;

/** The slug the key must resolve to. */
function expectedTenant(env = process.env) {
  const v = typeof env[TENANT_ENV] === 'string' ? env[TENANT_ENV].trim().toLowerCase() : '';
  return v || DEFAULT_TENANT;
}

/** Names the box needs BEFORE it can pull (or that are the mail transport's own): Tallrig may never overwrite them. */
function bootstrapNames() {
  return new Set([
    ...platformEnvNames('ENV_PULL_KEY'), ...platformEnvNames('API_KEY'), ...platformEnvNames('API_URL'),
    'NEXT_PUBLIC_PLATFORM_API_URL', TENANT_ENV, EXTRA_NAMES_ENV, 'GATETEST_UNIT_ENV_DIR',
    // scripts/deploy/tick.sh reads CRON_SECRET from .env.local only; a Tallrig value
    // would reach the web app but not the tick timers, and every tick would 401.
    'CRON_SECRET',
  ]);
}

/** Extra names the box owner allows beyond the catalogue: box config only, never from Tallrig. */
function extraNames(env = process.env) {
  const raw = typeof env[EXTRA_NAMES_ENV] === 'string' ? env[EXTRA_NAMES_ENV] : '';
  return new Set(raw.split(',').map((n) => n.trim()).filter((n) => NAME_RE.test(n)));
}

/** The API origin: https only (a key never travels in clear), loopback http allowed for tests. */
function apiOrigin(env = process.env) {
  const raw = platformEnv('API_URL', env) || env.NEXT_PUBLIC_PLATFORM_API_URL || PLATFORM_API_URL;
  try {
    const u = new URL(/^https?:\/\//i.test(String(raw).trim()) ? String(raw).trim() : `https://${String(raw).trim()}`);
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
    return u.protocol === 'https:' || (u.protocol === 'http:' && loopback) ? u.origin : null;
  } catch {
    return null;
  }
}

/**
 * Tallrig's whoami returns {ok, tenant:{name, slug, plan, status}, services,
 * keyScoped}. The identity compared is tenant.slug (unique; name is free text).
 * @returns {{ok:true, tenant:string} | {ok:false, reason:'tenant_unverifiable'|'tenant_mismatch'}}
 */
function checkTenant(body, expected) {
  const slug = body && body.ok === true && body.tenant && typeof body.tenant.slug === 'string'
    ? body.tenant.slug.trim().toLowerCase() : '';
  if (!slug) return { ok: false, reason: 'tenant_unverifiable' };
  return slug === expected ? { ok: true, tenant: slug } : { ok: false, reason: 'tenant_mismatch' };
}

/**
 * Split Tallrig's env map into accepted entries and refused ones.
 * @returns {{accepted: Map<string,string>, refused: Array<{name:string, reason:string}>}}
 */
function validateEntries(envMap, { boot = bootstrapNames(), extras = new Set() } = {}) {
  const accepted = new Map();
  const refused = [];
  for (const name of Object.keys(envMap).sort()) {
    const value = envMap[name];
    let reason = null;
    if (!NAME_RE.test(name)) reason = 'invalid_name';
    else if (isReserved(name)) reason = 'reserved_name';
    else if (boot.has(name)) reason = 'bootstrap_name';
    else if (tierOf(name) === null && !extras.has(name)) reason = 'not_in_catalogue';
    else if (typeof value !== 'string') reason = 'value_not_string';
    else { const c = checkValue(value); if (!c.ok) reason = c.error; }
    if (reason) refused.push({ name: String(name).slice(0, 80), reason });
    else accepted.set(name, value);
  }
  return { accepted, refused };
}

/** The env file text: same quoting as render-env.js, no timestamp (entries decide "changed"). */
function renderTallrigEnv(entries) {
  const lines = ['# GateTest runtime secrets: pulled from Tallrig by scripts/deploy/tallrig-env-pull.js. DO NOT EDIT BY HAND.'];
  for (const name of [...entries.keys()].sort()) lines.push(`${name}="${escapeValue(name, entries.get(name))}"`);
  return `${lines.join('\n')}\n`;
}

function sameEntries(a, b) {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (!b.has(k) || b.get(k) !== v) return false;
  return true;
}

/** Temp file in the same dir, 0600, fsync, rename. The rename is what path units see. */
function atomicWrite(file, text) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, text);
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      const st = fs.statSync(dir);
      fs.fchownSync(fd, st.uid, st.gid);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, file);
  } catch (err) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* already closed */ } }
    try { fs.unlinkSync(tmp); } catch { /* nothing to remove */ }
    throw err;
  }
}

/** @returns {Map<string,string>|null} null when the file exists but cannot be read */
function readEntries(file) {
  try { return parseEnvFile(fs.readFileSync(file, 'utf8')); } catch (err) {
    return err && err.code === 'ENOENT' ? new Map() : null;
  }
}

function readStatus(file, nowMs = Date.now()) {
  try { return contract.parseStatus(JSON.parse(fs.readFileSync(file, 'utf8')), nowMs); } catch { return contract.parseStatus(null, nowMs); }
}

function httpReason(status) {
  if (status === 401 || status === 403 || status === 429) return `http_${status}`;
  return status >= 500 ? 'http_5xx' : 'http_4xx';
}

const isTimeout = (e) => !!e && (e.name === 'TimeoutError' || e.name === 'AbortError');

/** GET json with the platform key. TLS is whatever fetch does by default: verified. */
async function getJson(fetchImpl, url, key, timeoutMs) {
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${key}`, accept: 'application/json', 'user-agent': 'gatetest-env-pull' },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false, reason: httpReason(res.status) };
    const text = await res.text();
    if (text.length > MAX_BODY_BYTES) return { ok: false, reason: 'bad_json' };
    const body = JSON.parse(text);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, reason: 'bad_json' };
    return { ok: true, body };
  } catch (err) {
    if (isTimeout(err)) return { ok: false, reason: 'timeout' };
    return { ok: false, reason: err instanceof SyntaxError ? 'bad_json' : 'network' };
  }
}

function statusDoc(fields) {
  const keys = fields.keys.map((k) => ({ name: k.name, fingerprint: k.fingerprint }));
  return { schema: contract.SCHEMA_VERSION, wouldDrop: [], ...fields, keys };
}

const fingerprints = (entries) => [...entries.keys()].sort().map((name) => ({ name, fingerprint: fingerprint(entries.get(name)) }));

/** More than half of the current keys (or all of them) leaving at once is not applied unasked. */
function dropGuard(current, final) {
  const dropped = [...current.keys()].filter((n) => !final.has(n)).sort();
  return { dropped, block: current.size > 0 && dropped.length * 2 > current.size };
}

/**
 * The panel's confirm button writes `allow-drop` into the pull-request file.
 * Any real attempt that sees it consumes it (so it never authorises a later
 * pull); it only counts while fresh. Other content is a plain pull-now marker.
 * A dry run peeks (consume=false): it must leave the confirmation for the real pull.
 */
function consumeConfirm(file, nowMs, consume = true) {
  let text; let mtimeMs;
  try {
    const fd = fs.openSync(file, 'r'); // one descriptor for stat and read: no check-then-use gap
    try { mtimeMs = fs.fstatSync(fd).mtimeMs; text = fs.readFileSync(fd, 'utf8'); } finally { fs.closeSync(fd); }
  } catch { return false; }
  if (text.trimEnd() !== CONFIRM_DROP) return false;
  if (consume) { try { fs.unlinkSync(file); } catch { /* the next attempt retries the removal */ } }
  return nowMs - mtimeMs <= CONFIRM_TTL_MS;
}

/** A failed attempt keeps the file and the last good record; only the state and reason change. */
function failedStatus(prev, reason, nowIso) {
  return statusDoc({
    state: prev.pulledAt ? 'stale' : 'never', reason, pulledAt: prev.pulledAt, lastAttemptAt: nowIso,
    tenant: prev.tenant, keys: prev.keys, unreadable: prev.unreadable, refused: prev.refused, wouldDrop: [],
  });
}

/** Names whose last good value stays: Tallrig could not decrypt them, or their new value is invalid. */
function mergeUnreadable(accepted, keepNames, current) {
  const merged = new Map(accepted);
  for (const n of keepNames) {
    merged.delete(n);
    if (current.has(n)) merged.set(n, current.get(n));
  }
  return merged;
}

/** Fetch whoami then self/env. @returns {Promise<{ok:true, tenant:string, env:object, unreadable:string[]} | {ok:false, reason:string}>} */
async function fetchTenantEnv({ origin, key, expected, fetchImpl, timeoutMs }) {
  const who = await getJson(fetchImpl, `${origin}${WHOAMI_PATH}`, key, timeoutMs);
  if (!who.ok) return who;
  const t = checkTenant(who.body, expected);
  if (!t.ok) return t;
  const res = await getJson(fetchImpl, `${origin}${SELF_ENV_PATH}`, key, timeoutMs);
  if (!res.ok) return res;
  const { env, unreadable } = res.body;
  if (res.body.ok !== true || !env || typeof env !== 'object' || Array.isArray(env)) return { ok: false, reason: 'bad_json' };
  const names = Array.isArray(unreadable) ? unreadable.filter((n) => typeof n === 'string').slice(0, 500) : [];
  return { ok: true, tenant: t.tenant, env, unreadable: [...new Set(names)].sort() };
}

/**
 * One pull attempt. Never throws for an expected failure.
 * @returns {Promise<{state:string, reason:string|null, wrote:boolean, fetched:boolean, exitCode:number, status:object|null}>}
 */
async function pullOnce(opts = {}) {
  const env = opts.env || process.env;
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const nowMs = typeof opts.now === 'number' ? opts.now : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const files = { env: contract.envFilePath(env), status: contract.statusFilePath(env) };
  const prev = readStatus(files.status, nowMs);

  // Rate limit against the last REAL attempt; a limited run changes no file (it must not reset the window).
  const last = Date.parse(prev.lastAttemptAt || '');
  const minGap = typeof opts.minIntervalMs === 'number' ? opts.minIntervalMs : MIN_INTERVAL_MS;
  if (Number.isFinite(last) && nowMs - last >= 0 && nowMs - last < minGap) {
    return { state: prev.state, reason: 'rate_limited', wrote: false, fetched: false, exitCode: 0, status: null, ...(opts.dryRun === true ? { dryRun: true, plan: null } : {}) };
  }

  const dryRun = opts.dryRun === true;
  let plan = null; // dry run only: what a real pull would do
  const done = (status, wrote, fetched, exitCode) => {
    if (!dryRun) atomicWrite(files.status, `${JSON.stringify(status, null, 2)}\n`);
    return { state: status.state, reason: status.reason, wrote, fetched, exitCode, status, ...(dryRun ? { dryRun, plan } : {}) };
  };
  const fail = (reason, fetched = false) => done(failedStatus(prev, reason, nowIso), false, fetched, 1);

  // The dedicated pull key. Never TALLRIG_API_KEY: that is the mail transport's bearer and may be a different key.
  const key = platformEnv('ENV_PULL_KEY', env);
  const origin = apiOrigin(env);
  if (!key) return fail('no_pull_key');
  if (!origin) return fail('bad_api_url');
  const current = readEntries(files.env);
  if (!current) return fail('env_file_unreadable');

  const got = await fetchTenantEnv({ origin, key, expected: expectedTenant(env), fetchImpl, timeoutMs: opts.timeoutMs || TIMEOUT_MS });
  if (!got.ok) return fail(got.reason, true);
  // An empty map is never a success: with a prior pull it keeps the last good file (stale), without one it stays 'never'.
  if (Object.keys(got.env).length === 0) return fail('empty_response', true);

  const { accepted, refused } = validateEntries(got.env, { boot: bootstrapNames(), extras: extraNames(env) });
  // One bad edit in Tallrig must not delete a live secret: an invalid VALUE keeps the last good one, like `unreadable`.
  const keepNames = [...new Set([...got.unreadable, ...refused.filter((x) => x.reason.startsWith('value_')).map((x) => x.name)])];
  const final = mergeUnreadable(accepted, keepNames, current);
  const { dropped, block } = dropGuard(current, final);
  const confirmed = consumeConfirm(contract.pullRequestPath(env), nowMs, !dryRun);
  if (dryRun) {
    plan = dry.planDryRun({ current, final, refused, keptNames: keepNames, dropped, held: block && !confirmed, appEnv: opts.appEnv === undefined ? dry.readAppEnv(env) : opts.appEnv });
  }
  if (block && !confirmed) {
    return done(statusDoc({
      state: 'stale', reason: 'would_drop_keys', pulledAt: prev.pulledAt, lastAttemptAt: nowIso, tenant: prev.tenant || got.tenant,
      keys: fingerprints(current), unreadable: got.unreadable, refused, wouldDrop: dropped,
    }), false, true, 1);
  }
  let wrote = false;
  if (!dryRun && !sameEntries(final, current)) {
    try { atomicWrite(files.env, renderTallrigEnv(final)); wrote = true; } catch { return fail('write_failed', true); }
  }
  const partial = got.unreadable.length > 0;
  const status = statusDoc({
    state: partial ? 'stale' : 'fresh', reason: partial ? 'unreadable_keys' : null, pulledAt: nowIso, lastAttemptAt: nowIso,
    tenant: got.tenant, unreadable: got.unreadable, refused,
    keys: fingerprints(final),
  });
  return done(status, wrote, true, 0);
}

/** The dry run reads the app env file the way the unit does, so the pull key and box config come from it. */
function dryRunInputs(env) {
  const appEnv = dry.readAppEnv(env);
  return { appEnv, env: { ...(appEnv ? Object.fromEntries(appEnv) : {}), ...env } };
}

/** CLI. `--status` prints state and counts from the status file; `--dry-run` plans and writes nothing; otherwise one pull. */
async function main(argv = process.argv.slice(2), env = process.env) {
  if (argv.includes('--status')) {
    const s = readStatus(contract.statusFilePath(env));
    process.stdout.write(`[env-pull] state=${s.state} reason=${s.reason || '-'} tenant=${s.tenant || '-'} keys=${s.keys.length} unreadable=${s.unreadable.length} refused=${s.refused.length} pulledAt=${s.pulledAt || '-'}\n`);
    return s.state === 'fresh' ? 0 : 1;
  }
  const dryRun = argv.includes('--dry-run');
  const inputs = dryRun ? dryRunInputs(env) : { env };
  let r;
  try { r = await pullOnce({ ...inputs, dryRun }); } catch (err) {
    process.stderr.write(`[env-pull] cannot write under ${contract.pullDir(env)}: ${err && err.code ? err.code : 'error'}\n`);
    return 1;
  }
  if (dryRun) {
    for (const line of dry.formatReport(r)) process.stdout.write(`${line}\n`);
    return r.exitCode;
  }
  const n = (r.status && r.status.keys.length) || 0;
  process.stdout.write(`[env-pull] state=${r.state} reason=${r.reason || '-'} wrote=${r.wrote} keys=${n}\n`);
  return r.exitCode;
}

module.exports = {
  WHOAMI_PATH, SELF_ENV_PATH, TENANT_ENV, DEFAULT_TENANT, TIMEOUT_MS, MIN_INTERVAL_MS, CONFIRM_DROP,
  expectedTenant, bootstrapNames, extraNames, apiOrigin, checkTenant, validateEntries, renderTallrigEnv,
  sameEntries, atomicWrite, mergeUnreadable, dropGuard, consumeConfirm, pullOnce, main,
};

if (require.main === module) {
  main().then((code) => { process.exitCode = code; });
}

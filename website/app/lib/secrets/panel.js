'use strict';
/**
 * The admin secrets panel's service layer — what each API route does, with
 * every dependency injected (store, fs, env, paths, fetch, clock) so the whole
 * flow runs in node tests without Next, Postgres or a vendor.
 *
 * Routes (website/app/api/admin/secrets/**) only authenticate, parse, call one
 * function here and serialise the answer.
 */

const nodeFs = require('node:fs');
const nodePath = require('node:path');
const catalogue = require('../env-catalogue');
const { inspectEnvValue } = require('../env-placeholder');
const { isReserved } = require('./reserved');
const { fingerprint } = require('./crypto');
const { parseEnvFile, readHeader } = require('./render-env');
const { materialize, accessReason } = require('./materialize');
const { detectShadow } = require('./shadow');
const { probeLiveness } = require('./liveness');
const { RUNNING_STATES } = require('./running-states');

const PROOF_ON_SAVE_TIMEOUT_MS = 6000;

function errReason(err) {
  return (err && (err.reason || err.code || err.name)) || 'error';
}

/**
 * Names whose rendered line does not match the store: stored but absent from
 * the file, in the file but no longer stored, or present with a different
 * fingerprint. Sorted, names only — a value never leaves this function.
 */
function driftingNames(rows, parsed) {
  const drifting = new Set();
  const storedNames = new Set();
  for (const r of rows) {
    storedNames.add(r.name);
    if (!parsed.has(r.name) || fingerprint(parsed.get(r.name)) !== r.fingerprint) drifting.add(r.name);
  }
  for (const name of parsed.keys()) if (!storedNames.has(name)) drifting.add(name);
  return [...drifting].sort();
}

/**
 * Is the store reflected in the rendered file? Reads fingerprints only.
 * The listing route and the medic's secrets:apply-chain case both read sync
 * through this one function; `drifting` (names only) rides along when the
 * answer is out_of_sync so the medic can name what drifted.
 */
function applyStateOf(rows, unitEnvFile, fs) {
  let text;
  try {
    text = fs.readFileSync(unitEnvFile, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return rows.length ? { lastAppliedAt: null, applied: false, reason: 'target-missing' } : { lastAppliedAt: null, applied: true };
    }
    return { lastAppliedAt: null, applied: false, reason: accessReason(err) };
  }
  const header = readHeader(text);
  const parsed = parseEnvFile(text);
  const drifting = driftingNames(rows, parsed);
  const inSync = drifting.length === 0;
  return {
    lastAppliedAt: header ? header.renderedAt : null,
    applied: inSync,
    ...(inSync ? {} : { reason: 'out_of_sync', drifting }),
  };
}

/** A real environment variable name — what the env-file parser can yield is not trusted to be one. */
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;

function stateOf(name, value) {
  if (typeof value !== 'string' || !value.trim()) return 'missing';
  return inspectEnvValue(name, value).ok ? 'set' : 'placeholder';
}

function envState(name, env) {
  if (catalogue.isSet(name, env)) return 'set';
  const aliases = [name, ...(catalogue.ALIASES[name] || [])];
  return aliases.some((n) => typeof env[n] === 'string' && env[n].trim()) ? 'placeholder' : 'missing';
}

/**
 * Is the STORED value the one the running process holds? One of:
 *   'live'            — process.env[name] has the stored value (fingerprint match)
 *   'pending_restart' — stored, but the running process has no value for it,
 *                       or still holds an EARLIER stored value (a rotation):
 *                       the env file has not been applied, or the service has
 *                       not restarted since (nothing else answers in its place)
 *   'shadowed'        — stored, but a value the store's history does not
 *                       account for is in the process
 *   'not_stored'      — the panel's store holds no row for this name
 * Before 2026-10-16 the listing dropped detectShadow's `live` flag, so a
 * stored value that never reached the process read as a plain stored row
 * with shadowed:false — indistinguishable from one that is running.
 *
 * @param {object|null} row  the store's row for this name
 * @param {{ shadowed:boolean, live:boolean }} shadow  detectShadow's answer
 * @returns {'live'|'pending_restart'|'shadowed'|'not_stored'}  one of ./running-states.js
 */
function runningStateOf(row, shadow) {
  const [LIVE, PENDING, SHADOWED, NOT_STORED] = RUNNING_STATES;
  if (!row) return NOT_STORED;
  if (shadow.shadowed) return SHADOWED;
  return shadow.live ? LIVE : PENDING;
}

const SET_DETAIL_RE = /^(?:created fingerprint ([0-9a-f]{8})|fingerprint ([0-9a-f]{8})->([0-9a-f]{8}))$/;

/**
 * name → every fingerprint the store has held for it, read from the audited
 * sets (store.js writes 'created fingerprint Y' / 'fingerprint X->Y'). Lets
 * detectShadow tell a rotation waiting for its restart from a real shadow
 * (review of #6541, 2026-10-16). Fingerprints only, never a value. When the
 * audit cannot be read the map is empty: such a row stays 'shadowed' — "not
 * running" — which is never a pass.
 */
async function storedFingerprintHistory(store) {
  const out = new Map();
  let rows;
  try { rows = await store.allAudit(); } catch { return out; }
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || r.action !== 'set' || r.outcome !== 'ok' || !r.name) continue;
    const m = SET_DETAIL_RE.exec(r.detail || '');
    if (!m) continue;
    if (!out.has(r.name)) out.set(r.name, new Set());
    for (const f of m.slice(1)) if (f) out.get(r.name).add(f);
  }
  return out;
}

async function storedValue(store, name) {
  try { return { value: await store.get(name) }; } catch (err) { return { error: errReason(err) }; }
}

/**
 * GET /api/admin/secrets body.
 * @param {{ store, runtimeEnv, appEnv:Map|null, unitEnvFile:string, fs?:object }} d
 */
async function buildListing(d) {
  const fs = d.fs || nodeFs;
  const status = d.store.status();
  let rows = [];
  let storeError = status.storeError;
  try {
    rows = await d.store.list();
  } catch (err) {
    if (err && err.code === 'schema_not_checked') throw err; // the route answers 503 not_checked, not an empty panel
    storeError = storeError || `database_unavailable: ${errReason(err)}`;
  }
  const byName = new Map(rows.map((r) => [r.name, r]));
  const entries = catalogue.catalogueEntries();
  for (const r of rows) if (!catalogue.tierOf(r.name)) entries.push({ name: r.name, tier: 'custom', why: '' });
  // Every name set in the server's app env file is listed too (Craig
  // 2026-10-01: "gatetest secrets listed on the server"). Before this, a name
  // that was set on the box but neither catalogued nor stored in the panel
  // was invisible here. Old names of catalogued entries (VAPRON_* and the
  // like) are already shown under their canonical row, so they are skipped.
  // Only the NAME leaves this function; state comes from the value, never
  // the value itself.
  const listed = new Set(entries.map((e) => e.name));
  const aliasNames = new Set(Object.values(catalogue.ALIASES).flat());
  const serverOnly = [];
  for (const name of (d.appEnv ? d.appEnv.keys() : [])) {
    if (listed.has(name) || aliasNames.has(name) || !ENV_NAME_RE.test(name)) continue;
    listed.add(name);
    serverOnly.push(name);
  }
  for (const name of serverOnly.sort()) {
    entries.push({ name, tier: 'custom', why: 'set in the server env file — not in the catalogue', fromServerFile: true });
  }

  const history = rows.length ? await storedFingerprintHistory(d.store) : new Map();
  const items = [];
  for (const e of entries) {
    const row = byName.get(e.name) || null;
    let state = envState(e.name, d.runtimeEnv);
    if (e.fromServerFile && state === 'missing') state = stateOf(e.name, d.appEnv.get(e.name));
    let error;
    if (row) {
      const sv = status.storeReady ? await storedValue(d.store, e.name) : { error: storeError };
      if (sv.error) { state = 'set'; error = sv.error; } else { state = stateOf(e.name, sv.value); }
    }
    const shadow = detectShadow({
      name: e.name, storedFingerprint: row ? row.fingerprint : null, priorFingerprints: history.get(e.name),
      runtimeEnv: d.runtimeEnv, appEnv: d.appEnv,
    });
    items.push({
      name: e.name, tier: e.tier, why: e.why, state, source: shadow.source,
      shadowed: shadow.shadowed, ...(shadow.shadowWinner ? { shadowWinner: shadow.shadowWinner } : {}),
      running: runningStateOf(row, shadow),
      ...(row ? { fingerprint: row.fingerprint, updatedAt: row.updatedAt, updatedBy: row.updatedBy } : {}),
      liveness: (row && row.liveness) || 'unchecked',
      ...(row && row.lastVerifiedAt ? { lastVerifiedAt: row.lastVerifiedAt } : {}),
      reserved: isReserved(e.name),
      ...(error ? { error } : {}),
    });
  }
  return {
    storeReady: Boolean(status.storeReady && !storeError),
    ...(storeError ? { storeError } : {}),
    keyVersion: status.keyVersion,
    unitEnvPath: d.unitEnvFile,
    applyState: applyStateOf(rows, d.unitEnvFile, fs),
    items,
  };
}

/**
 * Names deleted (audited delete, outcome ok) after the file on disk was
 * rendered. A later apply may drop exactly those, so a delete whose own
 * apply failed can still reach the file — anything else missing from the
 * store is refused as would_drop_keys.
 */
async function deletedSinceRender(store, unitEnvFile, fs) {
  let renderedAt = '';
  try { renderedAt = (readHeader(fs.readFileSync(unitEnvFile, 'utf8')) || {}).renderedAt || ''; } catch { return []; }
  try {
    const rows = await store.listAudit(500);
    return rows.filter((r) => r.action === 'delete' && r.outcome === 'ok' && r.name && r.at >= renderedAt).map((r) => r.name);
  } catch {
    return [];
  }
}

const SELF_SCAN_ENV_FILE = 'self-scan.env';
const SELF_SCAN_ENV_NAMES = ['GATETEST_INTERNAL_TOKEN'];

/** Write unit-env/self-scan.env holding only the self-scan unit's credential. Never throws. */
function renderSelfScanEnv(entries, d) {
  const mine = (entries || []).filter((e) => SELF_SCAN_ENV_NAMES.includes(e.name));
  const file = nodePath.join(nodePath.dirname(d.unitEnvFile), SELF_SCAN_ENV_FILE);
  if (!mine.length) {
    // The token is no longer in the vault: a deleted credential must not stay on disk.
    try {
      (d.fs || nodeFs).unlinkSync(file);
    } catch (err) {
      if (!err || err.code !== 'ENOENT') return { applied: false, reason: 'remove_failed' };
    }
    return null;
  }
  const r = materialize({
    entries: mine, path: file,
    fs: d.fs, now: d.now, allowRemoving: SELF_SCAN_ENV_NAMES,
  });
  return r.applied ? { applied: true } : { applied: false, reason: r.reason || 'not_applied' };
}

/**
 * Re-render every stored secret and write the unit env file. Never throws.
 * @param {{ store, unitEnvFile:string, fs?:object, allowRemoving?:string[], now?:number, ctx:{actor,ip} }} d
 */
async function applyNow(d) {
  let entries;
  let result;
  try {
    entries = await d.store.readAll();
  } catch (err) {
    // Nothing is rendered: no empty env file, no partial one. A schema the ledger cannot vouch for is not_checked.
    const nc = Boolean(err && err.code === 'schema_not_checked');
    result = { applied: false, reason: nc ? 'not_checked' : 'store_unavailable', path: d.unitEnvFile, count: 0 };
  }
  if (!result) {
    const allowRemoving = [...(d.allowRemoving || []), ...(await deletedSinceRender(d.store, d.unitEnvFile, d.fs || nodeFs))];
    result = materialize({ entries, path: d.unitEnvFile, fs: d.fs, now: d.now, allowRemoving });
  }
  // The self-scan unit loads ONLY this one-line file, never platform.env: a helper unit gets
  // the single credential it signs with and nothing else (same permissions, same atomic write).
  const selfScanEnv = result.applied ? renderSelfScanEnv(entries, d) : null;
  try {
    await d.store.audit({
      actor: d.ctx.actor, action: 'apply', ip: d.ctx.ip, outcome: result.applied ? 'ok' : 'not_applied',
      detail: `count=${result.count}${result.reason ? ` reason=${result.reason}` : ''}${result.dropped ? ` dropped=${result.dropped.join(',')}` : ''}${result.staleBackup === 'remove_failed' ? ' stale_bak=remove_failed' : ''}`,
    });
  } catch {
    // The write happened (or not) regardless; say so in the answer instead of
    // failing an apply that already reached the disk.
    result = { ...result, auditWritten: false };
  }
  const out = { applied: result.applied, path: result.path, count: result.count };
  if (result.auditWritten === false) out.auditWritten = false;
  if (selfScanEnv && selfScanEnv.reason) out.selfScanEnv = selfScanEnv.reason;
  if (result.reason) out.reason = result.reason;
  if (result.reason === 'not_checked') out.state = 'not_checked';
  if (result.dropped) out.dropped = result.dropped;
  return out;
}

/** Value resolver for probes: the stored value when stored, else the runtime env. */
function resolver(store, runtimeEnv, storedNames) {
  const cache = new Map();
  return async (name) => {
    if (cache.has(name)) return cache.get(name);
    let v = runtimeEnv[name];
    if (storedNames.has(name)) {
      try { v = (await store.get(name)) ?? v; } catch { v = undefined; }
    }
    cache.set(name, v);
    return v;
  };
}

/** liveness → the audited proof outcome. Anything but a definite answer is not_checked, never ok. */
function proofOutcome(liveness, stored) {
  if (!stored) return 'not_checked';
  if (liveness === 'alive') return 'ok';
  return liveness === 'dead' ? 'failed' : 'not_checked';
}

/**
 * Audit what the proof-on-save found, as action `proof`: ok (the vendor accepted
 * the saved value), failed (it refused it) or not_checked (no definite answer,
 * or the saved value was not what was probed). The row holds the outcome and
 * the liveness word, never a value; every probed value is also passed as
 * `forbid` so a leak would be redacted. @returns {Promise<boolean>} written
 */
async function auditProof(d, liveness, stored, persisted, values) {
  try {
    await d.store.audit({
      actor: d.proofAudit.actor, action: 'proof', name: d.name, ip: d.proofAudit.ip,
      outcome: proofOutcome(liveness, stored),
      detail: `liveness=${liveness} persisted=${persisted}${stored ? '' : ' saved_value_not_probed'}`,
    }, [...values.values()]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Probe one name and persist the answer on its stored row (if any). With
 * `proofAudit: {actor, ip}` (the proof-on-save after a PUT) the outcome is also
 * written to the audit trail; the manual verify route audits itself and omits it.
 * @returns {Promise<{liveness:string, checkedAt:string, persisted:boolean, proofAudited?:boolean}>}
 */
async function verifyOne(d) {
  let storedNames = new Set();
  try { storedNames = new Set((await d.store.list()).map((r) => r.name)); } catch (e) {
    // A schema the ledger cannot vouch for is not checked: no probe of a value nobody could read (503).
    if (e && e.code === 'schema_not_checked') throw e;
    storedNames = new Set();
  }
  const resolve = resolver(d.store, d.runtimeEnv, storedNames);
  const pairs = ['STRIPE_SECRET_KEY', 'RESEND_API_KEY', 'GATETEST_APP_ID', 'GATETEST_PRIVATE_KEY', 'ANTHROPIC_API_KEY', 'AI_BASE_URL', 'AI_API_KEY'];
  const values = new Map();
  for (const n of new Set([d.name, ...pairs])) values.set(n, await resolve(n));
  const liveness = await probeLiveness(d.name, {
    get: (n) => values.get(n), fetch: d.fetch, timeoutMs: d.timeoutMs, now: d.now,
  });
  const checkedAt = new Date((d.now || Date.now)()).toISOString();
  let persisted = false;
  const stored = storedNames.has(d.name);
  if (stored) {
    try { persisted = await d.store.markVerified(d.name, liveness, checkedAt); } catch { persisted = false; }
  }
  if (!d.proofAudit) return { liveness, checkedAt, persisted };
  return { liveness, checkedAt, persisted, proofAudited: await auditProof(d, liveness, stored, persisted, values) };
}

/** Stand-in when there is no database at all: the listing still shows env state. */
function unavailableStore(reason) {
  const fail = async () => { throw Object.assign(new Error(reason), { name: 'StoreUnavailable', reason }); };
  return {
    status: () => ({ storeReady: false, storeError: reason, keyVersion: null }),
    list: fail, get: fail, readAll: fail, audit: fail, markVerified: fail,
  };
}

module.exports = { PROOF_ON_SAVE_TIMEOUT_MS, buildListing, applyNow, verifyOne, applyStateOf, runningStateOf, unavailableStore };

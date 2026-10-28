'use strict';
/**
 * Tallrig as the source of truth for runtime secrets — what the admin panel
 * knows about it (GT-F.96, Craig 2026-10-28: "use the tallrig design … push
 * through the box from the admin panel").
 *
 * The box's pull script writes names, fingerprints and the outcome of its last
 * attempt to a status file; this module READS that file through the contract
 * (./tallrig-pull-contract.js — the one definition of its paths and shape) and
 * turns it into the `source` block of GET /api/admin/secrets, a per-row
 * `origin` for the table, and the "Pull now" request.
 *
 * It never opens the env file the pull renders (tallrig.env), only checks that
 * it exists: no value from Tallrig passes through this module, so none can
 * reach the response (tests/admin-secrets-tallrig-source.test.js plants a
 * known value in a fixture env file and asserts it is absent).
 *
 * Every filesystem and clock dependency is injectable so node:test runs it
 * without a box.
 */

const nodeFs = require('node:fs');
const nodePath = require('node:path');
const crypto = require('node:crypto');
const contract = require('./tallrig-pull-contract');
const { fingerprint } = require('./crypto');
const { reasonFor, UNREADABLE_REASON } = require('./reasons');

/**
 * Tallrig's TENANT secrets page: the one GET /api/platform/self/env serves
 * (review of ADR-002 rev 2, 2026-10-28). Not /dashboard/platform-secrets,
 * which edits Tallrig's own platform keys and would change nothing here. The
 * host is never typed here: the caller passes PLATFORM_SITE_URL
 * (lib/platform-config.js).
 */
const TALLRIG_SECRETS_PATH = '/dashboard/secrets';

/** Content of the request file that lets a pull remove names (a plain request holds a timestamp). */
const ALLOW_DROP_CONTENT = 'allow-drop';

/** The runbook the "not set up" card points at (written beside the pull script). */
const SETUP_RUNBOOK = 'docs/ops/tallrig-env-pull.md';

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const FINGERPRINT_RE = /^[0-9a-f]{8,}$/i;
/** A reason code the script wrote: letters, digits and . _ - only. Anything else is not echoed. */
const CODE_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const SAFE_DETAIL_RE = /^[\w .:/-]{1,80}$/;

/** Where Tallrig's secrets page lives, from the platform's site URL; null when that is not a URL. */
function editUrl(siteUrl) {
  try {
    return new URL(TALLRIG_SECRETS_PATH, siteUrl).toString();
  } catch {
    return null;
  }
}

/** A pull reason code in plain words; the detail after a colon is kept only when it is plainly a short note. */
function pullReason(raw) {
  const r = reasonFor(typeof raw === 'string' && CODE_RE.test(raw.split(':')[0].trim()) ? raw : 'unknown', 'pull');
  const { detail, ...rest } = r;
  return detail && SAFE_DETAIL_RE.test(detail) ? { ...rest, detail } : rest;
}

/**
 * Read and normalise the status file. A missing, unreadable, unparsable or
 * wrong-version file is "never" with its own reason — never a pass.
 */
function readStatus(env, fs, parse = contract.parseStatus) {
  let text;
  try {
    text = fs.readFileSync(contract.statusFilePath(env), 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return parse(null);
    return { ...parse(null), reason: `status_unreadable: ${(err && err.code) || 'error'}` };
  }
  try {
    return parse(JSON.parse(text));
  } catch {
    return { ...parse(null), reason: 'status_unreadable: not JSON' };
  }
}

function fileExists(fs, file) {
  try { fs.accessSync(file, nodeFs.constants.F_OK); return true; } catch { return false; }
}

/** ISO time of the pending "Pull now" request file, or null when there is none. */
function pullRequestedAt(env, fs) {
  try {
    const t = fs.statSync(contract.pullRequestPath(env)).mtime;
    return t instanceof Date && !Number.isNaN(t.getTime()) ? t.toISOString() : null;
  } catch {
    return null;
  }
}

/** Only well-formed names and fingerprints leave this module. */
function cleanKeys(keys) {
  return keys.filter((k) => NAME_RE.test(k.name) && FINGERPRINT_RE.test(k.fingerprint))
    .map((k) => ({ name: k.name, fingerprint: k.fingerprint.toLowerCase().slice(0, 8) }));
}

/**
 * The `source` block of the listing. Names and fingerprints only.
 *
 * @param {{ env?:object, fs?:object, siteUrl?:string, parseStatus?:Function }} [d]
 */
function buildSource(d = {}) {
  const env = d.env || process.env;
  const fs = d.fs || nodeFs;
  let st = readStatus(env, fs, d.parseStatus);
  // Recorded as pulled, but the file systemd loads is gone: nothing is live.
  const envMissing = st.state !== 'never' && !fileExists(fs, contract.envFilePath(env));
  if (envMissing) st = { ...st, state: 'stale', reason: 'env_file_missing', keys: [] };
  const keys = st.state === 'never' ? [] : cleanKeys(st.keys);
  const unreadable = st.state === 'never' ? [] : st.unreadable.filter((n) => NAME_RE.test(n));
  const refused = st.state === 'never' ? [] : st.refused.filter((r) => NAME_RE.test(r.name));
  // Names a pull stopped for (the status file's `wouldDrop`, [] when absent).
  const wouldDrop = st.state === 'stale' && st.reason === 'would_drop_keys' && Array.isArray(st.wouldDrop)
    ? st.wouldDrop.filter((n) => typeof n === 'string' && NAME_RE.test(n)) : [];
  const requested = pullRequestedAt(env, fs);
  return {
    state: st.state,
    reason: st.state === 'fresh' ? null : pullReason(st.reason),
    pulledAt: st.pulledAt,
    lastAttemptAt: st.lastAttemptAt,
    tenant: st.tenant,
    counts: { live: keys.length, unreadable: unreadable.length, refused: refused.length },
    keys,
    wouldDrop,
    unreadable: unreadable.map((name) => ({ name, code: 'unreadable', title: UNREADABLE_REASON.title, fix: UNREADABLE_REASON.fix })),
    refused: refused.map((r) => {
      const w = reasonFor(CODE_RE.test(r.reason) ? r.reason : 'unknown', 'pull');
      return { name: r.name, code: w.code, title: w.title, fix: w.fix };
    }),
    pullRequestedAt: requested,
    editUrl: editUrl(d.siteUrl),
    runbook: SETUP_RUNBOOK,
  };
}

/**
 * Where one row's live value comes from. Fingerprints only.
 *   tallrig        — Tallrig has the name; `live` says the running process holds it
 *   local-override — the panel's own store holds it (platform.env wins over Tallrig)
 *   env-file       — only the server's .env.local line
 *   process        — a value in the process that no file here accounts for
 *   none           — not set anywhere
 */
function originOf(item, ctx) {
  const stored = item.source === 'store' || item.source === 'both';
  if (stored) return { kind: 'local-override' };
  const tr = ctx.byName.get(item.name);
  const runtimeFp = typeof ctx.runtimeEnv[item.name] === 'string' && ctx.runtimeEnv[item.name] ? fingerprint(ctx.runtimeEnv[item.name]) : null;
  if (tr) return { kind: 'tallrig', fingerprint: tr, live: runtimeFp === tr };
  if (ctx.appEnv && ctx.appEnv.has(item.name) && ctx.appEnv.get(item.name)) return { kind: 'env-file' };
  return runtimeFp ? { kind: 'process' } : { kind: 'none' };
}

/**
 * Add `origin` to every row, and a row for each name Tallrig holds that the
 * listing does not know (a name must never be invisible because it is not
 * catalogued — the 2026-10-01 server-only bug).
 *
 * @param {object[]} items  the listing's rows
 * @param {{ source:object, runtimeEnv:object, appEnv:Map|null }} d
 */
function annotateItems(items, d) {
  const byName = new Map(d.source.keys.map((k) => [k.name, k.fingerprint]));
  const ctx = { byName, runtimeEnv: d.runtimeEnv || {}, appEnv: d.appEnv || null };
  const out = items.map((item) => ({ ...item, origin: originOf(item, ctx) }));
  const listed = new Set(items.map((i) => i.name));
  for (const [name] of byName) {
    if (listed.has(name)) continue;
    const row = {
      name, tier: 'custom', why: 'set in Tallrig — not in the catalogue', state: 'set', source: 'none',
      shadowed: false, running: 'not_stored', liveness: 'unchecked', reserved: false,
    };
    out.push({ ...row, origin: originOf(row, ctx) });
  }
  return out;
}

/** The listing body with `source` added and every row's `origin`. Values never appear. */
function withTallrigSource(listing, d = {}) {
  const source = buildSource(d);
  return { ...listing, source, items: annotateItems(listing.items, { source, runtimeEnv: d.runtimeEnv, appEnv: d.appEnv }) };
}

/** Why the pull request file could not be written, as a reasons.js code. */
function requestFailure(err) {
  const code = err && err.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'pull_dir_missing';
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return 'pull_dir_not_writable';
  return 'pull_request_failed';
}

/**
 * Ask the box to pull now: write a timestamp (or, for `allowDrop`, exactly
 * `allow-drop`) to the contract's request file (temp file in the same directory, then rename, so the path unit never sees a
 * half-written file). Never throws, never pretends: an unwritable directory is
 * `{ ok:false, reason }`.
 *
 * @param {{ env?:object, fs?:object, now?:number, allowDrop?:boolean }} [d]
 * @returns {{ ok:true, requestedAt:string } | { ok:false, reason:string }}
 */
function requestPull(d = {}) {
  const env = d.env || process.env;
  const fs = d.fs || nodeFs;
  const file = contract.pullRequestPath(env);
  const requestedAt = new Date(d.now === undefined ? Date.now() : d.now).toISOString();
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.accessSync(nodePath.dirname(file), nodeFs.constants.W_OK);
    fs.writeFileSync(tmp, d.allowDrop === true ? ALLOW_DROP_CONTENT : `${requestedAt}\n`, { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
    return { ok: true, requestedAt };
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* error-ok: the tmp file may never have been created */ }
    return { ok: false, reason: requestFailure(err) };
  }
}

module.exports = {
  TALLRIG_SECRETS_PATH, ALLOW_DROP_CONTENT, SETUP_RUNBOOK, editUrl, readStatus, buildSource, annotateItems, withTallrigSource, requestPull,
};

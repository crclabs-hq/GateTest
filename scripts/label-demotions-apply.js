#!/usr/bin/env node
'use strict';
/** ADR-025 Stage 3 demote-only standing applier & protected-family human-review queue CLI (GT-F.223). Defaults to --dry-run. */
const [crypto, fs, path] = ['node:crypto', 'node:fs', 'node:path'].map(require);
const ROOT = path.join(__dirname, '..');
const { DEFAULT_LEDGER_PATH } = require(path.join(ROOT, 'src', 'core', 'rule-standing'));
const { planLabelDemotions, verifyDemoteOnlyInvariant, renderStandingLedger } = require(path.join(ROOT, 'src', 'core', 'finding-labels-demote'));
const SHIPPED_LEDGER_PATH = path.join(ROOT, 'lib', 'rule-standing.json');
const cmpStr = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const sortKeysDeep = (v) => (v === null || typeof v !== 'object' ? v : Array.isArray(v) ? v.map(sortKeysDeep) : Object.fromEntries(Object.keys(v).sort(cmpStr).filter((k) => v[k] !== undefined).map((k) => [k, sortKeysDeep(v[k])])));

function parseCliArgs(argv) {
  const opts = { precision: null, standing: DEFAULT_LEDGER_PATH, queueOut: null, dryRun: true, write: false, explicitDryRun: false };
  const [strFlags, intFlags, floatFlags] = [
    { '--precision': 'precision', '--standing': 'standing', '--queue-out': 'queueOut' },
    { '--min-sample': ['minSample', 1, 100000], '--min-distinct-orgs': ['minDistinctOrgs', 1, 10000], '--max-age-days': ['maxAgeDays', 0, 3650] },
    { '--wilson-bar': 'wilsonBar', '--wilson-upper-bar': 'wilsonUpperBar' },
  ];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') { opts.explicitDryRun = true; opts.dryRun = true; }
    else if (a === '--write') { opts.write = true; opts.dryRun = false; }
    else if (a === '--json') continue;
    else if (Object.prototype.hasOwnProperty.call(strFlags, a)) {
      if (i + 1 >= argv.length || !argv[i + 1]) return { ok: false, reason: `missing_value:${a}` };
      opts[strFlags[a]] = path.resolve(argv[++i]);
    } else if (Object.prototype.hasOwnProperty.call(intFlags, a)) {
      const [key, min, max] = intFlags[a];
      const n = /^-?\d+$/.test(String(argv[++i] ?? '')) ? Number(argv[i]) : NaN;
      if (!Number.isInteger(n) || n < min || n > max) return { ok: false, reason: `invalid_${key}` };
      opts[key] = n;
    } else if (Object.prototype.hasOwnProperty.call(floatFlags, a)) {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n <= 0 || n > 1) return { ok: false, reason: `invalid_${floatFlags[a]}` };
      opts[floatFlags[a]] = n;
    } else return { ok: false, reason: `unknown_flag:${a}` };
  }
  if (opts.write && opts.explicitDryRun) return { ok: false, reason: 'conflicting_mode_flags' };
  return opts.precision ? { ok: true, opts } : { ok: false, reason: 'missing_precision_flag' };
}

const readJsonChecked = (filePath, tag) => { try { return { ok: true, data: JSON.parse(fs.readFileSync(filePath, 'utf8')) }; } catch (err) { return { ok: false, reason: `${tag}_unreadable:${err && typeof err.code === 'string' ? err.code : 'invalid_json'}` }; } };
function canonicalPath(p) {
  let cur = path.resolve(p); const tail = [];
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...tail); }
    catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
      const parent = path.dirname(cur);
      if (parent === cur) return path.join(cur, ...tail);
      tail.unshift(path.basename(cur)); cur = parent;
    }
  }
}
const isSymlinkPath = (p) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch (err) { return !(err && err.code === 'ENOENT'); } };

function writeFileAtomic(targetPath, content) {
  if (isSymlinkPath(targetPath)) return { ok: false, reason: 'refusing_symlink_output' };
  const dir = path.dirname(targetPath);
  const tmpPath = path.join(dir, `.${path.basename(targetPath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(tmpPath, targetPath);
    return { ok: true };
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch (cleanupErr) {
      if (!cleanupErr || cleanupErr.code !== 'ENOENT') return { ok: false, reason: 'write_failed', detail: (cleanupErr && cleanupErr.code) || 'cleanup_failed' };
    }
    return { ok: false, reason: 'write_failed', detail: err && err.code ? err.code : 'io_error' };
  }
}

const failNotChecked = (reason, detail) => { process.stderr.write(`${JSON.stringify(sortKeysDeep({ status: 'NOT_CHECKED', reason, ...(detail ? { detail } : {}) }))}\n`); return 2; };

function run(argv) {
  const parsed = parseCliArgs(argv);
  if (!parsed.ok) return failNotChecked(parsed.reason);
  const { opts } = parsed;
  const standingRes = readJsonChecked(opts.standing, 'standing');
  if (!standingRes.ok) return failNotChecked(standingRes.reason);
  const precisionRes = readJsonChecked(opts.precision, 'precision');
  if (!precisionRes.ok) return failNotChecked(precisionRes.reason);
  const plan = planLabelDemotions(standingRes.data, precisionRes.data, opts);
  if (plan.status !== 'PASSED') return failNotChecked(plan.reason);
  let [standingUpdated, queueWritten] = [false, false];
  if (opts.write) {
    const inv = verifyDemoteOnlyInvariant(standingRes.data, plan.updatedStanding);
    if (!inv.ok) return failNotChecked(`demote_only_invariant_violation:${inv.reason}`);
    if (opts.queueOut) {
      try {
        const blocked = [DEFAULT_LEDGER_PATH, SHIPPED_LEDGER_PATH, opts.standing].filter(Boolean).map(canonicalPath);
        if (blocked.includes(canonicalPath(opts.queueOut))) return failNotChecked('refusing_queue_overwrite_of_standing_ledger');
      } catch (err) { return failNotChecked('write_failed', err && err.code ? err.code : 'io_error'); }
    }
    if ((plan.demotions.length > 0 && isSymlinkPath(opts.standing)) || (opts.queueOut && isSymlinkPath(opts.queueOut))) return failNotChecked('refusing_symlink_output');
    if (plan.demotions.length > 0) {
      const w = writeFileAtomic(opts.standing, renderStandingLedger(plan.updatedStanding));
      if (!w.ok) return failNotChecked(w.reason, w.detail);
      standingUpdated = true;
    }
    if (opts.queueOut) {
      const qw = writeFileAtomic(opts.queueOut, `${JSON.stringify(sortKeysDeep({ schemaVersion: 1, status: 'PASSED', demoteOnly: true, totalQueued: plan.humanReviewQueue.length, humanReviewQueue: plan.humanReviewQueue }), null, 2)}\n`);
      if (!qw.ok) return failNotChecked(qw.reason, qw.detail);
      queueWritten = true;
    }
  }
  process.stdout.write(`${JSON.stringify(sortKeysDeep({ schemaVersion: 1, status: plan.status, mode: opts.write ? 'write' : 'dry-run', applied: opts.write && standingUpdated, standingUpdated, queueWritten, demoteOnly: true, thresholds: plan.thresholds, summary: plan.summary, demotions: plan.demotions, humanReviewQueue: plan.humanReviewQueue, heldOrgFloor: plan.heldOrgFloor, unchanged: plan.unchanged }), null, 2)}\n`);
  return 0;
}

if (require.main === module) process.exit(run(process.argv.slice(2)));
module.exports = { parseCliArgs, writeFileAtomic, run };

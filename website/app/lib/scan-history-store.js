/**
 * Scan history persistence helper.
 *
 * Records per-repo scan results so customers can see improvement over time:
 * "last week: 54 errors, today: 12 errors". Complements the cross-repo
 * intelligence fingerprint table (Phase 5.1) — where that table records
 * anonymised cohort-level patterns, THIS table records a customer's own
 * repo trend over time.
 *
 * PRIVACY CONTRACT (mirrors scan-fingerprint-store.js):
 *   - NO source code is stored.
 *   - NO file paths are stored.
 *   - NO secret values, env vars, or credentials.
 *   - Repo URL is stored as a salted sha256 hash — never the cleartext URL.
 *   - module_summary stores per-module { status, issues } only — no details.
 *   - Customer can request deletion of their history by repo URL.
 *
 * Design: every exported function receives a `sql` tagged-template so the
 * caller decides where the connection comes from. Stateless — safe for
 * serverless. Tests inject a fake-sql that records calls.
 */

const crypto = require('crypto');

const { assertSchema, requireSchema } = require('./migrate/require-schema');
const { completenessOf } = require('./health-score');

const REPO_HASH_SALT = 'gatetest:scan_history:v1';

/** Migration 0008 added scan_history.visibility; every read and write of it needs the ledger at this version. */
const VISIBILITY_SCHEMA_VERSION = 8;

/**
 * The visibility a row is stored with. ONLY the literal 'public' (the host's own signed statement,
 * carried on the queue row) is public; 'private', 'not checked', absent or anything else is private.
 */
function storedVisibility(v) {
  return v === 'public' ? 'public' : 'private';
}

/**
 * Deterministically hash a repo URL for storage. Same URL → same hash on
 * every call so history lookups work without ever putting the URL in a
 * query log.
 */
function hashRepoUrl(repoUrl) {
  return crypto
    .createHash('sha256')
    .update(`${REPO_HASH_SALT}|${normaliseRepoUrl(repoUrl)}`)
    .digest('hex');
}

/**
 * The ONE repo identity: the normalised form a repository URL is hashed, and any exact match against another
 * table's URL column is made, under. The same URL in any spelling (scheme, case, .git, trailing slash, query)
 * gives the same string; a suffix of another repository's URL does not.
 */
function normaliseRepoUrl(repoUrl) {
  if (!repoUrl || typeof repoUrl !== 'string') {
    throw new Error('hashRepoUrl: repoUrl is required and must be a string');
  }
  return repoUrl
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^git@/, '')
    .replace(/:/g, '/')
    .replace(/\.git$/, '')
    .replace(/\/$/, '')
    .replace(/\?.*$/, '');
}

/**
 * Whether the database has scan_history.visibility (migration 0008). Until it has, a read treats every row as
 * private and a write omits the column, so a deploy that serves before it migrates loses no scan and leaks none.
 * @returns {Promise<boolean>}
 */
async function visibilityColumnReady() {
  return (await requireSchema(VISIBILITY_SCHEMA_VERSION)).ok === true;
}

/**
 * The table and its indexes are owned by website/migrations/schema (ADR-003); a database behind
 * it throws schema_not_checked (recordCompletedScan reports that as a not-recorded scan).
 *
 * @param {Function} sql - tagged-template SQL function
 */
async function ensureScanHistoryTable(sql) {
  if (typeof sql !== 'function') {
    throw new Error('ensureScanHistoryTable: sql is required');
  }
  await assertSchema(1);
}

/**
 * Insert a scan result row.
 *
 * @param {object} opts
 * @param {Function} opts.sql - tagged-template SQL function
 * @param {string} opts.repoUrl - cleartext URL; hashed before storage
 * @param {string} opts.tier
 * @param {number} opts.totalIssues
 * @param {number} opts.totalModules
 * @param {number} [opts.durationMs]
 * @param {Array}  [opts.modules] - array of { name, status, issues } — stored as module_summary
 * @param {string} [opts.visibility] - 'public' only when the host stated it; anything else is stored private
 * @returns {Promise<{id: number|null}>}
 */
async function saveScanResult(opts) {
  const {
    sql,
    repoUrl,
    tier,
    totalIssues,
    totalModules,
    durationMs = null,
    modules = [],
    visibility,
  } = opts;

  if (typeof sql !== 'function') throw new Error('saveScanResult: sql is required');
  if (!repoUrl) throw new Error('saveScanResult: repoUrl is required');
  if (!tier) throw new Error('saveScanResult: tier is required');
  if (typeof totalIssues !== 'number') throw new Error('saveScanResult: totalIssues must be a number');
  if (typeof totalModules !== 'number') throw new Error('saveScanResult: totalModules must be a number');

  const repoHash = hashRepoUrl(repoUrl);

  // Reduce modules to privacy-safe summary — only name, status, issues count.
  // No file paths, no details, no source code.
  // `skipped` / `crashed` are kept (reason strings only, no paths): they are
  // what lets a reader tell a cut scan from a full one (GT-F.101).
  const moduleSummary = modules.map((m) => ({
    name: m.name,
    status: m.status,
    issues: m.issues || 0,
    ...(m.skipped ? { skipped: String(m.skipped).slice(0, 200) } : {}),
    ...(m.crashed ? { crashed: String(m.crashed).slice(0, 200) } : {}),
  }));

  await ensureScanHistoryTable(sql);

  const json = JSON.stringify(moduleSummary);
  const rows = (await visibilityColumnReady())
    ? await sql`
    INSERT INTO scan_history (repo_hash, tier, total_issues, total_modules, duration_ms, module_summary, visibility)
    VALUES (${repoHash}, ${tier}, ${totalIssues}, ${totalModules}, ${durationMs}, ${json}::jsonb, ${storedVisibility(visibility)})
    RETURNING id
  `
    : await sql`
    INSERT INTO scan_history (repo_hash, tier, total_issues, total_modules, duration_ms, module_summary)
    VALUES (${repoHash}, ${tier}, ${totalIssues}, ${totalModules}, ${durationMs}, ${json}::jsonb)
    RETURNING id
  `;
  const id = rows && rows[0] ? rows[0].id : null;
  return { id };
}

/**
 * Record one FINISHED hosted scan (GT-F.107). The worker calls this exactly
 * once per scan, right after the queue row went terminal-done for this claim,
 * so a retried or reclaimed job (which never reached done) cannot double-write.
 *
 * Best-effort and loud: a write failure never changes the scan's outcome, and
 * is returned as `{ recorded: false, reason }` and logged as not checked, never
 * swallowed. A scan with no module list is not recorded (a row with no
 * summary could not be told from a full scan by the digest).
 */
async function recordCompletedScan({ sql, repoUrl, tier, scanResult, visibility, log = console }) {
  try {
    if (!scanResult || !Array.isArray(scanResult.modules) || scanResult.modules.length === 0) {
      log.warn('[scan-history] not recorded: scan result carries no module list');
      return { recorded: false, reason: 'no-modules' };
    }
    const { id } = await saveScanResult({
      sql,
      repoUrl,
      tier: tier || 'deterministic',
      totalIssues: Number(scanResult.totalIssues) || 0,
      totalModules: Number(scanResult.totalModules) || scanResult.modules.length,
      durationMs: Number.isFinite(Number(scanResult.duration)) ? Math.round(Number(scanResult.duration)) : null,
      modules: scanResult.modules,
      visibility,
    });
    return { recorded: true, id };
  } catch (err) { // error-ok: history is a read model; the scan already finished and is reported regardless
    const reason = err && err.message ? err.message : String(err);
    log.warn(`[scan-history] not checked: history row not written (${reason})`);
    return { recorded: false, reason };
  }
}

/**
 * Return scan history for a repo, newest first.
 *
 * @param {Function} sql - tagged-template SQL function
 * @param {string} repoUrl - cleartext URL; hashed before lookup
 * @param {number} [limit] - default 20
 * @returns {Promise<Array<{id, tier, total_issues, total_modules, duration_ms, scanned_at, module_summary}>>}
 */
async function getRepoHistory(sql, repoUrl, limit = 20) {
  if (typeof sql !== 'function') throw new Error('getRepoHistory: sql is required');
  if (!repoUrl) throw new Error('getRepoHistory: repoUrl is required');

  const repoHash = hashRepoUrl(repoUrl);

  await ensureScanHistoryTable(sql);

  const rows = await sql`
    SELECT id, tier, total_issues, total_modules, duration_ms, scanned_at, module_summary
    FROM scan_history
    WHERE repo_hash = ${repoHash}
    ORDER BY scanned_at DESC
    LIMIT ${limit}
  `;
  return rows || [];
}

/**
 * ONE normaliser for a stored module status (GT-F.110). The executor writes
 * `passed` / `failed` / `skipped`; older readers compared against `pass`.
 * Every reader of module_summary counts through this, so a status vocabulary
 * has one home. Anything unrecognised is 'unknown': counted as not passed and
 * reported as unknown, never dropped and never promoted to a pass.
 *
 * @param {unknown} status
 * @returns {'passed'|'failed'|'skipped'|'unknown'}
 */
function normaliseModuleStatus(status) {
  const s = typeof status === 'string' ? status.trim().toLowerCase() : '';
  if (s === 'passed' || s === 'pass') return 'passed';
  if (s === 'failed' || s === 'fail') return 'failed';
  if (s === 'skipped' || s === 'skip') return 'skipped';
  return 'unknown';
}

/**
 * Tally a module_summary through normaliseModuleStatus. Never throws.
 * @param {unknown} summary
 * @returns {{passed:number, failed:number, skipped:number, unknown:number}}
 */
function countModuleStatuses(summary) {
  const counts = { passed: 0, failed: 0, skipped: 0, unknown: 0 };
  if (!Array.isArray(summary)) return counts;
  for (const m of summary) counts[normaliseModuleStatus(m && m.status)]++;
  return counts;
}

/**
 * How much of a stored scan actually ran: THE reader of a stored module summary
 * for completeness (the digest and the public score both import it). A module
 * counts as checked only when its status normalises to passed or failed and it
 * carries no crashed/skipped stamp. No module summary says nothing about
 * coverage: `unknown`, which no surface shows green.
 * @param {unknown} summary
 */
function completenessOfStoredModules(summary) {
  const mods = Array.isArray(summary) ? summary : [];
  if (mods.length === 0) return completenessOf(null);
  const notChecked = mods.filter((m) => {
    const s = normaliseModuleStatus(m && m.status);
    return !(s === 'passed' || s === 'failed') || Boolean(m && (m.crashed || m.skipped));
  });
  return completenessOf({ totalModules: mods.length, notChecked });
}

/**
 * The hosts a scan can be recorded under. A lookup names ONE of them:
 * matching several would let a same-named repo on another host take over a
 * public score page.
 */
const SCAN_HOSTS = ['github.com', 'gluecron.com'];

/**
 * Scan rows are hashed under the host's original domain (a stored value that
 * must not change); merjax.com is the same host and maps onto it.
 */
function canonicalScanHost(host) {
  return host === 'merjax.com' ? SCAN_HOSTS[1] : host;
}

/** Domain a queue job's `host` ('github' | 'gluecron') is recorded under. */
function hostDomainOf(jobHost) {
  return jobHost === 'github' ? SCAN_HOSTS[0] : SCAN_HOSTS[1];
}

/**
 * The repo URL a scan is recorded under: the ONE definition the writer and
 * getLatestScanForRepo both hash. `ownerRepo` is 'owner/repo'.
 */
function repoUrlFor(host, ownerRepo) {
  return `https://${host}/${ownerRepo}`;
}

/**
 * Latest PUBLIC scan row for owner/repo on ONE named host (default github.com). This is the one read behind
 * every public surface (the score page, its JSON, the badge): it answers only when the repository's most
 * recent scan was recorded `public` from the host's own signed data. A private or unknown-visibility
 * latest scan is null, the same answer as a repository never scanned, so existence does not leak. The
 * newest row decides (not the newest public one): a repository that went private stops being served.
 * The filter is in the SQL and again on the row. Never falls back to another host. The row carries
 * `host`. Throws on a host outside SCAN_HOSTS.
 *
 * @param {Function} sql
 * @param {string} owner
 * @param {string} repo
 * @param {string} [host]
 */
async function getLatestScanForRepo(sql, owner, repo, hostIn = 'github.com') {
  const host = canonicalScanHost(hostIn);
  if (typeof sql !== 'function') throw new Error('getLatestScanForRepo: sql is required');
  if (!owner || !repo) throw new Error('getLatestScanForRepo: owner and repo are required');
  if (!SCAN_HOSTS.includes(host)) throw new Error(`getLatestScanForRepo: unknown host ${host}`);
  await ensureScanHistoryTable(sql);
  if (!(await visibilityColumnReady())) return null; // column not migrated yet: every row is private
  const repoHash = hashRepoUrl(repoUrlFor(host, `${owner}/${repo}`));
  const rows = await sql`
    SELECT repo_hash, tier, total_issues, total_modules, module_summary, visibility, "scannedAt"
    FROM (
      SELECT repo_hash, tier, total_issues, total_modules, module_summary, visibility,
             scanned_at AS "scannedAt"
      FROM scan_history
      WHERE repo_hash = ${repoHash}
      ORDER BY scanned_at DESC
      LIMIT 1
    ) latest
    WHERE visibility = 'public'
  `;
  if (!rows || rows.length === 0) return null;
  if (rows[0].visibility !== 'public') return null;
  return { ...rows[0], host };
}

/**
 * True only when owner/repo's most recent scan was recorded public (the same read as getLatestScanForRepo).
 * The gate every public per-repo surface that reads another table (the badges read `scans`, which records no
 * visibility of its own) must pass first. Unknown, private, unscanned and any read error are all false.
 */
async function isPublicRepo(sql, owner, repo, host = 'github.com') {
  try {
    return (await getLatestScanForRepo(sql, owner, repo, host)) !== null;
  } catch { // error-ok: a read that cannot tell is not public (fail closed)
    return false;
  }
}

/**
 * True when `repoUrl` (a `scans.repo_url` value) is exactly owner/repo on `host` under the one repo identity
 * (normaliseRepoUrl). A suffix match is not a match: `https://github.com/xowner/name` is not `owner/name`.
 * Any value that cannot be normalised is not a match.
 */
function repoUrlIsRepo(repoUrl, owner, repo, host = 'github.com') {
  try {
    return normaliseRepoUrl(repoUrl) === normaliseRepoUrl(repoUrlFor(canonicalScanHost(host), `${owner}/${repo}`));
  } catch { // error-ok: an unreadable URL is not this repository (fail closed)
    return false;
  }
}

/** Latest-public stats over repositories whose newest scan is public: scans recorded and repositories. */
async function getPublicScanStats(sql) {
  await ensureScanHistoryTable(sql);
  if (!(await visibilityColumnReady())) return { scans: 0, repos: 0, ready: false };
  const rows = await sql`
    SELECT COUNT(*)::int AS scans, COUNT(DISTINCT h.repo_hash)::int AS repos
    FROM scan_history h
    JOIN (
      SELECT DISTINCT ON (repo_hash) repo_hash, visibility
      FROM scan_history
      ORDER BY repo_hash, scanned_at DESC
    ) latest ON latest.repo_hash = h.repo_hash
    WHERE latest.visibility = 'public'
  `;
  const r = rows && rows[0] ? rows[0] : {};
  return { scans: Number(r.scans) || 0, repos: Number(r.repos) || 0, ready: true };
}

module.exports = {
  repoUrlIsRepo,
  getPublicScanStats,
  REPO_HASH_SALT,
  VISIBILITY_SCHEMA_VERSION,
  storedVisibility,
  hashRepoUrl,
  normaliseRepoUrl,
  visibilityColumnReady,
  ensureScanHistoryTable,
  saveScanResult,
  recordCompletedScan,
  getRepoHistory,
  normaliseModuleStatus,
  countModuleStatuses,
  completenessOfStoredModules,
  SCAN_HOSTS,
  hostDomainOf,
  canonicalScanHost,
  repoUrlFor,
  getLatestScanForRepo,
  isPublicRepo,
};

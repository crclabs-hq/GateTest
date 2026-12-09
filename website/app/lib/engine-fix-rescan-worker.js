'use strict';

/**
 * ADR-026 Stage 1: Engine-fix rescan worker and callback metadata bridge (GT-F.224).
 *
 * Dark by default behind GATETEST_ENGINE_RESCAN (off|dry|on) or its alias
 * GATETEST_ENGINE_FIX_RESCANS=1. Wraps src/core/engine-fix-rescan.js for:
 *   1. Flag-gated sweep planning & low-priority enqueueing (dedicated budget pool).
 *   2. Bearer-only Merjax open-pr-heads discovery with NOT_CHECKED fail-closed handling.
 *   3. Additive callback metadata (`source`, `engine_version`, `supersedes_event_id`)
 *      for both Merjax and GitHub callbacks without mutating ordinary customer payloads.
 */

const {
  ENGINE_FIX_SOURCE,
  BUDGET_POOL,
  DEFAULT_MAX_PER_WINDOW,
  DEFAULT_WINDOW_MS,
  DEFAULT_MAX_PER_VERSION,
  DEFAULT_ESTIMATED_SCAN_SECONDS,
  getEngineFixRescanMode,
  isEngineFixRescanEnabled,
  sameEngineVersion,
  pickSupersedesEventId,
  isEligibleForRescan,
  planEngineFixRescans,
  buildEngineFixCallbackPayload,
  validateVerdictEngineFixPayload,
  parseOpenPrHeadsResponse,
  classifyCallbackResponse,
} = require('../../../src/core/engine-fix-rescan');
const { fetchGithubOpenPrHeads, parseGithubOpenPrsResponse, dispatchGuarded } = require('./engine-fix-rescan-github');

const FULL_SHA_RE = /^[0-9a-f]{40}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const FETCH_TIMEOUT_MS = 8000;

function normSha(v) {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return FULL_SHA_RE.test(s) ? s : null;
}

function normUuid(v) {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return UUID_RE.test(s) ? s : null;
}

function parseMetaObject(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return null; }
  }
  return typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
}

/**
 * Extract validated engine-fix rescan metadata from options or a queue job.
 * Returns null unless source === 'engine_fix' with valid 40-hex engineVersion
 * and valid UUID supersedesEventId.
 */
function extractEngineFixMeta(input) {
  if (!input || typeof input !== 'object') return null;
  const candidate = (input.engineFix && typeof input.engineFix === 'object')
    ? input.engineFix
    : (parseMetaObject(input.metadata) || input);
  if (!candidate || typeof candidate !== 'object') return null;
  if (candidate.source !== ENGINE_FIX_SOURCE) return null;
  const engineVersion = normSha(candidate.engineVersion ?? candidate.engine_version);
  const supersedesEventId = normUuid(candidate.supersedesEventId ?? candidate.supersedes_event_id);
  if (!engineVersion || !supersedesEventId) return null;
  return { source: ENGINE_FIX_SOURCE, engineVersion, supersedesEventId };
}

/**
 * Mirror of eventIdArgOf(job): returns `{ engineFix }` when a queue job is an
 * engine-fix rescan, or `{}` so ordinary customer jobs keep their argument shape.
 */
function engineFixArgsOf(job) {
  const meta = job ? extractEngineFixMeta(parseMetaObject(job.metadata)) : null;
  return meta ? { engineFix: meta } : {};
}

/**
 * Apply ADR-026 additive callback fields (`source`, `engine_version`,
 * `supersedes_event_id`) to a base Merjax verdict payload ONLY when opts carries
 * engine-fix rescan metadata. Ordinary customer scan payloads return untouched.
 */
function applyEngineFixCallbackMetadata(basePayload, opts) {
  if (!opts || typeof opts !== 'object') return basePayload;
  const hasExplicitSource = opts.source === ENGINE_FIX_SOURCE
    || Boolean(opts.engineFix && typeof opts.engineFix === 'object');
  if (!hasExplicitSource) return basePayload;
  const meta = extractEngineFixMeta(opts);
  if (!meta) {
    throw new Error('engine-fix callback metadata requires valid 40-hex engineVersion and UUID supersedesEventId');
  }
  return buildEngineFixCallbackPayload(basePayload, {
    engineVersion: meta.engineVersion,
    supersedesEventId: meta.supersedesEventId,
  });
}

/**
 * GitHub status suffix and PR comment attribution note for an engine-fix rescan.
 * Returns null for ordinary scans.
 */
function formatGithubEngineFixNote(opts) {
  const meta = extractEngineFixMeta(opts);
  if (!meta) return null;
  const shortVersion = meta.engineVersion.slice(0, 7);
  return {
    source: meta.source,
    engine_version: meta.engineVersion,
    supersedes_event_id: meta.supersedesEventId,
    shortVersion,
    statusSuffix: ` · engine-fix ${shortVersion}`,
    commentLine: `> **Rescanned after GateTest engine update** (\`${shortVersion}\`, supersedes \`${meta.supersedesEventId}\`).`,
  };
}

/**
 * Fetch open PR heads from Merjax's bearer-only discovery endpoint.
 * Fail-closed: enforces HTTPS-only, validates target through src/core/guarded-fetch.js
 * (ssrf-guard blocking loopback/private/metadata/mesh 10.77.0.0/24), disables redirects
 * (`follow: false`, `redirect: 'manual'`, refusing any 3xx so Bearer tokens never leak),
 * and returns `{ status: 'NOT_CHECKED', ok: false, pullRequests: [] }` on any failure.
 */
async function fetchOpenPrHeads({ hostUrl, token, repository, perPage = 50, before = null, fetchImpl, dnsAdapter }) {
  if (typeof hostUrl !== 'string' || !hostUrl.trim() || typeof token !== 'string' || !token.trim()) {
    return { status: 'NOT_CHECKED', ok: false, reason: 'missing_discovery_config', pullRequests: [] };
  }
  if (typeof repository !== 'string' || !REPO_SLUG_RE.test(repository)) {
    return { status: 'NOT_CHECKED', ok: false, reason: 'invalid_repository', pullRequests: [] };
  }
  const [owner, repo] = repository.split('/');
  const boundedPerPage = Math.max(1, Math.min(50, Number.isInteger(perPage) ? perPage : 50));
  let url;
  try {
    const base = new URL(hostUrl.trim());
    if (base.protocol !== 'https:') {
      return { status: 'NOT_CHECKED', ok: false, reason: 'insecure_host_protocol', pullRequests: [] };
    }
    if (base.username || base.password) return { status: 'NOT_CHECKED', ok: false, reason: 'credentials_in_url', pullRequests: [] };
    const u = new URL(`/api/hooks/gatetest/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/open-pr-heads`, base);
    u.searchParams.set('per_page', String(boundedPerPage));
    if (Number.isInteger(before) && before > 0) u.searchParams.set('before', String(before));
    url = u.toString();
  } catch {
    return { status: 'NOT_CHECKED', ok: false, reason: 'invalid_host_url', pullRequests: [] };
  }

  try {
    const { response: res } = await dispatchGuarded(
      url,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${token.trim()}`, Accept: 'application/json' },
        signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout)
          ? AbortSignal.timeout(FETCH_TIMEOUT_MS)
          : undefined,
      },
      { fetchImpl, dnsAdapter },
    );
    const httpStatus = res && typeof res.status === 'number' ? res.status : 0;
    if (httpStatus >= 300 && httpStatus < 400) {
      return { status: 'NOT_CHECKED', ok: false, reason: 'discovery_redirect_refused', pullRequests: [] };
    }
    let body = null;
    try { body = res && typeof res.json === 'function' ? await res.json() : null; } catch { body = null; }
    return parseOpenPrHeadsResponse(body, { httpStatus });
  } catch (err) {
    if (err && err.name === 'GuardedFetchError') {
      return { status: 'NOT_CHECKED', ok: false, reason: `ssrf_blocked:${err.reason || 'blocked'}`, pullRequests: [] };
    }
    return { status: 'NOT_CHECKED', ok: false, reason: 'discovery_fetch_error', pullRequests: [] };
  }
}

/**
 * Run one dark-flag-gated ADR-026 Stage 1 engine-fix rescan sweep.
 *
 * - `mode === 'off'`: immediate no-op (zero discovery reads, zero enqueues).
 * - missing `fetchOpenHeads`: returns `status: 'NOT_CHECKED', reason: 'no_discovery'`.
 * - `mode === 'dry'`: discovers, cross-checks stored rows, plans & reports
 *   eligibleCount / wouldLaunch / estimatedScanBoxMinutes without enqueueing.
 * - `mode === 'on'`: enqueues scheduled jobs into the dedicated budget pool
 *   (low priority, countsAgainstCustomerCap: false), re-checking the kill switch.
 */
async function runEngineFixRescanSweep({
  repositories = [],
  targetEngineVersion,
  env = process.env,
  nowMs = Date.now(),
  fetchOpenHeads,
  lookupStoredRows,
  listPriorRescans,
  enqueueRescan,
  maxPerWindow = DEFAULT_MAX_PER_WINDOW,
  windowMs = DEFAULT_WINDOW_MS,
  maxPerVersion = DEFAULT_MAX_PER_VERSION,
  estimatedScanSeconds = DEFAULT_ESTIMATED_SCAN_SECONDS,
} = {}) {
  const mode = getEngineFixRescanMode(env);
  if (mode === 'off') {
    return {
      mode,
      status: 'DISABLED',
      enabled: false,
      dryRun: false,
      eligibleCount: 0,
      skippedCount: 0,
      wouldLaunch: 0,
      launched: 0,
      estimatedScanBoxMinutes: 0,
      budgetPool: BUDGET_POOL,
      countsAgainstCustomerCap: false,
      notCheckedRepos: [],
      scheduled: [],
      deferredByRateLimit: [],
      reasons: { disabled_by_flag: 1 },
    };
  }

  if (typeof fetchOpenHeads !== 'function') {
    return {
      mode,
      status: 'NOT_CHECKED',
      reason: 'no_discovery',
      enabled: mode === 'on',
      dryRun: mode === 'dry',
      eligibleCount: 0,
      skippedCount: 0,
      wouldLaunch: 0,
      launched: 0,
      estimatedScanBoxMinutes: 0,
      budgetPool: BUDGET_POOL,
      countsAgainstCustomerCap: false,
      notCheckedRepos: [],
      scheduled: [],
      deferredByRateLimit: [],
      reasons: { no_discovery: 1 },
    };
  }

  const repos = Array.isArray(repositories) ? repositories : [];
  const allHeads = [];
  const notCheckedRepos = [];

  for (const repo of repos) {
    const raw = await fetchOpenHeads(repo);
    const parsed = raw && raw.status && Array.isArray(raw.pullRequests)
      ? raw
      : parseOpenPrHeadsResponse(raw && raw.body !== undefined ? raw.body : raw, { httpStatus: raw && raw.httpStatus });
    if (!parsed.ok) {
      notCheckedRepos.push({ repo, status: 'NOT_CHECKED', reason: parsed.reason || 'discovery_failed' });
      continue;
    }
    for (const pr of parsed.pullRequests) {
      if (pr && typeof pr === 'object') {
        allHeads.push({ ...pr, repo: pr.repo || pr.repository || parsed.repository || repo });
      }
    }
  }

  const eventIds = [...new Set(allHeads.map((h) => pickSupersedesEventId(h)).filter(Boolean))];
  const storedRowsByEventId = typeof lookupStoredRows === 'function'
    ? await lookupStoredRows(eventIds)
    : undefined;
  const priorRescans = typeof listPriorRescans === 'function'
    ? await listPriorRescans(targetEngineVersion)
    : [];

  const plan = planEngineFixRescans(allHeads, {
    env,
    dryRun: mode === 'dry',
    targetEngineVersion,
    storedRowsByEventId,
    priorRescans,
    nowMs,
    maxPerWindow,
    windowMs,
    maxPerVersion,
    estimatedScanSeconds,
  });

  let launched = 0;
  const enqueuedJobs = [];
  if (mode === 'on' && !plan.dryRun && typeof enqueueRescan === 'function') {
    for (const job of plan.scheduled) {
      if (!isEngineFixRescanEnabled(env)) break;
      const queued = await enqueueRescan({
        ...job,
        metadata: {
          source: ENGINE_FIX_SOURCE,
          engineVersion: job.engineVersion,
          supersedesEventId: job.supersedesEventId,
          prNumber: job.prNumber,
        },
      });
      if (queued && queued.enqueued !== false) {
        launched += 1;
        enqueuedJobs.push(job);
      }
    }
  }

  return {
    mode,
    status: notCheckedRepos.length > 0 && allHeads.length === 0 ? 'NOT_CHECKED' : 'OK',
    enabled: plan.enabled,
    dryRun: plan.dryRun,
    eligibleCount: plan.eligibleCount,
    skippedCount: plan.skippedCount,
    wouldLaunch: plan.scheduled.length,
    launched,
    estimatedScanBoxMinutes: plan.estimatedScanBoxMinutes,
    budgetPool: plan.budgetPool,
    countsAgainstCustomerCap: false,
    notCheckedRepos,
    scheduled: plan.scheduled,
    enqueuedJobs,
    deferredByRateLimit: plan.deferredByRateLimit,
    reasons: plan.reasons,
  };
}

module.exports = {
  ENGINE_FIX_SOURCE,
  BUDGET_POOL,
  getEngineFixRescanMode,
  isEngineFixRescanEnabled,
  sameEngineVersion,
  pickSupersedesEventId,
  isEligibleForRescan,
  planEngineFixRescans,
  buildEngineFixCallbackPayload,
  validateVerdictEngineFixPayload,
  parseOpenPrHeadsResponse,
  classifyCallbackResponse,
  extractEngineFixMeta,
  engineFixArgsOf,
  applyEngineFixCallbackMetadata,
  formatGithubEngineFixNote,
  fetchOpenPrHeads,
  fetchGithubOpenPrHeads,
  parseGithubOpenPrsResponse,
  runEngineFixRescanSweep,
};

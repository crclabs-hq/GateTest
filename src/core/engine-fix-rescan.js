'use strict';

// ADR-026 Stage 1: Engine-fix rescan eligibility, planner, and wire-contract helpers.
// Dark by default behind GATETEST_ENGINE_RESCAN (off|dry|on) / GATETEST_ENGINE_FIX_RESCANS=1.

const ENGINE_FIX_SOURCE = 'engine_fix';
const BUDGET_POOL = 'engine_fix_dedicated';
const DEFAULT_MAX_PER_WINDOW = 2;
const DEFAULT_WINDOW_MS = 5 * 60 * 1000;
const DEFAULT_MAX_PER_VERSION = 40;
const DEFAULT_ESTIMATED_SCAN_SECONDS = 250;
const ELIGIBLE_REASONS = new Set(['cut', 'truncated', 'scope_fallback', 'diff_scope_fallback', 'errored', 'error', 'not_checked']);
const FULL_SHA_RE = /^[0-9a-f]{40}$/;
const HEX_VERSION_RE = /^[0-9a-f]{7,40}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const normUuid = (v) => (typeof v === 'string' && UUID_RE.test(v.trim().toLowerCase()) ? v.trim().toLowerCase() : null);
const normLower = (v) => (typeof v === 'string' && v.trim() ? v.trim().toLowerCase() : null);
const toMs = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : (typeof v === 'string' && v.trim() && Number.isFinite(Date.parse(v)) ? Date.parse(v) : null));
const lookup = (c, k) => (!c || k == null ? undefined : (c instanceof Map ? c.get(k) : (typeof c === 'object' && Object.prototype.hasOwnProperty.call(c, k) ? c[k] : undefined)));

function getEngineFixRescanMode(env = process.env) {
  if (!env || typeof env !== 'object') return 'off';
  // off-by-default: 2026-12-05 ADR-026 Stage 1 dark flag (class c): missing Stage 2 Merjax discovery endpoint and dry-run cost measurement; docs/ops/FEATURE-SWITCHES.md
  const raw = env.GATETEST_ENGINE_RESCAN;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const mode = raw.trim().toLowerCase();
    return mode === 'on' || mode === 'dry' ? mode : 'off';
  }
  // off-by-default: 2026-12-05 compatibility alias for GATETEST_ENGINE_RESCAN (ADR-026 Stage 1, class c); docs/ops/FEATURE-SWITCHES.md
  return env.GATETEST_ENGINE_FIX_RESCANS === '1' ? 'on' : 'off';
}
// off-by-default: 2026-12-05 same switch as getEngineFixRescanMode() above (ADR-026 Stage 1, class c); docs/ops/FEATURE-SWITCHES.md
const isEngineFixRescanEnabled = (env = process.env) => getEngineFixRescanMode(env) === 'on';

function sameEngineVersion(a, b) {
  const left = normLower(a);
  const right = normLower(b);
  if (!left || !right) return false;
  if (left === right) return true;
  return HEX_VERSION_RE.test(left) && HEX_VERSION_RE.test(right) && (left.startsWith(right) || right.startsWith(left));
}

function pickSupersedesEventId(prHead) {
  if (!prHead || typeof prHead !== 'object') return null;
  return (prHead.gatetest && normUuid(prHead.gatetest.event_id))
    || (prHead.gatetest_request && normUuid(prHead.gatetest_request.event_id))
    || normUuid(prHead.eventId) || normUuid(prHead.event_id);
}

function normalizePrHead(prHead, defaultRepo = '') {
  const gt = prHead && typeof prHead.gatetest === 'object' ? prHead.gatetest : null;
  const req = prHead && typeof prHead.gatetest_request === 'object' ? prHead.gatetest_request : null;
  return {
    repo: String((prHead && (prHead.repo || prHead.repository)) || defaultRepo || ''),
    prNumber: prHead && (prHead.prNumber ?? prHead.number ?? null),
    headSha: normLower(prHead && (prHead.headSha ?? prHead.head_sha)),
    latestHeadSha: normLower(prHead && (prHead.latestHeadSha ?? prHead.latest_head_sha)),
    baseSha: (prHead && (prHead.baseSha ?? prHead.base_sha)) || (req && req.base_sha) || null,
    headRef: (prHead && (prHead.headRef ?? prHead.head_ref)) || null,
    headPushedAt: (prHead && (prHead.headPushedAt ?? prHead.head_pushed_at)) ?? null,
    isOpen: Boolean(prHead && prHead.isOpen !== false && prHead.state !== 'closed' && prHead.state !== 'merged'),
    rescanReason: (gt && gt.rescan_reason) ?? (prHead && (prHead.rescanReason ?? prHead.rescan_reason)) ?? null,
    verdictStatus: (prHead && (prHead.verdictStatus ?? prHead.newestVerdict)) ?? (gt && gt.status) ?? null,
    scanComplete: typeof (prHead && prHead.scanComplete) === 'boolean'
      ? prHead.scanComplete : (gt && typeof gt.scan_complete === 'boolean' ? gt.scan_complete : null),
    diffScopeFallback: Boolean((prHead && prHead.diffScopeFallback) || (gt && gt.diff_scope_fallback)),
    supersedesEventId: pickSupersedesEventId(prHead),
  };
}

function resolveEligibleReason(norm) {
  const reason = typeof norm.rescanReason === 'string' ? norm.rescanReason.trim().toLowerCase() : '';
  if (ELIGIBLE_REASONS.has(reason)) return reason;
  if (norm.diffScopeFallback) return 'diff_scope_fallback';
  const status = typeof norm.verdictStatus === 'string' ? norm.verdictStatus.trim().toLowerCase() : '';
  if (ELIGIBLE_REASONS.has(status)) return status;
  return norm.scanComplete === false && status ? 'cut' : null;
}

function hasPriorRescan(priorRescans, repo, headSha, targetVersion) {
  if (!priorRescans) return false;
  if (priorRescans instanceof Set) {
    return priorRescans.has(`${repo}|${headSha}|${targetVersion}`) || priorRescans.has(`${headSha}|${targetVersion}`);
  }
  if (!Array.isArray(priorRescans)) return false;
  return priorRescans.some((e) => e && typeof e === 'object'
    && String(e.headSha ?? e.head_sha ?? '').toLowerCase() === headSha
    && (!repo || !(e.repo ?? e.repository) || String(e.repo ?? e.repository) === repo)
    && sameEngineVersion(e.engineVersion ?? e.engine_version, targetVersion));
}

function storedRowDisagrees(storedRowsByEventId, supersedesEventId) {
  if (!storedRowsByEventId) return false;
  const row = lookup(storedRowsByEventId, supersedesEventId);
  if (!row || typeof row !== 'object') return true;
  const ok = ELIGIBLE_REASONS.has(String(row.rescanReason ?? row.rescan_reason ?? '').toLowerCase())
    || ELIGIBLE_REASONS.has(String(row.status ?? '').toLowerCase())
    || Boolean(row.diffScopeFallback || row.diff_scope_fallback)
    || row.scanComplete === false || row.scan_complete === false;
  return !ok;
}

function isEligibleForRescan(prHead, options = {}) {
  const targetVersion = normLower(options.targetEngineVersion);
  if (!targetVersion) return { eligible: false, reason: 'missing_engine_version' };
  if (!prHead || typeof prHead !== 'object') return { eligible: false, reason: 'invalid_pr_head' };
  const norm = normalizePrHead(prHead, options.repo);
  if (!norm.isOpen) return { eligible: false, reason: 'dropped_closed' };
  if (!norm.headSha) return { eligible: false, reason: 'missing_head_sha' };
  const mapped = (norm.prNumber != null && lookup(options.latestHeadByPr, `${norm.repo}#${norm.prNumber}`))
    || (norm.prNumber != null ? lookup(options.latestHeadByPr, String(norm.prNumber)) : undefined);
  const latest = norm.latestHeadSha || normLower(mapped);
  if (latest && latest !== norm.headSha) return { eligible: false, reason: 'superseded_by_newer_head' };
  if (!norm.supersedesEventId) return { eligible: false, reason: 'missing_supersedes_event_id' };
  const hostReason = resolveEligibleReason(norm);
  if (!hostReason) return { eligible: false, reason: 'verdict_completed' };
  if (storedRowDisagrees(options.storedRowsByEventId, norm.supersedesEventId)) return { eligible: false, reason: 'skipped_disagree' };
  if (hasPriorRescan(options.priorRescans, norm.repo, norm.headSha, targetVersion)) return { eligible: false, reason: 'already_rescanned_for_version' };
  return { eligible: true, reason: hostReason, engineVersion: targetVersion, ...norm };
}

function resolveLatestHeads(heads, defaultRepo, explicit) {
  const latest = new Map();
  const best = new Map();
  if (explicit instanceof Map) for (const [k, v] of explicit.entries()) latest.set(String(k), String(v).toLowerCase());
  else if (explicit && typeof explicit === 'object') for (const k of Object.keys(explicit)) latest.set(k, String(explicit[k]).toLowerCase());
  heads.forEach((raw, idx) => {
    const norm = normalizePrHead(raw, defaultRepo);
    if (norm.prNumber == null || !norm.headSha) return;
    const key = `${norm.repo}#${norm.prNumber}`;
    if (latest.has(key) && !best.has(key)) return;
    const ts = toMs(norm.headPushedAt);
    const prev = best.get(key);
    if (!prev || (ts != null && (prev.ts == null || ts > prev.ts)) || (ts === prev.ts && idx > prev.idx)) {
      best.set(key, { ts, idx });
      latest.set(key, norm.headSha);
    }
  });
  return latest;
}

function collectEligibleOrdered(heads, options, tally) {
  const latestHeadByPr = resolveLatestHeads(heads, options.repo, options.latestHeadByPr);
  const eligible = [];
  const seen = new Set();
  let skippedCount = 0;
  heads.forEach((raw, idx) => {
    const check = isEligibleForRescan(raw, { ...options, latestHeadByPr });
    if (!check.eligible) { skippedCount += 1; tally(check.reason); return; }
    const key = `${check.repo}|${check.headSha}|${check.engineVersion}`;
    if (seen.has(key)) { skippedCount += 1; tally('already_rescanned_for_version'); return; }
    seen.add(key);
    eligible.push({ ...check, _idx: idx, _pushedMs: toMs(check.headPushedAt) });
  });
  eligible.sort((a, b) => {
    if (a._pushedMs !== b._pushedMs) return a._pushedMs == null ? 1 : (b._pushedMs == null ? -1 : b._pushedMs - a._pushedMs);
    const prDiff = (Number(b.prNumber) || 0) - (Number(a.prNumber) || 0);
    return prDiff !== 0 ? prDiff : a._idx - b._idx;
  });
  return { eligible, skippedCount };
}

function countWindowLaunches(recentEnqueuedAt, priorRescans, nowMs, windowMs) {
  const stamps = Array.isArray(recentEnqueuedAt) ? [...recentEnqueuedAt] : [];
  if (Array.isArray(priorRescans)) {
    for (const r of priorRescans) if (r && (r.enqueuedAt != null || r.enqueued_at != null)) stamps.push(r.enqueuedAt ?? r.enqueued_at);
  }
  const cutoff = nowMs - windowMs;
  return stamps.reduce((n, raw) => { const ts = toMs(raw); return ts != null && ts > cutoff && ts <= nowMs ? n + 1 : n; }, 0);
}

function planEngineFixRescans(openPrHeads, options = {}) {
  const heads = Array.isArray(openPrHeads) ? openPrHeads : [];
  const mode = getEngineFixRescanMode(options.env);
  const enabled = mode === 'on';
  const dryRun = typeof options.dryRun === 'boolean' ? options.dryRun : mode === 'dry';
  const reasons = {};
  const tally = (r) => { reasons[r] = (reasons[r] || 0) + 1; };
  if (!enabled && !dryRun) {
    if (heads.length > 0) reasons.disabled_by_flag = heads.length;
    return { enabled: false, dryRun: false, mode, eligibleCount: 0, skippedCount: heads.length, scheduled: [], deferredByRateLimit: [], estimatedScanBoxMinutes: 0, budgetPool: BUDGET_POOL, countsAgainstCustomerCap: false, reasons };
  }
  const { eligible, skippedCount } = collectEligibleOrdered(heads, options, tally);
  const windowCap = Math.max(0, (options.maxPerWindow ?? DEFAULT_MAX_PER_WINDOW)
    - countWindowLaunches(options.recentEnqueuedAt, options.priorRescans, options.nowMs ?? Date.now(), options.windowMs ?? DEFAULT_WINDOW_MS));
  const priorForVer = Array.isArray(options.priorRescans)
    ? options.priorRescans.filter((r) => r && sameEngineVersion(r.engineVersion ?? r.engine_version, options.targetEngineVersion)).length : 0;
  const versionCap = Math.max(0, (options.maxPerVersion ?? DEFAULT_MAX_PER_VERSION) - priorForVer);
  const scheduled = [];
  const deferredByRateLimit = [];
  for (const item of eligible) {
    const job = {
      repo: item.repo, prNumber: item.prNumber, headSha: item.headSha, baseSha: item.baseSha, headRef: item.headRef,
      engineVersion: item.engineVersion, supersedesEventId: item.supersedesEventId, rescanReason: item.reason,
      priority: 'low', source: ENGINE_FIX_SOURCE, budgetPool: BUDGET_POOL, countsAgainstCustomerCap: false, dryRun,
    };
    if (scheduled.length < windowCap && scheduled.length < versionCap) scheduled.push(job);
    else { const deferReason = scheduled.length >= versionCap ? 'version_ceiling_reached' : 'rate_limited'; deferredByRateLimit.push({ ...job, deferReason }); tally(deferReason); }
  }
  const scanSec = options.estimatedScanSeconds ?? DEFAULT_ESTIMATED_SCAN_SECONDS;
  return {
    enabled, dryRun, mode, eligibleCount: eligible.length, skippedCount, scheduled, deferredByRateLimit,
    estimatedScanBoxMinutes: Number(((eligible.length * scanSec) / 60).toFixed(2)),
    budgetPool: BUDGET_POOL, countsAgainstCustomerCap: false, reasons,
  };
}
function buildEngineFixCallbackPayload(baseVerdict, options = {}) {
  if (!baseVerdict || typeof baseVerdict !== 'object' || Array.isArray(baseVerdict)) throw new Error('baseVerdict must be a plain object');
  const engineVersion = normLower(options.engineVersion);
  if (!engineVersion || !FULL_SHA_RE.test(engineVersion)) throw new Error('engineVersion must be a 40-character lowercase hex SHA');
  const supersedesEventId = normUuid(options.supersedesEventId);
  if (!supersedesEventId) throw new Error('supersedesEventId must be a valid UUID');
  if (typeof baseVerdict.repository !== 'string' || !baseVerdict.repository.trim()) throw new Error('baseVerdict.repository is required');
  if (typeof baseVerdict.sha !== 'string' || !FULL_SHA_RE.test(baseVerdict.sha.toLowerCase())) throw new Error('baseVerdict.sha must be a 40-character hex SHA');
  if (typeof baseVerdict.status !== 'string' || !baseVerdict.status.trim()) throw new Error('baseVerdict.status is required');
  if (baseVerdict.eventId != null) {
    const newId = normUuid(baseVerdict.eventId);
    if (!newId || newId === supersedesEventId) throw new Error('baseVerdict.eventId must be a valid UUID distinct from supersedes_event_id');
  }
  return { ...baseVerdict, source: ENGINE_FIX_SOURCE, engine_version: engineVersion, supersedes_event_id: supersedesEventId };
}

function validateVerdictEngineFixPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { ok: false, errors: ['payload_not_object'] };
  const errors = [];
  if (payload.source !== ENGINE_FIX_SOURCE) errors.push('invalid_source');
  if (typeof payload.engine_version !== 'string' || !FULL_SHA_RE.test(payload.engine_version)) errors.push('invalid_engine_version');
  const supId = normUuid(payload.supersedes_event_id);
  if (!supId || payload.supersedes_event_id !== supId) errors.push('invalid_supersedes_event_id');
  const evtId = normUuid(payload.eventId);
  if (!evtId || evtId === supId) errors.push('invalid_or_duplicate_event_id');
  if (typeof payload.repository !== 'string' || !payload.repository) errors.push('missing_repository');
  if (typeof payload.sha !== 'string' || !FULL_SHA_RE.test(payload.sha)) errors.push('invalid_sha');
  if (typeof payload.status !== 'string' || !payload.status) errors.push('missing_status');
  return { ok: errors.length === 0, errors };
}

function parseOpenPrHeadsResponse(payload, options = {}) {
  if (options.httpStatus != null && options.httpStatus !== 200) {
    return { status: 'NOT_CHECKED', ok: false, reason: options.httpStatus === 429 ? 'rate_limited' : `discovery_http_${options.httpStatus}`, pullRequests: [] };
  }
  if (!payload || typeof payload !== 'object' || payload.ok !== true || typeof payload.repository !== 'string' || !Array.isArray(payload.pull_requests)) {
    return { status: 'NOT_CHECKED', ok: false, reason: 'invalid_discovery_payload', pullRequests: [] };
  }
  if (payload.next_cursor !== null && (!Number.isInteger(payload.next_cursor) || payload.next_cursor <= 0)) {
    return { status: 'NOT_CHECKED', ok: false, reason: 'invalid_next_cursor', pullRequests: [] };
  }
  return { status: 'OK', ok: true, repository: payload.repository, complete: payload.next_cursor === null, nextCursor: payload.next_cursor, pullRequests: payload.pull_requests };
}

function classifyCallbackResponse(httpStatus, body = null) {
  if (httpStatus === 200) return { action: 'done', state: 'posted', retryable: false, duplicate: Boolean(body && body.duplicate === true) };
  if (httpStatus === 503) return { action: 'retry_stored_bytes', state: 'queued', retryable: true, duplicate: false };
  return { action: 'fail', state: httpStatus === 409 ? 'refused' : 'failed', retryable: false, duplicate: false };
}

module.exports = {
  ENGINE_FIX_SOURCE, BUDGET_POOL, DEFAULT_MAX_PER_WINDOW, DEFAULT_WINDOW_MS, DEFAULT_MAX_PER_VERSION,
  DEFAULT_ESTIMATED_SCAN_SECONDS, getEngineFixRescanMode, isEngineFixRescanEnabled, sameEngineVersion,
  pickSupersedesEventId, isEligibleForRescan, planEngineFixRescans, buildEngineFixCallbackPayload,
  validateVerdictEngineFixPayload, parseOpenPrHeadsResponse, classifyCallbackResponse,
};

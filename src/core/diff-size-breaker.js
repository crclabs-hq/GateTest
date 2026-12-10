'use strict';

/** GT-F.65 (ROADMAP KI #34) — Continuous-tier MAX_DIFF_FILES diff-size circuit breaker. */
const DEFAULT_MAX_DIFF_FILES = 20, MAX_TRAVERSAL_ENTRIES = 5000, MAX_COMMITS_TRAVERSED = 500, MAX_FILE_PATH_LEN = 4096;
const REASON_EXCEEDS_LIMIT = 'diff_size_exceeds_limit', REASON_FILE_LIST_UNAVAILABLE = 'diff_file_list_unavailable', REASON_FILE_LIST_TRUNCATED = 'diff_file_list_truncated';
const EXPLICIT_COUNT_KEYS = Object.freeze(['diff_files', 'changed_files', 'diffFiles', 'changedFiles']);
const COMMIT_FILE_FIELDS = Object.freeze(['added', 'modified', 'removed']);

const normalizeDiffFileCount = (v) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);
const resolvePositiveBound = (v, fb) => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : fb);
const resolveMaxDiffFiles = (v) => resolvePositiveBound(v, DEFAULT_MAX_DIFF_FILES);

function normalizeFilePath(entry) {
  let raw = typeof entry === 'string' ? (entry.trim() || null) : null;
  if (raw === null && entry && typeof entry === 'object' && !Array.isArray(entry)) {
    for (const k of ['filename', 'path', 'name']) {
      if (typeof entry[k] === 'string' && entry[k].trim()) { raw = entry[k].trim(); break; }
    }
  }
  if (raw === null || raw.length > MAX_FILE_PATH_LEN) return null;
  const norm = raw.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  return norm && norm !== '.' && norm.length <= MAX_FILE_PATH_LEN ? norm : null;
}

function extractDiffFileCount(payload, opts = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { diffFileCount: null, source: null };
  const maxEntries = resolvePositiveBound(opts && opts.maxEntries, MAX_TRAVERSAL_ENTRIES), maxCommits = resolvePositiveBound(opts && opts.maxCommits, MAX_COMMITS_TRAVERSED), maxDiffFiles = resolveMaxDiffFiles(opts && opts.maxDiffFiles);
  if (Array.isArray(payload.files)) {
    if (payload.files.length === 0) return { diffFileCount: 0, source: 'files' };
    const seen = new Set(), truncated = payload.files.length > maxEntries;
    for (let i = 0, lim = Math.min(payload.files.length, maxEntries); i < lim; i += 1) {
      const norm = normalizeFilePath(payload.files[i]);
      if (norm !== null) seen.add(norm);
    }
    if (truncated) return { diffFileCount: seen.size > maxDiffFiles ? seen.size : null, source: 'files', truncated: true };
    if (seen.size > 0) return { diffFileCount: seen.size, source: 'files' };
  }

  if (Array.isArray(payload.commits) && payload.commits.length > 0) {
    const seen = new Set();
    let sawEmpty = false, sawInvalid = false, visited = 0, truncated = payload.commits.length > maxCommits;
    for (let c = 0, clim = Math.min(payload.commits.length, maxCommits); c < clim && !(truncated && visited >= maxEntries); c += 1) {
      const commit = payload.commits[c];
      if (!commit || typeof commit !== 'object' || Array.isArray(commit)) continue;
      for (const field of COMMIT_FILE_FIELDS) {
        const list = commit[field];
        if (!Array.isArray(list)) continue;
        if (list.length === 0) { sawEmpty = true; continue; }
        for (let i = 0; i < list.length; i += 1) {
          if (visited >= maxEntries) { truncated = true; break; }
          visited += 1;
          const norm = normalizeFilePath(list[i]);
          if (norm !== null) seen.add(norm); else sawInvalid = true;
        }
        if (truncated && visited >= maxEntries) break;
      }
    }
    if (truncated) return { diffFileCount: seen.size > maxDiffFiles ? seen.size : null, source: 'commits', truncated: true };
    if (seen.size > 0) return { diffFileCount: seen.size, source: 'commits' };
    if (sawEmpty && !sawInvalid) return { diffFileCount: 0, source: 'commits' };
  }

  const flaggedTrunc = payload.diffFilesTruncated === true || payload.diff_files_truncated === true;
  for (const key of EXPLICIT_COUNT_KEYS) {
    const count = normalizeDiffFileCount(payload[key]);
    if (count !== null) return flaggedTrunc ? { diffFileCount: count > maxDiffFiles ? count : null, source: key, truncated: true } : { diffFileCount: count, source: key };
  }
  return flaggedTrunc ? { diffFileCount: null, source: 'diffFilesTruncated', truncated: true } : { diffFileCount: null, source: null };
}

function extractJobDiffFileCount(job, metadata, opts) {
  const fromJob = extractDiffFileCount(job, opts);
  if (fromJob.diffFileCount !== null || fromJob.truncated === true) return fromJob;
  let metaObj = metadata === undefined && job && typeof job === 'object' && !Array.isArray(job) ? job.metadata : metadata;
  if (typeof metaObj === 'string' && metaObj.trim()) { try { metaObj = JSON.parse(metaObj); } catch { metaObj = null; } }
  return extractDiffFileCount(metaObj, opts);
}

function evaluateDiffSizeBreaker(input, opts = {}) {
  const maxDiffFiles = resolveMaxDiffFiles(opts && opts.maxDiffFiles);
  const isInfo = Boolean(input && typeof input === 'object' && !Array.isArray(input) && ('diffFileCount' in input || 'truncated' in input));
  const normalized = normalizeDiffFileCount(isInfo ? input.diffFileCount : input);
  const truncated = Boolean((isInfo && input.truncated) || (opts && opts.truncated));

  if (normalized !== null && normalized > maxDiffFiles) {
    return { held: true, status: 'NOT CHECKED', reason: REASON_EXCEEDS_LIMIT, detail: `Push touches ${normalized} files, exceeding the Continuous-tier MAX_DIFF_FILES limit of ${maxDiffFiles}.`, diffFileCount: normalized, maxDiffFiles, ...(truncated ? { truncated: true } : {}) };
  }
  if (truncated) {
    return { held: true, status: 'NOT CHECKED', reason: REASON_FILE_LIST_TRUNCATED, detail: `Push file list exceeded traversal limits and was truncated before diff size could be verified against the Continuous-tier MAX_DIFF_FILES limit of ${maxDiffFiles}.`, diffFileCount: null, maxDiffFiles, truncated: true };
  }
  if (normalized === null) {
    return { held: false, status: 'UNKNOWN', reason: REASON_FILE_LIST_UNAVAILABLE, detail: 'Push payload did not include a changed-file list or valid diff file count.', diffFileCount: null, maxDiffFiles };
  }
  return { held: false, status: 'ALLOWED', diffFileCount: normalized, maxDiffFiles };
}

function applyDiffFilesMetadata(metaObj, diffFiles, opts = {}) {
  const safe = normalizeDiffFileCount(diffFiles);
  const truncated = Boolean(opts && opts.truncated === true);
  if (safe === null && !truncated) return metaObj;
  return { ...(metaObj || {}), ...(safe !== null ? { diffFiles: safe } : {}), ...(truncated ? { diffFilesTruncated: true } : {}) };
}

const buildNotCheckedResult = (reasonText, detail) => ({
  ...(detail && typeof detail === 'object' && !Array.isArray(detail) ? detail : {}), notChecked: true, reason: reasonText, findings: [],
});

const buildHeldScanResult = (breaker, diffInfo) => ({
  status: 'not_checked', notChecked: true, held: true, reason: breaker.reason, notCheckedReason: breaker.reason,
  detail: breaker.detail, diffFileCount: breaker.diffFileCount, maxDiffFiles: breaker.maxDiffFiles,
  ...(diffInfo && diffInfo.source ? { source: diffInfo.source } : {}), ...(breaker.truncated ? { truncated: true } : {}),
  modules: [], totalModules: 0, completedModules: 0, totalIssues: 0, totalFixed: 0, duration: 0, error: breaker.detail,
});

async function failClosedHold({ job, reason, errMsg, queueStore, sql, claimOf, isStale, staleTickResult, reclaimed }) {
  if (typeof queueStore.markFailed === 'function') {
    try {
      if (isStale(await queueStore.markFailed(job.id, `[diff-size-breaker] ${errMsg}`, true, sql, { claim: claimOf(job) }))) return staleTickResult(job, reclaimed);
    } catch (cleanupErr) {
      console.error('[scan-worker] markFailed cleanup after diff-size hold failure failed:', cleanupErr && cleanupErr.message ? cleanupErr.message : cleanupErr);
    }
  }
  return { ok: false, jobId: job.id, held: false, notChecked: false, reason, error: errMsg, reclaimed };
}

async function holdJobForDiffSize({ job, rowMeta, diffInfo, breaker, maxDiffFiles, queueStore, sql, claimOf, isStale, staleTickResult, reclaimed, deliverCallback }) {
  const info = diffInfo || extractJobDiffFileCount(job, rowMeta, { maxDiffFiles });
  const decision = breaker || evaluateDiffSizeBreaker(info, { maxDiffFiles });
  if (!decision.held) return null;
  if (typeof queueStore.markNotChecked !== 'function') {
    return failClosedHold({ job, reason: decision.reason, errMsg: 'queueStore.markNotChecked is required to hold job', queueStore, sql, claimOf, isStale, staleTickResult, reclaimed });
  }
  try {
    const marked = await queueStore.markNotChecked(job.id, decision.reason, sql, {
      claim: claimOf(job),
      detail: { held: true, status: decision.status, detail: decision.detail, diffFileCount: decision.diffFileCount, maxDiffFiles: decision.maxDiffFiles, source: info.source, ...(decision.truncated ? { truncated: true } : {}) },
    });
    if (isStale(marked)) return staleTickResult(job, reclaimed);
  } catch (err) {
    const errMsg = `markNotChecked failed: ${err && err.message ? err.message : String(err)}`;
    console.error('[scan-worker] markNotChecked (diff-size breaker) failed:', errMsg);
    return failClosedHold({ job, reason: decision.reason, errMsg, queueStore, sql, claimOf, isStale, staleTickResult, reclaimed });
  }
  const cb = typeof deliverCallback === 'function' ? await deliverCallback(buildHeldScanResult(decision, info)) : null;
  return {
    ok: true, jobId: job.id, held: true, notChecked: true, status: decision.status, reason: decision.reason, detail: decision.detail,
    diffFileCount: decision.diffFileCount, maxDiffFiles: decision.maxDiffFiles,
    ...(decision.truncated ? { truncated: true } : {}), ...(cb && cb.delivery ? { callback: cb.delivery } : {}), reclaimed,
  };
}

/** Count unknown (e.g. a Signal Bus push carries no file list): the scan still runs, but the breaker says NOT CHECKED, never a silent pass. */
const buildBreakerNotChecked = (decision) => ({ status: 'not_checked', reason: decision.reason, detail: decision.detail, maxDiffFiles: decision.maxDiffFiles });

async function applyDiffSizeBreaker(args) {
  const info = extractJobDiffFileCount(args.job, args.rowMeta, { maxDiffFiles: args.maxDiffFiles });
  const decision = evaluateDiffSizeBreaker(info, { maxDiffFiles: args.maxDiffFiles });
  if (!decision.held) return decision.status === 'UNKNOWN' ? { notCheckedNote: buildBreakerNotChecked(decision) } : null;
  if (args.mergeGateReason && String((args.rowMeta && args.rowMeta.reason) || '').toLowerCase() === args.mergeGateReason) return { downgradeToDeterministic: true };
  return holdJobForDiffSize({ ...args, diffInfo: info, breaker: decision });
}

module.exports = {
  DEFAULT_MAX_DIFF_FILES, MAX_TRAVERSAL_ENTRIES, MAX_COMMITS_TRAVERSED, MAX_FILE_PATH_LEN,
  REASON_EXCEEDS_LIMIT, REASON_FILE_LIST_UNAVAILABLE, REASON_FILE_LIST_TRUNCATED,
  normalizeDiffFileCount, resolveMaxDiffFiles, normalizeFilePath, extractDiffFileCount, extractJobDiffFileCount,
  evaluateDiffSizeBreaker, applyDiffFilesMetadata, buildNotCheckedResult, buildHeldScanResult, holdJobForDiffSize, applyDiffSizeBreaker, buildBreakerNotChecked,
};

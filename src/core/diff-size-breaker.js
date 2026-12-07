'use strict';

/**
 * GT-F.65 (ROADMAP KI #34) — Continuous-tier MAX_DIFF_FILES diff-size circuit breaker.
 * Zero-dep canonical helper: extracts/deduplicates changed file counts from push payloads
 * with bounded traversal and evaluates three-state breaker verdicts (ALLOWED / NOT CHECKED / UNKNOWN).
 */

const DEFAULT_MAX_DIFF_FILES = 20;
const MAX_TRAVERSAL_ENTRIES = 5000;
const MAX_COMMITS_TRAVERSED = 500;
const MAX_FILE_PATH_LEN = 4096;
const REASON_EXCEEDS_LIMIT = 'diff_size_exceeds_limit';
const REASON_FILE_LIST_UNAVAILABLE = 'diff_file_list_unavailable';
const EXPLICIT_COUNT_KEYS = Object.freeze(['diff_files', 'changed_files', 'diffFiles', 'changedFiles']);
const COMMIT_FILE_FIELDS = Object.freeze(['added', 'modified', 'removed']);

function normalizeDiffFileCount(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

function resolvePositiveBound(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function resolveMaxDiffFiles(value) {
  return resolvePositiveBound(value, DEFAULT_MAX_DIFF_FILES);
}

function normalizeFilePath(entry) {
  let raw = null;
  if (typeof entry === 'string') raw = entry;
  else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    const obj = /** @type {Record<string, unknown>} */ (entry);
    if (typeof obj.filename === 'string') raw = obj.filename;
    else if (typeof obj.path === 'string') raw = obj.path;
  }
  if (raw === null) return null;
  const trimmed = raw.trim();
  return trimmed && trimmed.length <= MAX_FILE_PATH_LEN ? trimmed : null;
}

function extractDiffFileCount(payload, opts = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { diffFileCount: null, source: null };
  const p = /** @type {Record<string, unknown>} */ (payload);
  const maxEntries = resolvePositiveBound(opts && opts.maxEntries, MAX_TRAVERSAL_ENTRIES);
  const maxCommits = resolvePositiveBound(opts && opts.maxCommits, MAX_COMMITS_TRAVERSED);

  if (Array.isArray(p.files)) {
    if (p.files.length === 0) return { diffFileCount: 0, source: 'files' };
    const seen = new Set();
    const limit = Math.min(p.files.length, maxEntries);
    for (let i = 0; i < limit; i += 1) {
      const normalized = normalizeFilePath(p.files[i]);
      if (normalized !== null) seen.add(normalized);
    }
    if (seen.size > 0) {
      return p.files.length > maxEntries
        ? { diffFileCount: seen.size, source: 'files', truncated: true }
        : { diffFileCount: seen.size, source: 'files' };
    }
  }

  if (Array.isArray(p.commits) && p.commits.length > 0) {
    const seen = new Set();
    let hasFileList = false;
    let entriesVisited = 0;
    let truncated = p.commits.length > maxCommits;
    const commitLimit = Math.min(p.commits.length, maxCommits);
    for (let c = 0; c < commitLimit; c += 1) {
      const commit = p.commits[c];
      if (!commit || typeof commit !== 'object' || Array.isArray(commit)) continue;
      const obj = /** @type {Record<string, unknown>} */ (commit);
      for (let f = 0; f < COMMIT_FILE_FIELDS.length; f += 1) {
        const list = obj[COMMIT_FILE_FIELDS[f]];
        if (!Array.isArray(list)) continue;
        hasFileList = true;
        for (let i = 0; i < list.length; i += 1) {
          if (entriesVisited >= maxEntries) { truncated = true; break; }
          entriesVisited += 1;
          const normalized = normalizeFilePath(list[i]);
          if (normalized !== null) seen.add(normalized);
        }
        if (truncated && entriesVisited >= maxEntries) break;
      }
      if (truncated && entriesVisited >= maxEntries) break;
    }
    if (hasFileList) {
      return truncated
        ? { diffFileCount: seen.size, source: 'commits', truncated: true }
        : { diffFileCount: seen.size, source: 'commits' };
    }
  }

  for (let i = 0; i < EXPLICIT_COUNT_KEYS.length; i += 1) {
    const key = EXPLICIT_COUNT_KEYS[i];
    if (p[key] === undefined || p[key] === null) continue;
    const count = normalizeDiffFileCount(p[key]);
    if (count !== null) return { diffFileCount: count, source: key };
  }
  return { diffFileCount: null, source: null };
}

function extractJobDiffFileCount(job, metadata) {
  const fromJob = extractDiffFileCount(job);
  if (fromJob.diffFileCount !== null) return fromJob;
  let metaObj = metadata;
  if (metaObj === undefined && job && typeof job === 'object' && !Array.isArray(job)) {
    metaObj = /** @type {Record<string, unknown>} */ (job).metadata;
  }
  if (typeof metaObj === 'string' && metaObj.trim()) {
    try { metaObj = JSON.parse(metaObj); } catch { metaObj = null; }
  }
  return extractDiffFileCount(metaObj);
}

function evaluateDiffSizeBreaker(diffFileCount, opts = {}) {
  const maxDiffFiles = resolveMaxDiffFiles(opts && opts.maxDiffFiles);
  const normalized = normalizeDiffFileCount(diffFileCount);
  if (normalized === null) {
    return {
      held: false,
      status: 'UNKNOWN',
      reason: REASON_FILE_LIST_UNAVAILABLE,
      detail: 'Push payload did not include a changed-file list or valid diff file count.',
      diffFileCount: null,
      maxDiffFiles,
    };
  }
  if (normalized > maxDiffFiles) {
    return {
      held: true,
      status: 'NOT CHECKED',
      reason: REASON_EXCEEDS_LIMIT,
      detail: `Push touches ${normalized} files, exceeding the Continuous-tier MAX_DIFF_FILES limit of ${maxDiffFiles}.`,
      diffFileCount: normalized,
      maxDiffFiles,
    };
  }
  return { held: false, status: 'ALLOWED', diffFileCount: normalized, maxDiffFiles };
}

function applyDiffFilesMetadata(metaObj, diffFiles) {
  const safe = normalizeDiffFileCount(diffFiles);
  return safe === null ? metaObj : { ...(metaObj || {}), diffFiles: safe };
}

function buildNotCheckedResult(reasonText, detail) {
  const extra = detail && typeof detail === 'object' && !Array.isArray(detail) ? detail : null;
  return { ...(extra || {}), notChecked: true, reason: reasonText, findings: [] };
}

async function holdJobForDiffSize({ job, rowMeta, maxDiffFiles, queueStore, sql, claimOf, isStale, staleTickResult, reclaimed }) {
  const diffInfo = extractJobDiffFileCount(job, rowMeta);
  const breaker = evaluateDiffSizeBreaker(diffInfo.diffFileCount, { maxDiffFiles });
  if (!breaker.held) return null;
  try {
    if (typeof queueStore.markNotChecked === 'function' && isStale(await queueStore.markNotChecked(job.id, breaker.reason, sql, {
      claim: claimOf(job),
      detail: {
        held: true, status: breaker.status, detail: breaker.detail,
        diffFileCount: breaker.diffFileCount, maxDiffFiles: breaker.maxDiffFiles, source: diffInfo.source,
      },
    }))) {
      return staleTickResult(job, reclaimed);
    }
  } catch (err) {
    console.error('[scan-worker] markNotChecked (diff-size breaker) failed:', err && err.message ? err.message : err);
  }
  return {
    ok: true, jobId: job.id, held: true, notChecked: true, status: breaker.status,
    reason: breaker.reason, detail: breaker.detail,
    diffFileCount: breaker.diffFileCount, maxDiffFiles: breaker.maxDiffFiles, reclaimed,
  };
}

module.exports = {
  DEFAULT_MAX_DIFF_FILES,
  MAX_TRAVERSAL_ENTRIES,
  MAX_COMMITS_TRAVERSED,
  MAX_FILE_PATH_LEN,
  REASON_EXCEEDS_LIMIT,
  REASON_FILE_LIST_UNAVAILABLE,
  normalizeDiffFileCount,
  resolveMaxDiffFiles,
  extractDiffFileCount,
  extractJobDiffFileCount,
  evaluateDiffSizeBreaker,
  applyDiffFilesMetadata,
  buildNotCheckedResult,
  holdJobForDiffSize,
};

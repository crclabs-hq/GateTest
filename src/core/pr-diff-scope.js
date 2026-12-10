'use strict';

/**
 * PR Diff-Scope Resolver (GT-F.262 / KI 199).
 *
 * Keeps pull-request scans scoped strictly to the PR's own changes even when
 * the PR branch merges `main`:
 *   1. Prefer explicit git-host compare API file lists (three-dot compare).
 *   2. Fall back to three-dot `merge-base(base, head)..head` git diff.
 *   3. Refuse silent two-dot or whole-repo fallback: report `not_checked`.
 */

const { gitSync } = require('./hosted-mode');
const { isSafeRevision } = require('./diff-base');

const HUNK_HEADER_RE = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;
const SAFE_GIT_FLAGS = Object.freeze([
  '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.untrackedCache=false', '-c', 'core.quotepath=false',
]);

function normalizeRepoPath(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
}

function normalizeFileList(items) {
  return [...new Set(items.map(normalizeRepoPath).filter(Boolean))].sort();
}

function normalizeLineNumbers(lines) {
  if (!Array.isArray(lines)) return [];
  return [...new Set(lines.filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);
}

function parsePatchAddedLines(patchText) {
  if (typeof patchText !== 'string' || !patchText) return [];
  const added = [];
  let lineNo = 0;
  let inHunk = false;
  for (const line of patchText.split(/\r?\n/)) {
    const hunk = HUNK_HEADER_RE.exec(line);
    if (hunk) { lineNo = Number(hunk[1]); inHunk = true; continue; }
    if (!inHunk || line.startsWith('\\')) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) { added.push(lineNo); lineNo += 1; }
    else if (!line.startsWith('-')) lineNo += 1;
  }
  return normalizeLineNumbers(added);
}

function parseUnifiedDiffAddedLines(diffText) {
  const byFile = {};
  if (typeof diffText !== 'string' || !diffText) return byFile;
  for (const chunk of diffText.split(/^diff --git /m)) {
    const hunkIdx = chunk.search(/^@@ /m);
    if (hunkIdx === -1) continue;
    const header = chunk.slice(0, hunkIdx);
    const plusMatch = /^\+\+\+ (.+)$/m.exec(header);
    if (!plusMatch) continue;
    const rawTarget = plusMatch[1].trim();
    if (rawTarget === '/dev/null') continue;
    const file = normalizeRepoPath(rawTarget.startsWith('b/') ? rawTarget.slice(2) : rawTarget);
    if (!file) continue;
    const lines = parsePatchAddedLines(chunk.slice(hunkIdx));
    if (lines.length > 0) byFile[file] = lines;
  }
  return byFile;
}

function extractCompareEntries(compareApiFiles) {
  const files = [];
  const addedLinesByFile = {};
  for (const entry of compareApiFiles) {
    if (typeof entry === 'string') {
      const p = normalizeRepoPath(entry);
      if (p) files.push(p);
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const p = normalizeRepoPath(entry.filename || entry.path || '');
    if (!p) continue;
    files.push(p);
    const parsed = Array.isArray(entry.addedLines)
      ? normalizeLineNumbers(entry.addedLines)
      : parsePatchAddedLines(entry.patch);
    if (parsed.length > 0) addedLinesByFile[p] = parsed;
  }
  return { files: normalizeFileList(files), addedLinesByFile };
}

function normalizeAddedLinesMap(rawMap, allowedFiles) {
  const allowed = new Set(allowedFiles);
  const out = {};
  if (!rawMap || typeof rawMap !== 'object') return out;
  for (const [rawFile, lines] of Object.entries(rawMap)) {
    const p = normalizeRepoPath(rawFile);
    if (!p || !allowed.has(p)) continue;
    const clean = normalizeLineNumbers(lines);
    if (clean.length > 0) out[p] = clean;
  }
  return out;
}

function computeExcludedMainFiles(twoDotDiffFiles, scopedFiles) {
  if (!Array.isArray(twoDotDiffFiles) || twoDotDiffFiles.length === 0) return [];
  const scopedSet = new Set(scopedFiles);
  return normalizeFileList(twoDotDiffFiles).filter((f) => !scopedSet.has(f));
}

function notCheckedScope(reason, meta = {}) {
  return {
    status: 'not_checked', source: 'unavailable', reason,
    files: [], addedLinesByFile: {}, excludedMainFiles: [],
    headSha: meta.headSha || null, baseSha: meta.baseSha || null, mergeBaseSha: meta.mergeBaseSha || null,
  };
}

function resolvePrDiffScope(input = {}) {
  const {
    compareApiFiles, mergeBaseDiffFiles, twoDotDiffFiles, addedLinesByFile,
    headSha = null, baseSha = null, mergeBaseSha = null, reason,
  } = input || {};
  const meta = { headSha, baseSha, mergeBaseSha };

  if (Array.isArray(compareApiFiles)) {
    const { files, addedLinesByFile: entryLines } = extractCompareEntries(compareApiFiles);
    return {
      status: 'scoped', source: 'compare_api', files,
      addedLinesByFile: { ...normalizeAddedLinesMap(addedLinesByFile, files), ...entryLines },
      excludedMainFiles: computeExcludedMainFiles(twoDotDiffFiles, files), ...meta,
    };
  }
  if (Array.isArray(mergeBaseDiffFiles)) {
    const files = normalizeFileList(mergeBaseDiffFiles);
    return {
      status: 'scoped', source: 'three_dot_merge_base', files,
      addedLinesByFile: normalizeAddedLinesMap(addedLinesByFile, files),
      excludedMainFiles: computeExcludedMainFiles(twoDotDiffFiles, files), ...meta,
    };
  }
  const msg = typeof reason === 'string' && reason.trim()
    ? reason.trim()
    : 'neither compare API nor three-dot merge-base diff is available; refusing two-dot or whole-repo fallback';
  return notCheckedScope(msg, meta);
}

function buildSafeGitEnv() {
  const childEnv = {};
  for (const [key, val] of Object.entries(process.env)) {
    if (!key.startsWith('GIT_')) childEnv[key] = val;
  }
  childEnv.GIT_OPTIONAL_LOCKS = '0';
  return childEnv;
}

function runGit(repoDir, args) {
  try {
    const out = gitSync([...SAFE_GIT_FLAGS, ...args], {
      hosted: false, cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10000, maxBuffer: 32 * 1024 * 1024, env: buildSafeGitEnv(),
    });
    return { ok: true, out };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : 'git command failed' };
  }
}

function collectTwoDotCandidates(repoDir, baseSha, headSha) {
  const candidates = [];
  const baseTwoDot = runGit(repoDir, ['diff', '--name-only', '-z', baseSha, headSha]);
  if (baseTwoDot.ok) candidates.push(...baseTwoDot.out.split('\0').filter(Boolean));
  const revParents = runGit(repoDir, ['rev-list', '--parents', '-n', '1', headSha]);
  if (revParents.ok) {
    const parents = revParents.out.trim().split(/\s+/).slice(1);
    if (parents.length >= 2) {
      const prevTipDiff = runGit(repoDir, ['diff', '--name-only', '-z', parents[0], headSha]);
      if (prevTipDiff.ok) candidates.push(...prevTipDiff.out.split('\0').filter(Boolean));
    }
  }
  return candidates;
}

function resolvePrDiffFromGit({ repoDir, baseRef, headRef = 'HEAD' } = {}) {
  if (typeof repoDir !== 'string' || !repoDir.trim()) return notCheckedScope('missing repoDir for git diff resolution');
  if (!isSafeRevision(baseRef) || !isSafeRevision(headRef)) {
    return notCheckedScope('invalid or unsafe git ref supplied for diff resolution');
  }
  const headRes = runGit(repoDir, ['rev-parse', '--verify', '--quiet', `${headRef}^{commit}`]);
  const baseRes = runGit(repoDir, ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`]);
  const headSha = headRes.ok ? headRes.out.trim() : null;
  const baseSha = baseRes.ok ? baseRes.out.trim() : null;
  if (!headSha || !baseSha) return notCheckedScope('unable to resolve baseRef or headRef commit in repository', { headSha, baseSha });
  const mbRes = runGit(repoDir, ['merge-base', baseSha, headSha]);
  if (!mbRes.ok || !mbRes.out.trim()) return notCheckedScope('unable to resolve git merge-base between baseRef and headRef', { headSha, baseSha });
  const mergeBaseSha = mbRes.out.trim();
  const diffNames = runGit(repoDir, ['diff', '--name-only', '-z', mergeBaseSha, headSha]);
  if (!diffNames.ok) return notCheckedScope('unable to compute three-dot merge-base git diff', { headSha, baseSha, mergeBaseSha });
  const mergeBaseDiffFiles = diffNames.out.split('\0').filter(Boolean);
  const diffPatch = runGit(repoDir, ['diff', '--unified=0', '--no-color', mergeBaseSha, headSha]);
  const addedLinesByFile = diffPatch.ok ? parseUnifiedDiffAddedLines(diffPatch.out) : {};
  const twoDotDiffFiles = collectTwoDotCandidates(repoDir, baseSha, headSha);
  return resolvePrDiffScope({ mergeBaseDiffFiles, twoDotDiffFiles, addedLinesByFile, headSha, baseSha, mergeBaseSha });
}

function findingFilePath(finding) {
  if (!finding || typeof finding !== 'object') return '';
  const raw = finding.file || finding.path || finding.filePath || (finding.location && finding.location.file);
  return typeof raw === 'string' ? normalizeRepoPath(raw) : '';
}

function filterFindingsToPrScope(findings, scope) {
  const list = Array.isArray(findings) ? findings : [];
  if (!scope || scope.status !== 'scoped' || !Array.isArray(scope.files)) {
    return { inScope: [], outOfScope: [...list], scopeStatus: 'not_checked' };
  }
  const scopedSet = new Set(normalizeFileList(scope.files));
  const inScope = [];
  const outOfScope = [];
  for (const finding of list) {
    const file = findingFilePath(finding);
    if (file && scopedSet.has(file)) inScope.push(finding);
    else outOfScope.push(finding);
  }
  return { inScope, outOfScope, scopeStatus: 'scoped' };
}

const DIFF_ONLY_OPT_OUT_ENV = 'GATETEST_BLOCK_ON_ALL';

function diffOnlyBlockingEnabled({ env = process.env, blockOnAll = false } = {}) {
  if (blockOnAll === true) return false;
  const v = String((env && env[DIFF_ONLY_OPT_OUT_ENV]) || '').trim().toLowerCase();
  return !(v === '1' || v === 'true' || v === 'yes' || v === 'on');
}

function findingLine(finding) {
  const n = finding && (finding.line ?? (finding.location && finding.location.line));
  return Number.isInteger(n) && n > 0 ? n : null;
}

function isIntroducedByDiff(finding, scope) {
  const file = findingFilePath(finding);
  if (!file || !scope.files.includes(file)) return false;
  const added = scope.addedLinesByFile && scope.addedLinesByFile[file];
  const line = findingLine(finding);
  if (!line || !Array.isArray(added) || added.length === 0) return true;
  return added.includes(line);
}

/**
 * GT-C.14: split findings into those that block (introduced by the diff) and
 * the legacy backlog (pre-existing; reported, never blocking, never dropped).
 * Unresolved scope or explicit opt-out: everything blocks, with a note.
 */
function partitionDiffOnlyFindings(findings, scope, opts = {}) {
  const list = Array.isArray(findings) ? findings : [];
  if (!diffOnlyBlockingEnabled(opts)) {
    return { mode: 'block-all', scopeStatus: 'disabled', blocking: [...list], legacyBacklog: [], legacyBacklogCount: 0, note: 'Diff-only blocking disabled (opt-out): every finding blocks.' };
  }
  if (!scope || scope.status !== 'scoped' || !Array.isArray(scope.files)) {
    const why = (scope && scope.reason) || 'diff base could not be resolved';
    return { mode: 'block-all', scopeStatus: 'not_checked', blocking: [...list], legacyBacklog: [], legacyBacklogCount: 0, note: `NOT CHECKED: diff scoping (${why}); falling back to full blocking.` };
  }
  const blocking = [];
  const legacyBacklog = [];
  for (const f of list) (isIntroducedByDiff(f, scope) ? blocking : legacyBacklog).push(f);
  return { mode: 'diff-only', scopeStatus: 'scoped', blocking, legacyBacklog, legacyBacklogCount: legacyBacklog.length, note: null };
}

function evaluateDiffOnlyGate(findings, scope, opts = {}) {
  const part = partitionDiffOnlyFindings(findings, scope, opts);
  const blockers = part.blocking.filter((f) => !f || f.severity === undefined || f.severity === 'error');
  return { ...part, blockingCount: blockers.length, gate: blockers.length > 0 ? 'BLOCKED' : 'PASSED' };
}

const COMPARE_API_FILE_CAP = 300;
const HEX_SHA_RE = /^[0-9a-f]{40}$/i;

function extractCompareMergeBaseSha(raw) {
  const candidates = [raw && raw.mergeBaseSha, raw && raw.merge_base_sha, raw && raw.merge_base_commit && raw.merge_base_commit.sha, raw && raw.mergeBaseCommit && raw.mergeBaseCommit.sha];
  for (const c of candidates) if (typeof c === 'string' && HEX_SHA_RE.test(c.trim())) return c.trim().toLowerCase();
  return null;
}

function parseCompareApiResponse(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'compare API returned a non-object payload' };
  if (raw.truncated === true) return { ok: false, reason: 'compare API marked file list truncated' };
  if (!Array.isArray(raw.files)) return { ok: false, reason: 'compare API response missing files array' };
  if (raw.files.length >= COMPARE_API_FILE_CAP && raw.complete !== true) {
    return { ok: false, reason: `compare API file list reached ${COMPARE_API_FILE_CAP}-file truncation limit` };
  }
  const compareApiFiles = [];
  const deletedFiles = [];
  for (const entry of raw.files) {
    if (typeof entry === 'string') {
      const p = normalizeRepoPath(entry);
      if (!p) return { ok: false, reason: 'compare API returned an empty file path' };
      compareApiFiles.push({ filename: p });
      continue;
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { ok: false, reason: 'compare API returned a malformed file entry' };
    const p = normalizeRepoPath(typeof entry.filename === 'string' ? entry.filename : (typeof entry.path === 'string' ? entry.path : ''));
    if (!p) return { ok: false, reason: 'compare API returned a file entry without a valid filename' };
    const st = typeof entry.status === 'string' ? entry.status.toLowerCase() : '';
    if (st === 'removed' || st === 'deleted') { deletedFiles.push(p); continue; }
    if (st === 'renamed') {
      const prev = normalizeRepoPath(entry.previous_filename || entry.previousFilename || '');
      if (prev && prev !== p) deletedFiles.push(prev);
    }
    const item = { filename: p };
    if (typeof entry.patch === 'string' && entry.patch) item.patch = entry.patch;
    if (Array.isArray(entry.addedLines)) item.addedLines = entry.addedLines;
    compareApiFiles.push(item);
  }
  return { ok: true, compareApiFiles, deletedFiles: normalizeFileList(deletedFiles), mergeBaseSha: extractCompareMergeBaseSha(raw), status: typeof raw.status === 'string' ? raw.status : null };
}

function selectCompareBase({ baseRef, origBaseRef, baseSource, defaultBranch } = {}) {
  if (baseSource === 'push-before' && baseRef === origBaseRef && typeof defaultBranch === 'string' && isSafeRevision(defaultBranch)) return defaultBranch;
  return typeof baseRef === 'string' && isSafeRevision(baseRef) ? baseRef : null;
}

function isIntentionallyNonScannable(p, rawPath, unreadWhy) {
  if (!unreadWhy || typeof unreadWhy !== 'object') return false;
  if (typeof unreadWhy.filter === 'function') {
    if (!unreadWhy.filter(p)) return true;
    if (rawPath && rawPath !== p && !unreadWhy.filter(rawPath)) return true;
  }
  const empty = unreadWhy.empty;
  if (empty && typeof empty.has === 'function' && (empty.has(p) || (rawPath && rawPath !== p && empty.has(rawPath)))) return true;
  const skipped = unreadWhy.skipped;
  if (skipped && typeof skipped.get === 'function') {
    const why = skipped.get(p) ?? (rawPath && rawPath !== p ? skipped.get(rawPath) : undefined);
    if (why === 'binary') return true;
  }
  return false;
}

function applyComparePrDiffScope({
  compareApiFiles, compareDeletedFiles = [], twoDotChanged, readable = [], headTreePaths = [], unreadableChanged = [],
  unreadWhy = null, headTreeIncomplete = false, headSha = null, baseSha = null, mergeBaseSha = null, reason,
} = {}) {
  const twoDotList = twoDotChanged instanceof Map ? [...twoDotChanged.keys()] : [];
  const prScope = resolvePrDiffScope({ compareApiFiles, twoDotDiffFiles: twoDotList, headSha, baseSha, mergeBaseSha, reason });
  if (prScope.status !== 'scoped') return { applied: false, prScope };

  const readableByPath = new Map();
  for (const f of readable) if (f && typeof f.path === 'string') readableByPath.set(normalizeRepoPath(f.path), f);
  const headTreeByNorm = new Map();
  for (const raw of headTreePaths) {
    const norm = normalizeRepoPath(raw);
    if (norm && !headTreeByNorm.has(norm)) headTreeByNorm.set(norm, raw);
  }
  const twoDotByNorm = new Map();
  if (twoDotChanged instanceof Map) for (const [k, v] of twoDotChanged.entries()) twoDotByNorm.set(normalizeRepoPath(k), v);
  const exactMergeBase = Boolean(mergeBaseSha && baseSha && mergeBaseSha.toLowerCase() === baseSha.toLowerCase());
  const scopedSet = new Set(prScope.files);

  const changedAll = new Map();
  const scopedDeleted = new Set(normalizeFileList(Array.isArray(compareDeletedFiles) ? compareDeletedFiles : []));
  const scopedUnreadable = new Set((Array.isArray(unreadableChanged) ? unreadableChanged : []).map(normalizeRepoPath).filter((p) => p && scopedSet.has(p)));

  for (const p of prScope.files) {
    if (!headTreeByNorm.has(p)) {
      if (headTreeIncomplete) scopedUnreadable.add(p);
      else scopedDeleted.add(p);
      continue;
    }
    const headEntry = readableByPath.get(p);
    if (!headEntry) {
      if (!isIntentionallyNonScannable(p, headTreeByNorm.get(p), unreadWhy)) scopedUnreadable.add(p);
      continue;
    }
    const patchLines = prScope.addedLinesByFile[p];
    const hasTwoDot = twoDotByNorm.has(p);
    const lineSet = (exactMergeBase && hasTwoDot) ? twoDotByNorm.get(p)
      : (Array.isArray(patchLines) && patchLines.length > 0) ? new Set(patchLines)
        : hasTwoDot ? twoDotByNorm.get(p) : 'all';
    changedAll.set(headEntry.path, lineSet);
  }
  return { applied: true, prScope, changedAll, deletedFiles: [...scopedDeleted].sort(), unreadableChanged: [...scopedUnreadable].sort() };
}

function summarizePrDiffScope(prScope) {
  if (!prScope || typeof prScope !== 'object') return null;
  if (prScope.status === 'scoped') {
    return { status: prScope.status, source: prScope.source, excludedMainFiles: Array.isArray(prScope.excludedMainFiles) ? prScope.excludedMainFiles.length : 0, mergeBaseSha: prScope.mergeBaseSha || null };
  }
  return { status: prScope.status || 'not_checked', source: prScope.source || 'unavailable', reason: prScope.reason || 'compare metadata unavailable' };
}

module.exports = {
  resolvePrDiffScope, resolvePrDiffFromGit, filterFindingsToPrScope,
  partitionDiffOnlyFindings, evaluateDiffOnlyGate, diffOnlyBlockingEnabled, DIFF_ONLY_OPT_OUT_ENV,
  parsePatchAddedLines, normalizeRepoPath,
  COMPARE_API_FILE_CAP, parseCompareApiResponse, selectCompareBase, applyComparePrDiffScope, summarizePrDiffScope,
};

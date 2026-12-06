'use strict';

/**
 * Multi-PR merge_group batch resolution for PrSizeModule.
 *
 * Mirrors scripts/ci/verify-merge-group-guardrails.mjs: on a multi-PR
 * merge-train batch (`merge_group` event with a strict first-parent chain of
 * >= 2 genuine merge commits from merge-base(base, HEAD) to HEAD), each PR
 * merge commit is evaluated individually against its first parent so N
 * compliant PRs never false-fail when their combined diff exceeds a single-PR
 * ceiling, while any individual oversized PR in the batch still blocks.
 */

const { resolveDiffBase, isSafeRevision } = require('./diff-base');
const { gitSync } = require('./hosted-mode');
const { honoured } = require('./inline-markers');

function readEventName(env = process.env) {
  return String((env && env.GITHUB_EVENT_NAME) || '').trim();
}

const DIFF_GIT_OPTS = { maxBuffer: 64 * 1024 * 1024, timeout: 60000 };
const MAX_BASELINE_BYTES = 5 * 1024 * 1024;

function tryGit(projectRoot, args, opts = {}) {
  try {
    const out = gitSync(args, {
      hosted: false,
      cwd: projectRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: opts.timeout || 10000,
      ...(opts.maxBuffer ? { maxBuffer: opts.maxBuffer } : {}),
    });
    return { ok: true, out: out || '', error: null, status: 0, signal: null };
  } catch (err) {
    const stderr = err && err.stderr ? String(err.stderr).trim() : '';
    const error = stderr || (err && err.message) || 'git command failed';
    const status = err && typeof err.status === 'number' ? err.status : null;
    const signal = (err && err.signal) || null;
    return { ok: false, out: '', error, status, signal }; // error-ok: callers inspect ok/error/status
  }
}

/**
 * Resolve a multi-PR merge-train batch chain `[{ sha, base }, ...]` in
 * chronological order (oldest PR merge first, HEAD last). Returns null unless
 * every commit along the first-parent path from merge-base(baseRef, HEAD) to
 * HEAD is a genuine >= 2-parent merge commit and there are at least 2 commits.
 */
function resolveMergeBatchChain(projectRoot, baseRef) {
  if (!baseRef || !isSafeRevision(baseRef)) return null;
  const mb = tryGit(projectRoot, ['merge-base', baseRef, 'HEAD']);
  const baseSha = mb.ok ? mb.out.trim() : '';
  if (!baseSha) return null;

  const revList = tryGit(projectRoot, ['rev-list', '--first-parent', '--reverse', `${baseSha}..HEAD`]);
  if (!revList.ok || !revList.out.trim()) return null;
  const shas = revList.out.trim().split(/\r?\n/).filter(Boolean);
  if (shas.length < 2) return null;

  const chain = [];
  let prev = baseSha;
  for (const sha of shas) {
    const p = tryGit(projectRoot, ['rev-list', '--parents', '-n', '1', sha]);
    if (!p.ok || !p.out.trim()) return null;
    const parents = p.out.trim().split(/\s+/).slice(1);
    if (parents.length < 2 || parents[0] !== prev) return null;
    chain.push({ sha, base: prev });
    prev = sha;
  }
  return chain;
}

function detectMergeBatch({ projectRoot, runnerOptions, moduleConfig, hosted, env = process.env }) {
  if (hosted === true) return null;
  if ((moduleConfig && moduleConfig.diff != null) || (runnerOptions && runnerOptions.diff != null)) return null;
  if (readEventName(env) !== 'merge_group') return null;

  const configuredBase = (moduleConfig && moduleConfig.baseBranch) || (runnerOptions && runnerOptions.baseBranch) || null;
  const resolved = resolveDiffBase({
    projectRoot,
    explicit: configuredBase,
    incrementalSince: runnerOptions && runnerOptions.incrementalSince,
    hosted: false,
    env,
  });
  const against = (moduleConfig && moduleConfig.against) || (runnerOptions && runnerOptions.against);
  const baseRef = (resolved && resolved.mergeBase) || (against && isSafeRevision(against) ? against : null);
  return baseRef ? resolveMergeBatchChain(projectRoot, baseRef) : null;
}

function getSliceDiff(projectRoot, base, sha) {
  if (!isSafeRevision(base) || !isSafeRevision(sha)) return { ok: false, out: '', error: 'unsafe revision' };
  const res = tryGit(projectRoot, ['diff', '--numstat', '-M', '-C', `${base}..${sha}`], DIFF_GIT_OPTS);
  return { ok: res.ok, out: res.out, error: res.error };
}

function getSliceDeletedFiles(projectRoot, base, sha) {
  if (!isSafeRevision(base) || !isSafeRevision(sha)) return { ok: false, files: new Set(), error: 'unsafe revision' };
  const res = tryGit(
    projectRoot,
    ['diff', '--diff-filter=D', '--name-only', '-z', '-M', '-C', `${base}..${sha}`],
    DIFF_GIT_OPTS,
  );
  if (!res.ok) return { ok: false, files: new Set(), error: res.error };
  const files = new Set(res.out.split('\0').filter(Boolean).map((p) => p.replace(/\\/g, '/')));
  return { ok: true, files, error: null };
}

function sliceContentDiffArgs(base, sha) {
  if (!isSafeRevision(base) || !isSafeRevision(sha)) return null;
  return ['diff', '-U0', '--no-color', '--no-ext-diff', '-M', '-C', `${base}..${sha}`];
}

function hasSliceBypass(projectRoot, base, sha) {
  if (!isSafeRevision(base) || !isSafeRevision(sha)) return false;
  const hit = tryGit(
    projectRoot,
    ['log', `${base}..${sha}`, '--fixed-strings', '--grep=[pr-size-ok]', '--format=%H', '-n', '1'],
    { timeout: 5000 },
  );
  return honoured('pr-size-ok', hit.ok && /^[0-9a-f]{7,}/m.test(hit.out));
}

function fileExistsAtCommit(projectRoot, sha, relPath) {
  if (!isSafeRevision(sha)) return false;
  const rel = String(relPath).replace(/\\/g, '/');
  return tryGit(projectRoot, ['cat-file', '-e', `${sha}:${rel}`]).ok;
}

function isGeneratedBaselineAtCommit(projectRoot, sha, relPath, headerRe) {
  if (!isSafeRevision(sha)) return false;
  const rel = String(relPath).replace(/\\/g, '/');
  if (!rel.endsWith('.json')) return false;
  const sizeRes = tryGit(projectRoot, ['cat-file', '-s', `${sha}:${rel}`]);
  if (!sizeRes.ok) return false;
  const bytes = Number.parseInt(sizeRes.out.trim(), 10);
  if (!Number.isFinite(bytes) || bytes <= 0 || bytes > MAX_BASELINE_BYTES) return false;
  const res = tryGit(projectRoot, ['show', `${sha}:${rel}`], { maxBuffer: MAX_BASELINE_BYTES + 1024 });
  if (!res.ok || !res.out) return false;
  const m = headerRe.exec(res.out.slice(0, 300));
  return !!m && fileExistsAtCommit(projectRoot, sha, m[1]);
}

function evaluateMergeBatch({
  result,
  projectRoot,
  batchChain,
  allExcludes,
  thresholds,
  headerRe,
  evaluateSlice,
  readSliceDiff = getSliceDiff,
  readSliceDeletedFiles = getSliceDeletedFiles,
}) {
  let batchFiles = 0;
  let batchAdded = 0;
  let batchRemoved = 0;
  let batchExcluded = 0;
  let prsChecked = 0;
  let failedSlices = 0;
  const prsTotal = batchChain.length;
  const batchTopDirs = new Set();

  const recordSliceNotChecked = (index, sha, base, detail) => {
    failedSlices += 1;
    result.addCheck(`pr-size:slice-not-checked:${sha.slice(0, 12)}`, false, {
      severity: 'error',
      notChecked: true,
      commit: sha,
      base,
      message: `PR ${index + 1}/${prsTotal} (${sha.slice(0, 12)}): NOT CHECKED — ${detail}`,
    });
  };

  for (let i = 0; i < prsTotal; i += 1) {
    const { sha, base } = batchChain[i];
    const diffRes = readSliceDiff(projectRoot, base, sha);
    if (!diffRes || !diffRes.ok) {
      recordSliceNotChecked(i, sha, base, `failed to compute git diff (${(diffRes && diffRes.error) || 'git diff failed'})`);
      continue;
    }
    if (!diffRes.out || !diffRes.out.trim()) {
      prsChecked += 1;
      continue;
    }
    const deletedRes = readSliceDeletedFiles(projectRoot, base, sha);
    if (!deletedRes || !deletedRes.ok) {
      recordSliceNotChecked(i, sha, base, `failed to read deleted files (${(deletedRes && deletedRes.error) || 'git diff failed'})`);
      continue;
    }
    const stats = evaluateSlice({
      projectRoot,
      diff: diffRes.out,
      allExcludes,
      thresholds,
      bypass: hasSliceBypass(projectRoot, base, sha),
      diffBaseRef: base,
      contentDiffArgs: sliceContentDiffArgs(base, sha),
      isGenerated: (p) => isGeneratedBaselineAtCommit(projectRoot, sha, p, headerRe),
      fileExists: (p) => !deletedRes.files.has(String(p).replace(/\\/g, '/')),
      sliceMeta: { index: i + 1, total: prsTotal, sha, base },
    });
    prsChecked += 1;
    batchFiles += stats.totalFiles;
    batchAdded += stats.totalAdded;
    batchRemoved += stats.totalRemoved;
    batchExcluded += stats.excludedCount;
    for (const d of stats.topDirs) batchTopDirs.add(d);
  }

  const allChecked = failedSlices === 0;
  const summaryPrefix = allChecked
    ? `merge_group batch (${prsChecked} PRs checked individually)`
    : `merge_group batch incomplete (${prsChecked}/${prsTotal} PRs checked; ${failedSlices} NOT CHECKED)`;
  result.addCheck('pr-size:summary', allChecked, {
    severity: allChecked ? 'info' : 'error',
    notChecked: failedSlices > 0,
    message: `${summaryPrefix}: ${batchFiles} file(s), +${batchAdded}/-${batchRemoved} line(s) counted; ${batchExcluded} excluded file(s) (lockfiles/build/snap)`,
    files: batchFiles,
    added: batchAdded,
    removed: batchRemoved,
    excluded: batchExcluded,
    topLevelDirs: [...batchTopDirs].sort(),
    mergeGroupBatch: prsTotal,
    prsTotal,
    prsChecked,
    failedSlices,
  });
}

module.exports = {
  readEventName,
  resolveMergeBatchChain,
  detectMergeBatch,
  evaluateMergeBatch,
  getSliceDiff,
  getSliceDeletedFiles,
  sliceContentDiffArgs,
  hasSliceBypass,
  fileExistsAtCommit,
  isGeneratedBaselineAtCommit,
};

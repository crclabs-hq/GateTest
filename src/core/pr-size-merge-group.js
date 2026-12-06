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
  return String(
    (env && (
      env.GITHUB_EVENT_NAME
      || env.MERJAX_EVENT_NAME
      || env.GLUECRON_EVENT_NAME // retired-ok: GLUECRON_EVENT_NAME compatibility alias
    ))
    || '',
  ).trim();
}

function tryGit(projectRoot, args, opts = {}) {
  try {
    const out = gitSync(args, {
      hosted: false,
      cwd: projectRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: opts.timeout || 10000,
      ...(opts.maxBuffer ? { maxBuffer: opts.maxBuffer } : {}),
    });
    return { ok: true, out: out || '' };
  } catch {
    return { ok: false, out: '' }; // error-ok: missing ref, blob, or non-merge commit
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
  const res = tryGit(projectRoot, ['diff', '--numstat', '-M', '-C', `${base}..${sha}`]);
  return res.ok ? res.out : '';
}

function sliceContentDiffArgs(base, sha) {
  return ['diff', '-U0', '--no-color', '--no-ext-diff', '-M', '-C', `${base}..${sha}`];
}

function hasSliceBypass(projectRoot, base, sha) {
  const hit = tryGit(
    projectRoot,
    ['log', `${base}..${sha}`, '--fixed-strings', '--grep=[pr-size-ok]', '--format=%H', '-n', '1'],
    { timeout: 5000 },
  );
  return honoured('pr-size-ok', hit.ok && /^[0-9a-f]{7,}/m.test(hit.out));
}

function fileExistsAtCommit(projectRoot, sha, relPath) {
  const rel = String(relPath).replace(/\\/g, '/');
  return tryGit(projectRoot, ['cat-file', '-e', `${sha}:${rel}`]).ok;
}

function isGeneratedBaselineAtCommit(projectRoot, sha, relPath, headerRe) {
  const rel = String(relPath).replace(/\\/g, '/');
  if (!rel.endsWith('.json')) return false;
  const res = tryGit(projectRoot, ['show', `${sha}:${rel}`], { maxBuffer: 64 * 1024 * 1024 });
  if (!res.ok || !res.out) return false;
  const m = headerRe.exec(res.out.slice(0, 300));
  return !!m && fileExistsAtCommit(projectRoot, sha, m[1]);
}

function evaluateMergeBatch({
  result, projectRoot, batchChain, allExcludes, thresholds, headerRe, evaluateSlice,
}) {
  let batchFiles = 0;
  let batchAdded = 0;
  let batchRemoved = 0;
  let batchExcluded = 0;
  const batchTopDirs = new Set();
  for (let i = 0; i < batchChain.length; i += 1) {
    const { sha, base } = batchChain[i];
    const sliceDiff = getSliceDiff(projectRoot, base, sha);
    if (!sliceDiff || !sliceDiff.trim()) continue;
    const stats = evaluateSlice({
      projectRoot,
      diff: sliceDiff,
      allExcludes,
      thresholds,
      bypass: hasSliceBypass(projectRoot, base, sha),
      diffBaseRef: base,
      contentDiffArgs: sliceContentDiffArgs(base, sha),
      isGenerated: (p) => isGeneratedBaselineAtCommit(projectRoot, sha, p, headerRe),
      fileExists: (p) => fileExistsAtCommit(projectRoot, sha, p),
      sliceMeta: { index: i + 1, total: batchChain.length, sha, base },
    });
    batchFiles += stats.totalFiles;
    batchAdded += stats.totalAdded;
    batchRemoved += stats.totalRemoved;
    batchExcluded += stats.excludedCount;
    for (const d of stats.topDirs) batchTopDirs.add(d);
  }
  result.addCheck('pr-size:summary', true, {
    severity: 'info',
    message: `merge_group batch (${batchChain.length} PRs checked individually): ${batchFiles} file(s), +${batchAdded}/-${batchRemoved} line(s) counted; ${batchExcluded} excluded file(s) (lockfiles/build/snap)`,
    files: batchFiles,
    added: batchAdded,
    removed: batchRemoved,
    excluded: batchExcluded,
    topLevelDirs: [...batchTopDirs].sort(),
    mergeGroupBatch: batchChain.length,
    prsChecked: batchChain.length,
  });
}

module.exports = {
  readEventName,
  resolveMergeBatchChain,
  detectMergeBatch,
  evaluateMergeBatch,
  getSliceDiff,
  sliceContentDiffArgs,
  hasSliceBypass,
  fileExistsAtCommit,
  isGeneratedBaselineAtCommit,
};

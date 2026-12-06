'use strict';

/**
 * GT-F.262 (KI 199): Hosted PR diff-scope wiring control pairs.
 * Real temporary git repository + real scan-executor.ts + real pr-diff-scope-host.ts + real CLI engine.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const {
  resolvePrDiffFromGit,
  parseCompareApiResponse,
  selectCompareBase,
  applyComparePrDiffScope,
  COMPARE_API_FILE_CAP,
} = require('../src/core/pr-diff-scope');
const { BASE_SOURCES } = require('../src/core/diff-scope');
const { loadTsTree } = require('./helpers/load-ts-tree');

const GIT_ID = ['-c', 'user.name=GateTest', '-c', 'user.email=test@gatetest.local'];
const LOG_SNIPPET = 'function logIt(v) { console.log(v); }\nmodule.exports = logIt;\n';

function cleanGitEnv() {
  const clean = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_')) clean[k] = v;
  clean.GIT_OPTIONAL_LOCKS = '0';
  return clean;
}

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], {
    cwd, encoding: 'utf8', env: cleanGitEnv(), stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function writeRepoFile(dir, rel, body) {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body, 'utf8');
}

function commitAll(dir, msg) {
  git(dir, 'add', '-A');
  git(dir, ...GIT_ID, 'commit', '-qm', msg);
  return git(dir, 'rev-parse', 'HEAD');
}

function buildMergeMainHostedRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f262-hosted-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '-q', '-b', 'main');
  writeRepoFile(dir, 'package.json', '{"name":"gt-f262-hosted","version":"1.0.0"}\n');
  writeRepoFile(dir, 'src/shared.js', 'const v = "base";\nmodule.exports = v;\n');
  for (let i = 0; i < 60; i += 1) writeRepoFile(dir, `src/base/b${i}.js`, `module.exports = ${i};\n`);
  commitAll(dir, 'initial main');

  git(dir, 'checkout', '-qb', 'feat/pr');
  writeRepoFile(dir, 'src/pr-only.js', LOG_SNIPPET);
  writeRepoFile(dir, 'src/shared.js', 'const v = "pr";\nmodule.exports = v;\n');
  const prevTip = commitAll(dir, 'pr feature work');

  git(dir, 'checkout', '-q', 'main');
  for (let i = 0; i < 40; i += 1) {
    writeRepoFile(dir, `src/main-only/m${i}.js`, `function mainFn${i}() { console.log(${i}); }\nmodule.exports = mainFn${i};\n`);
  }
  writeRepoFile(dir, 'src/shared.js', 'const v = "main";\nmodule.exports = v;\n');
  const mainBeforeMerge = commitAll(dir, 'unrelated main work');

  git(dir, 'checkout', '-q', 'feat/pr');
  try {
    git(dir, ...GIT_ID, 'merge', '-q', '--no-ff', '-m', 'Merge main into feat/pr', 'main');
  } catch {
    writeRepoFile(dir, 'src/shared.js', 'const v = "pr+main";\nconsole.log(v);\nmodule.exports = v;\n');
    commitAll(dir, 'Merge main with conflict resolution');
  }
  const mergeHead = git(dir, 'rev-parse', 'HEAD');

  writeRepoFile(dir, 'src/pr-later.js', 'function later() { console.log("later"); }\nmodule.exports = later;\n');
  const laterHead = commitAll(dir, 'later PR commit after merge');

  git(dir, 'checkout', '-q', 'main');
  for (let i = 0; i < 10; i += 1) {
    writeRepoFile(dir, `src/main-after/a${i}.js`, `function after${i}() { console.log(${i}); }\nmodule.exports = after${i};\n`);
  }
  const mainAfterMerge = commitAll(dir, 'main advances after merge');

  git(dir, 'checkout', '-q', 'feat/pr');
  return { dir, prevTip, mainBeforeMerge, mergeHead, laterHead, mainAfterMerge };
}

function readGitTreeAtRef(dir, ref) {
  const paths = git(dir, 'ls-tree', '-r', '--name-only', ref).split('\n').filter(Boolean);
  const fileContents = paths.map((p) => ({ path: p, content: git(dir, 'show', `${ref}:${p}`) + '\n' }));
  return { paths, fileContents, truncated: false };
}

function compareJsonFromGit(dir, baseRef, headRef, { includeMergeBase = true } = {}) {
  const scope = resolvePrDiffFromGit({ repoDir: dir, baseRef, headRef });
  assert.equal(scope.status, 'scoped');
  const nameStatus = git(dir, 'diff', '--name-status', scope.mergeBaseSha, scope.headSha).split('\n').filter(Boolean);
  const files = nameStatus.map((line) => {
    const [code, p1, p2] = line.split('\t');
    if (code.startsWith('D')) return { filename: p1, status: 'removed' };
    const filename = code.startsWith('R') ? p2 : p1;
    const patch = git(dir, 'diff', '--unified=0', '--no-color', scope.mergeBaseSha, scope.headSha, '--', filename);
    return { filename, ...(code.startsWith('R') ? { status: 'renamed', previous_filename: p1 } : { status: 'modified' }), patch };
  });
  return { status: 'diverged', ...(includeMergeBase ? { merge_base_commit: { sha: scope.mergeBaseSha } } : {}), files };
}

function loadHostedExecutor({ repoDir, glcCompare, ghCompare, parentsHandler, treeTransform }) {
  const compareCalls = [];
  const savedFetch = global.fetch;
  global.fetch = async (url) => {
    const u = String(url);
    const m = /\/compare\/([^/?]+)\.\.\.([^/?]+)/.exec(u);
    if (!m) throw new Error(`unexpected fetch URL: ${u}`);
    const base = decodeURIComponent(m[1]);
    const head = decodeURIComponent(m[2]);
    compareCalls.push({ host: 'github', base, head });
    const ans = ghCompare(base, head);
    return { ok: ans.status >= 200 && ans.status < 300, status: ans.status, json: async () => ans.body };
  };
  const { runScan } = loadTsTree('app/lib/scan-executor.ts', {
    './db': { getDb: () => { throw new Error('no database in this test'); } },
    './gluecron-client': { // retired-ok: compatibility module path
      loadRepoFiles: async (_o, _r, ref) => {
        const baseTree = readGitTreeAtRef(repoDir, ref);
        return treeTransform ? treeTransform(ref, baseTree) : baseTree;
      },
      loadGitlabRepoFiles: async () => { throw new Error('not used'); },
      resolveRepoAuth: async () => ({ token: 'test-token', source: 'test' }),
      isRepoNotFound: () => false,
      isGitHostReadError: () => false,
      withoutServerCredential: (_h, _t, fn) => fn(),
      fetchCommitParents: async (_o, _r, sha) => (parentsHandler ? parentsHandler(sha) : { reason: 'parents unavailable' }),
      fetchCommitOnBranch: async () => ({ reason: 'ancestry unavailable' }),
      gluecronApi: async (_method, apiPath) => { // retired-ok: compatibility identifier
        const m = /\/compare\/([^/?]+)\.\.\.([^/?]+)/.exec(apiPath);
        const base = decodeURIComponent(m[1]);
        const head = decodeURIComponent(m[2]);
        compareCalls.push({ host: 'merjax', base, head });
        const ans = glcCompare(base, head);
        return { status: ans.status, data: ans.body };
      },
    },
  });
  return { runScan, compareCalls, restore: () => { global.fetch = savedFetch; } };
}

describe('GT-F.262 hosted wiring: real git repo + scan-executor preserve PR diff scope across merge-main (KI 199)', () => {
  const findingFiles = (res) => new Set((res.findings || []).map((f) => f.file).filter(Boolean));

  it('Control 1 (merge-main + conflict resolution): stays diff-scoped to PR files with & without mergeBaseSha; 404 falls back honestly', async (t) => {
    const repo = buildMergeMainHostedRepo(t);
    const ex1 = loadHostedExecutor({ repoDir: repo.dir, ghCompare: (b, h) => ({ status: 200, body: compareJsonFromGit(repo.dir, b, h, { includeMergeBase: true }) }) });
    t.after(ex1.restore);
    const resMb = await ex1.runScan('https://github.com/acme/demo', 'deterministic', {
      ref: repo.mergeHead, baseRef: repo.prevTip, diffScope: { eligible: true, decidedBy: 'pull-request' }, rebase: { baseSource: BASE_SOURCES.PUSH_BEFORE, defaultBranch: 'main' },
    });
    assert.equal(ex1.compareCalls[0].base, 'main');
    assert.equal(resMb.baseRef, repo.mainBeforeMerge);
    assert.equal(resMb.engineMeta.diffScope.scope, 'diff');
    assert.equal(resMb.engineMeta.diffScope.changedFiles, 2);
    assert.equal(resMb.engineMeta.prDiffScope.status, 'scoped');
    assert.equal(resMb.engineMeta.prDiffScope.source, 'compare_api');
    assert.ok(findingFiles(resMb).has('src/pr-only.js') && findingFiles(resMb).has('src/shared.js'));
    assert.ok(!findingFiles(resMb).has('src/main-only/m0.js'));

    // Without mergeBaseSha: two-dot prevTip..mergeHead holds all 40 main files and misses pr-only.js; compare API strips all 40 main files and restores pr-only.js
    const ex2 = loadHostedExecutor({ repoDir: repo.dir, ghCompare: (b, h) => ({ status: 200, body: compareJsonFromGit(repo.dir, b, h, { includeMergeBase: false }) }) });
    t.after(ex2.restore);
    const resNoMb = await ex2.runScan('https://github.com/acme/demo', 'deterministic', {
      ref: repo.mergeHead, baseRef: repo.prevTip, diffScope: { eligible: true, decidedBy: 'pull-request' }, rebase: { baseSource: BASE_SOURCES.PUSH_BEFORE, defaultBranch: 'main' },
    });
    assert.equal(resNoMb.engineMeta.diffScope.scope, 'diff');
    assert.equal(resNoMb.engineMeta.diffScope.changedFiles, 2);
    assert.equal(resNoMb.engineMeta.prDiffScope.excludedMainFiles, 40);
    assert.ok(findingFiles(resNoMb).has('src/pr-only.js') && findingFiles(resNoMb).has('src/shared.js'));
    assert.ok(!findingFiles(resNoMb).has('src/main-only/m0.js'));

    // Negative control: Merjax compare route 404 fails closed honestly as not_checked and falls back instead of dropping files
    const ex3 = loadHostedExecutor({ repoDir: repo.dir, glcCompare: () => ({ status: 404, body: { error: 'Not Found' } }) });
    t.after(ex3.restore);
    const res404 = await ex3.runScan('https://merjax.com/acme/demo', 'deterministic', {
      ref: repo.mergeHead, baseRef: repo.prevTip, diffScope: { eligible: true, decidedBy: 'pull-request' }, rebase: { baseSource: BASE_SOURCES.PUSH_BEFORE, defaultBranch: 'main' },
    });
    assert.equal(res404.engineMeta.diffScope, undefined);
    assert.match(res404.engineMeta.diffScopeFallback, /over the diff-scope limit/);
    assert.equal(res404.engineMeta.prDiffScope.status, 'not_checked');
    assert.match(res404.engineMeta.prDiffScope.reason, /404/);
  });

  it('Control 2 (merge-main + conflict resolution + later PR commit while main advances): 1-parent head stays scoped on both push-before and pr-base', async (t) => {
    const repo = buildMergeMainHostedRepo(t);
    const laterParents = git(repo.dir, 'rev-list', '--parents', '-n', '1', repo.laterHead).split(' ').slice(1);
    assert.equal(laterParents.length, 1);

    const ex = loadHostedExecutor({
      repoDir: repo.dir,
      parentsHandler: () => ({ parents: laterParents }),
      glcCompare: (b, h) => ({ status: 200, body: compareJsonFromGit(repo.dir, b, h, { includeMergeBase: true }) }),
      ghCompare: (b, h) => ({ status: 200, body: compareJsonFromGit(repo.dir, b, h, { includeMergeBase: true }) }),
    });
    t.after(ex.restore);

    // Merjax push-before across merge + later commit
    const pushRes = await ex.runScan('https://merjax.com/acme/demo', 'deterministic', {
      ref: repo.laterHead, baseRef: repo.prevTip, diffScope: { eligible: true, decidedBy: 'pull-request' }, rebase: { baseSource: BASE_SOURCES.PUSH_BEFORE, defaultBranch: 'main' },
    });
    assert.equal(pushRes.engineMeta.diffScope.scope, 'diff');
    assert.equal(pushRes.engineMeta.diffScope.changedFiles, 3);
    assert.ok(findingFiles(pushRes).has('src/pr-only.js') && findingFiles(pushRes).has('src/shared.js') && findingFiles(pushRes).has('src/pr-later.js'));
    assert.ok(!findingFiles(pushRes).has('src/main-only/m0.js') && !findingFiles(pushRes).has('src/main-after/a0.js'));
    const inDiff = new Set((pushRes.findings || []).filter((f) => f.inDiff).map((f) => f.file));
    assert.ok(inDiff.has('src/pr-only.js') && inDiff.has('src/shared.js') && inDiff.has('src/pr-later.js'));

    // GitHub PR event where baseRef is mainAfterMerge (10 post-merge main files exist on baseRef)
    const prRes = await ex.runScan('https://github.com/acme/demo', 'deterministic', {
      ref: repo.laterHead, baseRef: repo.mainAfterMerge, diffScope: { eligible: true, decidedBy: 'pull-request' },
    });
    assert.equal(prRes.baseRef, repo.mainBeforeMerge);
    assert.equal(prRes.engineMeta.diffScope.scope, 'diff');
    assert.equal(prRes.engineMeta.diffScope.changedFiles, 3);
    assert.ok(!findingFiles(prRes).has('src/main-after/a0.js'));
  });

  it('Control 3 (fail-closed honesty): unread PR file in capped tree refuses narrowing; malformed/truncated/unsafe compare responses fail closed', async (t) => {
    const repo = buildMergeMainHostedRepo(t);
    const unreadEx = loadHostedExecutor({
      repoDir: repo.dir,
      ghCompare: (b, h) => ({ status: 200, body: compareJsonFromGit(repo.dir, b, h, { includeMergeBase: true }) }),
      treeTransform: (ref, tree) => (ref === repo.laterHead ? { paths: tree.paths, fileContents: tree.fileContents.filter((f) => f.path !== 'src/pr-later.js'), truncated: true } : tree),
    });
    t.after(unreadEx.restore);
    const unreadRes = await unreadEx.runScan('https://github.com/acme/demo', 'deterministic', {
      ref: repo.laterHead, baseRef: repo.mainAfterMerge, diffScope: { eligible: true, decidedBy: 'pull-request' },
    });
    assert.equal(unreadRes.changedAllRead, false);
    assert.ok(unreadRes.changedUnread.paths.includes('src/pr-later.js'));
    assert.equal(unreadRes.engineMeta.diffScope, undefined);

    // Control: capped tree where only an unrelated main file was omitted (all 3 PR files read)
    const readEx = loadHostedExecutor({
      repoDir: repo.dir,
      ghCompare: (b, h) => ({ status: 200, body: compareJsonFromGit(repo.dir, b, h, { includeMergeBase: true }) }),
      treeTransform: (ref, tree) => (ref === repo.laterHead ? { paths: tree.paths, fileContents: tree.fileContents.filter((f) => f.path !== 'src/main-only/m0.js'), truncated: true } : tree),
    });
    t.after(readEx.restore);
    const readRes = await readEx.runScan('https://github.com/acme/demo', 'deterministic', {
      ref: repo.laterHead, baseRef: repo.mainAfterMerge, diffScope: { eligible: true, decidedBy: 'pull-request' },
    });
    assert.equal(readRes.changedAllRead, true);
    assert.equal(readRes.engineMeta.diffScope.scope, 'diff');
    assert.equal(readRes.engineMeta.diffScope.treeCapped, true);

    // Parser & selector fail-closed controls
    for (const bad of [null, 'x', [], {}, { files: 'bad' }, { files: [null] }, { files: [{}] }, { truncated: true, files: ['a.js'] }]) {
      assert.equal(parseCompareApiResponse(bad).ok, false);
    }
    assert.equal(parseCompareApiResponse({ files: Array.from({ length: COMPARE_API_FILE_CAP }, (_, i) => `f${i}.js`) }).ok, false);
    assert.equal(parseCompareApiResponse({ complete: true, files: Array.from({ length: COMPARE_API_FILE_CAP }, (_, i) => `f${i}.js`) }).ok, true);
    assert.equal(selectCompareBase({ baseRef: 'a'.repeat(40), origBaseRef: 'a'.repeat(40), baseSource: 'push-before', defaultBranch: 'main' }), 'main');
    assert.equal(selectCompareBase({ baseRef: '--output=/tmp/x', origBaseRef: '--output=/tmp/x', baseSource: 'pr-base' }), null);
    assert.equal(applyComparePrDiffScope({ compareApiFiles: null, reason: 'unavailable' }).applied, false);
  });
});

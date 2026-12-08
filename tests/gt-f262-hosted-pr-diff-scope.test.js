'use strict';

/**
 * GT-F.262 (KI 199): Hosted PR diff-scope wiring control pairs.
 * Real temporary git repository + real scan-executor.ts + real pr-diff-scope-host.js + real CLI engine.
 */
const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { resolvePrDiffFromGit, parseCompareApiResponse, selectCompareBase, applyComparePrDiffScope, COMPARE_API_FILE_CAP } = require('../src/core/pr-diff-scope');
const { BASE_SOURCES } = require('../src/core/diff-scope');
const { loadTsTree } = require('./helpers/load-ts-tree');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');

const GIT_ID = ['-c', 'user.name=GateTest', '-c', 'user.email=test@gatetest.local'];
const LOG_SNIPPET = 'function logIt(v) { console.log(v); }\nmodule.exports = logIt;\n';
// Exact 25% diff-scope boundary (diffScopeLimit(23) = 5): 2 PR files stay diff-scoped (2 <= 5),
// while two-dot prevTip..mergeHead (MAIN_ONLY_COUNT + 1 = 9 > 5) trips the over-limit fallback on 404.
const BASE_FILE_COUNT = 12;
const MAIN_ONLY_COUNT = 8;
const MAIN_AFTER_COUNT = 2;
const cleanGitEnv = () => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))), GIT_OPTIONAL_LOCKS: '0' });
const git = (cwd, ...args) => execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], { cwd, encoding: 'utf8', env: cleanGitEnv(), stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const writeRepoFile = (dir, rel, body) => { const abs = path.join(dir, rel); fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, body, 'utf8'); };
const commitAll = (dir, msg) => { git(dir, 'add', '-A'); git(dir, ...GIT_ID, 'commit', '-qm', msg); return git(dir, 'rev-parse', 'HEAD'); };

function buildMergeMainHostedRepo() {
  const dir = makeTempDir('gt-f262-hosted-');
  try {
    git(dir, 'init', '-q', '-b', 'main');
    writeRepoFile(dir, 'package.json', '{"name":"gt-f262-hosted","version":"1.0.0"}\n');
    writeRepoFile(dir, 'src/shared.js', 'const v = "base";\nmodule.exports = v;\n');
    for (let i = 0; i < BASE_FILE_COUNT; i += 1) writeRepoFile(dir, `src/base/b${i}.js`, `module.exports = ${i};\n`);
    commitAll(dir, 'initial main');
    git(dir, 'checkout', '-qb', 'feat/pr');
    writeRepoFile(dir, 'src/pr-only.js', LOG_SNIPPET);
    writeRepoFile(dir, 'src/shared.js', 'const v = "pr";\nmodule.exports = v;\n');
    const prevTip = commitAll(dir, 'pr feature work');
    git(dir, 'checkout', '-q', 'main');
    for (let i = 0; i < MAIN_ONLY_COUNT; i += 1) writeRepoFile(dir, `src/main-only/m${i}.js`, `function mainFn${i}() { console.log(${i}); }\nmodule.exports = mainFn${i};\n`);
    writeRepoFile(dir, 'src/shared.js', 'const v = "main";\nmodule.exports = v;\n');
    const mainBeforeMerge = commitAll(dir, 'unrelated main work');
    git(dir, 'checkout', '-q', 'feat/pr');
    try { git(dir, ...GIT_ID, 'merge', '-q', '--no-ff', '-m', 'Merge main into feat/pr', 'main'); } catch {
      writeRepoFile(dir, 'src/shared.js', 'const v = "pr+main";\nconsole.log(v);\nmodule.exports = v;\n');
      commitAll(dir, 'Merge main with conflict resolution');
    }
    const mergeHead = git(dir, 'rev-parse', 'HEAD');
    writeRepoFile(dir, 'src/pr-later.js', 'function later() { console.log("later"); }\nmodule.exports = later;\n');
    const laterHead = commitAll(dir, 'later PR commit after merge');
    git(dir, 'checkout', '-q', 'main');
    for (let i = 0; i < MAIN_AFTER_COUNT; i += 1) writeRepoFile(dir, `src/main-after/a${i}.js`, `function after${i}() { console.log(${i}); }\nmodule.exports = after${i};\n`);
    const mainAfterMerge = commitAll(dir, 'main advances after merge');
    git(dir, 'checkout', '-q', 'feat/pr');
    const laterParents = git(dir, 'rev-list', '--parents', '-n', '1', laterHead).split(' ').slice(1);
    for (const ref of [prevTip, mainBeforeMerge, mergeHead, laterHead, mainAfterMerge]) readGitTreeAtRef(dir, ref);
    compareJsonFromGit(dir, 'main', mergeHead, { includeMergeBase: true });
    compareJsonFromGit(dir, 'main', mergeHead, { includeMergeBase: false });
    compareJsonFromGit(dir, 'main', laterHead, { includeMergeBase: true });
    compareJsonFromGit(dir, mainAfterMerge, laterHead, { includeMergeBase: true });
    return { dir, prevTip, mainBeforeMerge, mergeHead, laterHead, mainAfterMerge, laterParents };
  } finally {
    // Snapshot every real git tree, compare diff, and parent list above, then remove the temp repo immediately
    // so gt-f262-hosted-* can never be left behind in TMPDIR even if a later test is cancelled or interrupted.
    removeTempDir(dir);
  }
}

const treeCache = new Map();
function readGitTreeAtRef(dir, ref) {
  const key = `${dir}\0${ref}`;
  let cached = treeCache.get(key);
  if (!cached) {
    const paths = git(dir, 'ls-tree', '-r', '--name-only', ref).split('\n').filter(Boolean);
    const raw = execFileSync('git', ['-c', 'core.fsmonitor=false', 'cat-file', '--batch'], {
      cwd: dir, env: cleanGitEnv(), input: paths.map((p) => `${ref}:${p}\n`).join(''), stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024,
    });
    const fileContents = [];
    let offset = 0;
    for (const p of paths) {
      const nl = raw.indexOf(0x0a, offset);
      assert.ok(nl !== -1, `missing cat-file header for ${ref}:${p}`);
      const header = raw.subarray(offset, nl).toString('utf8');
      const size = Number(header.slice(header.lastIndexOf(' ') + 1));
      assert.ok(Number.isInteger(size) && size >= 0, `invalid cat-file header for ${ref}:${p}: ${header}`);
      const start = nl + 1;
      fileContents.push({ path: p, content: raw.subarray(start, start + size).toString('utf8') });
      offset = start + size + 1;
    }
    cached = { paths, fileContents };
    treeCache.set(key, cached);
  }
  return { paths: [...cached.paths], fileContents: cached.fileContents.map((f) => ({ ...f })), truncated: false };
}

const compareCache = new Map();
function compareJsonFromGit(dir, baseRef, headRef, { includeMergeBase = true } = {}) {
  const key = `${dir}\0${baseRef}\0${headRef}\0${includeMergeBase ? 1 : 0}`;
  let cached = compareCache.get(key);
  if (!cached) {
    const scope = resolvePrDiffFromGit({ repoDir: dir, baseRef, headRef });
    assert.equal(scope.status, 'scoped');
    const files = git(dir, 'diff', '--name-status', scope.mergeBaseSha, scope.headSha).split('\n').filter(Boolean).map((line) => {
      const [code, p1, p2] = line.split('\t');
      if (code.startsWith('D')) return { filename: p1, status: 'removed' };
      const filename = code.startsWith('R') ? p2 : p1;
      const patch = git(dir, 'diff', '--unified=0', '--no-color', scope.mergeBaseSha, scope.headSha, '--', filename);
      return { filename, ...(code.startsWith('R') ? { status: 'renamed', previous_filename: p1 } : { status: 'modified' }), patch };
    });
    cached = { status: 'diverged', ...(includeMergeBase ? { merge_base_commit: { sha: scope.mergeBaseSha } } : {}), files };
    compareCache.set(key, cached);
  }
  return structuredClone(cached);
}

function createSharedHostedHarness() {
  const realClient = loadTsTree('app/lib/gluecron-client.ts'); // retired-ok: compatibility module path
  const realRunner = require('../website/app/lib/cli-engine-runner');
  const origFetch = global.fetch;
  let active = null;
  let childVerified = false;
  const executorFetch = async (url) => {
    const u = String(url);
    const m = /\/compare\/([^/?]+)\.\.\.([^/?]+)/.exec(u);
    if (!m) throw new Error(`unexpected fetch URL: ${u}`);
    const [base, head] = [decodeURIComponent(m[1]), decodeURIComponent(m[2])];
    active.compareCalls.push({ host: 'github', url: u, base, head });
    const ans = active.ghCompare(base, head);
    return ans instanceof Response ? ans : new Response(JSON.stringify(ans.body), { status: ans.status, headers: { 'content-type': 'application/json' } });
  };
  const { runScan } = loadTsTree('app/lib/scan-executor.ts', {
    './db': { getDb: () => { throw new Error('no database in this test'); } },
    './cli-engine-runner': {
      ...realRunner,
      // Exercise the real child-process IPC path once end-to-end, then reuse the same real CLI engine
      // in-process so 12 repeated cold Node+85-module spawns do not breach the 60s CI timeout under load.
      runFullEngineInChild: (opts) => {
        if (!childVerified) {
          childVerified = true;
          return realRunner.runFullEngineInChild(opts);
        }
        return realRunner.runFullEngine(opts);
      },
    },
    './gluecron-client': { // retired-ok: compatibility module path
      loadRepoFiles: async (_o, _r, ref) => { const tree = readGitTreeAtRef(active.repoDir, ref); return active.treeTransform ? active.treeTransform(ref, tree) : tree; },
      loadGitlabRepoFiles: async () => { throw new Error('not used'); },
      resolveRepoAuth: async () => ({ token: 'test-token', source: 'test' }),
      isRepoNotFound: () => false,
      isGitHostReadError: () => false,
      withoutServerCredential: (_h, _t, fn) => fn(),
      fetchCommitParents: async (_o, _r, sha) => (active.parentsHandler ? active.parentsHandler(sha) : { reason: 'parents unavailable' }),
      fetchCommitOnBranch: async () => ({ reason: 'ancestry unavailable' }),
      readCappedText: realClient.readCappedText,
      RESPONSE_TOO_LARGE: realClient.RESPONSE_TOO_LARGE,
      gluecronApi: async (_m, apiPath, _b, limits) => { // retired-ok: compatibility identifier
        const m = /\/compare\/([^/?]+)\.\.\.([^/?]+)/.exec(apiPath);
        const [base, head] = [decodeURIComponent(m[1]), decodeURIComponent(m[2])];
        active.compareCalls.push({ host: 'merjax', apiPath, base, head, limits });
        const ans = active.glcCompare(base, head, limits);
        return { status: ans.status, data: ans.body };
      },
    },
  });
  const restore = () => { active = null; global.fetch = origFetch; };
  const use = (opts) => {
    const compareCalls = [];
    active = { ...opts, compareCalls };
    global.fetch = executorFetch;
    return { runScan, compareCalls, restore };
  };
  return { realClient, use, restore };
}

describe('GT-F.262 hosted wiring: real git repo + scan-executor preserve PR diff scope across merge-main (KI 199)', () => {
  const findingFiles = (res) => new Set((res.findings || []).map((f) => f.file).filter(Boolean));
  const prOpts = (ref, baseRef, extra = {}) => ({ ref, baseRef, diffScope: { eligible: true, decidedBy: 'pull-request' }, ...extra });
  let repo;
  let harness;
  const cleanupTempState = () => {
    if (harness) harness.restore();
    if (repo) removeTempDir(repo.dir);
    treeCache.clear();
    compareCache.clear();
  };
  const onTermSignal = (sig) => {
    cleanupTempState();
    process.exit(sig === 'SIGINT' ? 130 : 143);
  };

  before(() => {
    process.once('SIGTERM', onTermSignal);
    process.once('SIGINT', onTermSignal);
    repo = buildMergeMainHostedRepo();
    harness = createSharedHostedHarness();
  });
  afterEach(() => {
    if (harness) harness.restore();
  });
  after(() => {
    process.off('SIGTERM', onTermSignal);
    process.off('SIGINT', onTermSignal);
    cleanupTempState();
  });

  it('Control 1 (merge-main + conflict resolution): stays diff-scoped to PR files with & without mergeBaseSha; 404 falls back honestly', async () => {
    const pushRebase = { rebase: { baseSource: BASE_SOURCES.PUSH_BEFORE, defaultBranch: 'main' } };
    const ex1 = harness.use({ repoDir: repo.dir, ghCompare: (b, h) => ({ status: 200, body: compareJsonFromGit(repo.dir, b, h, { includeMergeBase: true }) }) });
    const resMb = await ex1.runScan('https://github.com/acme/demo', 'deterministic', prOpts(repo.mergeHead, repo.prevTip, pushRebase));
    assert.equal(ex1.compareCalls[0].base, 'main');
    assert.equal(resMb.baseRef, repo.mainBeforeMerge);
    assert.equal(resMb.engineMeta.diffScope.scope, 'diff');
    assert.equal(resMb.engineMeta.diffScope.changedFiles, 2);
    assert.equal(resMb.engineMeta.prDiffScope.status, 'scoped');
    assert.equal(resMb.engineMeta.prDiffScope.source, 'compare_api');
    assert.ok(findingFiles(resMb).has('src/pr-only.js') && findingFiles(resMb).has('src/shared.js') && !findingFiles(resMb).has('src/main-only/m0.js'));

    // Without mergeBaseSha: two-dot prevTip..mergeHead holds all MAIN_ONLY_COUNT main files and misses pr-only.js; compare API strips all main files and restores pr-only.js
    const ex2 = harness.use({ repoDir: repo.dir, ghCompare: (b, h) => ({ status: 200, body: compareJsonFromGit(repo.dir, b, h, { includeMergeBase: false }) }) });
    const resNoMb = await ex2.runScan('https://github.com/acme/demo', 'deterministic', prOpts(repo.mergeHead, repo.prevTip, pushRebase));
    assert.equal(resNoMb.engineMeta.diffScope.scope, 'diff');
    assert.equal(resNoMb.engineMeta.diffScope.changedFiles, 2);
    assert.equal(resNoMb.engineMeta.prDiffScope.excludedMainFiles, MAIN_ONLY_COUNT);
    assert.ok(findingFiles(resNoMb).has('src/pr-only.js') && findingFiles(resNoMb).has('src/shared.js') && !findingFiles(resNoMb).has('src/main-only/m0.js'));

    // Negative control: Merjax compare route 404 fails closed honestly as not_checked and falls back instead of dropping files
    const ex3 = harness.use({ repoDir: repo.dir, glcCompare: () => ({ status: 404, body: { error: 'Not Found' } }) });
    const res404 = await ex3.runScan('https://merjax.com/acme/demo', 'deterministic', prOpts(repo.mergeHead, repo.prevTip, pushRebase));
    assert.equal(res404.engineMeta.diffScope, undefined);
    assert.match(res404.engineMeta.diffScopeFallback, /over the diff-scope limit/);
    assert.equal(res404.engineMeta.prDiffScope.status, 'not_checked');
    assert.match(res404.engineMeta.prDiffScope.reason, /404/);
  });

  it('Control 2 (merge-main + conflict resolution + later PR commit while main advances): 1-parent head stays scoped on both push-before and pr-base', async () => {
    const { laterParents } = repo;
    assert.equal(laterParents.length, 1);
    const ex = harness.use({
      repoDir: repo.dir, parentsHandler: () => ({ parents: laterParents }),
      glcCompare: (b, h) => ({ status: 200, body: compareJsonFromGit(repo.dir, b, h, { includeMergeBase: true }) }),
      ghCompare: (b, h) => ({ status: 200, body: compareJsonFromGit(repo.dir, b, h, { includeMergeBase: true }) }),
    });

    const pushRes = await ex.runScan('https://merjax.com/acme/demo', 'deterministic', prOpts(repo.laterHead, repo.prevTip, { rebase: { baseSource: BASE_SOURCES.PUSH_BEFORE, defaultBranch: 'main' } }));
    assert.equal(pushRes.engineMeta.diffScope.scope, 'diff');
    assert.equal(pushRes.engineMeta.diffScope.changedFiles, 3);
    assert.ok(findingFiles(pushRes).has('src/pr-only.js') && findingFiles(pushRes).has('src/shared.js') && findingFiles(pushRes).has('src/pr-later.js'));
    assert.ok(!findingFiles(pushRes).has('src/main-only/m0.js') && !findingFiles(pushRes).has('src/main-after/a0.js'));
    const inDiff = new Set((pushRes.findings || []).filter((f) => f.inDiff).map((f) => f.file));
    assert.ok(inDiff.has('src/pr-only.js') && inDiff.has('src/shared.js') && inDiff.has('src/pr-later.js'));

    const prRes = await ex.runScan('https://github.com/acme/demo', 'deterministic', prOpts(repo.laterHead, repo.mainAfterMerge));
    assert.equal(prRes.baseRef, repo.mainBeforeMerge);
    assert.equal(prRes.engineMeta.diffScope.scope, 'diff');
    assert.equal(prRes.engineMeta.diffScope.changedFiles, 3);
    assert.ok(!findingFiles(prRes).has('src/main-after/a0.js'));
  });

  it('Control 3 (fail-closed honesty): unread PR file in capped tree refuses narrowing; malformed/truncated/unsafe compare responses fail closed', async () => {
    const unreadEx = harness.use({
      repoDir: repo.dir, ghCompare: (b, h) => ({ status: 200, body: compareJsonFromGit(repo.dir, b, h, { includeMergeBase: true }) }),
      treeTransform: (ref, tree) => (ref === repo.laterHead ? { paths: tree.paths, fileContents: tree.fileContents.filter((f) => f.path !== 'src/pr-later.js'), truncated: true } : tree),
    });
    const unreadRes = await unreadEx.runScan('https://github.com/acme/demo', 'deterministic', prOpts(repo.laterHead, repo.mainAfterMerge));
    assert.equal(unreadRes.changedAllRead, false);
    assert.ok(unreadRes.changedUnread.paths.includes('src/pr-later.js'));
    assert.equal(unreadRes.engineMeta.diffScope, undefined);

    const readEx = harness.use({
      repoDir: repo.dir, ghCompare: (b, h) => ({ status: 200, body: compareJsonFromGit(repo.dir, b, h, { includeMergeBase: true }) }),
      treeTransform: (ref, tree) => (ref === repo.laterHead ? { paths: tree.paths, fileContents: tree.fileContents.filter((f) => f.path !== 'src/main-only/m0.js'), truncated: true } : tree),
    });
    const readRes = await readEx.runScan('https://github.com/acme/demo', 'deterministic', prOpts(repo.laterHead, repo.mainAfterMerge));
    assert.equal(readRes.changedAllRead, true);
    assert.equal(readRes.engineMeta.diffScope.scope, 'diff');
    assert.equal(readRes.engineMeta.diffScope.treeCapped, true);

    for (const bad of [null, 'x', [], {}, { files: 'bad' }, { files: [null] }, { files: [{}] }, { truncated: true, files: ['a.js'] }]) assert.equal(parseCompareApiResponse(bad).ok, false);
    assert.equal(parseCompareApiResponse({ files: Array.from({ length: COMPARE_API_FILE_CAP }, (_, i) => `f${i}.js`) }).ok, false);
    assert.equal(parseCompareApiResponse({ complete: true, files: Array.from({ length: COMPARE_API_FILE_CAP }, (_, i) => `f${i}.js`) }).ok, true);
    assert.equal(selectCompareBase({ baseRef: 'a'.repeat(40), origBaseRef: 'a'.repeat(40), baseSource: 'push-before', defaultBranch: 'main' }), 'main');
    assert.equal(selectCompareBase({ baseRef: '--output=/tmp/x', origBaseRef: '--output=/tmp/x', baseSource: 'pr-base' }), null);
    assert.equal(applyComparePrDiffScope({ compareApiFiles: null, reason: 'unavailable' }).applied, false);
  });

  it('Control 4 (byte cap, slug/host validation, truncated host-tree honesty): oversized responses, unsafe slugs/hosts, and host-tree truncation fail closed', async () => {
    const { realClient } = harness;
    let fetchCalls = 0, fetchImpl = null, glcImpl = null;
    const glcCalls = [];
    global.fetch = async (url, init) => { fetchCalls += 1; return fetchImpl(String(url), init); };
    const hostMod = require('../website/app/lib/pr-diff-scope-host');
    const hostClient = {
      readCappedText: realClient.readCappedText, RESPONSE_TOO_LARGE: realClient.RESPONSE_TOO_LARGE,
      withoutServerCredential: (_h, _t, fn) => fn(), fetchCommitOnBranch: async () => ({ reason: 'unused' }),
      gluecronApi: async (method, apiPath, body, limits) => { glcCalls.push({ method, apiPath, body, limits }); return glcImpl(apiPath, limits); }, // retired-ok: compatibility identifier
    };
    const CAP = hostMod.COMPARE_MAX_BYTES;
    assert.ok(Number.isInteger(CAP) && CAP > 0 && CAP <= 8 * 1024 * 1024);

    // 4a. Host & slug validation: rejects unsupported host and dot/traversal slugs with 0 network calls
    for (const badHost of ['evil', 'gitlab', '', null, undefined]) assert.equal((await hostMod.fetchCompareFiles('acme', 'demo', 'main', 'a'.repeat(40), 'tok', badHost, hostClient)).reason, 'unsupported-host');
    for (const [o, rName] of [['..', 'demo'], ['.', 'demo'], ['acme', '..'], ['acme', '.'], ['', 'demo'], ['acme', ''], ['a/b', 'demo'], ['acme', 'a/b'], ['acme corp', 'demo'], ['acme', 'demo?x=1'], ['%2e%2e', 'demo']]) {
      const r = await hostMod.fetchCompareFiles(o, rName, 'main', 'a'.repeat(40), 'tok', 'github', hostClient);
      assert.ok('reason' in r && !('files' in r), `expected fail-closed for ${o}/${rName}`);
    }
    assert.equal(fetchCalls, 0);
    assert.equal(glcCalls.length, 0);

    // Positive controls: valid owner/repo/host succeed on GitHub & Merjax (passing maxBytes)
    fetchImpl = async (u) => {
      assert.match(u, /^https:\/\/api\.github\.com\/repos\/acme-org_1\/\.github\/compare\/main\.\.\./);
      return new Response(JSON.stringify({ status: 'ahead', files: [{ filename: 'src/ok.js', status: 'modified' }] }), { status: 200 });
    };
    const validGh = await hostMod.fetchCompareFiles('acme-org_1', '.github', 'main', 'a'.repeat(40), 'tok', 'github', hostClient);
    assert.ok('files' in validGh && validGh.files.length === 1 && fetchCalls === 1);
    glcImpl = async () => ({ status: 200, data: { status: 'ahead', files: [{ filename: 'src/ok.js', status: 'modified' }] } });
    const validGlc = await hostMod.fetchCompareFiles('acme', 'demo.app', 'main', 'a'.repeat(40), 'tok', 'gluecron', hostClient); // retired-ok: compatibility identifier
    assert.ok('files' in validGlc && validGlc.files.length === 1);
    assert.deepEqual(glcCalls[0].limits, { maxBytes: CAP });

    // 4b. Oversized compare responses fail closed without OOM (Content-Length, streaming, Merjax 413)
    let hdrCancelled = false, streamCancelled = false, chunks = 0;
    fetchImpl = async () => new Response(new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(1024)); }, cancel() { hdrCancelled = true; } }), { status: 200, headers: { 'content-length': String(CAP + 1) } });
    assert.equal((await hostMod.fetchCompareFiles('acme', 'demo', 'main', 'a'.repeat(40), 'tok', 'github', hostClient)).reason, 'compare-response-too-large');
    assert.equal(hdrCancelled, true);
    const chunk = new Uint8Array(512 * 1024);
    fetchImpl = async () => new Response(new ReadableStream({ pull(c) { chunks += 1; c.enqueue(chunk); if (chunks > 64) c.close(); }, cancel() { streamCancelled = true; } }, { highWaterMark: 0 }), { status: 200 });
    assert.equal((await hostMod.fetchCompareFiles('acme', 'demo', 'main', 'a'.repeat(40), 'tok', 'github', hostClient)).reason, 'compare-response-too-large');
    assert.ok(streamCancelled && chunks <= Math.ceil(CAP / chunk.byteLength) + 1);
    glcImpl = async (_p, limits) => { assert.deepEqual(limits, { maxBytes: CAP }); return { status: realClient.RESPONSE_TOO_LARGE, data: {} }; };
    assert.equal((await hostMod.fetchCompareFiles('acme', 'demo', 'main', 'a'.repeat(40), 'tok', 'gluecron', hostClient)).reason, 'compare-response-too-large'); // retired-ok: compatibility identifier

    // Non-OK GitHub responses cancel their body cleanly and surface safe static detail without leaking raw exception text
    let errBodyCancelled = false;
    fetchImpl = async () => new Response(new ReadableStream({ cancel() { errBodyCancelled = true; } }), { status: 502 });
    assert.equal((await hostMod.fetchCompareFiles('acme', 'demo', 'main', 'a'.repeat(40), 'tok', 'github', hostClient)).reason, 'GitHub HTTP 502');
    assert.equal(errBodyCancelled, true);
    fetchImpl = async () => ({ ok: false, status: 502, body: { cancel: async () => { throw new Error('stream reset'); } } });
    assert.equal((await hostMod.fetchCompareFiles('acme', 'demo', 'main', 'a'.repeat(40), 'tok', 'github', hostClient)).reason, 'GitHub HTTP 502 (body cancel failed)');
    fetchImpl = async () => { throw new Error('internal socket ECONNRESET secret-detail'); };
    assert.equal((await hostMod.fetchCompareFiles('acme', 'demo', 'main', 'a'.repeat(40), 'tok', 'github', hostClient)).reason, 'GitHub compare request failed');

    // 4c. Truncated host-tree: absent non-removed PR file -> unreadableChanged (NOT deleted) and refuses narrowing; explicitly removed stays deleted
    const truncMissingEx = harness.use({
      repoDir: repo.dir,
      ghCompare: (b, h) => { const cmp = compareJsonFromGit(repo.dir, b, h, { includeMergeBase: true }); cmp.files.push({ filename: 'src/explicitly-deleted.js', status: 'removed' }); return { status: 200, body: cmp }; },
      treeTransform: (ref, tree) => (ref === repo.laterHead ? { paths: tree.paths.filter((p) => p !== 'src/pr-later.js'), fileContents: tree.fileContents.filter((f) => f.path !== 'src/pr-later.js'), truncated: true, truncatedBy: 'host-tree' } : tree),
    });
    const truncMissingRes = await truncMissingEx.runScan('https://github.com/acme/demo', 'deterministic', prOpts(repo.laterHead, repo.mainAfterMerge));
    assert.equal(truncMissingRes.changedAllRead, false);
    assert.ok(truncMissingRes.changedUnread.paths.includes('src/pr-later.js') && !truncMissingRes.changedUnread.paths.includes('src/explicitly-deleted.js'));
    assert.equal(truncMissingRes.changedUnread.count, null);
    assert.equal(truncMissingRes.engineMeta.diffScope, undefined);

    const truncPresentEx = harness.use({
      repoDir: repo.dir, ghCompare: (b, h) => ({ status: 200, body: compareJsonFromGit(repo.dir, b, h, { includeMergeBase: true }) }),
      treeTransform: (ref, tree) => (ref === repo.laterHead ? { ...tree, truncated: true, truncatedBy: 'host-tree' } : tree),
    });
    const truncPresentRes = await truncPresentEx.runScan('https://github.com/acme/demo', 'deterministic', prOpts(repo.laterHead, repo.mainAfterMerge));
    assert.equal(truncPresentRes.changedAllRead, null);
    assert.equal(truncPresentRes.engineMeta.diffScope, undefined);
  });

  it('Control 5 (unreadWhy non-scannable vs fail-closed): binary/filtered/empty PR files stay diff-scoped; oversize/heap-budget/file-capped fail closed', async () => {
    const filter = (p) => !/(^|\/)(dist|vendor|node_modules)\/|\.min\.(js|css)$|\.map$|(^|\/)bun\.lockb$/.test(p);

    // 5a. Quiet control (direct + end-to-end runScan): normal PR source + binary image + filtered minified asset + 0-byte file
    const quietWhy = { skipped: new Map([['assets/logo.png', 'binary'], ['dist/app.min.js', 'oversize']]), empty: new Set(['.gitkeep']), filter };
    const quietDirect = applyComparePrDiffScope({
      compareApiFiles: [{ filename: 'src/pr-only.js' }, { filename: 'assets/logo.png' }, { filename: 'dist/app.min.js' }, { filename: '.gitkeep' }],
      readable: [{ path: 'src/pr-only.js', content: LOG_SNIPPET }],
      headTreePaths: ['src/pr-only.js', 'assets/logo.png', 'dist/app.min.js', '.gitkeep'],
      unreadWhy: quietWhy,
    });
    assert.equal(quietDirect.applied, true);
    assert.deepEqual(quietDirect.unreadableChanged, []);
    assert.deepEqual([...quietDirect.changedAll.keys()], ['src/pr-only.js']);

    const quietEx = harness.use({
      repoDir: repo.dir,
      ghCompare: (b, h) => {
        const cmp = compareJsonFromGit(repo.dir, b, h, { includeMergeBase: true });
        cmp.files.push({ filename: 'assets/logo.png', status: 'added' }, { filename: 'dist/app.min.js', status: 'added' }, { filename: '.gitkeep', status: 'added' });
        return { status: 200, body: cmp };
      },
      treeTransform: (ref, tree) => (ref === repo.laterHead
        ? { ...tree, paths: [...tree.paths, 'assets/logo.png', 'dist/app.min.js', '.gitkeep'], unreadWhy: quietWhy }
        : tree),
    });
    const quietRes = await quietEx.runScan('https://github.com/acme/demo', 'deterministic', prOpts(repo.laterHead, repo.mainAfterMerge));
    assert.equal(quietRes.changedAllRead, true);
    assert.equal(quietRes.changedUnread, undefined);
    assert.equal(quietRes.engineMeta.diffScope.scope, 'diff');
    assert.equal(quietRes.engineMeta.diffScope.changedFiles, 3);

    // 5b. Firing control (direct + end-to-end runScan): oversize, heap-budget, and file-capped text files fail closed
    for (const [label, pathName, unreadWhy, truncated] of [
      ['oversize', 'src/huge.js', { skipped: new Map([['src/huge.js', 'oversize']]), empty: new Set(), filter }, false],
      ['heap-budget', 'src/budget.js', { skipped: new Map([['src/budget.js', 'heap-budget']]), empty: new Set(), filter }, false],
      ['file-capped', 'src/capped.js', { skipped: new Map(), empty: new Set(), filter }, true],
    ]) {
      const direct = applyComparePrDiffScope({
        compareApiFiles: [{ filename: 'src/pr-only.js' }, { filename: pathName }],
        readable: [{ path: 'src/pr-only.js', content: LOG_SNIPPET }],
        headTreePaths: ['src/pr-only.js', pathName],
        unreadWhy,
      });
      assert.equal(direct.applied, true, label);
      assert.deepEqual(direct.unreadableChanged, [pathName], `${label} must stay in unreadableChanged`);

      const firingEx = harness.use({
        repoDir: repo.dir,
        ghCompare: (b, h) => { const cmp = compareJsonFromGit(repo.dir, b, h, { includeMergeBase: true }); cmp.files.push({ filename: pathName, status: 'added' }); return { status: 200, body: cmp }; },
        treeTransform: (ref, tree) => (ref === repo.laterHead ? { ...tree, paths: [...tree.paths, pathName], truncated, unreadWhy } : tree),
      });
      const res = await firingEx.runScan('https://github.com/acme/demo', 'deterministic', prOpts(repo.laterHead, repo.mainAfterMerge));
      assert.equal(res.changedAllRead, false, `${label} must fail closed`);
      assert.ok(res.changedUnread.paths.includes(pathName), `${label} must list ${pathName} in changedUnread.paths`);
      if (truncated) assert.equal(res.engineMeta.diffScope, undefined, `${label} must refuse diff narrowing`);
    }
  });
});

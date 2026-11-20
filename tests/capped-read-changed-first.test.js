'use strict';

/**
 * A hosted scan that hits the 4,000-file read cap must still read the files the change touched.
 * Control pair: (1) a 4,100-file repo whose one changed file sorts last is loaded and analysed;
 * (2) with no base the order is unchanged (manifests first, then the loader's own order).
 */

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const { loadTsTree } = require('./helpers/load-ts-tree');

const BASE_SHA = 'b'.repeat(40);
const CAP = 4000;
const CHANGED = 'zzz/last.js';
const OLD = 'module.exports = 1;\n';
const NEW = 'const key = "AKIAIOSFODNN7EXAMPLF2";\nmodule.exports = 2;\n';

let fileCount = 4100;
let allDiffer = false; // when set, every file of the base differs from the head
function repoFiles(ref) {
  const files = [{ path: 'package.json', content: '{"name":"cap","version":"1.0.0"}\n' }];
  for (let i = 0; i < fileCount; i++) files.push({ path: `src/f${String(i).padStart(5, '0')}.js`, content: `module.exports = ${i};\n` });
  files.push({ path: CHANGED, content: ref === BASE_SHA ? OLD : NEW });
  if (allDiffer && ref === BASE_SHA) for (const f of files) f.content += '// base\n';
  return files;
}

// A loader that behaves like the real one: manifests first (the caller's prioritize), then the cap.
function fakeLoad(extra = {}) {
  return async (_o, _r, ref, _t, opts) => {
    const all = repoFiles(ref);
    const ordered = [...all.filter((f) => opts.prioritize(f.path)), ...all.filter((f) => !opts.prioritize(f.path))];
    const fileContents = ordered.slice(0, opts.maxFiles);
    return { paths: all.map((f) => f.path), fileContents, truncated: ordered.length > fileContents.length, warning: null, ...extra };
  };
}

// What this file proves is the read order and the result fields, not engine behaviour. The engine
// dispatch is stubbed: a real full-tier run over ~4,000 files cost ~37 s and starved the 60 s
// per-file budget. The stub records what the executor handed the engine, and reports a finding only
// for a secret line it was actually handed, so the end-to-end test still proves the changed file
// reached the engine and was attributed.
let handed = null;
function stubDispatch() {
  const real = loadTsTree('app/lib/scan-engine-dispatch.ts');
  return {
    CLI_ENGINE_TIERS: real.CLI_ENGINE_TIERS,
    runEngineForTier: async (input) => {
      handed = input.fileContents;
      const hit = handed.find((f) => f.path === CHANGED && /AKIA/.test(f.content));
      const findings = hit ? [{ module: 'secrets', severity: 'error', message: 'secret', file: CHANGED, line: 1 }] : [];
      return {
        modules: [{ name: 'secrets', status: findings.length ? 'failed' : 'passed', issues: findings.length }],
        totalIssues: findings.length,
        engineUsed: 'cli',
        findings,
        findingSummary: undefined,
        rootCause: undefined,
        engineMeta: {},
      };
    },
  };
}

let mod;
before(() => {
  mod = loadTsTree('app/lib/scan-executor.ts', {
    './scan-engine-dispatch': stubDispatch(),
    './db': { getDb: () => { throw new Error('no database in this test'); } },
    './gluecron-client': {
      loadRepoFiles: fakeLoad(),
      loadGitlabRepoFiles: async () => { throw new Error('not used'); },
      resolveRepoAuth: async () => ({ token: '', source: 'none' }),
      isRepoNotFound: () => false,
    },
  });
});

describe('capped read puts the changed paths first', () => {
  it('control: the capped read with no change set keeps the loader order and drops the last file', () => {
    const files = repoFiles('head');
    const { kept, changedBeyondCap } = mod.capChangedFirst(files, null, CAP);
    assert.equal(kept.length, CAP);
    assert.equal(kept[0].path, 'package.json');
    assert.ok(!kept.some((f) => f.path === CHANGED), 'before the fix a last-sorting changed file is not loaded');
    assert.equal(changedBeyondCap, 0);
  });

  it('fix: with a change set the changed file is loaded, after the manifests and before the rest', () => {
    const { kept, changedBeyondCap } = mod.capChangedFirst(repoFiles('head'), new Set([CHANGED]), CAP);
    assert.equal(kept.length, CAP);
    assert.deepEqual(kept.slice(0, 2).map((f) => f.path), ['package.json', CHANGED]);
    assert.equal(changedBeyondCap, 0);
  });

  it('more changed paths than the cap: the overflow is counted, never silently dropped', () => {
    const files = repoFiles('head');
    const changed = new Set(files.slice(1).map((f) => f.path));
    const { kept, changedBeyondCap } = mod.capChangedFirst(files, changed, CAP);
    assert.equal(kept.length, CAP);
    assert.equal(changedBeyondCap, files.length - 1 - (CAP - 1));
  });

  it('unreadPaths holds exactly the dropped changed paths, sorted', () => {
    const files = repoFiles('head');
    const changed = new Set(files.slice(1).map((f) => f.path));
    const { kept, changedBeyondCap, unreadPaths } = mod.capChangedFirst(files, changed, CAP);
    const keptSet = new Set(kept.map((f) => f.path));
    assert.equal(unreadPaths.length, changedBeyondCap);
    assert.ok(unreadPaths.every((p) => changed.has(p) && !keptSet.has(p)));
    assert.deepEqual(unreadPaths, [...unreadPaths].sort());
    assert.deepEqual(mod.capChangedFirst(files, new Set([CHANGED]), CAP).unreadPaths, []);
  });

  it('end to end: the changed last-sorting file is analysed in a capped read with a base', async () => {
    const res = await mod.runScan('https://github.com/acme/cap', 'full', { baseRef: BASE_SHA, trust: 'untrusted' });
    assert.equal(res.status, 'complete');
    assert.ok(handed.some((f) => f.path === CHANGED && f.content === NEW), 'the engine was handed the changed last-sorting file');
    assert.equal(handed.length, CAP, 'the read is capped');
    const hits = (res.findings || []).filter((f) => f.file === CHANGED);
    assert.ok(hits.length > 0, 'the secret on the changed file is found');
    assert.ok(hits.every((f) => f.inChangedFile === true));
    assert.strictEqual(res.changedAllRead, true, 'base known and every changed path loaded');
    assert.strictEqual(res.coverageTruncated, true, 'the repository was capped, and the scan says so');
    assert.match(String(res.warning || res.coverageWarning || ''), /scan cap|$/);
  });

  it('control: with no base the capped read leaves the last file out, as today', async () => {
    const res = await mod.runScan('https://github.com/acme/cap', 'full', { trust: 'untrusted' });
    assert.equal(res.status, 'complete');
    assert.ok(!handed.some((f) => f.path === CHANGED), 'the engine was not handed the last file');
    assert.equal((res.findings || []).filter((f) => f.file === CHANGED).length, 0);
    assert.ok(res.changedAllRead == null, 'no base: the field is null or absent');
    assert.equal(res.changedUnread, undefined);
  });

  it('more changed paths than the cap: changedAllRead is false and the scan says it was not checked', async () => {
    allDiffer = true;
    try {
      const res = await mod.runScan('https://github.com/acme/cap', 'full', { baseRef: BASE_SHA, trust: 'untrusted' });
      assert.strictEqual(res.changedAllRead, false);
      // 4,102 files incl. package.json; cap keeps 4,000 (manifest + 3,999 changed): overflow is the rest.
      const overflow = 4102 - CAP;
      assert.equal(res.changedUnread.count, overflow);
      assert.equal(res.changedUnread.paths.length, 20);
      assert.deepEqual(res.changedUnread.paths, [...res.changedUnread.paths].sort());
      const handedPaths = new Set(handed.map((f) => f.path));
      assert.ok(res.changedUnread.paths.every((p) => !handedPaths.has(p)), 'the named paths are the dropped ones');
    } finally { allDiffer = false; }
  });

  // 2026-11-20, PR 9482's own gate: this repository has 6,788 files, over the 6,000-file wide read. The
  // head read is cut there, so a change outside it cannot be seen by content; "not read" was claimed on
  // every PR and blocked them. Unknown is null (KI 178 gets the path list from the git host).
  it('a tree over the wide read with nothing found dropped: changedAllRead is null, not false', async () => {
    fileCount = 6800;
    try {
      const res = await mod.runScan('https://github.com/acme/cap', 'full', { baseRef: BASE_SHA, trust: 'untrusted' });
      assert.equal(res.status, 'complete');
      assert.strictEqual(res.changedAllRead, null, 'head cut at the wide read, nothing known dropped: unknown');
      assert.equal(res.changedUnread, undefined);
      assert.strictEqual(res.coverageTruncated, true, 'the partial read is still reported');
    } finally { fileCount = 4100; }
  });

  it('control: over the wide read with changed files found and dropped, changedAllRead stays false', async () => {
    fileCount = 6800;
    allDiffer = true;
    try {
      const res = await mod.runScan('https://github.com/acme/cap', 'full', { baseRef: BASE_SHA, trust: 'untrusted' });
      assert.strictEqual(res.changedAllRead, false, 'known dropped changed files are a real "not read"');
      assert.strictEqual(res.changedUnread.count, null, 'the true total is unknowable past the wide read');
      assert.ok(res.changedUnread.paths.length > 0);
    } finally { fileCount = 4100; allDiffer = false; }
  });

  it('control: a 3999-file repo is not capped (coverageTruncated false, changedAllRead true)', async () => {
    fileCount = 3996; // + package.json + the changed file + 0 = 3998 text files
    try {
      const res = await mod.runScan('https://github.com/acme/cap', 'full', { baseRef: BASE_SHA, trust: 'untrusted' });
      assert.strictEqual(res.coverageTruncated, false);
      assert.strictEqual(res.changedAllRead, true);
      assert.equal(res.changedUnread, undefined);
    } finally { fileCount = 4100; }
  });
});

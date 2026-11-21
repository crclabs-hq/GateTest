'use strict';

/**
 * A repository whose text is larger than the archive reader's retention budget (retained bytes) must still
 * read the files the change touched. The Merjax archive reader streams tar in path order and kept text only
 * until the budget ran out, so a changed file sorting late (website/, zzz/) was never read and the PR was
 * "Not judged" however small the change (2026-11-21: Tallrig, ~8,300 files; this repo is ~90 MB of text,
 * against a 96 MB budget).
 *
 * Real TarStreamParser (budget shrunk), real resultFromSnapshot, real scan-executor; only the engine and the
 * network are stubbed. The targeted re-read goes through the same parser (`onlyPaths`).
 *
 * Control pair: (1) the changed file past the budget is read, attributed and changedAllRead is true;
 * (2) more changed files than the scan cap holds stays false with the exact count (not judged, not faked).
 * Plus: no base is unchanged (null); a deleted file is not unread; two runs hand the engine the same list;
 * a re-read that fails is a false, never a pass.
 */

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const { loadTsTree } = require('./helpers/load-ts-tree');
const { TarStreamParser } = require('../website/app/lib/tar-stream-parse.js');

const BASE_SHA = 'b'.repeat(40);
const CAP = 4000;
const CHANGED = 'zzz/last.js';
const OLD = 'module.exports = 1;\n';
const NEW = 'const key = "AKIAIOSFODNN7EXAMPLF2";\nmodule.exports = 2;\n';
const BUDGET = 20000; // retained bytes: about 800 of the small files below

function tarEntry(name, text) {
  const data = Buffer.from(text, 'utf8');
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8);
  header.write('0000000\0', 108, 8);
  header.write('0000000\0', 116, 8);
  header.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12);
  header.write('00000000000\0', 136, 12);
  header.write('        ', 148, 8);
  header.write('0', 156, 1);
  header.write('ustar\0', 257, 6);
  header.write('00', 263, 2);
  let sum = 0;
  for (const b of header) sum += b;
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512, 0);
  data.copy(padded);
  return Buffer.concat([header, padded]);
}

let fileCount = 3000;
let allDiffer = false;
let deleteInHead = null; // a path present in the base only
let failReread = false;
let rereads = [];
const tars = new Map();
function treeTar(ref) {
  const isBase = ref === BASE_SHA;
  const key = `${isBase}|${allDiffer}|${fileCount}|${deleteInHead}`;
  if (tars.has(key)) return tars.get(key);
  const mark = allDiffer && isBase ? '// base\n' : '';
  const entries = [['r-x/package.json', '{"name":"cap","version":"1.0.0"}\n' + mark]];
  for (let i = 0; i < fileCount; i++) entries.push([`r-x/src/f${String(i).padStart(5, '0')}.js`, `module.exports = ${i};\n${mark}`]);
  if (deleteInHead && isBase) entries.push([`r-x/${deleteInHead}`, 'module.exports = 9;\n']);
  entries.push([`r-x/${CHANGED}`, isBase ? OLD : NEW]);
  const buf = Buffer.concat([...entries.map(([n, t]) => tarEntry(n, t)), Buffer.alloc(1024, 0)]);
  tars.set(key, buf);
  return buf;
}
function snapshotOf(ref, onlyPaths) {
  const p = new TarStreamParser({ maxFileBytes: 1024 * 1024, maxFiles: 100000, maxRetainedBytes: BUDGET, onlyPaths: onlyPaths || null });
  p.push(treeTar(ref));
  p.finish();
  return { paths: p.paths, contents: p.contents, digests: p.digests, truncated: p.truncated, warning: null };
}

let handed = null;
function stubDispatch() {
  const real = loadTsTree('app/lib/scan-engine-dispatch.ts');
  return {
    CLI_ENGINE_TIERS: real.CLI_ENGINE_TIERS,
    runEngineForTier: async (input) => {
      handed = input.fileContents;
      const findings = handed.filter((f) => /AKIA/.test(f.content))
        .map((f) => ({ module: 'secrets', severity: 'error', message: 'secret', file: f.path, line: 1 }));
      return {
        modules: [{ name: 'secrets', status: findings.length ? 'failed' : 'passed', issues: findings.length }],
        totalIssues: findings.length, engineUsed: 'cli', findings, findingSummary: undefined, rootCause: undefined, engineMeta: {},
      };
    },
  };
}

let mod;
before(() => {
  const client = loadTsTree('app/lib/gluecron-client.ts');
  const loadRepoFiles = async (_o, _r, ref, _t, opts) => {
    if (opts.onlyPaths) {
      rereads.push([ref, opts.onlyPaths.size]);
      if (failReread) throw new Error('host refused the re-read');
    }
    return client.resultFromSnapshot(snapshotOf(ref, opts.onlyPaths), 'gluecron-archive', () => true, opts.prioritize, opts.maxFiles, opts.withDigests === true);
  };
  mod = loadTsTree('app/lib/scan-executor.ts', {
    './scan-engine-dispatch': stubDispatch(),
    './db': { getDb: () => { throw new Error('no database in this test'); } },
    './gluecron-client': {
      loadRepoFiles,
      loadGitlabRepoFiles: async () => { throw new Error('not used'); },
      resolveRepoAuth: async () => ({ token: '', source: 'none' }),
      isRepoNotFound: () => false,
    },
  });
});

const run = (baseRef = BASE_SHA) => mod.runScan('https://github.com/acme/big', 'full', { ...(baseRef ? { baseRef } : {}), trust: 'untrusted' });

describe('a retention budget never hides a changed file', () => {
  it('positive control: the reader really drops the last file past the budget and still digests it', () => {
    const snap = snapshotOf('head');
    assert.equal(snap.truncated, true);
    assert.ok(!snap.contents.has(CHANGED), 'the late file is not retained');
    assert.ok(snap.digests.has(CHANGED), 'but it is digested');
    assert.equal(snap.digests.size, fileCount + 2);
  });

  it('onlyPaths keeps exactly the asked paths, past any budget', () => {
    const snap = snapshotOf('head', new Set([CHANGED]));
    assert.deepEqual([...snap.contents.keys()], [CHANGED]);
    assert.equal(snap.contents.get(CHANGED), NEW);
  });

  it('(1) the changed file past the budget is read and its finding reported; changedAllRead true', async () => {
    rereads = [];
    const res = await run();
    assert.equal(res.status, 'complete');
    assert.strictEqual(res.changedAllRead, true);
    assert.equal(res.changedUnread, undefined);
    assert.ok(handed.some((f) => f.path === CHANGED && f.content === NEW));
    const hits = res.findings.filter((f) => f.file === CHANGED);
    assert.ok(hits.length > 0 && hits.every((f) => f.inChangedFile === true && f.inDiff === true));
    assert.ok(res.findings.filter((f) => f.file !== CHANGED).every((f) => f.inChangedFile === false));
    assert.deepEqual(rereads.map((r) => r[1]).sort(), [1, 1], 'one targeted re-read per side, one path each');
  });

  it('determinism: two runs hand the engine the identical file list', async () => {
    await run();
    const a = handed.map((f) => f.path);
    await run();
    assert.deepEqual(handed.map((f) => f.path), a);
  });

  it('control: a deleted file is not counted as unread', async () => {
    deleteInHead = 'src/gone.js';
    try {
      const res = await run();
      assert.strictEqual(res.changedAllRead, true);
      assert.equal(res.changedUnread, undefined);
    } finally { deleteInHead = null; }
  });

  it('control: no base is unchanged, the changed set is unknown (null) and nothing is re-read', async () => {
    rereads = [];
    const res = await run(null);
    assert.ok(res.changedAllRead == null);
    assert.equal(rereads.length, 0);
  });

  it('(2) more changed files than the scan cap: false with the exact count, named; not faked', async () => {
    fileCount = 4100;
    allDiffer = true;
    try {
      const res = await run();
      assert.strictEqual(res.changedAllRead, false);
      assert.equal(res.changedUnread.count, fileCount + 2 - CAP);
      assert.equal(res.changedUnread.paths.length, 20);
      assert.equal(handed.length, CAP);
    } finally { fileCount = 3000; allDiffer = false; }
  });

  it('control: a re-read the host refuses leaves the file unread: false, never a pass', async () => {
    failReread = true;
    try {
      const res = await run();
      assert.strictEqual(res.changedAllRead, false);
      assert.equal(res.changedUnread.count, 1);
      assert.deepEqual(res.changedUnread.paths.map((x) => x.path), [CHANGED]);
    } finally { failReread = false; }
  });
});

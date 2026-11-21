'use strict';

/**
 * The changed set of a pull request is COMPLETE whatever the repository's size (2026-11-20: this
 * repository, 6,562 text files, was "Not judged: at least one file changed was not read" on every PR
 * because the head read is cut at WIDE_MAX_FILES (6,000) and a change past the cut could not be seen).
 *
 * The inputs are real tar archives (synthetic, WIDE_MAX_FILES + 50 text files) parsed by the real
 * parseTar, turned into loader results by the real resultFromSnapshot (gluecron-client.ts) and judged by
 * the real scan-executor; only the engine and the network are stubbed.
 *
 * Control pair: (1) one changed file sorting after the cap is read and changedAllRead is true, and the
 * unchanged files beyond the cap are not in the changed set; (2) more changed files than ENGINE_MAX_FILES
 * can hold: changedAllRead false with the exact count. Plus: a read whose digests are not complete falls
 * back to the old, honest "unknown" (null), never a pass.
 */

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const { loadTsTree } = require('./helpers/load-ts-tree');
const { UNREAD_REASON_UNREADABLE, UNREAD_REASON_BEYOND_CAP } = require('../website/app/lib/gate-verdict.js');
const { parseTar } = require('../website/app/lib/repo-snapshot.js');

const BASE_SHA = 'b'.repeat(40);
const ENGINE_CAP = 4000;
const WIDE = ENGINE_CAP + 2000;
const TOTAL = WIDE + 50; // text files in each tree, package.json and the changed file included
const CHANGED = 'zzz/last.js';
const OLD = 'module.exports = 1;\n';
const NEW = 'const key = "AKIAIOSFODNN7EXAMPLF2";\nmodule.exports = 2;\n';
const UNCHANGED_SECRET = 'const key = "AKIAIOSFODNN7EXAMPLF3";\n';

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

let allDiffer = false;
let identical = false; // head identical to base
let archiveCap = 100000; // the archive reader's own file cap (snapshot maxFiles)
let baseChanged = null; // override the changed file's BASE text (a >1 MB string = it was oversize before this change)
let headChanged = null; // override the changed file's head text ('' = emptied, a >1 MB string = oversize)
const tars = new Map();
function treeTar(ref) {
  const isBase = ref === BASE_SHA || identical;
  const key = `${isBase}|${allDiffer}|${isBase ? '' : headChanged === null ? 'n' : headChanged.length}|${baseChanged === null ? 'o' : baseChanged.length}`;
  if (tars.has(key)) return tars.get(key);
  const mark = allDiffer && isBase ? '// base\n' : '';
  const entries = [['r-x/package.json', '{"name":"cap","version":"1.0.0"}\n' + mark]];
  for (let i = 0; i < TOTAL - 2; i++) {
    // Files past the wide cut carry a secret in BOTH trees: if the executor called them changed, they would be attributed.
    const body = i >= WIDE - 10 ? UNCHANGED_SECRET : `module.exports = ${i};\n`;
    entries.push([`r-x/src/f${String(i).padStart(5, '0')}.js`, body + mark]);
  }
  entries.push([`r-x/${CHANGED}`, isBase ? (baseChanged === null ? OLD : baseChanged) : headChanged === null ? NEW : headChanged]);
  const buf = Buffer.concat([...entries.map(([n, t]) => tarEntry(n, t)), Buffer.alloc(1024, 0)]);
  tars.set(key, buf);
  return buf;
}
function snapshotOf(ref) {
  const { entries, allPaths, truncated } = parseTar(treeTar(ref), { maxFileBytes: 1024 * 1024, maxFiles: archiveCap });
  const contents = new Map([...entries].map(([p, b]) => [p, b.toString('utf8')]));
  return { paths: allPaths, contents, truncated, warning: null };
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
    const snap = snapshotOf(ref);
    return client.resultFromSnapshot(snap, 'archive', (p) => !p.startsWith('node_modules/'), opts.prioritize, opts.maxFiles, opts.withDigests === true);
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

const run = () => mod.runScan('https://github.com/acme/big', 'full', { baseRef: BASE_SHA, trust: 'untrusted' });

describe('the changed set is complete beyond the wide read', () => {
  it('the fixture really is past the wide cap (positive control for the whole file)', () => {
    const snap = snapshotOf('head');
    assert.equal(snap.contents.size, TOTAL);
    assert.ok(TOTAL > WIDE);
  });

  it('(1) a changed file sorting after the cap is read; changedAllRead true; unchanged beyond-cap files are not changed', async () => {
    const res = await run();
    assert.equal(res.status, 'complete');
    assert.strictEqual(res.changedAllRead, true, 'every changed path was read');
    assert.equal(res.changedUnread, undefined);
    assert.ok(handed.some((f) => f.path === CHANGED && f.content === NEW), 'the engine was handed the changed file past the cut');
    assert.equal(handed.length, ENGINE_CAP);
    const hits = res.findings.filter((f) => f.file === CHANGED);
    assert.ok(hits.length > 0 && hits.every((f) => f.inChangedFile === true && f.inDiff === true));
    const others = res.findings.filter((f) => f.file !== CHANGED);
    assert.ok(others.every((f) => f.inChangedFile === false), 'no unchanged file is attributed to the change');
    assert.strictEqual(res.coverageTruncated, true, 'the capped repository still says so');
  });

  it('control: a change that touches nothing leaves changedAllRead true and no changed file attributed', async () => {
    identical = true;
    try {
      const res = await run();
      assert.strictEqual(res.changedAllRead, true);
      assert.ok(res.findings.every((f) => f.inChangedFile === false));
    } finally { identical = false; }
  });

  it('(2) more changed files than the engine cap holds: changedAllRead false with the exact count', async () => {
    allDiffer = true;
    try {
      const res = await run();
      assert.strictEqual(res.changedAllRead, false);
      assert.equal(res.changedUnread.count, TOTAL - ENGINE_CAP, 'exact, not "at least one"');
      assert.equal(res.changedUnread.paths.length, 20);
      const handedPaths = new Set(handed.map((f) => f.path));
      assert.ok(res.changedUnread.paths.every((p) => !handedPaths.has(p.path) && p.reason === UNREAD_REASON_BEYOND_CAP));
    } finally { allDiffer = false; }
  });

  it('control: when the archive reader itself dropped files the digests are a subset: unknown (null), never a pass', async () => {
    archiveCap = WIDE + 10; // the reader keeps fewer text files than the tree holds
    try {
      const res = await run();
      assert.strictEqual(res.changedAllRead, null);
    } finally { archiveCap = 100000; }
  });

  it('(3) a file emptied by the change is a change: changedAllRead true and the empty file is handed to the engine', async () => {
    headChanged = '';
    try {
      const res = await run();
      assert.strictEqual(res.changedAllRead, true);
      assert.ok(handed.some((f) => f.path === CHANGED && f.content === ''), 'the emptied file is read as changed');
    } finally { headChanged = null; }
  });

  it('(4) a file that grew past the per-file read limit is changed and unread: changedAllRead false, count 1, never a pass', async () => {
    headChanged = 'x'.repeat(1024 * 1024 + 1);
    try {
      const res = await run();
      assert.strictEqual(res.changedAllRead, false);
      assert.equal(res.changedUnread.count, 1);
      assert.deepEqual(res.changedUnread.paths, [{ path: CHANGED, reason: UNREAD_REASON_UNREADABLE }]);
    } finally { headChanged = null; }
  });

  it('(5) a file that was over the per-file read limit on the base and is under it on the head is READ (the head text is what is judged): changedAllRead true, no changedUnread', async () => {
    baseChanged = 'x'.repeat(1024 * 1024 + 1);
    try {
      const res = await run();
      assert.strictEqual(res.changedAllRead, true);
      assert.equal(res.changedUnread, undefined);
      assert.ok(handed.some((f) => f.path === CHANGED), 'the head version was handed to the engine');
    } finally { baseChanged = null; }
  });

  it('(6) a file over the per-file read limit on BOTH sides is in no changed set: changedAllRead true, no changedUnread (the under-limit wording covers it)', async () => {
    baseChanged = 'x'.repeat(1024 * 1024 + 1);
    headChanged = 'y'.repeat(1024 * 1024 + 2);
    try {
      const res = await run();
      assert.strictEqual(res.changedAllRead, true);
      assert.equal(res.changedUnread, undefined);
      assert.ok(!handed.some((f) => f.path === CHANGED));
    } finally { baseChanged = null; headChanged = null; }
  });
});

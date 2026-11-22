'use strict';
// Changed text files over the archive reader's per-file limit are read one by one, bounded
// (website/app/lib/oversize-read.js), so a PR editing a 3 MB docs/STATUS.md is judged, not "Not judged".
// Real tar bytes -> real parseTar -> real resultFromSnapshot -> real scan-executor; the engine and the
// single-file host read are stubbed. Past a bound, or on a failed fetch, the file stays changed AND unread
// with its reason (never a pass), and the sentence names the cause.
const { describe, it, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { loadTsTree } = require('./helpers/load-ts-tree');
const { parseTar } = require('../website/app/lib/repo-snapshot.js');
const { computeGateVerdict } = require('../website/app/lib/gate-verdict.js');
const O = require('../website/app/lib/oversize-read.js');

const BASE = 'b'.repeat(40);
const MB = 1024 * 1024;

function tarEntry(name, data) {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8); header.write('0000000\0', 108, 8); header.write('0000000\0', 116, 8);
  header.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12);
  header.write('00000000000\0', 136, 12); header.write('        ', 148, 8); header.write('0', 156, 1);
  header.write('ustar\0', 257, 6); header.write('00', 263, 2);
  let sum = 0; for (const b of header) sum += b;
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512, 0); data.copy(padded);
  return Buffer.concat([header, padded]);
}
const md = (n, tag) => Buffer.from(`# status ${tag}\n` + 'a line of status text\n'.repeat(Math.floor(n / 22)));

let headFiles; let baseFiles; let blobCalls; let blobImpl; let seenFiles;
const snap = (files) => {
  const buf = Buffer.concat([...Object.entries(files).map(([n, d]) => tarEntry(`r-x/${n}`, d)), Buffer.alloc(1024, 0)]);
  const { entries, allPaths, truncated, skipped, oversizeDigests, oversizeSizes } = parseTar(buf, { maxFileBytes: MB, maxFiles: 1000 });
  return { paths: allPaths, contents: new Map([...entries].map(([p, b]) => [p, b.toString('utf8')])), truncated, warning: null, skipped, oversizeDigests, oversizeSizes };
};
let mod; let client;
before(() => {
  client = loadTsTree('app/lib/gluecron-client.ts');
  const dispatch = loadTsTree('app/lib/scan-engine-dispatch.ts');
  mod = loadTsTree('app/lib/scan-executor.ts', {
    './scan-engine-dispatch': {
      CLI_ENGINE_TIERS: dispatch.CLI_ENGINE_TIERS,
      runEngineForTier: async (a) => {
        seenFiles = a.fileContents.map((f) => f.path);
        return { modules: [{ name: 'secrets', status: 'passed', issues: 0 }], totalIssues: 0, engineUsed: 'cli', findings: [], findingSummary: undefined, rootCause: undefined, engineMeta: {} };
      },
    },
    './db': { getDb: () => { throw new Error('no database in this test'); } },
    './gluecron-client': {
      loadRepoFiles: async (_o, _r, ref, _t, opts) => client.resultFromSnapshot(snap(ref === BASE ? baseFiles : headFiles), 'archive', () => true, opts.prioritize, opts.maxFiles, opts.withDigests === true),
      loadGitlabRepoFiles: async () => { throw new Error('not used'); },
      resolveRepoAuth: async () => ({ token: '', source: 'none' }),
      isRepoNotFound: () => false,
      readBlob: async (_o, _r, path, ref, _t, deps) => { blobCalls.push({ path, side: ref === BASE ? 'base' : 'head', maxBytes: deps && deps.maxBytes }); return blobImpl(path, ref); },
    },
  });
});
beforeEach(() => { blobCalls = []; seenFiles = null; blobImpl = null; });

const run = () => mod.runScan('https://github.com/acme/small', 'full', { trust: 'untrusted', baseRef: BASE, ref: 'c'.repeat(40) });
const served = (map) => async (path, ref) => {
  const f = (ref === BASE ? baseFiles : headFiles)[path];
  return f ? { state: 'ok', content: f.toString('utf8'), status: 200 } : { state: 'absent', content: '', status: 404 };
};
const pkg = Buffer.from('{"name":"s","version":"1.0.0"}\n');
const sentence = (r) => computeGateVerdict(r, 'strict').reason;

describe('a changed oversize text file is read, bounded', () => {
  it('a 3 MB changed markdown file is read: changedAllRead true, handed to the modules, not counted unread', async () => {
    baseFiles = { 'package.json': pkg, 'docs/STATUS.md': md(3 * MB, 'old') };
    headFiles = { 'package.json': pkg, 'docs/STATUS.md': md(3 * MB, 'new') };
    blobImpl = served();
    const r = await run();
    assert.equal(r.changedAllRead, true);
    assert.equal(r.changedUnread, undefined);
    assert.ok(seenFiles.includes('docs/STATUS.md'), 'the engine received the file');
    assert.equal(r.unreadFiles, null, 'it was read, so the report does not call it unread');
    assert.deepEqual(blobCalls.map((c) => c.side).sort(), ['base', 'head']);
    assert.doesNotMatch(sentence(r), /Not judged/);
  });
  it('control: an UNCHANGED oversize file is never fetched and the PR is read', async () => {
    const same = md(3 * MB, 'same');
    baseFiles = { 'package.json': pkg, 'docs/STATUS.md': same, 'a.js': Buffer.from('1\n') };
    headFiles = { 'package.json': pkg, 'docs/STATUS.md': same, 'a.js': Buffer.from('2\n') };
    blobImpl = served();
    const r = await run();
    assert.equal(blobCalls.length, 0);
    assert.equal(r.changedAllRead, true);
  });
  it('a 9 MB changed file stays unread: oversize-changed-over-cap, said as over the per-file read limit', async () => {
    baseFiles = { 'package.json': pkg, 'big.md': md(9 * MB, 'old') };
    headFiles = { 'package.json': pkg, 'big.md': md(9 * MB, 'new') };
    blobImpl = served();
    const r = await run();
    assert.equal(r.changedAllRead, false);
    assert.deepEqual(r.changedUnread.byReason, { 'oversize-changed-over-cap': 1 });
    assert.equal(blobCalls.length, 0, 'not fetched');
    assert.match(sentence(r), /1 file changed in this PR was not read \(over the per-file read limit\): big\.md/);
    assert.deepEqual(r.unreadFiles, { binary: 0, oversize: 1, unspecified: 0 });
  });
  it('an 11th oversize changed file is unread; the first ten are read', async () => {
    baseFiles = { 'package.json': pkg }; headFiles = { 'package.json': pkg };
    for (let i = 0; i < 11; i++) {
      const n = `docs/f${String(i).padStart(2, '0')}.md`;
      baseFiles[n] = md(MB + 4096, `o${i}`); headFiles[n] = md(MB + 4096, `n${i}`);
    }
    blobImpl = served();
    const r = await run();
    assert.equal(r.changedAllRead, false);
    assert.deepEqual(r.changedUnread.paths, ['docs/f10.md']);
    assert.deepEqual(r.changedUnread.byReason, { 'oversize-changed-over-cap': 1 });
    assert.equal(blobCalls.filter((c) => c.side === 'head').length, 10);
  });
  it('a fetch failure stays unread: fetch-failed, said as the read failing', async () => {
    baseFiles = { 'package.json': pkg, 'docs/STATUS.md': md(3 * MB, 'old') };
    headFiles = { 'package.json': pkg, 'docs/STATUS.md': md(3 * MB, 'new') };
    blobImpl = async () => ({ state: 'unreadable', content: '', status: 502 });
    const r = await run();
    assert.equal(r.changedAllRead, false);
    assert.deepEqual(r.changedUnread.byReason, { 'fetch-failed': 1 });
    assert.match(sentence(r), /not read \(the read of the file failed\): docs\/STATUS\.md/);
  });
  it('a throwing fetch is the same, never an exception or a pass', async () => {
    baseFiles = { 'package.json': pkg, 'x.md': md(2 * MB, 'old') };
    headFiles = { 'package.json': pkg, 'x.md': md(2 * MB, 'new') };
    blobImpl = async () => { throw new Error('boom'); };
    const r = await run();
    assert.equal(r.changedAllRead, false);
    assert.deepEqual(r.changedUnread.byReason, { 'fetch-failed': 1 });
  });
  it('a binary oversize file is unread as before: counted binary, never fetched, not a changed text file', async () => {
    const bin = (t) => Buffer.concat([Buffer.from([0x89, 0x50, 0, 0, t]), Buffer.alloc(2 * MB, t)]);
    baseFiles = { 'package.json': pkg, 'img/a.png': bin(1) };
    headFiles = { 'package.json': pkg, 'img/a.png': bin(2) };
    blobImpl = served();
    const r = await run();
    assert.equal(blobCalls.length, 0);
    assert.deepEqual(r.unreadFiles, { binary: 1, oversize: 0, unspecified: 0 });
  });
});

describe('a base that could not be read is said, never silent', () => {
  const setup = () => {
    baseFiles = { 'package.json': pkg, 'docs/STATUS.md': md(3 * MB, 'old'), 'docs/OTHER.md': md(2 * MB, 'old') };
    headFiles = { 'package.json': pkg, 'docs/STATUS.md': md(3 * MB, 'new'), 'docs/OTHER.md': md(2 * MB, 'new') };
  };
  it('a base over the response cap: the file is still read, judged as wholly changed, and the verdict says so', async () => {
    setup();
    blobImpl = async (path, ref) => (ref === BASE && path === 'docs/STATUS.md'
      ? { state: 'unreadable', content: '', status: 413 }
      : (await served()(path, ref)));
    const r = await run();
    assert.equal(r.changedAllRead, true);
    assert.deepEqual(r.baseUnread, { count: 1, paths: ['docs/STATUS.md'] });
    assert.match(sentence(r), /1 file's base could not be read; the whole file was judged as changed/);
    assert.ok(seenFiles.includes('docs/STATUS.md'));
  });
  it('a failed base fetch is the same, counted per file', async () => {
    setup();
    blobImpl = async (path, ref) => (ref === BASE ? { state: 'unreadable', content: '', status: 502 } : served()(path, ref));
    const r = await run();
    assert.equal(r.baseUnread.count, 2);
    assert.match(sentence(r), /2 files' base could not be read/);
  });
  it('control: every base read fine says nothing', async () => {
    setup();
    blobImpl = served();
    const r = await run();
    assert.equal(r.baseUnread, undefined);
    assert.doesNotMatch(sentence(r), /base could not be read/);
  });
  it('control: a NEW oversize file (no base) is not a base failure', async () => {
    baseFiles = { 'package.json': pkg };
    headFiles = { 'package.json': pkg, 'docs/NEW.md': md(2 * MB, 'new') };
    blobImpl = served();
    const r = await run();
    assert.equal(r.baseUnread, undefined);
    assert.equal(r.changedAllRead, true);
  });
  it('a head body past the response cap is oversize-changed-over-cap', async () => {
    setup();
    blobImpl = async (path, ref) => (ref !== BASE && path === 'docs/STATUS.md' ? { state: 'unreadable', content: '', status: 413 } : served()(path, ref));
    const r = await run();
    assert.equal(r.changedAllRead, false);
    assert.deepEqual(r.changedUnread.byReason, { 'oversize-changed-over-cap': 1 });
  });
  it('the executor passes the response cap to every read', async () => {
    setup();
    const real = O.OVERSIZE_READ_MAX_RESPONSE_BYTES;
    assert.ok(real > 8 * MB * 4 / 3 && real < 12 * MB, 'about 8 MB x 4/3 plus the envelope');
    blobImpl = served();
    await run();
    assert.ok(blobCalls.length > 0);
    for (const c of blobCalls) assert.equal(c.maxBytes, real, `${c.side} read of ${c.path} carries the cap`);
  });
});

describe('oversize-read.js bounds (one home)', () => {
  const ok = async () => ({ state: 'ok', content: 'x\n'.repeat(10) });
  it('the named limits are 10 files, 8 MB each, 24 MB total', () => {
    assert.equal(O.OVERSIZE_READ_MAX_FILES, 10);
    assert.equal(O.OVERSIZE_READ_MAX_FILE_BYTES, 8 * MB);
    assert.equal(O.OVERSIZE_READ_MAX_TOTAL_BYTES, 24 * MB);
  });
  it('the total cap stops a further file even under the count and per-file caps', async () => {
    const c = [0, 1, 2, 3].map((i) => ({ path: `f${i}.md`, headSize: 7 * MB }));
    const r = await O.readOversizeChanged(c, ok);
    assert.deepEqual([...r.read.keys()], ['f0.md', 'f1.md', 'f2.md']);
    assert.equal(r.unread.get('f3.md'), 'oversize-changed-over-cap');
  });
  it('a binary body is not-readable', async () => {
    const r = await O.readOversizeChanged([{ path: 'a', headSize: 10 }], async () => ({ state: 'ok', content: 'a\0b' }));
    assert.equal(r.unread.get('a'), 'not-readable');
  });
  it('sentence words: no reasons keeps the old words; mixed reasons list each', () => {
    assert.equal(O.unreadCauseText(undefined), 'the scan file cap');
    assert.equal(O.unreadCauseText({ 'file-cap': 2, 'fetch-failed': 1 }), '2: the scan file cap; 1: the read of the file failed');
  });
});

'use strict';

/**
 * KI 182 / GT-F.233 (Doctrine 6): a file the reader never reads (binary, or over the per-file
 * limit) is said on every report surface, whatever the repository's size; and a pull-request
 * scan whose changed set is unknown is never a plain pass.
 *
 * Real tar archives -> real parseTar -> real resultFromSnapshot -> real scan-executor; only the
 * engine and the network are stubbed. Surfaces judged: the verdict reason, the PR comment on both
 * hosts, the Merjax payload summary, and the JSON result.
 *
 * Control pairs: a repo with one binary and one 1.1 MB file says "2 files not read", the same repo
 * without them says nothing; a PR scan with changedAllRead null and the flag is not a pass, the
 * same scan with changedAllRead true is; a real blocker with null still fails.
 */

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const { loadTsTree } = require('./helpers/load-ts-tree');
const { parseTar } = require('../website/app/lib/repo-snapshot.js');
const { computeGateVerdict, incompleteRun, unreadFilesOf } = require('../website/app/lib/gate-verdict.js');
const { buildMarkdownComment, toCommitState } = require('../website/app/lib/github-callback.js');
const { buildGluecronPayload } = require('../website/app/lib/gluecron-callback.js');

const BASE_SHA = 'b'.repeat(40);
const SENTENCE = /2 files not read \(binary or over the per-file limit\)/;

function tarEntry(name, data) {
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

let withUnread = true;
let archiveCap = 1000;
let recordReasons = true;
let baseThrows = false;
function tarOf() {
  const files = [['r-x/package.json', Buffer.from('{"name":"s","version":"1.0.0"}\n')]];
  for (let i = 0; i < 8; i++) files.push([`r-x/src/f${i}.js`, Buffer.from(`module.exports = ${i};\n`)]);
  if (withUnread) {
    files.push(['r-x/assets/logo.png', Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0]), Buffer.alloc(300, 1)])]);
    files.push(['r-x/dist/app.min.js', Buffer.from('a'.repeat(1024 * 1024 + 1024))]);
  }
  return Buffer.concat([...files.map(([n, d]) => tarEntry(n, d)), Buffer.alloc(1024, 0)]);
}
function snapshot() {
  const { entries, allPaths, truncated, skipped } = parseTar(tarOf(), { maxFileBytes: 1024 * 1024, maxFiles: archiveCap });
  const contents = new Map([...entries].map(([p, b]) => [p, b.toString('utf8')]));
  return { paths: allPaths, contents, truncated, warning: null, ...(recordReasons ? { skipped } : {}) };
}

let mod;
let client;
before(() => {
  client = loadTsTree('app/lib/gluecron-client.ts');
  const dispatch = loadTsTree('app/lib/scan-engine-dispatch.ts');
  mod = loadTsTree('app/lib/scan-executor.ts', {
    './scan-engine-dispatch': {
      CLI_ENGINE_TIERS: dispatch.CLI_ENGINE_TIERS,
      runEngineForTier: async () => ({
        modules: [{ name: 'secrets', status: 'passed', issues: 0 }],
        totalIssues: 0, engineUsed: 'cli', findings: [], findingSummary: undefined, rootCause: undefined, engineMeta: {},
      }),
    },
    './db': { getDb: () => { throw new Error('no database in this test'); } },
    './gluecron-client': {
      loadRepoFiles: async (_o, _r, ref, _t, opts) => (baseThrows && ref === BASE_SHA ? Promise.reject(new Error('base unreadable')) : client.resultFromSnapshot(snapshot(), 'archive', () => true, opts.prioritize, opts.maxFiles, opts.withDigests === true)),
      loadGitlabRepoFiles: async () => { throw new Error('not used'); },
      resolveRepoAuth: async () => ({ token: '', source: 'none' }),
      isRepoNotFound: () => false,
    },
  });
});

const run = (opts = {}) => mod.runScan('https://github.com/acme/small', 'full', { trust: 'untrusted', ...opts });
const surfaces = (r) => ({
  reason: computeGateVerdict(r, 'strict').reason,
  github: buildMarkdownComment('acme/small', 'a'.repeat(40), r, 'https://x', 'strict', { host: 'github' }),
  merjax: buildMarkdownComment('acme/small', 'a'.repeat(40), r, 'https://x', 'strict', { host: 'gluecron' }),
  summary: buildGluecronPayload({ repository: 'acme/small', sha: 'a'.repeat(40), ref: 'refs/heads/main', scanResult: r }).summary,
});

describe('files never read are disclosed on every surface', () => {
  it('positive control: the fixture holds one binary and one 1.1 MB file the reader drops', () => {
    withUnread = true;
    const s = snapshot();
    assert.equal(s.skipped.get('assets/logo.png'), 'binary');
    assert.equal(s.skipped.get('dist/app.min.js'), 'oversize');
  });

  it('a repo under the cap with a binary and an oversize file says "2 files not read" everywhere', async () => {
    withUnread = true;
    const res = await run();
    assert.equal(res.coverageTruncated, false, 'under the cap: the old disclosure is silent');
    assert.deepEqual(res.unreadFiles, { binary: 1, oversize: 1, unspecified: 0 });
    const s = surfaces(res);
    assert.match(s.reason, SENTENCE);
    assert.match(s.github, SENTENCE);
    assert.match(s.merjax, SENTENCE);
    assert.match(s.summary, SENTENCE);
    assert.match(JSON.stringify(JSON.parse(JSON.stringify(res))), /"unreadFiles":\{"binary":1,"oversize":1,"unspecified":0\}/);
  });

  it('control: the same repo with neither file says nothing and carries null', async () => {
    withUnread = false;
    const res = await run();
    assert.equal(res.unreadFiles, null);
    const s = surfaces(res);
    for (const text of Object.values(s)) assert.doesNotMatch(text, /not read/);
    assert.equal(unreadFilesOf(res), null);
  });

  it('an archive reader that records no reason still counts the unread paths (not truncated), as unspecified', async () => {
    withUnread = true; recordReasons = false;
    try {
      const res = await run();
      assert.deepEqual(res.unreadFiles, { binary: 0, oversize: 0, unspecified: 2 });
      assert.match(surfaces(res).github, SENTENCE);
    } finally { recordReasons = true; }
  });

  it('control: paths the reader dropped for its own cap are not counted as binary/oversize (truncated has its own words)', async () => {
    withUnread = false; recordReasons = false; archiveCap = 4;
    try {
      const res = await run();
      assert.equal(res.unreadFiles, null);
      assert.equal(res.coverageTruncated, true);
    } finally { recordReasons = true; archiveCap = 1000; }
  });

  it('singular and junk input', () => {
    assert.match(unreadFilesOf({ unreadFiles: { binary: 1, oversize: 0, unspecified: 0 } }).sentence, /^1 file not read /);
    assert.equal(unreadFilesOf({ unreadFiles: { binary: -1, oversize: 'x' } }), null);
    assert.equal(unreadFilesOf(null), null);
  });
});

describe('a pull-request scan whose changed set is unknown is not a pass', () => {
  const clean = (extra) => ({
    status: 'complete', modules: [{ name: 'secrets', status: 'passed' }], totalIssues: 0, findings: [],
    findingSummary: { total: 0 }, changedFiles: null, changedAllRead: null, baseRef: BASE_SHA, engineMeta: { gateStatus: 'PASSED' }, ...extra,
  });
  const blocker = { module: 'secrets', rule: 'secrets:key', file: 'a.js', line: 3, message: 'key', blocking: true, inDiff: true, severity: 'error' };

  it('null with the executor flag and no blocker: error on both hosts, never success', () => {
    const r = clean({ changedSetUnknown: true });
    assert.equal(computeGateVerdict(r, 'strict').state, 'error');
    assert.equal(toCommitState(r, 'strict'), 'error');
    assert.equal(incompleteRun(r, computeGateVerdict(r, 'strict')).kind, 'unread-changed');
    const p = buildGluecronPayload({ repository: 'o/r', sha: 'a'.repeat(40), ref: 'refs/pull/1/head', scanResult: r });
    assert.equal(p.status, 'error');
    assert.match(p.summary, /Not judged/);
  });

  it('control: changedAllRead true is a success', () => {
    const r = clean({ changedAllRead: true });
    assert.equal(computeGateVerdict(r, 'strict').state, 'success');
    assert.equal(toCommitState(r, 'strict'), 'success');
  });

  it('control: null on a push or full scan (no flag) is unchanged', () => {
    assert.equal(computeGateVerdict(clean({}), 'strict').state, 'success');
  });

  it('a real blocker with null and the flag still fails', () => {
    const r = clean({ changedSetUnknown: true, totalIssues: 1, findings: [blocker], findingSummary: { total: 1 }, engineMeta: { gateStatus: 'BLOCKED' } });
    assert.equal(computeGateVerdict(r, 'strict').state, 'failure');
    assert.equal(toCommitState(r, 'strict'), 'failure');
  });

  it('executor: a PR scan whose archive reader dropped files sets the flag; the same scan as a push does not', async () => {
    withUnread = false; archiveCap = 6;
    try {
      const pr = await run({ baseRef: BASE_SHA, diffScope: { eligible: true, decidedBy: 'pull-request' } });
      assert.strictEqual(pr.changedAllRead, null);
      assert.strictEqual(pr.changedSetUnknown, true);
      assert.equal(computeGateVerdict(pr, 'strict').state, 'error');
      const push = await run({ baseRef: BASE_SHA });
      assert.strictEqual(push.changedAllRead, null);
      assert.equal(push.changedSetUnknown, undefined);
    } finally { archiveCap = 1000; }
  });

  const PR = { diffScope: { eligible: true, decidedBy: 'pull-request' } };
  it('control (a): a fully read small repo whose base cannot be read is a success, not "not judged"', async () => {
    withUnread = false; baseThrows = true;
    try {
      const res = await run({ baseRef: BASE_SHA, ...PR });
      assert.strictEqual(res.changedAllRead, null);
      assert.equal(res.changedSetUnknown, undefined);
      assert.equal(computeGateVerdict(res, 'strict').state, 'success');
    } finally { baseThrows = false; }
  });

  it('control (b): a fully read small repo with no base is a success', async () => {
    withUnread = false;
    const res = await run({ ...PR });
    assert.strictEqual(res.changedAllRead, null);
    assert.equal(res.changedSetUnknown, undefined);
    assert.equal(computeGateVerdict(res, 'strict').state, 'success');
  });

  it('(c) head cut by the reader, base unreadable, no blocker: still error', async () => {
    withUnread = false; archiveCap = 6; baseThrows = true;
    try {
      const res = await run({ baseRef: BASE_SHA, ...PR });
      assert.strictEqual(res.changedAllRead, null);
      assert.strictEqual(res.changedSetUnknown, true);
      assert.equal(computeGateVerdict(res, 'strict').state, 'error');
    } finally { archiveCap = 1000; baseThrows = false; }
  });

  it('executor: a PR scan with a complete changed set is a success', async () => {
    withUnread = false;
    const pr = await run({ baseRef: BASE_SHA, diffScope: { eligible: true, decidedBy: 'pull-request' } });
    assert.strictEqual(pr.changedAllRead, true);
    assert.equal(pr.changedSetUnknown, undefined);
    assert.equal(computeGateVerdict(pr, 'strict').state, 'success');
  });
});

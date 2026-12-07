'use strict';

/**
 * The wiring of src/core/coverage-reason.js: what a reader reports as the cause of a partial read is what each producer stores
 * (scan-executor.ts on both hosts, scan/run/route.ts) and what the commit status prints. The readers are real
 * (resultFromSnapshot over a real tar parse); only the network and the engine are stubbed.
 */

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const { loadTsTree } = require('./helpers/load-ts-tree');
const { loadTsRoute } = require('./helpers/load-ts-route');
const { TarStreamParser } = require('../website/app/lib/tar-stream-parse');
const zlib = require('node:zlib');
const { EventEmitter } = require('node:events');
const { fetchPublicRepoSnapshot, fetchGluecronArchiveSnapshot } = require('../website/app/lib/repo-snapshot'); // retired-ok: compatibility identifier
const { buildDescription } = require('../website/app/lib/github-callback');

const CAP = 4000;
const all = () => true;
const files = (n) => Array.from({ length: n }, (_, i) => `src/f${i}.js`);

function tarHeader(name, size) {
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, 100, 'utf8'); h.write('0000644\0', 100, 8);
  h.write(size.toString(8).padStart(11, '0') + '\0', 124, 12); h.write('        ', 148, 8); h.write('0', 156, 1);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  return h;
}
/** A snapshot from the real stream parser; `end: false` leaves out the end-of-archive blocks. */
function parsed(names, { end = true, ...opts } = {}) {
  const p = new TarStreamParser({ maxFileBytes: 1024, maxFiles: 100000, maxRetainedBytes: 1e9, ...opts });
  for (const n of names) p.push(Buffer.concat([tarHeader(`r/${n}`, 2), Buffer.from('1;'.padEnd(512, '\0'))]));
  if (end) p.push(Buffer.alloc(1024, 0));
  p.finish();
  return { paths: p.paths, contents: p.contents, truncated: p.truncated, truncatedBy: p.truncatedBy, endMissing: p.endMissing, warning: null, source: 'tarball', skipped: p.skipped };
}

let client, executor, route, loaded, engineMeta;
const engine = async () => ({ modules: [{ name: 'syntax', status: 'passed', checks: 1, issues: 0 }], totalIssues: 0, engineUsed: 'cli', findings: [], engineMeta });
before(() => {
  client = loadTsTree('app/lib/gluecron-client.ts'); // retired-ok: compatibility identifier
  const CLI_ENGINE_TIERS = loadTsTree('app/lib/scan-engine-dispatch.ts').CLI_ENGINE_TIERS;
  const dispatch = { CLI_ENGINE_TIERS, runEngineForTier: engine };
  const reader = {
    loadRepoFiles: async () => loaded, loadGitlabRepoFiles: async () => loaded,
    resolveRepoAuth: async () => ({ token: '', source: 'none' }), isRepoNotFound: () => false, isGitHostReadError: () => false,
  };
  executor = loadTsTree('app/lib/scan-executor.ts', { './scan-engine-dispatch': dispatch, './db': { getDb: () => { throw new Error('no database in this test'); } }, './gluecron-client': reader }); // retired-ok: compatibility identifier
  const noop = { '@/app/lib/gluecron-callback': { sendGluecronCallback: async () => {} }, '@/app/lib/issue-extractor': { extractIssuesFromModules: () => ({ fixable: [] }) }, '@/app/lib/scan-telemetry-store': { recordScanBatch: async () => {} }, '@/app/lib/audit-log-store': { recordEventIfConfigured: async () => {} } }; // retired-ok: compatibility identifier
  route = loadTsRoute('app/api/scan/run/route.ts', {
    'next/server': { NextResponse: { json: (body, init) => ({ status: (init && init.status) || 200, body }) } },
    '@/app/lib/admin-auth-origin': { isAdminRequestSameOriginAsync: async () => true },
    '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
    '@/app/lib/gluecron-client': reader, '@/app/lib/scan-engine-dispatch': dispatch, // retired-ok: compatibility identifier
    '@/app/lib/scan-modules': { TIERS: { quick: ['syntax'] } },
    '@/app/lib/server-spend-guard': { withPaidRun: (_p, fn) => fn() },
    '@/app/lib/paid-run-http': { bindPaidSession: () => { throw new Error('unused'); }, claimPaidRun: () => { throw new Error('unused'); }, settlePaidRun: () => { throw new Error('unused'); } },
    '@/app/lib/customer-repo-credential': { readCredentialOrAnonymous: () => { throw new Error('unused'); } },
    '@/app/lib/usage-ledger': { recordUsageIfConfigured: async () => null, resolveAccountKey: () => null, aiTotalsFromModules: () => ({}), countBlockingFindings: () => 0 },
    ...noop,
  }).POST;
});

const read = (snap, source = 'archive') => client.resultFromSnapshot(snap, source, all, undefined, CAP);
async function scan(result, { url = 'https://github.com/acme/app', meta = {} } = {}) {
  loaded = result; engineMeta = meta;
  return executor.runScan(url, 'full', { trust: 'untrusted' });
}

const CASES = [
  ['a byte cap over a tree larger than the file cap', () => read(parsed(files(CAP + 500), { maxRetainedBytes: 2000 })), 'byte-cap', /size limit/],
  ['a cut archive stream over a tree larger than the file cap', () => read(parsed(files(300), { end: false })), 'archive-cut', /archive ended early/],
  ['the per-scan file cap', () => read(parsed(files(CAP + 5))), 'file-cap', /per-scan file cap of 4000/],
  ['the archive fallback', () => ({ ...read(parsed(files(200))), truncated: true, truncatedBy: 'per-file-reads', archiveFallback: { reason: 'archive answered HTTP 503', status: 503, elapsedMs: 1 } }), 'archive-fallback', /git host answered HTTP 503/],
];

describe('scan-executor stores the cause the reader reported, on both hosts', () => {
  for (const [label, make, kind, words] of CASES) {
    for (const url of ['https://github.com/acme/app', 'https://gitlab.com/acme/app']) {
      it(`${label} (${new URL(url).hostname})`, async () => {
        const res = await scan(make(), { url });
        assert.equal(res.status, 'complete', res.error);
        assert.equal(res.coverageTruncated, true);
        assert.equal(res.coverageReasonKind, kind);
        assert.match(buildDescription(res), words);
        assert.match(buildDescription(res), /0 issues found/);
      });
    }
  }
  it('the workspace cap', async () => {
    const res = await scan(read(parsed(files(20))), { meta: { workspaceTruncated: true, droppedByCap: 7, filesWritten: 13 } });
    assert.equal(res.coverageReasonKind, 'workspace-cap');
    assert.match(res.coverageReason, /13 of 20 files read \(scan workspace size cap: 7 files/);
  });
  it('CONTROL: a complete read stores no cause and says every module passed', async () => {
    for (const url of ['https://github.com/acme/app', 'https://gitlab.com/acme/app']) {
      const res = await scan(read(parsed(files(20))), { url });
      assert.deepEqual([res.coverageTruncated, res.coverageReason, res.coverageReasonKind], [false, null, null]);
      assert.match(buildDescription(res), /^All 1 module passed/);
    }
  });
});

describe('the archive readers report what cut them', () => {
  it('the reader itself names the cause', () => {
    assert.equal(read(parsed(files(300), { end: false })).truncatedBy, 'stream-end');
    assert.equal(read(parsed(files(CAP + 5))).truncatedBy, 'file-cap');
    assert.equal(read(parsed(files(20))).truncatedBy, null);
  });
  const body = zlib.gzipSync(Buffer.concat([...files(40).map((n) => Buffer.concat([tarHeader(`r/${n}`, 512), Buffer.alloc(512, 0x61)])), Buffer.alloc(1024, 0)]));
  const fetchImpl = async () => new Response(body, { status: 200 });
  const readers = [
    ['github archive', (o) => fetchPublicRepoSnapshot('acme', 'app', 'HEAD', { fetchImpl, ...o }), { maxFiles: 5 }, 'archive-file-cap'],
    ['Merjax archive', (o) => fetchGluecronArchiveSnapshot('acme', 'app', 'HEAD', { fetchImpl, baseUrl: 'https://host.example', ...o }), { maxRetainedBytes: 4096 }, 'byte-cap'], // retired-ok: compatibility identifier
  ];
  for (const [name, get, limit, kind] of readers) {
    it(`${name}: a limit it hit is the stored cause; CONTROL: under it, none`, async () => {
      const cut = await get(limit);
      const whole = await get({});
      try {
        assert.equal(cut.truncatedBy, kind === 'byte-cap' ? 'bytes' : 'files', 'the snapshot says which of its own limits it hit');
        assert.equal((await scan(read(cut))).coverageReasonKind, kind);
        assert.equal((await scan(read(whole))).coverageReasonKind, null);
      } finally { cut.dispose(); whole.dispose(); }
    });
  }
});

describe('the one-by-one reader reports what cut it', () => {
  // The archive is refused, so the read is the tree plus one request per file, over a stub transport.
  const perFile = async (tree, opts = {}) => {
    const transport = { request(o, cb) {
      const req = new EventEmitter();
      req.write = () => {}; req.setTimeout = () => {}; req.destroy = () => {};
      req.end = () => setImmediate(() => {
        const res = new EventEmitter();
        res.headers = {}; res.statusCode = 200;
        cb(res);
        res.emit('data', Buffer.from(JSON.stringify(/\/tree\//.test(o.path) ? tree : { content: Buffer.from('x').toString('base64'), encoding: 'base64' })));
        res.emit('end');
      });
      return req;
    } };
    const c = loadTsTree('app/lib/gluecron-client.ts', { https: transport, http: transport }); // retired-ok: compatibility identifier
    const saved = [global.fetch, console.warn], env = [process.env.GLUECRON_API_TOKEN, process.env.GLUECRON_BASE_URL]; // retired-ok: compatibility identifier
    Object.assign(process.env, { GLUECRON_API_TOKEN: 'glc_' + 'a'.repeat(64), GLUECRON_BASE_URL: 'https://git.example.test' }); // retired-ok: compatibility identifier
    global.fetch = async () => ({ ok: false, status: 404, headers: { get: () => null }, body: null, arrayBuffer: async () => new ArrayBuffer(0) });
    console.warn = () => {};
    try { return await c.loadRepoFiles('o', 'r', 'a'.repeat(40), 'glc_' + 'a'.repeat(64), { host: 'gluecron', readDeps: { sleep: async () => {} }, ...opts }); } // retired-ok: compatibility identifier
    finally {
      [global.fetch, console.warn] = saved;
      ['GLUECRON_API_TOKEN', 'GLUECRON_BASE_URL'].forEach((k, i) => { if (env[i] === undefined) delete process.env[k]; else process.env[k] = env[i]; }); // retired-ok: compatibility identifier
    }
  };
  const tree = (extra) => ({ tree: files(4).map((p) => ({ path: p, type: 'blob' })), ...extra });
  it('a tree the host cut short, the one-by-one limit, and CONTROL: neither', async () => {
    const host = await perFile(tree({ truncated: true }));
    assert.deepEqual([host.truncated, host.truncatedBy], [true, 'host-tree']);
    const limit = await perFile(tree(), { maxBlobReads: 2 });
    assert.deepEqual([limit.truncated, limit.truncatedBy], [true, 'per-file-reads']);
    const whole = await perFile(tree());
    assert.deepEqual([whole.truncated, whole.truncatedBy], [false, null]);
  });
});

describe('a trimmed result and the schema', () => {
  it('a result the child trimmed is the stored cause on a complete read', async () => {
    const res = await scan(read(parsed(files(20))), { meta: { resultTruncated: { detailsCut: 3 } } });
    assert.deepEqual([res.coverageTruncated, res.coverageReasonKind], [true, 'result-trim']);
    assert.doesNotMatch(buildDescription(res), /files read|not checked/);
  });
  it('the stored-result schema names both fields and refuses a wrong type', () => {
    const { validateScanResult } = require('../website/app/lib/scan-result-schema');
    const at = (extra) => validateScanResult({ status: 'complete', modules: [], coverageTruncated: true, ...extra });
    assert.equal(at({ coverageReason: 'x', coverageReasonKind: 'file-cap' }).ok, true);
    assert.equal(at({ coverageReason: null, coverageReasonKind: null }).ok, true);
    assert.equal(at({ coverageReasonKind: 7 }).ok, false);
    assert.equal(at({ coverageReason: {} }).ok, false);
    assert.equal(validateScanResult({ status: 'complete', modules: [{ name: 'a', status: 'skipped', skipReason: 7 }] }).ok, false);
  });
});

describe('scan/run answers the reason beside `truncated`', () => {
  const req = { headers: new Headers({ 'sec-fetch-site': 'same-origin' }), cookies: { get: () => undefined }, json: async () => ({ repoUrl: 'https://github.com/acme/app', tier: 'quick' }) };
  it('a truncated read has a reason; CONTROL: a complete one has none', async () => {
    engineMeta = {};
    loaded = { ...read(parsed(files(20))), truncated: true, truncatedBy: 'bytes' };
    const cut = await route(req);
    assert.equal(cut.body.coverage && cut.body.coverage.truncated, true, JSON.stringify(cut.body).slice(0, 300));
    assert.match(cut.body.coverage.reason, /size limit/);
    loaded = read(parsed(files(20)));
    const whole = await route(req);
    assert.deepEqual([whole.body.coverage.truncated, whole.body.coverage.reason], [false, null]);
  });
});


'use strict';

/**
 * AUDIT-4 root cause: the estate sweep enqueued a TREE ENTRY's sha.
 *
 * resolveBaseBranchSha read GET tree/<branch> and took `data.sha || tree[0].sha`.
 * The host's tree response has NO top-level `sha` (it is `{ tree, truncated,
 * totalCount }`), so the value was the first entry's object sha, a blob or a
 * tree. The host answers 404, by design, for a bare hex revision that is not a
 * commit reachable from a ref, so every worker read of tree/<that sha> was
 * "repository or ref not found". The same value was the base sha for branch
 * creation in the fix flow.
 *
 * The fake host here behaves like the real one: the commits listing
 * (merjax.com src/routes/api-v2.ts: GET /repos/:o/:r/commits?ref&limit answers
 * a JSON ARRAY of { sha, message, author, authorEmail, date, parentShas,
 * attribution }) is the only place a commit sha comes from, the tree response
 * has no `sha`, and a tree read by any object sha other than a reachable
 * commit is 404.
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

const ROOT = path.resolve(__dirname, '..');
const SRC_PATH = path.join(ROOT, 'website/app/lib/gluecron-client.ts');
const ts = require(path.join(ROOT, 'website/node_modules/typescript/lib/typescript.js'));

const TOKEN = 'glc_' + 'a'.repeat(64);
const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);

let hostCalls;
let hostWorld;

function fakeHost() {
  return {
    request(opts, cb) {
      const req = new EventEmitter();
      let timer;
      req.write = () => {};
      req.setTimeout = () => {};
      req.destroy = () => { clearTimeout(timer); };
      req.end = () => {
        hostCalls.push({ method: opts.method, path: opts.path, auth: (opts.headers || {}).Authorization || '' });
        const answer = hostWorld(opts.method, opts.path);
        if (answer === 'error') return process.nextTick(() => req.emit('error', new Error('connect ECONNREFUSED')));
        if (answer === 'timeout') return process.nextTick(() => req.emit('error', new Error('Request timeout')));
        const res = new EventEmitter();
        res.statusCode = answer.status;
        process.nextTick(() => {
          cb(res);
          res.emit('data', Buffer.from(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body || {})));
          res.emit('end');
        });
      };
      return req;
    },
  };
}

function loadClient() {
  const source = fs.readFileSync(SRC_PATH, 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: SRC_PATH,
  });
  const patched = outputText
    .replace('require("https")', 'global.__GT_MOCK_HTTPS__')
    .replace('require("http")', 'global.__GT_MOCK_HTTP__');
  global.__GT_MOCK_HTTPS__ = fakeHost();
  global.__GT_MOCK_HTTP__ = fakeHost();
  const mod = new Module(SRC_PATH, module);
  mod.filename = SRC_PATH;
  mod.paths = Module._nodeModulePaths(path.dirname(SRC_PATH));
  mod._compile(patched, SRC_PATH);
  return mod.exports;
}

const ENV_KEYS = ['GLUECRON_API_TOKEN', 'GLUECRON_BASE_URL', 'GITHUB_TOKEN', 'GATETEST_GITHUB_TOKEN'];
let savedEnv, savedFetch, savedErr, savedWarn, logged;

before(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  savedFetch = global.fetch; savedErr = console.error; savedWarn = console.warn;
});
after(() => {
  for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  global.fetch = savedFetch; console.error = savedErr; console.warn = savedWarn;
  delete global.__GT_MOCK_HTTPS__; delete global.__GT_MOCK_HTTP__;
});
beforeEach(() => {
  hostCalls = [];
  logged = [];
  process.env.GLUECRON_API_TOKEN = TOKEN;
  process.env.GLUECRON_BASE_URL = 'https://git.test';
  // the repo lives only on the git host: the public GitHub archive says 404
  global.fetch = async () => ({ ok: false, status: 404, headers: { get: () => null }, body: null, arrayBuffer: async () => new ArrayBuffer(0), json: async () => ({}), text: async () => '' });
  console.error = (...a) => logged.push(a.join(' '));
  console.warn = (...a) => logged.push(a.join(' '));
});


function everyString(result) {
  return JSON.stringify(result) + logged.join('\n');
}
async function failure(opts = {}, ref = SHA) {
  const { loadRepoFiles } = loadClient();
  try {
    await loadRepoFiles('acme', 'app', ref, TOKEN, { host: 'gluecron', maxBlobReads: 0, ...opts });
  } catch (err) { return err; }
  throw new Error('expected loadRepoFiles to throw');
}


const HEAD = 'c'.repeat(40);
const BLOB = 'b'.repeat(40);
const META = '/api/v2/repos/acme/app';
const TREE_BODY = { tree: [{ path: 'package.json', type: 'blob', sha: BLOB, size: 3 }, { path: 'src/a.js', type: 'blob', sha: 'd'.repeat(40), size: 3 }], truncated: false, totalCount: 2 };

function realHost({ commits } = {}) {
  return (m, p) => {
    const mm = /^\/api\/v2\/repos\/[^/]+\/[^/]+(\/.*)?$/.exec(p);
    if (!mm) return { status: 404, body: {} };
    const rest = mm[1] || '';
    if (rest === '') return { status: 200, body: { default_branch: 'main' } };
    if (rest === '/commits?ref=main&limit=1') return commits ? commits() : { status: 200, body: [{ sha: HEAD, message: 'm', author: 'a', authorEmail: 'a@x', date: 'd', parentShas: [], attribution: null }] };
    if (rest === '/tree/main?recursive=1' || rest === `/tree/${HEAD}?recursive=1`) return { status: 200, body: TREE_BODY };
    if (rest.startsWith('/tree/')) return { status: 404, body: { error: 'Not found' } };
    return { status: 404, body: {} };
  };
}

describe('the head sha is a commit, from the commits listing', () => {
  it('resolveBaseBranchSha returns the head COMMIT, never a tree entry sha', async () => {
    hostWorld = realHost();
    const { resolveBaseBranchSha } = loadClient();
    const r = await resolveBaseBranchSha('acme', 'app', '', TOKEN);
    assert.equal(r.sha, HEAD);
    assert.notEqual(r.sha, BLOB);
    assert.equal(r.defaultBranch, 'main');
  });

  it('the whole sweep path: enqueue sha, then the worker reads the tree by it: succeeds, no probe, no fallback', async () => {
    hostWorld = realHost();
    const { resolveBaseBranchSha, loadRepoFiles } = loadClient();
    const head = await resolveBaseBranchSha('acme', 'app', '', TOKEN);
    hostCalls.length = 0;
    const out = await loadRepoFiles('acme', 'app', head.sha, TOKEN, { host: 'gluecron', maxBlobReads: 0, branchRef: `refs/heads/${head.defaultBranch}` });
    assert.deepEqual(out.paths.sort(), ['package.json', 'src/a.js']);
    const paths = hostCalls.map((c) => c.path);
    assert.ok(!paths.includes(META), 'no metadata probe on the normal path');
    assert.ok(!paths.some((p) => p.includes('/tree/main')), 'no branch fallback on the normal path');
    assert.ok(!paths.some((p) => p.includes('/commits')));
  });

  it('control: reading the tree by the blob sha is 404 on this host (the old enqueue value)', async () => {
    hostWorld = realHost();
    const { loadRepoFiles } = loadClient();
    await assert.rejects(loadRepoFiles('acme', 'app', BLOB, TOKEN, { host: 'gluecron', maxBlobReads: 0 }), (e) => e.kind === 'tree_refused');
  });

  it('a commits listing that is unavailable, empty or not a commit gives sha null with the step and status, never a tree sha', async () => {
    const { resolveBaseBranchSha } = loadClient();
    for (const [commits, re] of [
      [() => ({ status: 404, body: {} }), /commits listing.*HTTP 404/],
      [() => ({ status: 500, body: {} }), /commits listing.*HTTP 500/],
      [() => ({ status: 200, body: [] }), /commits listing.*no commit/],
      [() => ({ status: 200, body: [{ sha: 'nothex' }] }), /commits listing.*not a commit sha/],
      [() => ({ status: 200, body: { sha: BLOB } }), /commits listing.*no commit/],
    ]) {
      hostWorld = realHost({ commits });
      const r = await resolveBaseBranchSha('acme', 'app', '', TOKEN);
      assert.equal(r.sha, null);
      assert.match(r.reason, re);
      assert.notEqual(r.sha, BLOB);
    }
  });

  it('the estate sweep route enqueues exactly the host head commit', async () => {
    hostWorld = realHost();
    const client = loadClient();
    const { loadTsRoute } = require('./helpers/load-ts-route');
    const rows = [];
    const route = loadTsRoute('app/api/estate/sweep/route.ts', {
      'next/server': { NextResponse: { json: (body, init) => ({ status: (init && init.status) || 200, body }) } },
      '@/app/lib/db': { getDb: () => () => {} },
      '@/app/lib/gluecron-client': { resolveBaseBranchSha: client.resolveBaseBranchSha },
      '@/app/lib/scan-worker': { isAuthorisedTick: () => true },
      '@/app/lib/scan-queue-store': { ensureScanQueueTable: async () => {}, enqueueScan: async (a) => { rows.push(a); return { duplicate: false, id: rows.length }; } },
    });
    const res = await route.POST({ headers: new Headers({ authorization: 'Bearer x' }) });
    assert.equal(res.status, 200);
    assert.ok(rows.length > 0, 'something was enqueued');
    for (const r of rows) { assert.equal(r.sha, HEAD); assert.equal(r.ref, 'refs/heads/main'); }
  });
});

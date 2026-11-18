'use strict';
/**
 * A Gluecron-hosted scan reads the repository through the git host's archive
 * endpoint (/{owner}/{repo}/archive/{ref}.tar.gz): ONE request for the tree
 * instead of one per file, because every GateTest request leaves one address
 * and shares one rate bucket on the host (measured 2026-11-14: 429 on tree,
 * base and commit status).
 *
 * Injected fetch for the archive, injected transport for the per-file path:
 * no network. Controls: the same load with the archive refused falls back to
 * per-file reads and names why; a GitHub-hosted load never touches the host;
 * the Gluecron token never reaches another origin.
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

const ROOT = path.resolve(__dirname, '..');
const SRC_PATH = path.join(ROOT, 'website/app/lib/gluecron-client.ts');
const ts = require(path.join(ROOT, 'website/node_modules/typescript/lib/typescript.js'));
const GLC = 'glc_' + 'a'.repeat(64);
const BASE = 'https://git.example.test';
const SLEEPS = [];
const deps = () => ({ sleep: async (ms) => { SLEEPS.push(ms); } });

// ── a real gzipped tar with the host's "{repo}-{short}/" wrapper ───────────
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
function archive(files, wrapper = 'r-3750914') {
  const parts = Object.entries(files).map(([n, body]) => tarEntry(`${wrapper}/${n}`, Buffer.from(body, 'utf8')));
  parts.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(parts));
}

function reply(status, { gz = null, headers = {} } = {}) {
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => h[k.toLowerCase()] ?? null },
    body: null,
    arrayBuffer: async () => (gz ? gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength) : new ArrayBuffer(0)),
  };
}

// The per-file path: tree + contents over the (mock) node transport.
function transport(calls) {
  return {
    request(opts, cb) {
      const req = new EventEmitter();
      req.write = () => {}; req.setTimeout = () => {}; req.destroy = () => {};
      req.end = () => setImmediate(() => {
        calls.push(opts.hostname + opts.path);
        const res = new EventEmitter();
        res.headers = {};
        let body = {};
        res.statusCode = 200;
        if (/\/tree\//.test(opts.path)) body = { tree: [{ path: 'a.js', type: 'blob' }, { path: 'b.js', type: 'blob' }] };
        else if (/\/contents\//.test(opts.path)) body = { content: Buffer.from('per-file').toString('base64'), encoding: 'base64' };
        cb(res);
        res.emit('data', Buffer.from(JSON.stringify(body)));
        res.emit('end');
      });
      return req;
    },
  };
}

function client(calls) {
  const { outputText } = ts.transpileModule(fs.readFileSync(SRC_PATH, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: SRC_PATH,
  });
  global.__GT_T__ = transport(calls);
  const patched = outputText.replace('require("https")', 'global.__GT_T__').replace('require("http")', 'global.__GT_T__');
  const mod = new Module(SRC_PATH, module);
  mod.filename = SRC_PATH;
  mod.paths = Module._nodeModulePaths(path.dirname(SRC_PATH));
  mod._compile(patched, SRC_PATH);
  return mod.exports;
}

let saved;
let archiveReqs; // { url, auth }
let nodeCalls;
let script; // array of responses (or fn) for the archive fetch
before(() => {
  saved = { fetch: global.fetch, warn: console.warn, env: { ...process.env } };
  console.warn = () => {};
});
after(() => {
  global.fetch = saved.fetch; console.warn = saved.warn;
  for (const k of ['GLUECRON_API_TOKEN', 'GLUECRON_BASE_URL', 'GITHUB_TOKEN', 'GATETEST_GITHUB_TOKEN']) {
    if (saved.env[k] === undefined) delete process.env[k]; else process.env[k] = saved.env[k];
  }
});
beforeEach(() => {
  SLEEPS.length = 0;
  archiveReqs = []; nodeCalls = [];
  script = [];
  process.env.GLUECRON_API_TOKEN = GLC;
  process.env.GLUECRON_BASE_URL = BASE;
  delete process.env.GITHUB_TOKEN; delete process.env.GATETEST_GITHUB_TOKEN;
  global.fetch = async (u, init = {}) => {
    archiveReqs.push({ url: String(u), auth: (init.headers || {}).Authorization || null });
    const next = script.length > 1 ? script.shift() : script[0];
    return typeof next === 'function' ? next(String(u)) : next;
  };
});

const SHA = '3750914' + 'c'.repeat(33);
const load = (c, o = {}) => c.loadRepoFiles('o', 'r', SHA, GLC, { host: 'gluecron', readDeps: deps(), ...o });

describe('Gluecron-hosted load reads the host archive', () => {
  it('one request to /{owner}/{repo}/archive/{sha}.tar.gz with the bearer; all files; zero per-file reads', async () => {
    script = [reply(200, { gz: archive({ 'a.js': 'A', 'src/b.js': 'B' }), headers: { 'X-Archive-Commit': SHA } })];
    const r = await load(client(nodeCalls));
    assert.deepEqual(archiveReqs, [{ url: `${BASE}/o/r/archive/${SHA}.tar.gz`, auth: `Bearer ${GLC}` }]);
    assert.equal(r.source, 'gluecron-archive');
    assert.deepEqual(r.fileContents.map((f) => f.path).sort(), ['a.js', 'src/b.js']);
    assert.equal(r.fileContents.find((f) => f.path === 'a.js').content, 'A');
    assert.deepEqual(nodeCalls, [], 'no per-file read, no tree, no ping');
    assert.ok(archiveReqs.every((q) => q.url.startsWith(BASE)), 'zero GitHub requests');
    assert.equal(r.warning, null);
  });

  it('429 with Retry-After then 200: honoured, retried, still no per-file reads', async () => {
    script = [reply(429, { headers: { 'Retry-After': '10' } }), reply(200, { gz: archive({ 'a.js': 'A' }) })];
    const r = await load(client(nodeCalls));
    assert.equal(r.source, 'gluecron-archive');
    assert.equal(archiveReqs.length, 2);
    assert.deepEqual(SLEEPS, [10000]);
    assert.deepEqual(nodeCalls, []);
  });

  it('503 twice then 200: retried, still no per-file reads', async () => {
    script = [reply(503, { headers: { 'Retry-After': '10' } }), reply(503, { headers: { 'Retry-After': '10' } }), reply(200, { gz: archive({ 'a.js': 'A' }) })];
    const r = await load(client(nodeCalls));
    assert.equal(r.source, 'gluecron-archive');
    assert.equal(archiveReqs.length, 3);
    assert.deepEqual(SLEEPS, [10000, 10000]);
    assert.deepEqual(nodeCalls, []);
  });

  it('archive 404 (older host): falls back to per-file reads and the warning names the archive failure', async () => {
    script = [reply(404)];
    const r = await load(client(nodeCalls));
    assert.equal(r.source, 'api');
    assert.ok(nodeCalls.some((u) => /\/tree\//.test(u)), 'per-file path ran');
    assert.match(r.warning, /Archive read unavailable \(git-host archive for o\/r@.* not found \(404\)/);
  });

  it('archive over the size cap: falls back and says so', async () => {
    script = [reply(200, { gz: archive({ 'a.js': 'A' }), headers: { 'Content-Length': String(600 * 1024 * 1024) } })];
    const r = await load(client(nodeCalls));
    assert.equal(r.source, 'api');
    assert.match(r.warning, /Archive read unavailable \(.*over the \d+-byte snapshot cap/);
    assert.ok(nodeCalls.length > 0);
  });

  it('control: a refusal that never clears (429 x6) falls back, naming the refusal', async () => {
    script = [reply(429, { headers: { 'Retry-After': '1' } })];
    const r = await load(client(nodeCalls));
    assert.equal(r.source, 'api');
    assert.match(r.warning, /Archive read unavailable \(.*HTTP 429/);
  });
});

describe('the archive fallback reason is a fact of the result (reaches the verdict)', () => {
  let errs;
  let savedErr;
  beforeEach(() => { errs = []; savedErr = console.error; console.error = (m) => errs.push(String(m)); });
  after(() => { if (savedErr) console.error = savedErr; });

  it('control: an archive that succeeds gives every file and no fallback reason', async () => {
    script = [reply(200, { gz: archive({ 'a.js': 'A', 'b.js': 'B' }) })];
    const r = await load(client(nodeCalls));
    assert.equal(r.source, 'gluecron-archive');
    assert.equal(r.fileContents.length, 2);
    assert.equal(r.archiveFallback ?? null, null);
    assert.ok(!errs.some((m) => /git-host-archive/.test(m)));
  });

  for (const [name, status] of [['401', 401], ['404', 404]]) {
    it(`archive ${name}: fallback carries status, elapsed time and reason, and is logged`, async () => {
      script = [reply(status)];
      const r = await load(client(nodeCalls));
      assert.equal(r.source, 'api');
      assert.equal(r.archiveFallback.status, status);
      assert.equal(typeof r.archiveFallback.elapsedMs, 'number');
      assert.match(r.archiveFallback.reason, /git-host archive for o\/r@/);
      assert.ok(errs.some((m) => new RegExp(`\\[git-host-archive\\] o/r fallback status=${status} elapsedMs=\\d+ reason=`).test(m)), errs.join('|'));
    });
  }

  it('oversize archive: the reason names the size cap', async () => {
    script = [reply(200, { gz: archive({ 'a.js': 'A' }), headers: { 'Content-Length': String(600 * 1024 * 1024) } })];
    const r = await load(client(nodeCalls));
    assert.match(r.archiveFallback.reason, /over the \d+-byte snapshot cap/);
  });
});

describe('the credential stays on the Gluecron host', () => {
  it('a redirect to another origin is followed without the Authorization header; same host keeps it', async () => {
    script = [
      reply(301, { headers: { Location: `${BASE}/Owner/Repo/archive/${SHA}.tar.gz` } }),
      reply(302, { headers: { Location: 'https://cdn.example.test/blob.tar.gz' } }),
      reply(200, { gz: archive({ 'a.js': 'A' }) }),
    ];
    const r = await load(client(nodeCalls));
    assert.equal(r.source, 'gluecron-archive');
    assert.equal(archiveReqs[0].auth, `Bearer ${GLC}`);
    assert.equal(archiveReqs[1].url, `${BASE}/Owner/Repo/archive/${SHA}.tar.gz`);
    assert.equal(archiveReqs[1].auth, `Bearer ${GLC}`, 'same-host canonical redirect keeps the credential');
    assert.equal(archiveReqs[2].url, 'https://cdn.example.test/blob.tar.gz');
    assert.equal(archiveReqs[2].auth, null, 'never forwarded to another origin');
  });

  it('GitHub-hosted load: zero requests to the Gluecron host, and the Gluecron token never reaches GitHub', async () => {
    script = [reply(200, { gz: archive({ 'a.js': 'GH' }) })];
    const r = await client(nodeCalls).loadRepoFiles('o', 'r', 'HEAD', GLC, { host: 'github', readDeps: deps() });
    assert.ok(archiveReqs.length >= 1);
    for (const q of archiveReqs) {
      assert.ok(!q.url.startsWith(BASE), `Gluecron host contacted: ${q.url}`);
      assert.ok(/^https:\/\/(codeload|api)\.github\.com\//.test(q.url), q.url);
      assert.equal(q.auth, null, 'no Gluecron credential to GitHub');
    }
    assert.deepEqual(nodeCalls, []);
    assert.notEqual(r.source, 'gluecron-archive');
  });
});

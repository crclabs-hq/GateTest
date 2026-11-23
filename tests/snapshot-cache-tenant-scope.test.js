'use strict';

/**
 * SEC-CACHE: the in-process archive snapshot cache must never serve a result
 * obtained with one credential to a caller holding a different one (or none).
 *
 * Defect (audit): the key was `owner/repo@ref#auth|anon#maxFiles`, so every
 * non-empty token shared the "#auth" slot, and for 120 s a second caller naming
 * the same private repo with ANY token was served the first caller's private
 * snapshot, with no access check by the host.
 *
 * Harness: the real client and the real repo-snapshot.js; only the transport
 * (global.fetch) is a stand-in git host. It returns the archive only for the
 * exact token that owns the repo and 401 for any other credential.
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

const ROOT = path.resolve(__dirname, '..');
const SRC_PATH = path.join(ROOT, 'website/app/lib/gluecron-client.ts');
const TS_COMPILER_PATH = path.join(ROOT, 'website/node_modules/typescript/lib/typescript.js');
if (!fs.existsSync(TS_COMPILER_PATH)) {
  throw new Error(`typescript compiler not found at ${TS_COMPILER_PATH} — install website/node_modules before running this file.`);
}
const ts = require(TS_COMPILER_PATH);
const scanError = require('../website/app/lib/scan-error.js');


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
function tarball(files) {
  const parts = Object.entries(files).map(([name, body]) => tarEntry(`repo-abc123/${name}`, Buffer.from(body, 'utf8')));
  parts.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(parts));
}
const GOOD_TARBALL = tarball({ 'package.json': '{"name":"x"}', 'src/index.js': 'module.exports = 1;\n' });

function archiveResponse(status, gz) {
  const buf = gz || Buffer.alloc(0);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    body: null,
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
  };
}
function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
}

/**
 * A GitHub stub that records every request. `world` says how each endpoint
 * answers; an endpoint is keyed on whether the request carried credentials.
 */

const SECRET = 'PRIVATE-A-CONTENT';
const privateTarball = tarball({ 'secret.txt': SECRET + '\n', 'package.json': '{"name":"private"}' });

/** A host where `owner` is the only credential that can read; anon reads 404 (or `anonStatus`). */
function makeHost({ owner, anonStatus = 404 }) {
  const requests = [];
  const stub = async function fetchStub(url, options = {}) {
    const u = String(url);
    const auth = (options.headers || {}).Authorization || '';
    requests.push({ url: u, auth });
    if (u.startsWith('https://codeload.github.com/')) return archiveResponse(anonStatus);
    if (u.includes('api.github.com') && u.includes('/tarball/')) {
      return auth === `Bearer ${owner}` ? archiveResponse(200, privateTarball) : archiveResponse(401);
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
  };
  stub.requests = requests;
  stub.apiReads = () => requests.filter((r) => r.url.includes('/tarball/')).length;
  return stub;
}

function fakeUnreachableTransport() {
  return {
    request() {
      const req = new EventEmitter();
      req.write = () => {};
      req.end = () => {};
      req.setTimeout = () => {};
      req.destroy = () => {};
      process.nextTick(() => req.emit('error', new Error('mock: transport unreachable in test')));
      return req;
    },
  };
}

function loadGluecronClient() {
  const source = fs.readFileSync(SRC_PATH, 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: SRC_PATH,
  });
  const patched = outputText
    .replace('require("https")', 'global.__GT_MOCK_HTTPS__')
    .replace('require("http")', 'global.__GT_MOCK_HTTP__');
  for (const marker of ['global.__GT_MOCK_HTTPS__', 'global.__GT_MOCK_HTTP__']) {
    assert.notStrictEqual(patched.indexOf(marker), -1, `${marker} not found to patch — source shape changed`);
  }
  global.__GT_MOCK_HTTPS__ = fakeUnreachableTransport();
  global.__GT_MOCK_HTTP__ = fakeUnreachableTransport();
  const mod = new Module(SRC_PATH, module);
  mod.filename = SRC_PATH;
  mod.paths = Module._nodeModulePaths(path.dirname(SRC_PATH));
  mod._compile(patched, SRC_PATH);
  return mod.exports;
}


const TOKEN_A = 'ghs_ownerAAAAAAAAAAAAAAAAAAAAAA';
const TOKEN_B = 'ghs_strangerBBBBBBBBBBBBBBBBBBB';
const BOX = 'ghp_boxwideSERVERtoken0000000';
const ENV_KEYS = ['GLUECRON_API_TOKEN', 'GITHUB_TOKEN', 'GATETEST_GITHUB_TOKEN', 'GLUECRON_BASE_URL'];
let savedEnv, savedFetch, logs, saved;

before(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  savedFetch = global.fetch;
  saved = { log: console.log, warn: console.warn, error: console.error, info: console.info };
});
after(() => {
  for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  global.fetch = savedFetch;
  Object.assign(console, saved);
  delete global.__GT_MOCK_HTTPS__;
  delete global.__GT_MOCK_HTTP__;
});
beforeEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
  logs = [];
  for (const m of ['log', 'warn', 'error', 'info']) console[m] = (...a) => logs.push(a.map(String).join(' '));
});
afterEach(() => { Object.assign(console, saved); });

const contentOf = (r) => r.fileContents.map((f) => f.content).join('\n');
const tryLoad = async (load, ...args) => { try { return await load(...args); } catch (e) { return e; } };

describe('SEC-CACHE: archive snapshot cache is bound to the credential that obtained it', () => {
  it('REPRODUCER: token B naming the same private repo is NOT served token A\'s snapshot', async () => {
    const host = makeHost({ owner: TOKEN_A });
    global.fetch = host;
    const { loadRepoFiles } = loadGluecronClient();
    const a = await loadRepoFiles('acme', 'private', 'main', TOKEN_A, { host: 'github', maxFiles: 10 });
    assert.match(contentOf(a), new RegExp(SECRET), 'positive control: the owner reads the private content');
    const b = await tryLoad(loadRepoFiles, 'acme', 'private', 'main', TOKEN_B, { host: 'github', maxFiles: 10 });
    const leaked = !(b instanceof Error) && contentOf(b).includes(SECRET);
    assert.strictEqual(leaked, false, 'caller B was served caller A\'s private snapshot');
    assert.ok(host.requests.some((r) => r.auth === `Bearer ${TOKEN_B}`), 'B\'s credential must have been checked by the host');
  });

  it('control: the same credential twice makes ONE host request (the cache still works)', async () => {
    const host = makeHost({ owner: TOKEN_A });
    global.fetch = host;
    const { loadRepoFiles } = loadGluecronClient();
    await loadRepoFiles('acme', 'private', 'main', TOKEN_A, { host: 'github', maxFiles: 10 });
    const again = await loadRepoFiles('acme', 'private', 'main', TOKEN_A, { host: 'github', maxFiles: 10 });
    assert.match(contentOf(again), new RegExp(SECRET));
    assert.strictEqual(host.apiReads(), 1);
  });

  it('a cached read hands each reader its own spool: one run releasing its files does not cut off the other', async () => {
    const { releaseSpoolsOf } = require('../website/app/lib/snapshot-spool.js');
    const host = makeHost({ owner: TOKEN_A });
    global.fetch = host;
    const { loadRepoFiles } = loadGluecronClient();
    const first = await loadRepoFiles('acme', 'private', 'main', TOKEN_A, { host: 'github', maxFiles: 10 });
    const second = await loadRepoFiles('acme', 'private', 'main', TOKEN_A, { host: 'github', maxFiles: 10 });
    assert.strictEqual(host.apiReads(), 1, 'positive control: the second read came from the cache');
    assert.strictEqual(releaseSpoolsOf(first.fileContents), 1, 'positive control: the first run owns a spool and releases it');
    assert.match(contentOf(second), new RegExp(SECRET), 'the second run still reads its text after the first run released');
    assert.strictEqual(releaseSpoolsOf(second.fileContents), 1);
    const third = await loadRepoFiles('acme', 'private', 'main', TOKEN_A, { host: 'github', maxFiles: 10 });
    assert.match(contentOf(third), new RegExp(SECRET), 'and the cache still answers after both runs released');
    releaseSpoolsOf(third.fileContents);
  });

  it('anonymous then credentialed, and credentialed then anonymous, do not cross', async () => {
    // public repo: anon works; private content only with the token
    const requests = [];
    global.fetch = async (url, options = {}) => {
      const u = String(url); const auth = (options.headers || {}).Authorization || '';
      requests.push({ u, auth });
      if (u.startsWith('https://codeload.github.com/')) return archiveResponse(200, tarball({ 'public.txt': 'PUBLIC\n' }));
      if (u.includes('/tarball/')) return auth === `Bearer ${TOKEN_A}` ? archiveResponse(200, privateTarball) : archiveResponse(401);
      return archiveResponse(404);
    };
    const { loadRepoFiles } = loadGluecronClient();
    const anon1 = await loadRepoFiles('acme', 'mixed', 'main', '', { host: 'github', maxFiles: 10 });
    assert.doesNotMatch(contentOf(anon1), new RegExp(SECRET));
    const auth1 = await loadRepoFiles('acme', 'mixed', 'main', TOKEN_A, { host: 'github', maxFiles: 10 });
    assert.match(contentOf(auth1), new RegExp(SECRET), 'credentialed read is not answered from the anonymous entry');
    const anon2 = await loadRepoFiles('acme', 'mixed', 'main', '', { host: 'github', maxFiles: 10 });
    assert.doesNotMatch(contentOf(anon2), new RegExp(SECRET), 'anonymous read is not answered from the credentialed entry');
    assert.match(contentOf(anon2), /PUBLIC/);
  });

  it('a scoped customer read is never served an entry cached under the server token (and vice versa)', async () => {
    process.env.GITHUB_TOKEN = BOX;
    // anon outage (500) so the box-wide token is actually tried; only BOX can read
    const host = makeHost({ owner: BOX, anonStatus: 500 });
    global.fetch = host;
    const client = loadGluecronClient();
    const server = await client.loadRepoFiles('acme', 'private', 'main', BOX, { host: 'github', maxFiles: 10 });
    assert.match(contentOf(server), new RegExp(SECRET), 'positive control: server token reads it');
    const cust = await tryLoad(() => client.withoutServerCredential('github', TOKEN_B, () =>
      client.loadRepoFiles('acme', 'private', 'main', TOKEN_B, { host: 'github', maxFiles: 10 })));
    assert.strictEqual(!(cust instanceof Error) && contentOf(cust).includes(SECRET), false, 'scoped customer read got the server-token entry');
    assert.ok(host.requests.some((r) => r.auth === `Bearer ${TOKEN_B}`), 'customer credential was checked by the host');
  });

  it('the cache is bounded in entries: the oldest repo is evicted, not retained forever', async () => {
    const host = makeHost({ owner: TOKEN_A });
    global.fetch = host;
    const { loadRepoFiles } = loadGluecronClient();
    for (let i = 0; i < 20; i++) await loadRepoFiles('acme', `r${i}`, 'main', TOKEN_A, { host: 'github', maxFiles: 10 });
    assert.strictEqual(host.apiReads(), 20);
    await loadRepoFiles('acme', 'r19', 'main', TOKEN_A, { host: 'github', maxFiles: 10 });
    assert.strictEqual(host.apiReads(), 20, 'newest is still cached');
    await loadRepoFiles('acme', 'r0', 'main', TOKEN_A, { host: 'github', maxFiles: 10 });
    assert.strictEqual(host.apiReads(), 21, 'oldest was evicted by the entry bound');
  });

  it('the cache is bounded in bytes: large snapshots evict older ones', async () => {
    const big = {};
    for (let i = 0; i < 12; i++) big[`f${i}.txt`] = String.fromCharCode(97 + (i % 26)).repeat(1024 * 1024 - 8);
    const bigTar = tarball(big);
    let reads = 0;
    global.fetch = async (url, options = {}) => {
      const u = String(url);
      if (u.includes('/tarball/')) { reads++; return archiveResponse(200, bigTar); }
      return archiveResponse(404);
    };
    const { loadRepoFiles } = loadGluecronClient();
    for (const n of ['a', 'b', 'c']) await loadRepoFiles('acme', n, 'main', TOKEN_A, { host: 'github', maxFiles: 50 });
    assert.strictEqual(reads, 3);
    await loadRepoFiles('acme', 'c', 'main', TOKEN_A, { host: 'github', maxFiles: 50 });
    assert.strictEqual(reads, 3, 'newest still cached');
    await loadRepoFiles('acme', 'a', 'main', TOKEN_A, { host: 'github', maxFiles: 50 });
    assert.strictEqual(reads, 4, '~36 MB resolved exceeds the 32 MB byte bound, so the oldest was evicted');
  });

  it('no token appears in any log line or error message', async () => {
    const host = makeHost({ owner: TOKEN_A });
    global.fetch = host;
    const { loadRepoFiles } = loadGluecronClient();
    await loadRepoFiles('acme', 'private', 'main', TOKEN_A, { host: 'github', maxFiles: 10 });
    const b = await tryLoad(loadRepoFiles, 'acme', 'private', 'main', TOKEN_B, { host: 'github', maxFiles: 10 });
    const text = logs.join('\n') + '\n' + (b instanceof Error ? b.message : '');
    for (const t of [TOKEN_A, TOKEN_B, BOX]) assert.strictEqual(text.includes(t), false, `a token leaked into logs/errors: ${t.slice(0, 8)}`);
  });
});

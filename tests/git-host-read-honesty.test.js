'use strict';

/**
 * AUDIT-4 (A): a failed git-host read keeps its real reason.
 *
 * Measured in production 2026-11-11/12: every hosted scan of a private repo
 * dead-lettered with "repository or ref not found (check the owner, name and
 * ref)", whatever the host had actually answered (401, 403, 404, 5xx, a
 * timeout, no tree): loadRepoFiles caught the git-host failure and replaced it
 * with RepoNotFoundError. Doctrine 1 and 6.
 *
 * Harness: the real gluecron-client.ts transpiled with the vendored
 * typescript; the anonymous GitHub archive answers 404 (the repo lives only on
 * the other host) through a fetch stub, and the git host is a fake https
 * transport so every status, a timeout and a network error can be produced.
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const { transpileFileCached } = require('./helpers/ts-transpile-cache');

const ROOT = path.resolve(__dirname, '..');
const SRC_PATH = path.join(ROOT, 'website/app/lib/gluecron-client.ts');
const ts = require(path.join(ROOT, 'website/node_modules/typescript/lib/typescript.js'));

const TOKEN = 'glc_' + 'a'.repeat(64);
const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);
const BLOB = (p, c) => ({ path: p, type: 'blob', sha: 'c'.repeat(40) });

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
  const outputText = transpileFileCached(ts, SRC_PATH, {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true,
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

const META = '/api/v2/repos/acme/app';
const treePath = (ref) => `${META}/tree/${ref}?recursive=1`;
const OK_TREE = { sha: SHA, tree: [BLOB('package.json'), BLOB('src/a.js')] };

function everyString(result) {
  return JSON.stringify(result) + logged.join('\n');
}
const NO_SLEEP = { sleep: async () => {} };
async function failure(opts = {}, ref = SHA) {
  const { loadRepoFiles } = loadClient();
  try {
    await loadRepoFiles('acme', 'app', ref, TOKEN, { host: 'gluecron', maxBlobReads: 0, readDeps: NO_SLEEP, ...opts });
  } catch (err) { return err; }
  throw new Error('expected loadRepoFiles to throw');
}

describe('a failed git-host read keeps its real reason', () => {
  it('metadata 200 + tree 401 on OUR token: server_credential_rejected, retryable, operator signal, never the customer\'s fault', async () => {
    hostWorld = (m, p) => (p === META ? { status: 200, body: { default_branch: 'main' } } : { status: 401, body: { error: 'bad token' } });
    const err = await failure();
    assert.strictEqual(err.code, 'git-host-read-failed');
    assert.strictEqual(err.kind, 'server_credential_rejected');
    assert.strictEqual(err.retryable, true);
    assert.strictEqual(err.httpStatus, 401);
    assert.match(err.message, /own access to the git host was refused.*on our side, not a problem with your repository or your credentials/i);
    assert.doesNotMatch(err.message, /rejected the credential supplied|ref not found/);
    assert.ok(logged.some((l) => /^\[operator-signal\] git-host-server-credential-rejected target=acme\/app status=401/.test(l)), 'the operator signal was raised');
    assert.ok(!everyString(err.message).includes(TOKEN), 'no token in any string');
    assert.ok(!logged.join('\n').includes(TOKEN));
  });

  it('CONTROL: the same 401 on the CUSTOMER credential (withoutServerCredential) is terminal credential_rejected, with no operator signal', async () => {
    hostWorld = (m, p) => (p === META ? { status: 200, body: { default_branch: 'main' } } : { status: 401, body: { error: 'bad token' } });
    const { loadRepoFiles, withoutServerCredential } = loadClient();
    const err = await withoutServerCredential('gluecron', TOKEN, () => loadRepoFiles('acme', 'app', SHA, TOKEN, { host: 'gluecron', maxBlobReads: 0 })).then(() => null, (e) => e);
    assert.ok(err, 'expected loadRepoFiles to throw');
    assert.strictEqual(err.kind, 'credential_rejected');
    assert.strictEqual(err.retryable, false);
    assert.match(err.message, /rejected the credential supplied for acme\/app \(HTTP 401\)/);
    assert.ok(!logged.some((l) => /operator-signal/.test(l)), 'a customer credential refusal is not an operator problem');
    assert.ok(!everyString(err.message).includes(TOKEN));
  });

  it('403 on our token is also server_credential_rejected', async () => {
    hostWorld = () => ({ status: 403, body: {} });
    const err = await failure();
    assert.strictEqual(err.kind, 'server_credential_rejected');
    assert.strictEqual(err.httpStatus, 403);
  });

  it('5xx: a host error, not the customer repository', async () => {
    hostWorld = () => ({ status: 502, body: {} });
    const err = await failure();
    assert.strictEqual(err.kind, 'host_error');
    assert.strictEqual(err.httpStatus, 502);
    assert.match(err.message, /HTTP 502/);
    assert.match(err.message, /not a problem with your repository/);
  });

  it('timeout and network error: unreachable', async () => {
    for (const mode of ['timeout', 'error']) {
      hostWorld = () => mode;
      const err = await failure();
      assert.strictEqual(err.kind, 'unreachable', mode);
      assert.match(err.message, /could not be reached/);
      assert.ok(!everyString(err.message).includes(TOKEN));
    }
  });

  it('200 with no tree: a host error, never an empty repository', async () => {
    hostWorld = () => ({ status: 200, body: { nothing: true } });
    const err = await failure();
    assert.strictEqual(err.kind, 'host_error');
    assert.match(err.message, /no tree/);
  });

  it('metadata 200 but the tree at a commit sha 404: "readable but the tree was refused or not found", names the ref kind', async () => {
    hostWorld = (m, p) => (p === META ? { status: 200, body: { default_branch: 'main' } } : { status: 404, body: {} });
    const err = await failure();
    assert.strictEqual(err.kind, 'tree_refused');
    assert.strictEqual(err.httpStatus, 404);
    assert.strictEqual(err.refKind, 'commit_sha');
    assert.match(err.message, /readable but the tree at commit sha a{40} was refused or not found \(HTTP 404\)/);
    const calls = hostCalls.map((c) => c.path);
    assert.ok(calls.includes(META), 'the metadata probe ran, on the failure path');
    const branchErr = await failure({}, 'main');
    assert.strictEqual(branchErr.refKind, 'branch');
    assert.match(branchErr.message, /tree at branch name main/);
  });

  it('metadata 404 too: the typed not-found, unchanged text', async () => {
    hostWorld = () => ({ status: 404, body: {} });
    const err = await failure();
    assert.strictEqual(err.code, 'repo-not-found');
    assert.strictEqual(err.message, 'repository or ref not found (check the owner, name and ref)');
  });

  it('metadata 401 after a tree 404 on our token: server_credential_rejected', async () => {
    hostWorld = (m, p) => (p === META ? { status: 401, body: {} } : { status: 404, body: {} });
    const err = await failure();
    assert.strictEqual(err.kind, 'server_credential_rejected');
    assert.strictEqual(err.httpStatus, 401);
  });
});

describe('the branch ref recovers a sha the host cannot serve, only for the same commit', () => {
  const world = (branchSha) => (m, p) => {
    if (p === META) return { status: 200, body: { default_branch: 'main' } };
    if (p === treePath(SHA)) return { status: 404, body: {} };
    if (p === `${META}/commits?ref=main&limit=1`) return { status: 200, body: [{ sha: branchSha }] };
    if (p === treePath('main')) return { status: 200, body: { tree: [BLOB('package.json'), BLOB('src/a.js')] } };
    return { status: 500, body: {} };
  };

  it('branch head equals the requested sha: the scan proceeds from the branch tree', async () => {
    hostWorld = world(SHA);
    const { loadRepoFiles } = loadClient();
    const out = await loadRepoFiles('acme', 'app', SHA, TOKEN, { host: 'gluecron', maxBlobReads: 0, branchRef: 'refs/heads/main' });
    assert.deepStrictEqual(out.paths.sort(), ['package.json', 'src/a.js']);
  });

  it('branch head differs: refused, never a different commit', async () => {
    hostWorld = world(OTHER_SHA);
    const { loadRepoFiles } = loadClient();
    await assert.rejects(loadRepoFiles('acme', 'app', SHA, TOKEN, { host: 'gluecron', maxBlobReads: 0, branchRef: 'refs/heads/main' }), (err) => {
      assert.strictEqual(err.kind, 'ref_moved');
      assert.match(err.message, new RegExp(`commit ${SHA} is no longer the head of main`));
      return true;
    });
  });

  it('control: without a branch ref the sha 404 is not retried', async () => {
    hostWorld = world(SHA);
    const err = await failure();
    assert.strictEqual(err.kind, 'tree_refused');
    assert.ok(!hostCalls.some((c) => c.path === treePath('main')));
  });

  it('control: a sha that reads fine never touches the branch', async () => {
    hostWorld = (m, p) => (p === treePath(SHA) ? { status: 200, body: OK_TREE } : { status: 200, body: {} });
    const { loadRepoFiles } = loadClient();
    const out = await loadRepoFiles('acme', 'app', SHA, TOKEN, { host: 'gluecron', maxBlobReads: 0, branchRef: 'refs/heads/main' });
    assert.strictEqual(out.paths.length, 2);
    assert.ok(!hostCalls.some((c) => c.path === treePath('main')));
  });

  it('a hostile branch name is not sent to the host', async () => {
    hostWorld = world(SHA);
    const { loadRepoFiles } = loadClient();
    await assert.rejects(loadRepoFiles('acme', 'app', SHA, TOKEN, { host: 'gluecron', maxBlobReads: 0, branchRef: 'refs/heads/../../x?y' }));
    assert.ok(!hostCalls.some((c) => c.path.includes('x?y')));
  });
});

describe('one structured log line, never the token', () => {
  it('names owner/repo, ref kind and each step status', async () => {
    hostWorld = (m, p) => (p === META ? { status: 200, body: {} } : { status: 404, body: {} });
    await failure();
    const line = logged.find((l) => l.includes('[git-host-read]'));
    assert.ok(line, `no structured line in: ${logged.join(' | ')}`);
    assert.match(line, /acme\/app/);
    assert.match(line, /refKind=commit_sha/);
    assert.match(line, /tree=404/);
    assert.match(line, /metadata=200/);
    assert.ok(!line.includes(TOKEN));
  });
});

describe('branchNameOf: only a plain branch name is sent to the host', () => {
  async function sentFor(branchRef) {
    hostWorld = (m, p) => (p === META ? { status: 200, body: {} } : { status: 404, body: {} });
    const { loadRepoFiles } = loadClient();
    await assert.rejects(loadRepoFiles('acme', 'app', SHA, TOKEN, { host: 'gluecron', maxBlobReads: 0, branchRef }));
    return hostCalls.map((c) => c.path).some((p) => p.includes('/commits?ref='));
  }
  it('a normal name (including a slash) is used; the commits listing is asked', async () => {
    assert.equal(await sentFor('refs/heads/release/1.2'), true);
  });
  it('a leading dash in ANY segment is refused (git option injection), nothing sent', async () => {
    for (const bad of ['refs/heads/-x', 'refs/heads/ok/-flag', 'refs/heads/--upload-pack=x']) assert.equal(await sentFor(bad), false, bad);
  });
  it('a name over 255 characters is refused; 255 is accepted', async () => {
    assert.equal(await sentFor('refs/heads/' + 'a'.repeat(256)), false);
    assert.equal(await sentFor('refs/heads/' + 'a'.repeat(255)), true);
  });
});

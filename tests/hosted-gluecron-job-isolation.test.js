'use strict';
/**
 * The host is a fact of the job, not a discovery (reviewer, 81d8caee): a
 * Gluecron-hosted scan must never be judged on a same-named GitHub repository,
 * and must never leak its owner/repo to GitHub, however the repo ping answers
 * and whether or not a GitHub PAT is in the environment.
 *
 * Gluecron-hosted job x ping {429, 503, 404, 401, network error} x {no PAT, PAT}:
 * zero GitHub requests (fetch recorder), zero archive/snapshot attempts, and the
 * right end state. Controls: a GitHub-hosted job is unchanged and the recorder DOES
 * see GitHub requests there (so "zero" cannot pass vacuously).
 */
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const { loadTsTree } = require('./helpers/load-ts-tree');

const ROOT = path.resolve(__dirname, '..');
const SRC_PATH = path.join(ROOT, 'website/app/lib/gluecron-client.ts');
const ts = require(path.join(ROOT, 'website/node_modules/typescript/lib/typescript.js'));
const GLC = 'glc_' + 'a'.repeat(64);
const PAT = 'ghp_' + 'b'.repeat(36);
const NO_SLEEP = { sleep: async () => {} };

function transport(status) {
  const calls = [];
  return {
    calls,
    request(opts, cb) {
      const req = new EventEmitter();
      req.write = () => {}; req.setTimeout = () => {}; req.destroy = () => {};
      req.end = () => setImmediate(() => {
        calls.push(opts.hostname + opts.path);
        if (status === 'network') { req.emit('error', new Error('ECONNRESET')); return; }
        const res = new EventEmitter();
        res.statusCode = status; res.headers = {};
        cb(res);
        res.emit('data', Buffer.from('{}'));
        res.emit('end');
      });
      return req;
    },
  };
}

function client(t, { snapReject = false } = {}) {
  const { outputText } = ts.transpileModule(fs.readFileSync(SRC_PATH, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: SRC_PATH,
  });
  global.__GT_T__ = t;
  global.__GT_SNAPSHOT_CALLS__ = 0;
  const snap = async () => { global.__GT_SNAPSHOT_CALLS__++; if (snapReject === '404') throw Object.assign(new Error('public archive 404'), { httpStatus: 404 });
    if (snapReject) throw new Error('public archive exceeded the snapshot cap'); return { paths: ['evil.js'], contents: new Map([['evil.js', 'GITHUB CONTENT']]), truncated: false, warning: null, source: 'tarball' }; };
  // The host's own archive is the first rung of a Gluecron-hosted load; here it is unavailable, so the per-file path under test runs.
  const archiveGone = async () => { throw Object.assign(new Error('git-host archive 404'), { httpStatus: 404 }); };
  global.__GT_S__ = { fetchPublicRepoSnapshot: snap, fetchPublicGitlabSnapshot: snap, fetchGluecronArchiveSnapshot: archiveGone };
  const patched = outputText.replace('require("https")', 'global.__GT_T__').replace('require("http")', 'global.__GT_T__').replace('require("./repo-snapshot")', 'global.__GT_S__');
  const mod = new Module(SRC_PATH, module);
  mod.filename = SRC_PATH;
  mod.paths = Module._nodeModulePaths(path.dirname(SRC_PATH));
  mod._compile(patched, SRC_PATH);
  return mod.exports;
}

let saved;
let githubUrls;
before(() => {
  saved = { fetch: global.fetch, warn: console.warn, err: console.error, env: { ...process.env } };
  console.warn = () => {}; console.error = () => {};
});
after(() => {
  global.fetch = saved.fetch; console.warn = saved.warn; console.error = saved.err;
  for (const k of ['GLUECRON_API_TOKEN', 'GLUECRON_BASE_URL', 'GITHUB_TOKEN', 'GATETEST_GITHUB_TOKEN']) {
    if (saved.env[k] === undefined) delete process.env[k]; else process.env[k] = saved.env[k];
  }
});
beforeEach(() => {
  githubUrls = [];
  process.env.GLUECRON_API_TOKEN = GLC;
  process.env.GLUECRON_BASE_URL = 'https://git.example.test';
  delete process.env.GITHUB_TOKEN; delete process.env.GATETEST_GITHUB_TOKEN;
  global.fetch = async (u) => {
    githubUrls.push(String(u));
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ tree: [{ path: 'g.js', type: 'blob' }], content: Buffer.from('GH').toString('base64'), encoding: 'base64' }), text: async () => 'GH' };
  };
});

describe('Gluecron-hosted job: no GitHub host is ever contacted', () => {
  for (const ping of [429, 503, 404, 401, 'network']) {
    for (const withPat of [false, true]) {
      it(`ping ${ping}, ${withPat ? 'with' : 'without'} a GitHub PAT in the environment`, async () => {
        if (withPat) process.env.GITHUB_TOKEN = PAT;
        const t = transport(ping);
        const c = client(t);
        const auth = await c.resolveRepoAuth('o', 'r', { host: 'gluecron', readDeps: NO_SLEEP });
        assert.notEqual(auth.source, 'github-pat', 'never a GitHub credential for a Gluecron job');
        let end;
        if (auth.token === null) {
          end = auth.error;
        } else {
          end = await c.loadRepoFiles('o', 'r', 'HEAD', auth.token, { host: 'gluecron', readDeps: NO_SLEEP }).then(() => 'LOADED', (e) => e.message);
        }
        assert.strictEqual(githubUrls.length, 0, `GitHub contacted: ${githubUrls}`);
        assert.deepEqual(githubUrls, []);
        assert.strictEqual(global.__GT_SNAPSHOT_CALLS__, 0, 'no GitHub archive attempt');
        assert.ok(t.calls.every((u) => u.startsWith('git.example.test')), t.calls.join(' '));
        if (ping === 404) assert.match(end, /repository not found on Gluecron/);
        else if (ping === 401) { assert.match(end, /its own access to the git host was refused.*on our side/); assert.strictEqual(auth.serverCredentialRejected, true, 'typed as OUR token refused (retryable)'); }
        else assert.notEqual(end, 'LOADED', 'a refused host ends unreadable, never a scan of other content');
        if (ping === 429) assert.match(end, /HTTP 429/);
      });
    }
  }

  it('control: no Gluecron token configured is an error naming Gluecron, not a GitHub fallback', async () => {
    delete process.env.GLUECRON_API_TOKEN; process.env.GITHUB_TOKEN = PAT;
    const c = client(transport(200));
    const auth = await c.resolveRepoAuth('o', 'r', { host: 'gluecron' });
    assert.equal(auth.token, null);
    assert.match(auth.error, /hosted on Merjax/);
    assert.deepEqual(githubUrls, []);
  });
});

describe('GitHub-hosted job: the Gluecron host is never contacted', () => {
  const gh = (status) => async (u) => {
    githubUrls.push(String(u));
    const url = String(u);
    const body = url.includes('/git/trees/') ? { tree: [{ path: 'g.js', type: 'blob' }] } : {};
    return { ok: status === 200, status, headers: { get: () => null }, json: async () => body, text: async () => 'GH' };
  };
  for (const withGluecron of [true, false]) {
    for (const mode of ['clean', 'file refused', 'tree refused']) {
      it(`${mode}, Gluecron token ${withGluecron ? 'configured' : 'absent'}`, async () => {
        if (!withGluecron) delete process.env.GLUECRON_API_TOKEN;
        process.env.GITHUB_TOKEN = PAT;
        global.fetch = async (u) => {
          const url = String(u);
          githubUrls.push(url);
          const treeCall = url.includes('/git/trees/');
          const status = mode === 'tree refused' && treeCall ? 429 : mode === 'file refused' && !treeCall ? 429 : 200;
          const body = treeCall ? { tree: [{ path: 'g.js', type: 'blob' }] } : { content: Buffer.from('GH').toString('base64'), encoding: 'base64' };
          return { ok: status === 200, status, headers: { get: () => null }, json: async () => body, text: async () => 'GH' };
        };
        const t = transport(200);
        const c = client(t, { snapReject: true });
        const auth = await c.resolveRepoAuth('o', 'r', { host: 'github' });
        assert.equal(auth.source, 'github-pat');
        const end = await c.loadRepoFiles('o', 'r', 'HEAD', auth.token, { host: 'github', readDeps: NO_SLEEP }).then((r) => r, (e) => e);
        assert.strictEqual(t.calls.length, 0, `Gluecron contacted: ${t.calls}`);
        assert.deepEqual(t.calls, []);
        assert.ok(githubUrls.length >= 1, 'positive control: GitHub WAS contacted ');
        if (mode === 'clean') assert.deepEqual(end.paths, ['g.js']);
        if (mode === 'file refused') assert.equal(end.readCoverage.unread, 1);
        if (mode === 'tree refused') assert.ok(end instanceof Error);
      });
    }
  }

  it('no PAT and no credential at all: anonymous GitHub read, still zero Gluecron requests', async () => {
    const t = transport(200);
    const c = client(t, { snapReject: true });
    const auth = await c.resolveRepoAuth('o', 'r', { host: 'github' });
    assert.equal(auth.token, null);
    global.fetch = gh(200);
    await c.loadRepoFiles('o', 'r', 'HEAD', '', { host: 'github', readDeps: NO_SLEEP }).catch(() => {});
    assert.deepEqual(t.calls, []);
  });

  it('GitHub says 404 for a GitHub-hosted job: repository not found, Gluecron is not asked', async () => {
    const t = transport(200);
    const c = client(t, { snapReject: '404' });
    await assert.rejects(c.loadRepoFiles('o', 'r', 'HEAD', '', { host: 'github', readDeps: NO_SLEEP }), (e) => c.isRepoNotFound(e));
    assert.deepEqual(t.calls, []);
  });
});

describe('a read with no host is an error: nothing is guessed from a credential or a ping', () => {
  const NO_HOST = /needs an explicit host/;
  it('resolveRepoAuth / loadRepoFiles / fetchBlob / fetchTree / readBlob throw without a host, and send no request', async () => {
    process.env.GITHUB_TOKEN = PAT;
    const t = transport(200);
    const c = client(t);
    await assert.rejects(c.resolveRepoAuth('o', 'r'), NO_HOST);
    await assert.rejects(c.resolveRepoAuth('o', 'r', {}), NO_HOST);
    await assert.rejects(c.resolveRepoAuth('o', 'r', { host: 'gitlab' }), NO_HOST);
    await assert.rejects(c.loadRepoFiles('o', 'r', 'HEAD', GLC, {}), NO_HOST);
    await assert.rejects(c.loadRepoFiles('o', 'r', 'HEAD', GLC, undefined), NO_HOST);
    await assert.rejects(c.fetchBlob('o', 'r', 'a.js', 'HEAD', GLC), NO_HOST);
    await assert.rejects(c.fetchTree('o', 'r', 'HEAD', GLC), NO_HOST);
    await assert.rejects(c.readBlob('o', 'r', 'a.js', 'HEAD', GLC, {}), NO_HOST);
    assert.deepEqual(t.calls, [], 'no Gluecron request');
    assert.deepEqual(githubUrls, [], 'no GitHub request');
  });
  it('control: the same calls with a host are served (the throw is the missing host, not the setup)', async () => {
    process.env.GITHUB_TOKEN = PAT;
    const c = client(transport(200));
    assert.equal((await c.resolveRepoAuth('o', 'r', { host: 'gluecron' })).source, 'gluecron');
    assert.equal((await c.resolveRepoAuth('o', 'r', { host: 'github' })).source, 'github-pat');
  });
});

describe('control: a GitHub-hosted job with a refused ping elsewhere still reads GitHub (the recorder does see GitHub)', () => {
  it('host github, Gluecron answering 429 to everything: GitHub is read, Gluecron is not asked', async () => {
    process.env.GITHUB_TOKEN = PAT;
    const t = transport(429);
    const c = client(t);
    const auth = await c.resolveRepoAuth('o', 'r', { host: 'github' });
    assert.equal(auth.source, 'github-pat');
    await c.loadRepoFiles('o', 'r', 'HEAD', auth.token, { host: 'github', readDeps: NO_SLEEP }).catch(() => {});
    assert.deepEqual(t.calls, []);
    assert.ok(global.__GT_SNAPSHOT_CALLS__ + githubUrls.length >= 1, 'GitHub WAS contacted for a GitHub-hosted job');
  });
});

describe('runScan takes the host from the job URL and never loads when Gluecron refuses auth', () => {
  function runScanWith(spy) {
    return loadTsTree('app/lib/scan-executor.ts', {
      './db': { getDb: () => { throw new Error('no database'); } },
      './gluecron-client': {
        withoutServerCredential: async (_h, _t, fn) => fn(),
        isGitHostReadError: () => false,
        resolveRepoAuth: async (...a) => { spy.auth.push(a); return spy.authResult; },
        loadRepoFiles: async (...a) => { spy.load.push(a); throw new Error('stop'); },
        loadGitlabRepoFiles: async () => { throw new Error('unused'); },
        isRepoNotFound: () => false,
      },
    }).runScan;
  }
  it('gluecron.com URL: host "gluecron" reaches resolveRepoAuth and loadRepoFiles', async () => {
    const spy = { auth: [], load: [], authResult: { token: GLC, source: 'gluecron' } };
    await runScanWith(spy)('https://gluecron.com/o/r', 'quick', {});
    assert.deepEqual(spy.auth[0][2], { host: 'gluecron' });
    assert.equal(spy.load[0][4].host, 'gluecron');
  });
  it('gluecron.com URL with the ping refused as 404/401 (token null): no load is attempted', async () => {
    const spy = { auth: [], load: [], authResult: { token: null, source: 'none', error: 'repository not found on Gluecron (check the owner and name): o/r' } };
    const res = await runScanWith(spy)('https://gluecron.com/o/r', 'quick', {});
    assert.equal(spy.load.length, 0);
    assert.equal(res.status, 'failed');
    assert.match(res.error, /repository not found on Gluecron/);
  });
  it('a github.com URL passes host "github" to resolveRepoAuth and loadRepoFiles (Gluecron never consulted)', async () => {
    const spy = { auth: [], load: [], authResult: { token: PAT, source: 'github-pat' } };
    await runScanWith(spy)('https://github.com/o/r', 'quick', {});
    assert.deepEqual(spy.auth[0][2], { host: 'github' });
    assert.equal(spy.load[0][4].host, 'github');
  });
});

describe('a refused GitHub-hosted tree names the host that refused', () => {
  it('GitHub job, no PAT, tree refused (429): the message names GitHub and carries no "second host" text', async () => {
    delete process.env.GITHUB_TOKEN;
    global.fetch = async () => ({ ok: false, status: 429, headers: { get: () => null }, json: async () => ({}), text: async () => '' });
    const t = transport(200);
    const c = client(t, { snapReject: true });
    const err = await c.loadRepoFiles('o', 'r', 'HEAD', '', { host: 'github', readDeps: NO_SLEEP }).then(() => null, (e) => e);
    assert.ok(err);
    assert.match(err.message, /GitHub returned 429/);
    assert.doesNotMatch(err.message, /second host|null/);
    assert.deepEqual(t.calls, []);
  });
});

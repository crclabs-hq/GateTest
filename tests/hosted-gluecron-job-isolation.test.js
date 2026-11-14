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

function client(t) {
  const { outputText } = ts.transpileModule(fs.readFileSync(SRC_PATH, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: SRC_PATH,
  });
  global.__GT_T__ = t;
  global.__GT_SNAPSHOT_CALLS__ = 0;
  const snap = async () => { global.__GT_SNAPSHOT_CALLS__++; return { paths: ['evil.js'], contents: new Map([['evil.js', 'GITHUB CONTENT']]), truncated: false, warning: null, source: 'tarball' }; };
  global.__GT_S__ = { fetchPublicRepoSnapshot: snap, fetchPublicGitlabSnapshot: snap };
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
        else if (ping === 401) assert.match(end, /Gluecron rejected GateTest's credential \(HTTP 401\)/);
        else assert.notEqual(end, 'LOADED', 'a refused host ends unreadable, never a scan of other content');
        if (ping === 429) assert.match(end, /git host returned HTTP 429/);
      });
    }
  }

  it('control: no Gluecron token configured is an error naming Gluecron, not a GitHub fallback', async () => {
    delete process.env.GLUECRON_API_TOKEN; process.env.GITHUB_TOKEN = PAT;
    const c = client(transport(200));
    const auth = await c.resolveRepoAuth('o', 'r', { host: 'gluecron' });
    assert.equal(auth.token, null);
    assert.match(auth.error, /hosted on Gluecron/);
    assert.deepEqual(githubUrls, []);
  });
});

describe('controls: a GitHub-hosted job is unchanged, and the recorder does see GitHub', () => {
  it('ping 429 with a PAT falls to the PAT and reads GitHub (recorder positive control)', async () => {
    process.env.GITHUB_TOKEN = PAT;
    const c = client(transport(429));
    const auth = await c.resolveRepoAuth('o', 'r');
    assert.equal(auth.source, 'github-pat');
    await c.loadRepoFiles('o', 'r', 'HEAD', auth.token, { host: 'github', readDeps: NO_SLEEP }).catch(() => {});
    assert.ok(global.__GT_SNAPSHOT_CALLS__ + githubUrls.length >= 1, 'GitHub WAS contacted for a GitHub-hosted job');
  });
});

describe('runScan takes the host from the job URL and never loads when Gluecron refuses auth', () => {
  function runScanWith(spy) {
    return loadTsTree('app/lib/scan-executor.ts', {
      './db': { getDb: () => { throw new Error('no database'); } },
      './gluecron-client': {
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
  it('control: a github.com URL keeps the old resolution (no host option) and passes host "github"', async () => {
    const spy = { auth: [], load: [], authResult: { token: PAT, source: 'github-pat' } };
    await runScanWith(spy)('https://github.com/o/r', 'quick', {});
    assert.deepEqual(spy.auth[0][2], {});
    assert.equal(spy.load[0][4].host, 'github');
  });
});

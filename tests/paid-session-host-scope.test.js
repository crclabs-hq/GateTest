'use strict';

/**
 * "No server credential" mode of the git-host client (gluecron-client.ts
 * withoutServerCredential): a paid run on behalf of a customer never reads through the
 * operator's own git-host token, on any rung. Real functions, fake network: a loopback
 * stand-in for the git host (records every Authorization header) and a stubbed global fetch;
 * https.request (the archive) is blocked. The server token is set in the environment throughout.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { installTsRequire } = require('./helpers/route-harness');

const SERVER_TOKEN = 'glc_SERVER_OPERATOR_TOKEN_MUST_NOT_LEAVE';
const CUSTOMER_GH = `ghp_${'c'.repeat(36)}`;
const CUSTOMER_GLC = `glc_${'u'.repeat(30)}`;

let server; let hostSeen; let ghSeen; let realFetch; let realRequest; let g;

beforeEach(async () => {
  installTsRequire();
  hostSeen = []; ghSeen = [];
  server = http.createServer((q, r) => {
    hostSeen.push({ url: q.url, auth: q.headers.authorization || null });
    r.setHeader('content-type', 'application/json');
    r.end(/tree/.test(q.url) ? JSON.stringify({ tree: [{ path: 'README.md', type: 'blob' }] }) : JSON.stringify({ content: Buffer.from('operator-only file').toString('base64'), encoding: 'base64', default_branch: 'main' }));
  });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  process.env.GLUECRON_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.GLUECRON_API_TOKEN = SERVER_TOKEN;
  delete process.env.GITHUB_TOKEN; delete process.env.GATETEST_GITHUB_TOKEN;
  realFetch = global.fetch; realRequest = https.request;
  global.fetch = async (u, o = {}) => {
    const url = String(u);
    if (url.startsWith('http://127.0.0.1')) return realFetch(u, o);
    const auth = (o.headers && (o.headers.Authorization || o.headers.authorization)) || null;
    ghSeen.push({ url, auth });
    if (global.__ghTree && /api\.github\.com\/repos\/[^/]+\/[^/]+\/git\/trees/.test(url)) return new Response(JSON.stringify({ tree: [{ path: 'src/a.js', type: 'blob' }] }), { status: 200 });
    return new Response('{}', { status: 404 });
  };
  https.request = () => { throw new Error('archive blocked in this test'); };
  g = require(path.join(__dirname, '..', 'website', 'app', 'lib', 'gluecron-client.ts'));
});
afterEach(async () => {
  global.fetch = realFetch; https.request = realRequest; delete global.__ghTree;
  await new Promise((res) => server.close(res));
  delete process.env.GLUECRON_BASE_URL; delete process.env.GLUECRON_API_TOKEN;
});

const load = (token, host = 'github') => g.loadRepoFiles('ccantynz', 'private-op-repo', 'HEAD', token, { maxFiles: 10, host });

describe('a github target read with no server credential', () => {
  it('anonymous: a repository that exists only on the git host is not read, and no request reaches that host', async () => {
    await assert.rejects(() => g.withoutServerCredential('github', '', () => load('')));
    assert.deepEqual(hostSeen, [], 'the git-host API was never called');
    assert.deepEqual(ghSeen.filter((r) => r.auth), [], 'no GitHub request carried a credential');
  });

  it('with a customer GitHub token: the same, and the customer token only ever goes to GitHub', async () => {
    await assert.rejects(() => g.withoutServerCredential('github', CUSTOMER_GH, () => load(CUSTOMER_GH)));
    assert.deepEqual(hostSeen, []);
    assert.ok(ghSeen.every((r) => !r.auth || r.auth.includes(CUSTOMER_GH)));
    assert.ok(!JSON.stringify([hostSeen, ghSeen]).includes(SERVER_TOKEN));
  });

  it('resolveBaseBranchSha and the single-blob read are scoped the same way', async () => {
    const out = await g.withoutServerCredential('github', CUSTOMER_GH, () => g.resolveBaseBranchSha('ccantynz', 'private-op-repo', '', CUSTOMER_GH));
    assert.equal(out.sha, null);
    assert.equal(await g.withoutServerCredential('github', '', () => g.fetchBlob('ccantynz', 'private-op-repo', 'README.md', 'HEAD', '')), '');
    assert.deepEqual(hostSeen, []);
  });

  it('QUIET: a public repository still reads anonymously (no Authorization anywhere)', async () => {
    global.__ghTree = true;
    const paths = await g.withoutServerCredential('github', '', () => g.fetchTree('o', 'public-repo', 'HEAD', ''));
    assert.deepEqual(paths, ['src/a.js']);
    assert.deepEqual(hostSeen, []);
    assert.deepEqual(ghSeen.filter((r) => r.auth), []);
  });
});

describe('a gluecron target read with no server credential', () => {
  it('uses the supplied Gluecron credential, never the env token', async () => {
    const r = await g.withoutServerCredential('gluecron', CUSTOMER_GLC, () => load(CUSTOMER_GLC, 'gluecron'));
    assert.equal(r.fileContents[0].content, 'operator-only file');
    assert.ok(hostSeen.length > 0);
    assert.ok(hostSeen.every((h) => h.auth === `Bearer ${CUSTOMER_GLC}`), JSON.stringify(hostSeen));
  });

  it('with no Gluecron credential the host is not asked and nothing falls back to GitHub', async () => {
    await assert.rejects(() => g.withoutServerCredential('gluecron', '', () => load('', 'gluecron')));
    assert.deepEqual(hostSeen, []);
    assert.deepEqual(ghSeen, [], 'a repository on the other host is never read from GitHub');
  });
});

describe('CONTROL: the operator path keeps today\'s behaviour', () => {
  it('no scope: the server token reads the repository from the git host', async () => {
    const r = await load('', 'gluecron');
    assert.equal(r.fileContents[0].content, 'operator-only file');
    assert.ok(hostSeen.length > 0 && hostSeen.every((h) => h.auth === `Bearer ${SERVER_TOKEN}`), JSON.stringify(hostSeen));
  });
});

describe('the no-credential message blames the right party', () => {
  it('under the scope a git-host target with no usable credential says the access this scan has cannot read it (not "our configuration")', async () => {
    await assert.rejects(() => g.withoutServerCredential('gluecron', '', () => g.fetchTree('o', 'r', 'HEAD', '')), (e) => /not readable with the access this scan has/.test(e.message) && !/our configuration/.test(e.message));
  });
  it('CONTROL: unscoped, with no credential configured, keeps today\'s text', async () => {
    delete process.env.GLUECRON_API_TOKEN;
    await assert.rejects(() => g.fetchTree('o', 'r', 'HEAD', CUSTOMER_GLC, { host: 'gluecron' }), (e) => /no git-host credential configured/.test(e.message) && /our configuration/.test(e.message));
  });
});

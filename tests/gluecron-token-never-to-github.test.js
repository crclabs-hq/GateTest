'use strict';

/**
 * A credential is bound to its host: the Gluecron token never reaches GitHub.
 *
 * Independent review, 2026-10-28: `resolveRepoAuth` returns GLUECRON_API_TOKEN
 * when the Gluecron repo ping answers 200; `loadRepoFiles` tried that token
 * first on the GitHub archive; `fetchPublicRepoSnapshot` put it in
 * `Authorization: Bearer` on a request to api.github.com. Every scan of a
 * repository that also exists on Gluecron disclosed our Gluecron credential to
 * a third party.
 *
 * The contract, with injected transports and no network, recording every
 * request's host, path and headers:
 *   - with resolveRepoAuth returning the Gluecron token, NO request to a
 *     github.com host carries Authorization, and the Gluecron tree/contents
 *     reads still carry it to the Gluecron host (the positive control);
 *   - a GitHub token still reaches api.github.com, on the archive and on the
 *     write helpers (the control pair);
 *   - a Gluecron-hosted repository still loads;
 *   - the one function that builds the header refuses lookalike hosts and a
 *     protocol-relative path that would move the Gluecron call to another host.
 *
 * Harness: the subject is TypeScript; transpile it with the vendored
 * `typescript` (like tests/gluecron-client-archive-not-found.test.js), keep the
 * REAL repo-snapshot.js and host-credential.js, swap only the two transports.
 */

const { describe, it, before, after } = require('node:test');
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
const snapshot = require('../website/app/lib/repo-snapshot.js');

const GLC_SECRET = 'glc_' + 'a1'.repeat(32);
const GH_BOX = 'ghp_boxwidegithubtoken';
const GH_INSTALL = 'ghs_installationtoken';
// A Gluecron token that does NOT carry the glc_ prefix: only the configured value identifies it.
const GLC_UNPREFIXED = 'plain-gluecron-secret-without-prefix';

// ── fixtures ────────────────────────────────────────────────────────────────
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

/** Records every fetch (GitHub side). `world.archive(url, auth)` answers the archive requests. */
function makeGithubFetch(world = {}) {
  const requests = [];
  const gluecronRequests = [];
  const stub = async function fetchStub(url, options = {}) {
    const u = String(url);
    const auth = (options.headers || {}).Authorization || '';
    // A Gluecron-hosted load first asks the host's own archive endpoint through
    // fetch. That is a Gluecron request (it may carry the Gluecron credential),
    // not a GitHub one: it is recorded apart so `requests` stays GitHub-only.
    // The git host answers on both exact names (renamed Gluecron -> Merjax; merjax.com is the default origin).
    if (['merjax.com', 'gluecron.com'].includes(new URL(u).hostname)) {
      gluecronRequests.push({ url: u, auth });
      return archiveResponse(404);
    }
    requests.push({ url: u, auth, method: options.method || 'GET' });
    if (u.startsWith('https://codeload.github.com/') || u.includes('/tarball/')) {
      return (world.archive || (() => archiveResponse(404)))(u, auth);
    }
    if (u.includes('/git/refs') || u.includes('/pulls') || u.includes('/contents/')) return jsonResponse(201, {});
    return jsonResponse(404, { message: 'Not Found' });
  };
  stub.requests = requests;
  stub.gluecronRequests = gluecronRequests;
  return stub;
}

/**
 * A Gluecron host that records every request and serves one repository
 * ("acme/hosted": a repo tree with one file) the way the real wire contract does.
 */
function makeGluecronTransport() {
  const requests = [];
  const FILE = Buffer.from('module.exports = "from gluecron";\n').toString('base64');
  const transport = {
    requests,
    request(opts, cb) {
      const req = new EventEmitter();
      req.setTimeout = () => {};
      req.destroy = () => {};
      req.write = () => {};
      req.end = () => {
        requests.push({ hostname: opts.hostname, path: opts.path, method: opts.method, auth: (opts.headers || {}).Authorization || '' });
        let status = 404;
        let body = { error: 'not found' };
        if (/^\/api\/v2\/repos\/acme\/hosted$/.test(opts.path)) { status = 200; body = { defaultBranch: 'main' }; }
        else if (/\/repos\/acme\/hosted\/tree\//.test(opts.path)) { status = 200; body = { sha: 'tip', tree: [{ path: 'src/hosted.js', type: 'blob' }] }; }
        else if (/\/repos\/acme\/hosted\/contents\/src\/hosted\.js/.test(opts.path)) { status = 200; body = { content: FILE, encoding: 'base64' }; }
        const res = new EventEmitter();
        res.statusCode = status;
        process.nextTick(() => {
          cb(res);
          res.emit('data', Buffer.from(JSON.stringify(body)));
          res.emit('end');
        });
      };
      return req;
    },
  };
  return transport;
}

function loadGluecronClient(gluecron) {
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
  global.__GT_MOCK_HTTPS__ = gluecron;
  global.__GT_MOCK_HTTP__ = gluecron;
  const mod = new Module(SRC_PATH, module);
  mod.filename = SRC_PATH;
  mod.paths = Module._nodeModulePaths(path.dirname(SRC_PATH));
  mod._compile(patched, SRC_PATH);
  return mod.exports;
}

const HOST_ENV_KEYS = ['GLUECRON_API_TOKEN', 'GITHUB_TOKEN', 'GATETEST_GITHUB_TOKEN', 'GLUECRON_BASE_URL'];
let savedEnv, savedFetch, savedWarn, savedError;

before(() => {
  savedEnv = {};
  for (const key of HOST_ENV_KEYS) { savedEnv[key] = process.env[key]; delete process.env[key]; }
  savedFetch = global.fetch;
  savedWarn = console.warn;
  savedError = console.error;
  console.warn = () => {};
  console.error = () => {};
});
after(() => {
  for (const key of HOST_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key];
  }
  global.fetch = savedFetch;
  console.warn = savedWarn;
  console.error = savedError;
  delete global.__GT_MOCK_HTTPS__;
  delete global.__GT_MOCK_HTTP__;
});

function env(vars) {
  for (const k of HOST_ENV_KEYS) delete process.env[k];
  Object.assign(process.env, vars);
}

const githubRequestsWithAuth = (stub) => stub.requests.filter((r) => r.auth);
const leaksSecret = (requests, secret) => requests.filter((r) => JSON.stringify(r).includes(secret));

// ── the reviewed defect, end to end ─────────────────────────────────────────
describe('the Gluecron token never reaches a github.com host', () => {
  for (const [label, secret] of [['a glc_ PAT', GLC_SECRET], ['a configured token with no glc_ prefix', GLC_UNPREFIXED]]) {
    it(`resolveRepoAuth → loadRepoFiles: no GitHub request carries Authorization, ${label}; the Gluecron reads still do`, async () => {
      env({ GLUECRON_API_TOKEN: secret });
      const gluecron = makeGluecronTransport();
      const gh = makeGithubFetch({ archive: () => archiveResponse(404) }); // the repo is on Gluecron, not GitHub
      global.fetch = gh;
      const client = loadGluecronClient(gluecron);

      const auth = await client.resolveRepoAuth('acme', 'hosted', { host: 'gluecron' });
      assert.strictEqual(auth.source, 'gluecron', 'the precondition of the leak: resolveRepoAuth hands back the Gluecron token');
      assert.strictEqual(auth.token, secret);

      const result = await client.loadRepoFiles('acme', 'hosted', 'HEAD', auth.token, { maxFiles: 10, host: 'gluecron' });

      // A Gluecron-hosted repository is read from Gluecron alone: no request to
      // any GitHub host at all (a same-named public repo could supply the
      // content, and owner/repo would leak). The positive control for "Gluecron
      // still gets the credential" is the block below.
      assert.strictEqual(gh.requests.length, 0, `GitHub must not be asked: ${JSON.stringify(gh.requests)}`);
      assert.deepStrictEqual(gh.requests.map((r) => r.url), []);
      const archiveAsked = gh.gluecronRequests.map((r) => `${r.url} ${r.auth}`);
      assert.deepStrictEqual(archiveAsked, [`https://merjax.com/acme/hosted/archive/HEAD.tar.gz Bearer ${secret}`], 'the host archive is asked first, with the Gluecron credential');

      // The Gluecron host still gets it, on the ping, the tree and the blob.
      const glcReads = gluecron.requests.filter((r) => /\/(tree|contents)\//.test(r.path));
      assert.ok(glcReads.length >= 2, `tree and contents were read from Gluecron: ${JSON.stringify(gluecron.requests)}`);
      for (const r of gluecron.requests) {
        assert.strictEqual(r.hostname, 'merjax.com');
        assert.strictEqual(r.auth, `Bearer ${secret}`, `${r.path} must carry the Gluecron credential`);
      }

      // A Gluecron-hosted repository still loads.
      assert.strictEqual(result.source, 'api');
      assert.deepStrictEqual(result.paths, ['src/hosted.js']);
      assert.deepStrictEqual(result.fileContents, [{ path: 'src/hosted.js', content: 'module.exports = "from gluecron";\n' }]);
    });
  }

  it('a repository that exists on BOTH hosts loads from the anonymous archive, and GitHub still never sees the Gluecron token', async () => {
    env({ GLUECRON_API_TOKEN: GLC_SECRET });
    const gh = makeGithubFetch({ archive: () => archiveResponse(200, GOOD_TARBALL) });
    global.fetch = gh;
    const client = loadGluecronClient(makeGluecronTransport());
    // A GitHub-hosted job (the URL says github.com): unchanged, GitHub first.
    const result = await client.loadRepoFiles('acme', 'both', 'HEAD', GLC_SECRET, { maxFiles: 10, host: 'github' });
    assert.strictEqual(result.source, 'archive-anonymous');
    assert.strictEqual(result.fileContents.length, 2);
    assert.strictEqual(gh.requests.length, 1, 'one anonymous archive download, not an authenticated one and a repeat');
    assert.ok(gh.requests[0].url.startsWith('https://codeload.github.com/'));
    assert.deepStrictEqual(githubRequestsWithAuth(gh), []);
  });

  it('the same repository on a Gluecron-hosted job loads from Gluecron and GitHub is never asked', async () => {
    env({ GLUECRON_API_TOKEN: GLC_SECRET });
    const gh = makeGithubFetch({ archive: () => archiveResponse(200, GOOD_TARBALL) });
    global.fetch = gh;
    const client = loadGluecronClient(makeGluecronTransport());
    const result = await client.loadRepoFiles('acme', 'hosted', 'HEAD', GLC_SECRET, { maxFiles: 10, host: 'gluecron' });
    assert.strictEqual(result.source, 'api');
    assert.strictEqual(gh.requests.length, 0);
    assert.deepStrictEqual(gh.requests.map((r) => r.url), []);
  });

  it('fetchTree / fetchBlob with a Gluecron token and no Gluecron env token send nothing to GitHub with it', async () => {
    env({});
    const gh = makeGithubFetch();
    global.fetch = gh;
    const client = loadGluecronClient(makeGluecronTransport());
    await client.fetchTree('acme', 'x', 'main', GLC_SECRET, { host: 'gluecron' }).catch(() => {});
    await client.fetchBlob('acme', 'x', 'a.js', 'main', GLC_SECRET, 'gluecron').catch(() => {});
    assert.deepStrictEqual(leaksSecret(gh.requests, GLC_SECRET), []);
    assert.deepStrictEqual(githubRequestsWithAuth(gh), []);
  });

  it('write helpers: a Gluecron token creates the branch on Gluecron only; GitHub sees no request', async () => {
    env({ GLUECRON_API_TOKEN: GLC_SECRET });
    const gluecron = makeGluecronTransport();
    const gh = makeGithubFetch();
    global.fetch = gh;
    const client = loadGluecronClient(gluecron);
    await client.createBranch('acme', 'hosted', 'fix/x', 'abc', GLC_SECRET);
    await client.upsertFile('acme', 'hosted', 'a.txt', 'hi', 'msg', 'fix/x', null, GLC_SECRET);
    await client.openPullRequest('acme', 'hosted', 't', 'b', 'fix/x', 'main', GLC_SECRET);
    assert.deepStrictEqual(gh.requests, [], 'nothing about a Gluecron-credentialed write goes to GitHub');
    assert.strictEqual(gluecron.requests.length, 3);
    assert.ok(gluecron.requests.every((r) => r.auth === `Bearer ${GLC_SECRET}`));
  });
});

// ── the control pair: a GitHub token still reaches GitHub ───────────────────
describe('control pair: a GitHub credential still reaches GitHub', () => {
  it('a GitHub installation token still reads a private repo through the credentialed API archive', async () => {
    env({});
    const gh = makeGithubFetch({
      archive: (url, auth) => (url.includes('api.github.com') && auth === `Bearer ${GH_INSTALL}` ? archiveResponse(200, GOOD_TARBALL) : archiveResponse(404)),
    });
    global.fetch = gh;
    const client = loadGluecronClient(makeGluecronTransport());
    const result = await client.loadRepoFiles('acme', 'private', 'HEAD', GH_INSTALL, { maxFiles: 10, host: 'github' });
    assert.strictEqual(result.source, 'archive');
    assert.deepStrictEqual(gh.requests.map((r) => [new URL(r.url).hostname, r.auth]), [['api.github.com', `Bearer ${GH_INSTALL}`]]);
  });

  it('with Gluecron configured, a GitHub PAT still goes to api.github.com (and only there)', async () => {
    env({ GLUECRON_API_TOKEN: GLC_SECRET });
    const gluecron = makeGluecronTransport();
    const gh = makeGithubFetch({ archive: () => archiveResponse(401) });
    global.fetch = gh;
    const client = loadGluecronClient(gluecron);
    const res = await client.createBranch('acme', 'repo', 'fix/x', 'abc', GH_BOX);
    assert.strictEqual(res.status, 201);
    assert.deepStrictEqual(gh.requests.map((r) => [new URL(r.url).hostname, r.auth]), [['api.github.com', `Bearer ${GH_BOX}`]]);
    assert.deepStrictEqual(leaksSecret(gluecron.requests, GH_BOX), [], 'and the GitHub PAT is not sent to Gluecron');
  });

  it('fetchPublicRepoSnapshot: a GitHub token selects the API archive and carries Bearer; the Gluecron token selects codeload and carries nothing', async () => {
    const seen = [];
    const fetchImpl = async (url, options) => { seen.push({ url, auth: (options.headers || {}).Authorization || '' }); return archiveResponse(200, GOOD_TARBALL); };
    env({ GLUECRON_API_TOKEN: GLC_SECRET });
    await snapshot.fetchPublicRepoSnapshot('acme', 'r', 'HEAD', { fetchImpl, token: GH_BOX });
    await snapshot.fetchPublicRepoSnapshot('acme', 'r', 'HEAD', { fetchImpl, token: GLC_SECRET });
    await snapshot.fetchPublicRepoSnapshot('acme', 'r', 'HEAD', { fetchImpl, token: '' });
    assert.deepStrictEqual(seen, [
      { url: 'https://api.github.com/repos/acme/r/tarball/HEAD', auth: `Bearer ${GH_BOX}` },
      { url: 'https://codeload.github.com/acme/r/tar.gz/HEAD', auth: '' },
      { url: 'https://codeload.github.com/acme/r/tar.gz/HEAD', auth: '' },
    ]);
    assert.strictEqual(snapshot.tarballUrl('acme', 'r', 'HEAD', GLC_SECRET), 'https://codeload.github.com/acme/r/tar.gz/HEAD');
  });
});

// ── the single place that attaches the header ───────────────────────────────
describe('host-credential: the one function that builds an Authorization header', () => {
  const hc = require('../website/app/lib/host-credential.js');
  before(() => env({ GLUECRON_API_TOKEN: GLC_UNPREFIXED, GITHUB_TOKEN: GH_BOX }));

  it('GitHub hosts take a GitHub token and refuse a Gluecron one', () => {
    for (const host of ['api.github.com', 'codeload.github.com', 'github.com']) {
      assert.deepStrictEqual(hc.bearerHeaderFor(`https://${host}/x`, GH_BOX), { Authorization: `Bearer ${GH_BOX}` }, host);
      assert.deepStrictEqual(hc.bearerHeaderFor(`https://${host}/x`, GH_INSTALL), { Authorization: `Bearer ${GH_INSTALL}` }, host);
      for (const secret of [GLC_SECRET, GLC_UNPREFIXED]) assert.deepStrictEqual(hc.bearerHeaderFor(`https://${host}/x`, secret), {}, `${host} must not get ${secret.slice(0, 4)}…`);
    }
  });

  it('the Gluecron host takes a Gluecron token and refuses a GitHub one', () => {
    assert.deepStrictEqual(hc.bearerHeaderFor('https://gluecron.com/api/v2/repos/a/b', GLC_SECRET), { Authorization: `Bearer ${GLC_SECRET}` });
    assert.deepStrictEqual(hc.bearerHeaderFor('https://gluecron.com/api/v2/repos/a/b', GLC_UNPREFIXED), { Authorization: `Bearer ${GLC_UNPREFIXED}` });
    assert.deepStrictEqual(hc.bearerHeaderFor('https://gluecron.com/api/v2/repos/a/b', GH_BOX), {});
    assert.deepStrictEqual(hc.bearerHeaderFor('https://gluecron.com/api/v2/repos/a/b', 'ghs_x'), {});
  });

  it('GLUECRON_BASE_URL moves the Gluecron host, and the old host stops qualifying', () => {
    process.env.GLUECRON_BASE_URL = 'https://git.example.test';
    assert.deepStrictEqual(hc.bearerHeaderFor('https://git.example.test/api', GLC_SECRET), { Authorization: `Bearer ${GLC_SECRET}` });
    assert.deepStrictEqual(hc.bearerHeaderFor('https://gluecron.com/api', GLC_SECRET), {});
    delete process.env.GLUECRON_BASE_URL;
  });

  it('segments, not substrings: lookalike and unknown hosts, junk URLs and empty tokens get nothing', () => {
    for (const url of [
      'https://api.github.com.evil.example/x', 'https://evilgithub.com/x', 'https://github.com.evil.example/', 'https://raw.githubusercontent.com/x',
      'https://gluecron.com.evil.example/', 'https://example.com/', 'not a url', '',
    ]) {
      for (const t of [GH_BOX, GLC_SECRET, GH_INSTALL]) assert.deepStrictEqual(hc.bearerHeaderFor(url, t), {}, `${url} must get no credential`);
    }
    assert.deepStrictEqual(hc.bearerHeaderFor('https://api.github.com/', ''), {});
    assert.strictEqual(hc.githubCredential(GLC_SECRET), '');
    assert.strictEqual(hc.githubCredential(GH_BOX), GH_BOX);
  });

  it('gluecronApi: a protocol-relative path that moves the call to another host carries no credential (control: the normal path does)', async () => {
    env({ GLUECRON_API_TOKEN: GLC_SECRET });
    const gluecron = makeGluecronTransport();
    const client = loadGluecronClient(gluecron);
    await client.gluecronApi('GET', '//evil.example/steal');
    await client.gluecronApi('GET', '/api/v2/repos/acme/hosted');
    const [moved, normal] = gluecron.requests;
    assert.strictEqual(moved.hostname, 'evil.example');
    assert.strictEqual(moved.auth, '', 'the credential is withheld from another origin');
    assert.strictEqual(normal.hostname, 'merjax.com');
    assert.strictEqual(normal.auth, `Bearer ${GLC_SECRET}`);
  });
});

// ── the rule must not regress to a hand-attached header ─────────────────────
describe('no GitHub-bound request builds its own Authorization header', () => {
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  for (const rel of ['website/app/lib/gluecron-client.ts', 'website/app/lib/repo-snapshot.js', 'website/app/lib/github-tree-walker.js', 'website/app/lib/github-app.ts']) {
    it(`${rel} attaches Authorization only through host-credential`, () => {
      const code = read(rel).split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
      assert.doesNotMatch(code, /Authorization\s*[:=]\s*`Bearer/, `${rel} builds a Bearer header by hand: use bearerHeaderFor`);
      assert.doesNotMatch(code, /\.Authorization\s*=\s*`Bearer/, `${rel} assigns a Bearer header by hand: use bearerHeaderFor`);
      assert.match(code, /host-credential/, `${rel} must import the host-bound helper`);
    });
  }
});

describe('credentialMayGoTo is strict on the Gluecron side and on scheme (review of d3893a29)', () => {
  const { credentialMayGoTo } = require('../website/app/lib/host-credential');
  // A token that looks like neither kind: 40 hex characters, no prefix, not the configured env value.
  const neither = 'ab'.repeat(20);
  it('a token that is not positively Gluecron never goes to the Gluecron host', () => {
    assert.equal(credentialMayGoTo('https://gluecron.com/api/v1/repos/a/b', neither), false);
  });
  it('control: a glc_ token still goes to the Gluecron host over https', () => {
    assert.equal(credentialMayGoTo('https://gluecron.com/api/v1/repos/a/b', 'glc_' + 'x'.repeat(20)), true);
  });
  it('a GitHub credential is never sent over plain http', () => {
    assert.equal(credentialMayGoTo('http://api.github.com/repos/a/b', 'ghp_' + 'x'.repeat(20)), false);
  });
  it('control: the same credential goes to GitHub over https', () => {
    assert.equal(credentialMayGoTo('https://api.github.com/repos/a/b', 'ghp_' + 'x'.repeat(20)), true);
  });
  it('a Gluecron token is never sent over http to an https-configured Gluecron', () => {
    assert.equal(credentialMayGoTo('http://gluecron.com/api/v1/repos/a/b', 'glc_' + 'x'.repeat(20)), false);
  });
});

// ── credential scope of the renamed host (review of 29c57239) ───────────────
// The scope is the exact configured hostname, plus the other of the two exact
// names merjax.com / gluecron.com when the configured host is one of them. Never
// a subdomain, never a suffix. The PORT is not part of the scope today
// (credentialMayGoTo compares URL.hostname, pre-existing); the last test pins
// that so a later change to it is deliberate.
describe('credentialMayGoTo — exact host twins, never subdomains', () => {
  const { credentialMayGoTo } = require('../website/app/lib/host-credential');
  const PAT = 'glc_' + 'x'.repeat(20);
  const KEYS = ['MERJAX_BASE_URL', 'GLUECRON_BASE_URL'];
  const saved = {};
  before(() => { for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; } });
  after(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });
  const configure = (base) => { for (const k of KEYS) delete process.env[k]; if (base) process.env.MERJAX_BASE_URL = base; };

  for (const configured of [undefined, 'https://merjax.com', 'https://gluecron.com']) {
    it(`configured ${configured || '(default)'}: both exact names get the token over https`, () => {
      configure(configured);
      assert.equal(credentialMayGoTo('https://merjax.com/api/v2/user', PAT), true);
      assert.equal(credentialMayGoTo('https://gluecron.com/api/v2/user', PAT), true);
    });
    it(`configured ${configured || '(default)'}: no token for a subdomain, a lookalike, userinfo tricks, http or GitHub`, () => {
      configure(configured);
      for (const url of [
        'https://foo.merjax.com/x', 'https://www.gluecron.com/x', 'https://api.merjax.com/x',
        'https://merjax.com.evil.io/x', 'https://evilmerjax.com/x', 'https://merjax.com@evil.io/x',
        'http://merjax.com/x', 'https://api.github.com/x',
      ]) {
        assert.equal(credentialMayGoTo(url, PAT), false, url);
      }
    });
  }

  it('a configured third host: it gets the token, neither merjax.com nor gluecron.com does', () => {
    configure('https://git.example.com');
    assert.equal(credentialMayGoTo('https://git.example.com/x', PAT), true);
    assert.equal(credentialMayGoTo('https://merjax.com/x', PAT), false);
    assert.equal(credentialMayGoTo('https://gluecron.com/x', PAT), false);
  });

  it('pins today: the port is not part of the scope (merjax.com:8443 still qualifies)', () => {
    configure('https://merjax.com');
    assert.equal(credentialMayGoTo('https://merjax.com:8443/x', PAT), true);
  });
});

'use strict';

/**
 * GT-F.67 (ROADMAP KI 112): a typo'd repository name must read "repository not
 * found", never "GateTest's git-host credential was rejected".
 *
 * Found 2026-10-03 walking gatetest.io end to end: a free scan of a NONEXISTENT
 * public repo answered "our credential was rejected (401 Bad credentials)",
 * because when the anonymous archive said 404 the loader fell through to the
 * box's dead GITHUB_TOKEN and reported ITS 401 as the cause.
 *
 * The contract, with an injected fetch and no network:
 *   - the anonymous archive's 404 is final: a typed RepoNotFoundError, and no
 *     request of the whole load carries an Authorization header;
 *   - the control pair: an existing public repo downloads as before;
 *   - the box-wide token is still the fallback when the anonymous archive failed
 *     for a REASON OTHER THAN 404 (an outage), so only a 404 short-circuits;
 *   - a caller-supplied (installation) token that GitHub refuses keeps an honest
 *     auth error: a 401/403 is never relabelled "not found".
 *
 * Harness: the subject is TypeScript; transpile it with the vendored
 * `typescript` like tests/repo-load-anonymous-fallback.test.js, but keep the
 * REAL repo-snapshot.js so the 404 reaches the loader the way it does in
 * production (status on the thrown error), and swap only the two transports.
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
const scanError = require('../website/app/lib/scan-error.js');

// ── fixtures ────────────────────────────────────────────────────────────────
// No test waits on a real retry backoff (host-read.js): the sleep is injected.
const NO_SLEEP = { sleep: async () => {} };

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
function makeGithub(world) {
  const requests = [];
  const stub = async function fetchStub(url, options = {}) {
    const u = String(url);
    const auth = (options.headers || {}).Authorization || '';
    requests.push({ url: u, auth, accept: (options.headers || {}).Accept || '' });
    if (u.startsWith('https://codeload.github.com/')) return world.anonArchive();
    if (u.includes('api.github.com') && u.includes('/tarball/')) return world.authArchive(auth, (options.headers || {}).Accept || '');
    if (u.includes('/git/trees/')) return auth ? world.authTree() : world.anonTree();
    return jsonResponse(404, { message: 'Not Found' });
  };
  stub.requests = requests;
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

const BOX_TOKEN = 'ghp_deadboxtoken';
const INSTALL_TOKEN = 'ghs_installationtoken';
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

function boxEnv() { process.env.GITHUB_TOKEN = BOX_TOKEN; }
function noEnv() { for (const k of HOST_ENV_KEYS) delete process.env[k]; }

const deadBoxWorld = (anonArchive) => ({
  anonArchive,
  authArchive: () => archiveResponse(401),
  authTree: () => jsonResponse(401, { message: 'Bad credentials' }),
  anonTree: () => jsonResponse(404, { message: 'Not Found' }),
});

describe('GT-F.67: a typo\'d repository is "not found", never "our credential was rejected"', () => {
  for (const [label, token, env] of [
    ['with the box-wide GITHUB_TOKEN (dead on the box)', BOX_TOKEN, boxEnv],
    ['with no token at all', '', noEnv],
  ]) {
    it(`anonymous archive 404 → RepoNotFoundError and no request carries an Authorization header, ${label}`, async () => {
      env();
      const stub = makeGithub(deadBoxWorld(() => archiveResponse(404)));
      global.fetch = stub;
      const { loadRepoFiles, isRepoNotFound } = loadGluecronClient();
      await assert.rejects(loadRepoFiles('acme', 'typo-repo', 'HEAD', token, { host: 'github', maxFiles: 10, readDeps: NO_SLEEP }), (err) => {
        assert.ok(isRepoNotFound(err), `expected the typed not-found, got: ${err && err.message}`);
        assert.strictEqual(err.httpStatus, 404);
        assert.strictEqual(err.message, 'repository not found (check the owner and name)');
        assert.doesNotMatch(err.message, /credential|rejected|401|configuration/i);
        return true;
      });
      assert.ok(stub.requests.length >= 1, 'the probe must have asked GitHub (positive control for the assertion below)');
      assert.deepStrictEqual(stub.requests.filter((r) => r.auth), [], `a request carried an Authorization header: ${JSON.stringify(stub.requests)}`);
      assert.ok(stub.requests.every((r) => r.url.startsWith('https://codeload.github.com/')), `only the public archive is asked: ${stub.requests.map((r) => r.url).join(' ')}`);
    });
  }

  it('a non-HEAD ref says "repository or ref", because a wrong ref is also a 404', async () => {
    boxEnv();
    global.fetch = makeGithub(deadBoxWorld(() => archiveResponse(404)));
    const { loadRepoFiles } = loadGluecronClient();
    await assert.rejects(loadRepoFiles('acme', 'app', 'no-such-branch', BOX_TOKEN, { host: 'github', maxFiles: 10, readDeps: NO_SLEEP }), /repository or ref not found \(check the owner, name and ref\)/);
  });

  it('a GitHub-hosted job with Gluecron configured: GitHub\'s 404 is "not found"; Gluecron is NOT asked (the host is stated, never guessed). A Gluecron-hosted job that cannot reach Gluecron is "unreachable", not "not found": tests/git-host-read-honesty.test.js', async () => {
    boxEnv();
    process.env.GLUECRON_API_TOKEN = 'glc_token';
    const stub = makeGithub(deadBoxWorld(() => archiveResponse(404)));
    global.fetch = stub;
    const { loadRepoFiles, isRepoNotFound } = loadGluecronClient();
    await assert.rejects(loadRepoFiles('acme', 'typo-repo', 'HEAD', BOX_TOKEN, { host: 'github', maxFiles: 10, readDeps: NO_SLEEP }), (err) => isRepoNotFound(err));
    assert.deepStrictEqual(stub.requests.filter((r) => r.auth), [], 'GitHub never sees a credential after its own 404');
  });
});

describe('control pair: the same load of an EXISTING public repository is unchanged', () => {
  it('downloads the anonymous archive and sends no credential, box-wide token configured', async () => {
    boxEnv();
    const stub = makeGithub(deadBoxWorld(() => archiveResponse(200, GOOD_TARBALL)));
    global.fetch = stub;
    const { loadRepoFiles } = loadGluecronClient();
    const result = await loadRepoFiles('acme', 'real-repo', 'HEAD', BOX_TOKEN, { host: 'github', maxFiles: 10, readDeps: NO_SLEEP });
    assert.strictEqual(result.source, 'archive-anonymous');
    assert.deepStrictEqual(result.paths.sort(), ['package.json', 'src/index.js']);
    assert.deepStrictEqual(result.fileContents.map((f) => f.path).sort(), ['package.json', 'src/index.js']);
    assert.deepStrictEqual(stub.requests.filter((r) => r.auth), []);
  });

  it('downloads with no token at all', async () => {
    noEnv();
    global.fetch = makeGithub(deadBoxWorld(() => archiveResponse(200, GOOD_TARBALL)));
    const { loadRepoFiles } = loadGluecronClient();
    const result = await loadRepoFiles('acme', 'real-repo', 'HEAD', '', { host: 'github', maxFiles: 10, readDeps: NO_SLEEP });
    assert.strictEqual(result.source, 'archive-anonymous');
    assert.strictEqual(result.fileContents.length, 2);
  });

  it('a private repo with a live installation token still loads through the credentialed archive', async () => {
    noEnv();
    const stub = makeGithub({
      anonArchive: () => archiveResponse(404),
      authArchive: (auth) => (auth === `Bearer ${INSTALL_TOKEN}` ? archiveResponse(200, GOOD_TARBALL) : archiveResponse(401)),
      authTree: () => jsonResponse(401, {}),
      anonTree: () => jsonResponse(404, {}),
    });
    global.fetch = stub;
    const { loadRepoFiles } = loadGluecronClient();
    const result = await loadRepoFiles('acme', 'private-repo', 'HEAD', INSTALL_TOKEN, { host: 'github', maxFiles: 10, readDeps: NO_SLEEP });
    assert.strictEqual(result.source, 'archive');
    assert.strictEqual(result.fileContents.length, 2);
  });
});

describe('control pair: only a 404 short-circuits; every other failure keeps its honest cause', () => {
  it('an installation token GitHub refuses (401) stays an auth error, not "not found", even when the public archive says 404', async () => {
    noEnv();
    global.fetch = makeGithub({
      anonArchive: () => archiveResponse(404),
      authArchive: () => archiveResponse(401),
      authTree: () => jsonResponse(401, { message: 'Bad credentials' }),
      anonTree: () => jsonResponse(404, { message: 'Not Found' }),
    });
    const { loadRepoFiles, isRepoNotFound } = loadGluecronClient();
    await assert.rejects(loadRepoFiles('acme', 'private-repo', 'HEAD', INSTALL_TOKEN, { host: 'github', maxFiles: 10, readDeps: NO_SLEEP }), (err) => {
      assert.ok(!isRepoNotFound(err), 'a refused credential must not be relabelled "not found"');
      assert.match(err.message, /credential was rejected/);
      assert.match(err.message, /401/);
      return true;
    });
  });

  it('a 403 from the authenticated archive is also an honest auth error', async () => {
    noEnv();
    global.fetch = makeGithub({
      anonArchive: () => archiveResponse(404),
      authArchive: () => archiveResponse(403),
      authTree: () => jsonResponse(403, { message: 'Forbidden' }),
      anonTree: () => jsonResponse(404, {}),
    });
    const { loadRepoFiles, isRepoNotFound } = loadGluecronClient();
    await assert.rejects(loadRepoFiles('acme', 'private-repo', 'HEAD', INSTALL_TOKEN, { host: 'github', maxFiles: 10, readDeps: NO_SLEEP }), (err) => {
      assert.ok(!isRepoNotFound(err));
      assert.match(err.message, /403/);
      return true;
    });
  });

  it('an installation token that cannot see the repo (404 both ways) is "not found"', async () => {
    noEnv();
    global.fetch = makeGithub({
      anonArchive: () => archiveResponse(404),
      authArchive: () => archiveResponse(404),
      authTree: () => jsonResponse(404, {}),
      anonTree: () => jsonResponse(404, {}),
    });
    const { loadRepoFiles, isRepoNotFound } = loadGluecronClient();
    await assert.rejects(loadRepoFiles('acme', 'nope', 'HEAD', INSTALL_TOKEN, { host: 'github', maxFiles: 10, readDeps: NO_SLEEP }), (err) => isRepoNotFound(err));
  });

  it('an upstream outage on the anonymous archive (502) is NOT "not found": the box-wide token is still tried, its 401 still named', async () => {
    boxEnv();
    const stub = makeGithub(deadBoxWorld(() => archiveResponse(502)));
    global.fetch = stub;
    const { loadRepoFiles, isRepoNotFound } = loadGluecronClient();
    await assert.rejects(loadRepoFiles('acme', 'real-repo', 'HEAD', BOX_TOKEN, { host: 'github', maxFiles: 10, readDeps: NO_SLEEP }), (err) => {
      assert.ok(!isRepoNotFound(err), 'a 502 must not be reported as "repository not found"');
      assert.match(err.message, /credential was rejected/);
      return true;
    });
    assert.ok(stub.requests.some((r) => r.auth === `Bearer ${BOX_TOKEN}`), 'only a 404 stops the credentialed retry');
  });
});

const loadClient = loadGluecronClient; // retired-ok: the module's file name
describe('2026-11-24: the credentialed archive is asked the way api.github.com accepts (it answers an octet-stream Accept with 415)', () => {
  // GitHub-faithful: measured on the box with a live installation token, octet-stream was a 415 and the vnd.github media type a 302.
  const faithful = (auth, accept) => {
    if (auth !== `Bearer ${INSTALL_TOKEN}`) return archiveResponse(401);
    return accept === 'application/octet-stream' ? archiveResponse(415) : archiveResponse(200, GOOD_TARBALL);
  };

  it('a private repo with a live installation token loads through the credentialed archive', async () => {
    noEnv();
    const stub = makeGithub({ anonArchive: () => archiveResponse(404), authArchive: faithful, authTree: () => jsonResponse(401, {}), anonTree: () => jsonResponse(404, {}) });
    global.fetch = stub;
    const { loadRepoFiles } = loadClient();
    const result = await loadRepoFiles('acme', 'private-repo', 'HEAD', INSTALL_TOKEN, { host: 'github', maxFiles: 10, readDeps: NO_SLEEP });
    assert.strictEqual(result.source, 'archive');
    const api = stub.requests.find((r) => r.url.includes('api.github.com') && r.url.includes('/tarball/'));
    assert.ok(api, 'positive control: the credentialed archive was asked');
    assert.notStrictEqual(api.accept, 'application/octet-stream');
  });

  it('control: the anonymous codeload archive keeps its octet-stream Accept', async () => {
    noEnv();
    const stub = makeGithub({ anonArchive: () => archiveResponse(200, GOOD_TARBALL), authArchive: faithful, authTree: () => jsonResponse(401, {}), anonTree: () => jsonResponse(404, {}) });
    global.fetch = stub;
    const { loadRepoFiles } = loadClient();
    await loadRepoFiles('acme', 'public-repo', 'HEAD', '', { host: 'github', maxFiles: 10, readDeps: NO_SLEEP });
    assert.strictEqual(stub.requests[0].accept, 'application/octet-stream');
  });

  it('a credentialed archive that fails for a non-404 reason (415) plus an anonymous 404 is never "repository not found"', async () => {
    noEnv();
    global.fetch = makeGithub({ anonArchive: () => archiveResponse(404), authArchive: () => archiveResponse(415), authTree: () => jsonResponse(500, {}), anonTree: () => jsonResponse(404, {}) });
    const { loadRepoFiles, isRepoNotFound } = loadClient();
    await assert.rejects(loadRepoFiles('acme', 'private-repo', 'HEAD', INSTALL_TOKEN, { host: 'github', maxFiles: 10, readDeps: NO_SLEEP }), (err) => {
      assert.ok(!isRepoNotFound(err), `a 415 on our own read must not read "not found": ${err && err.message}`);
      return true;
    });
  });
});

describe('every place that turns a repo-read failure into customer text says "not found"', () => {
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

  it('the free playground classifies the typed not-found as repo-not-found, with a sentence that never blames a credential', () => {
    const code = scanError.classifyRepoReadFailure('repository not found (check the owner and name)');
    assert.strictEqual(code, 'repo-not-found');
    const view = scanError.scanErrorView(code);
    assert.match(view.sentence, /Repository not found \(check the owner and name\)/);
    assert.doesNotMatch(view.sentence, /credential|our configuration|git-host read failed/i);
    assert.strictEqual(view.glyph, 'notChecked', 'nothing was read: not checked, never a failure');
    assert.strictEqual(scanError.classifyRepoReadFailure('repository or ref not found (check the owner, name and ref)'), 'repo-not-found');
  });

  it('control: a refused credential is still host-credential', () => {
    const refused = "Could not read the file tree for acme/app: GateTest's git-host credential was rejected (401 Bad credentials) — this is our configuration, not your repository; fallback git host returned 404; public archive for acme/app@HEAD unavailable (HTTP 502)";
    assert.strictEqual(scanError.classifyRepoReadFailure(refused), 'host-credential');
  });

  it('the scan executor and /api/scan/run answer the typed not-found, not the composed credential text', () => {
    for (const rel of ['website/app/lib/scan-executor.ts', 'website/app/api/scan/run/route.ts']) {
      const src = read(rel);
      assert.match(src, /isRepoNotFound\(err\)/, `${rel} must branch on the typed not-found`);
      assert.match(src, /Cannot access [^`]*\$\{err\.message\}/, `${rel} must say the typed message`);
    }
  });
});

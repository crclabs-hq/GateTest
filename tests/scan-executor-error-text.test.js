'use strict';

// The free scan's JSON route sent raw error text: scan-executor.ts built result.error from err.message
// ("Scan crashed: <path/host/credential URL>", "Cannot access repository o/r (<raw>) — <env variable name>").
// Now the result carries a closed scan-error.js code and its sentence; the raw cause is a closed log record.
// Control pair: a typed, curated read failure keeps its own message; an untyped one becomes the sentence.

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadTsTree } = require('./helpers/load-ts-tree');
const { loadTsRoute } = require('./helpers/load-ts-route');
const scanError = require('../website/app/lib/scan-error');
const queue = require('../website/app/lib/scan-queue-store');

const RAW = "ENOENT: open '/opt/gatetest/secrets.env' at db.internal.gatetest.local postgres://u:pw@10.0.1.1/gt GITHUB_TOKEN Bearer sk_live_abcdefghijklmnop";
const FORBIDDEN = /(\/opt\/|db\.internal|postgres:|10\.0\.1\.1|Bearer|sk_live|GITHUB_TOKEN|MERJAX_API_TOKEN|ENOENT)/;

const FILES = { paths: ['package.json'], fileContents: [{ path: 'package.json', content: '{"name":"x","version":"1.0.0"}\n' }], truncated: false };
function load({ treeError, authError } = {}) {
  return loadTsTree('app/lib/scan-executor.ts', {
    './db': { getDb: () => { throw new Error('no database in this test'); } },
    './gluecron-client': {  // retired-ok: compatibility identifier
      loadRepoFiles: async () => { if (treeError) throw treeError; return FILES; },
      loadGitlabRepoFiles: async () => { throw new Error('not used'); },
      resolveRepoAuth: async () => ({ token: '', source: 'none', ...(authError ? { error: authError } : {}) }),
      isRepoNotFound: (e) => Boolean(e && e.code === 'repo-not-found'),
      isGitHostReadError: (e) => Boolean(e && e.code === 'git-host-read-failed'),
      withoutServerCredential: async (_h, _t, fn) => fn(),
    },
  });
}
async function withLog(fn) {
  // The raw cause is logged through api-error.js loggedFailure (console.error, credentials redacted).
  const lines = []; const orig = console.error; console.error = (...a) => lines.push(a.join(' '));
  try { return { value: await fn(), lines }; } finally { console.error = orig; }
}

describe('scan-executor: no raw cause in result.error', () => {
  it('POSITIVE CONTROL: the stub cause really contains a path, hosts, an address, a credential URL and an env name', () => {
    assert.match(RAW, FORBIDDEN);
  });

  it('an untyped tree-read failure: closed sentence, closed code, raw only (reduced) in the log', async () => {
    const { runScan } = load({ treeError: new Error(RAW), authError: 'No GitHub token configured (GITHUB_TOKEN); only a public repository can be read.' });
    const { value: res, lines } = await withLog(() => runScan('https://github.com/acme/app', 'quick', { credential: { token: '', source: 'anonymous' } }));
    assert.equal(res.status, 'failed');
    assert.doesNotMatch(res.error, FORBIDDEN);
    assert.ok(scanError.isScanErrorCode(res.errorCode), res.errorCode);
    assert.ok(res.error.endsWith(scanError.scanErrorView(res.errorCode).sentence), res.error);
    assert.ok(res.error.startsWith('Cannot access repository acme/app: '), 'the customer\'s own repo name is kept');
    assert.equal(lines.length, 1);
    assert.doesNotMatch(lines[0], /u:pw|sk_live/, 'the log line carries no credential');
  });

  it('CONTROL: a typed repo-not-found keeps its curated message and carries no raw cause either', async () => {
    const err = Object.assign(new Error('repository not found (check the owner and name)'), { code: 'repo-not-found' });
    const { runScan } = load({ treeError: err });
    const res = await runScan('https://github.com/acme/app', 'quick', { credential: { token: '', source: 'anonymous' } });
    assert.match(res.error, /repository not found \(check the owner and name\)/);
  });

  it('a Gluecron job with no token configured does not name our environment variables; a curated not-found does keep its sentence', async () => {  // retired-ok: compatibility identifier
    const leak = 'No Merjax token configured (MERJAX_API_TOKEN; GLUECRON_API_TOKEN still works); this repository is hosted on Merjax and is never read from another host.';  // retired-ok: compatibility identifier
    const a = await load({ authError: leak }).runScan('https://gluecron.com/o/r', 'quick', {});  // retired-ok: compatibility identifier
    assert.doesNotMatch(a.error, /MERJAX_API_TOKEN|GLUECRON_API_TOKEN/);  // retired-ok: compatibility identifier
    assert.ok(scanError.isScanErrorCode(a.errorCode));
    const b = await load({ authError: 'repository not found on Gluecron (check the owner and name): o/r' }).runScan('https://gluecron.com/o/r', 'quick', {});  // retired-ok: compatibility identifier
    assert.match(b.error, /repository not found on Gluecron \(check the owner and name\): o\/r/);  // retired-ok: compatibility identifier
  });

  it('the paid-job crash path (executePaidScan) builds its result from the closed sentence, never err.message', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'website/app/lib/scan-executor.ts'), 'utf8');
    assert.doesNotMatch(src, /Scan crashed: \$\{\(err as Error\)\.message\}/);
    assert.match(src, /error: loggedFailure\("scan-executor", err, "The scan crashed before it could finish\."\)/);
    assert.match(src, /errorCode: \/timed\? \?out\|AbortError/);
  });

  it('a timeout read failure is the timeout code (retryable), not terminal', async () => {
    const { runScan } = load({ treeError: new Error('Timed out after 30000ms') });
    const res = await runScan('https://github.com/acme/app', 'quick', { credential: { token: '', source: 'anonymous' } });
    assert.equal(res.errorCode, 'timeout');
    assert.equal(queue.isTerminalScanResult(res, res.error), false);
  });
});

describe('typed git-host read failures: the curated sentence stays, the raw network detail never reaches the result', () => {
  const { GitHostReadError } = loadTsTree('app/lib/gluecron-client.ts', { './db': { getDb: () => { throw new Error('no database'); } } });  // retired-ok: compatibility identifier
  const ADDR = /10\.0\.1\.1|db\.internal|upstream/;
  for (const [kind, status, detail, expect] of [
    ['unreachable', 0, 'connect ECONNREFUSED 10.0.1.1:443 db.internal', /could not be reached while reading acme\/app \(network error\)/],
    ['host_error', 502, 'HTTP 502 (upstream 10.0.1.1 down)', /answered HTTP 502 while reading acme\/app/],
  ]) {
    it(`${kind}: no address or hostname in result.error; the detail is in the closed log record`, async () => {
      const err = new GitHostReadError(kind, 'acme', 'app', 'HEAD', status, detail);
      const { runScan } = load({ treeError: err });
      const { value: res, lines } = await withLog(() => runScan('https://github.com/acme/app', 'quick', { credential: { token: '', source: 'anonymous' } }));
      assert.match(res.error, expect);
      assert.doesNotMatch(res.error, ADDR);
      assert.equal(err.detail, detail, 'the raw detail is kept on the error object, for the log');
      assert.ok(lines.length >= 1);
      for (const l of lines) assert.match(l, /^\[scan-executor\]/, 'and the raw detail is only in the operator log');
    });
  }
  it('CONTROL: a timeout keeps its fixed word', () => {
    assert.match(new GitHostReadError('unreachable', 'o', 'r', 'HEAD', 0, 'timed out').message, /\(timed out\)/);
  });
});

describe('consumers of result.error: the retry rule reads the code, the text rule is the fallback', () => {
  it('a missing or private repository is terminal by its code; a crash or host fault is retryable', () => {
    for (const code of ['repo-not-found', 'private-or-missing']) assert.equal(queue.isTerminalScanResult({ errorCode: code }, 'x'), true, code);
    for (const code of ['scan-failed', 'timeout', 'rate-limit', 'host-credential']) assert.equal(queue.isTerminalScanResult({ errorCode: code }, 'repository not found 404'), false, code);
  });
  it('CONTROL: a result without a code still uses the text rule (existing behaviour)', () => {
    assert.equal(queue.isTerminalScanResult({}, 'Cannot access o/r (public archive not found (404))'), true);
    assert.equal(queue.isTerminalScanResult({}, 'read ECONNRESET'), false);
  });
  it('no consumer parses the old "Scan crashed:" / raw text (grep of website/app and lib)', () => {
    const root = path.join(__dirname, '..');
    for (const rel of ['website/app/lib/scan-worker.js', 'website/app/lib/gate-verdict.js', 'website/app/lib/gluecron-callback.js', 'website/app/api/playground/scan/route.ts', 'website/app/api/v1/scan/route.ts']) {  // retired-ok: compatibility identifier
      const src = fs.readFileSync(path.join(root, rel), 'utf8');
      assert.doesNotMatch(src, /Scan crashed|\.error\.(?:match|test|includes|startsWith)|error\)?\.match\(/, rel);
    }
  });
});

describe('POST /api/playground/scan with a throwing engine: the payload carries the closed sentence', () => {
  it('drives the real route with the real executor over a throwing stub and prints no raw cause', async () => {
    const { runScan } = load({ treeError: new Error(RAW), authError: 'No GitHub token configured (GITHUB_TOKEN); only a public repository can be read.' });
    const mocks = {
      'next/server': { NextResponse: { json: (body, init) => ({ status: (init && init.status) || 200, body }) } },
      '@/app/lib/scan-executor': { runScan },
      '@/app/lib/adoption-track': { trackFunnel: async () => {} },
      '@/app/lib/gluecron-client': { resolveBaseBranchSha: async () => ({ sha: null, defaultBranch: '', source: 'none', reason: 'x' }), withoutServerCredential: async (_h, _t, fn) => fn() },  // retired-ok: compatibility identifier
      '@/app/components/howitworks/modules-data': { MODULE_CATEGORIES: [], totalModuleCount: () => 125 },
      '@/app/lib/preview-finding': { freeSuiteResultFindings: () => [] },
      '@/app/lib/free-suite-limit': { createFreeSuiteGuard: () => async () => ({ allowed: true }), freeSuiteLimitWords: () => 'x' },
      // The route's 429 body (api/playground/limit-body.ts): not reached by this test, but the route imports it.
      '../limit-body': { visitorLimitBody: () => ({ code: 'free_scan_limited', windowSeconds: 30, error: 'x' }) },
    };
    const POST = loadTsRoute('app/api/playground/scan/route.ts', mocks).POST;
    const req = { headers: { get: () => null }, json: async () => ({ repo_url: 'https://github.com/acme/app' }) };
    const { value: res } = await withLog(() => POST(req));
    const text = JSON.stringify(res.body);
    assert.doesNotMatch(text, FORBIDDEN);
    // The route maps the executor's text through the one allowlist (customerReason): a failure is its class sentence.
    assert.equal(res.body.error, 'could not complete on this scan');
    console.log('payload.error =', res.body.error);
  });
});

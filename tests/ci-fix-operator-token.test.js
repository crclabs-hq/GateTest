'use strict';
/**
 * POST /api/scan/ci-fix — the dispatch of ai-ci-fixer-remote.yml targets
 * GateTest's OWN repo, so it carries GateTest's own identity: the operator
 * token, and only that (decision D-AR, Craig 2026-10-28). With no operator
 * token it must say so (503, not_checked) and make no GitHub call, never answer
 * ok. The App-installation-token fallback is gone: GateTest's tooling no longer
 * borrows the customer App's identity.
 *
 * The route is transpiled with the vendored `typescript` (same harness as
 * tests/notify-removal-route.test.js) and run for real; only `next/server` and
 * `fetch` are stood in for.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { allowServerSpend } = require('./helpers/server-ceiling');
let restoreCeiling;
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const WEB = path.join(__dirname, '..', 'website');
const ROUTE = path.join(WEB, 'app', 'api', 'scan', 'ci-fix', 'route.ts');
const TS_COMPILER_PATH = path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js');

function loadRoute() {
  const ts = require(TS_COMPILER_PATH);
  const { outputText } = ts.transpileModule(fs.readFileSync(ROUTE, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: ROUTE,
  });
  const m = new Module(ROUTE, module);
  m.filename = ROUTE;
  m.paths = Module._nodeModulePaths(path.dirname(ROUTE));
  const fakeNext = { NextResponse: { json: (body, init = {}) => ({ body, status: init.status ?? 200 }) } };
  const realRequire = m.require.bind(m);
  m.require = (id) => (id === 'next/server' ? fakeNext : realRequire(id));
  m._compile(outputText, ROUTE);
  return m.exports;
}

const SHA = 'a'.repeat(40);
const request = () => ({
  headers: { get: (k) => (k.toLowerCase() === 'authorization' ? 'Bearer cron-secret' : null) },
  json: async () => ({ repository: 'cust/repo', runId: 7, headSha: SHA, headBranch: 'main', workflowName: 'CI' }),
});

describe('ci-fix route: operator token only', () => {
  const saved = {};
  const KEYS = ['CRON_SECRET', 'GITHUB_TOKEN', 'GATETEST_GITHUB_TOKEN', 'GATETEST_APP_ID', 'GATETEST_PRIVATE_KEY'];
  let realFetch; let calls;

  beforeEach(() => {
    for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    process.env.CRON_SECRET = 'cron-secret';
    restoreCeiling = allowServerSpend();
    realFetch = global.fetch;
    calls = [];
    global.fetch = async (url, init) => { calls.push({ url: String(url), init }); return { status: 204, text: async () => '' }; };
  });
  afterEach(() => {
    global.fetch = realFetch;
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    restoreCeiling();
  });

  it('no operator token: 503 not_checked and no GitHub call, even with the App credentials set', async () => {
    // The App credentials are the old fallback path; they must no longer matter.
    process.env.GATETEST_APP_ID = '3766251';
    process.env.GATETEST_PRIVATE_KEY = 'not-a-real-key';
    const res = await loadRoute().POST(request());
    assert.equal(res.status, 503);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.status, 'not_checked');
    assert.match(res.body.error, /operator GitHub token/);
    assert.deepEqual(calls, [], 'nothing may be sent to GitHub without an operator token');
  });

  for (const name of ['GITHUB_TOKEN', 'GATETEST_GITHUB_TOKEN']) {
    it(`control: with ${name} set, the dispatch goes to GateTest's own repo carrying that token`, async () => {
      process.env[name] = 'operator-token';
      const res = await loadRoute().POST(request());
      assert.equal(res.status, 200);
      assert.equal(res.body.ok, true);
      assert.equal(calls.length, 1);
      assert.match(calls[0].url, /\/repos\/crclabs-hq\/GateTest\/actions\/workflows\/ai-ci-fixer-remote\.yml\/dispatches$/);
      assert.equal(calls[0].init.headers.Authorization, 'Bearer operator-token');
      assert.equal(JSON.parse(calls[0].init.body).inputs.target_repo, 'cust/repo');
    });
  }

  it('the route no longer imports the App token resolver', () => {
    const src = fs.readFileSync(ROUTE, 'utf8');
    assert.doesNotMatch(src, /resolveGithubToken|github-app["']/);
  });
});

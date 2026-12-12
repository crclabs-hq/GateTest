'use strict';
/**
 * GT-F.91: a ci-fix call that answers `not_checked` is RECORDED, not lost.
 *
 * The webhook kicks /api/scan/ci-fix fire-and-forget and answers 202 before the
 * route has decided anything. After D-AR the route answers 503 `not_checked`
 * whenever the box has no operator token, and that answer used to vanish:
 * nothing recorded it, the webhook ignored a RESOLVED 503, and the delivery
 * still said "queued".
 *
 * Two halves, each with a control pair:
 *   1. the route writes a `ci_fix.not_checked` audit_log row on the 503, and on
 *      a 502 when the operator token is present but GitHub answers non-204
 *      (403, 429, 5xx) or the call never arrives (network), with the status
 *      class as the reason; it writes nothing when it dispatched (control);
 *   2. the webhook logs a resolved non-2xx answer and stays quiet on a 2xx
 *      (control), and never waits for the kick to answer.
 *
 * The route is transpiled with the vendored `typescript` and run for real, as
 * tests/ci-fix-operator-token.test.js does; the audit store is a recording
 * stand-in, never a database, and nothing calls GitHub.
 */

const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const { allowServerSpend } = require('./helpers/server-ceiling');
let restoreCeiling;
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const WEB = path.join(__dirname, '..', 'website');
const ROUTE = path.join(WEB, 'app', 'api', 'scan', 'ci-fix', 'route.ts');
const TS_COMPILER_PATH = path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js');
const { processGitHubEvent } = require('../website/app/lib/github-events.js');

function loadRoute(recorded, { reject = false } = {}) {
  const ts = require(TS_COMPILER_PATH);
  const { outputText } = ts.transpileModule(fs.readFileSync(ROUTE, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: ROUTE,
  });
  const m = new Module(ROUTE, module);
  m.filename = ROUTE;
  m.paths = Module._nodeModulePaths(path.dirname(ROUTE));
  const fakeNext = { NextResponse: { json: (body, init = {}) => ({ body, status: init.status ?? 200 }) } };
  const fakeAudit = {
    recordEventIfConfigured: async (event) => {
      if (reject) throw new Error('db down');
      recorded.push(event);
      return { id: 1 };
    },
  };
  const realRequire = m.require.bind(m);
  m.require = (id) => {
    if (id === 'next/server') return fakeNext;
    if (/audit-log-store$/.test(id)) return fakeAudit;
    return realRequire(id);
  };
  m._compile(outputText, ROUTE);
  return m.exports;
}

const SHA = 'a'.repeat(40);
const request = () => ({
  headers: { get: (k) => (k.toLowerCase() === 'authorization' ? 'Bearer cron-secret' : null) },
  json: async () => ({ repository: 'cust/repo', runId: 7, headSha: SHA, headBranch: 'main', workflowName: 'CI' }),
});

describe('ci-fix route records its own not_checked outcome', () => {
  const KEYS = ['CRON_SECRET', 'GITHUB_TOKEN', 'GATETEST_GITHUB_TOKEN'];
  const saved = {};
  let realFetch; let calls; let recorded;

  beforeEach(() => {
    for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    process.env.CRON_SECRET = 'cron-secret';
    restoreCeiling = allowServerSpend();
    realFetch = global.fetch;
    calls = [];
    recorded = [];
    global.fetch = async (url, init) => { calls.push({ url: String(url), init }); return { status: 204, text: async () => '' }; };
    mock.method(console, 'error', () => {});
  });
  afterEach(() => {
    mock.restoreAll();
    global.fetch = realFetch;
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    restoreCeiling();
  });

  it('no operator token: 503 not_checked AND one ci_fix.not_checked audit row naming the run', async () => {
    const res = await loadRoute(recorded).POST(request());
    assert.equal(res.status, 503);
    assert.equal(res.body.status, 'not_checked');
    assert.equal(recorded.length, 1);
    const ev = recorded[0];
    assert.equal(ev.action, 'ci_fix.not_checked');
    assert.equal(ev.resourceType, 'ci_fix');
    assert.equal(ev.resourceId, `cust/repo@${SHA}`);
    assert.equal(ev.metadata.repository, 'cust/repo');
    assert.equal(ev.metadata.runId, 7);
    assert.equal(ev.metadata.headSha, SHA);
    assert.match(ev.metadata.reason, /operator GitHub token/);
    assert.deepEqual(calls, [], 'recording the outcome must not itself call GitHub (D-AR)');
  });

  it('a store that rejects cannot turn the 503 into a crash', async () => {
    const res = await loadRoute([], { reject: true }).POST(request());
    assert.equal(res.status, 503);
    assert.equal(res.body.status, 'not_checked');
  });

  for (const name of ['GITHUB_TOKEN', 'GATETEST_GITHUB_TOKEN']) {
    it(`control: with ${name} set the dispatch is made and NOTHING is recorded as not_checked`, async () => {
      process.env[name] = 'operator-token';
      const res = await loadRoute(recorded).POST(request());
      assert.equal(res.status, 200);
      assert.equal(res.body.ok, true);
      assert.equal(calls.length, 1);
      assert.deepEqual(recorded, [], 'a dispatched ci-fix is not a not_checked outcome');
    });
  }
});

describe('ci-fix route records a dispatch GitHub refused or never received', () => {
  const KEYS = ['CRON_SECRET', 'GITHUB_TOKEN', 'GATETEST_GITHUB_TOKEN'];
  const saved = {};
  const TOKEN = 'operator-token-SECRET-do-not-leak';
  let realFetch; let recorded; let errors;

  beforeEach(() => {
    for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    process.env.CRON_SECRET = 'cron-secret';
    restoreCeiling = allowServerSpend();
    process.env.GATETEST_GITHUB_TOKEN = TOKEN;
    realFetch = global.fetch;
    recorded = [];
    errors = [];
    mock.method(console, 'error', (...a) => { errors.push(a.join(' ')); });
  });
  afterEach(() => {
    mock.restoreAll();
    global.fetch = realFetch;
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    restoreCeiling();
  });

  const answer = (status, text = '') => { global.fetch = async () => ({ status, text: async () => text }); };

  async function expectNotChecked(reason) {
    const res = await loadRoute(recorded).POST(request());
    assert.equal(res.status, 502, 'the 502 is kept');
    assert.equal(res.body.status, 'not_checked');
    assert.equal(res.body.reason, reason);
    assert.equal(recorded.length, 1, 'exactly one audit row');
    const ev = recorded[0];
    assert.equal(ev.action, 'ci_fix.not_checked');
    assert.equal(ev.resourceType, 'ci_fix');
    assert.equal(ev.resourceId, `cust/repo@${SHA}`);
    assert.equal(ev.metadata.reason, reason);
    assert.equal(ev.metadata.runId, 7);
    assert.equal(ev.metadata.repository, 'cust/repo');
    const everything = JSON.stringify([res.body, recorded]);
    assert.ok(!everything.includes(TOKEN), 'the token never reaches the audit row or the answer');
    return res;
  }

  it('403 (insufficient scope): recorded as dispatch_http_403 and answered not_checked', async () => {
    answer(403, `{"message":"Resource not accessible ${TOKEN}"}`);
    const res = await expectNotChecked('dispatch_http_403');
    assert.ok(!JSON.stringify(res.body).includes('Resource not accessible'), 'no response body in the answer');
    assert.ok(!JSON.stringify(recorded).includes('Resource not accessible'), 'no response body in the audit row');
  });

  it('429 (rate limit): recorded as dispatch_http_429', async () => {
    answer(429);
    await expectNotChecked('dispatch_http_429');
  });

  for (const status of [500, 502, 503]) {
    it(`${status}: recorded as dispatch_http_5xx`, async () => {
      answer(status);
      await expectNotChecked('dispatch_http_5xx');
    });
  }

  it('a network throw: recorded as dispatch_network, and the thrown message stays out of the row', async () => {
    global.fetch = async () => { throw new Error(`connect ECONNREFUSED ${TOKEN}`); };
    await expectNotChecked('dispatch_network');
  });

  it('a store that rejects cannot turn the 502 into a crash', async () => {
    answer(403);
    const res = await loadRoute([], { reject: true }).POST(request());
    assert.equal(res.status, 502);
    assert.equal(res.body.status, 'not_checked');
    assert.equal(res.body.reason, 'dispatch_http_403');
  });

  it('control: 204 dispatches, answers ok and records nothing', async () => {
    answer(204);
    const res = await loadRoute(recorded).POST(request());
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.status, undefined);
    assert.deepEqual(recorded, [], 'a started ci-fix is not a not_checked outcome');
  });
});

describe('webhook: a resolved non-2xx ci-fix answer is reported, and never awaited', () => {
  const SECRET = 'test-gh-webhook-secret-0123456789abcdef';
  const hmac = (body) => `sha256=${crypto.createHmac('sha256', SECRET).update(body).digest('hex')}`;
  const settle = () => new Promise((r) => setImmediate(r));
  let errors;

  function args(fetchImpl) {
    const rawBody = JSON.stringify({
      action: 'completed',
      repository: { full_name: 'alice/webapp' },
      workflow_run: { id: 99887766, head_sha: 'c'.repeat(40), head_branch: 'main', name: 'CI', conclusion: 'failure' },
    });
    return {
      rawBody, eventType: 'workflow_run', delivery: 'd-1', signatureHeader: hmac(rawBody),
      env: { GITHUB_WEBHOOK_SECRET: SECRET, CRON_SECRET: 'cron-secret' },
      sql: null, queueStore: {}, fetchImpl, baseUrl: 'https://gatetest.io',
    };
  }

  beforeEach(() => {
    errors = [];
    mock.method(console, 'error', (...a) => { errors.push(a.join(' ')); });
  });
  afterEach(() => mock.restoreAll());

  it('a resolved 503 not_checked is logged with its status and reason; the webhook still answers 202', async () => {
    const res503 = {
      ok: false, status: 503,
      json: async () => ({ ok: false, status: 'not_checked', error: 'no operator GitHub token is configured' }),
    };
    const r = await processGitHubEvent(args(() => Promise.resolve(res503)));
    assert.equal(r.status, 202);
    await settle();
    const line = errors.find((l) => /ci-fix not dispatched/.test(l));
    assert.ok(line, `expected a ci-fix not dispatched log, got: ${JSON.stringify(errors)}`);
    assert.match(line, /503/);
    assert.match(line, /not_checked/);
  });

  it('a resolved 502 not_checked logs its reason, so the dispatch failure is not just "route answered 502"', async () => {
    const res502 = {
      ok: false, status: 502,
      json: async () => ({ ok: false, status: 'not_checked', reason: 'dispatch_http_403', error: 'workflow_dispatch failed (dispatch_http_403)' }),
    };
    const r = await processGitHubEvent(args(() => Promise.resolve(res502)));
    assert.equal(r.status, 202);
    await settle();
    const line = errors.find((l) => /ci-fix not dispatched/.test(l));
    assert.ok(line, `expected a ci-fix not dispatched log, got: ${JSON.stringify(errors)}`);
    assert.match(line, /502/);
    assert.match(line, /not_checked/);
    assert.match(line, /dispatch_http_403/);
  });

  it('control: a resolved 200 logs nothing', async () => {
    const r = await processGitHubEvent(args(() => Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) })));
    assert.equal(r.status, 202);
    await settle();
    assert.deepEqual(errors, []);
  });

  it('control: a rejection is still logged as a failed kick', async () => {
    await processGitHubEvent(args(() => Promise.reject(new Error('connect refused'))));
    await settle();
    assert.ok(errors.some((l) => /ci-fix kick failed.*connect refused/.test(l)));
  });

  it('does not wait for the kick: a call that never answers still gets its 202', async () => {
    const r = await processGitHubEvent(args(() => new Promise(() => {})));
    assert.equal(r.status, 202);
  });
});

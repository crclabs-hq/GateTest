'use strict';

/**
 * GT-F.104: the AI CI fixer's runner reports its measured usage back to the
 * ledger, with a per-run credential. Routes run for real; only the database is a double.
 */

const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { loadRoute } = require('./helpers/route-harness');
const ledger = require('./helpers/schema-ledger');
const spend = require('../src/core/ci-fix-spend');

const SHA = 'd'.repeat(40);
const { CI_FIX_ESTIMATED_INPUT_TOKENS: EST_IN, CI_FIX_ESTIMATED_OUTPUT_TOKENS: EST_OUT } = spend;
const ENV = ['CRON_SECRET', 'DATABASE_URL', 'GATETEST_DAILY_API_BUDGET_USD', 'GATETEST_GITHUB_TOKEN', 'GITHUB_TOKEN'];

let saved; let restoreNeon; const state = { sql: null };
beforeEach(() => {
  ledger.at(1);
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  mock.method(console, 'warn', () => {});
  const realLoad = Module._load;
  Module._load = function load(request, ...rest) {
    if (request === '@neondatabase/serverless') return { neon: () => state.sql };
    return realLoad.call(this, request, ...rest);
  };
  restoreNeon = () => { Module._load = realLoad; };
});
afterEach(() => {
  restoreNeon(); mock.restoreAll(); ledger.reset();
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

/** A ledger double that honours ON CONFLICT on source_event_id, like the real table. */
function withLedger() {
  const rows = []; const seen = new Set();
  const sql = (strings, ...values) => {
    const text = (typeof strings === 'string' ? strings : strings.join('?')).replace(/\s+/g, ' ').trim();
    if (/^INSERT INTO usage_events/i.test(text)) {
      const key = values.find((v) => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v));
      if (key && seen.has(key)) return Promise.resolve([]);
      if (key) seen.add(key);
      rows.push(values);
      return Promise.resolve([{ id: rows.length }]);
    }
    return Promise.resolve([]);
  };
  sql.query = (text) => sql(String(text));
  sql.rows = rows;
  state.sql = sql;
  process.env.DATABASE_URL = 'postgres://u:p@ep-fake.neon.tech/db';
  return sql;
}

const req = (body, token) => ({
  headers: { get: (k) => (k.toLowerCase() === 'authorization' && token ? `Bearer ${token}` : null) },
  json: async () => body,
});

describe('reconcile credential: one run, one sha', () => {
  it('a token fits only its own run and sha, and only its own secret', () => {
    const t = spend.reconcileToken('s', 7, SHA);
    assert.ok(spend.tokenMatches(t, spend.reconcileToken('s', 7, SHA)));
    assert.ok(!spend.tokenMatches(t, spend.reconcileToken('s', 8, SHA)), 'another run');
    assert.ok(!spend.tokenMatches(t, spend.reconcileToken('s', 7, 'e'.repeat(40))), 'another commit');
    assert.ok(!spend.tokenMatches(t, spend.reconcileToken('other', 7, SHA)), 'another secret');
  });
});

describe('/api/scan/ci-fix/reconcile with the per-run token', () => {
  let POST;
  beforeEach(() => {
    process.env.CRON_SECRET = 'cron-secret';
    ({ POST } = loadRoute('website/app/api/scan/ci-fix/reconcile/route.ts', {}));
  });
  const over = { runId: 9, headSha: SHA, inputTokens: EST_IN + 5000, outputTokens: EST_OUT };

  it('a run that cost MORE than the estimate: the run token books the shortfall', async () => {
    const sql = withLedger();
    const res = await POST(req(over, spend.reconcileToken('cron-secret', 9, SHA)));
    assert.equal(res.status, 200);
    assert.equal(sql.rows.length, 1);
    assert.ok(sql.rows[0].includes(5000));
  });

  it('a run that cost LESS than the estimate: nothing extra is booked', async () => {
    const sql = withLedger();
    const res = await POST(req({ runId: 9, headSha: SHA, inputTokens: 10, outputTokens: 10 }, spend.reconcileToken('cron-secret', 9, SHA)));
    const body = await res.json();
    assert.equal(body.bookedUsd, 0);
    assert.ok(body.overEstimateUsd > 0);
    assert.equal(sql.rows.length, 0);
  });

  it('a duplicate reconcile books once', async () => {
    const sql = withLedger();
    const token = spend.reconcileToken('cron-secret', 9, SHA);
    assert.equal((await POST(req(over, token))).status, 200);
    assert.equal((await POST(req(over, token))).status, 200);
    assert.equal(sql.rows.length, 1, 'the same run and sha is one ledger row');
  });

  it('wrong tenant: another run\'s token, no token, and a forged token are all refused with nothing written', async () => {
    const sql = withLedger();
    for (const token of [spend.reconcileToken('cron-secret', 10, SHA), '', spend.reconcileToken('guess', 9, SHA)]) {
      assert.equal((await POST(req(over, token))).status, 401);
    }
    assert.equal(sql.rows.length, 0);
  });

  it('a reconcile that never arrives leaves the dispatch worst case booked (the safe side)', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    process.env.GATETEST_GITHUB_TOKEN = 'operator';
    const sql = withLedger();
    const calls = [];
    const realFetch = global.fetch;
    global.fetch = async (url, init) => { calls.push({ url: String(url), init }); return { status: 204, text: async () => '' }; };
    try {
      const { POST: dispatch } = loadRoute('website/app/api/scan/ci-fix/route.ts', {});
      const res = await dispatch(req({ repository: 'o/r', runId: 9, headSha: SHA }, 'cron-secret'));
      assert.equal(res.status, 200);
      const inputs = JSON.parse(calls[0].init.body).inputs;
      assert.equal(inputs.reconcile_token, spend.reconcileToken('cron-secret', 9, SHA), 'the runner is handed its own run token');
      assert.match(inputs.reconcile_url, /^https:\/\/.+\/api\/scan\/ci-fix\/reconcile$/);
      assert.equal(sql.rows.length, 1, 'worst case is on the ledger though no reconcile follows');
    } finally { global.fetch = realFetch; }
  });
});

describe('the runner reports measured usage', () => {
  const base = { url: 'https://example.test/api/scan/ci-fix/reconcile', token: 't', runId: '9', headSha: SHA };
  it('posts the measured tokens with the run token as bearer', async () => {
    let seen;
    const out = await spend.postRunnerUsage({ ...base, usage: { inputTokens: 1234, outputTokens: 56 }, fetchImpl: async (u, i) => { seen = { u, i }; return { ok: true, status: 200 }; } });
    assert.equal(out.status, 'reconciled');
    assert.equal(seen.i.headers.Authorization, 'Bearer t');
    assert.deepEqual(JSON.parse(seen.i.body), { runId: 9, headSha: SHA, inputTokens: 1234, outputTokens: 56 });
  });
  it('a run with no AI call reports zero, not nothing', async () => {
    let body;
    await spend.postRunnerUsage({ ...base, usage: null, fetchImpl: async (u, i) => { body = JSON.parse(i.body); return { ok: true, status: 200 }; } });
    assert.equal(body.inputTokens, 0);
  });
  it('control: refusal, network loss, a plain-http URL and a missing token are not_checked, never reconciled', async () => {
    const usage = { inputTokens: 1, outputTokens: 1 };
    assert.equal((await spend.postRunnerUsage({ ...base, usage, fetchImpl: async () => ({ ok: false, status: 401 }) })).reason, 'reconcile-http-401');
    assert.match((await spend.postRunnerUsage({ ...base, usage, fetchImpl: async () => { throw new Error('down'); } })).reason, /^reconcile-unreachable/);
    assert.equal((await spend.postRunnerUsage({ ...base, url: 'http://x.test/', usage, fetchImpl: async () => ({ ok: true }) })).reason, 'reconcile-url-not-https');
    assert.equal((await spend.postRunnerUsage({ ...base, token: '', usage, fetchImpl: async () => ({ ok: true }) })).status, 'not_checked');
  });
  it('runMetered reports what the run really used and returns the fixer result untouched', async () => {
    const { recordAiUsage } = require('../src/core/ai-gateway');
    let body; const logs = [];
    const env = { CI_FIX_RECONCILE_URL: base.url, CI_FIX_RECONCILE_TOKEN: 't', WORKFLOW_RUN_ID: '9', CI_FIX_HEAD_SHA: SHA };
    const result = await spend.runMetered(async () => { recordAiUsage({ model: 'm', inputTokens: 321, outputTokens: 12 }); return { status: 'gave-up' }; },
      env, (m) => logs.push(m), async (u, i) => { body = JSON.parse(i.body); return { ok: true, status: 200 }; });
    assert.deepEqual(result, { status: 'gave-up' });
    assert.deepEqual([body.inputTokens, body.outputTokens, body.runId], [321, 12, 9], 'the gateway meter feeds the report');
    assert.deepEqual(logs, ['spend reconciled']);
  });
  it('control: with no reconcile URL nothing is posted, and a refused report is logged as not checked', async () => {
    let posts = 0; const logs = [];
    await spend.runMetered(async () => 1, {}, (m) => logs.push(m), async () => { posts += 1; return { ok: true }; });
    assert.equal(posts, 0);
    await spend.runMetered(async () => 1, { CI_FIX_RECONCILE_URL: base.url, CI_FIX_RECONCILE_TOKEN: 't', WORKFLOW_RUN_ID: '9', CI_FIX_HEAD_SHA: SHA },
      (m) => logs.push(m), async () => ({ ok: false, status: 401 }));
    assert.match(logs[0], /spend not checked: reconcile-http-401/);
  });
  it('the fixer entry point goes through runMetered', async () => {
    const { main } = require('../scripts/ai-ci-fixer');
    let body;
    const env = { CI_FIX_RECONCILE_URL: base.url, CI_FIX_RECONCILE_TOKEN: 't', WORKFLOW_RUN_ID: '9', CI_FIX_HEAD_SHA: SHA };
    assert.equal(await main([], { env, fetchImpl: async (u, i) => { body = JSON.parse(i.body); return { ok: true, status: 200 }; } }), 0);
    assert.deepEqual([body.runId, body.headSha, body.inputTokens], [9, SHA, 0], 'a run with no AI call still reports, with zero');
  });
});

describe('dispatch to a workflow that predates the reconcile inputs', () => {
  const UNEXPECTED = JSON.stringify({ message: 'Unexpected inputs provided: ["reconcile_url", "reconcile_token"]' });
  let realFetch; let calls; let sql; let dispatch;
  beforeEach(() => {
    process.env.CRON_SECRET = 'cron-secret'; process.env.GATETEST_GITHUB_TOKEN = 'operator'; process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    sql = withLedger(); calls = []; realFetch = global.fetch;
    ({ POST: dispatch } = loadRoute('website/app/api/scan/ci-fix/route.ts', {}));
  });
  afterEach(() => { global.fetch = realFetch; });
  const answer = (...replies) => {
    global.fetch = async (url, init) => { calls.push(JSON.parse(init.body).inputs); const r = replies[Math.min(calls.length, replies.length) - 1]; return { status: r[0], text: async () => r[1] || '' }; };
  };
  const go = () => dispatch(req({ repository: 'o/r', runId: 9, headSha: SHA }, 'cron-secret'));

  it('422 unexpected inputs then 204: dispatched, exactly two calls, the second without the two inputs, booked once', async () => {
    answer([422, UNEXPECTED], [204]);
    assert.equal((await go()).status, 200);
    assert.equal(calls.length, 2);
    assert.ok('reconcile_token' in calls[0]);
    assert.deepEqual(Object.keys(calls[1]).sort(), ['head_branch', 'head_sha', 'run_id', 'target_repo', 'workflow_name']);
    assert.equal(sql.rows.length, 1);
  });
  it('another 422 (a missing ref) is not retried: one call, refused, nothing booked', async () => {
    answer([422, JSON.stringify({ message: 'No ref found for: main' })]);
    const res = await go();
    assert.equal(res.status, 502);
    assert.equal((await res.json()).reason, 'dispatch_http_422');
    assert.equal(calls.length, 1);
    assert.equal(sql.rows.length, 0);
  });
  it('422 unexpected inputs twice: refused after exactly two calls, nothing booked', async () => {
    answer([422, UNEXPECTED], [422, UNEXPECTED]);
    assert.equal((await go()).status, 502);
    assert.equal(calls.length, 2);
    assert.equal(sql.rows.length, 0);
  });
  it('control: 204 first is one call that carries the reconcile inputs', async () => {
    answer([204]);
    assert.equal((await go()).status, 200);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].reconcile_url && calls[0].reconcile_token);
    assert.equal(sql.rows.length, 1);
  });
  it('the token is never logged on the retry path', async () => {
    const lines = [];
    mock.method(console, 'error', (...a) => lines.push(a.join(' '))); mock.method(console, 'log', (...a) => lines.push(a.join(' ')));
    const warn = []; console.warn.mock.restore(); mock.method(console, 'warn', (...a) => warn.push(a.join(' ')));
    answer([422, UNEXPECTED], [204]);
    await go();
    assert.ok(warn.some((l) => /stays on the dispatch estimate/.test(l)));
    assert.ok(![...lines, ...warn].some((l) => l.includes(spend.reconcileToken('cron-secret', 9, SHA))));
  });
});

describe('a leaked run token can only add one bounded booking', () => {
  let POST;
  beforeEach(() => { process.env.CRON_SECRET = 'cron-secret'; ({ POST } = loadRoute('website/app/api/scan/ci-fix/reconcile/route.ts', {})); });
  it('usage above any real run books the CAPPED amount and says so; a replay is a no-op', async () => {
    const sql = withLedger();
    const token = spend.reconcileToken('cron-secret', 9, SHA);
    const huge = await POST(req({ runId: 9, headSha: SHA, inputTokens: 1e9, outputTokens: 1e9 }, token));
    assert.equal(huge.status, 200);
    assert.equal((await huge.json()).capped, true);
    assert.equal(sql.rows.length, 1, 'booked, never silently dropped');
    const max = await POST(req({ runId: 10, headSha: SHA, inputTokens: spend.CI_FIX_MAX_REPORTED_INPUT_TOKENS, outputTokens: spend.CI_FIX_MAX_REPORTED_OUTPUT_TOKENS }, spend.reconcileToken('cron-secret', 10, SHA)));
    assert.equal(max.status, 200);
    assert.equal((await max.json()).capped, false, 'control: exactly at the cap is not capped');
    assert.equal(sql.rows.length, 2);
    const again = await POST(req({ runId: 9, headSha: SHA, inputTokens: 1e9, outputTokens: 1e9 }, token));
    assert.equal(again.status, 200);
    assert.equal(sql.rows.length, 2, 'replay books nothing');
  });
  it('case variants of one sha are one booking, and the token for the lowercase sha accepts the mixed-case report', async () => {
    const sql = withLedger();
    const token = spend.reconcileToken('cron-secret', 11, SHA);
    const body = { runId: 11, inputTokens: EST_IN + 1000, outputTokens: 0 };
    for (const headSha of [SHA, SHA.toUpperCase(), 'D'.repeat(20) + 'd'.repeat(20)]) {
      assert.equal((await POST(req({ ...body, headSha }, token))).status, 200);
    }
    assert.equal(sql.rows.length, 1);
  });
});

describe('a throwing fixer still reports, and its own error wins', () => {
  const env = () => ({ CI_FIX_RECONCILE_URL: 'https://example.test/r', CI_FIX_RECONCILE_TOKEN: 't', WORKFLOW_RUN_ID: '9', CI_FIX_HEAD_SHA: SHA });
  it('reports in finally and rethrows the original error', async () => {
    const { recordAiUsage } = require('../src/core/ai-gateway');
    let body; const boom = new Error('fixer exploded');
    await assert.rejects(spend.runMetered(async () => { recordAiUsage({ model: 'm', inputTokens: 50, outputTokens: 5 }); throw boom; },
      env(), () => {}, async (u, i) => { body = JSON.parse(i.body); return { ok: true, status: 200 }; }), (e) => e === boom);
    assert.deepEqual([body.inputTokens, body.outputTokens], [50, 5]);
  });
  it('a report that itself throws does not mask the original error', async () => {
    const boom = new Error('fixer exploded'); const logs = [];
    await assert.rejects(spend.runMetered(async () => { throw boom; }, env(), (m) => logs.push(m), async () => { throw new Error('net down'); }), (e) => e === boom);
    assert.match(logs.join('\n'), /spend not checked/);
  });
});

describe('the run token never reaches the fixer\'s child processes', () => {
  it('runMetered takes it out of process.env before the fixer runs; the report still uses it', async () => {
    const { spawnSync } = require('node:child_process');
    process.env.CI_FIX_RECONCILE_URL = 'https://example.test/r'; process.env.CI_FIX_RECONCILE_TOKEN = 'secret-run-token';
    process.env.WORKFLOW_RUN_ID = '9'; process.env.CI_FIX_HEAD_SHA = SHA;
    let seen; let auth;
    try {
      await spend.runMetered(async () => {
        seen = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.env.CI_FIX_RECONCILE_TOKEN)+String(process.env.CI_FIX_RECONCILE_URL))'], { encoding: 'utf-8' }).stdout;
      }, process.env, () => {}, async (u, i) => { auth = i.headers.Authorization; return { ok: true, status: 200 }; });
    } finally { for (const k of ['CI_FIX_RECONCILE_URL', 'CI_FIX_RECONCILE_TOKEN', 'WORKFLOW_RUN_ID', 'CI_FIX_HEAD_SHA']) delete process.env[k]; }
    assert.equal(seen, 'undefinedundefined');
    assert.equal(auth, 'Bearer secret-run-token');
  });
});

describe('the fixer\'s gate and git children never see the AI key or a token', () => {
  const core = require('../lib/ai-ci-fixer-core');
  const SECRETS = { ANTHROPIC_API_KEY: 'sk-x', GITHUB_TOKEN: 'ghs_x', GH_TOKEN: 'g', CRON_SECRET: 'c', CI_FIX_RECONCILE_TOKEN: 'r', GATETEST_GITHUB_TOKEN: 't' };
  it('every spawn path passes childEnv: secrets gone, PATH still arrives', () => {
    const saved = { ...process.env };
    Object.assign(process.env, SECRETS);
    const seen = [];
    const runner = (cmd, args, opts) => { seen.push(opts.env); return { status: 1, stdout: '', stderr: '' }; };
    try {
      core.runGate('.', { runner }); core.git(['status'], '.', { runner }); core.runReportGate('.', { runner, files: ['a.js'] });
    } finally { for (const k of Object.keys(SECRETS)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
    assert.equal(seen.length, 3);
    for (const env of seen) {
      for (const k of Object.keys(SECRETS)) assert.equal(env[k], undefined, `${k} must not reach a child`);
      assert.equal(env.PATH, process.env.PATH, 'control: PATH still arrives');
    }
  });
  it('control: an ordinary variable passes through and a real child sees neither the key nor PATH loss', () => {
    const { spawnSync } = require('node:child_process');
    const env = core.childEnv({ ...process.env, ANTHROPIC_API_KEY: 'sk-x', FOO: 'bar' });
    const out = spawnSync(process.execPath, ['-e', 'process.stdout.write([process.env.ANTHROPIC_API_KEY, process.env.FOO, !!process.env.PATH].join(","))'], { encoding: 'utf-8', env }).stdout;
    assert.equal(out, ',bar,true');
  });
});

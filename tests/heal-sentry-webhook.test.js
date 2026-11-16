// =============================================================================
// SENTRY HEAL WEBHOOK IS AN INTAKE, NOT AN ACTOR — KI #119 rung (a)
// =============================================================================
// website/app/api/heal/sentry-webhook/route.ts used to diagnose on the
// platform key synchronously and open a GitHub issue on a frozen repository,
// answering `healed: true` over it (Doctrine #1). It now verifies the
// signature (fail closed), extracts the target, and writes ONE heal_log row
// in status `observed` through lib/heal/store.js — idempotent on the Sentry
// id — for the medic surgeon rung to take under its budgets.
//
// Control pairs: valid signature → one observed row and ZERO model calls
// (a spy counts them) vs. bad / unset secret → 401 and no row; a repeated
// alert → still one row; a non-created action → skipped, no row.
// =============================================================================

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');

const { loadTsRoute } = require('./helpers/load-ts-route');
const { withHealLog } = require('./helpers/medic-deps');
const ledger = require('./helpers/schema-ledger');

const ROUTE = 'app/api/heal/sentry-webhook/route.ts';
const SECRET = 'sentry-fixture-secret-not-real'; // gluecron:allow-secret
const ENV_KEYS = ['SENTRY_WEBHOOK_SECRET_HEAL', 'ANTHROPIC_API_KEY', 'DATABASE_URL', 'GATETEST_DAILY_API_BUDGET_USD', 'GATETEST_GITHUB_TOKEN', 'GITHUB_TOKEN'];

const nextServer = { NextResponse: { json: (body, init) => ({ status: (init && init.status) || 200, body }) } };

function sentryPayload(issueId = 'sentry-issue-1') {
  return {
    action: 'created',
    data: {
      issue: {
        id: issueId,
        title: 'TypeError: Cannot read properties of undefined',
        culprit: 'app/api/example/route.ts in GET',
        permalink: 'https://sentry.example/issues/1',
        metadata: { type: 'TypeError', value: "Cannot read properties of undefined (reading 'id')" },
        project: { slug: 'gatetest' },
        lastEvent: {
          exception: {
            values: [{ stacktrace: { frames: [{ filename: 'website/app/api/example/route.ts', lineno: 42, function: 'GET', inApp: true }] } }],
          },
        },
      },
    },
  };
}

function request(body, signature) {
  const headers = new Map();
  if (signature !== undefined) headers.set('sentry-hook-signature', signature);
  return { text: async () => body, headers: { get: (k) => headers.get(k.toLowerCase()) ?? null } };
}

function sign(body, secret = SECRET) {
  return createHmac('sha256', secret).update(body, 'utf-8').digest('hex');
}

/** A sql fake that answers heal_log and refuses everything else. */
function healOnlySql() {
  async function none(strings) {
    throw new Error(`unexpected statement: ${strings.join(' ').slice(0, 60)}`);
  }
  return withHealLog(none);
}

let savedEnv;
let fetchCalls;
let realFetch;

beforeEach(() => {
  ledger.at(1); // heal_log is the migration runner's (ADR-003)
  savedEnv = {};
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  process.env.SENTRY_WEBHOOK_SECRET_HEAL = SECRET;
  // A key is present so the ONLY thing stopping a model call is the design.
  process.env.ANTHROPIC_API_KEY = 'sk-ant-fixture-not-a-key'; // gluecron:allow-secret
  fetchCalls = 0;
  realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return { ok: false, status: 500, json: async () => ({}), text: async () => '' };
  };
});

afterEach(() => {
  ledger.reset();
  globalThis.fetch = realFetch;
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

function load(sql) {
  return loadTsRoute(ROUTE, { 'next/server': nextServer, '@/app/lib/db': { getDb: () => sql } }).POST;
}

describe('sentry heal webhook — observes, never diagnoses', () => {
  it('a valid alert writes ONE observed row, calls no model, and never says healed', async () => {
    const sql = healOnlySql();
    const POST = load(sql);
    const body = JSON.stringify(sentryPayload());
    const res = await POST(request(body, sign(body)));
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.observed, true);
    assert.equal(typeof res.body.healLogId, 'number');
    assert.ok(!('healed' in res.body), `response must not claim healed: ${JSON.stringify(res.body)}`);
    assert.equal(fetchCalls, 0, 'the webhook must not spend the platform key');
    assert.equal(sql.state.healLog.length, 1);
    const row = sql.state.healLog[0];
    assert.equal(row.status, 'observed');
    assert.equal(row.sentry_id, 'sentry-issue-1');
    assert.equal(row.file_path, 'website/app/api/example/route.ts');
    assert.equal(row.diagnosis, null, 'nothing diagnosed at intake');
    const target = JSON.parse(row.target_json);
    assert.equal(target.lineno, 42);
    assert.equal(target.errorType, 'TypeError');
  });

  it('the same Sentry issue alerting again does not create a second row', async () => {
    const sql = healOnlySql();
    const POST = load(sql);
    const body = JSON.stringify(sentryPayload('dup-7'));
    const first = await POST(request(body, sign(body)));
    const second = await POST(request(body, sign(body)));
    assert.equal(first.body.healLogId, second.body.healLogId);
    assert.equal(second.body.created, false);
    assert.equal(sql.state.healLog.length, 1);
    assert.equal(fetchCalls, 0);
  });

  it('a bad signature is refused with 401 and writes nothing', async () => {
    const sql = healOnlySql();
    const POST = load(sql);
    const body = JSON.stringify(sentryPayload());
    const res = await POST(request(body, sign(body, 'some-other-secret')));
    assert.equal(res.status, 401);
    assert.equal(sql.state.healLog.length, 0);
    assert.equal(fetchCalls, 0);
  });

  it('with the secret unset every delivery is refused (fail closed), even a correctly shaped one', async () => {
    delete process.env.SENTRY_WEBHOOK_SECRET_HEAL;
    const sql = healOnlySql();
    const POST = load(sql);
    const body = JSON.stringify(sentryPayload());
    const res = await POST(request(body, sign(body, '')));
    assert.equal(res.status, 401);
    assert.equal(sql.state.healLog.length, 0);
  });

  it('a non-created action is acknowledged and skipped, with no row (Sentry must not retry)', async () => {
    const sql = healOnlySql();
    const POST = load(sql);
    const body = JSON.stringify({ ...sentryPayload(), action: 'resolved' });
    const res = await POST(request(body, sign(body)));
    assert.equal(res.status, 200);
    assert.equal(res.body.skipped, true);
    assert.equal(sql.state.healLog.length, 0);
  });

  it('a store failure is still HTTP 200 (Sentry never retries our own fault) but ok: false with the reason — never a green ok over a lost alert', async () => {
    async function dead() { throw new Error('db down'); }
    const POST = load(dead);
    const body = JSON.stringify(sentryPayload());
    const orig = console.error;
    console.error = () => {};
    let res;
    try { res = await POST(request(body, sign(body))); } finally { console.error = orig; }
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.observed, false);
    assert.match(res.body.reason, /db down/);
    assert.ok(!('healed' in res.body));
  });

  it('a schema that is behind or unreadable is 503 not_checked (never a 200), observes nothing and issues no statement; control: current schema observes', async () => {
    let statements = 0;
    const sql = healOnlySql();
    const counted = Object.assign((...a) => { statements += 1; return sql(...a); }, { state: sql.state });
    const POST = load(counted);
    const body = JSON.stringify(sentryPayload('behind-1'));
    const orig = console.error;
    console.error = () => {};
    let behind; let unreadable;
    try {
      ledger.at(0);
      behind = await POST(request(body, sign(body)));
      ledger.unreadable();
      unreadable = await POST(request(body, sign(body)));
    } finally { console.error = orig; }
    for (const res of [behind, unreadable]) {
      assert.equal(res.status, 503);
      assert.equal(res.body.state, 'not_checked');
      assert.equal(res.body.ok, false);
      assert.equal(res.body.observed, false);
    }
    assert.match(behind.body.reason, /schema at 0, needs 1/);
    assert.equal(statements, 0);
    assert.equal(sql.state.healLog.length, 0);
    ledger.at(1);
    const ok = await POST(request(body, sign(body)));
    assert.equal(ok.status, 200);
    assert.equal(ok.body.observed, true);
    assert.equal(sql.state.healLog.length, 1);
  });

  it('stored frames are whitelisted — a frame carrying `vars` (local variables, possibly a secret) never reaches heal_log', async () => {
    const sql = healOnlySql();
    const POST = load(sql);
    const payload = sentryPayload('frames-1');
    payload.data.issue.lastEvent.exception.values[0].stacktrace.frames = [
      { filename: 'website/app/api/example/route.ts', lineno: 42, colno: 7, function: 'GET', inApp: true, context_line: 'const x = user.id;', vars: { token: 'x', password: 'y' }, absPath: '/srv/box/website/app/api/example/route.ts' },
    ];
    const body = JSON.stringify(payload);
    const res = await POST(request(body, sign(body)));
    assert.equal(res.body.observed, true);
    const json = sql.state.healLog[0].target_json;
    assert.doesNotMatch(json, /vars|token|password|absPath|\/srv\/box/);
    const target = JSON.parse(json);
    assert.deepEqual(target.frames, [{ filename: 'website/app/api/example/route.ts', function: 'GET', lineno: 42, colno: 7, context_line: 'const x = user.id;' }]);
  });

  it('note 5: a frame with only abs_path is mapped to the repo path through the one mapping — never a raw box path in heal_log', async () => {
    const sql = healOnlySql();
    const POST = load(sql);
    const payload = sentryPayload('abs-1');
    payload.data.issue.lastEvent.exception.values[0].stacktrace.frames = [
      { abs_path: '/srv/gatetest/website/app/api/example/route.ts', lineno: 42, function: 'GET', inApp: true },
    ];
    const body = JSON.stringify(payload);
    const res = await POST(request(body, sign(body)));
    assert.equal(res.body.observed, true);
    assert.equal(res.body.file, 'website/app/api/example/route.ts');
    assert.equal(sql.state.healLog[0].file_path, 'website/app/api/example/route.ts');
    assert.doesNotMatch(sql.state.healLog[0].target_json, /\/srv\/gatetest/);
  });

  it('note 5: a webpack-internal filename is mapped the same way', async () => {
    const sql = healOnlySql();
    const POST = load(sql);
    const payload = sentryPayload('wp-1');
    payload.data.issue.lastEvent.exception.values[0].stacktrace.frames = [
      { filename: 'webpack-internal:///(rsc)/./app/api/example/route.ts', lineno: 42, function: 'GET', inApp: true },
    ];
    const body = JSON.stringify(payload);
    const res = await POST(request(body, sign(body)));
    assert.equal(sql.state.healLog[0].file_path, 'website/app/api/example/route.ts');
    assert.equal(res.body.file, 'website/app/api/example/route.ts');
  });

  it('note 5: a path the mapping refuses is stored as an honest refusal, not the raw path', async () => {
    const sql = healOnlySql();
    const POST = load(sql);
    const payload = sentryPayload('bad-1');
    payload.data.issue.lastEvent.exception.values[0].stacktrace.frames = [
      { abs_path: '/etc/passwd', lineno: 1, function: 'x', inApp: true },
    ];
    const body = JSON.stringify(payload);
    const res = await POST(request(body, sign(body)));
    assert.equal(res.body.observed, true, 'the error is still observed — the surgeon will record why it cannot patch it');
    assert.equal(sql.state.healLog[0].file_path, '');
    const target = JSON.parse(sql.state.healLog[0].target_json);
    assert.match(target.fileRefused, /^file path not safe: absolute path outside/);
    assert.doesNotMatch(sql.state.healLog[0].target_json, /etc\/passwd/);
  });

  // Review of PR 6958 (88bfe753, D1): target.file went through the mapping
  // but every stored frame filename and the culprit were copied verbatim —
  // raw box paths reached heal_log, the PR body, the email and the prompt.
  it('D1: every stored frame filename and the culprit go through the mapping — the row carries no box path and no webpack-internal URL', async () => {
    const sql = healOnlySql();
    const POST = load(sql);
    const payload = sentryPayload('d1-a');
    payload.data.issue.culprit = '/srv/gatetest/website/app/x.ts in GET';
    payload.data.issue.lastEvent.exception.values[0].stacktrace.frames = [
      { filename: 'webpack-internal:///(rsc)/./app/lib/deep.ts', lineno: 3, function: 'helper', inApp: true },
      { filename: '/srv/gatetest/website/app/f1.ts', lineno: 1, function: 'a', inApp: true },
      { filename: '/srv/gatetest/website/app/f2.ts', lineno: 2, function: 'b', inApp: true },
      { filename: '/srv/gatetest/website/app/x.ts', lineno: 9, function: 'GET', inApp: true },
    ];
    const body = JSON.stringify(payload);
    const res = await POST(request(body, sign(body)));
    assert.equal(res.body.observed, true);
    const rowJson = JSON.stringify(sql.state.healLog[0]);
    assert.doesNotMatch(rowJson, /srv\/gatetest/);
    assert.doesNotMatch(rowJson, /webpack-internal/);
    const target = JSON.parse(sql.state.healLog[0].target_json);
    assert.equal(target.file, 'website/app/x.ts');
    assert.equal(target.culprit, 'website/app/x.ts in GET');
    assert.deepEqual(target.frames.map((f) => f.filename), ['website/app/lib/deep.ts', 'website/app/f1.ts', 'website/app/f2.ts', 'website/app/x.ts']);
    // and the model prompt built from that target carries no raw path either
    const { buildPrompt } = require('../website/app/lib/heal/diagnose');
    const prompt = buildPrompt(target, null);
    assert.doesNotMatch(prompt, /srv\/gatetest|webpack-internal/);
    assert.match(prompt, /website\/app\/f1\.ts:1  in a/);
  });

  it('D1: a frame whose path is refused loses its filename (function/lineno kept) and a refused culprit keeps only its function half', async () => {
    const sql = healOnlySql();
    const POST = load(sql);
    const payload = sentryPayload('d1-b');
    payload.data.issue.culprit = '/etc/passwd in readIt';
    payload.data.issue.lastEvent.exception.values[0].stacktrace.frames = [
      { filename: '/etc/passwd', lineno: 1, colno: 2, function: 'readIt', inApp: true, context_line: 'root:x' },
    ];
    const body = JSON.stringify(payload);
    const res = await POST(request(body, sign(body)));
    assert.equal(res.body.observed, true);
    const rowJson = JSON.stringify(sql.state.healLog[0]);
    assert.doesNotMatch(rowJson, /passwd/);
    const target = JSON.parse(sql.state.healLog[0].target_json);
    assert.equal(target.file, '');
    assert.match(target.fileRefused, /^file path not safe: /);
    assert.deepEqual(target.frames, [{ function: 'readIt', lineno: 1, colno: 2, context_line: 'root:x' }]);
    assert.ok(!('filename' in target.frames[0]));
    assert.equal(target.culprit, 'readIt');
    const { buildPrompt } = require('../website/app/lib/heal/diagnose');
    assert.doesNotMatch(buildPrompt(target, null), /passwd/);
  });

  it('N4: a non-array `frames` is treated as no frames, never a 500', async () => {
    const sql = healOnlySql();
    const POST = load(sql);
    const payload = sentryPayload('n4');
    payload.data.issue.lastEvent.exception.values[0].stacktrace.frames = 'nope';
    const body = JSON.stringify(payload);
    const res = await POST(request(body, sign(body)));
    assert.equal(res.status, 200);
    assert.equal(res.body.observed, true);
    const target = JSON.parse(sql.state.healLog[0].target_json);
    assert.deepEqual(target.frames, []);
  });
});

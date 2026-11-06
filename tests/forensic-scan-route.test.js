'use strict';

// POST /api/v1/gates/forensic-scan: enqueue-and-answer, never an inline scan.
// Control pair: every rejection test has a valid request beside it that is
// accepted, and the no-inline-scan test proves the scan executor is wired in
// as a tripwire that WOULD fire (it is handed to the route's import map).

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadTsRoute } = require('./helpers/load-ts-route');
const lib = require('../website/app/lib/forensic-scan');

const ROUTE = 'app/api/v1/gates/forensic-scan/route.ts';
const GOOD = { repo_url: 'https://github.com/acme/widgets', ref: 'main' };

function harness({ auth = { ok: true, key: { id: 7, name: 'k', tier_allowed: 'quick' } }, rate = null, enqueue } = {}) {
  const state = { enqueued: [], calls: [], inlineScans: 0 };
  const mocks = {
    'next/server': { NextResponse: { json: (body, init = {}) => ({ body, status: init.status ?? 200, headers: init.headers || {} }) } },
    '@/app/lib/api-key': {
      authenticateApiKey: async () => auth,
      checkRateLimit: async () => rate,
      recordApiCall: async (c) => { state.calls.push(c); },
    },
    '@/app/lib/db': { getDb: () => 'sql' },
    '@/app/lib/scan-queue-store': {
      ensureScanQueueTable: async () => {},
      enqueueScan: enqueue || (async (o) => { state.enqueued.push(o); return { duplicate: false, id: 1 }; }),
    },
    '@/app/lib/scan-executor': { runScan: () => { state.inlineScans += 1; }, runScanDirect: () => { state.inlineScans += 1; } },
  };
  return { state, route: loadTsRoute(ROUTE, mocks) };
}
const req = (body) => ({ headers: new Headers(), json: async () => { if (body === undefined) throw new Error('bad'); return body; } });

describe('POST /api/v1/gates/forensic-scan', () => {
  test('202 happy path enqueues a forensic row scoped to the key and does not scan inline', async () => {
    const { state, route } = harness();
    const res = await route.POST(req(GOOD));
    assert.equal(res.status, 202);
    assert.match(res.body.id, /^scn_[0-9a-f]{18}$/);
    assert.equal(res.body.status, 'queued');
    assert.equal(res.body.poll_url, `/api/v1/scans/${res.body.id}`);
    assert.deepEqual(res.body.modules, ['forensicStub', 'errorSwallow']);
    assert.equal(state.enqueued.length, 1);
    const row = state.enqueued[0];
    assert.equal(row.host, 'api');
    assert.equal(row.triggeredBy, 'api_key:7');
    assert.equal(row.eventId, res.body.id);
    assert.equal(row.repository, 'acme/widgets');
    assert.deepEqual(row.metadata.modules, lib.FORENSIC_MODULES);
    assert.equal(row.metadata.url, GOOD.repo_url);
    assert.equal(row.metadata.ref, 'main');
    assert.equal(state.inlineScans, 0, 'no scan executes inside the request');
    assert.equal(state.calls[0].statusCode, 202);
  });

  test('ref is optional', async () => {
    const { state, route } = harness();
    const res = await route.POST(req({ repo_url: GOOD.repo_url }));
    assert.equal(res.status, 202);
    assert.equal(state.enqueued[0].metadata.ref, null);
  });

  for (const [name, body] of [
    ['missing repo_url', {}],
    ['non-string repo_url', { repo_url: 5 }],
    ['non-git host', { repo_url: 'https://evil.example/acme/widgets' }],
    ['http scheme', { repo_url: 'http://github.com/acme/widgets' }],
    ['internal address', { repo_url: 'https://127.0.0.1/acme/widgets' }],
    ['ref with traversal', { ...GOOD, ref: 'a/../b' }],
    ['ref with shell chars', { ...GOOD, ref: 'main; rm -rf /' }],
    ['array body', []],
  ]) {
    test(`400 on ${name}; nothing is enqueued`, async () => {
      const { state, route } = harness();
      const res = await route.POST(req(body));
      assert.equal(res.status, 400);
      assert.equal(res.body.code, 'BAD_REQUEST');
      assert.ok(res.body.error);
      assert.equal(state.enqueued.length, 0);
    });
  }

  test('400 on invalid JSON', async () => {
    const { state, route } = harness();
    const res = await route.POST(req(undefined));
    assert.equal(res.status, 400);
    assert.equal(state.enqueued.length, 0);
  });

  test('401 without a valid key; nothing is enqueued', async () => {
    const { state, route } = harness({ auth: { ok: false, status: 401, error: 'Missing API key' } });
    const res = await route.POST(req(GOOD));
    assert.equal(res.status, 401);
    assert.equal(res.body.code, 'AUTH_FAILED');
    assert.equal(state.enqueued.length, 0);
  });

  test('429 with Retry-After when rate limited', async () => {
    const { state, route } = harness({ rate: { status: 429, error: 'Rate limit exceeded' } });
    const res = await route.POST(req(GOOD));
    assert.equal(res.status, 429);
    assert.equal(res.headers['Retry-After'], '300');
    assert.equal(state.enqueued.length, 0);
  });

  test('503 (not a fake 202) when the queue write fails', async () => {
    const { route } = harness({ enqueue: async () => { throw new Error('db down'); } });
    const res = await route.POST(req(GOOD));
    assert.equal(res.status, 503);
    assert.equal(res.body.code, 'QUEUE_UNAVAILABLE');
  });

  test('503 when the queue reports the row was not recorded', async () => {
    const { route } = harness({ enqueue: async () => ({ duplicate: true, id: null }) });
    assert.equal((await route.POST(req(GOOD))).status, 503);
  });

  test('the route never imports the scan executor (static control)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'website', ROUTE), 'utf8');
    assert.doesNotMatch(src, /scan-executor|runScan|runEngineForTier/);
  });
});

describe('forensic-scan lib', () => {
  test('ruleIdOf reads a rule id and falls back to the module name', () => {
    assert.equal(lib.ruleIdOf('src/a.js:3 forensicStub:hollow-route returns []', 'forensicStub'), 'forensicStub:hollow-route');
    assert.equal(lib.ruleIdOf('src/a.js:3 empty catch', 'errorSwallow'), 'errorSwallow');
  });
  test('countBySeverity counts each severity', () => {
    assert.deepEqual(lib.countBySeverity([{ severity: 'error' }, { severity: 'error' }, { severity: 'warning' }, {}]), { error: 2, warning: 1, info: 1 });
  });
});

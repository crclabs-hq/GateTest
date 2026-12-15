'use strict';

/**
 * One health verdict (2026-11-22). Production answered `/api/status` `healthy: true` while
 * `/api/platform-status` said `healthy: false, healthReasons: ["deep_ai_not_ok"]` and
 * `/api/health/deep` said the AI check was down. `/api/status` reported "the variables are
 * set" under the word "healthy". Doctrine #4: one definition, imported; a shallower check
 * must not wear the same word.
 *
 * Both routes are loaded for real over the SAME readings (db / queue / ai / backups) and
 * must answer the same `healthy`, `healthReasons` and `healthNotes`. And liveness stays a
 * separate, always-true field, so a deploy or load check that only needs "is it serving"
 * does not start failing because a provider rejected a key.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadTsRoute, ROOT } = require('./helpers/load-ts-route');
const { loadHealthReader } = require('./helpers/platform-health-reader');
const { _mappers, summarisePublicStatus } = require('../website/app/lib/public-status.js');

const nextServer = { NextResponse: { json: (body, init) => ({ status: (init && init.status) || 200, body }) } };
const R = (s) => ({ status: s, latencyMs: 1, reason: 'x' });
const OK = { db: R('ok'), queue: R('ok'), ai: R('ok') };

function platformStatus(reader) {
  return loadTsRoute('app/api/platform-status/route.ts', {
    'next/server': nextServer,
    '@/app/lib/platform-siblings': { siblingUrlMap: () => ({}) },
    '@/app/lib/db': { getDb: () => ({}) },
    '@/app/lib/tallrig-push-event-store': { lastTallrigDeploy: () => null },
    '@/app/lib/pull-deploy-status': { readLastPullDeploy: () => ({ result: 'unknown' }) },
    '@/app/lib/engine-build': { buildStamp: () => ({ version: '1.0.0', commit: 'a'.repeat(40), builtAt: 'now' }) },
    '@/app/lib/db-health': { readOldestTransactionAge: async () => ({ checked: true }) },
    '@/app/lib/migrate/status': { readSchemaStatus: async () => ({ status: 'current' }) },
    '@/app/lib/migrate/adapter': { fromSql: () => ({}) },
    '@/app/lib/control/migrate': { readConsoleSchemaStatus: async () => ({ status: 'current' }) },
    '@/app/lib/platform-health-read': reader,
  }).GET();
}

function status(reader, authed) {
  return loadTsRoute('app/api/status/route.ts', {
    'next/server': nextServer,
    '@/app/lib/engine-build': { buildStamp: () => ({ version: '1.0.0', commit: 'a'.repeat(40), builtAt: 'now' }) },
    '@/app/lib/admin-auth': { isAdminRequestAsync: async () => false },
    '@/app/lib/admin-signin-posture': { adminSigninPosture: () => ({ note: 'fixture' }) },
    '@/app/lib/scan-worker': { isAuthorisedTick: () => authed },
    '@/app/lib/db': { getDb: () => ({}) },
    '@/app/lib/platform-health-read': reader,
  }).GET({ url: 'http://x/api/status', headers: { get: () => null } });
}

const CASES = {
  'ai down': { required: { ...OK, ai: R('down') } },
  'db down': { required: { ...OK, db: R('down') } },
  'all ok': { required: OK },
  'ai not checked (quiet day)': { required: { ...OK, ai: R('not-checked') } },
  'the readings cannot be made': { throws: true },
  'backups failed': { required: OK, backups: { status: 'failed' } },
};

describe('/api/status and /api/platform-status answer one verdict', () => {
  for (const [name, c] of Object.entries(CASES)) {
    it(`${name}: equal healthy, reasons and notes on both, and for an anonymous and an authorised caller`, async () => {
      const reader = () => loadHealthReader(c);
      const ps = (await platformStatus(reader())).body;
      const anon = (await status(reader(), false)).body;
      const authed = (await status(reader(), true)).body;
      for (const [who, body] of [['anonymous /api/status', anon], ['authorised /api/status', authed]]) {
        assert.equal(body.healthy, ps.healthy, `${who}: healthy`);
        assert.deepEqual(body.healthReasons, ps.healthReasons, `${who}: reasons`);
        assert.deepEqual(body.healthNotes, ps.healthNotes, `${who}: notes`);
      }
    });
  }

  it('the expected verdicts (a control: the cases above are not all the same answer)', async () => {
    const read = async (c) => (await status(loadHealthReader(c), false)).body;
    assert.deepEqual((await read(CASES['ai down'])).healthReasons, ['deep_ai_not_ok']);
    assert.equal((await read(CASES['ai down'])).healthy, false);
    assert.deepEqual((await read(CASES['db down'])).healthReasons, ['deep_db_not_ok']);
    assert.deepEqual(await read(CASES['all ok']).then((b) => [b.healthy, b.healthReasons, b.healthNotes]), [true, [], []]);
    const quiet = await read(CASES['ai not checked (quiet day)']);
    assert.deepEqual([quiet.healthy, quiet.healthNotes], [true, ['ai_unverified']]);
    const unreadable = await read(CASES['the readings cannot be made']);
    assert.deepEqual([unreadable.healthy, unreadable.healthReasons], [false, ['deep_health_unreadable']]);
  });
});

describe('liveness is its own field and does not follow a provider', () => {
  it('ai down: alive and ok stay true, and the HTTP status is the configuration readiness, unchanged by the outage', async () => {
    const down = await status(loadHealthReader(CASES['ai down']), false);
    const fine = await status(loadHealthReader(CASES['all ok']), false);
    assert.equal(down.body.alive, true);
    assert.equal(down.body.ok, true);
    assert.equal(down.body.healthy, false);
    assert.equal(fine.body.healthy, true);
    assert.equal(down.body.ready, fine.body.ready, 'readiness is about variables, not providers');
    assert.equal(down.status, fine.status, 'the deploy smoke reads this status; an AI outage must not change it');
    assert.equal(down.status, down.body.ready ? 200 : 503);
  });
  it('the readings cannot be made: still alive, never healthy', async () => {
    const b = (await status(loadHealthReader({ throws: true }), true)).body;
    assert.equal(b.alive, true);
    assert.equal(b.healthy, false);
  });
  it('the unauthenticated body still names no secret, queue or platform pointing (GT-02)', async () => {
    const b = (await status(loadHealthReader(CASES['ai down']), false)).body;
    assert.deepEqual(Object.keys(b).sort(), ['alive', 'checked_at', 'commit', 'healthNotes', 'healthReasons', 'healthy', 'ok', 'ready', 'salesPaused', 'version']);
  });
  it('the deploy smoke judges /api/status by HTTP status alone and never reads `healthy`', () => {
    const src = fs.readFileSync(path.join(ROOT, 'scripts/deploy/deploy-on-box.sh'), 'utf8');
    assert.match(src, /api\/status" "https:\/\/\$\{PUBLIC_HOST\}\/icon\.png"/);
    assert.doesNotMatch(src, /["']healthy["']|\.healthy\b/);
  });
});

describe('the public status page says what is wrong, from the same verdict', () => {
  const ai = (readiness) => _mappers.mapAi(readiness);
  it('ai down: degraded, in customer words, naming no vendor', () => {
    const r = ai({ ready: true, healthReasons: ['deep_ai_not_ok'], healthNotes: [] });
    assert.equal(r.state, 'degraded');
    assert.equal(r.detail, 'AI-assisted features are unavailable; scans without AI are unaffected.');
    assert.doesNotMatch(r.detail, /claude|anthropic|openai|gpt|fable|sonnet|opus|key/i);
  });
  it('control: healthy is operational; a quiet day and an unreadable verdict are unknown, never operational', () => {
    assert.equal(ai({ healthReasons: [], healthNotes: [] }).state, 'operational');
    assert.equal(ai({ healthReasons: [], healthNotes: ['ai_unverified'] }).state, 'unknown');
    assert.equal(ai({ healthReasons: ['deep_health_unreadable'], healthNotes: [] }).state, 'unknown');
    assert.equal(ai({ ready: true }).state, 'unknown');
    assert.equal(ai({ error: true }).state, 'unknown');
  });
  it('the summary carries the component, and a failing one makes the page partial, not major', () => {
    const base = { build: { version: '1.0.0', commit: 'abc1234', builtAt: '2026-11-22T00:00:00Z' }, readiness: { ready: true, healthReasons: ['deep_ai_not_ok'], healthNotes: [], missing_required: [], missing_important: [], invalid_placeholders: [] } };
    const s = summarisePublicStatus(base);
    const c = s.components.find((x) => x.name === 'AI-assisted features');
    assert.equal(c.state, 'degraded');
    assert.notEqual(s.overall, 'major');
  });
});

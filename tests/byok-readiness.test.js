'use strict';
/**
 * Health and readiness give one answer about a deliberately absent server AI key
 * (production 2026-11-30: /api/platform-status healthy with ai_byok while
 * /api/status answered 503 and /api/status/public "Major outage"). The routes
 * are loaded for real over the real catalogue, the real deep-health AI probe and
 * the real public mapper; only the database, the build stamp and the outside
 * network are stubbed.
 */
const { describe, it, after, afterEach, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadTsTree } = require('./helpers/load-ts-tree');
const { makeTempDir } = require('./helpers/tmp-dir');
const catalogue = require('../website/app/lib/env-catalogue');
const dbFreshConnect = require('../website/app/lib/db-fresh-connect');

const KEY = 'sk-ant-api03-' + 'x7Kq'.repeat(20); // gluecron:allow-secret — fake fixture value retired-ok
const BASE = {
  DATABASE_URL: 'postgres://gt:pw9Xq2@db.internal:5432/gatetest', // gluecron:allow-secret — fake fixture value retired-ok
  SESSION_SECRET: 'q8Zr2vLm4Tn6Yp1Wc3Xb5Kd7Hf9Js0Ga', // gluecron:allow-secret — fake fixture value retired-ok
  STRIPE_SECRET_KEY: 'sk_test_' + '51HxQ2kLmN3pR4sT5uV6wX7yZ8aB9cD0eF', // gluecron:allow-secret — fake fixture value retired-ok
  NEXT_PUBLIC_BASE_URL: 'https://gatetest.example',
  GATETEST_SALES_PAUSED: '0', // sales open: the payment key is required, as the counts below assume
  CRON_SECRET: 'q8Zr2vLm4Tn6Yp1Wc3Xb5Kd7Hf9Js0Gb', // gluecron:allow-secret — fake fixture value retired-ok
};
const BYOK = { ...BASE, GATETEST_AI_MODE: 'byok' };

const realEnv = { ...process.env };
const realFetch = global.fetch;
const setEnv = (env) => {
  for (const k of [...Object.keys(process.env)]) if (/^(ANTHROPIC|AI_|GATETEST_|CRON_|DATABASE_|SESSION_|STRIPE_|NEXT_PUBLIC_)/.test(k)) delete process.env[k];
  Object.assign(process.env, env);
};
beforeEach(() => { global.fetch = async () => { throw new Error('no network in this test'); }; });
afterEach(() => { global.fetch = realFetch; });
after(() => { for (const k of Object.keys(process.env)) if (!(k in realEnv)) delete process.env[k]; Object.assign(process.env, realEnv); });

const NextResponse = { json: (body, init) => ({ status: (init && init.status) || 200, body, json: async () => body }) };
class NextRequest { constructor(url, init = {}) { this.url = url; this.headers = new Headers(init.headers); } }
const MOCKS = {
  'next/server': { NextRequest, NextResponse },
  'next/cache': { unstable_cache: (fn) => fn },
  '@/app/lib/db': { getDb: () => async () => [{ one: 1 }] },
  '@/app/lib/db-fresh-connect': { probeFreshConnection: async () => ({ ok: true }), redactDbError: dbFreshConnect.redactDbError },
  '@/app/lib/admin-auth': { isAdminRequestAsync: async () => false },
  '@/app/lib/admin-signin-posture': { adminSigninPosture: () => ({ note: 'fixture' }) },
  '@/app/lib/engine-build': { buildStamp: () => ({ version: '1.0.0', commit: 'a'.repeat(40), builtAt: new Date().toISOString() }) },
  '@/app/lib/backup-status': { readBackupStatus: () => ({ status: 'ok' }) },
  '@/app/lib/control/stores/self-scan': { latest: async () => ({ persistence: { state: 'ok' }, run: null }) },
  '@/app/lib/scan-queue-store': { getQueueStats: async () => ({ queued: 0, running: 0, dead: 0, oldest_queued_age_s: null, recent: { checked: true, done: 5, dead: 0 } }) },
};
const load = (f) => loadTsTree(f, MOCKS);

/** Every surface's answer for one environment. */
async function surfaces(env) {
  setEnv(env);
  const status = load('app/api/status/route.ts');
  const anon = await status.GET(new NextRequest('http://x/api/status'));
  const full = await status.GET(new NextRequest('http://x/api/status', { headers: { authorization: `Bearer ${BASE.CRON_SECRET}` } }));
  const pub = (await load('app/api/status/public/route.ts').GET()).body;
  const ai = (await load('app/lib/health-deep.ts').getRequiredCheckResults()).ai;
  const comp = (n) => pub.components.find((c) => c.name === n).state;
  return { anon, full, ai, pub, api: comp('API'), aiState: comp('AI-assisted features'), overview: load('app/lib/admin-overview-env.ts').secretsFacts() };
}

describe('byok + no key', () => {
  it('ready 200 on both bodies, healthy with ai_byok, and no public outage', async () => {
    const s = await surfaces(BYOK);
    assert.deepEqual([s.anon.status, s.anon.body.ready, s.full.status, s.full.body.ready], [200, true, 200, true]);
    assert.deepEqual(s.full.body.missing_required, []);
    assert.ok(!s.full.body.missing_important.some((m) => m.name === 'AI_API_KEY'));
    assert.ok(s.full.body.missing_optional.includes(catalogue.catalogueId('ANTHROPIC_API_KEY')), 'said as optional, not hidden');
    assert.deepEqual([s.full.body.summary.required_set, s.full.body.summary.required_total], [4, 4]);
    assert.ok(s.anon.body.healthNotes.includes('ai_byok') && !s.anon.body.healthReasons.includes('deep_ai_not_ok'), JSON.stringify(s.anon.body));
    assert.ok(!s.anon.body.healthReasons.includes('deep_db_not_ok'), JSON.stringify(s.anon.body));
    assert.notEqual(s.api, 'down');
    assert.equal(s.aiState, 'paused');
    assert.doesNotMatch(s.pub.headline, /outage/i);
    assert.deepEqual(s.overview.required, { set: 4, total: 4 });
  });

  it('a placeholder key is no key, on both sides, and is still named as filler', async () => {
    const s = await surfaces({ ...BYOK, ANTHROPIC_API_KEY: 'sk-ant-...' });
    assert.equal(s.full.status, 200);
    assert.equal(s.ai.status, 'not-checked');
    assert.ok(s.full.body.invalid_placeholders.some((p) => p.name === catalogue.catalogueId('ANTHROPIC_API_KEY')));
  });

  it('CONTROL: another required variable missing is 503', async () => {
    const { SESSION_SECRET: _drop, ...env } = BYOK;
    const s = await surfaces(env);
    assert.deepEqual([s.anon.status, s.full.status, s.api], [503, 503, 'down']);
    assert.deepEqual(s.full.body.missing_required.map((m) => m.name), ['SESSION_SECRET']);
  });
});

describe('the key stays required', () => {
  for (const [name, env] of [['no flag', BASE], ['flag misspelt', { ...BASE, GATETEST_AI_MODE: 'byok-ish' }]]) {
    it(`${name} + no key: 503, AI down, API down in public`, async () => {
      const s = await surfaces(env);
      assert.deepEqual([s.anon.status, s.full.status, s.ai.status, s.api], [503, 503, 'down', 'down']);
      assert.deepEqual(s.full.body.missing_required.map((m) => m.name), [catalogue.catalogueId('ANTHROPIC_API_KEY')]);
      assert.deepEqual(s.overview.required, { set: 4, total: 5 });
      assert.match(s.pub.headline, /outage/i);
    });
  }
  it('flag + a gateway address: the key is required as before', () => {
    const r = catalogue.ready({ ...BYOK, AI_BASE_URL: 'https://gateway.internal/v1' });
    assert.deepEqual([r.ready, r.missing.map((m) => m.name)], [false, ['ANTHROPIC_API_KEY']]);
  });
  it('a real key with the flag: required, set, ready, and judged as a key', async () => {
    const s = await surfaces({ ...BYOK, ANTHROPIC_API_KEY: KEY });
    assert.deepEqual([s.full.status, s.full.body.summary.required_total], [200, 5]);
    assert.ok(!s.anon.body.healthNotes.includes('ai_byok'), 'the flag does not hide a configured key');
  });
});

describe('one definition and the tier it shows', () => {
  it('health and readiness read the same function; tier and catalogue follow it', () => {
    const src = (f) => fs.readFileSync(path.join(__dirname, '..', 'website', 'app', f), 'utf8');
    for (const f of ['lib/health-deep.ts', 'api/admin/health/route.ts']) assert.match(src(f), /catalogue\.serverAiOff\(/, f);
    for (const f of ['lib/health-deep.ts', 'api/admin/health/route.ts', 'api/status/route.ts']) assert.doesNotMatch(src(f), /aiModeByok/, f);
    setEnv(BYOK);
    assert.equal(catalogue.tierOf('ANTHROPIC_API_KEY'), 'optional');
    setEnv(BASE);
    assert.equal(catalogue.tierOf('ANTHROPIC_API_KEY'), 'required');
    assert.equal(catalogue.tierOf('NOT_A_NAME'), null);
  });
  it('/admin/secrets shows the tier the rest of the product uses', async () => {
    const dir = makeTempDir('gt-byok-');
    const { buildListing } = require('../website/app/lib/secrets/panel');
    const store = { status: () => ({}), list: async () => [], allAudit: async () => [], get: async () => undefined };
    const tier = async (env) => { setEnv(env); return JSON.stringify(await buildListing({ store, runtimeEnv: env, appEnv: new Map(), unitEnvFile: path.join(dir, 'none') })).match(/"name":"ANTHROPIC_API_KEY","tier":"(\w+)"/)[1]; };
    assert.equal(await tier(BYOK), 'optional');
    assert.equal(await tier(BASE), 'required');
  });
});

describe('server AI call sites without a key say so (the watch tick: tests/watch-tick-honest-states.test.js)', () => {
  const src = (f) => fs.readFileSync(path.join(__dirname, '..', 'website', 'app', 'api', f), 'utf8');
  it('the reply drafter is not checked (503), the forensic fallback says the diagnosis did not run', () => {
    // community.draft (renamed from launch.draft in ADR-038 Stage 5 / GT-C.40) refuses before queueing a job without a key.
    const draft = fs.readFileSync(path.join(__dirname, '..', 'website', 'app', 'lib', 'control', 'actions', 'community.ts'), 'utf8');
    assert.match(draft, /process\.env\.ANTHROPIC_API_KEY[\s\S]{0,200}notChecked\("Not checked: no server AI key is configured"\)/);
    assert.match(draft, /name:\s*COMMUNITY_DRAFT_ACTION[\s\S]{0,120}stepUp:\s*true,\s*effects:\s*\["spends"\]/);
    assert.match(src('scan/server-fix/route.ts'), /forensicAllowed \? \{ notChecked:/);
  });
});

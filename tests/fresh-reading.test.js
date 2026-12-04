'use strict';

// No health or status surface returns a reading older than its bound as current (website/app/lib/fresh-reading.js).
// The fake cache behaves like Next's unstable_cache: a stale entry is served FIRST and re-read behind the answer.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadTsRoute } = require('./helpers/load-ts-route');
const { freshReading, configMarker } = require('../website/app/lib/fresh-reading');
const { composeHealth, runChecks } = require('../website/app/lib/health-composite');

const tick = () => new Promise((ok) => setImmediate(ok));

/** unstable_cache over a fake clock; `broken` makes the store itself throw. */
function nextCache(clock, opts = {}) {
  const store = new Map();
  const cache = (fn, keys, { revalidate }) => async (...args) => {
    if (opts.broken) throw new Error('incremental cache missing');
    const key = JSON.stringify([keys, args]);
    const hit = store.get(key);
    const write = (value) => { store.set(key, { value: JSON.stringify(value), at: clock.t }); return value; };
    if (!hit) return write(await fn(...args));
    if (clock.t - hit.at > revalidate * 1000) fn(...args).then(write, () => {});
    return JSON.parse(hit.value);
  };
  cache.store = store;
  return cache;
}

function setup(measureOf, over = {}) {
  const clock = { t: 1_700_000_000_000 };
  const calls = { n: 0 };
  const env = {};
  const cache = nextCache(clock, over);
  const read = freshReading({ cache, key: 'k', ttlSeconds: 30, maxAgeMs: 30_000, ceilingMs: over.ceilingMs || 500, now: () => clock.t, env, measure: () => { calls.n += 1; return measureOf(calls.n, clock); } });
  return { clock, calls, env, cache, read };
}

describe('freshReading: the age bound (fake clock)', () => {
  it('the incident: a reading 330 s old is never returned; a new one is measured and returned', async () => {
    const s = setup(async (n) => (n === 1 ? 'Major outage' : 'operational'));
    assert.equal((await s.read()).value, 'Major outage');
    s.clock.t += 330_000;
    assert.deepEqual(await s.read(), { value: 'operational', at: s.clock.t, notChecked: null });
  });
  it('CONTROL inside the bound the stored reading is served, with the time it was MEASURED', async () => {
    const s = setup(async (n) => n);
    const t0 = s.clock.t;
    await s.read();
    s.clock.t += 30_000;
    assert.deepEqual(await s.read(), { value: 1, at: t0, notChecked: null });
    assert.equal(s.calls.n, 1);
  });
  it('one millisecond past the bound is past it', async () => {
    const s = setup(async (n) => n);
    await s.read();
    s.clock.t += 30_001;
    assert.equal((await s.read()).value, 2);
  });
  it('single flight: ten readers past the bound, and the background re-read, share one measurement', async () => {
    const s = setup(async (n) => { await tick(); return n; });
    await s.read();
    s.clock.t += 120_000;
    const all = await Promise.all(Array.from({ length: 10 }, () => s.read()));
    assert.ok(all.every((r) => r.value === 2));
    assert.equal(s.calls.n, 2);
  });
  it('a measurement that fails past the bound is not checked, with the age and the time of the last reading', async () => {
    const s = setup(async (n) => { if (n > 1) throw new Error('db gone'); return 'operational'; });
    const t0 = s.clock.t;
    await s.read();
    s.clock.t += 330_000;
    const r = await s.read();
    assert.equal(r.value, null);
    assert.equal(r.at, t0);
    assert.equal(r.notChecked, 'not checked: a new reading could not be taken and the last reading is 330 s old');
  });
  it('a hung measurement ends at its ceiling and releases the flight', async () => {
    const s = setup((n) => (n === 2 ? new Promise(() => {}) : Promise.resolve(n)), { ceilingMs: 30 });
    await s.read();
    s.clock.t += 60_000;
    assert.equal((await s.read()).value, null);
    assert.equal((await s.read()).value, 3);
  });
  it('a first measurement that fails is tried once, not twice, and says there is no earlier reading', async () => {
    const s = setup(async () => { throw new Error('x'); });
    const r = await s.read();
    assert.deepEqual([r.value, s.calls.n, r.at], [null, 1, s.clock.t]);
    assert.match(r.notChecked, /no earlier reading/);
  });
  it('a broken cache layer still measures; a reading from the future or without a time is never current', async () => {
    const broken = setup(async (n) => n, { broken: true });
    assert.equal((await broken.read()).value, 1);
    const s = setup(async (n) => n);
    await s.read();
    s.clock.t -= 60_000;
    assert.equal((await s.read()).value, 2);
    for (const [k, v] of s.cache.store) s.cache.store.set(k, { ...v, value: '{"value":"old shape"}' });
    assert.equal((await s.read()).value, 3);
  });
});

describe('freshReading: keyed by the AI configuration', () => {
  it('a key added, changed or removed, or BYOK switched, is seen at once; CONTROL an unrelated variable is not a change', async () => {
    const s = setup(async (n) => n);
    const seen = [];
    for (const change of [{}, { ANTHROPIC_API_KEY: 'a' }, { ANTHROPIC_API_KEY: 'b' }, { ANTHROPIC_API_KEY: '', GATETEST_AI_MODE: 'byok' }, { AI_BASE_URL: 'https://gw.example/' }, { UNRELATED: '1' }]) {
      Object.assign(s.env, change);
      seen.push((await s.read()).value);
    }
    assert.deepEqual(seen, [1, 2, 3, 4, 5, 5]);
  });
  it('the marker never carries the key, or an unsalted digest of it', () => {
    const key = 'fixture-key-value';
    const m = configMarker({ ANTHROPIC_API_KEY: key });
    assert.match(m, /^[0-9a-f]{16}$/);
    assert.equal(m, configMarker({ ANTHROPIC_API_KEY: key }));
    assert.ok(!m.includes(key));
    const other = require('node:child_process').execFileSync(process.execPath, ['-e', `process.stdout.write(require(${JSON.stringify(require.resolve('../website/app/lib/fresh-reading'))}).configMarker({ANTHROPIC_API_KEY:${JSON.stringify(key)}}))`], { encoding: 'utf8' });
    assert.notEqual(other, m, 'salted per process, so it cannot be compared offline');
  });
});

describe('checkedAt is when the reading was taken', () => {
  it('composeHealth: the run time, not the response time; a check with an older reading says so itself; nothing measured is null', async () => {
    const at = Date.parse('2026-11-30T09:24:26Z');
    const old = '2026-11-30T09:15:00.000Z';
    const ok = async () => ({ status: 'ok', reason: 'fine' });
    const r = await runChecks({ db: ok, queue: ok, ai: async () => ({ status: 'ok', reason: 'fine', checkedAt: old }) }, { now: () => at });
    const v = composeHealth(r);
    assert.equal(v.checkedAt, '2026-11-30T09:24:26.000Z');
    assert.equal(v.checks.db.checkedAt, '2026-11-30T09:24:26.000Z');
    assert.equal(v.checks.ai.checkedAt, old);
    assert.equal(composeHealth({}).checkedAt, null);
  });
});

/** Load a real reader with Next's cache replaced by a store that holds `entry` for every key. */
const heldCache = (entry) => () => async () => entry;

describe('the surfaces', () => {
  const load = (rel, extra) => loadTsRoute(rel, {
    '@/app/lib/db': { getDb: () => async () => [{ one: 1, last_activity: null, last: null }] },
    '@/app/lib/scan-queue-store': { getQueueStats: async () => ({ queued: 0, running: 0, done: 0, dead: 0, oldest_queued_age_s: null }) },
    ...extra,
  });
  it('/api/health/deep: an entry 330 s old is measured again; CONTROL one 10 s old is served with its own time', async () => {
    const saved = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      const stored = (age) => ({ at: Date.now() - age, value: { db: { status: 'ok', reason: 'stored', checkedAt: new Date(Date.now() - age).toISOString() } } });
      const stale = load('app/lib/health-deep.ts', { 'next/cache': { unstable_cache: heldCache(stored(330_000)) } });
      assert.equal((await stale.getRequiredCheckResults()).db.reason, 'database not configured');
      const entry = stored(10_000);
      const fresh = load('app/lib/health-deep.ts', { 'next/cache': { unstable_cache: heldCache(entry) } });
      const r = await fresh.getRequiredCheckResults();
      assert.equal(r.db.reason, 'stored');
      assert.equal(composeHealth(r).checkedAt, entry.value.db.checkedAt);
    } finally { if (saved !== undefined) process.env.DATABASE_URL = saved; }
  });
  it('a health reading that cannot be taken is not-checked with the age, never ok', async () => {
    const at = Date.now() - 330_000;
    const mod = load('app/lib/health-deep.ts', {
      'next/cache': { unstable_cache: heldCache({ at, value: {} }) },
      '@/app/lib/health-composite': { ...require('../website/app/lib/health-composite'), runChecks: async () => { throw new Error('x'); } },
    });
    const v = composeHealth(await mod.getRequiredCheckResults());
    assert.equal(v.checks.db.status, 'not-checked');
    assert.match(v.checks.db.reason, /last reading is 33\d s old/);
    assert.equal(v.checkedAt, new Date(at).toISOString());
    assert.equal(v.ok, false);
  });
  it('the AI provider answer: past 15 min it is asked again; CONTROL inside, the check carries the time it was asked', async () => {
    const saved = { ...process.env };
    const realFetch = global.fetch;
    delete process.env.ANTHROPIC_API_KEY;
    Object.assign(process.env, { AI_BASE_URL: 'http://127.0.0.1:4141/v1', DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/x_test' });
    global.fetch = async () => ({ status: 200, text: async () => '{}' });
    try {
      const ai = async (age) => {
        const at = Date.now() - age;
        const unstable_cache = (fn, keys) => (keys[0].startsWith('health-ai') ? async () => ({ at, value: 'dead' }) : fn);
        return { at, r: (await load('app/lib/health-deep.ts', { 'next/cache': { unstable_cache } }).getRequiredCheckResults()).ai };
      };
      const kept = await ai(600_000);
      assert.deepEqual([kept.r.status, kept.r.checkedAt], ['down', new Date(kept.at).toISOString()]);
      const asked = await ai(1_000_000);
      assert.equal(asked.r.status, 'ok');
      assert.ok(Date.now() - Date.parse(asked.r.checkedAt) < 60_000);
    } finally {
      global.fetch = realFetch;
      for (const k of ['ANTHROPIC_API_KEY', 'AI_BASE_URL', 'DATABASE_URL']) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    }
  });
  const loadPublic = (entry, mapper) => load('app/lib/public-status-collect.ts', {
    'next/cache': { unstable_cache: heldCache(entry) },
    'next/server': { NextRequest: class {} },
    '@/app/api/status/route': { GET: async () => { throw new Error('not in this fixture'); } },
    ...(mapper ? { '@/app/lib/public-status': mapper } : {}),
  });
  it('/api/status/public and /status: "Major outage" 330 s old is not served; CONTROL 10 s old is', async () => {
    const realFetch = global.fetch;
    global.fetch = async () => { throw new Error('no network in this fixture'); };
    try {
      const entry = (age) => ({ at: Date.now() - age, value: { headline: 'Major outage', components: [] } });
      assert.notEqual((await loadPublic(entry(330_000)).getPublicStatus()).headline, 'Major outage');
      assert.equal((await loadPublic(entry(10_000)).getPublicStatus()).headline, 'Major outage');
      const real = require('../website/app/lib/public-status');
      const at = Date.now() - 330_000;
      const broken = { ...real, summarisePublicStatus: (x) => { if (Object.keys(x).length) throw new Error('x'); return real.summarisePublicStatus(x); } };
      const s = await loadPublic({ at, value: {} }, broken).getPublicStatus();
      assert.equal(s.checkedAt, new Date(at).toISOString());
      const queue = s.components.find((c) => c.name === 'Hosted scans');
      assert.deepEqual([queue.state, queue.checkedAt], ['unknown', s.checkedAt]);
      assert.match(queue.detail, /^not checked: .* 33\d s old\.$/);
    } finally { global.fetch = realFetch; }
  });
  it('every unstable_cache in the site goes through the one helper, and no status answer may be kept by a proxy', () => {
    const root = path.join(__dirname, '..', 'website', 'app');
    for (const f of fs.readdirSync(root, { recursive: true })) {
      if (!/\.(ts|tsx|js)$/.test(f)) continue;
      const src = fs.readFileSync(path.join(root, f), 'utf8');
      assert.doesNotMatch(src, /unstable_cache\(\s*(async|\(|function|[a-z]\w*\s*[,)])/, `${f} calls unstable_cache directly`);
    }
    for (const f of ['api/health/deep/route.ts', 'api/status/public/route.ts']) assert.match(fs.readFileSync(path.join(root, f), 'utf8'), /"cache-control": "no-store"/);
  });
});

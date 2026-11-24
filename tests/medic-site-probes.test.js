// =============================================================================
// MEDIC SITE PROBES — website/app/lib/medic/site-probes.js
// =============================================================================
// ADR-028 Stage 1a. Every requested inventory entry is probed over loopback, a
// slice per tick. Control pairs (Doctrine 3): a page that renders its error
// boundary fails and one that renders passes; a mount probe passes on a refusal
// and fails on an answer; with a planted 20-minute-old queued row the slice
// backs off and with the row gone it runs; a non-loopback base is not checked
// and a loopback one is; the ticks are requested with no credential at all.
// =============================================================================

'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const probes = require('../website/app/lib/medic/site-probes');
const inventory = require('../website/app/lib/medic/inventory');
const store = require('../website/app/lib/medic/store');
const dashboard = require('../website/app/lib/medic/dashboard');
const { runMedicSweep } = require('../website/app/lib/medic/run');
const { makeMockSql } = require('./medic-store.test');
const { withQueue, healthyDeps, deepHealth } = require('./helpers/medic-deps');
const ledger = require('./helpers/schema-ledger');

beforeEach(() => ledger.at(1));
afterEach(() => ledger.reset());

const INV = inventory.loadInventory();
const LIST = inventory.probeable(INV);
const BY_REQUEST = new Map(LIST.map((e) => [e.request, e]));
const NOW = new Date('2026-11-21T12:00:00Z');
const BASE = 'http://127.0.0.1:3000';

/** A fake guardedFetch that answers each requested entry as a healthy site would, and records every call. */
function fakeSite({ answer, tickMs = 0, clock } = {}) {
  const calls = [];
  async function guardedFetch(url, init, opts) {
    const request = url.slice(BASE.length);
    calls.push({ url, request, init, opts });
    if (clock) clock.t += tickMs;
    if (answer) {
      const custom = answer(request);
      if (custom) return { response: { status: custom.status, text: async () => custom.body || '' }, url, hops: 0 };
    }
    if (request === '/api/health/deep') return { response: { status: 200, text: async () => JSON.stringify(deepHealth()) }, url, hops: 0 };
    const e = BY_REQUEST.get(request);
    const status = !e ? 404 : (e.gate ? e.expectGateOff : e.expect)[0];
    const body = !e ? '' : e.probe === 'page' ? '<html><body>ok</body></html>' : e.jsonKey ? JSON.stringify({ [e.jsonKey]: 1 }) : '{}';
    return { response: { status, text: async () => body }, url, hops: 0 };
  }
  return { guardedFetch, calls };
}

function depsFor(sql, site, extra = {}) {
  return { sql, now: NOW, siteBase: BASE, guardedFetch: site.guardedFetch, allowNonProduction: true, ...extra };
}

describe('probe verdicts (control pairs)', () => {
  const page = { id: 'page:/p', probe: 'page', request: '/p', expect: [200] };
  const gated = { id: 'page:/admin', probe: 'page', request: '/admin', expect: [200, 302, 401] };
  const mount = { id: 'route:/api/m', probe: 'mount', request: '/api/m', expect: [400, 401, 403, 405] };
  const read = { id: 'route:/api/r', probe: 'read', request: '/api/r', expect: [200], jsonKey: 'status' };
  const run = (entry, res) => probes.probeEntry(entry, async () => res);

  it('a page that renders its error boundary fails; one that renders with its marker passes', async () => {
    assert.equal((await run(page, { status: 200, text: '<html><body id="__next_error__">x</body></html>', ms: 5 })).status, 'fail');
    assert.equal((await run(page, { status: 200, text: '<html><body>Application error: a server-side exception has occurred</body></html>', ms: 5 })).status, 'fail');
    assert.equal((await run(page, { status: 200, text: '{"not":"a document"}', ms: 5 })).status, 'fail');
    assert.equal((await run(page, { status: 200, text: '<html><body>fine</body></html>', ms: 5 })).status, 'pass');
  });

  it('a 5xx fails; a gated page may redirect; a public page may not', async () => {
    assert.equal((await run(page, { status: 500, text: '', ms: 5 })).evidence.class, 'wrong-status');
    assert.equal((await run(gated, { status: 302, text: '', ms: 5 })).status, 'pass');
    assert.equal((await run(page, { status: 302, text: '', ms: 5 })).status, 'fail');
  });

  it('a mount probe passes on a refusal and FAILS when the route answers without a credential', async () => {
    assert.equal((await run(mount, { status: 401, text: '', ms: 5 })).status, 'pass');
    assert.equal((await run(mount, { status: 405, text: '', ms: 5 })).status, 'pass');
    const open = await run(mount, { status: 200, text: '{}', ms: 5 });
    assert.equal(open.status, 'fail');
    assert.equal(open.evidence.class, 'guard-missing');
    assert.equal((await run(mount, { status: 404, text: '', ms: 5 })).status, 'fail');
  });

  it('a read needs its status and its JSON key', async () => {
    assert.equal((await run(read, { status: 200, text: '{"status":"ok"}', ms: 5 })).status, 'pass');
    assert.equal((await run(read, { status: 200, text: '{"other":1}', ms: 5 })).evidence.class, 'wrong-shape');
    assert.equal((await run(read, { status: 200, text: '<html>', ms: 5 })).status, 'fail');
  });

  it('a timeout or an abort is not checked, never a pass; a refused connection is a fail', async () => {
    const timeout = await run(page, { timedOut: true, ms: 2500 });
    assert.equal(timeout.status, 'not_checked');
    assert.match(timeout.reason, /no answer within/);
    assert.equal((await run(page, { timedOut: true, aborted: true, ms: 5 })).reason, 'aborted by the tick budget');
    const down = await run(page, { error: 'ECONNREFUSED', ms: 1 });
    assert.equal(down.status, 'fail');
    assert.equal(down.evidence.class, 'unreachable');
  });

  it('a declared or unit entry is never requested', async () => {
    let called = false;
    const v = await probes.probeEntry({ id: 'x', probe: 'declared', request: '/x' }, async () => { called = true; return {}; });
    assert.equal(v.status, 'not_checked');
    assert.equal(called, false);
  });
});

describe('the target is loopback only, and no request carries a credential', () => {
  it('control: only http loopback bases are accepted', () => {
    for (const ok of ['http://127.0.0.1:3000', 'http://localhost:3000', 'http://[::1]:3000']) assert.equal(probes.isLoopbackBase(ok), true, ok);
    for (const bad of ['https://gatetest.io', 'http://10.0.1.1:3000', 'http://169.254.169.254', 'https://127.0.0.1:3000', 'http://127.0.0.1.evil.test', 'not a url']) assert.equal(probes.isLoopbackBase(bad), false, bad);
  });

  it('a non-loopback base makes zero requests and says not checked; a loopback one probes', async () => {
    const site = fakeSite();
    const refused = await probes.runSiteSlice(depsFor(withQueue(makeMockSql()), site, { siteBase: 'https://gatetest.io' }));
    assert.equal(refused.ran, false);
    assert.match(refused.reason, /not loopback/);
    assert.deepEqual(site.calls, []);
    const ran = await probes.runSiteSlice(depsFor(withQueue(makeMockSql()), site));
    assert.equal(ran.ran, true);
    assert.ok(site.calls.length > 0);
  });

  it('every request goes through guardedFetch with the own-machine opt-out, a fixed header set and no secret', async () => {
    const secret = 'cron-secret-value-9f3a';
    const site = fakeSite();
    const deps = depsFor(withQueue(makeMockSql()), site, { env: { CRON_SECRET: secret, ADMIN_TOKEN: 'admin-token-value-77' } });
    await probes.runSiteSlice(deps);
    assert.ok(site.calls.length > 0);
    for (const c of site.calls) {
      assert.deepEqual(Object.keys(c.init.headers).sort(), ['accept', 'user-agent']);
      assert.equal(c.init.method, 'GET');
      assert.deepEqual(c.opts, { allowPrivateNetwork: true, follow: false });
      assert.ok(!JSON.stringify(c.init.headers).includes(secret));
      assert.ok(c.url.startsWith(`${BASE}/`));
    }
    assert.ok(!JSON.stringify(site.calls.map((c) => [c.url, c.init.headers])).includes('admin-token-value-77'));
  });

  it('the tick routes are requested with no credential and expect a 401; nothing declared or unit is ever requested', async () => {
    const site = fakeSite();
    const sql = withQueue(makeMockSql());
    for (let i = 0; i < probes.SLICES_PER_CYCLE; i += 1) {
      await probes.runSiteSlice(depsFor(sql, site, { clock: () => 1_000_000 + i * 60_000 }));
    }
    const asked = new Set(site.calls.map((c) => c.request));
    for (const tick of ['/api/watches/tick', '/api/scan/worker/tick']) {
      assert.ok(asked.has(tick), `${tick} must be mount-probed`);
      assert.ok(BY_REQUEST.get(tick).expect.includes(401));
    }
    const never = INV.entries.filter((e) => !inventory.REQUESTED_CLASSES.includes(e.probe)).map((e) => e.request || e.path);
    for (const p of never) assert.ok(!asked.has(p), `${p} is declared or a unit and must never be requested`);
    for (const p of ['/api/auth/callback', '/api/badge', '/api/auth/gluecron', '/api/github/callback']) assert.ok(!asked.has(p), p); // retired-ok: real route path
  });
});

describe('rotation covers the whole inventory within the budget', () => {
  it('six slices request every probeable entry once; none is larger than a sixth', async () => {
    const site = fakeSite();
    const sql = withQueue(makeMockSql());
    const seen = new Set();
    const size = Math.ceil(LIST.length / probes.SLICES_PER_CYCLE);
    for (let i = 0; i < probes.SLICES_PER_CYCLE; i += 1) {
      const before = site.calls.length;
      const r = await probes.runSiteSlice(depsFor(sql, site, { clock: () => 5_000_000 + i * 600_000 }));
      assert.equal(r.ran, true);
      assert.ok(r.probed <= size);
      for (const c of site.calls.slice(before)) if (c.request !== '/api/health/deep' || LIST.some((e) => e.request === c.request)) seen.add(c.request);
    }
    const missed = LIST.filter((e) => !seen.has(e.request));
    assert.deepEqual(missed.map((e) => e.id), []);
    console.log(`rotation: ${LIST.length} probeable entries, ${size} per slice, ${probes.SLICES_PER_CYCLE} slices`);
  });

  it('a slice cut short by its time budget advances the cursor only by what it probed, so no entry is skipped', async () => {
    const clock = { t: 0 };
    const site = fakeSite({ clock, tickMs: 50 });
    const sql = withQueue(makeMockSql());
    const seen = new Set();
    let slices = 0;
    while (seen.size < LIST.length && slices < 60) {
      clock.t += 100_000;
      const before = site.calls.length;
      const r = await probes.runSiteSlice(depsFor(sql, site, { clock: () => clock.t, siteBudgetMs: 300 }));
      assert.equal(r.ran, true);
      assert.ok(r.probed < Math.ceil(LIST.length / probes.SLICES_PER_CYCLE), 'the budget, not the slice size, cut it');
      for (const c of site.calls.slice(before)) if (BY_REQUEST.has(c.request)) seen.add(c.request);
      slices += 1;
    }
    assert.equal(seen.size, LIST.length);
  });

  it('an aborted tick probes nothing and does not advance the cursor', async () => {
    const site = fakeSite();
    const sql = withQueue(makeMockSql());
    const ac = new AbortController();
    ac.abort();
    const r = await probes.runSiteSlice(depsFor(sql, site, { signal: ac.signal }));
    assert.equal(r.probed, 0);
    assert.equal(sql.state.controls.get(store.CONTROL_SITE_CURSOR).split(':')[0], '0');
  });
});

describe('back-off under load (control pair)', () => {
  it('a 20-minute-old queued row: backing off, no page or route requested, the reason is recorded', async () => {
    const site = fakeSite();
    const sql = withQueue(makeMockSql(), { queued: 4, oldestSeconds: 20 * 60 });
    const r = await probes.runSiteSlice(depsFor(sql, site));
    assert.equal(r.ran, false);
    assert.equal(r.state, 'not_checked');
    assert.match(r.reason, /^backing off, oldest queued scan is 20 min old/);
    assert.deepEqual(site.calls, []);
    assert.match(JSON.parse(sql.state.controls.get(store.CONTROL_SITE_LAST)).reason, /backing off/);
  });

  it('control: with the row gone the same slice runs', async () => {
    const site = fakeSite();
    const sql = withQueue(makeMockSql(), { queued: 0, oldestSeconds: null });
    assert.equal((await probes.runSiteSlice(depsFor(sql, site))).ran, true);
    const sql2 = withQueue(makeMockSql(), { queued: 1, oldestSeconds: 14 * 60 });
    assert.equal((await probes.runSiteSlice(depsFor(sql2, fakeSite()))).ran, true);
  });

  it('the stuck limit is the queue:drain case\'s own constant, imported', () => {
    const { QUEUE_STUCK_MINUTES } = require('../website/app/lib/medic/cases');
    assert.equal(QUEUE_STUCK_MINUTES, 15);
    assert.ok(/QUEUE_STUCK_MINUTES/.test(require('node:fs').readFileSync(require.resolve('../website/app/lib/medic/site-probes'), 'utf8')));
  });

  it('deep health with db not ok, or no answer, backs off after exactly one request', async () => {
    for (const answer of [() => ({ status: 503, body: JSON.stringify(deepHealth({ db: 'down' })) }), () => ({ status: 500, body: '<html>' })]) {
      const site = fakeSite({ answer: (req) => (req === '/api/health/deep' ? answer() : null) });
      const r = await probes.runSiteSlice(depsFor(withQueue(makeMockSql()), site));
      assert.equal(r.ran, false);
      assert.match(r.reason, /^backing off, deep health/);
      assert.equal(site.calls.length, 1);
    }
  });
});

describe('no in-memory state: the claim and the rows are the database', () => {
  it('two concurrent slices: exactly one runs, the other is told it lost the claim', async () => {
    const sql = withQueue(makeMockSql());
    const a = probes.runSiteSlice(depsFor(sql, fakeSite()));
    const b = probes.runSiteSlice(depsFor(sql, fakeSite()));
    const results = await Promise.all([a, b]);
    assert.equal(results.filter((r) => r.ran).length, 1);
    assert.match(results.find((r) => !r.ran).reason, /slice (held|claimed)/);
  });

  it('verdicts persist as three-state site: rows, readBoard leaves them out, coverage reads them', async () => {
    const sql = withQueue(makeMockSql());
    const site = fakeSite({ answer: (req) => (req === LIST[0].request ? { status: 500, body: '' } : null) });
    const r = await probes.runSiteSlice(depsFor(sql, site));
    assert.equal(r.failing, 1);
    const rows = await store.readSiteBoard(sql);
    assert.equal(rows.length, r.probed);
    assert.ok(rows.every((x) => x.caseId.startsWith('site:') && ['pass', 'fail', 'not_checked'].includes(x.status)));
    assert.equal(rows.find((x) => x.caseId === `site:${LIST[0].id}`).status, 'fail');
    assert.ok(rows.find((x) => x.caseId === `site:${LIST[0].id}`).redSince);
    assert.equal((await store.readBoard(sql)).filter((x) => x.caseId.startsWith('site:')).length, 0);
    const view = await dashboard.siteCoverageView(sql, { now: NOW });
    assert.equal(view.state, 'ok');
    assert.equal(view.lastSlice.probed, r.probed);
    assert.equal(view.kinds.page.total + view.kinds.route.total + view.kinds.unit.total + (view.kinds.timer ? view.kinds.timer.total : 0), INV.entries.length);
    assert.equal(view.kinds.unit.notChecked, view.kinds.unit.total);
  });

  it('an unreadable database is not checked with the reason, never an empty green view', async () => {
    const view = await dashboard.siteCoverageView(async () => { throw new Error('db down'); });
    assert.equal(view.state, 'not_checked');
    assert.match(view.reason, /db down/);
  });
});

describe('the sweep carries one slice every tick', () => {
  it('a sweep that is not due still runs its slice, and the summary reports it', async () => {
    const sql = withQueue(makeMockSql());
    const site = fakeSite();
    const deps = healthyDeps(sql, { siteBase: BASE, guardedFetch: site.guardedFetch, allowNonProduction: true });
    const first = await runMedicSweep(deps);
    assert.equal(first.ran, true);
    assert.equal(first.siteProbes.ran, true);
    const second = await runMedicSweep({ ...deps, now: new Date('2026-10-09T12:05:00Z'), clock: () => Date.now() + 10 * 60_000 });
    assert.equal(second.ran, false);
    assert.equal(second.reason, 'swept recently');
    assert.equal(second.siteProbes.ran, true);
  });

  it('with no probe client wired in, the slice says not checked and the cases are unaffected', async () => {
    const sql = withQueue(makeMockSql());
    const summary = await runMedicSweep(healthyDeps(sql));
    assert.equal(summary.ran, true);
    assert.equal(summary.reds, 0);
    assert.deepEqual(summary.siteProbes, { ran: false, state: 'not_checked', reason: 'no site probe client wired in' });
  });

  it('two sweeps racing for the same window: one runs the cases', async () => {
    const sql = withQueue(makeMockSql());
    const deps = healthyDeps(sql);
    // Defeat the read-then-insert gate: both see "no previous run", only the claim decides.
    const results = await Promise.all([runMedicSweep(deps), runMedicSweep(deps)]);
    assert.equal(results.filter((r) => r.ran).length, 1);
    assert.equal(sql.state.runs.length, 1);
  });
});

/** A site where /api/health/deep answers and every other request hangs until its timeout (virtual time, concurrency-aware). */
function hangingSite(clock, { slow = () => false } = {}) {
  const calls = [];
  async function guardedFetch(url) {
    const request = url.slice(BASE.length);
    calls.push(request);
    if (request === '/api/health/deep') return { response: { status: 200, text: async () => JSON.stringify(deepHealth()) }, url, hops: 0 };
    const startedAt = clock.t;
    await new Promise((r) => setImmediate(r));
    if (slow(request)) {
      clock.t = Math.max(clock.t, startedAt + probes.PROBE_TIMEOUT_MS);
      throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    }
    clock.t = Math.max(clock.t, startedAt + 5);
    const e = BY_REQUEST.get(request);
    const body = e && e.probe === 'page' ? '<html><body>ok</body></html>' : e && e.jsonKey ? JSON.stringify({ [e.jsonKey]: 1 }) : '{}';
    return { response: { status: e ? (e.gate ? e.expectGateOff : e.expect)[0] : 404, text: async () => body }, url, hops: 0 };
  }
  return { guardedFetch, calls };
}

describe('timeouts count against the next slice (the back-off blind spot)', () => {
  it('control: one slow probe among fast ones does not back the next slice off', async () => {
    const clock = { t: 20_000_000 };
    const site = hangingSite(clock, { slow: (req) => req === LIST[3].request });
    const sql = withQueue(makeMockSql());
    const first = await probes.runSiteSlice(depsFor(sql, site, { clock: () => clock.t }));
    assert.equal(first.ran, true);
    assert.equal(first.timedOut, 1);
    clock.t += 100_000;
    assert.equal((await probes.runSiteSlice(depsFor(sql, site, { clock: () => clock.t }))).ran, true);
  });

  it('the cap arithmetic holds: with every probe hanging, the slice ends inside MEDIC_CAP_MS minus the write margin', async () => {
    const { MEDIC_CAP_MS } = require('../website/app/lib/watch-tick-calls');
    for (const spentByCases of [0, 1500, 3000, 4500]) {
      const clock = { t: 30_000_000 + spentByCases };
      const site = hangingSite(clock, { slow: () => true });
      const sweepStartedMs = clock.t - spentByCases;
      const r = await probes.runSiteSlice(depsFor(withQueue(makeMockSql()), site, { clock: () => clock.t, sweepStartedMs }));
      const end = clock.t - sweepStartedMs;
      assert.ok(end <= MEDIC_CAP_MS - probes.WRITE_MARGIN_MS, `cases ${spentByCases} ms: slice ended at ${end} ms of ${MEDIC_CAP_MS}`);
      if (spentByCases >= MEDIC_CAP_MS - probes.WRITE_MARGIN_MS - probes.PROBE_TIMEOUT_MS) {
        assert.equal(r.ran, false);
        assert.match(r.reason, /no tick time left/);
      }
    }
    assert.ok(probes.PROBE_TIMEOUT_MS + probes.WRITE_MARGIN_MS < MEDIC_CAP_MS);
  });
});

describe('the sweep refuses outside production (a dev tick route has no credential check)', () => {
  it('NODE_ENV test or development: not checked, zero requests; production probes', async () => {
    for (const nodeEnv of ['test', 'development', undefined, '']) {
      const site = fakeSite();
      const r = await probes.runSiteSlice({ ...depsFor(withQueue(makeMockSql()), site), allowNonProduction: false, nodeEnv });
      assert.equal(r.ran, false, String(nodeEnv));
      assert.match(r.reason, /^not production/);
      assert.deepEqual(site.calls, []);
    }
    const site = fakeSite();
    const ok = await probes.runSiteSlice({ ...depsFor(withQueue(makeMockSql()), site), allowNonProduction: false, nodeEnv: 'production' });
    assert.equal(ok.ran, true);
    assert.ok(site.calls.length > 0);
  });

  it('control: the explicit test-only option lets a non-production run probe', async () => {
    const site = fakeSite();
    const r = await probes.runSiteSlice({ ...depsFor(withQueue(makeMockSql()), site), nodeEnv: 'test' });
    assert.equal(r.ran, true);
  });
});

describe('a page behind the console flag follows the flag', () => {
  const entry = INV.entries.find((e) => e.id === 'page:/admin/overview');
  const answer = (status) => async () => ({ status, text: '<html></html>', ms: 3 });
  it('flag off: 404 is expected and a redirect is a fail; flag on: the redirect is expected and a 404 is a fail', async () => {
    assert.equal((await probes.probeEntry(entry, answer(404), undefined, {})).status, 'pass');
    assert.equal((await probes.probeEntry(entry, answer(302), undefined, {})).status, 'fail');
    assert.equal((await probes.probeEntry(entry, answer(302), undefined, { GATETEST_CONSOLE: '1' })).status, 'pass');
    assert.equal((await probes.probeEntry(entry, answer(404), undefined, { GATETEST_CONSOLE: '1' })).status, 'fail');
    assert.equal((await probes.probeEntry(entry, answer(404), undefined, { GATETEST_CONSOLE: 'true' })).status, 'pass', 'only exactly "1" turns it on, like the page');
  });

  it('the flag is read the way the page reads it: the cited source still tests env.<NAME> === "1"', () => {
    const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', entry.gate.source), 'utf8');
    assert.ok(src.includes(`env.${entry.gate.env} === "1"`));
  });

  it('/fixes is declared, not requested: its render fetches the public host', () => {
    const fixes = INV.entries.find((e) => e.id === 'page:/fixes');
    assert.equal(fixes.probe, 'declared');
    assert.match(fixes.reason, /public host/);
    assert.ok(!LIST.some((e) => e.id === 'page:/fixes'));
  });
});

/** Ticks 5 minutes apart on a virtual clock; returns what the tick did and which requests it made. */
function ticker(site, sql, clock, extra = {}) {
  return async () => {
    clock.t += 300_000;
    site.calls.length = 0;
    const r = await probes.runSiteSlice(depsFor(sql, site, { clock: () => clock.t, ...extra }));
    return { r, requests: [...site.calls], row: sql.state.controls.get(store.CONTROL_SITE_CURSOR) };
  };
}
const nonDeep = (requests) => requests.filter((q) => q !== '/api/health/deep');
const FULL = Math.ceil(LIST.length / probes.SLICES_PER_CYCLE);

describe('a back-off from the box\'s own measurement expires through a canary', () => {
  it('trace: all-timeout slice, canary only, pages recover, canary clears, then a full slice', async () => {
    const clock = { t: 40_000_000 };
    let hang = true;
    const site = hangingSite(clock, { slow: () => hang });
    const sql = withQueue(makeMockSql());
    const tick = ticker(site, sql, clock);
    const trace = [];
    const t1 = await tick();
    trace.push(`1 full slice: probed ${t1.r.probed}, ${t1.r.timedOut} timed out, row ${t1.row}`);
    assert.ok(t1.r.probed > probes.CANARY_PROBES && t1.r.timedOut === t1.r.probed);
    const t2 = await tick();
    trace.push(`2 canary (pages still hanging): probed ${t2.r.probed}, requests ${t2.requests.length}, row ${t2.row}`);
    assert.equal(t2.r.canary, true);
    assert.ok(nonDeep(t2.requests).length <= probes.CANARY_PROBES);
    hang = false;
    const t3 = await tick();   // skip tick after the first failed canary (spacing 1)
    trace.push(`3 ${t3.r.ran ? 'ran' : t3.r.reason}, requests ${t3.requests.length}, row ${t3.row}`);
    assert.equal(t3.r.ran, false);
    assert.match(t3.r.reason, /next canary in 1 tick$/);
    assert.deepEqual(t3.requests, []);
    const t4 = await tick();
    trace.push(`4 canary (pages healthy): probed ${t4.r.probed}, row ${t4.row}`);
    assert.equal(t4.r.canary, true);
    assert.ok(nonDeep(t4.requests).length <= probes.CANARY_PROBES);
    assert.equal(t4.r.nextCanaryInTicks, null);
    const t5 = await tick();
    trace.push(`5 full slice: probed ${t5.r.probed}, canary ${t5.r.canary}, row ${t5.row}`);
    assert.equal(t5.r.canary, false);
    assert.equal(t5.r.probed, FULL);
    assert.match(t5.row, /^\d+:0:\d*:0?:0:0$/);
    console.log(trace.join('\n'));
  });

  it('pages that stay hung: canaries at 1, 2, 4 then 6 tick spacing, never more than the canary count, never a full slice', async () => {
    const clock = { t: 50_000_000 };
    const site = hangingSite(clock, { slow: () => true });
    const sql = withQueue(makeMockSql());
    const tick = ticker(site, sql, clock);
    await tick(); // the full slice that measured the stall
    const canaryTicks = [];
    for (let i = 2; i <= 40; i += 1) {
      const t = await tick();
      assert.ok(nonDeep(t.requests).length <= probes.CANARY_PROBES, `tick ${i} made ${nonDeep(t.requests).length} page requests`);
      if (t.r.ran) { assert.equal(t.r.canary, true); canaryTicks.push(i); } else assert.deepEqual(t.requests, [], `skip tick ${i} makes no request`);
    }
    const gaps = canaryTicks.slice(1).map((v, i) => v - canaryTicks[i]);
    assert.deepEqual(canaryTicks.slice(0, 1), [2]);
    assert.deepEqual(gaps.slice(0, 4), [2, 3, 5, 7]);
    assert.ok(gaps.slice(3).every((g) => g === 7), 'the spacing tops out at one canary per 6 skipped ticks');
    const last = (await tick()).r;
    assert.ok(last.ran === false || last.canary === true);
  });

  it('recovery still works after ten back-offs', async () => {
    const clock = { t: 60_000_000 };
    let hang = true;
    const site = hangingSite(clock, { slow: () => hang });
    const sql = withQueue(makeMockSql());
    const tick = ticker(site, sql, clock);
    for (let i = 0; i < 60; i += 1) await tick();
    assert.ok(parseInt(sql.state.controls.get(store.CONTROL_SITE_CURSOR).split(':')[4], 10) >= 10);
    hang = false;
    let full = null;
    for (let i = 0; i < 12 && !full; i += 1) {
      const t = await tick();
      if (t.r.ran && !t.r.canary) full = t.r;
    }
    assert.ok(full, 'a full slice runs again within one spacing interval of recovery');
    assert.equal(full.probed, FULL);
  });

  it('a cursor row in the old four-field shape reads with strikes 0 and recovers, never sticks', async () => {
    const parsed = probes.parseCursor('16:0:2500:1');
    assert.deepEqual([parsed.cursor, parsed.strikes, parsed.skip, parsed.medianMs, parsed.timeoutShare], [16, 0, 0, 2500, 1]);
    assert.deepEqual(probes.parseCursor('7:0:100'), { cursor: 7, until: 0, medianMs: 100, timeoutShare: null, strikes: 0, skip: 0 });
    assert.equal(probes.parseCursor('garbage').cursor, 0);
    const clock = { t: 70_000_000 };
    const site = hangingSite(clock, { slow: () => false });
    const sql = withQueue(makeMockSql());
    sql.state.controls.set(store.CONTROL_SITE_CURSOR, '16:0:2500:1');
    const tick = ticker(site, sql, clock);
    const t1 = await tick();
    assert.equal(t1.r.canary, true);
    const t2 = await tick();
    assert.equal(t2.r.canary, false);
    assert.equal(t2.r.probed, FULL);
  });

  it('the canary stays inside the 5.5 s bound even when every canary probe hangs', async () => {
    const { MEDIC_CAP_MS } = require('../website/app/lib/watch-tick-calls');
    const clock = { t: 80_000_000 };
    const site = hangingSite(clock, { slow: () => true });
    const sql = withQueue(makeMockSql());
    sql.state.controls.set(store.CONTROL_SITE_CURSOR, '0:0:2500:1:0:0');
    clock.t += 300_000;
    const sweepStartedMs = clock.t;
    const r = await probes.runSiteSlice(depsFor(sql, site, { clock: () => clock.t, sweepStartedMs }));
    assert.equal(r.canary, true);
    assert.ok(clock.t - sweepStartedMs <= MEDIC_CAP_MS - probes.WRITE_MARGIN_MS);
  });

  it('two racing ticks run one canary', async () => {
    const clock = { t: 90_000_000 };
    const site = hangingSite(clock, { slow: () => false });
    const sql = withQueue(makeMockSql());
    sql.state.controls.set(store.CONTROL_SITE_CURSOR, '0:0:2500:1:0:0');
    const results = await Promise.all([0, 1].map(() => probes.runSiteSlice(depsFor(sql, site, { clock: () => clock.t }))));
    assert.equal(results.filter((x) => x.ran).length, 1);
    assert.equal(results.find((x) => x.ran).canary, true);
  });

  it('the board says what is happening and when it will try again', async () => {
    const clock = { t: 95_000_000 };
    const site = hangingSite(clock, { slow: () => true });
    const sql = withQueue(makeMockSql());
    const tick = ticker(site, sql, clock);
    await tick(); await tick();
    const t = await tick();
    assert.match(t.r.reason, /^backing off, previous slice median was 2500 ms; next canary in 1 tick$/);
    assert.match(JSON.parse(sql.state.controls.get(store.CONTROL_SITE_LAST)).reason, /next canary in 1 tick/);
  });
});

describe('the live-signal back-offs clear the tick after the signal clears and write no stale measurement', () => {
  it('queue: a stuck row backs off, then the very next tick runs a full slice; the row keeps its numbers', async () => {
    const sql = withQueue(makeMockSql(), { queued: 3, oldestSeconds: 20 * 60 });
    const site = fakeSite();
    const before = '0:0:200:0:0:0';
    sql.state.controls.set(store.CONTROL_SITE_CURSOR, before);
    const stuck = await probes.runSiteSlice(depsFor(sql, site));
    assert.equal(stuck.ran, false);
    assert.equal(sql.state.controls.get(store.CONTROL_SITE_CURSOR), before);
    const healthy = withQueue(makeMockSql(), { queued: 0 });
    healthy.state.controls.set(store.CONTROL_SITE_CURSOR, sql.state.controls.get(store.CONTROL_SITE_CURSOR));
    const next = await probes.runSiteSlice(depsFor(healthy, site));
    assert.equal(next.ran, true);
    assert.equal(next.canary, false);
  });

  it('deep health: db down backs off and leaves the row alone; db ok the next tick runs', async () => {
    const sql = withQueue(makeMockSql());
    let down = true;
    const site = fakeSite({ answer: (req) => (req === '/api/health/deep' && down ? { status: 503, body: JSON.stringify(deepHealth({ db: 'down' })) } : null) });
    const first = await probes.runSiteSlice(depsFor(sql, site));
    assert.match(first.reason, /^backing off, deep health reports db down/);
    assert.match(sql.state.controls.get(store.CONTROL_SITE_CURSOR), /^0:0:::0:0$/);
    down = false;
    const second = await probes.runSiteSlice(depsFor(sql, site));
    assert.equal(second.ran, true);
    assert.equal(second.canary, false);
  });
});

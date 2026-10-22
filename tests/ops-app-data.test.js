'use strict';

/**
 * GateTest Ops app: the owner queue, support, spend and overview assemblers.
 * Three-state throughout: a source that fails gives null plus a notChecked
 * line, never a made-up value.
 */

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { NOW, createFakeSql, makePhone, pairPhone, headersOf, bearer, makeSource } = require('./ops-app-helpers');
const api = require('../website/app/lib/ops-app/app-api');
const { buildOwner, markOwnerDone } = require('../website/app/lib/ops-app/owner');
const { buildSupport } = require('../website/app/lib/ops-app/support');
const { buildSpend } = require('../website/app/lib/ops-app/spend');
const { buildOverview, behindOf, mainCiOf } = require('../website/app/lib/ops-app/overview');
const boc = require('../scripts/ops/blocking-on-craig');

const PATH = 'docs/ops/blocking-on-craig.json';
const item = (id, over = {}) => ({ id, title: `Do ${id}`, since: '2026-10-12', unblocks: 'a thing', step: 'click it', where: 'the console', priority: 1, done: false, ...over });
// The real file is written with a 10-space indent; the fixture matches so the byte-for-byte guard is exercised.
const queueText = (items = [item('apple-key'), item('npm-trust', { priority: 2, since: '2026-10-20' })], updated = '2026-10-21') =>
  `${JSON.stringify({ updated, items }, null, 10)}\n`;

const doneAudit = () => { const rows = []; const fn = async (outcome, detail) => { rows.push([outcome, detail]); }; fn.rows = rows; return fn; };

describe('GET /owner', () => {
  it('returns items with ages computed from `since`, open first by priority then age', async () => {
    const source = makeSource({ files: { [PATH]: queueText([item('a', { priority: 2, since: '2026-10-01' }), item('b', { priority: 1, since: '2026-10-20' }), item('c', { done: true, priority: 1 })]) } });
    const { items } = await buildOwner({ source, now: NOW });
    assert.deepEqual(items.map((i) => i.id), ['b', 'a', 'c']);
    assert.equal(items[0].ageDays, 2);
    assert.equal(items[1].ageDays, 21);
    assert.deepEqual(Object.keys(items[0]).sort(), ['ageDays', 'done', 'id', 'priority', 'step', 'title', 'where']);
    assert.equal(items[2].done, true);
  });

  it('reads from Gluecron main, not the local file', async () => {
    const source = makeSource({ files: { [PATH]: queueText() } });
    await buildOwner({ source, now: NOW });
    assert.deepEqual(source.calls[0], ['read', PATH]);
  });

  it('a queue that fails the validator is an error (not an empty list)', async () => {
    const source = makeSource({ files: { [PATH]: queueText([item('Bad Id')]) } });
    await assert.rejects(buildOwner({ source, now: NOW }), /failed validation/);
  });

  it('through the route: a host failure is 502 not_checked', async () => {
    const sql = createFakeSql();
    const paired = await pairPhone(sql);
    const res = await api.owner({ sql, headers: headersOf(bearer(paired.deviceToken)), method: 'GET', path: '/x', rawBody: '', now: NOW, deps: { source: makeSource({ files: {} }) } });
    assert.equal(res.status, 502);
    assert.equal(res.body.code, 'not_checked');
  });
});

describe('POST /owner/{id}/done', () => {
  it('flips done, bumps `updated`, commits to main, and the commit changes nothing else', async () => {
    const before = queueText();
    const source = makeSource({ files: { [PATH]: before } });
    const audit = doneAudit();
    const out = await markOwnerDone({ source, id: 'apple-key', now: NOW, audit });
    assert.deepEqual(out, { status: 200, body: { committed: true, sha: 'c0ffee' } });
    const write = source.calls.find((c) => c[0] === 'write');
    assert.equal(write[2].branch, 'main');
    const after = JSON.parse(write[2].text);
    assert.equal(after.updated, '2026-10-22');
    assert.deepEqual(after.items.map((i) => [i.id, i.done]), [['apple-key', true], ['npm-trust', false]]);
    const expected = JSON.parse(before); expected.updated = '2026-10-22'; expected.items[0].done = true;
    assert.equal(write[2].text, `${JSON.stringify(expected, null, 10)}\n`);
    assert.deepEqual(boc.validate(after), []);
    assert.deepEqual(audit.rows.map((r) => r[0]), ['started', 'committed']);
  });

  it('validates BEFORE committing: an invalid queue is refused and nothing is written', async () => {
    const source = makeSource({ files: { [PATH]: queueText([item('apple-key'), item('apple-key')]) } });
    const out = await markOwnerDone({ source, id: 'apple-key', now: NOW, audit: doneAudit() });
    assert.equal(out.status, 502);
    assert.equal(source.calls.filter((c) => c[0] === 'write').length, 0);
  });

  it('refuses when the edited document would fail the validator (a dependency on an item that is not done)', async () => {
    const spy = { validated: 0 };
    const real = boc.validate;
    boc.validate = (d) => { spy.validated += 1; return spy.validated >= 2 ? ['forced failure'] : real(d); };
    try {
      const source = makeSource({ files: { [PATH]: queueText() } });
      const out = await markOwnerDone({ source, id: 'apple-key', now: NOW, audit: doneAudit() });
      assert.equal(out.status, 422);
      assert.equal(out.body.code, 'validation_failed');
      assert.equal(out.body.committed, false);
      assert.equal(source.calls.filter((c) => c[0] === 'write').length, 0);
    } finally { boc.validate = real; }
  });

  it('an unknown item is 404; an already-done item commits nothing', async () => {
    const source = makeSource({ files: { [PATH]: queueText([item('a'), item('b', { done: true })]) } });
    assert.equal((await markOwnerDone({ source, id: 'zzz', now: NOW, audit: doneAudit() })).status, 404);
    const again = await markOwnerDone({ source, id: 'b', now: NOW, audit: doneAudit() });
    assert.deepEqual(again.body, { committed: false, reason: 'already marked done' });
    assert.equal(source.calls.filter((c) => c[0] === 'write').length, 0);
  });

  it('a file in a format it cannot reproduce byte for byte is refused rather than reformatted', async () => {
    const text = `${JSON.stringify({ updated: '2026-10-21', items: [item('a')] }, null, 2).replace('"updated"', '"updated"  ')}\n`;
    const source = makeSource({ files: { [PATH]: text } });
    const out = await markOwnerDone({ source, id: 'a', now: NOW, audit: doneAudit() });
    assert.equal(out.body.code, 'format_unrecognised');
    assert.equal(source.calls.filter((c) => c[0] === 'write').length, 0);
  });

  it('the host refusing the commit (protected main) is committed:false with the reason, not a success', async () => {
    const source = makeSource({ files: { [PATH]: queueText() }, writeAnswer: { status: 403, data: { message: 'branch protected' } } });
    const out = await markOwnerDone({ source, id: 'apple-key', now: NOW, audit: doneAudit() });
    assert.equal(out.body.committed, false);
    assert.match(out.body.reason, /HTTP 403/);
  });

  it('a host that says 200 but whose main does not show the change is not reported as committed', async () => {
    const source = makeSource({ files: { [PATH]: queueText() } });
    source.writeFile = async () => ({ status: 200, data: {} });
    const out = await markOwnerDone({ source, id: 'apple-key', now: NOW, audit: doneAudit() });
    assert.equal(out.body.committed, false);
    assert.match(out.body.reason, /main does not show it/);
  });

  it('through the route it needs a signature', async () => {
    const sql = createFakeSql();
    const paired = await pairPhone(sql);
    const source = makeSource({ files: { [PATH]: queueText() } });
    const unsigned = await api.ownerDone({ sql, headers: headersOf(bearer(paired.deviceToken)), method: 'POST', path: '/api/admin/app/owner/apple-key/done', rawBody: '{}', now: NOW, deps: { source } }, 'apple-key');
    assert.equal(unsigned.status, 403);
    const path = '/api/admin/app/owner/apple-key/done';
    const signed = await api.ownerDone({ sql, headers: headersOf({ ...bearer(paired.deviceToken), ...paired.phone.sign({ method: 'POST', path, rawBody: '{}' }) }), method: 'POST', path, rawBody: '{}', now: NOW, deps: { source } }, 'apple-key');
    assert.equal(signed.body.committed, true);
    assert.ok(sql.db.audit.some((a) => a.action === 'owner_done' && a.outcome === 'committed'));
  });
});

describe('GET /support', () => {
  it('module absent: empty tickets, null stats, notChecked (never zeros)', async () => {
    const out = await buildSupport({ loadStore: () => null });
    assert.deepEqual(out, { tickets: [], stats: null, notChecked: ['support-store not deployed'] });
    const thrown = await buildSupport({ loadStore: () => { throw new Error("Cannot find module './support-store'"); } });
    assert.deepEqual(thrown.notChecked, ['support-store not deployed']);
  });

  it('maps listForAdmin to tickets and stats', async () => {
    const store = { supportStore: { listForAdmin: async () => ({
      tickets: [{ id: 't1', conversationId: 'c', email: 'a@b.c', summary: 'Help', status: 'open', createdAt: '2026-10-22T10:00:00Z' }, { id: 't2', email: 'd@e.f', summary: 'Done', status: 'resolved', createdAt: '2026-10-21T10:00:00Z' }],
      stats: { days: 14, byDay: [{ day: '2026-10-21', csatUp: 3, csatDown: 1 }, { day: '2026-10-22', csatUp: 2, csatDown: 0 }] },
    }) } };
    const out = await buildSupport({ loadStore: () => store });
    assert.deepEqual(out.tickets[0], { id: 't1', email: 'a@b.c', summary: 'Help', status: 'open', createdAt: '2026-10-22T10:00:00Z' });
    assert.deepEqual(out.stats, { csatUp: 5, csatDown: 1, openTickets: 1 });
    assert.equal(out.notChecked, undefined);
  });

  it('a store that throws is notChecked, not an empty inbox', async () => {
    const out = await buildSupport({ loadStore: () => ({ listForAdmin: async () => { throw new Error('db-unavailable'); } }) });
    assert.deepEqual(out.tickets, []);
    assert.equal(out.stats, null);
    assert.match(out.notChecked[0], /db-unavailable/);
  });
});

describe('GET /spend', () => {
  const saved = process.env.GATETEST_DAILY_API_BUDGET_USD;
  afterEach(() => { if (saved === undefined) delete process.env.GATETEST_DAILY_API_BUDGET_USD; else process.env.GATETEST_DAILY_API_BUDGET_USD = saved; });

  it('today, deep and per-meter from the ledger rows, with the cap from the guard', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '20';
    const sql = createFakeSql();
    sql.db.usage.push({ suite: 'watches-tick', model_tier: 'standard', usd: 1.25 }, { suite: 'chat', model_tier: 'deep', usd: 3 }, { suite: 'chat', model_tier: 'standard', usd: 0.5 });
    const out = await buildSpend({ sql, env: { GATETEST_SUPPORT_DEEP_DAILY_USD: '5' }, now: NOW });
    assert.deepEqual(out.today, { usd: 4.75, capUsd: 20 });
    assert.deepEqual(out.deep, { usd: 3, capUsd: 5 });
    assert.deepEqual(out.byMeter, [{ meter: 'chat', usd: 3.5 }, { meter: 'watches-tick', usd: 1.25 }]);
    assert.equal(out.notChecked, undefined);
  });

  it('no ceiling configured: capUsd is null and the answer says so (not 0)', async () => {
    delete process.env.GATETEST_DAILY_API_BUDGET_USD;
    const out = await buildSpend({ sql: createFakeSql(), env: {}, now: NOW });
    assert.equal(out.today.capUsd, null);
    assert.equal(out.deep.capUsd, null);
    assert.ok(out.notChecked.some((n) => /not configured/.test(n)));
  });

  it('a ledger that cannot be read gives null spend plus notChecked, never a zero', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '20';
    const sql = createFakeSql();
    sql.failNext();
    const out = await buildSpend({ sql, env: {}, now: NOW });
    assert.equal(out.today.usd, null);
    assert.deepEqual(out.byMeter, []);
    assert.ok(out.notChecked.length >= 1);
  });
});

describe('GET /overview', () => {
  const stamp = { commit: 'b'.repeat(40), builtAt: '2026-10-22T16:00:00Z', version: '1.62.0' };
  const minutesAgo = (m) => new Date(NOW.getTime() - m * 60000).toISOString();
  const main = [
    { sha: 'e'.repeat(40), date: minutesAgo(5) }, { sha: 'd'.repeat(40), date: minutesAgo(45) }, { sha: 'c'.repeat(40), date: minutesAgo(60) }, { sha: 'b'.repeat(40), date: minutesAgo(90) },
  ];
  const runs = [{ name: 'Cron Ticks', event: 'schedule', status: 'success', conclusion: 'success' }, { name: 'CI — merge gate', event: 'push', status: 'success', conclusion: 'success', head_sha: 'e'.repeat(40), run_number: 251 }];
  const base = (over = {}) => ({
    stamp, lastPullDeploy: { at: '2026-10-22T17:00:00Z', result: 'deployed', reason: '' }, dbPing: async () => true,
    source: makeSource({ main, runs }), fetchSibling: async () => ({ healthy: true }), now: NOW, ...over,
  });

  it('assembles production, siblings and main CI from their sources', async () => {
    const out = await buildOverview(base());
    assert.deepEqual(out.production, { commit: stamp.commit, builtAt: stamp.builtAt, healthy: true, gluecronMain: 'e'.repeat(40), behindBy: 3, lastDeploy: { at: '2026-10-22T17:00:00Z', result: 'deployed' } });
    assert.deepEqual(out.siblings, { tallrig: { healthy: true }, gluecron: { healthy: true } });
    assert.deepEqual(out.mainCi, { status: 'success', runNumber: 251 });
    assert.equal(out.notChecked, undefined);
    assert.ok(out.alerts.some((a) => a.kind === 'production_behind'), 'oldest undeployed commit is 60 minutes old');
    assert.deepEqual(Object.keys(out.alerts[0]).sort(), ['at', 'id', 'kind', 'title', 'url']);
  });

  it('Gluecron down: gluecronMain, behindBy and mainCi are null and named in notChecked', async () => {
    const down = makeSource({ main: [], runs: [] });
    down.workflowRuns = async () => { throw new Error('HTTP 502'); };
    const out = await buildOverview(base({ source: down }));
    assert.equal(out.production.gluecronMain, null);
    assert.equal(out.production.behindBy, null);
    assert.equal(out.mainCi, null);
    assert.ok(out.notChecked.some((n) => n.startsWith('gluecron main')));
    assert.ok(out.notChecked.some((n) => n.startsWith('main CI')));
  });

  it('a sibling that fails is healthy:null and named; the other is unaffected (control)', async () => {
    const out = await buildOverview(base({ fetchSibling: async (id) => { if (id === 'tallrig') throw new Error('timeout'); return { overall: 'ok' }; } }));
    assert.deepEqual(out.siblings, { tallrig: { healthy: null }, gluecron: { healthy: true } });
    assert.ok(out.notChecked.some((n) => n.startsWith('sibling tallrig')));
  });

  it('an unreadable deploy status is lastDeploy.result "unknown" plus notChecked', async () => {
    const out = await buildOverview(base({ lastPullDeploy: { result: 'unknown', reason: 'status file not readable' } }));
    assert.deepEqual(out.production.lastDeploy, { at: null, result: 'unknown' });
    assert.ok(out.notChecked.some((n) => /status file not readable/.test(n)));
  });

  it('a production commit older than the newest 100 on main is behindBy null, not a number', () => {
    const r = behindOf(main, 'f'.repeat(40));
    assert.equal(r.behindBy, null);
    assert.match(r.reason, /not in the newest/);
    assert.equal(behindOf(main, 'unknown').behindBy, null);
    assert.equal(behindOf(main, 'bbbbbbb').behindBy, 3, 'a short commit prefix matches');
  });

  it('mainCiOf picks the newest merge-gate push run and ignores scheduled bots', () => {
    assert.equal(mainCiOf([{ name: 'Cron Ticks', event: 'schedule', status: 'failure' }]), null);
    assert.equal(mainCiOf(runs).runNumber, 251);
  });

  it('through the route: no token, no overview', async () => {
    const res = await api.overview({ sql: createFakeSql(), headers: headersOf({}), method: 'GET', path: '/api/admin/app/overview', rawBody: '', now: NOW, deps: base() });
    assert.equal(res.status, 401);
  });
});

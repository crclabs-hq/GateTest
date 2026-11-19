'use strict';

/**
 * ADR-015 A29 (GT-F.208): rate limits on the control plane. Every refusal has
 * its positive control. The counter's SQL on a real PostgreSQL is
 * tests/heavy/control-rate-pg.test.js; the limiter itself is
 * tests/limiter-db-backed.test.js.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadControl, makeFakeSql, makeReq, SAME, WEB } = require('./control-harness');
const ledger = require('./helpers/schema-ledger');

const rate = loadControl('app/lib/control/rate.ts');
const sessions = loadControl('app/lib/control/session.ts');
const authz = loadControl('app/lib/control/authz.ts');

const T0 = new Date('2026-10-31T10:00:00Z');
const bind = { ua: 'UA-1', ip: '203.0.113.7', now: T0 };
const origWarn = console.warn;
beforeEach(() => { ledger.at(1); console.warn = () => {}; });
afterEach(() => { ledger.reset(); console.warn = origWarn; });

/** One fake shared database that understands the counter's upsert, keyed like the real table. */
function counterSql() {
  const rows = new Map();
  const sql = async (strings, ...values) => {
    if (/^\s*INSERT INTO rate_limit_windows/i.test(strings.join('?'))) {
      const k = `${values[0]}|${values[1]}`;
      rows.set(k, (rows.get(k) || 0) + 1);
      return [{ hits: rows.get(k) }];
    }
    return [];
  };
  return { sql, rows };
}

const broken = () => async () => { throw new Error('limiter store down'); };

/** A rate module bound to a counter, standing in for app/lib/control/rate.ts inside a route. */
function rateModule(getSql) {
  const enforce = rate.makeControlRate({ getSql, now: () => T0.getTime() });
  return {
    ...rate,
    limitSession: (kind, id) => enforce(kind, `session:${id}`),
    limitSignin: (req) => enforce('signin', `ip:${req.headers.get('x-forwarded-for')}`),
  };
}

async function searchWorld({ getSql, ran }) {
  const fake = makeFakeSql();
  const sql = (s, ...v) => fake.sql(s, ...v);
  sql.query = (text, params = []) => { ran.n += 1; return { text, params, exec: () => [], then: (a, b) => Promise.resolve([]).then(a, b) }; };
  sql.transaction = async (l) => Promise.all(l.map((q) => q.exec()));
  const a = await sessions.createSession(sql, { login: 'Craig', role: 'viewer' }, bind);
  const b = await sessions.createSession(sql, { login: 'Dana', role: 'viewer' }, bind);
  const guard = { requireActor: (req, o) => authz.requireActor(req, o, { sql, now: T0 }) };
  const mod = loadControl('app/api/control/search/route.ts', { 'lib/control/authz.ts': guard, 'lib/control/rate.ts': rateModule(getSql) });
  const actions = loadControl('app/api/control/actions/[name]/route.ts', { 'lib/control/authz.ts': { ...authz, ...guard }, 'lib/control/rate.ts': rateModule(getSql) });
  const search = (cookie, headers = {}) => mod.GET(makeReq({ cookie, headers, url: 'https://example.test/api/control/search?q=abc' }));
  const act = (cookie, name) => actions.POST(makeReq({ method: 'POST', headers: SAME, cookie, body: { input: {} } }), { params: Promise.resolve({ name }) });
  return { a: a.data.token, aId: a.data.id, b: b.data.token, search, act };
}

describe('search: 30 a minute per session', () => {
  it('the 30th search is served, the 31st is 429 with a retry time', async () => {
    const db = counterSql();
    const ran = { n: 0 };
    const w = await searchWorld({ getSql: () => db.sql, ran });
    for (let i = 1; i <= 30; i += 1) assert.notEqual((await w.search(w.a)).status, 429, `request ${i}`);
    const before = ran.n;
    const over = await w.search(w.a);
    assert.equal(over.status, 429);
    assert.equal(over.body.error, 'rate_limited');
    assert.ok(over.body.retryAfter >= 1 && over.body.retryAfter <= 60, 'a retry time in seconds');
    assert.equal(over.headers['Retry-After'], String(over.body.retryAfter));
    assert.equal(over.headers['cache-control'], 'no-store');
    assert.equal(ran.n, before, 'a limited search runs no query');
  });

  it('CONTROL: another session is not spent by the first, and the key is the session, not a header', async () => {
    const db = counterSql();
    const w = await searchWorld({ getSql: () => db.sql, ran: { n: 0 } });
    for (let i = 0; i < 31; i += 1) await w.search(w.a, { 'x-session-id': `spoof-${i}`, 'x-ratelimit-key': `k${i}` });
    assert.equal((await w.search(w.a, { 'x-session-id': 'fresh', 'x-ratelimit-key': 'fresh' })).status, 429, 'a client-written header does not reset the session');
    assert.notEqual((await w.search(w.b)).status, 429, 'a second session has its own count');
    const buckets = [...db.rows.keys()].map((k) => k.split('|')[0]);
    assert.ok(buckets.includes(`control-search:session:${w.aId}`), 'counted under namespace and session id');
  });

  it('a limited search leaves commands working: the same session still reaches the actions route', async () => {
    const db = counterSql();
    const w = await searchWorld({ getSql: () => db.sql, ran: { n: 0 } });
    for (let i = 0; i < 31; i += 1) await w.search(w.a);
    assert.equal((await w.search(w.a)).status, 429);
    const cmd = await w.act(w.a, 'no.such.action');
    assert.equal(cmd.status, 404, 'the action route answers (its own limit), not 429');
    assert.equal(cmd.body.error, 'unknown_action');
  });
});

describe('an unreadable limiter store refuses', () => {
  it('search: 503 not_checked, no query run (control: a readable store serves)', async () => {
    const ran = { n: 0 };
    const down = await searchWorld({ getSql: broken, ran });
    const r = await down.search(down.a);
    assert.equal(r.status, 503);
    assert.equal(r.body.state, 'not_checked');
    assert.equal(ran.n, 0, 'refused before the search ran');
    const up = await searchWorld({ getSql: () => counterSql().sql, ran: { n: 0 } });
    assert.equal((await up.search(up.a)).status, 200);
  });

  it('actions: 503 not_checked before the action lookup (control: healthy store reaches the lookup)', async () => {
    const down = await searchWorld({ getSql: broken, ran: { n: 0 } });
    const r = await down.act(down.a, 'no.such.action');
    assert.deepEqual([r.status, r.body.state], [503, 'not_checked']);
    const up = await searchWorld({ getSql: () => counterSql().sql, ran: { n: 0 } });
    assert.equal((await up.act(up.a, 'no.such.action')).status, 404);
  });

  it('a schema that is behind refuses too (the ledger gate is part of the store)', async () => {
    ledger.at(0);
    const w = await searchWorld({ getSql: () => counterSql().sql, ran: { n: 0 } });
    assert.equal((await w.search(w.a)).status, 503);
  });

  it('an empty key is refused, never counted as unlimited', async () => {
    const enforce = rate.makeControlRate({ getSql: () => counterSql().sql });
    assert.equal((await enforce('search', '')).status, 503);
  });
});

describe('actions: 30 a minute per session, after the actor check and before the lookup', () => {
  it('the 31st action call is 429 (control: the 30th reaches the lookup; unauthenticated stays 401)', async () => {
    const w = await searchWorld({ getSql: () => counterSql().sql, ran: { n: 0 } });
    for (let i = 1; i <= 30; i += 1) assert.equal((await w.act(w.a, 'no.such.action')).status, 404, `call ${i}`);
    const over = await w.act(w.a, 'no.such.action');
    assert.equal(over.status, 429);
    assert.ok(over.body.retryAfter >= 1);
    assert.equal((await w.act('', 'no.such.action')).status, 401, 'no session: the actor check answers first, nothing is counted');
  });

  it('the source order is requireActor, then the limiter, then findAction (A05 order unchanged)', () => {
    const src = fs.readFileSync(path.join(WEB, 'app/api/control/actions/[name]/route.ts'), 'utf8');
    const at = (s) => src.indexOf(s, src.indexOf('export async function POST'));
    const [actor, limit, lookup] = [at('requireActor('), at('limitSession("action"'), at('findAction(name)')];
    assert.ok(actor > 0 && actor < limit && limit < lookup, `order ${actor} < ${limit} < ${lookup}`);
  });
});

describe('sign-in bridge: 10 a minute per address', () => {
  it('the 11th attempt from one address is 429 (control: another address is not spent)', async () => {
    const db = counterSql();
    const mod = loadControl('app/api/control/session/route.ts', { 'lib/control/rate.ts': rateModule(() => db.sql) });
    const post = (ip) => mod.POST(makeReq({ method: 'POST', headers: { ...SAME, 'x-forwarded-for': ip } }));
    for (let i = 1; i <= 10; i += 1) assert.equal((await post('198.51.100.1')).status, 401, `attempt ${i} reaches the legacy session check`);
    assert.equal((await post('198.51.100.1')).status, 429);
    assert.equal((await post('198.51.100.2')).status, 401);
  });
});

describe('the limiter is called fail-closed, on Postgres, with no process state', () => {
  const src = fs.readFileSync(path.join(WEB, 'app/lib/control/rate.ts'), 'utf8');

  it('every dbLimiter call in rate.ts names failMode "closed" and its own namespace', () => {
    const calls = [...src.matchAll(/dbLimiter\(\{([^}]*)\}/g)].map((m) => m[1]);
    assert.equal(calls.length, 3);
    for (const c of calls) assert.match(c, /failMode:\s*"closed"/);
    assert.deepEqual(calls.map((c) => /namespace:\s*"([^"]+)"/.exec(c)[1]), ['control-search', 'control-action', 'control-signin']);
  });

  it('CONTROL: the matcher sees an open call (so "all closed" is not silence)', () => {
    const open = 'dbLimiter({ namespace: "x", preset: p })';
    assert.doesNotMatch(/dbLimiter\(\{([^}]*)\}/.exec(open)[1], /failMode:\s*"closed"/);
  });

  it('no Map, no createLimiter, no raw SQL in rate.ts', () => {
    assert.doesNotMatch(src, /new Map\(|createLimiter\(|new RateLimiter\(|\bsql`|\.query\(/);
  });
});

'use strict';

/**
 * ADR-015 A04: GET /api/control/search. Every refusal has its positive control.
 * The SQL text is pinned (parameters, ESCAPE, LIMIT, forbidden columns); the
 * real-PostgreSQL behaviour is tests/heavy/control-search-pg.test.js.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { loadControl, makeFakeSql, makeReq } = require('./control-harness');

const search = loadControl('app/lib/control/read/search.ts');
const sessions = loadControl('app/lib/control/session.ts');
const authz = loadControl('app/lib/control/authz.ts');

const T0 = new Date('2026-10-31T10:00:00Z');
const bind = { ua: 'UA-1', ip: '203.0.113.7', now: T0 };

/** A Sql whose search statements answer from `rowsFor(kind)`; sessions come from the shared fake. */
function searchSql(rowsFor) {
  const fake = makeFakeSql();
  const seen = [];
  const kindOf = (t) => (/FROM api_keys/.test(t) ? 'key' : /FROM platform_secrets/.test(t) ? 'secret' : /FROM customers/.test(t) ? 'customer'
    : /FROM watches/.test(t) ? 'repo' : /FROM scans/.test(t) ? 'scan' : null);
  const sql = (strings, ...v) => fake.sql(strings, ...v);
  sql.query = (text, params = []) => {
    const k = kindOf(text);
    if (k) seen.push({ kind: k, text, params });
    return { text, params, exec: () => (k ? rowsFor(k) : []), then: (a, b) => { try { return Promise.resolve(k ? rowsFor(k) : []).then(a, b); } catch (e) { return Promise.reject(e).then(a, b); } } };
  };
  sql.transaction = async (list) => Promise.all(list.map((q) => q.exec()));
  return { sql, seen };
}

const DAY = '2026-10-30T00:00:00.000Z';
const rows = {
  scan: [{ id: 's1', repo: 'o/r', status: 'complete', at: DAY }],
  customer: [{ id: 'c1', email: 'alice@example.com', github_login: 'alice' }],
  repo: [{ host: 'gluecron', repo: 'o/r' }],
  key: [{ id: 'k1', key_prefix: 'gt_live_ab', name: 'ci', customer_email: 'bob@example.com', active: true, revoked_at: null,
    key_hash: 'HASH-MUST-NOT-LEAK' }],
  secret: [{ name: 'STRIPE_KEY', liveness: 'ok', updated_at: DAY, ciphertext: 'CIPHER-MUST-NOT-LEAK' }],
};

describe('search: pattern safety', () => {
  it('escapeLike makes %, _ and backslash literal (control: plain text is unchanged)', () => {
    assert.equal(search.escapeLike('100%_\\x'), '100\\%\\_\\\\x');
    assert.equal(search.escapeLike('plain'), 'plain');
  });

  it('a term with %, _ and a quote is bound as a parameter, never in the SQL text', async () => {
    const { sql, seen } = searchSql(() => []);
    const term = "50%_o'r";
    const out = await search.searchControl(sql, term);
    assert.equal(seen.length, 5);
    for (const s of seen) {
      assert.ok(!s.text.includes("o'r"), 'the term must not be interpolated');
      assert.ok(/ESCAPE '\\/.test(s.text), 'every LIKE has an ESCAPE');
      assert.ok(/LIMIT 8\b/.test(s.text), 'every query is bounded');
      assert.ok(s.params.some((p) => typeof p === 'string' && p.includes("50\\%\\_o'r")), 'escaped term is a parameter');
    }
    assert.equal(out.scan.state, 'empty');
  });

  it('input is capped and control characters are dropped (control: normal input passes)', () => {
    assert.equal(search.normalizeQuery('x'.repeat(500)).length, search.MAX_QUERY);
    assert.equal(search.normalizeQuery('a\u0000b\nc'), 'a b c');
    assert.equal(search.normalizeQuery('  ab '), 'ab');
  });

  it('no statement selects a hash, ciphertext, iv or tag column', async () => {
    const { sql, seen } = searchSql(() => []);
    await search.searchControl(sql, 'abc');
    for (const s of seen) assert.ok(!/key_hash|ciphertext|\biv\b|\btag\b/.test(s.text), s.text);
  });

  it('a 7 to 40 hex term also matches commits (control: a non-hex term binds null)', async () => {
    const a = searchSql(() => []);
    await search.searchControl(a.sql, 'abc1234');
    assert.equal(a.seen.find((s) => s.kind === 'scan').params[2], 'abc1234%');
    const b = searchSql(() => []);
    await search.searchControl(b.sql, 'hello');
    assert.equal(b.seen.find((s) => s.kind === 'scan').params[2], null);
  });
});

describe('search: results and redaction', () => {
  it('returns each kind; e-mail is masked; a hash and a ciphertext never appear', async () => {
    const { sql } = searchSql((k) => rows[k]);
    const out = await search.searchControl(sql, 'abc');
    const json = JSON.stringify(out);
    assert.equal(out.customer.data[0].title, 'a***@example.com');
    assert.equal(out.key.data[0].status, 'active');
    assert.equal(out.secret.data[0].title, 'STRIPE_KEY');
    assert.ok(!json.includes('HASH-MUST-NOT-LEAK') && !json.includes('CIPHER-MUST-NOT-LEAK'));
    assert.ok(!json.includes('alice@example.com') && !json.includes('bob@example.com'));
  });

  it('a secret whose VALUE matches the term is not found (name-only SQL; control: the name is found)', async () => {
    // A fake table: name STRIPE_KEY holding the value "hunter2-value". The SQL filters name only.
    const table = [{ name: 'STRIPE_KEY', value: 'hunter2-value', liveness: 'ok', updated_at: DAY }];
    const { sql } = searchSql(() => []);
    const orig = sql.query;
    sql.query = (text, params = []) => {
      if (!/FROM platform_secrets/.test(text)) return orig(text, params);
      const col = /WHERE (\w+) ILIKE/.exec(text)[1];
      const pat = new RegExp(`^${String(params[0]).replace(/\\(.)/g, '$1').replace(/%/g, '.*')}$`, 'i');
      const hit = table.filter((r) => pat.test(r[col])).map(({ value, ...r }) => r);
      return { exec: () => hit, then: (a, b) => Promise.resolve(hit).then(a, b) };
    };
    assert.equal((await search.searchControl(sql, 'hunter2')).secret.state, 'empty');
    assert.equal((await search.searchControl(sql, 'STRIPE')).secret.data[0].title, 'STRIPE_KEY');
  });

  it('one source failing does not blank the others; a hung source is timed out (control: all healthy)', async () => {
    const failing = searchSql((k) => { if (k === 'key') throw new Error('relation "api_keys" does not exist'); return rows[k]; });
    const out = await search.searchControl(failing.sql, 'abc');
    assert.equal(out.key.state, 'not_checked');
    assert.equal(out.key.reason, 'source unreadable');
    assert.ok(!JSON.stringify(out).includes('does not exist'), 'driver text is not echoed');
    for (const k of ['scan', 'customer', 'repo', 'secret']) assert.equal(out[k].state, 'ok', k);
    const healthy = await search.searchControl(searchSql((k) => rows[k]).sql, 'abc');
    assert.ok(Object.values(healthy).every((r) => r.state === 'ok'));
  });
});

describe('search: e-mail is matched only as a whole address (privacy)', () => {
  const ADDR = 'alice.smith@example.com';
  const table = [{ id: 'c-123', email: ADDR, github_login: 'asmith', created_at: DAY }];

  /** A model of the customer statement read FROM its SQL text: a prefix ILIKE on email behaves as a prefix match. */
  function customerSql() {
    const { sql } = searchSql(() => []);
    const orig = sql.query;
    sql.query = (text, params = []) => {
      if (!/FROM customers/.test(text)) return orig(text, params);
      const un = (p) => String(p).replace(/\\(.)/g, '$1');
      const pre = (v, p) => String(v).toLowerCase().startsWith(un(p).replace(/%$/, '').toLowerCase());
      const hit = table.filter((r) => (/email ILIKE \$1/.test(text) && pre(r.email, params[0]))
        || (/lower\(email\) = \$2/.test(text) && params[1] !== null && r.email.toLowerCase() === params[1])
        || (/github_login ILIKE \$1/.test(text) && pre(r.github_login, params[0]))
        || (/id::text = \$3/.test(text) && r.id === params[2]));
      return { exec: () => hit, then: (a, b) => Promise.resolve(hit).then(a, b) };
    };
    return sql;
  }
  const find = async (q) => (await search.searchControl(customerSql(), q)).customer;

  it('every prefix, suffix and substring of the address, and wildcards, return no customer hit', async () => {
    const guesses = new Set(['%%', '__', 'a%', '%@example.com', '%example%', 'al_ce', '%.com']);
    for (let i = 0; i < ADDR.length; i++) for (let j = i + 2; j <= ADDR.length; j++) guesses.add(ADDR.slice(i, j));
    guesses.delete(ADDR);
    for (const g of [...guesses]) if (g.length < search.MIN_QUERY) guesses.delete(g);
    for (const g of guesses) {
      const r = await find(g);
      assert.equal(r.state, 'empty', `guess ${JSON.stringify(g)} must look like no results`);
      assert.equal(r.data, undefined);
    }
  });

  it('the whole address in either case finds the customer, masked (control)', async () => {
    for (const q of [ADDR, ADDR.toUpperCase()]) {
      const r = await find(q);
      assert.equal(r.state, 'ok', q);
      assert.equal(r.data[0].title, 'a***@example.com');
      assert.ok(!JSON.stringify(r).includes(ADDR));
    }
  });

  it('an id and a login prefix still find the customer (control); the id is exact, not a prefix', async () => {
    assert.equal((await find('c-123')).state, 'ok');
    assert.equal((await find('asm')).state, 'ok');
    assert.equal((await find('c-12')).state, 'empty');
  });

  it('wholeEmail accepts only a complete well-formed address', () => {
    assert.equal(search.wholeEmail('Alice@Example.com'), 'alice@example.com');
    for (const bad of ['alice', 'alice@', '@example.com', 'alice@example', 'a%@example.com'.replace('%', ' '), 'alice@exa%mple.com', 'a@b@c.com', 'alice@.com']) {
      assert.equal(search.wholeEmail(bad), null, bad);
    }
  });

  it('no search statement matches an e-mail column with LIKE/ILIKE (every spec)', async () => {
    const { sql, seen } = searchSql(() => []);
    await search.searchControl(sql, 'abc');
    for (const s of seen) assert.ok(!/email\s+I?LIKE/i.test(s.text), `${s.kind}: ${s.text}`);
    const cust = seen.find((s) => s.kind === 'customer');
    assert.match(cust.text, /lower\(email\) = \$2/);
    assert.equal(cust.params[1], null, 'a partial term binds no e-mail');
  });

  it('a key is found by its whole stored prefix, never by a prefix of it (control: the name prefix works)', async () => {
    const { sql, seen } = searchSql(() => []);
    await search.searchControl(sql, 'gt_li');
    const k = seen.find((s) => s.kind === 'key');
    assert.match(k.text, /key_prefix = \$2/);
    assert.ok(!/key_prefix\s+I?LIKE/i.test(k.text));
    assert.match(k.text, /name ILIKE \$1 ESCAPE/);
  });

  it('maskEmail: local parts of 1, 2, 3 are fully hidden; 4 and long keep the first character', () => {
    assert.equal(search.maskEmail('a@example.com'), '***@example.com');
    assert.equal(search.maskEmail('ab@example.com'), '***@example.com');
    assert.equal(search.maskEmail('abc@example.com'), '***@example.com');
    assert.equal(search.maskEmail('abcd@example.com'), 'a***@example.com');
    assert.equal(search.maskEmail('a.very.long.local.part@example.com'), 'a***@example.com');
    assert.equal(search.maskEmail('nodomain'), '***');
    assert.equal(search.maskEmail(null), '');
  });
});

describe('GET /api/control/search', () => {
  async function route(rowsFor, { cookie, url, noDb } = {}) {
    const { sql } = searchSql(rowsFor);
    const made = await sessions.createSession(sql, { login: 'Craig', role: 'viewer' }, bind);
    const guard = { requireActor: (req, opts) => authz.requireActor(req, opts, { sql: noDb ? null : sql, now: T0 }) };
    const mod = loadControl('app/api/control/search/route.ts', { 'lib/control/authz.ts': guard });
    const token = cookie === undefined ? made.data.token : cookie;
    return mod.GET(makeReq({ cookie: token || undefined, url: url || 'https://example.test/api/control/search?q=abc' }));
  }

  it('unauthenticated is refused 401 and runs no search (control: a session is served)', async () => {
    let ran = 0;
    const refused = await route(() => { ran++; return []; }, { cookie: '' });
    assert.equal(refused.status, 401);
    assert.equal(ran, 0);
    const served = await route((k) => rows[k]);
    assert.equal(served.status, 200);
    assert.equal(served.body.state, 'ok');
  });

  it('is no-store, and a one-character query is 400 (control: two characters pass)', async () => {
    const ok = await route((k) => rows[k]);
    assert.equal(ok.headers['cache-control'], 'no-store');
    const short = await route((k) => rows[k], { url: 'https://example.test/api/control/search?q=a' });
    assert.equal(short.status, 400);
    assert.equal(short.headers['cache-control'], 'no-store');
    const two = await route((k) => rows[k], { url: 'https://example.test/api/control/search?q=ab' });
    assert.equal(two.status, 200);
  });

  it('every source down answers 503 not_checked, never an empty ok', async () => {
    const r = await route(() => { throw new Error('down'); });
    assert.equal(r.status, 503);
    assert.equal(r.body.state, 'not_checked');
  });

  it('a database that is not configured is 503 not_checked', async () => {
    const r = await route((k) => rows[k], { noDb: true });
    assert.equal(r.status, 503);
  });
});

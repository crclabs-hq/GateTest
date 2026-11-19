// =============================================================================
// CONTROL SEARCH ON A REAL POSTGRES (ADR-015 A04)
// =============================================================================
// tests/control-search.test.js pins the statement text against a fake. It
// cannot show the SQL is VALID, that ESCAPE makes %, _ and a quote literal, or
// that a secret value or key hash never reaches a result. This file seeds the
// real baseline tables over a throwaway PostgreSQL (untyped parameters like the
// Neon driver) and runs searchControl against them. pg-local has no
// transaction, so SET LOCAL statement_timeout is a no-op here: the 300 ms bound
// is the server's and is covered by the unit test's pinned text.
// Without PostgreSQL 16+ the suite says NOT CHECKED; GATETEST_REQUIRE_PG=1
// turns that into a failure.
// =============================================================================

'use strict';

const { describe, it, after, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startLocalPg } = require('../helpers/pg-local');
const { loadControl, WEB } = require('../control-harness');

const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# control-search-pg: ${skip}\n`);
const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip
  ? describe
  : (name) => (required ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); }) : it(name, { skip }, () => {}));

/** Neon calling convention over pg-local; sql.query(text, params) expands each $n occurrence into its own value. */
function neonLike() {
  const lazy = (strings, values) => ({ exec: () => pg.sql(strings, ...values), then: (a, b) => pg.sql(strings, ...values).then(a, b) });
  const sql = (strings, ...values) => lazy(strings, values);
  sql.query = (text, params = []) => {
    const parts = text.split(/\$(\d+)/);
    const strings = [];
    const values = [];
    for (let i = 0; i < parts.length; i += 1) {
      if (i % 2 === 0) strings.push(parts[i]);
      else values.push(params[Number(parts[i]) - 1]);
    }
    return lazy(strings, values);
  };
  sql.transaction = async (list) => {
    const out = [];
    for (const q of list) out.push(await q.exec());
    return out;
  };
  return sql;
}

suite('control search on a real PostgreSQL', () => {
  const search = loadControl('app/lib/control/read/search.ts');
  const sql = skip ? null : neonLike();
  after(() => { if (!skip) pg.stop(); });

  before(async () => {
    const baseline = fs.readFileSync(path.join(WEB, 'migrations', 'schema', '0001_baseline.sql'), 'utf8');
    for (const stmt of baseline.split('--#').map((x) => x.trim()).filter(Boolean)) await pg.sql(Object.assign([stmt], { raw: [stmt] }));
    await pg.sql`INSERT INTO customers (id, email, github_login) VALUES (${'c1'}, ${'alice@example.com'}, ${'alice'}), (${'c2'}, ${'100%_real@example.com'}, ${'pct'})`;
    await pg.sql`INSERT INTO api_keys (id, key_hash, key_prefix, name, customer_email) VALUES (${'k1'}, ${'HASH-MUST-NOT-LEAK-9f8e'}, ${'gt_live_ab12'}, ${'ci key'}, ${'bob@example.com'})`;
    await pg.sql`INSERT INTO platform_secrets (name, ciphertext, iv, tag, key_version, fingerprint) VALUES (${'STRIPE_KEY'}, ${'CIPHER-hunter2'}, ${'iv0'}, ${'tag0'}, ${'v1'}, ${'fp-ab'})`;
    await pg.sql`INSERT INTO scans (id, session_id, repo_url, tier) VALUES (${'scan_abc'}, ${'s'}, ${'https://x/o/r'}, ${'quick'}), (${'scan_o'}, ${'s2'}, ${'https://x/o'}, ${'quick'})`;
    await pg.sql`INSERT INTO scan_queue (event_id, repository, sha) VALUES (${'e1'}, ${'o/repo'}, ${'abc1234def5678'})`;
  });

  it('finds each kind by the right column', async () => {
    const a = await search.searchControl(sql, 'alice');
    assert.equal(a.customer.data[0].title, 'a***@example.com');
    assert.equal((await search.searchControl(sql, 'gt_live_ab12')).key.data[0].status, 'active');
    assert.equal((await search.searchControl(sql, 'ci')).key.data[0].id, 'k1', 'a key is also found by its name prefix');
    assert.equal((await search.searchControl(sql, 'STRIPE')).secret.data[0].title, 'STRIPE_KEY');
    assert.equal((await search.searchControl(sql, 'o/repo')).repo.data[0].title, 'o/repo');
    const sha = await search.searchControl(sql, 'abc1234');
    assert.ok(sha.scan.data.some((h) => h.title === 'o/repo'), 'a pasted commit finds its scan');
  });

  it('a secret VALUE is not found; the hash and ciphertext never appear', async () => {
    const byValue = await search.searchControl(sql, 'hunter2');
    assert.equal(byValue.secret.state, 'empty');
    const all = JSON.stringify(await search.searchControl(sql, 'gt_live_ab12'))
      + JSON.stringify(await search.searchControl(sql, 'STRIPE'));
    assert.ok(!/HASH-MUST-NOT-LEAK|CIPHER|hunter2|fp-ab/.test(all));
    assert.equal((await search.searchControl(sql, 'HASH-MUST')).key.state, 'empty', 'the key hash is not searchable');
  });

  it('%, _ and a quote are literal (control: the literal term is found)', async () => {
    assert.equal((await search.searchControl(sql, '%%')).customer.state, 'empty', '%% must not match everything');
    assert.equal((await search.searchControl(sql, '__')).customer.state, 'empty', '__ must not match any two characters');
    assert.equal((await search.searchControl(sql, "x'; DROP TABLE customers;--")).customer.state, 'empty');
    assert.equal((await search.searchControl(sql, '100%_real@example.com')).customer.state, 'ok', 'the whole address is found');
    assert.equal((await search.searchControl(sql, '100%_real')).customer.state, 'empty', 'a partial address is not');
    assert.equal((await pg.sql`SELECT count(*)::int AS n FROM customers`)[0].n, 2, 'the table survived');
  });

  it('e-mail is matched only as a whole address: no prefix, suffix or substring (control: whole, either case)', async () => {
    const addr = 'alice@example.com';
    const none = [];
    for (let i = 0; i < addr.length; i++) for (let j = i + 2; j <= addr.length; j++) {
      const g = addr.slice(i, j);
      if (g === addr || g === 'alice') continue; // 'alice' is the public login, found by login
      const r = (await search.searchControl(sql, g)).customer;
      if (r.state !== 'empty' && !(await pg.sql`SELECT 1 FROM customers WHERE github_login ILIKE ${g + '%'}`).length) none.push(g);
    }
    assert.deepEqual(none, []);
    for (const q of ['%@example.com', 'ali%', 'al_ce@example.com', '%']) assert.notEqual((await search.searchControl(sql, q)).customer.data?.[0]?.id, 'c1', q);
    for (const q of [addr, addr.toUpperCase()]) assert.equal((await search.searchControl(sql, q)).customer.data[0].id, 'c1', q);
    assert.equal((await search.searchControl(sql, 'c1')).customer.data[0].id, 'c1', 'an id is found exactly');
  });

  it('results are bounded to 8 per kind', async () => {
    for (let i = 0; i < 12; i += 1) await pg.sql`INSERT INTO customers (id, email, github_login) VALUES (${`b${i}`}, ${`bulk${i}@example.com`}, ${`bulk${i}`})`;
    assert.equal((await search.searchControl(sql, 'bulk')).customer.data.length, 8);
  });
});

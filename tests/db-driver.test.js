// The driver chooser and the pg client's contract that needs no server
// (website/app/lib/db-driver.js, GT-4.4). The values both drivers return are
// held equal against a real PostgreSQL by tests/heavy/db-driver-parity-pg.test.js.
'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createSql, driverFor, closePools, UnsafeRawSql } = require('../website/app/lib/db-driver.js');
const { DRIVER_DOMAIN } = require('./helpers/neon-http-shim');

const POOLS = Symbol.for('gatetest.db.pools');
const ENV_NAMES = ['GATETEST_DB_DRIVER', 'GATETEST_DB_POOL_MAX', 'GATETEST_DB_STATEMENT_TIMEOUT_MS'];

describe('driverFor: the URL picks the driver', () => {
  const cases = [
    ['Neon host', 'postgresql://u:p@ep-cool-123.us-east-2.aws.neon.tech/db?sslmode=require', 'neon'],
    ['Neon build host', 'postgres://u:p@ep-x.neon.build/db', 'neon'],
    ['the test shim host', `postgresql://gt:gt@ep-shim.${DRIVER_DOMAIN}/postgres`, 'neon'],
    ['localhost', 'postgres://gatetest@localhost:5432/gatetest', 'pg'],
    ['127.0.0.1', 'postgresql://gatetest:s@127.0.0.1/gatetest', 'pg'],
    ['a unix socket directory', 'postgresql://gt@localhost/postgres?host=%2Ftmp%2Fsock', 'pg'],
    ['another host', 'postgres://u:p@db.internal.example.com:5432/app', 'pg'],
    // Control pair: a look-alike is not Neon (segments, not substrings).
    ['neon.tech as a prefix of another domain', 'postgres://u@neon.tech.evil.example/db', 'pg'],
    ['notneon.tech', 'postgres://u@notneon.tech/db', 'pg'],
  ];
  for (const [name, url, want] of cases) {
    it(`${name} -> ${want}`, () => assert.equal(driverFor(url, {}), want));
  }

  it('GATETEST_DB_DRIVER overrides the host', () => {
    assert.equal(driverFor('postgres://u@localhost/d', { GATETEST_DB_DRIVER: 'neon' }), 'neon');
    assert.equal(driverFor('postgres://u@ep.neon.tech/d', { GATETEST_DB_DRIVER: 'pg' }), 'pg');
  });

  it('refuses what it cannot serve, out loud', () => {
    assert.throws(() => driverFor('not a url', {}), /not a valid connection URL/);
    assert.throws(() => driverFor('mysql://u@h/d', {}), /must be a postgres:\/\/ URL/);
    assert.throws(() => driverFor('postgres://u@h/d', { GATETEST_DB_DRIVER: 'sqlite' }), /GATETEST_DB_DRIVER must be one of/);
    assert.throws(() => createSql(''), /DATABASE_URL is not set/);
  });

  it('the shim host the test helper serves is the one the chooser treats as Neon', () => {
    assert.match(fs.readFileSync(path.join(__dirname, 'helpers', 'neon-http-shim.js'), 'utf8'), /url: `postgresql:\/\/gt:gt@ep-shim\.\$\{DRIVER_DOMAIN\}/);
  });
});

describe('createSql on the pg path (no server is contacted)', () => {
  afterEach(async () => {
    await closePools();
    for (const n of ENV_NAMES) delete process.env[n];
  });

  const URL_ = 'postgres://gt@127.0.0.1:1/none';
  const poolOf = (url) => globalThis[POOLS].get(url);

  it('builds queries lazily: nothing connects until one is awaited or run in a transaction', () => {
    const sql = createSql(URL_);
    const q = sql`SELECT ${1}`;
    sql.query('SELECT 1', []);
    assert.equal(poolOf(URL_).totalCount, 0, 'building a query opened a connection');
    assert.equal(typeof q.then, 'function');
  });

  it('exposes the Neon surface the codebase uses', () => {
    const sql = createSql(URL_);
    for (const m of ['query', 'unsafe', 'transaction']) assert.equal(typeof sql[m], 'function', m);
    assert.ok(sql.unsafe('id > 1') instanceof UnsafeRawSql);
    assert.throws(() => sql('SELECT 1'), /tagged-template/);
  });

  it('one pool per URL, shared by every client for it; a different URL gets its own', () => {
    createSql(URL_);
    createSql(URL_);
    createSql('postgres://gt@127.0.0.1:2/other');
    assert.equal(globalThis[POOLS].size, 2);
  });

  it('the pool is bounded and times statements out, from env, and refuses a bad value', () => {
    process.env.GATETEST_DB_POOL_MAX = '3';
    process.env.GATETEST_DB_STATEMENT_TIMEOUT_MS = '1234';
    createSql(URL_);
    assert.equal(poolOf(URL_).options.max, 3);
    assert.equal(poolOf(URL_).options.statement_timeout, 1234);
    assert.equal(poolOf(URL_).options.connectionTimeoutMillis, 10000);
    process.env.GATETEST_DB_POOL_MAX = 'lots';
    assert.throws(() => createSql('postgres://gt@127.0.0.1:3/bad'), /GATETEST_DB_POOL_MAX must be a positive integer/);
  });

  it('a connection that cannot be made is an error the caller sees, not a hang or a silent empty result', async () => {
    process.env.GATETEST_DB_POOL_MAX = '1';
    const sql = createSql(URL_);
    await assert.rejects(() => sql`SELECT 1`, (e) => e.code === 'ECONNREFUSED' || /connect/i.test(String(e.message)));
    await assert.rejects(() => sql.transaction([sql`SELECT 1`]), (e) => e.code === 'ECONNREFUSED' || /connect/i.test(String(e.message)));
  });

  it('sql.transaction refuses anything that is not one of its own queries', async () => {
    const sql = createSql(URL_);
    await assert.rejects(() => sql.transaction([Promise.resolve([])]), /takes queries made by this client/);
  });
});

describe('createSql on the Neon path', () => {
  it('returns the Neon client for a Neon host (control for the pg path)', () => {
    const sql = createSql('postgres://u:p@ep-x.neon.tech/db');
    for (const m of ['query', 'unsafe', 'transaction']) assert.equal(typeof sql[m], 'function', m);
    assert.equal(globalThis[POOLS] === undefined || globalThis[POOLS].size === 0, true, 'a Neon URL must not open a pg pool');
  });
});

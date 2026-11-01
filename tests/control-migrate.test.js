'use strict';

/** ADR-008 migrations runner: ordered, applied once, hash-pinned, statement splitting. */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadControl, makeFakeSql, makeReq, WEB } = require('./control-harness');
const { makeTempDir } = require('./helpers/tmp-dir');

const migrate = loadControl('app/lib/control/migrate.ts');
const sessionRoute = loadControl('app/api/control/session/route.ts', { 'app/lib/admin-session.ts': { getAdminSessionLoginAsync: async () => null } });

function dirWith(files) {
  const dir = makeTempDir('control-migrate-');
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  return dir;
}

describe('ensureMigrated', () => {
  it('applies files in numeric order, once each, and records name + sha256', async () => {
    const dir = dirWith({ '0002_b.sql': 'CREATE TABLE b (x int)', '0001_a.sql': 'CREATE TABLE a (x int)\n--;;\nCREATE INDEX a_x ON a (x)' });
    const { sql, db } = makeFakeSql();
    const first = await migrate.ensureMigrated(sql, { dir });
    assert.equal(first.state, 'ok');
    assert.deepEqual(first.applied, ['0001_a.sql', '0002_b.sql']);
    assert.deepEqual(db.statements, ['CREATE TABLE a (x int)', 'CREATE INDEX a_x ON a (x)', 'CREATE TABLE b (x int)']);
    assert.match(db.ledger.get('0001_a.sql'), /^[0-9a-f]{64}$/);
    const again = await migrate.ensureMigrated(sql, { dir });
    assert.deepEqual([again.state, again.applied], ['ok', []]);
    assert.equal(db.statements.length, 3, 'nothing ran twice');
  });

  it('a file whose hash changed after it was applied is REFUSED, and nothing later runs', async () => {
    const dir = dirWith({ '0001_a.sql': 'CREATE TABLE a (x int)' });
    const { sql, db } = makeFakeSql();
    assert.equal((await migrate.ensureMigrated(sql, { dir })).state, 'ok');
    fs.writeFileSync(path.join(dir, '0001_a.sql'), 'CREATE TABLE a (x bigint)');
    fs.writeFileSync(path.join(dir, '0002_b.sql'), 'CREATE TABLE b (x int)');
    const r = await migrate.ensureMigrated(sql, { dir });
    assert.equal(r.state, 'not_checked');
    assert.match(r.reason, /0001_a\.sql changed after it was applied/);
    assert.deepEqual(r.applied, []);
    assert.equal(db.ledger.has('0002_b.sql'), false);
  });

  it('a failing file is not_checked with the reason and leaves no ledger row; an empty or missing dir is not_checked', async () => {
    const dir = dirWith({ '0001_a.sql': 'CREATE TABLE a (x int)' });
    const fake = makeFakeSql();
    fake.flags.failTransaction = true;
    const r = await migrate.ensureMigrated(fake.sql, { dir });
    assert.equal(r.state, 'not_checked');
    assert.equal(r.reason, 'migration_failed');
    assert.equal(/refused/.test(r.reason), false, 'raw driver text is not in the reason');
    assert.equal(fake.db.ledger.size, 0);
    assert.equal((await migrate.ensureMigrated(makeFakeSql().sql, { dir: dirWith({}) })).state, 'not_checked');
    assert.equal((await migrate.ensureMigrated(makeFakeSql().sql, { dir: path.join(dir, 'nope') })).state, 'not_checked');
  });

  it('a dollar-quoted body is one statement (only a line holding exactly --;; separates)', () => {
    const parts = migrate.statementsOf('CREATE FUNCTION f() RETURNS int AS $$\nBEGIN RETURN 1; END;\n$$ LANGUAGE plpgsql\n--;;\nSELECT 1');
    assert.equal(parts.length, 2);
    assert.match(parts[0], /END;\n\$\$ LANGUAGE plpgsql$/);
  });
});

describe('the shipped migrations', () => {
  const dir = path.join(WEB, 'migrations');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();

  // Each Mission Control stage owns a block: core 0001-0019, step-up 0020-0029,
  // persistence 0030-0049. Every shipped file is checked; the core tables must
  // sit in core's own block.
  it('are uniquely numbered 0001-0049, idempotent, apply through the runner, and core holds 0001-0019', async () => {
    assert.ok(files.length >= 7);
    const seen = new Set();
    for (const f of files) {
      assert.match(f, /^\d{4}_[a-z0-9_]+\.sql$/, `${f}: name is not NNNN_name.sql`);
      const n = Number(f.slice(0, 4));
      assert.ok(n >= 1 && n <= 49, `${f} is outside 0001-0049`);
      assert.ok(!seen.has(n), `${f} reuses number ${n}`);
      seen.add(n);
      if (/^\d{4}_control_(audit|sessions|roles|events|heartbeats|severity_overrides|tenant_controls)\.sql$/.test(f)) {
        assert.ok(n <= 19, `${f} is a core table outside core's block 0001-0019`);
      }
      const body = fs.readFileSync(path.join(dir, f), 'utf8');
      for (const s of migrate.statementsOf(body)) {
        assert.match(s, /IF NOT EXISTS|CREATE OR REPLACE|DROP TRIGGER IF EXISTS|CREATE TRIGGER/, `${f}: non-idempotent statement: ${s.slice(0, 60)}`);
      }
    }
    const { sql, db } = makeFakeSql();
    const r = await migrate.ensureMigrated(sql, { dir });
    assert.deepEqual(r.applied, files);
    assert.equal(db.ledger.size, files.length);
  });

  it('create every table ADR-008 section 2.3 assigns to this stage', () => {
    const all = files.map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
    for (const t of ['control_audit', 'control_sessions', 'control_roles', 'control_events', 'control_heartbeats', 'control_severity_overrides', 'control_tenant_controls']) {
      assert.match(all, new RegExp(`CREATE TABLE IF NOT EXISTS ${t}\\b`), t);
    }
    assert.match(all, /source\s+TEXT PRIMARY KEY[\s\S]*beat_at[\s\S]*state[\s\S]*detail\s+JSONB/);
  });
});

describe('login bridge refuses what it should', () => {
  it('cross-origin and no legacy admin session are refused before any database work', async () => {
    const cross = await sessionRoute.POST(makeReq({ method: 'POST' }));
    assert.equal(cross.status, 403);
    const noLegacy = await sessionRoute.POST(makeReq({ method: 'POST', headers: { 'sec-fetch-site': 'same-origin' } }));
    assert.equal(noLegacy.status, 401);
  });
});

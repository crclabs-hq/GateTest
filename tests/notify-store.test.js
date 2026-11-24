/**
 * Tests for website/app/lib/notify-store.js — the "email me when it
 * launches" capture behind /api/notify (first topic: pentest,
 * Craig 2026-07-14).
 *
 * Uses the same fake Neon tagged-template `sql` recorder as the other
 * store tests: queries are captured as flattened strings and canned row
 * sets are returned in order.
 */

'use strict';

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');

const Store = require('../website/app/lib/notify-store');
const ledger = require('./helpers/schema-ledger');

// The table is created by the migration runner (ADR-003): the store only asks the ledger.
beforeEach(() => ledger.at(1));
afterEach(() => ledger.reset());

function fakeSql(results = []) {
  const queries = [];
  let i = 0;
  const sql = (strings, ...values) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    queries.push({ text, values });
    const result = i < results.length ? results[i] : [];
    i += 1;
    return Promise.resolve(result);
  };
  sql.queries = queries;
  return sql;
}

// ---------------------------------------------------------------------------
// isValidEmail / normalizeEmail
// ---------------------------------------------------------------------------

describe('isValidEmail', () => {
  test('accepts ordinary addresses', () => {
    assert.strictEqual(Store.isValidEmail('craig@gatetest.ai'), true);
    assert.strictEqual(Store.isValidEmail('a.b+tag@sub.example.co.nz'), true);
  });

  test('rejects garbage', () => {
    assert.strictEqual(Store.isValidEmail(''), false);
    assert.strictEqual(Store.isValidEmail('   '), false);
    assert.strictEqual(Store.isValidEmail('no-at-sign'), false);
    assert.strictEqual(Store.isValidEmail('two@@ats.com'), false);
    assert.strictEqual(Store.isValidEmail('spaces in@email.com'), false);
    assert.strictEqual(Store.isValidEmail('no-tld@domain'), false);
    assert.strictEqual(Store.isValidEmail(null), false);
    assert.strictEqual(Store.isValidEmail(42), false);
  });

  test('rejects addresses over the RFC 5321 length cap', () => {
    const long = `${'a'.repeat(250)}@example.com`;
    assert.strictEqual(Store.isValidEmail(long), false);
  });
});

describe('schema behind or unreadable (control: never a success, never a query)', () => {
  test('every operation throws schema_not_checked and issues no statement when the ledger is behind', async () => {
    ledger.at(0);
    const sql = fakeSql([[{ id: 1 }]]);
    const args = { email: 'a@example.com', topic: 'pentest' };
    for (const run of [() => Store.addSignup(sql, args), () => Store.listSignups(sql, 'pentest'), () => Store.removeSignup(sql, args)]) {
      await assert.rejects(run, (e) => e.code === 'schema_not_checked' && /schema at 0, needs 1/.test(e.message));
    }
    assert.strictEqual(sql.queries.length, 0);
  });

  test('an unreadable ledger is not checked too, and the store runs no DDL of its own', async () => {
    ledger.unreadable();
    const sql = fakeSql();
    await assert.rejects(() => Store.addSignup(sql, { email: 'a@example.com', topic: 'pentest' }), /ledger unreadable: connection refused/);
    assert.strictEqual(sql.queries.length, 0);
    assert.doesNotMatch(require('node:fs').readFileSync(require.resolve('../website/app/lib/notify-store'), 'utf8'), /CREATE\s+TABLE/i);
  });
});

describe('normalizeEmail', () => {
  test('trims and lowercases', () => {
    assert.strictEqual(Store.normalizeEmail('  Craig@GateTest.AI '), 'craig@gatetest.ai');
  });
});

// ---------------------------------------------------------------------------
// addSignup
// ---------------------------------------------------------------------------

describe('addSignup', () => {
  test('inserts a normalized row and reports new signup', async () => {
    const sql = fakeSql([[{ id: 1 }]]);
    const result = await Store.addSignup(sql, { email: ' Craig@GateTest.AI ', topic: 'pentest' });
    assert.deepStrictEqual(result, { ok: true, alreadySignedUp: false });
    const insert = sql.queries.find((q) => q.text.startsWith('INSERT INTO notify_signups'));
    assert.ok(insert, 'INSERT issued');
    assert.strictEqual(insert.values[0], 'craig@gatetest.ai');
    assert.strictEqual(insert.values[1], 'pentest');
    assert.match(insert.text, /ON CONFLICT \(email, topic\) DO NOTHING/);
  });

  test('repeat signup is a no-op, not an error', async () => {
    const sql = fakeSql([[]]); // ON CONFLICT DO NOTHING returns no rows
    const result = await Store.addSignup(sql, { email: 'craig@gatetest.ai', topic: 'pentest' });
    assert.deepStrictEqual(result, { ok: true, alreadySignedUp: true });
  });

  test('rejects invalid email', async () => {
    const sql = fakeSql();
    await assert.rejects(
      () => Store.addSignup(sql, { email: 'not-an-email', topic: 'pentest' }),
      /invalid email/
    );
    assert.strictEqual(sql.queries.length, 0, 'no query issued');
  });

  test('rejects unknown topic', async () => {
    const sql = fakeSql();
    await assert.rejects(
      () => Store.addSignup(sql, { email: 'craig@gatetest.ai', topic: 'jetpacks' }),
      /invalid topic/
    );
    assert.strictEqual(sql.queries.length, 0, 'no query issued');
  });

  test('requires sql', async () => {
    await assert.rejects(
      () => Store.addSignup(null, { email: 'craig@gatetest.ai', topic: 'pentest' }),
      /sql is required/
    );
  });
});

// ---------------------------------------------------------------------------
// listSignups
// ---------------------------------------------------------------------------

describe('listSignups', () => {
  test('returns rows for a valid topic', async () => {
    const rows = [
      { email: 'a@example.com', created_at: '2026-07-14T00:00:00Z' },
      { email: 'b@example.com', created_at: '2026-07-14T01:00:00Z' },
    ];
    const sql = fakeSql([rows]);
    const result = await Store.listSignups(sql, 'pentest');
    assert.deepStrictEqual(result, rows);
    const select = sql.queries.find((q) => q.text.startsWith('SELECT email'));
    assert.ok(select, 'SELECT issued');
    assert.strictEqual(select.values[0], 'pentest');
  });

  test('rejects unknown topic', async () => {
    const sql = fakeSql();
    await assert.rejects(() => Store.listSignups(sql, 'jetpacks'), /invalid topic/);
  });
});

// ---------------------------------------------------------------------------
// removeSignup — the removal path (onboarding audit 05-synthesis.md §7 PR 9:
// "/api/notify has no removal path today … so this PR adds removeSignup and
// a removal route BEFORE topic gluecron joins VALID_TOPICS"). The form's
// promise is "Stored only to send this one email; reply to remove." — a
// reply is only honoured if the operator has a way to delete the row.
// ---------------------------------------------------------------------------

describe('removeSignup', () => {
  test('deletes the normalized (email, topic) row and reports it removed', async () => {
    const sql = fakeSql([[{ id: 7 }]]);
    const result = await Store.removeSignup(sql, { email: ' Craig@GateTest.AI ', topic: 'pentest' });
    assert.deepStrictEqual(result, { ok: true, removed: true });
    const del = sql.queries.find((q) => q.text.startsWith('DELETE FROM notify_signups'));
    assert.ok(del, 'DELETE issued');
    assert.match(del.text, /WHERE email = \? AND topic = \? RETURNING id/);
    assert.deepStrictEqual(del.values, ['craig@gatetest.ai', 'pentest']);
  });

  test('a delete that matched nothing says removed:false — never a false success', async () => {
    const sql = fakeSql([[]]);
    const result = await Store.removeSignup(sql, { email: 'nobody@example.com', topic: 'pentest' });
    assert.deepStrictEqual(result, { ok: true, removed: false });
  });

  test('rejects invalid email and unknown topic before any query', async () => {
    const sql = fakeSql();
    await assert.rejects(() => Store.removeSignup(sql, { email: 'nope', topic: 'pentest' }), /invalid email/);
    await assert.rejects(() => Store.removeSignup(sql, { email: 'a@example.com', topic: 'jetpacks' }), /invalid topic/);
    assert.strictEqual(sql.queries.length, 0, 'no query issued');
  });

  test('requires sql', async () => {
    await assert.rejects(() => Store.removeSignup(null, { email: 'a@example.com', topic: 'pentest' }), /sql is required/);
  });
});

/**
 * A notify_signups table held in memory, answering the three statements the
 * store issues. It is the "removal fixture" of PR 9's proof: rows go in
 * through addSignup and must be gone after removeSignup, read back through
 * listSignups — the real store code end to end, faked only at the database.
 */
function tableSql() {
  const rows = [];
  let nextId = 1;
  const sql = (strings, ...values) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    if (text.startsWith('INSERT INTO notify_signups')) {
      const [email, topic] = values;
      if (rows.some((r) => r.email === email && r.topic === topic)) return Promise.resolve([]);
      const row = { id: nextId++, email, topic, created_at: new Date(Date.UTC(2026, 9, 15, 0, 0, nextId)).toISOString() };
      rows.push(row);
      return Promise.resolve([{ id: row.id }]);
    }
    if (text.startsWith('DELETE FROM notify_signups')) {
      const [email, topic] = values;
      const i = rows.findIndex((r) => r.email === email && r.topic === topic);
      return Promise.resolve(i === -1 ? [] : rows.splice(i, 1).map((r) => ({ id: r.id })));
    }
    if (text.startsWith('SELECT email, created_at FROM notify_signups')) {
      const [topic] = values;
      return Promise.resolve(rows.filter((r) => r.topic === topic).map(({ email, created_at }) => ({ email, created_at })));
    }
    return Promise.reject(new Error(`tableSql: unexpected statement: ${text}`));
  };
  sql.rows = rows;
  return sql;
}

describe('the removal fixture: a signup goes in, and a removal takes it out', () => {
  test('add → list shows it → remove → list is empty; the other topic is untouched', async () => {
    const sql = tableSql();
    await Store.addSignup(sql, { email: 'Reader@Example.com', topic: 'gluecron' });
    await Store.addSignup(sql, { email: 'reader@example.com', topic: 'pentest' });
    assert.deepStrictEqual((await Store.listSignups(sql, 'gluecron')).map((r) => r.email), ['reader@example.com']);

    const removed = await Store.removeSignup(sql, { email: 'READER@example.com', topic: 'gluecron' });
    assert.deepStrictEqual(removed, { ok: true, removed: true });
    assert.deepStrictEqual(await Store.listSignups(sql, 'gluecron'), [], 'the gluecron row is gone');
    assert.deepStrictEqual((await Store.listSignups(sql, 'pentest')).map((r) => r.email), ['reader@example.com'], 'the pentest row stays');

    const again = await Store.removeSignup(sql, { email: 'reader@example.com', topic: 'gluecron' });
    assert.deepStrictEqual(again, { ok: true, removed: false }, 'a second removal reports nothing removed');
  });
});

describe('every topic can be added and removed (the five /coming lists included)', () => {
  const TOPICS = ['pentest', 'gluecron', 'exploit-proof', 'detonation', 'server-shield', 'threat-intel', 'assurance-modes'];  // retired-ok: the stored notify-topic id

  test('VALID_TOPICS is exactly the known set', () => {
    assert.deepStrictEqual([...Store.VALID_TOPICS].sort(), [...TOPICS].sort());
  });

  for (const topic of TOPICS) {
    test(`topic ${topic}: add, list, remove, list again`, async () => {
      const sql = tableSql();
      assert.deepStrictEqual(await Store.addSignup(sql, { email: 'Reader@Example.com', topic }), { ok: true, alreadySignedUp: false });
      assert.deepStrictEqual(await Store.addSignup(sql, { email: 'reader@example.com', topic }), { ok: true, alreadySignedUp: true });
      assert.deepStrictEqual((await Store.listSignups(sql, topic)).map((r) => r.email), ['reader@example.com']);
      assert.deepStrictEqual(await Store.removeSignup(sql, { email: 'READER@example.com', topic }), { ok: true, removed: true });
      assert.deepStrictEqual(await Store.listSignups(sql, topic), []);
    });
  }

  test('control: an unknown topic is refused by add, list and remove, with no query', async () => {
    const sql = tableSql();
    await assert.rejects(() => Store.addSignup(sql, { email: 'a@example.com', topic: 'jetpacks' }), /invalid topic/);
    await assert.rejects(() => Store.listSignups(sql, 'jetpacks'), /invalid topic/);
    await assert.rejects(() => Store.removeSignup(sql, { email: 'a@example.com', topic: 'jetpacks' }), /invalid topic/);
    assert.strictEqual(sql.rows.length, 0);
  });

  test('topics are independent: removing one leaves the others', async () => {
    const sql = tableSql();
    for (const topic of TOPICS) await Store.addSignup(sql, { email: 'a@example.com', topic });
    await Store.removeSignup(sql, { email: 'a@example.com', topic: 'detonation' });
    assert.strictEqual(sql.rows.length, TOPICS.length - 1);
    assert.ok(!sql.rows.some((r) => r.topic === 'detonation'));
  });
});

describe('no topic collects an email it cannot remove', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const ROUTE = path.join(__dirname, '..', 'website', 'app', 'api', 'admin', 'notify', 'route.ts');

  test('the Gluecron door collects under topic "gluecron", the topic its page posts', () => {
    assert.ok(Store.VALID_TOPICS.has('gluecron'), 'VALID_TOPICS includes gluecron (/connect/gluecron posts it)');
    const door = fs.readFileSync(path.join(__dirname, '..', 'website', 'app', 'lib', 'gluecron-door.ts'), 'utf8');
    const m = /export const GLUECRON_NOTIFY_TOPIC = "([^"]+)";/.exec(door);
    assert.ok(m, 'lib/gluecron-door.ts declares GLUECRON_NOTIFY_TOPIC');
    assert.ok(Store.VALID_TOPICS.has(m[1]), `the page's topic "${m[1]}" is one the store accepts`);
  });

  test('removeSignup exists and the admin removal route exports DELETE through the store', () => {
    assert.strictEqual(typeof Store.removeSignup, 'function');
    assert.ok(fs.existsSync(ROUTE), 'website/app/api/admin/notify/route.ts exists');
    const src = fs.readFileSync(ROUTE, 'utf8');
    assert.match(src, /export async function DELETE\(req: NextRequest\)/);
    assert.match(src, /removeSignup/);
  });
});

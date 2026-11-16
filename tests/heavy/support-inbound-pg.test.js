// =============================================================================
// INBOUND SUPPORT MAIL ON A REAL POSTGRES (GT-F.12 follow-up)
// =============================================================================
// tests/support-inbound.test.js runs website/app/lib/support/inbound.js against
// a stand-in that only reads the statements' text. Two statements had never run
// on a real server: the partial unique index
//   CREATE UNIQUE INDEX IF NOT EXISTS idx_support_inbound_ref ... WHERE ticket_ref LIKE 'mail:%'
// (now in the baseline, website/migrations/schema) and the matching
//   INSERT ... ON CONFLICT (ticket_ref) WHERE ticket_ref LIKE 'mail:%' DO NOTHING RETURNING id
// This file drives the real handleInbound over a throwaway PostgreSQL
// (tests/helpers/pg-local.js: untyped parameters like the Neon driver):
//   - the schema and the index come from the migration runner (ADR-003); before it the mail is not recorded
//   - a first mail inserts one ticket and one message (201)
//   - an identical mail is a duplicate: same ticket id, no extra message (200)
//   - two concurrent identical mails produce exactly one ticket
//   - a different mail creates a second ticket
// When no PostgreSQL 16+ is installed the suite says NOT CHECKED, never a pass;
// GATETEST_REQUIRE_PG=1 (set by the merge gate) turns that into a failure.
// =============================================================================

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const { handleInbound, INBOUND_ENABLED_ENV, INBOUND_SECRET_ENV } = require(path.join(ROOT, 'website', 'app', 'lib', 'support', 'inbound.js'));
const { startLocalPg } = require('../helpers/pg-local');
const { runMigrations } = require(path.join(ROOT, 'website', 'app', 'lib', 'migrate', 'runner'));
const { fromUrl } = require(path.join(ROOT, 'website', 'app', 'lib', 'migrate', 'adapter'));
const gate = require(path.join(ROOT, 'website', 'app', 'lib', 'migrate', 'require-schema'));
const MIGRATIONS = path.join(ROOT, 'website', 'migrations', 'schema');

const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# support-inbound-pg: ${skip}\n`);

const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip
  ? describe
  : (name) => (required
    ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); })
    : it(name, { skip }, () => {}));

const SECRET = 'pg-test-secret';
const env = { [INBOUND_ENABLED_ENV]: '1', [INBOUND_SECRET_ENV]: SECRET };
const allow = { check: async () => ({ allowed: true }) };
const limiters = { sender: allow, global: allow };

/** The real handler over the real client; the rate limiters are not under test here. */
const send = (mail) => handleInbound({
  rawBody: JSON.stringify(mail),
  authorization: `Bearer ${SECRET}`,
  env,
  getSql: () => pg.sql,
  limiters,
});

suite('inbound support mail on a real PostgreSQL', () => {
  const { sql } = pg;
  before(() => gate.useAdapterForTests(fromUrl(pg.url)));
  after(() => { gate.useAdapterForTests(null); pg.stop(); });

  const tickets = async () => Number((await sql`SELECT COUNT(*) AS n FROM support_conversations WHERE ticket_ref LIKE 'mail:%'`)[0].n);
  const messages = async () => Number((await sql`SELECT COUNT(*) AS n FROM support_messages`)[0].n);

  it('before migrations the mail is NOT recorded (503) and nothing is created (control)', async () => {
    const r = await send({ from: 'early@example.com', subject: 'x', text: 'before the schema' });
    assert.equal(r.status, 503);
    assert.match(r.body.reason, /NOT recorded/);
    const t = await sql`SELECT 1 FROM information_schema.tables WHERE table_name = 'support_conversations'`;
    assert.equal(t.length, 0);
  });

  it('after the runner, the partial unique index exists (baseline-owned) and a mail files twice cleanly', async () => {
    assert.equal((await runMigrations(fromUrl(pg.url), MIGRATIONS)).status, 'applied');
    gate.useAdapterForTests(fromUrl(pg.url));
    const first = await send({ from: 'ddl@example.com', subject: 'one', text: 'first mail' });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const second = await send({ from: 'ddl@example.com', subject: 'two', text: 'second mail' });
    assert.equal(second.status, 201, 'a second mail files clean');
    const idx = await sql`SELECT indexdef FROM pg_indexes WHERE indexname = 'idx_support_inbound_ref'`;
    assert.equal(idx.length, 1, 'exactly one such index');
    assert.match(idx[0].indexdef, /UNIQUE/);
    assert.match(idx[0].indexdef, /mail:%/, 'it is the partial index');
  });

  it('a first mail inserts one ticket and one message', async () => {
    const t0 = await tickets();
    const m0 = await messages();
    const r = await send({ from: 'Alice <alice@example.com>', subject: 'Help', text: 'my scan is stuck' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(await tickets(), t0 + 1);
    assert.equal(await messages(), m0 + 1);
    const [row] = await sql`SELECT channel, contact_email, last_state, handoff_reason FROM support_conversations WHERE id = ${r.body.ticket}`;
    assert.deepEqual({ ...row }, { channel: 'email', contact_email: 'alice@example.com', last_state: 'handoff', handoff_reason: 'inbound_mail' });
  });

  it('an identical mail is a duplicate: the same ticket id and no new message', async () => {
    const mail = { from: 'bob@example.com', subject: 'Dup', text: 'same words' };
    const a = await send(mail);
    assert.equal(a.status, 201);
    const t1 = await tickets();
    const m1 = await messages();
    const b = await send(mail);
    assert.equal(b.status, 200, JSON.stringify(b.body));
    assert.equal(b.body.duplicate, true);
    assert.equal(b.body.ticket, a.body.ticket);
    assert.equal(await tickets(), t1);
    assert.equal(await messages(), m1);
  });

  it('two concurrent identical mails produce exactly one ticket', async () => {
    const mail = { from: 'carol@example.com', subject: 'Race', text: 'sent twice at once' };
    const t0 = await tickets();
    const [x, y] = await Promise.all([send(mail), send(mail)]);
    assert.deepEqual([x.status, y.status].sort(), [200, 201], `${JSON.stringify(x.body)} ${JSON.stringify(y.body)}`);
    assert.equal(await tickets(), t0 + 1);
    const rows = await sql`SELECT id FROM support_conversations WHERE contact_email = 'carol@example.com'`;
    assert.equal(rows.length, 1);
    assert.equal((await sql`SELECT COUNT(*) AS n FROM support_messages WHERE conversation_id = ${rows[0].id}`)[0].n, 1);
  });

  it('a different mail creates a second ticket (control)', async () => {
    const a = await send({ from: 'dave@example.com', subject: 'S', text: 'body one' });
    const b = await send({ from: 'dave@example.com', subject: 'S', text: 'body two' });
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    assert.notEqual(a.body.ticket, b.body.ticket);
  });
});

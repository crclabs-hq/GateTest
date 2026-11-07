// =============================================================================
// NOISE DISMISSALS ON A REAL POSTGRES (GT-F.44 part 2)
// =============================================================================
// tests/noise-dismissal-sync.test.js drives the handler over a stand-in. This
// file runs the real statements of website/app/lib/noise-dismissals.js over a
// throwaway PostgreSQL (tests/helpers/pg-local.js), through sql.query(text,
// params) exactly as the pinned Neon driver (^1.0) exposes it:
//   - the additive ALTER ... ADD COLUMN IF NOT EXISTS and the (owner_hash, ts)
//     index are idempotent (run twice, one column, one index)
//   - the write stores owner_hash, and NULL for an anonymous dismissal
//   - a website dismissal (no key) takes the owner of the scan it names, from
//     the real usage_events ledger; an ownerless scan stays NULL
//   - the read returns only the key owner's rules, never another owner's,
//     never an anonymous row, and never a path
// When no PostgreSQL 16+ is installed the suite says NOT CHECKED, never a pass;
// GATETEST_REQUIRE_PG=1 (set by the merge gate) turns that into a failure.
// =============================================================================

'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const {
  handleDismissals, ownerHashFor, ensureOwnerColumn, insertDismissal, ownerForDismissal,
} = require(path.join(ROOT, 'website', 'app', 'lib', 'noise-dismissals.js'));
const usageLedger = require(path.join(ROOT, 'website', 'app', 'lib', 'usage-ledger.js'));
const { startLocalPg } = require('../helpers/pg-local');
const { runMigrations } = require(path.join(ROOT, 'website', 'app', 'lib', 'migrate', 'runner'));
const { fromUrl } = require(path.join(ROOT, 'website', 'app', 'lib', 'migrate', 'adapter'));
const gate = require(path.join(ROOT, 'website', 'app', 'lib', 'migrate', 'require-schema'));
/** ADR-003: the migration runner builds the schema; the store only asks the ledger. */
async function migrate(pg) {
  const adapter = fromUrl(pg.url, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
  assert.equal((await runMigrations(adapter, path.join(ROOT, 'website', 'migrations', 'schema'))).status, 'applied');
  gate.useAdapterForTests(adapter);
}

const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# noise-dismissals-pg: ${skip}\n`);

const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip
  ? describe
  : (name) => (required
    ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); })
    : it(name, { skip }, () => {}));

/**
 * The Neon `sql.query(text, params)` shape over the local client: the
 * statement's $n placeholders become the tagged-template holes (the helper
 * sends them as untyped bound parameters, like the driver does).
 */
function neonLike(sql) {
  return {
    query(text, params = []) {
      const strings = text.split(/\$\d+/);
      if (strings.length - 1 !== params.length) throw new Error('placeholder count differs from params');
      return sql(strings, ...params);
    },
  };
}

const CAP_A = 'cs_test_' + 'A'.repeat(40);
const CAP_NONE = 'cs_test_' + 'N'.repeat(40);
const OWNER_A = { id: 'mcp-sub_A', customer_email: 'a@example.com' };
const OWNER_B = { id: 'mcp-sub_B', customer_email: 'b@example.com' };

suite('finding_dismissals owner scoping on a real PostgreSQL', () => {
  const db = neonLike(pg.sql);
  after(() => { gate.useAdapterForTests(null); pg.stop(); });

  const dismiss = (rule, file, owner) => insertDismissal(db, {
    scanId: 'pi_1', rule, file, line: 3, reason: 'false-positive', comment: 'private note', ip: '203.0.113.9',
    ownerHash: owner ? ownerHashFor(owner) : null,
  });

  it('the runner builds the table, owner_hash and its index; the store asks the ledger and runs no DDL', async () => {
    await migrate(pg);
    await ensureOwnerColumn(db);
    await ensureOwnerColumn(db);
    const cols = await pg.sql`SELECT column_name FROM information_schema.columns WHERE table_name = 'finding_dismissals' AND column_name = 'owner_hash'`;
    assert.equal(cols.length, 1, 'exactly one owner_hash column');
    const idx = await pg.sql`SELECT indexdef FROM pg_indexes WHERE indexname = 'finding_dismissals_owner_ts_idx'`;
    assert.equal(idx.length, 1, 'exactly one such index');
    assert.match(idx[0].indexdef, /\(owner_hash, ts DESC\)/);
  });

  it('the write stores owner_hash, and NULL for an anonymous dismissal', async () => {
    const idA = await dismiss('security:eval', 'src/a.js', OWNER_A);
    const idAnon = await dismiss('security:eval', 'src/a.js', null);
    const rows = await pg.sql`SELECT id, owner_hash FROM finding_dismissals ORDER BY id`;
    const byId = new Map(rows.map((r) => [String(r.id), r.owner_hash]));
    assert.equal(byId.get(String(idA)), ownerHashFor(OWNER_A));
    assert.equal(byId.get(String(idAnon)), null);
  });

  it('the read returns only the owner\'s rules, with counts, and no path or note', async () => {
    await dismiss('security:eval', 'src/other.js', OWNER_A);
    await dismiss('lint:no-var', 'src/b.js', OWNER_A);
    await dismiss('secrets:token', 'src/c.js', OWNER_B);
    const read = (owner) => handleDismissals({
      req: { headers: {} },
      authenticate: async () => ({ ok: true, key: owner }),
      getSql: () => db,
    });

    const a = await read(OWNER_A);
    assert.equal(a.status, 200, JSON.stringify(a.body));
    assert.deepEqual(a.body.rules, [{ rule: 'security:eval', count: 2 }, { rule: 'lint:no-var', count: 1 }]);

    const b = await read(OWNER_B);
    assert.deepEqual(b.body.rules, [{ rule: 'secrets:token', count: 1 }]);

    const text = JSON.stringify([a.body, b.body]);
    for (const leak of ['src/', 'private note', '203.0.113.9', 'pi_1', 'example.com']) assert.ok(!text.includes(leak), leak);

    const nobody = await read({ id: 'mcp-sub_C', customer_email: 'c@example.com' });
    assert.deepEqual(nobody.body.rules, [], 'an owner with no dismissals gets none, not the anonymous rows');
  });

  it('a website dismissal on a scan takes that scan\'s ledger owner; an ownerless scan stays NULL', async () => {
    const eventFor = (owner, scanId) => ({
      accountKey: usageLedger.resolveAccountKey({ email: owner.customer_email }), surface: 'web', scanId,
    });
    await usageLedger.recordUsage(pg.sql, eventFor(OWNER_A, CAP_A));
    await usageLedger.recordUsage(pg.sql, { accountKey: 'checkout:cs_anon', surface: 'web', scanId: CAP_NONE });
    const noKey = { req: { headers: {} }, authenticate: async () => ({ ok: false }), getSql: () => db };

    const ownerA = await ownerForDismissal({ ...noKey, scanId: CAP_A });
    assert.equal(ownerA, ownerHashFor(OWNER_A), 'the ledger key and the API-key owner are one string');
    await insertDismissal(db, { rule: 'web:site-rule', file: 'x.js', scanId: CAP_A, ownerHash: ownerA });
    assert.equal(await ownerForDismissal({ ...noKey, scanId: '1' }), null, 'a guessed numeric id does not attribute');
    const none = await ownerForDismissal({ ...noKey, scanId: CAP_NONE });
    assert.equal(none, null);
    await insertDismissal(db, { rule: 'web:ownerless', file: 'x.js', scanId: CAP_NONE, ownerHash: none });

    const read = (owner) => handleDismissals({ req: { headers: {} }, authenticate: async () => ({ ok: true, key: owner }), getSql: () => db });
    assert.ok((await read(OWNER_A)).body.rules.some((r) => r.rule === 'web:site-rule'), 'in A\'s list');
    assert.ok(!(await read(OWNER_B)).body.rules.some((r) => r.rule === 'web:site-rule'), 'not in B\'s list');
    for (const o of [OWNER_A, OWNER_B]) assert.ok(!(await read(o)).body.rules.some((r) => r.rule === 'web:ownerless'));
    const nulls = await pg.sql`SELECT COUNT(*) AS n FROM finding_dismissals WHERE rule = 'web:ownerless' AND owner_hash IS NULL`;
    assert.equal(Number(nulls[0].n), 1);
  });
});

'use strict';
// The claim at depth (2026-11-21). The fairness cap first shipped with a per-row subquery over the whole
// candidate set: with one capped flooding owner, 2,000 queued rows cost 382 ms and 50,000 cost 30 s, while
// the statement holds the slot lock. This pins the SHAPE that makes the cost linear and bounded, robust to
// load (no wall-clock): the candidate set is read once (no node under it runs more than once), the order is
// a top-N over a bounded window, the cover test is hashed, and concurrent claimers never double-claim or
// exceed the cap of N slots. Real throwaway PostgreSQL.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { startLocalPg } = require('../helpers/pg-local');
const store = require('../../website/app/lib/scan-queue-store.js');
const { runMigrations } = require('../../website/app/lib/migrate/runner');
const { fromUrl } = require('../../website/app/lib/migrate/adapter');
const gate = require('../../website/app/lib/migrate/require-schema');

const MIGRATIONS = path.join(__dirname, '..', '..', 'website', 'migrations', 'schema');
const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip ? describe : (name) => (required
  ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); })
  : it(name, { skip }, () => {}));

suite('the claim stays linear and bounded at depth (real PostgreSQL)', () => {
  const { sql } = pg;
  before(async () => {
    assert.equal((await runMigrations(fromUrl(pg.url), MIGRATIONS)).status, 'applied');
    gate.useAdapterForTests(fromUrl(pg.url));
  });
  after(() => { gate.useAdapterForTests(null); pg.stop(); });

  const reset = async (n) => { await sql`DELETE FROM scan_slots`; await sql`DELETE FROM scan_queue`; await store.ensureScanSlots(sql, { concurrency: n }); };

  /** The claim's EXPLAIN ANALYZE plan text, by replaying the statement the store sends with EXPLAIN in front. */
  async function claimPlan(concurrency) {
    let plan = [];
    const explain = (strings, ...values) => {
      const s = [...strings];
      s[0] = `EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) ${s[0]}`;
      s.raw = s;
      return sql(s, ...values).then((r) => { plan = r.map((x) => x['QUERY PLAN']); return r; });
    };
    await store.claimNextJobOutcome(explain, { concurrency }).catch(() => {});
    return plan.join('\n');
  }

  it('a capped flooding owner at 5,000 queued rows: candidates read once, top-N over a bounded window, hashed cover test', async () => {
    await reset(2);
    await sql`INSERT INTO scan_queue (event_id, repository, sha, ref, host, status, attempts, next_run_at, metadata)
      SELECT 'q-' || g, CASE WHEN g <= 4000 THEN 'flood/r' || (g % 7) ELSE 'o' || (g % 20) || '/r' END,
             lpad(g::text, 40, '0'), 'refs/heads/b' || g, 'github', 'queued', 0,
             NOW() - make_interval(mins => 5 + (g % 50)) - CASE WHEN g <= 4000 THEN interval '5 minutes' ELSE interval '0' END,
             '{"supersedable":true,"reason":"push"}'::jsonb
      FROM generate_series(1, 5000) g`;
    await sql`ANALYZE scan_queue`;
    assert.equal((await store.claimNextJobOutcome(sql, { concurrency: 2 })).job.repository.startsWith('flood/'), true, 'the flooding owner is now at its cap of 1');
    const plan = await claimPlan(2);
    assert.match(plan, /Sort Method: top-N heapsort/, 'the window is ordered as a top-N, never a full sort');
    assert.doesNotMatch(plan, /external merge/, 'nothing spills to disk');
    const reruns = [...plan.matchAll(/(?:Subquery Scan|CTE Scan) on (?:cand|win|pr_rows)[^\n]*loops=(\d+)/g)].map((m) => Number(m[1]));
    assert.ok(reruns.every((n) => n === 1), `no node over the candidate set may run more than once (loops: ${reruns.join(',')})`);
    assert.doesNotMatch(plan, /SubPlan \d+\s*\n\s*->[^\n]*\n[^\n]*loops=\d{3,}/, 'no per-row SubPlan over the candidates');
    const windowRows = Number((plan.match(/Limit \(actual rows=(\d+) loops=1\)\s*\n\s*->\s*Sort/) || [])[1]);
    assert.ok(windowRows <= 33, `the ordered window is bounded (rows=${windowRows})`);
  });

  it('CONTROL - the capped flooding owner is skipped past its first 33 rows: another owner is still found', async () => {
    await reset(2);
    await sql`INSERT INTO scan_queue (event_id, repository, sha, ref, host, status, attempts, next_run_at, metadata)
      SELECT 'f-' || g, 'flood/r', lpad(g::text, 40, '0'), 'refs/heads/b' || g, 'github', 'queued', 0, NOW() - make_interval(mins => 100), '{"supersedable":true,"reason":"push"}'::jsonb
      FROM generate_series(1, 300) g`;
    await sql`INSERT INTO scan_queue (event_id, repository, sha, ref, host, status, attempts, next_run_at, metadata)
      VALUES ('one', 'small/r', ${'f'.repeat(40)}, 'refs/heads/x', 'github', 'queued', 0, NOW(), '{"supersedable":true,"reason":"push"}'::jsonb)`;
    assert.equal((await store.claimNextJobOutcome(sql, { concurrency: 2 })).job.repository, 'flood/r');
    assert.equal((await store.claimNextJobOutcome(sql, { concurrency: 2 })).job.event_id, 'one', 'the window orders by owner_running first, so 300 older capped rows never hide it');
  });

  for (const n of [2, 4]) {
    it(`8 sessions claiming at once with ${n} slots: no row is claimed twice and never more than ${n} run`, async () => {
      await reset(n);
      await sql`INSERT INTO scan_queue (event_id, repository, sha, ref, host, status, attempts, next_run_at, metadata)
        SELECT 'c-' || g, 'o' || (g % 5) || '/r', lpad(g::text, 40, '0'), 'refs/heads/b' || g, 'github', 'queued', 0, NOW() - make_interval(mins => g % 40), '{"supersedable":true,"reason":"push"}'::jsonb
        FROM generate_series(1, 200) g`;
      for (let round = 0; round < 6; round += 1) {
        const out = await Promise.all(Array.from({ length: 8 }, () => store.claimNextJobOutcome(sql, { concurrency: n })));
        const claimed = out.filter((o) => o.job).map((o) => o.job.id);
        assert.equal(new Set(claimed).size, claimed.length, 'a row was claimed twice');
        const running = (await sql`SELECT COUNT(*)::int AS n FROM scan_queue WHERE status = 'running'`)[0].n;
        assert.ok(running <= n, `${running} running with ${n} slots`);
        const held = (await sql`SELECT COUNT(*)::int AS n FROM scan_slots WHERE job_id IS NOT NULL`)[0].n;
        assert.equal(held, running, 'every running row holds exactly one slot');
        // free the slots for the next round
        for (const r of await sql`SELECT id, attempts FROM scan_queue WHERE status = 'running'`) {
          await store.markDone(r.id, { status: 'complete' }, sql, { claim: { attempts: r.attempts } });
        }
      }
    });
  }
});

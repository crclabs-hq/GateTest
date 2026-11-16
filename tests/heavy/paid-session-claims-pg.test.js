// =============================================================================
// PAID-SESSION CLAIMS ON A REAL POSTGRES (migration 0003)
// =============================================================================
// The claim is ONE guarded INSERT ... ON CONFLICT statement. Only a real server
// proves that two concurrent requests cannot both win it, that a completed run is
// never claimable again, that a recorded failure can be retried (bounded), and
// that migration 0003 builds the table. No PostgreSQL 16+: NOT CHECKED
// (GATETEST_REQUIRE_PG=1 fails it).
// =============================================================================

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { startLocalPg } = require('../helpers/pg-local');
const ROOT = path.resolve(__dirname, '..', '..');
const { runMigrations } = require(path.join(ROOT, 'website', 'app', 'lib', 'migrate', 'runner'));
const { fromUrl } = require(path.join(ROOT, 'website', 'app', 'lib', 'migrate', 'adapter'));
const gate = require(path.join(ROOT, 'website', 'app', 'lib', 'migrate', 'require-schema'));
const claims = require(path.join(ROOT, 'website', 'app', 'lib', 'paid-session-claims.js'));

const pg = startLocalPg();
const skip = pg.available ? false : `NOT CHECKED: ${pg.reason}`;
if (skip) process.stdout.write(`# paid-session-claims-pg: ${skip}\n`);

describe('paid-session claims on a real PostgreSQL', { skip }, () => {
  const sql = pg.available ? pg.sql : null;
  const A = 'github.com/acme/widgets';
  const key = (id, kind = 'fix') => ({ sessionId: id, kind });
  const row = async (id, kind = 'fix') => (await sql`SELECT status, attempts, target_key FROM paid_session_claims WHERE session_id = ${id} AND kind = ${kind}`)[0];

  before(async () => {
    gate.useAdapterForTests(fromUrl(pg.url));
    const out = await runMigrations(fromUrl(pg.url), path.join(ROOT, 'website', 'migrations', 'schema'));
    assert.equal(out.current, true, JSON.stringify(out));
  });
  after(() => { gate.useAdapterForTests(null); if (pg.available) pg.stop(); });

  it('migration 0003 builds the table through the runner', async () => {
    assert.equal((await sql`SELECT to_regclass('public.paid_session_claims') IS NOT NULL AS present`)[0].present, true);
  });

  it('eight concurrent claims on one session: exactly one wins, the rest are told it is in progress', async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => claims.claim(sql, { ...key('cs_race'), targetKey: A, tier: 'scan_fix' })));
    assert.equal(results.filter((r) => r.state === 'won').length, 1, JSON.stringify(results));
    assert.deepEqual([...new Set(results.filter((r) => r.state !== 'won').map((r) => `${r.state}:${r.reason}`))], ['refused:in_progress']);
    assert.deepEqual(await row('cs_race'), { status: 'running', attempts: 1, target_key: A });
  });

  it('a completed run is never claimable again', async () => {
    assert.equal((await claims.claim(sql, { ...key('cs_done'), targetKey: A })).state, 'won');
    assert.equal(await claims.complete(sql, key('cs_done')), true);
    assert.deepEqual(await claims.claim(sql, { ...key('cs_done'), targetKey: A }), { state: 'refused', reason: 'already_used' });
    assert.equal(await claims.release(sql, key('cs_done')), false, 'a done claim cannot be released');
    assert.equal((await row('cs_done')).status, 'done');
  });

  it('a recorded failure is released and retried; a refusal before any work does not use up a retry', async () => {
    await claims.claim(sql, { ...key('cs_retry'), targetKey: A });
    assert.equal(await claims.release(sql, key('cs_retry')), true);
    assert.deepEqual(await row('cs_retry'), { status: 'failed', attempts: 1, target_key: A });
    assert.deepEqual(await claims.claim(sql, { ...key('cs_retry'), targetKey: A }), { state: 'won', attempts: 2 });
    await claims.release(sql, { ...key('cs_retry'), countAttempt: false });
    assert.equal((await row('cs_retry')).attempts, 1);
  });

  it('retries are bounded: after MAX_ATTEMPTS recorded failures the session is exhausted (control: attempt MAX-1 still wins)', async () => {
    for (let i = 1; i <= claims.MAX_ATTEMPTS; i += 1) {
      const r = await claims.claim(sql, { ...key('cs_bound'), targetKey: A });
      assert.equal(r.state, 'won', `attempt ${i}`);
      await claims.release(sql, key('cs_bound'));
    }
    assert.deepEqual(await claims.claim(sql, { ...key('cs_bound'), targetKey: A }), { state: 'refused', reason: 'attempts_exhausted' });
  });

  it('a claim for another target on the same session is refused, even after a failure', async () => {
    await claims.claim(sql, { ...key('cs_target'), targetKey: A });
    await claims.release(sql, key('cs_target'));
    assert.deepEqual(await claims.claim(sql, { ...key('cs_target'), targetKey: 'github.com/mallory/widgets' }), { state: 'refused', reason: 'other_target' });
  });

  it('a run that crashed without recording anything is reclaimable only after the stale window (control: before it, not)', async () => {
    await claims.claim(sql, { ...key('cs_stale'), targetKey: A });
    assert.deepEqual(await claims.claim(sql, { ...key('cs_stale'), targetKey: A }), { state: 'refused', reason: 'in_progress' });
    await sql`UPDATE paid_session_claims SET claimed_at = NOW() - make_interval(secs => ${claims.STALE_RUNNING_SECONDS + 5}::int) WHERE session_id = 'cs_stale'`;
    assert.deepEqual(await claims.claim(sql, { ...key('cs_stale'), targetKey: A }), { state: 'won', attempts: 2 });
  });

  it('crash reclaim counts as an attempt and stops at the bound', async () => {
    for (let i = 1; i <= claims.MAX_ATTEMPTS; i += 1) {
      assert.equal((await claims.claim(sql, { ...key('cs_crash'), targetKey: A })).state, 'won', `run ${i}`);
      await sql`UPDATE paid_session_claims SET claimed_at = NOW() - make_interval(secs => ${claims.STALE_RUNNING_SECONDS + 5}::int) WHERE session_id = 'cs_crash'`;
    }
    assert.deepEqual(await claims.claim(sql, { ...key('cs_crash'), targetKey: A }), { state: 'refused', reason: 'attempts_exhausted' });
    assert.equal((await row('cs_crash')).attempts, claims.MAX_ATTEMPTS);
  });

  it('a delivering claim is never reclaimed, however old; completing it records the PR', async () => {
    await claims.claim(sql, { ...key('cs_deliver'), targetKey: A });
    assert.equal(await claims.markDelivering(sql, key('cs_deliver')), true);
    assert.equal(await claims.markDelivering(sql, key('cs_deliver')), false, 'only a running claim can be marked');
    await sql`UPDATE paid_session_claims SET claimed_at = NOW() - make_interval(secs => ${claims.STALE_RUNNING_SECONDS * 10}::int) WHERE session_id = 'cs_deliver'`;
    assert.deepEqual(await claims.claim(sql, { ...key('cs_deliver'), targetKey: A }), { state: 'refused', reason: 'delivery_unconfirmed' });
    assert.equal(await claims.complete(sql, { ...key('cs_deliver'), ref: 'https://github.com/acme/widgets/pull/7' }), true);
    assert.deepEqual((await sql`SELECT status, delivery_ref FROM paid_session_claims WHERE session_id = 'cs_deliver'`)[0], { status: 'done', delivery_ref: 'https://github.com/acme/widgets/pull/7' });
  });

  it('a delivering claim whose run recorded a failure is released and can retry', async () => {
    await claims.claim(sql, { ...key('cs_delfail'), targetKey: A });
    await claims.markDelivering(sql, key('cs_delfail'));
    assert.equal(await claims.release(sql, key('cs_delfail')), true);
    assert.equal((await claims.claim(sql, { ...key('cs_delfail'), targetKey: A })).state, 'won');
  });

  it('scan and fix are separate claims on one session (one scan plus one fix run)', async () => {
    assert.equal((await claims.claim(sql, { ...key('cs_both', 'scan'), targetKey: A })).state, 'won');
    assert.equal((await claims.claim(sql, { ...key('cs_both', 'fix'), targetKey: A })).state, 'won');
    assert.equal((await claims.claim(sql, { ...key('cs_both', 'fix'), targetKey: A })).state, 'refused');
  });
});

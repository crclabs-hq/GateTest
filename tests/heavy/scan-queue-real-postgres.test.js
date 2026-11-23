// =============================================================================
// THE HOSTED SCAN QUEUE ON A REAL POSTGRES (GT-3.16)
// =============================================================================
// tests/scan-queue-*.test.js assert the TEXT of the queue's statements through
// a fake `sql`. A wrong CASE, lock or guard still passes them. This file runs
// the store's OWN exported functions against a real throwaway PostgreSQL
// (tests/helpers/pg-local.js: initdb + a private unix socket, untyped
// parameters like the Neon driver) and fires them from real concurrent
// sessions. It proves the three queue fixes that were only ever proven by
// scratch harnesses:
//   - claim token on markDone / markFailed / markNotChecked (a stale worker's
//     write updates 0 rows, the current token updates)
//   - reclaimStuck requeues below MAX_ATTEMPTS and dead-letters at it; the
//     claim never takes a row at the cap
//   - an atomic scan_slots cap (cap N, many claimers, exactly N running) with
//     a heartbeat that frees a dead worker's slot after SLOT_STALE_SECONDS
// When no PostgreSQL 16+ can be started the suite is SKIPPED with a
// "not checked: <reason>" and the runner lists it; it never passes silently.
// Control pairs (a planted SQL defect in scan-queue-store.js that each test
// below must catch) are recorded in the commit message for GT-3.16.
// =============================================================================

'use strict';

const { describe, it, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');

const fs = require('node:fs');
const path = require('node:path');
const { startLocalPg } = require('../helpers/pg-local');
const store = require('../../website/app/lib/scan-queue-store.js');
const { eventIdArgOf } = require('../../website/app/lib/gluecron-callback.js');
const { runMigrations } = require('../../website/app/lib/migrate/runner');
const { fromUrl } = require('../../website/app/lib/migrate/adapter');
const gate = require('../../website/app/lib/migrate/require-schema');

const MIGRATIONS = path.join(__dirname, '..', '..', 'website', 'migrations', 'schema');
// The queue's DDL is the baseline's (ADR-003); a test that drops a table or index rebuilds it from there.
const QUEUE_DDL = fs.readFileSync(path.join(MIGRATIONS, '0001_baseline.sql'), 'utf8')
  .split(/^--#\s*$/m)
  .map((x) => x.trim())
  .filter((x) => /^(CREATE|ALTER)\b/i.test(x) && /\b(scan_queue|scan_slots)\b/.test(x));

const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# scan-queue-real-postgres: ${skip}\n`);

// Unavailable: ONE skipped test, not a skipped suite. The runner counts a file
// whose only result is a skipped suite as "reported zero tests" and fails it;
// a skipped test is listed with its reason and counted as skipped.
// GATETEST_REQUIRE_PG=1 (set by a gate whose runner is known to have the
// PostgreSQL server binaries) turns "not checked" into a FAILURE, the way
// GATETEST_REQUIRE_BABEL / _BROWSER do, so a runner that loses them cannot
// quietly stop proving the queue.
const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip
  ? describe
  : (name) => (required
    ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); })
    : it(name, { skip }, () => {}));

suite('scan queue on a real PostgreSQL', () => {
  const { sql } = pg;
  const SHA = 'a'.repeat(40);
  const STALE = store.SLOT_STALE_SECONDS;
  const MAX = store.MAX_ATTEMPTS;

  after(() => { gate.useAdapterForTests(null); pg.stop(); });
  before(async () => {
    // Migrate-first: the runner builds the schema, then the store runs against it.
    assert.equal((await runMigrations(fromUrl(pg.url), MIGRATIONS)).status, 'applied');
    gate.useAdapterForTests(fromUrl(pg.url));
  });
  const applyBaseline = async () => { for (const stmt of QUEUE_DDL) await fromUrl(pg.url).query(stmt, []); };
  before(() => { assert.equal(STALE, 90, 'the heartbeat timings below are written for a 90 s staleness window'); });

  // ---- helpers -------------------------------------------------------------

  /** Fresh tables, cap `n`, `jobs` due jobs. */
  async function reset(n, jobs) {
    await sql`DROP TABLE IF EXISTS scan_slots`;
    await sql`DROP TABLE IF EXISTS scan_queue`;
    await applyBaseline();
    await store.ensureScanQueueTable(sql, { concurrency: n });
    for (let i = 0; i < jobs; i += 1) {
      await store.enqueueScan({ eventId: `e${i}`, repository: `o/r${i}`, sha: SHA, sql });
    }
  }
  const claim = (n) => store.claimNextJobOutcome(sql, { concurrency: n });
  const rowOf = async (id) => (await sql`
    SELECT status, attempts, last_error, result_json,
           completed_at IS NOT NULL AS has_completed, next_run_at > NOW() AS backoff
    FROM scan_queue WHERE id = ${id}`)[0];
  const slots = () => sql`SELECT slot, job_id, attempts FROM scan_slots ORDER BY slot`;
  const heldJobs = async () => (await slots()).filter((s) => s.job_id !== null).map((s) => s.job_id).sort();
  const slotOf = async (jobId) => ((await slots()).find((s) => s.job_id === jobId) || {}).slot ?? null;
  const countRunning = async () => (await sql`SELECT COUNT(*)::int AS n FROM scan_queue WHERE status = 'running'`)[0].n;
  const ageJob = (id) => sql`UPDATE scan_queue SET started_at = NOW() - make_interval(mins => ${store.STUCK_RUNNING_MINUTES + 1}::int) WHERE id = ${id}`;
  const makeDue = (id) => sql`UPDATE scan_queue SET next_run_at = NOW() WHERE id = ${id}`;
  const ageSlots = (secs) => sql`UPDATE scan_slots SET claimed_at = NOW() - make_interval(secs => ${secs}::int) WHERE job_id IS NOT NULL`;
  const ageSlotOf = (secs, jobId) => sql`UPDATE scan_slots SET claimed_at = NOW() - make_interval(secs => ${secs}::int) WHERE job_id = ${jobId}`;
  async function insertRow(eventId, status, attempts, { aged = false, future = false } = {}) {
    const [r] = await sql`INSERT INTO scan_queue (event_id, repository, sha, host, status, attempts)
      VALUES (${eventId}, ${'o/' + eventId}, ${SHA}, 'github', ${status}, ${attempts}::int) RETURNING id`;
    if (aged) await ageJob(r.id);
    if (future) await sql`UPDATE scan_queue SET next_run_at = NOW() + interval '1 hour' WHERE id = ${r.id}`;
    return r.id;
  }
  /** Add a pg_sleep between the claim's snapshot and its slot lock (the READ COMMITTED stale-snapshot path). */
  const delayAfterSnapshot = (secs) => (text) => {
    if (!text.includes('WITH cfg AS')) return text;
    const out = text.replace('WHERE s.slot <= cfg.n', `WHERE pg_sleep(${secs}) IS NOT NULL AND s.slot <= cfg.n`);
    assert.notEqual(out, text, 'the claim statement lost its "WHERE s.slot <= cfg.n" anchor — this test would no longer exercise the stale-snapshot path');
    return out;
  };
  /** K pre-connected sessions (the barrier), then every claim fired together. */
  async function race(K, n, { hold, stagger } = {}) {
    const sessions = Array.from({ length: K }, () => pg.openSession());
    try {
      await Promise.all(sessions.map((s) => s.ready));
      return await Promise.all(sessions.map((s, i) => store.claimNextJobOutcome(
        s.sql({ hold, rewrite: stagger ? delayAfterSnapshot((i * 0.1).toFixed(2)) : undefined }),
        { concurrency: n },
      )));
    } finally {
      await Promise.all(sessions.map((s) => s.close()));
    }
  }
  const tally = (rs) => ({ claimed: rs.filter((r) => r.job).length, deferred: rs.filter((r) => r.deferred).length });

  // ---- the claim token -----------------------------------------------------

  const FINISHERS = [
    ['markDone', (id, claim) => store.markDone(id, { verdict: 'secret-result' }, sql, { claim }), 'done'],
    ['markFailed (retry)', (id, claim) => store.markFailed(id, 'boom', true, sql, { claim }), 'queued'],
    ['markFailed (dead-letter)', (id, claim) => store.markFailed(id, 'boom', false, sql, { claim }), 'dead'],
    ['markNotChecked', (id, claim) => store.markNotChecked(id, 'no browser', sql, { claim }), 'not_checked'],
  ];
  for (const [name, finish, finalStatus] of FINISHERS) {
    it(`${name}: a stale claim updates 0 rows and frees nothing; the current claim updates and frees its slot`, async () => {
      const warn = mock.method(console, 'warn', () => {});
      try {
        await reset(2, 1);
        const first = (await claim(2)).job;
        assert.equal(first.attempts, 1);
        await ageJob(first.id);
        assert.equal((await store.reclaimStuck(sql)).requeued, 1);
        await makeDue(first.id); // reclaim now backs the row off; these tests are about the claim token
        const second = (await claim(2)).job;
        assert.equal(second.id, first.id);
        assert.equal(second.attempts, 2);

        // The first (hung) worker finally reports: with its own token, and with a token from the future.
        for (const stale of [store.claimOf(first), { attempts: 3 }]) {
          assert.deepEqual(await finish(first.id, stale), { updated: false, stale: true });
        }
        let row = await rowOf(first.id);
        assert.equal(row.status, 'running', 'the second run is still in flight');
        assert.equal(row.attempts, 2);
        assert.equal(row.result_json, null);
        assert.equal(row.has_completed, false);
        assert.deepEqual(await heldJobs(), [first.id], 'the stale writes freed no slot');
        assert.equal((await slots()).find((s) => s.job_id === first.id).attempts, 2);

        // The current worker reports.
        assert.deepEqual(await finish(second.id, store.claimOf(second)), { updated: true, stale: false });
        row = await rowOf(first.id);
        assert.equal(row.status, finalStatus);
        assert.deepEqual(await heldJobs(), [], 'the current claim freed its slot in the same statement');
        if (finalStatus === 'queued') assert.equal(row.backoff, true, 'a retry waits out its backoff');
        else assert.equal(row.has_completed, true);

        // A second report on a finished (or requeued) row is stale too.
        assert.deepEqual(await finish(second.id, store.claimOf(second)), { updated: false, stale: true });
        assert.ok(warn.mock.calls.length >= 3, 'every refused write is warned about');
        assert.ok(warn.mock.calls.every((c) => !String(c.arguments.join(' ')).includes('secret-result')), 'the warning never carries the result');
      } finally {
        warn.mock.restore();
      }
    });
  }

  it('a write with no claim is unguarded (legacy callers) and still frees the slot', async () => {
    await reset(2, 1);
    const job = (await claim(2)).job;
    assert.deepEqual(await store.markDone(job.id, { v: 1 }, sql), { updated: true, stale: false });
    assert.equal((await rowOf(job.id)).status, 'done');
    assert.deepEqual(await heldJobs(), []);
  });

  // ---- a newer head supersedes an older queued one ---------------------------

  describe('supersede', () => {
    const H1 = '1'.repeat(40);
    const H2 = '2'.repeat(40);
    const enq = (eventId, o) => store.enqueueScan({ eventId, repository: 'o/r', sha: H1, host: 'github', supersedes: true, sql, ...o });
    const stateOf = async (eventId) => (await sql`SELECT status, result_json, metadata FROM scan_queue WHERE event_id = ${eventId}`)[0];

    it('fires: two heads of one PR leave one queued row; the old one is not_checked "superseded" and records what replaced it (no host notice: the Merjax hook has no neutral status)', async () => {
      await reset(2, 0);
      await enq('old', { pullRequestNumber: 7, sha: H1 });
      const out = await enq('new', { pullRequestNumber: 7, sha: H2 });
      assert.equal(out.superseded, 1);
      assert.equal((await stateOf('old')).status, 'not_checked');
      const rj = (await stateOf('old')).result_json;
      assert.equal((typeof rj === 'string' ? JSON.parse(rj) : rj).reason, 'superseded');
      assert.equal((await stateOf('new')).status, 'queued');
      const md = (await stateOf('old')).metadata;
      assert.equal((typeof md === 'string' ? JSON.parse(md) : md).supersededBy, H2);
      assert.equal((await claim(2)).job.sha, H2, 'the claim takes the new head, never the superseded one');
    });

    it('fires for push events with no PR: same branch supersedes', async () => {
      await reset(2, 0);
      await enq('old', { ref: 'refs/heads/b', sha: H1, host: 'gluecron' });
      assert.equal((await enq('new', { ref: 'refs/heads/b', sha: H2, host: 'gluecron' })).superseded, 1);
    });

    it('quiet: estate-sweep and onboarding rows (no supersedes flag) neither supersede nor are superseded', async () => {
      await reset(2, 0);
      await enq('estate', { ref: 'refs/heads/main', sha: H1, supersedes: false, triggeredBy: 'estate-sweep' });
      await enq('onboard', { ref: 'refs/heads/main', sha: H1, supersedes: false });
      assert.equal((await enq('hook', { ref: 'refs/heads/main', sha: H2 })).superseded, 0, 'a webhook row does not replace non-webhook rows');
      assert.equal((await enq('estate2', { ref: 'refs/heads/main', sha: H2, supersedes: false, triggeredBy: 'estate-sweep' })).superseded, 0);
      for (const id of ['estate', 'onboard', 'hook', 'estate2']) assert.equal((await stateOf(id)).status, 'queued', id);
    });

    it('owner/repo are compared case-insensitively', async () => {
      await reset(2, 0);
      await enq('old', { repository: 'Owner/Repo', pullRequestNumber: 7, sha: H1 });
      assert.equal((await enq('new', { repository: 'owner/repo', pullRequestNumber: 7, sha: H2 })).superseded, 1);
      assert.equal((await enq('other', { repository: 'owner/repo2', pullRequestNumber: 7, sha: H2 })).superseded, 0, 'exact match, not a prefix');
    });

    it('a fork PR whose branch is named like a base-repo branch never matches a push row, and vice versa', async () => {
      await reset(2, 0);
      // PR rows carry the base repo and the PR number; a fork's head branch name is never a key.
      await enq('fork-pr', { pullRequestNumber: 9, ref: 'refs/heads/main', sha: H1 });
      assert.equal((await enq('push-main', { ref: 'refs/heads/main', sha: H2 })).superseded, 0);
      assert.equal((await stateOf('fork-pr')).status, 'queued');
      await enq('push-dev-old', { ref: 'refs/heads/dev', sha: H1 });
      assert.equal((await enq('fork-pr-new', { pullRequestNumber: 10, ref: 'refs/heads/dev', sha: H2 })).superseded, 0);
      assert.equal((await stateOf('push-dev-old')).status, 'queued');
    });

    it('a redelivery of a superseded event stays a duplicate and never supersedes the live head; a NEW event for that sha does', async () => {
      await reset(2, 0);
      const UUID = '11111111-2222-4333-8444-555555555555';
      await enq('E1', { pullRequestNumber: 7, sha: H1, metadata: { eventId: UUID } });
      assert.equal((await enq('E2', { pullRequestNumber: 7, sha: H2 })).superseded, 1);
      const redelivered = await enq('E1', { pullRequestNumber: 7, sha: H1 });
      assert.equal(redelivered.duplicate, true);
      assert.equal((await stateOf('E2')).status, 'queued', 'the live head is untouched');
      const [old] = await sql`SELECT status, metadata FROM scan_queue WHERE event_id = 'E1'`;
      assert.equal(old.status, 'not_checked');
      assert.equal((typeof old.metadata === 'string' ? JSON.parse(old.metadata) : old.metadata).eventId, UUID, 'the echo id stays on the row');
      const fresh = await enq('E3', { pullRequestNumber: 7, sha: H1 });
      assert.equal(fresh.duplicate, false);
      assert.equal(fresh.superseded, 1, 'a genuinely new request for sha1 is now the latest and replaces E2');
      assert.equal((await stateOf('E2')).status, 'not_checked');
    });

    it('quiet: another PR, another repo, another branch, another host, the same sha, and a running row are untouched', async () => {
      await reset(2, 0);
      await enq('pr8', { pullRequestNumber: 8 });
      await enq('other-repo', { repository: 'o/other', pullRequestNumber: 7 });
      await enq('other-branch', { ref: 'refs/heads/x' });
      await enq('other-host', { ref: 'refs/heads/b', host: 'gluecron' });
      await enq('api', { ref: 'refs/heads/b', host: 'api' });
      await enq('same-sha', { pullRequestNumber: 7, sha: H2 });
      const running = await insertRow('running-old', 'running', 1);
      await sql`UPDATE scan_queue SET repository = 'o/r', pull_request_number = 7, sha = ${H1} WHERE id = ${running}`;
      const out = await enq('new', { pullRequestNumber: 7, sha: H2 });
      assert.equal(out.superseded, 0);
      const out2 = await enq('new-branch', { ref: 'refs/heads/b', sha: H2 });
      assert.equal(out2.superseded, 0, 'the gluecron and api rows on that branch are other hosts');
      for (const id of ['pr8', 'other-repo', 'other-branch', 'other-host', 'api', 'same-sha']) {
        assert.equal((await stateOf(id)).status, 'queued', id);
      }
      assert.equal((await rowOf(running)).status, 'running');
    });

    // Merjax names the request it replaces (`supersedes`, 2026-11-19, sent at arming time):
    // then ONLY that row is dropped, and only inside the same tenant, PR and host.
    describe('explicit supersedes (the host names the replaced event)', () => {
      const H3 = '3'.repeat(40);
      it('fires: B names A while A is still queued; A is not_checked superseded, B runs, and an unnamed head of the same PR is kept', async () => {
        await reset(2, 0);
        const a = await enq('A', { pullRequestNumber: 7, sha: H1, host: 'gluecron' });
        // C names a request that is not queued: with a named target only that row may go, so A survives C.
        assert.equal((await enq('C', { pullRequestNumber: 7, sha: H3, host: 'gluecron', supersedesEventId: 'not-queued' })).superseded, 0);
        assert.equal((await stateOf('A')).status, 'queued', 'a named target narrows the sweep: the implicit rule would have dropped A here');
        const b = await enq('B', { pullRequestNumber: 7, sha: H2, host: 'gluecron', supersedesEventId: 'A' });
        assert.equal(b.superseded, 1);
        assert.deepEqual(b.supersededIds, [a.id], 'the dropped row is reported by id');
        assert.equal((await stateOf('A')).status, 'not_checked');
        const rj = (await stateOf('A')).result_json;
        assert.equal((typeof rj === 'string' ? JSON.parse(rj) : rj).reason, 'superseded', 'superseded, never passed');
        assert.equal((await stateOf('C')).status, 'queued', 'the host named A only: C, another head of the same PR, is kept');
        assert.equal((await stateOf('B')).status, 'queued');
      });

      it('quiet: A already running finishes as normal', async () => {
        await reset(2, 0);
        await enq('A', { pullRequestNumber: 7, sha: H1, host: 'gluecron' });
        const running = (await claim(2)).job;
        assert.equal(running.sha, H1);
        const b = await enq('B', { pullRequestNumber: 7, sha: H2, host: 'gluecron', supersedesEventId: 'A' });
        assert.equal(b.superseded, 0);
        assert.equal((await rowOf(running.id)).status, 'running');
        assert.deepEqual(await store.markDone(running.id, { v: 1 }, sql), { updated: true, stale: false }, 'its result still lands');
      });

      it('quiet: a supersedes naming another repository\'s event changes nothing (tenant scoping)', async () => {
        await reset(2, 0);
        await enq('A', { repository: 'victim/repo', pullRequestNumber: 7, sha: H1, host: 'gluecron' });
        const b = await enq('B', { repository: 'o/r', pullRequestNumber: 7, sha: H2, host: 'gluecron', supersedesEventId: 'A' });
        assert.equal(b.superseded, 0);
        assert.equal((await stateOf('A')).status, 'queued');
      });

      it('quiet: another PR, another host, the same sha, or an unknown id named by supersedes is untouched', async () => {
        await reset(2, 0);
        await enq('pr8', { pullRequestNumber: 8, sha: H1, host: 'gluecron' });
        await enq('gh', { pullRequestNumber: 7, sha: H1, host: 'github' });
        await enq('same', { pullRequestNumber: 7, sha: H2, host: 'gluecron' });
        for (const target of ['pr8', 'gh', 'same', 'no-such-event']) {
          const out = await enq(`B-${target}`, { pullRequestNumber: 7, sha: H2, host: 'gluecron', supersedesEventId: target });
          assert.equal(out.superseded, 0, target);
        }
        for (const id of ['pr8', 'gh', 'same']) assert.equal((await stateOf(id)).status, 'queued', id);
      });

      // The Merjax contract (gatetest-8e, 2026-11-19), through the real HTTP handler on a real
      // database: a WELL-FORMED supersedes that names nothing droppable is accepted, the new
      // request queues, the 202 says superseded: 0, and the named row keeps its status. Only a
      // malformed value is a 400 (tests/events-push-supersedes.test.js). No status value is added
      // and no callback is sent for a dropped job (the handler has no host transport here).
      it('contract: supersedes naming a finished, running, already superseded, failed, dead, unknown, other-tenant, other-host or other-PR event is accepted with superseded: 0', async () => {
        await reset(2, 0);
        const { processPushEvent } = require('../../website/app/lib/events-push.js');
        const SECRET = 'contract-secret-0123456789abcdef';
        const repo = 'o/r';
        const targets = {};
        const put = async (key, status, o = {}) => {
          await enq(key, { pullRequestNumber: 7, sha: H1, host: 'gluecron', ...o });
          if (status !== 'queued') await sql`UPDATE scan_queue SET status = ${status} WHERE event_id = ${key}`;
          targets[key] = status;
        };
        await put('finished', 'done');
        await put('running', 'running');
        await put('superseded', 'not_checked');
        await put('failed', 'failed');
        await put('dead', 'dead');
        await put('tenant', 'queued', { repository: 'victim/repo' });
        await put('host', 'queued', { host: 'github' });
        await put('pr', 'queued', { pullRequestNumber: 8 });
        const named = [...Object.keys(targets), 'unknown-to-us'];
        let n = 0;
        for (const target of named) {
          n += 1;
          const body = {
            eventId: `new-${target}`, eventType: 'push.received', emittedAt: new Date().toISOString(),
            repository: repo, ref: 'refs/heads/armed', sha: String(n).padStart(40, 'c'), pullRequestNumber: 7,
            source: 'gluecron', mode: 'blocking', supersedes: target,
          };
          const res = await processPushEvent({
            rawBody: JSON.stringify(body), signatureHeader: null, authorizationHeader: `Bearer ${SECRET}`,
            env: { GLUECRON_EMITTER_SECRET: SECRET }, sql, queueStore: store,
          });
          assert.equal(res.status, 202, `${target}: ${JSON.stringify(res.body)}`);
          assert.equal(res.body.superseded, 0, target);
          assert.equal((await stateOf(`new-${target}`)).status, 'queued', `${target}: the new request queues`);
        }
        for (const [key, status] of Object.entries(targets)) assert.equal((await stateOf(key)).status, status, `${key} keeps its status`);
        const statuses = (await sql`SELECT DISTINCT status FROM scan_queue`).map((r) => r.status).sort();
        for (const st of statuses) assert.ok(['dead', 'done', 'failed', 'not_checked', 'queued', 'running'].includes(st), `no new status value: ${st}`);
      });

      it('rejects a supersedesEventId that is not a usable id', async () => {
        await reset(2, 0);
        for (const bad of [7, '', 'x'.repeat(store.SUPERSEDES_MAX_LEN + 1)]) {
          await assert.rejects(enq(`bad-${typeof bad}-${String(bad).length}`, { pullRequestNumber: 7, sha: H2, supersedesEventId: bad }), /supersedesEventId/);
        }
      });
    });
  });

  // ---- reclaim and the attempts cap ----------------------------------------

  it('reclaimStuck requeues below MAX_ATTEMPTS and dead-letters at it; fresh, queued-below-cap and finished rows are untouched', async () => {
    await reset(3, 0);
    const requeue = await insertRow('below-cap', 'running', MAX - 1, { aged: true });
    const atCap = await insertRow('at-cap', 'running', MAX, { aged: true });
    const pastCap = await insertRow('past-cap', 'running', MAX + 1, { aged: true });
    const queuedAtCap = await insertRow('queued-at-cap', 'queued', MAX);
    const queuedBelow = await insertRow('queued-below', 'queued', MAX - 1, { future: true });
    const fresh = await insertRow('fresh', 'running', MAX);
    const done = await insertRow('done', 'done', MAX);
    const dead = await insertRow('dead', 'dead', MAX);

    const out = await store.reclaimStuck(sql);
    assert.equal(out.requeued, 1);
    assert.deepEqual(out.deadLettered.map((r) => r.id).sort(), [atCap, pastCap, queuedAtCap].sort());

    const rq = await rowOf(requeue);
    assert.equal(rq.status, 'queued');
    assert.equal(rq.attempts, MAX - 1);
    assert.match(rq.last_error, /reclaimed from stuck running state/);
    assert.equal(rq.has_completed, false);
    for (const id of [atCap, pastCap]) {
      const r = await rowOf(id);
      assert.equal(r.status, 'dead');
      assert.equal(r.has_completed, true);
      assert.ok(r.last_error.startsWith(store.WORKER_LOST_PREFIX), r.last_error);
      assert.match(r.last_error, /not a finding in your code/);
    }
    const spent = await rowOf(queuedAtCap);
    assert.equal(spent.status, 'dead');
    assert.match(spent.last_error, /attempts were used/);
    assert.equal((await rowOf(queuedBelow)).status, 'queued');
    assert.equal((await rowOf(fresh)).status, 'running', 'a running row inside the threshold is not reclaimed');
    assert.equal((await rowOf(done)).status, 'done');
    assert.equal((await rowOf(dead)).status, 'dead');
  });

  it('claim never takes a queued row at the cap, and does take one a single attempt below it', async () => {
    await reset(2, 0);
    const spent = await insertRow('spent', 'queued', MAX);
    let o = await claim(2);
    assert.deepEqual([o.job, o.deferred], [null, null], 'a row at the cap is idle work, not a deferral');
    let row = await rowOf(spent);
    assert.equal(row.status, 'queued');
    assert.equal(row.attempts, MAX);
    assert.deepEqual(await heldJobs(), [], 'no slot was taken for it');

    const last = await insertRow('last-try', 'queued', MAX - 1);
    o = await claim(2);
    assert.equal(o.job.id, last);
    assert.equal(o.job.attempts, MAX);
    row = await rowOf(spent);
    assert.equal(row.status, 'queued', 'the at-cap row stayed untouched behind it');
  });

  // ---- the atomic cap, with real concurrency --------------------------------

  it('cap 2, 8 barrier-started claimers holding transactions open, 10 due jobs: exactly 2 running', async () => {
    await reset(2, 10);
    const rs = await race(8, 2, { hold: 1 });
    assert.deepEqual(tally(rs), { claimed: 2, deferred: 6 });
    assert.equal(await countRunning(), 2);
    assert.equal((await heldJobs()).length, 2);
    assert.deepEqual(await heldJobs(), rs.filter((r) => r.job).map((r) => r.job.id).sort(), 'each slot points at a job that was actually claimed');
  });

  it('cap 2, 8 claimers whose snapshots predate each other\'s commits (stale-snapshot path): exactly 2 running', async () => {
    await reset(2, 10);
    const rs = await race(8, 2, { stagger: true });
    assert.deepEqual(tally(rs), { claimed: 2, deferred: 6 });
    assert.equal(await countRunning(), 2);
    assert.equal((await heldJobs()).length, 2);
  });

  it('cap 3, 5 rounds of 12 simultaneous claimers: never more than 3 running', async () => {
    await reset(3, 40);
    let worst = 0;
    for (let round = 0; round < 5; round += 1) {
      const rs = await race(12, 3);
      assert.equal(tally(rs).claimed, 3, `round ${round}`);
      worst = Math.max(worst, await countRunning());
      await sql`UPDATE scan_queue SET status = 'done' WHERE status = 'running'`;
      await sql`UPDATE scan_slots SET job_id = NULL, attempts = NULL, claimed_at = NULL`;
    }
    assert.equal(worst, 3);
  });

  // ---- merge-gate requests are claimed first (KI 162) -------------------------

  describe('merge-gate priority', () => {
    const SHA_P = 'e'.repeat(40);
    const put = async (eventId, reason, agoMinutes) => {
      await store.enqueueScan({ eventId, repository: `o/${eventId}`, sha: SHA_P, host: 'gluecron', metadata: reason ? { reason } : undefined, sql });
      await sql`UPDATE scan_queue SET next_run_at = NOW() - make_interval(mins => ${agoMinutes}::int) WHERE event_id = ${eventId}`;
    };
    const order = async (n) => { const out = []; for (let i = 0; i < n; i += 1) { const o = await claim(9); out.push(o.job ? o.job.event_id : null); } return out; };

    it('fires: a merge-gate request queued last is claimed before older ordinary scans', async () => {
      await reset(9, 0);
      await put('old-1', null, 20); await put('old-2', null, 10); await put('gate', 'merge_gate', 1);
      assert.deepEqual(await order(3), ['gate', 'old-1', 'old-2']);
    });

    it('control: without a merge-gate row the order is oldest first, as before', async () => {
      await reset(9, 0);
      await put('a', null, 20); await put('b', null, 10); await put('c', null, 1);
      assert.deepEqual(await order(3), ['a', 'b', 'c']);
    });

    it('fires: a rerequest (a person waiting on a head) is claimed with the merge-gate class, oldest first', async () => {
      await reset(9, 0);
      await put('old', null, 20); await put('gate', 'merge_gate', 2); await put('again', 'rerequest', 5);
      assert.deepEqual(await order(3), ['again', 'gate', 'old']);
    });

    it('control: another reason is stored but gets no priority', async () => {
      await reset(9, 0);
      await put('old', null, 20); await put('other', 'push', 1);
      assert.deepEqual(await order(2), ['old', 'other']);
      const [row] = await sql`SELECT metadata FROM scan_queue WHERE event_id = 'other'`;
      assert.equal((typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata).reason, 'push');
    });

    it('tiers (KI 162): merge-gate rows, then the starved ordinary row, then young ordinary rows', async () => {
      await reset(9, 0);
      await put('starved', null, store.PRIORITY_STARVE_MINUTES + 1); await put('gate-1', 'merge_gate', 5); await put('gate-2', 'merge_gate', 1);
      await put('young', null, 30);
      assert.deepEqual(await order(4), ['gate-1', 'gate-2', 'starved', 'young']);
    });

    it('fairness: after FAIRNESS_EVERY - 1 priority claims the starved row is next, then merge-gate resumes', async () => {
      await reset(9, 0);
      await put('starved', null, store.PRIORITY_STARVE_MINUTES + 1);
      const gates = [];
      for (let i = 0; i < store.FAIRNESS_EVERY + 1; i += 1) { gates.push(`gate-${i}`); await put(`gate-${i}`, 'merge_gate', 10 - i); }
      const got = await order(store.FAIRNESS_EVERY + 1);
      assert.deepEqual(got, [...gates.slice(0, store.FAIRNESS_EVERY - 1), 'starved', ...gates.slice(store.FAIRNESS_EVERY - 1, store.FAIRNESS_EVERY)]);
    });

    it('merge-gate rows among themselves stay oldest first, and a backed-off one is not claimed early', async () => {
      await reset(9, 0);
      await put('g-new', 'merge_gate', 1); await put('g-old', 'merge_gate', 9); await put('g-later', 'merge_gate', 0);
      await sql`UPDATE scan_queue SET next_run_at = NOW() + interval '1 hour' WHERE event_id = 'g-later'`;
      assert.deepEqual(await order(3), ['g-old', 'g-new', null]);
    });
  });

  // ---- releasing slots ------------------------------------------------------

  it('every exit frees exactly its own slot; a stale release frees nothing', async () => {
    await reset(2, 4);
    const j1 = (await claim(2)).job;
    const j2 = (await claim(2)).job;
    const slot1 = await slotOf(j1.id);
    const slot2 = await slotOf(j2.id);
    assert.notEqual(slot1, slot2);
    assert.equal((await claim(2)).deferred, 'concurrency-cap');

    const warn = mock.method(console, 'warn', () => {});
    try {
      assert.deepEqual(await store.markDone(j1.id, {}, sql, { claim: { attempts: j1.attempts + 1 } }), { updated: false, stale: true });
    } finally { warn.mock.restore(); }
    assert.deepEqual(await heldJobs(), [j1.id, j2.id].sort(), 'a stale markDone freed nothing');

    assert.deepEqual(await store.markDone(j1.id, {}, sql, { claim: store.claimOf(j1) }), { updated: true, stale: false });
    assert.deepEqual(await heldJobs(), [j2.id], 'markDone freed j1\'s slot and only that');
    assert.equal(await slotOf(j2.id), slot2);

    const j3 = (await claim(2)).job;
    assert.equal(await slotOf(j3.id), slot1, 'the freed slot is the one the next claim takes');

    await store.markFailed(j2.id, 'boom', true, sql, { claim: store.claimOf(j2) });
    assert.deepEqual(await heldJobs(), [j3.id], 'markFailed (retry) freed j2\'s slot only');
    const j4 = (await claim(2)).job;
    assert.notEqual(j4.id, j2.id, 'j2 is waiting out its backoff');
    await store.markFailed(j3.id, 'boom', false, sql, { claim: store.claimOf(j3) });
    assert.deepEqual(await heldJobs(), [j4.id], 'markFailed (dead) freed j3\'s slot only');
    await store.markNotChecked(j4.id, 'no browser', sql, { claim: store.claimOf(j4) });
    assert.deepEqual(await heldJobs(), [], 'markNotChecked freed j4\'s slot');
  });

  it('reclaimStuck frees the slots of what it requeues and dead-letters; the old run\'s late writes cannot touch the new run\'s slot', async () => {
    await reset(2, 2);
    const r1 = (await claim(2)).job;
    const r2 = (await claim(2)).job;
    await ageJob(r1.id);
    await ageJob(r2.id);
    await sql`UPDATE scan_queue SET attempts = ${MAX}::int WHERE id = ${r2.id}`;
    await sql`UPDATE scan_slots SET attempts = ${MAX}::int WHERE job_id = ${r2.id}`;
    const out = await store.reclaimStuck(sql);
    assert.deepEqual([out.requeued, out.deadLettered.length], [1, 1]);
    assert.deepEqual(await heldJobs(), [], 'both slots were freed');
    await makeDue(r1.id);

    const again = (await claim(2)).job;
    assert.equal(again.id, r1.id);
    assert.equal(again.attempts, 2);
    mock.method(console, 'warn', () => {});
    try {
      assert.equal((await store.markDone(r1.id, {}, sql, { claim: { attempts: 1 } })).stale, true);
    } finally { console.warn.mock.restore(); }
    assert.equal(await store.heartbeatSlot(sql, { attempts: 1 }, r1.id), false);
    const held = (await slots()).filter((s) => s.job_id !== null);
    assert.deepEqual(held.map((s) => [s.job_id, s.attempts]), [[r1.id, 2]], 'the new run keeps its slot');
  });

  // ---- the heartbeat --------------------------------------------------------

  it('a slot is reusable only once its beat is more than 90 s old; a live beat keeps it', async () => {
    await reset(2, 4);
    const j1 = (await claim(2)).job;
    const j2 = (await claim(2)).job;
    await ageSlots(STALE - 30);
    assert.equal((await claim(2)).deferred, 'concurrency-cap', '60 s since the last beat: both workers presumed alive');

    await ageSlots(STALE + 5);
    assert.equal(await store.heartbeatSlot(sql, store.claimOf(j1), j1.id), true, 'j1 beats just in time');
    const slot2 = await slotOf(j2.id);
    const j3 = (await claim(2)).job;
    assert.ok(j3, 'j2\'s silent slot is taken over');
    assert.equal(await slotOf(j3.id), slot2);
    assert.equal(await slotOf(j2.id), null);
    assert.equal(await countRunning(), 3, 'j2 is still "running" until reclaim; only its capacity was freed');
    assert.equal((await claim(2)).deferred, 'concurrency-cap', 'j1 (beating) and j3 (new) hold both slots');

    // Beats from the wrong owner touch nothing; the holders' own beats land.
    assert.equal(await store.heartbeatSlot(sql, store.claimOf(j2), j2.id), false, 'the displaced job\'s late beat');
    assert.equal(await store.heartbeatSlot(sql, { attempts: j1.attempts + 1 }, j1.id), false, 'a wrong token');
    assert.equal(await store.heartbeatSlot(sql, store.claimOf(j3), j3.id), true);

    // The displaced job is later reclaimed: that must not free j3's slot.
    await ageJob(j2.id);
    assert.equal((await store.reclaimStuck(sql)).requeued, 1);
    assert.equal(await slotOf(j3.id), slot2, 'reclaim of the orphan left the new holder\'s slot alone');
  });

  it('a slot that is stale in the claimer\'s snapshot but heartbeated before its lock is not taken', async () => {
    await reset(1, 2);
    const live = (await claim(1)).job;
    await ageSlots(STALE + 1);
    const s = pg.openSession();
    try {
      await s.ready;
      const racing = store.claimNextJobOutcome(s.sql({ rewrite: delayAfterSnapshot(1.0) }), { concurrency: 1 });
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(await store.heartbeatSlot(sql, store.claimOf(live), live.id), true, 'the beat commits while the claimer sleeps');
      const out = await racing;
      assert.equal(out.deferred, 'concurrency-cap');
      assert.equal(await countRunning(), 1);
      assert.deepEqual(await heldJobs(), [live.id]);
    } finally { await s.close(); }
  });

  // ---- cap changes and self-healing -----------------------------------------

  it('lowering the cap: nothing new starts while a live slot above the new cap is held', async () => {
    await reset(4, 8);
    const jobs = [];
    for (let i = 0; i < 4; i += 1) jobs.push((await claim(4)).job);
    assert.equal(await countRunning(), 4);
    assert.equal((await claim(2)).deferred, 'concurrency-cap');
    const bySlot = {};
    for (const j of jobs) bySlot[await slotOf(j.id)] = j;
    const done = (j) => store.markDone(j.id, {}, sql, { claim: store.claimOf(j) });
    await done(bySlot[1]);
    assert.equal((await claim(2)).deferred, 'concurrency-cap', 'slot 1 is free but slots 3 and 4 are still held');
    await done(bySlot[3]);
    assert.equal((await claim(2)).deferred, 'concurrency-cap');
    await done(bySlot[4]);
    assert.ok((await claim(2)).job, 'the above-cap holders drained and slot 1 is free');
    assert.equal(await countRunning(), 2);
    assert.equal((await claim(2)).deferred, 'concurrency-cap');
  });

  it('an empty scan_slots table is reseeded by the claim; a missing one is NOT recreated by the store; the CHECK rejects a half-filled slot', async () => {
    await reset(2, 2);
    await sql`DROP TABLE scan_slots`;
    await assert.rejects(() => claim(2), /scan_slots/, 'scan_slots missing: the store creates no table; the baseline owns it');
    await fromUrl(pg.url).query(QUEUE_DDL.find((x) => /CREATE TABLE IF NOT EXISTS scan_slots/.test(x)), []);
    await sql`DELETE FROM scan_slots`;
    await sql`UPDATE scan_queue SET status = 'queued', attempts = 0`;
    assert.ok((await claim(2)).job, 'scan_slots empty: the claim reseeds and proceeds');
    assert.equal((await slots()).length, 2);
    await assert.rejects(
      () => sql`UPDATE scan_slots SET job_id = 1 WHERE slot = (SELECT MIN(slot) FROM scan_slots WHERE job_id IS NULL)`,
      /check|constraint/i,
    );
  });

  // ---- GT-3.15: slot usage, read by getQueueStats and the admin Overview ----
  // Every assertion about "dead" or "at the cap" is cross-checked against what
  // the REAL claim does next, so the read cannot drift from the claim.

  const usage = (n) => store.readSlotUsage(sql, { concurrency: n });

  it('GT-3.15: an empty queue reads idle, 0 of N held, nothing deferred', async () => {
    await reset(2, 0);
    const u = await usage(2);
    assert.equal(u.state, 'idle');
    assert.deepEqual([u.cap, u.held, u.live, u.dead_worker_slots, u.deferred_at_cap], [2, 0, 0, 0, 0]);
    assert.equal(u.oldest_heartbeat_age_s, null, 'no held slot has no heartbeat age (null, not 0)');
  });

  it('GT-3.15: a queue AT the cap with live heartbeats reads busy-at-cap, never dead, and the next tick does defer', async () => {
    await reset(2, 4);
    await claim(2); await claim(2);
    for (const age of [0, STALE - 30, STALE - 5]) {
      await ageSlots(age);
      const u = await usage(2);
      assert.equal(u.state, 'at_cap', `heartbeat ${age} s old`);
      assert.equal(u.dead_worker_slots, 0, `heartbeat ${age} s old is a live worker, not a dead one`);
      assert.deepEqual([u.held, u.live, u.deferred_at_cap, u.due_waiting], [2, 2, 2, 2]);
      assert.ok(u.oldest_heartbeat_age_s >= age - 1 && u.oldest_heartbeat_age_s <= age + 3, `oldest heartbeat ${u.oldest_heartbeat_age_s} ~ ${age}`);
      assert.match(u.summary, /2 of 2 slots held by live workers — at the cap, busy/);
      assert.doesNotMatch(u.summary, /dead/);
    }
    assert.equal((await claim(2)).deferred, 'concurrency-cap', 'the claim agrees: deferred');
  });

  it('GT-3.15: at the cap with nothing due is busy with 0 deferred, and the claim reports idle, not deferred', async () => {
    await reset(2, 2);
    await claim(2); await claim(2);
    const u = await usage(2);
    assert.deepEqual([u.state, u.live, u.due_waiting, u.deferred_at_cap], ['at_cap', 2, 0, 0]);
    assert.equal((await claim(2)).deferred, null);
  });

  it('GT-3.15: a slot whose heartbeat is older than the stale window reads dead_worker, and the next claim takes exactly that slot', async () => {
    await reset(2, 3);
    const j1 = (await claim(2)).job;
    const j2 = (await claim(2)).job;
    await ageSlots(STALE + 5);
    assert.equal(await store.heartbeatSlot(sql, store.claimOf(j1), j1.id), true, 'j1 is alive and beats');
    const u = await usage(2);
    assert.equal(u.state, 'dead_worker');
    assert.deepEqual([u.held, u.live, u.dead_worker_slots, u.deferred_at_cap], [2, 1, 1, 0], 'a dead slot is claimable, so nothing is deferred');
    assert.ok(u.oldest_heartbeat_age_s >= STALE + 4, `oldest heartbeat ${u.oldest_heartbeat_age_s}`);
    assert.match(u.summary, /1 of 2 slots held by a dead worker/);
    const slot2 = await slotOf(j2.id);
    const j3 = (await claim(2)).job;
    assert.ok(j3, 'the claim took over');
    assert.equal(await slotOf(j3.id), slot2, 'the slot the read called dead is the slot the claim took');
    const after = await usage(2);
    assert.deepEqual([after.state, after.dead_worker_slots, after.live], ['at_cap', 0, 2], 'once taken over, the queue reads busy at the cap again');
  });

  it('GT-3.15: both holders silent reads dead_worker x2; the boundary is the claim\'s (a beat 60 s old is alive)', async () => {
    await reset(2, 2);
    await claim(2); await claim(2);
    await ageSlots(STALE - 30);
    assert.equal((await usage(2)).dead_worker_slots, 0);
    await ageSlots(STALE + 5);
    const u = await usage(2);
    assert.deepEqual([u.state, u.dead_worker_slots, u.live], ['dead_worker', 2, 0]);
  });

  it('GT-3.15: a lowered cap with a live slot above it reads draining and defers; at the cap with that slot held it still reads at_cap', async () => {
    await reset(4, 8);
    const jobs = [];
    for (let i = 0; i < 4; i += 1) jobs.push((await claim(4)).job);
    const bySlot = {};
    for (const j of jobs) bySlot[await slotOf(j.id)] = j;
    assert.equal((await usage(2)).state, 'at_cap', 'slots 1 and 2 are live: at the (new) cap');
    await store.markDone(bySlot[1].id, {}, sql, { claim: store.claimOf(bySlot[1]) });
    const u = await usage(2);
    assert.deepEqual([u.state, u.live, u.over_cap_live], ['draining', 1, 2]);
    assert.equal(u.deferred_at_cap, u.due_waiting, 'slot 1 is free but blocked: every due job is deferred');
    assert.equal((await claim(2)).deferred, 'concurrency-cap', 'the claim agrees: deferred');
  });

  it('GT-3.15: a missing slot row counts as claimable (the claim recreates it); an empty table is idle, not deferred', async () => {
    await reset(2, 2);
    await sql`DELETE FROM scan_slots`;
    const u = await usage(2);
    assert.deepEqual([u.state, u.held, u.deferred_at_cap], ['idle', 0, 0]);
    assert.ok((await claim(2)).job, 'the claim reseeds and proceeds, as the read said');
  });

  it('GT-3.15: getQueueStats carries the same slot read next to the counts; a missing scan_slots table is "not checked", never zeros', async () => {
    await reset(2, 3);
    await claim(2);
    const stats = await store.getQueueStats(sql, { concurrency: 2 });
    assert.deepEqual([stats.queued, stats.running], [2, 1]);
    assert.deepEqual(stats.slots, await usage(2));
    assert.equal(stats.slots.checked, true);

    await sql`DROP TABLE scan_slots`;
    const blind = await store.getQueueStats(sql, { concurrency: 2 });
    assert.deepEqual([blind.queued, blind.running], [2, 1], 'the counts are unaffected by the slot read');
    assert.equal(blind.slots.checked, false);
    assert.match(blind.slots.reason, /^not checked: .*scan_slots/);
    for (const k of ['held', 'live', 'cap', 'deferred_at_cap', 'dead_worker_slots']) {
      assert.equal(k in blind.slots, false, `no ${k} is invented for a slot table that could not be read`);
    }
  });

  // ---- GT-F.121: queue health under vacuum -----------------------------------

  /** The claim's `next` select, verbatim in its predicate and order. */
  const planOf = async () => (await sql`EXPLAIN (ANALYZE, COSTS OFF)
    SELECT id FROM scan_queue
    WHERE status = 'queued' AND next_run_at <= NOW() AND attempts < ${MAX}::int
    ORDER BY next_run_at ASC, id ASC
    FOR UPDATE OF scan_queue SKIP LOCKED
    LIMIT 1`).map((r) => Object.values(r)[0]).join('\n');
  const executionMs = (plan) => Number((/Execution Time: ([\d.]+) ms/.exec(plan) || [])[1]);

  it('GT-F.121: with 20k finished rows behind a few queued ones, the claim reads the partial index, not history', async () => {
    await reset(2, 0);
    await sql`INSERT INTO scan_queue (event_id, repository, sha, host, status, attempts, next_run_at)
      SELECT 'done' || g, 'o/done' || g, ${SHA}, 'github',
             (ARRAY['done','dead','not_checked'])[1 + g % 3], 1, NOW() - make_interval(secs => g)
      FROM generate_series(1, 20000) g`;
    for (let i = 0; i < 5; i += 1) await store.enqueueScan({ eventId: `q${i}`, repository: `o/q${i}`, sha: SHA, sql });
    await sql`ANALYZE scan_queue`;

    await sql`DROP INDEX idx_scan_queue_due`;
    const before = await planOf();
    await applyBaseline();
    const after = await planOf();
    process.stdout.write(`# GT-F.121 claim select over 20005 rows: without idx_scan_queue_due ${executionMs(before)} ms, with ${executionMs(after)} ms\n`);
    process.stdout.write(`# plan before:\n#   ${before.split('\n').join('\n#   ')}\n# plan after:\n#   ${after.split('\n').join('\n#   ')}\n`);

    assert.match(after, /idx_scan_queue_due/, `the claim does not use the partial index:\n${after}`);
    assert.doesNotMatch(after, /Seq Scan/, `the claim scans the table:\n${after}`);
    assert.equal((await claim(2)).job.event_id, 'q0', 'oldest due job first, as before');
  });

  it('GT-F.121: a transaction held open is seen by readOldestTransactionAge; with none open the age is a checked 0', async () => {
    const { readOldestTransactionAge } = require('../../website/app/lib/db-health.js');
    const idle = await readOldestTransactionAge(sql);
    assert.equal(idle.checked, true);
    assert.equal(idle.seconds, 0, 'nothing else is open');
    const holder = pg.openSession();
    await holder.ready;
    try {
      const held = holder.sql({ hold: 4 })`SELECT 1`;
      await new Promise((r) => setTimeout(r, 2000));
      const seen = await readOldestTransactionAge(sql);
      assert.equal(seen.checked, true);
      assert.ok(seen.seconds >= 1, `a transaction open for 2 s read as ${seen.seconds} s`);
      await held;
    } finally {
      await holder.close();
    }
  });

  // ---- the single read-retry (a deadline-partial scan is re-queued once) ----
  describe('requeueForReadRetry: one bounded re-queue, on real SQL', () => {
    const claimed = async (n = 2) => { const o = await claim(n); assert.ok(o.job, 'a job was claimed'); return o.job; };
    const meta = async (id) => (await sql`SELECT metadata->'readRetry' AS rr, jsonb_typeof(metadata->'readRetry') AS rr_type, EXTRACT(EPOCH FROM (next_run_at - NOW()))::int AS wait FROM scan_queue WHERE id = ${id}`)[0];

    it('(a) re-queued exactly once: status queued, marker set, next_run_at pushed back by the first backoff step, slot released', async () => {
      await reset(2, 1);
      const job = await claimed();
      const out = await store.requeueForReadRetry(job.id, 'deadline', sql, { claim: store.claimOf(job) });
      assert.equal(out.retried, true);
      assert.equal((await rowOf(job.id)).status, 'queued');
      const m = await meta(job.id);
      assert.equal(m.rr_type, 'object', 'a real JSON object, not a string');
      const rr = JSON.parse(m.rr);
      assert.equal(rr.count, 1);
      assert.equal(rr.cause, 'deadline');
      const step = store.RETRY_BACKOFF_SECONDS[0];
      assert.ok(m.wait > step - 5 && m.wait <= step, `next_run_at is ${m.wait} s ahead, the first backoff step is ${step} s`);
      assert.deepEqual(await heldJobs(), [], 'the capacity slot was released');
      assert.equal((await claim(2)).job, null, 'not claimable during the backoff');
    });

    it('(b) a second call for the same job is refused: no second re-queue, marker unchanged, status untouched', async () => {
      await reset(2, 1);
      const job = await claimed();
      assert.equal((await store.requeueForReadRetry(job.id, 'deadline', sql, { claim: store.claimOf(job) })).retried, true);
      const first = (await meta(job.id)).rr;
      await sql`UPDATE scan_queue SET next_run_at = NOW() - interval '1 second' WHERE id = ${job.id}`;
      const again = await claimed();
      assert.equal(again.id, job.id);
      assert.equal(again.attempts, 2);
      const second = await store.requeueForReadRetry(job.id, 'deadline', sql, { claim: store.claimOf(again) });
      assert.equal(second.retried, false, 'the marker bounds it: no loop');
      assert.equal((await rowOf(job.id)).status, 'running', 'the refused call changed nothing');
      assert.deepEqual((await meta(job.id)).rr, first, 'the marker is the first one');
    });

    it('(e) metadata.eventId survives enqueue, claim and the re-queue unchanged, beside the readRetry marker; a job enqueued without one has none', async () => {
      await reset(2, 0);
      const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
      await store.enqueueScan({ eventId: 'ev-with', repository: 'o/with', sha: SHA, metadata: { eventId: ID }, sql });
      const job = await claimed();
      assert.equal(job.event_id, 'ev-with');
      const live = async (id) => (await sql`SELECT metadata->>'eventId' AS id, metadata ? 'readRetry' AS marked FROM scan_queue WHERE id = ${id}`)[0];
      assert.deepEqual(eventIdArgOf(job), { eventId: ID }, 'the claimed row hands the worker the id (object or JSON text, as the driver returns it)');
      assert.equal((await store.requeueForReadRetry(job.id, 'deadline', sql, { claim: store.claimOf(job) })).retried, true);
      assert.deepEqual(await live(job.id), { id: ID, marked: true }, 'merged, not overwritten');
      await sql`UPDATE scan_queue SET next_run_at = NOW() - interval '1 second' WHERE id = ${job.id}`;
      const again = await claimed();
      assert.equal(again.id, job.id);
      assert.deepEqual(eventIdArgOf(again), { eventId: ID }, 'the retry run still reads the original id');

      await store.enqueueScan({ eventId: 'ev-none', repository: 'o/none', sha: SHA, sql });
      const none = await sql`SELECT metadata->>'eventId' AS id FROM scan_queue WHERE event_id = 'ev-none'`;
      assert.equal(none[0].id, null, 'no id was invented');
    });

    it('(c) a job at MAX_ATTEMPTS is not re-queued', async () => {
      await reset(2, 0);
      const id = await insertRow('cap', 'queued', MAX - 1);
      const job = await claimed();
      assert.equal(job.id, id);
      assert.equal(job.attempts, MAX);
      const out = await store.requeueForReadRetry(id, 'deadline', sql, { claim: store.claimOf(job) });
      assert.equal(out.retried, false);
      assert.equal((await rowOf(id)).status, 'running');
      assert.equal((await meta(id)).rr, null, 'no marker written');
    });

    it('(d) concurrent claimers: after the backoff the re-queued job is claimable again, by exactly one of them', async () => {
      await reset(4, 1);
      const job = await claimed(4);
      assert.equal((await store.requeueForReadRetry(job.id, 'deadline', sql, { claim: store.claimOf(job) })).retried, true);
      await sql`UPDATE scan_queue SET next_run_at = NOW() - interval '1 second' WHERE id = ${job.id}`;
      const outcomes = await Promise.all([1, 2, 3, 4, 5, 6].map(() => claim(4)));
      const won = outcomes.filter((o) => o.job);
      assert.equal(won.length, 1, 'exactly one claimer got it');
      assert.equal(won[0].job.id, job.id);
      assert.equal(won[0].job.attempts, 2);
      assert.equal(await countRunning(), 1);
      assert.deepEqual(await heldJobs(), [job.id]);
    });

    it('a stale claim (the row was claimed again meanwhile) re-queues nothing', async () => {
      await reset(2, 1);
      const job = await claimed();
      await sql`UPDATE scan_queue SET attempts = attempts + 1 WHERE id = ${job.id}`;
      const out = await store.requeueForReadRetry(job.id, 'deadline', sql, { claim: store.claimOf(job) });
      assert.equal(out.retried, false);
      assert.equal(out.stale, true);
      assert.equal((await rowOf(job.id)).status, 'running');
    });
  });
  // ---- a finished scan answers its still-queued twins ------------------------

  describe('coalesce twins', () => {
    const S1 = 'a'.repeat(40);
    const S2 = 'b'.repeat(40);
    const uid = (n) => `00000000-0000-4000-8000-${Buffer.from(n).toString('hex').padStart(12, '0').slice(-12)}`;
    const gl = (eventId, o = {}) => store.enqueueScan({
      eventId: `q-${eventId}`, repository: 'o/r', sha: S1, host: 'gluecron', supersedes: true,
      metadata: { eventId: uid(eventId) }, sql, ...o,
    });
    const stat = async (eventId) => (await sql`SELECT status, result_json, metadata FROM scan_queue WHERE event_id = ${`q-${eventId}`}`)[0];
    const obj = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
    const done = (o, result) => store.markDone(o.job.id, result, sql, { claim: store.claimOf(o.job), coalesce: true, host: o.job.host });

    it('fires: three queued twins are finished with the same result, each returned with its OWN eventId, none scanned', async () => {
      await reset(3, 0);
      await gl('fin'); await gl('t1'); await gl('t2', { repository: 'O/R' }); await gl('t3');
      const result = { status: 'complete', totalIssues: 2, partial: { cut: 3 } };
      const o = await claim(3);
      assert.ok(o.job);
      const out = await done(o, result);
      assert.equal(out.updated, true);
      assert.deepEqual(out.twins.map((t) => eventIdArgOf(t).eventId).sort(), ['t1', 't2', 't3'].map(uid).sort());
      for (const e of ['t1', 't2', 't3']) {
        const r = await stat(e);
        assert.equal(r.status, 'done');
        assert.deepEqual(obj(r.result_json), result, 'the partial coverage travels with it');
        assert.ok(obj(r.metadata).coalescedFrom);
      }
      assert.equal(await countRunning(), 0, 'no twin was ever claimed or scanned');
    });

    it('control: nothing that would scan differently is a twin', async () => {
      await reset(3, 0);
      await gl('fin');
      await gl('tier', { triggeredBy: 'api_key:9' });
      await gl('sha', { sha: S2 });
      await gl('repo', { repository: 'o/other' });
      await gl('ref', { ref: 'refs/heads/x' });
      await gl('meta', { metadata: { eventId: uid('meta'), paid: true } });
      await gl('nosup', { supersedes: false });
      await store.enqueueScan({ eventId: 'q-gh', repository: 'o/r', sha: S1, host: 'github', supersedes: true, sql });
      await store.enqueueScan({ eventId: 'q-api', repository: 'o/r', sha: S1, host: 'api', metadata: { url: 'https://example.com' }, sql });
      const out = await done(await claim(3), { status: 'complete' });
      assert.deepEqual(out.twins, []);
      assert.equal((await sql`SELECT COUNT(*)::int AS n FROM scan_queue WHERE status = 'queued'`)[0].n, 8);
    });

    it('github: a twin is finished but no callback is owed (status is per sha)', async () => {
      await reset(3, 0);
      const g = (id) => store.enqueueScan({ eventId: id, repository: 'o/r', sha: S1, host: 'github', pullRequestNumber: 4, supersedes: true, sql });
      await g('g1'); await g('g2');
      const out = await done(await claim(3), { status: 'complete' });
      assert.equal(out.twins.length, 1);
      assert.equal(out.twins[0].host, 'github');
    });

    it('a twin already running is untouched', async () => {
      await reset(3, 0);
      // A twin is never CLAIMED while its sibling scans (same-head join), so a running twin is
      // planted directly: the finished scan must leave it alone and answer only the queued one.
      await gl('fin'); await gl('wait');
      const a = await claim(3);
      const [{ id: runId }] = await sql`INSERT INTO scan_queue (event_id, repository, sha, host, status, attempts, metadata)
        VALUES ('q-run', 'o/r', ${S1}, 'gluecron', 'running', 1, ${JSON.stringify({ eventId: uid('run'), supersedable: true })}::jsonb) RETURNING id`;
      assert.ok(a.job);
      const out = await done(a, { status: 'complete' });
      assert.deepEqual(out.twins.map((t) => eventIdArgOf(t).eventId), [uid('wait')]);
      assert.equal((await sql`SELECT status FROM scan_queue WHERE id = ${runId}`)[0].status, 'running');
    });

    it('a race: two lanes finishing two twins at once answer the third twin exactly once', async () => {
      await reset(3, 0);
      await gl('a'); await gl('c');
      const a = await claim(3);
      // The claim no longer starts a second twin (same-head join), so the second lane's row is planted running.
      const [{ id: bId }] = await sql`INSERT INTO scan_queue (event_id, repository, sha, host, status, attempts, metadata)
        VALUES ('q-b', 'o/r', ${S1}, 'gluecron', 'running', 1, ${JSON.stringify({ eventId: uid('b'), supersedable: true })}::jsonb) RETURNING id`;
      const b = { job: { id: bId, attempts: 1, host: 'gluecron' } };
      const [x, y] = await Promise.all([done(a, { status: 'complete' }), done(b, { status: 'complete' })]);
      assert.equal(x.twins.length + y.twins.length, 1, 'the one queued twin is answered by exactly one lane');
    });

    it('KI 163: recordCallbackVia points a silent row at the chosen row and keeps its other metadata; getScanById reads it back', async () => {
      await reset(3, 0);
      await gl('chosen'); await gl('silent');
      const chosen = await stat('chosen');
      const [{ id: chosenId }] = await sql`SELECT id FROM scan_queue WHERE event_id = 'q-chosen'`;
      const [{ id: silentId }] = await sql`SELECT id FROM scan_queue WHERE event_id = 'q-silent'`;
      await store.recordCallbackVia(silentId, chosenId, sql);
      const row = await store.getScanById(silentId, sql);
      assert.equal(obj(row.metadata).callback.via, chosenId);
      assert.equal(obj(row.metadata).eventId, uid('silent'), 'the echo id stays');
      assert.equal(obj(row.metadata).callback.state, undefined, 'no delivery state on a silent row');
      assert.equal((await store.getScanById(chosenId, sql)).event_id, 'q-chosen');
      assert.ok(chosen);
      for (const bad of [0, -1, 'x', null, 1.5]) assert.equal(await store.getScanById(bad, sql), null, String(bad));
      await assert.rejects(store.recordCallbackVia(silentId, 'x', sql), /viaId/);
    });

    it('measurement: duplicateShaRows counts queued rows sharing (host, repo, sha), counts only', async () => {
      await reset(3, 0);
      await gl('a'); await gl('b'); await gl('c'); await gl('d', { sha: S2 });
      const d = (await store.getQueueStats(sql, { concurrency: 3 })).duplicateShaRows;
      assert.deepEqual(d, { checked: true, groups: 1, rows: 3 });
    });
  });

  // ---- restart survival (reclaim backoff, graceful release) -----------------

  describe('restart survival', () => {
    const waitSecs = async (id) => Number((await sql`SELECT EXTRACT(EPOCH FROM (next_run_at - NOW())) AS s FROM scan_queue WHERE id = ${id}`)[0].s);

    it('reclaimStuck gives the row a place at the back, growing with attempts and capped', async () => {
      await reset(2, 0);
      const ids = [];
      for (const attempts of [1, 2, 3, MAX - 1]) ids.push(await insertRow(`bo${attempts}`, 'running', attempts, { aged: true }));
      await store.reclaimStuck(sql);
      const waits = [];
      for (const id of ids) waits.push(await waitSecs(id));
      const near = (got, want) => assert.ok(Math.abs(got - want) < 20, `waited ${got}s, wanted about ${want}s`);
      near(waits[0], 60);
      near(waits[1], 120);
      near(waits[2], 240);
      near(waits[3], Math.min(60 * 2 ** (MAX - 2), store.RECLAIM_BACKOFF_MAX_SECONDS));
    });

    it('CONTROL - a reclaimed poison job is not claimed ahead of a job that is due', async () => {
      await reset(2, 0);
      const poison = await insertRow('poison', 'running', 2, { aged: true });
      await sql`UPDATE scan_queue SET next_run_at = NOW() - interval '1 hour' WHERE id = ${poison}`;
      const later = await insertRow('later', 'queued', 0);
      await store.reclaimStuck(sql);
      const first = await claim(2);
      assert.equal(first.job.id, later, 'the due job runs first');
      const second = await claim(2);
      assert.equal(second.job, null, 'the reclaimed job waits out its backoff');
    });

    it('releaseForShutdown requeues due now without using an attempt, frees the slot, and says why', async () => {
      await reset(2, 1);
      const { job } = await claim(2);
      assert.equal(job.attempts, 1);
      assert.deepEqual(await heldJobs(), [job.id]);
      const out = await store.releaseForShutdown(job.id, sql, { claim: store.claimOf(job) });
      assert.deepEqual(out, { updated: true, stale: false });
      const r = await rowOf(job.id);
      assert.equal(r.status, 'queued');
      assert.equal(r.attempts, 0, 'a deploy does not consume an attempt');
      assert.equal(r.backoff, false, 'due now, not backed off');
      assert.match(r.last_error, /interrupted by a deploy/);
      assert.deepEqual(await heldJobs(), []);
      const again = await claim(2);
      assert.equal(again.job.id, job.id);
      assert.equal(again.job.attempts, 1);
    });

    it('CONTROL - releaseForShutdown by a superseded claim touches nothing', async () => {
      await reset(2, 1);
      const { job } = await claim(2);
      await sql`UPDATE scan_queue SET attempts = attempts + 1 WHERE id = ${job.id}`;
      const out = await store.releaseForShutdown(job.id, sql, { claim: store.claimOf(job) });
      assert.equal(out.stale, true);
      assert.equal((await rowOf(job.id)).status, 'running');
      assert.deepEqual(await heldJobs(), [job.id]);
    });
  });
});

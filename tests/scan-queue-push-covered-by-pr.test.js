'use strict';
// A GitHub push and the pull_request event for the SAME head are two events for one scan target
// (2026-11-21: 21% of the queued rows on production shared a repository + sha). The PR-bearing row is
// the superset (sticky comment + commit status), so a PR-less push row of the same repo + sha + ref is
// never scanned while a PR row for that head is queued or running, and the PR row's result finishes it.
// Never the reverse (a PR answered from a push would attribute findings against the wrong base), and never
// across a different sha, repo, ref, PR-less default-branch push or a gluecron row. Real throwaway PostgreSQL.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { startLocalPg } = require('./helpers/pg-local');
const store = require('../website/app/lib/scan-queue-store.js');
const { runMigrations } = require('../website/app/lib/migrate/runner');
const { fromUrl } = require('../website/app/lib/migrate/adapter');
const gate = require('../website/app/lib/migrate/require-schema');

const MIGRATIONS = path.join(__dirname, '..', 'website', 'migrations', 'schema');
const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip ? describe : (name) => (required
  ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); })
  : it(name, { skip }, () => {}));

suite('a push is covered by the pull request for its head (real PostgreSQL)', () => {
  const { sql } = pg;
  const HEAD = 'a'.repeat(40);
  const PUSH_BASE = 'b'.repeat(40);
  const PR_BASE = 'c'.repeat(40);
  before(async () => {
    assert.equal((await runMigrations(fromUrl(pg.url), MIGRATIONS)).status, 'applied');
    gate.useAdapterForTests(fromUrl(pg.url));
  });
  after(() => { gate.useAdapterForTests(null); pg.stop(); });

  const reset = async () => { await sql`DELETE FROM scan_slots`; await sql`DELETE FROM scan_queue`; await store.ensureScanSlots(sql, { concurrency: 8 }); };
  const REF = 'refs/heads/feat/x';
  const base = { repository: 'o/r', sha: HEAD, ref: REF, host: 'github', supersedes: true, sql };
  const push = (n, o = {}) => store.enqueueScan({ ...base, eventId: `g-${n}`, baseSha: PUSH_BASE, metadata: { reason: 'push', defaultBranch: 'main' }, ...o });
  const pr = (n, o = {}) => store.enqueueScan({ ...base, eventId: `g-${n}`, pullRequestNumber: 7, baseSha: PR_BASE, metadata: { reason: 'pull_request', defaultBranch: 'main', repoVisibility: 'private' }, ...o });
  const claim = () => store.claimNextJobOutcome(sql, { concurrency: 8 });
  const statusOf = async (n) => (await sql`SELECT status FROM scan_queue WHERE event_id = ${`g-${n}`}`)[0].status;
  const finish = (o) => store.markDone(o.job.id, { status: 'complete', totalIssues: 0, modules: [] }, sql, { claim: store.claimOf(o.job), coalesce: true, host: 'github' });

  it('push queued first, PR second: the PR row is the one scanned, and its result finishes the push row', async () => {
    await reset();
    await push('push'); await pr('pr');
    const first = await claim();
    assert.equal(first.job.event_id, 'g-pr', 'the older push row is not started: its PR sibling covers it');
    assert.equal(first.job.pull_request_number, 7);
    assert.equal((await claim()).job, null, 'nothing else to scan');
    const done = await finish(first);
    assert.equal(done.twins.length, 1);
    assert.equal(await statusOf('push'), 'done');
    assert.equal(String((await sql`SELECT metadata->>'coalescedFrom' AS f FROM scan_queue WHERE event_id = 'g-push'`)[0].f), String(first.job.id));
  });

  it('PR row running, push arrives later: the push is held, then answered', async () => {
    await reset();
    await pr('pr');
    const running = await claim();
    await push('push');
    assert.equal((await claim()).job, null, 'a push is never scanned beside its running PR scan');
    await finish(running);
    assert.equal(await statusOf('push'), 'done');
  });

  it('the push row is claimable again when its PR row did not finish (dead)', async () => {
    await reset();
    await push('push'); await pr('pr');
    await sql`UPDATE scan_queue SET status = 'dead' WHERE event_id = 'g-pr'`;
    assert.equal((await claim()).job.event_id, 'g-push');
  });

  it('CONTROL - never the reverse: a push scan does not answer a queued PR row', async () => {
    await reset();
    await push('push');
    const run = await claim();
    await pr('pr');
    await finish(run);
    assert.equal(await statusOf('pr'), 'queued');
    assert.equal((await claim()).job.event_id, 'g-pr');
  });

  it('CONTROL - a different sha, repo or ref is its own scan', async () => {
    for (const other of [{ sha: 'd'.repeat(40) }, { repository: 'o/other' }, { ref: 'refs/heads/other' }]) {
      await reset();
      await push('push', other); await pr('pr');
      const ids = [(await claim()).job.event_id, (await claim()).job.event_id].sort();
      assert.deepEqual(ids, ['g-pr', 'g-push'], JSON.stringify(other));
    }
  });

  it('CONTROL - a PR-less push to the default branch is never covered', async () => {
    await reset();
    await push('push', { ref: 'refs/heads/main' }); await pr('pr', { ref: 'refs/heads/main' });
    const ids = [(await claim()).job.event_id, (await claim()).job.event_id].sort();
    assert.deepEqual(ids, ['g-pr', 'g-push']);
  });

  it('CONTROL - a PR for a different head does not hold a push', async () => {
    await reset();
    await push('push'); await pr('pr', { sha: 'e'.repeat(40) });
    const ids = [(await claim()).job.event_id, (await claim()).job.event_id].sort();
    assert.deepEqual(ids, ['g-pr', 'g-push']);
  });
});

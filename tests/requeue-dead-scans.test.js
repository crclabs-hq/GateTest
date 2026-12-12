'use strict';
// GT-4.6: scripts/ops/requeue-dead-scans. The SQL runs on a real throwaway PostgreSQL (helper);
// with none available those cases report "not checked", never a pass (GATETEST_REQUIRE_PG=1 fails).
// The argument and NOT CHECKED paths need no database.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { startLocalPg } = require('./helpers/pg-local');
const { main, parseArgs } = require('../scripts/ops/requeue-dead-scans');
const { runRequeue, skipReason } = require('../scripts/ops/requeue-dead-scans-lib');
const { runMigrations } = require('../website/app/lib/migrate/runner');
const { fromUrl } = require('../website/app/lib/migrate/adapter');

const ERR = 'snapshot spool was disposed before .gatetest.json was read';
const SINCE = '2026-12-01T00:00:00Z';
const run = (argv, env) => { const lines = []; return main(argv, env, (l) => lines.push(l)).then((code) => ({ code, text: lines.join('\n') })); };

describe('requeue-dead-scans arguments and NOT CHECKED (no database)', () => {
  it('refuses a missing or empty error text, a missing or bad since: no requeue-everything mode', () => {
    assert.throws(() => parseArgs(['--since', SINCE]), /--error-text is required/);
    assert.throws(() => parseArgs(['--error-text', '  ', '--since', SINCE]), /--error-text is required/);
    assert.throws(() => parseArgs(['--error-text', ERR]), /--since is required/);
    assert.throws(() => parseArgs(['--error-text', ERR, '--since', 'nope']), /--since is required/);
    assert.throws(() => parseArgs(['--error-text', ERR, '--since', '2999-01-01']), /future/);
    assert.throws(() => parseArgs(['--error-text', ERR, '--since', SINCE, '--limit', '9999']), /--limit/);
    assert.throws(() => parseArgs(['--all']), /unknown option/);
  });
  it('control: valid arguments parse, dry run is the default', () => {
    const o = parseArgs(['--error-text', ERR, '--since', SINCE]);
    assert.equal(o.apply, false);
    assert.equal(parseArgs(['--error-text', ERR, '--since', SINCE, '--apply']).apply, true);
  });
  it('prints NOT CHECKED and exits non-zero without DATABASE_URL, and never echoes a URL', async () => {
    const r = await run(['--error-text', ERR, '--since', SINCE, '--apply'], {});
    assert.equal(r.code, 2);
    assert.match(r.text, /^NOT CHECKED: DATABASE_URL is not set/);
  });
  it('prints NOT CHECKED when the database is unreachable, without the connection string', async () => {
    const url = 'postgres://user:topsecret@127.0.0.1:1/none';
    const r = await run(['--error-text', ERR, '--since', SINCE], { DATABASE_URL: url, GATETEST_DB_DRIVER: 'pg' });
    assert.equal(r.code, 2);
    assert.match(r.text, /^NOT CHECKED: database error/);
    assert.doesNotMatch(r.text, /topsecret|postgres:\/\//);
  });
  it('skipReason: api host, paid metadata and already requeued rows are never eligible; a plain row is', () => {
    const base = { host: 'github', triggered_by: null, metadata: null, newer_status: null };
    assert.equal(skipReason(base), null);
    assert.match(skipReason({ ...base, host: 'api' }), /host-api/);
    assert.match(skipReason({ ...base, metadata: { tier: 'full' } }), /paid-or-billing/);
    assert.match(skipReason({ ...base, metadata: '{"stripeSessionId":"x"}' }), /paid-or-billing/);
    assert.match(skipReason({ ...base, metadata: { requeuedFromDead: {} } }), /already-requeued/);
    assert.match(skipReason({ ...base, triggered_by: 'api_key:1' }), /api-triggered/);
  });
});

const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# requeue-dead-scans: ${skip}\n`);
const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip ? describe : (name) => (required
  ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); })
  : it(name, { skip }, () => {}));

suite('requeue-dead-scans on a real PostgreSQL', () => {
  const { sql } = pg;
  let n = 0;
  before(async () => {
    assert.equal((await runMigrations(fromUrl(pg.url), path.join(__dirname, '..', 'website', 'migrations', 'schema'))).status, 'applied');
  });
  after(() => pg.stop());

  async function row(o = {}) {
    n += 1;
    const r = { repo: `o/r${n}`, ref: 'refs/heads/main', pr: null, host: 'github', status: 'dead', err: ERR, done: '2026-12-05T00:00:00Z', meta: null, ...o };
    const out = await sql`INSERT INTO scan_queue (event_id, repository, sha, ref, pull_request_number, host, status, attempts, last_error, completed_at, metadata)
      VALUES (${`ev-${n}-${Math.random()}`}, ${r.repo}, ${'a'.repeat(40)}, ${r.ref}, ${r.pr}, ${r.host}, ${r.status}, 5, ${r.err}, ${r.done}::timestamptz, ${r.meta ? JSON.stringify(r.meta) : null}::jsonb) RETURNING id`;
    return Number(out[0].id);
  }
  const state = async (id) => (await sql`SELECT status, attempts, last_error, metadata FROM scan_queue WHERE id = ${id}`)[0];
  const go = (o = {}) => runRequeue(sql, { errorText: ERR, since: SINCE, ...o });

  it('dry run writes nothing; apply requeues with the old error kept; a second apply is a no-op', async () => {
    const id = await row();
    const dry = await go();
    assert.ok(dry.eligible.includes(id));
    assert.equal((await state(id)).status, 'dead', 'dry run changed a row');
    const a = await go({ apply: true });
    assert.ok(a.requeued.includes(id));
    const s = await state(id);
    assert.equal(s.status, 'queued');
    assert.equal(s.attempts, 0);
    assert.equal(s.last_error, ERR, 'previous error preserved');
    const m = typeof s.metadata === 'string' ? JSON.parse(s.metadata) : s.metadata;
    assert.equal(m.requeuedFromDead.previousError, ERR);
    const again = await go({ apply: true });
    assert.ok(!again.requeued.includes(id) && !again.eligible.includes(id));
  });
  it('wrong error text and a dead time before since are not matched', async () => {
    const a = await row({ err: `${ERR} (other)` });
    const b = await row({ done: '2026-11-01T00:00:00Z' });
    const r = await go({ apply: true });
    assert.ok(!r.requeued.includes(a) && !r.requeued.includes(b));
    assert.equal((await state(a)).status, 'dead');
    assert.equal((await state(b)).status, 'dead');
  });
  it('a newer queued, running, done or dead job for the same target blocks it; only the newest dead goes', async () => {
    for (const st of ['queued', 'running', 'done', 'dead']) {
      const repo = `o/newer-${st}`;
      const old = await row({ repo });
      await row({ repo, status: st, err: st === 'dead' ? ERR : null });
      const r = await go({ apply: true });
      assert.ok(!r.requeued.includes(old), `${st}: old requeued`);
      assert.equal((await state(old)).status, 'dead', st);
      assert.ok(r.skipped.some((s) => s.id === old && /newer-job-exists/.test(s.reason)), st);
    }
    const pr = await row({ repo: 'o/pr', ref: null, pr: 7 });
    await row({ repo: 'o/pr', ref: null, pr: 7, status: 'queued', err: null });
    assert.ok(!(await go({ apply: true })).requeued.includes(pr), 'PR target');
  });
  it('control: a newer job for a DIFFERENT target does not block', async () => {
    const id = await row({ repo: 'o/solo' });
    await row({ repo: 'o/solo', ref: 'refs/heads/other', status: 'done', err: null });
    assert.ok((await go({ apply: true })).requeued.includes(id));
  });
  it('excludes api host, paid metadata and a row already requeued', async () => {
    const a = await row({ host: 'api' });
    const b = await row({ meta: { isPaidScan: true } });
    const c = await row({ meta: { requeuedFromDead: { at: 'x' } } });
    const r = await go({ apply: true });
    for (const id of [a, b, c]) { assert.ok(!r.requeued.includes(id)); assert.equal((await state(id)).status, 'dead'); }
  });
  it('honours the batch limit', async () => {
    const ids = [];
    for (let i = 0; i < 5; i += 1) ids.push(await row({ repo: `o/batch${i}` }));
    const r = await go({ apply: true, limit: 2 });
    assert.equal(r.requeued.length, 2);
    assert.ok(r.skipped.filter((s) => s.reason === 'over-batch-limit').length >= 3);
  });
  it('leaves a row alone that a worker claimed between the check and the write', async () => {
    const id = await row({ repo: 'o/race' });
    const racing = async (strings, ...values) => {
      const text = strings.join('?');
      if (/^\s*UPDATE scan_queue/.test(text)) await sql`UPDATE scan_queue SET status = 'running' WHERE id = ${id}`;
      return sql(strings, ...values);
    };
    const r = await runRequeue(racing, { errorText: ERR, since: SINCE, apply: true });
    assert.ok(r.eligible.includes(id));
    assert.ok(!r.requeued.includes(id) && r.lostRace.includes(id));
    assert.equal((await state(id)).status, 'running');
  });
});

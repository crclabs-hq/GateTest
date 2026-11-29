// The dead-repository guard (audit 2026-11-30 A10) on a real PostgreSQL: the counted run, the suppression at
// the threshold, and both automatic clears (a successful scan, a different App installation).
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { startLocalPg } = require('../helpers/pg-local');
const g = require('../../website/app/lib/dead-repo-guard.js');
const { runMigrations } = require('../../website/app/lib/migrate/runner');
const { fromUrl } = require('../../website/app/lib/migrate/adapter');

const MIGRATIONS = path.join(__dirname, '..', '..', 'website', 'migrations', 'schema');
const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip
  ? describe
  : (name) => (required ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); }) : it(name, { skip }, () => {}));

suite('dead_repo_guard on a real PostgreSQL', () => {
  const { sql } = pg;
  after(() => pg.stop());
  before(async () => { assert.equal((await runMigrations(fromUrl(pg.url), MIGRATIONS)).status, 'applied'); });

  let nextJob = 1000;
  const fail = (repo, installationId = 5, jobId = nextJob++) => g.recordScanOutcome({ sql, host: 'github', repository: repo, installationId, jobId, gone: true, error: 'Cannot access repository: not found' });
  const check = (repo, installationId = 5) => g.checkWebhook({ sql, host: 'github', repository: repo, installationId });

  it('fires: the threshold-th consecutive not-found suppresses, case-insensitively, and says why', async () => {
    for (let i = 1; i < g.DEAD_REPO_THRESHOLD; i += 1) {
      assert.equal((await fail('Frozen/Mirror')).state, 'counted');
      assert.equal((await check('frozen/mirror')).skip, false, 'below the threshold the scan still runs');
    }
    assert.equal((await fail('frozen/MIRROR')).state, 'suppressed');
    const out = await check('frozen/mirror');
    assert.equal(out.skip, true);
    assert.equal(out.reason, 'repo_unreachable');
    assert.match(out.lastError, /not found/);
    const row = (await g.listDeadRepos(sql)).find((r) => r.repository === 'Frozen/Mirror' || r.repository === 'frozen/MIRROR');
    assert.ok(row && row.suppressed_at && Number(row.suppressed_events) >= 1, 'listed in admin with the held-back count');
  });

  it('quiet: a working repository is never suppressed; a success resets the run and clears a suppression', async () => {
    await fail('ok/repo'); await fail('ok/repo');
    assert.equal((await g.recordScanOutcome({ sql, host: 'github', repository: 'ok/repo', ok: true })).state, 'cleared');
    await fail('ok/repo'); await fail('ok/repo');
    assert.equal((await check('ok/repo')).skip, false, 'the run restarted from zero');
    await fail('ok/repo');
    assert.equal((await check('ok/repo')).skip, true);
    assert.equal((await g.recordScanOutcome({ sql, host: 'github', repository: 'ok/repo', ok: true })).state, 'cleared');
    assert.equal((await check('ok/repo')).skip, false);
    assert.equal((await g.recordScanOutcome({ sql, host: 'github', repository: 'never/failed', ok: true })).state, 'unchanged');
  });

  it('a webhook naming a different installation (reinstall) clears it; the same installation stays suppressed', async () => {
    for (let i = 0; i < g.DEAD_REPO_THRESHOLD; i += 1) await fail('moved/repo', 11);
    assert.equal((await check('moved/repo', 11)).skip, true);
    const out = await check('moved/repo', 12);
    assert.equal(out.skip, false);
    assert.equal(out.cleared, 'reinstalled');
    assert.equal((await check('moved/repo', 12)).skip, false);
    const row = (await g.listDeadRepos(sql)).find((r) => r.repository === 'moved/repo');
    assert.equal(row.cleared_reason, 'reinstalled');
  });

  it('control pair: one job failing three times is one count; three separate jobs suppress', async () => {
    for (let i = 0; i < 3; i += 1) await fail('retry/storm', 5, 77);
    assert.equal((await check('retry/storm')).skip, false, 'one job, three attempts: still not dead');
    assert.equal((await fail('retry/storm', 5, 78)).state, 'counted');
    assert.equal((await fail('retry/storm', 5, 79)).state, 'suppressed');
    assert.equal((await check('retry/storm')).skip, true);
  });

  it('the admin override clears one entry and reports a missing one', async () => {
    for (let i = 0; i < g.DEAD_REPO_THRESHOLD; i += 1) await fail('admin/clear');
    assert.equal(await g.clearDeadRepo(sql, { host: 'github', repository: 'ADMIN/clear' }), true);
    assert.equal((await check('admin/clear')).skip, false);
    assert.equal(await g.clearDeadRepo(sql, { host: 'github', repository: 'no/such' }), false);
  });
});

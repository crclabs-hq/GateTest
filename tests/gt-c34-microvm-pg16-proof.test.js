'use strict';

/**
 * GT-C.34 + GT-4.6 real-target end-to-end proof:
 *  1) Real no-CI repository fixtures (passing, failing, and has-CI control)
 *     executed through `no-ci-test-run.js` + `no-ci-test-run-wiring.js` +
 *     `microvm-job-contract.js` + `test-runner.js`:
 *       - Validates strict firecracker-microvm contract (zero fallback, zero
 *         egress, zero host secrets) before executing the test suite inside
 *         the isolated broker boundary.
 *       - Fails closed (NOT CHECKED, zero host execution) when microVM
 *         isolation is unavailable or silently downgraded (`host`/`docker`).
 *       - Renders a clear no-CI test run result block in BOTH
 *         `src/core/pr-comment-renderer.js` and `website/app/lib/github-callback.js`.
 *  2) Real PostgreSQL 16 proof (`TMPDIR=/tmp GATETEST_REQUIRE_PG=1`) under
 *     hardened non-superuser `gatetest_app` + FORCE RLS:
 *       - Persists `duration_ms`, `assigned_size`, and `compute_units` in
 *         `usage_events` for customer scans AND no-CI microVM test runs.
 *       - Proves a customer's total metered compute usage (`summarizeUsage`)
 *         sums identically to their executed scans/test runs (matching
 *         `compute-metering-tier.js` single source of truth), isolates
 *         Customer A vs Customer B under FORCE RLS, rejects duplicate
 *         `sourceEventId` double-counting, and stores NULL (never fake 0) for
 *         unmetered runs.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runTests } = require('../src/core/test-runner');
const { REQUIRED_ISOLATION_BACKEND, verifyMicroVmDispatchResult } = require('../src/core/microvm-job-contract');
const {
  formatTestRunnerDispatchResult,
  buildNoCiUsageEvent,
} = require('../src/core/no-ci-test-run');
const {
  COMPUTE_SIZE_TIERS,
  summarizeTenantComputeUsage,
} = require('../src/core/compute-metering-tier');
const { renderMarkdownSummary, shouldPostComment } = require('../src/core/pr-comment-renderer');
const { runNoCiTestRun } = require('../website/app/lib/no-ci-test-run-wiring');
const { buildMarkdownComment } = require('../website/app/lib/github-callback');
const { withScanMeter } = require('../website/app/lib/scan-worker-meter');
const Ledger = require('../website/app/lib/usage-ledger');
const { runMigrations } = require('../website/app/lib/migrate/runner');
const { fromUrl } = require('../website/app/lib/migrate/adapter');
const { createSql, closePools } = require('../website/app/lib/db-driver');
const schemaGate = require('../website/app/lib/migrate/require-schema');
const { startLocalPg } = require('./helpers/pg-local');

const ROOT = path.resolve(__dirname, '..');
const MIGRATIONS_DIR = path.join(ROOT, 'website', 'migrations', 'schema');
const PG_ENV = { ...process.env, GATETEST_DB_DRIVER: 'pg' };
const T0 = new Date('2026-12-10T12:00:00.000Z');

function createRepoFixture(rootDir, name, files) {
  const repoDir = path.join(rootDir, name);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(repoDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  return repoDir;
}

function listRelativeFiles(dir, base = dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...listRelativeFiles(full, base));
    else if (ent.isFile()) out.push(path.relative(base, full).replace(/\\/g, '/'));
  }
  return out.sort();
}

function snapshotDigestForDir(repoDir) {
  const hash = crypto.createHash('sha256');
  for (const rel of listRelativeFiles(repoDir)) {
    hash.update(rel);
    hash.update(fs.readFileSync(path.join(repoDir, rel)));
  }
  return hash.digest('hex');
}

describe('[GT-C.34] Real no-CI repository fixture -> microVM contract -> test-runner -> PR comment', () => {
  let tmpDir;
  let passRepo;
  let failRepo;
  let ciRepo;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-c34-fixture-'));
    passRepo = createRepoFixture(tmpDir, 'no-ci-pass', {
      'package.json': JSON.stringify({ name: 'fixture-pass', version: '1.0.0', scripts: { test: 'node --test' } }),
      'src/math.js': 'module.exports = { add: (a, b) => a + b };\n',
      'test/math.test.js': [
        "const { test } = require('node:test');",
        "const assert = require('node:assert/strict');",
        "const { add } = require('../src/math');",
        "test('adds positive numbers', () => { assert.equal(add(2, 3), 5); });",
        "test('adds negative numbers', () => { assert.equal(add(-2, 5), 3); });",
      ].join('\n'),
    });
    failRepo = createRepoFixture(tmpDir, 'no-ci-fail', {
      'package.json': JSON.stringify({ name: 'fixture-fail', version: '1.0.0', scripts: { test: 'node --test' } }),
      'test/broken.test.js': [
        "const { test } = require('node:test');",
        "const assert = require('node:assert/strict');",
        "test('passing check', () => { assert.equal(1, 1); });",
        "test('failing regression', () => { assert.equal(2 + 2, 5); });",
      ].join('\n'),
    });
    ciRepo = createRepoFixture(tmpDir, 'has-ci', {
      'package.json': JSON.stringify({ name: 'fixture-ci', version: '1.0.0', scripts: { test: 'node --test' } }),
      '.github/workflows/ci.yml': 'name: CI\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n',
    });
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('runs a real no-CI repo through the microVM contract + test-runner and renders clear PR comment blocks', async () => {
    const snapSha = snapshotDigestForDir(passRepo);
    const brokerSpecs = [];
    let observedRun = null;

    const broker = {
      async dispatch(spec, ctx) {
        // Strict microVM isolation invariants enforced before any guest execution.
        assert.equal(spec.isolationBackend, REQUIRED_ISOLATION_BACKEND);
        assert.equal(spec.allowContainerFallback, false);
        assert.equal(spec.zeroEgress, true);
        assert.equal(spec.zeroHostSecrets, true);
        assert.equal(spec.noProductionHostFiles, true);
        assert.equal(spec.suite, 'test-run');
        assert.equal(ctx.command, 'npm test');
        brokerSpecs.push(spec);

        observedRun = await runTests(passRepo, { command: 'node --test', timeoutMs: 15000 });
        return formatTestRunnerDispatchResult(observedRun, { backendUsed: REQUIRED_ISOLATION_BACKEND });
      },
    };

    const ledgerRows = [];
    const out = await runNoCiTestRun(
      {
        repository: 'acme/no-ci-pass',
        sha: 'a'.repeat(40),
        scanId: 'scan_c34_real_01',
        tenantId: 'tenant-acme-01',
        env: { GATETEST_NO_CI_COMPUTE_TIER: 'small' },
      },
      {
        listFiles: async () => listRelativeFiles(passRepo),
        readFile: (rel) => fs.readFileSync(path.join(passRepo, rel), 'utf8'),
        snapshot: async () => ({ sha256: snapSha, uri: 's3://gatetest-snapshots/acme/no-ci-pass.tar.zst' }),
        broker,
        recordLedger: async (q) => { ledgerRows.push(q); },
      },
    );

    assert.equal(out.status, 'RAN');
    assert.equal(brokerSpecs.length, 1);
    assert.equal(observedRun.passed, 2);
    assert.equal(observedRun.failed, 0);
    assert.equal(ledgerRows.length, 1);
    assert.match(out.section, /### Test run \(no CI detected\)/);
    assert.match(out.section, /PASSED\. `npm test`: 2\/2 passed, 0 failed\./);
    assert.match(out.section, /Ran in an isolated microVM/);

    // Both canonical PR comment renderers include the no-CI test run block clearly.
    const prDecision = shouldPostComment({ verdict: 'PASSED', findings: [] }, { noCiTestRunSection: out.section });
    assert.equal(prDecision.action, 'upsert');
    assert.equal(shouldPostComment({ verdict: 'PASSED', findings: [] }, {}).action, 'skip');
    const prMarkdown = renderMarkdownSummary(
      { verdict: 'PASSED', findings: [] },
      { repository: 'acme/no-ci-pass', commitSha: 'a'.repeat(40), noCiTestRunSection: out.section },
    );
    assert.ok(prMarkdown.includes('### Test run (no CI detected)'));
    assert.ok(prMarkdown.includes('PASSED. `npm test`: 2/2 passed, 0 failed.'));

    const ghMarkdown = buildMarkdownComment(
      'acme/no-ci-pass',
      'a'.repeat(40),
      { totalIssues: 0, modules: [], status: 'completed' },
      'https://gatetest.example/scans/1',
      'advisory',
      { noCiTestRunSection: out.section },
    );
    assert.ok(ghMarkdown.includes(out.section));
  });

  it('reports BLOCKED when real no-CI fixture tests fail, SKIPPED when CI exists, and fails closed if microVM isolation is unavailable or downgraded', async () => {
    // 1. Failing tests -> BLOCKED in PR comment
    const failBroker = {
      async dispatch() {
        const res = await runTests(failRepo, { command: 'node --test', timeoutMs: 15000 });
        return formatTestRunnerDispatchResult(res, { backendUsed: REQUIRED_ISOLATION_BACKEND });
      },
    };
    const failOut = await runNoCiTestRun(
      {
        repository: 'acme/no-ci-fail',
        sha: 'b'.repeat(40),
        scanId: 'scan_c34_real_02',
        tenantId: 'tenant-acme-01',
        env: { GATETEST_NO_CI_COMPUTE_TIER: 'small' },
      },
      {
        listFiles: async () => listRelativeFiles(failRepo),
        readFile: (rel) => fs.readFileSync(path.join(failRepo, rel), 'utf8'),
        snapshot: async () => ({ sha256: snapshotDigestForDir(failRepo), uri: 's3://gatetest-snapshots/acme/no-ci-fail.tar.zst' }),
        broker: failBroker,
      },
    );
    assert.match(failOut.section, /BLOCKED\. `npm test`: 1\/2 passed, 1 failed\./);

    // 2. Control: repo with .github/workflows/ci.yml is SKIPPED and never dispatches
    let ciDispatched = false;
    const ciOut = await runNoCiTestRun(
      {
        repository: 'acme/has-ci',
        sha: 'c'.repeat(40),
        scanId: 'scan_c34_real_03',
        tenantId: 'tenant-acme-01',
        env: { GATETEST_NO_CI_COMPUTE_TIER: 'small' },
      },
      {
        listFiles: async () => listRelativeFiles(ciRepo),
        readFile: (rel) => fs.readFileSync(path.join(ciRepo, rel), 'utf8'),
        snapshot: async () => ({ sha256: snapshotDigestForDir(ciRepo), uri: 's3://gatetest-snapshots/acme/has-ci.tar.zst' }),
        broker: { async dispatch() { ciDispatched = true; return null; } },
      },
    );
    assert.equal(ciOut.status, 'SKIPPED');
    assert.equal(ciOut.section, '');
    assert.equal(ciDispatched, false);

    // 3. Fail-closed: no microVM broker -> NOT CHECKED, never runs on production host
    const noBrokerOut = await runNoCiTestRun(
      {
        repository: 'acme/no-ci-pass',
        sha: 'a'.repeat(40),
        scanId: 'scan_c34_real_04',
        tenantId: 'tenant-acme-01',
        env: { GATETEST_NO_CI_COMPUTE_TIER: 'small' },
      },
      {
        listFiles: async () => listRelativeFiles(passRepo),
        readFile: (rel) => fs.readFileSync(path.join(passRepo, rel), 'utf8'),
        snapshot: async () => ({ sha256: snapshotDigestForDir(passRepo), uri: 's3://gatetest-snapshots/acme/no-ci-pass.tar.zst' }),
      },
    );
    assert.equal(noBrokerOut.status, 'NOT CHECKED');
    assert.match(noBrokerOut.section, /NOT CHECKED: no microVM broker configured/);
    assert.doesNotMatch(noBrokerOut.section, /PASSED/);

    // 4. Fail-closed: silent downgrade to host or docker is blocked and never rendered as PASSED
    const downgradedDispatch = formatTestRunnerDispatchResult({ runner: 'npm', total: 2, passed: 2, failed: 0, duration: 500, exitCode: 0 }, { backendUsed: 'host' });
    const verifiedDown = verifyMicroVmDispatchResult(downgradedDispatch);
    assert.equal(verifiedDown.ok, false);
    assert.equal(verifiedDown.status, 'BLOCKED');
    assert.equal(verifiedDown.violations[0].code, 'SILENT_ISOLATION_DOWNGRADE');

    const downgradedOut = await runNoCiTestRun(
      {
        repository: 'acme/no-ci-pass',
        sha: 'a'.repeat(40),
        scanId: 'scan_c34_real_05',
        tenantId: 'tenant-acme-01',
        env: { GATETEST_NO_CI_COMPUTE_TIER: 'small' },
      },
      {
        listFiles: async () => listRelativeFiles(passRepo),
        readFile: (rel) => fs.readFileSync(path.join(passRepo, rel), 'utf8'),
        snapshot: async () => ({ sha256: snapshotDigestForDir(passRepo), uri: 's3://gatetest-snapshots/acme/no-ci-pass.tar.zst' }),
        broker: { async dispatch() { return downgradedDispatch; } },
      },
    );
    assert.match(downgradedOut.section, /NOT CHECKED:.*Silent isolation downgrade detected/);
    assert.doesNotMatch(downgradedOut.section, /PASSED/);
  });
});

const pg = startLocalPg();
const pgRequired = process.env.GATETEST_REQUIRE_PG === '1';
const pgSuite = pg.available
  ? describe
  : (name) => describe(name, () => {
    it(`NOT CHECKED when local PostgreSQL is absent (${pg.reason})`, () => {
      if (pgRequired) assert.fail(`GATETEST_REQUIRE_PG=1 but NOT CHECKED: ${pg.reason}`);
      assert.equal(pg.available, false);
    });
  });

pgSuite('[GT-4.6][GT-C.34] Real PostgreSQL 16 proof: usage_events compute metering + FORCE RLS tenant sums', () => {
  const DB_NAME = 'gt_c34_gt46_proof';
  const roleUrl = (role) => pg.urlFor(DB_NAME).replace('//gt@', `//${role}@`);
  let appSql;

  before(async () => {
    const setup = await pg.runScript(`
      CREATE ROLE gatetest_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
      CREATE ROLE gatetest_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
      CREATE DATABASE ${DB_NAME} OWNER gatetest_migrator;
    `);
    assert.equal(setup.code, 0, setup.err);

    const harden = await pg.runScript(`
      REVOKE CREATE ON SCHEMA public FROM PUBLIC;
      ALTER SCHEMA public OWNER TO gatetest_migrator;
      GRANT USAGE, CREATE ON SCHEMA public TO gatetest_migrator;
      GRANT CONNECT ON DATABASE ${DB_NAME} TO gatetest_app;
      GRANT USAGE ON SCHEMA public TO gatetest_app;
      REVOKE CREATE ON SCHEMA public FROM gatetest_app;
    `, ['-d', DB_NAME]);
    assert.equal(harden.code, 0, harden.err);

    const mig = await runMigrations(fromUrl(roleUrl('gatetest_migrator'), PG_ENV), MIGRATIONS_DIR);
    assert.equal(mig.status, 'applied', JSON.stringify(mig));

    const grants = await pg.runScript(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO gatetest_app;
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO gatetest_app;
    `, ['-d', DB_NAME, '-U', 'gatetest_migrator']);
    assert.equal(grants.code, 0, grants.err);

    schemaGate.useAdapterForTests(fromUrl(roleUrl('gatetest_app'), PG_ENV));
    appSql = createSql(roleUrl('gatetest_app'), PG_ENV);
  });

  after(async () => {
    schemaGate.useAdapterForTests(null);
    await closePools();
    pg.stop();
  });

  it('records duration_ms and assigned_size per scan & no-CI test run in usage_events and sums per customer identically under FORCE RLS', async () => {
    const custA = Ledger.accountKeyForEmail('alice@acme-compute.test');
    const custB = Ledger.accountKeyForEmail('bob@other-compute.test');
    assert.ok(custA && custB && custA !== custB);

    // Customer A executes:
    //  1) small scan (12,000 ms, weight 1 => 12 compute units)
    //  2) medium scan (8,500 ms, weight 2 => 17 compute units)
    //  3) no-CI microVM test run on small tier (4,250 ms, weight 1 => 4.25 compute units)
    // Total Customer A: 3 events, duration_ms = 24,750, compute_units = 33.25
    const scanA1 = withScanMeter(
      { accountKey: custA, surface: 'push', repo: 'acme/web', suite: 'quick', scanId: 'scan-a-1', sourceEventId: 'ev-a-1', occurredAt: T0 },
      { startedAtMs: 0, finishedAtMs: 12000, fileCount: 120, totalBytes: 2 * 1024 * 1024 },
    );
    const scanA2 = withScanMeter(
      { accountKey: custA, surface: 'api', repo: 'acme/api', suite: 'full', scanId: 'scan-a-2', sourceEventId: 'ev-a-2', occurredAt: T0 },
      { startedAtMs: 1000, finishedAtMs: 9500, fileCount: 2400, totalBytes: 40 * 1024 * 1024 },
    );
    const noCiA3 = buildNoCiUsageEvent({
      accountKey: custA,
      repository: 'acme/no-ci-lib',
      scanId: 'scan-a-noci-3',
      computeTier: 'small',
      durationMs: 4250,
      failedTests: 0,
      sourceEventId: 'ev-a-3',
      occurredAt: T0,
    });
    assert.equal(noCiA3.ok, true);

    // Customer B executes:
    //  1) large scan (5,000 ms, weight 4 => 20 compute units)
    //  2) medium no-CI microVM test run (3,000 ms, weight 2 => 6 compute units)
    // Total Customer B: 2 events, duration_ms = 8,000, compute_units = 26
    const scanB1 = withScanMeter(
      { accountKey: custB, surface: 'push', repo: 'other/monorepo', suite: 'full', scanId: 'scan-b-1', sourceEventId: 'ev-b-1', occurredAt: T0 },
      { startedAtMs: 0, finishedAtMs: 5000, fileCount: 12000, totalBytes: 250 * 1024 * 1024 },
    );
    const noCiB2 = buildNoCiUsageEvent({
      accountKey: custB,
      repository: 'other/no-ci-worker',
      scanId: 'scan-b-noci-2',
      computeTier: 'medium',
      durationMs: 3000,
      failedTests: 1,
      sourceEventId: 'ev-b-2',
      occurredAt: T0,
    });
    assert.equal(noCiB2.ok, true);

    for (const ev of [scanA1.event, scanA2.event, noCiA3.event, scanB1.event, noCiB2.event]) {
      const inserted = await Ledger.recordUsage(appSql, ev, { requireRls: true });
      assert.equal(inserted.duplicate, false);
      assert.ok(inserted.id > 0);
    }

    // Idempotency control: re-sending an event with the same sourceEventId must NOT double-count.
    const dup = await Ledger.recordUsage(appSql, noCiA3.event, { requireRls: true });
    assert.equal(dup.duplicate, true);
    assert.equal(dup.id, null);

    const window = {
      from: new Date('2026-12-10T00:00:00.000Z'),
      to: new Date('2026-12-10T23:59:59.999Z'),
      requireRls: true,
    };

    // Verify Customer A rows and totals from real PostgreSQL 16 under FORCE RLS.
    const listA = await Ledger.listUsage(appSql, custA, { requireRls: true });
    assert.equal(listA.events.length, 3);
    assert.deepEqual(
      listA.events.map((e) => ({ scanId: e.scanId, suite: e.suite, durationMs: e.durationMs, assignedSize: e.assignedSize, computeUnits: e.computeUnits })).reverse(),
      [
        { scanId: 'scan-a-1', suite: 'quick', durationMs: 12000, assignedSize: 'small', computeUnits: 12 },
        { scanId: 'scan-a-2', suite: 'full', durationMs: 8500, assignedSize: 'medium', computeUnits: 17 },
        { scanId: 'scan-a-noci-3', suite: 'test-run', durationMs: 4250, assignedSize: 'small', computeUnits: 4.25 },
      ],
    );

    const sumA = await Ledger.summarizeUsage(appSql, custA, window);
    const expectedA = [
      { scan_id: 'scan-a-1', tenant_id: custA, assigned_size: 'small', duration_ms: 12000, compute_units: (12000 / 1000) * COMPUTE_SIZE_TIERS.small.unitWeight },
      { scan_id: 'scan-a-2', tenant_id: custA, assigned_size: 'medium', duration_ms: 8500, compute_units: (8500 / 1000) * COMPUTE_SIZE_TIERS.medium.unitWeight },
      { scan_id: 'scan-a-noci-3', tenant_id: custA, assigned_size: 'small', duration_ms: 4250, compute_units: (4250 / 1000) * COMPUTE_SIZE_TIERS.small.unitWeight },
    ];
    const coreRollupA = summarizeTenantComputeUsage(expectedA, { monthlyUnitBudget: 1000 });
    assert.equal(sumA.totals.events, 3);
    assert.equal(sumA.totals.computeMeasuredEvents, 3);
    assert.equal(sumA.totals.computeStatus, 'measured');
    assert.equal(sumA.totals.computeDurationMs, 24750);
    assert.equal(sumA.totals.computeUnits, 33.25);
    assert.equal(sumA.totals.computeDurationMs, coreRollupA.totalDurationMs);
    assert.equal(sumA.totals.computeUnits, coreRollupA.totalComputeUnits);

    // Verify Customer B totals are completely isolated from Customer A under FORCE RLS.
    const listB = await Ledger.listUsage(appSql, custB, { requireRls: true });
    assert.equal(listB.events.length, 2);
    assert.ok(listB.events.every((e) => e.scanId.startsWith('scan-b-')));
    const sumB = await Ledger.summarizeUsage(appSql, custB, window);
    assert.equal(sumB.totals.events, 2);
    assert.equal(sumB.totals.computeMeasuredEvents, 2);
    assert.equal(sumB.totals.computeStatus, 'measured');
    assert.equal(sumB.totals.computeDurationMs, 8000);
    assert.equal(sumB.totals.computeUnits, 26);

    // Honest partial-metering control: an unmetered scan writes NULL (never fake 0) and marks status 'partial'.
    await Ledger.recordUsage(appSql, {
      accountKey: custB,
      surface: 'cli',
      suite: 'quick',
      scanId: 'scan-b-unmetered',
      sourceEventId: 'ev-b-unmetered',
      occurredAt: T0,
    }, { requireRls: true });
    const listBAfter = await Ledger.listUsage(appSql, custB, { requireRls: true });
    const unmeteredRow = listBAfter.events.find((e) => e.scanId === 'scan-b-unmetered');
    assert.equal(unmeteredRow.durationMs, null);
    assert.equal(unmeteredRow.assignedSize, null);
    assert.equal(unmeteredRow.computeUnits, null);

    const sumBAfter = await Ledger.summarizeUsage(appSql, custB, window);
    assert.equal(sumBAfter.totals.events, 3);
    assert.equal(sumBAfter.totals.computeMeasuredEvents, 2);
    assert.equal(sumBAfter.totals.computeStatus, 'partial');
    assert.equal(sumBAfter.totals.computeDurationMs, 8000);
    assert.equal(sumBAfter.totals.computeUnits, 26);
  });
});

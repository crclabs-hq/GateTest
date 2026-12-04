'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  STATUS,
  verifyStage1aPreCutover,
  verifyDnsFlipSplitBrainGuard,
  verifyStage1aRollbackPlan,
  auditStage1aRunbookDoc,
} = require('../src/core/stage1a-cutover-guard');

const VALID_SHA = '598449890abcdef1234567890abcdef123456789';

function makeCleanPreCutover() {
  return {
    gatewayHealthy: true,
    targetSha: VALID_SHA,
    deployedSha: VALID_SHA,
    deployVerified: true,
    workerReachable: true,
    workerIsolated: true,
    dbParityVerified: true,
    dbBackupVerified: true,
    oldHostDrainPlanRecorded: true,
  };
}

function makeCleanRollbackPlan() {
  return {
    lastKnownGoodSha: VALID_SHA,
    dnsTtlSeconds: 60,
    oldHostReenableSteps: [
      'systemctl enable --now gatetest-tick.timer',
      'systemctl enable --now gatetest-pull-deploy.timer',
    ],
    dbCompatibilityWindowDays: 7,
    dbBackwardCompatible: true,
  };
}

const COMPLETE_RUNBOOK = [
  '# ADR-001 Stage-1a Cutover Runbook',
  '## 1. Gateway install: Install the Tallrig gateway and systemd proxy units on the dedicated host.',
  '## 2. Host deploy: Run deploy-on-box.sh and verify the deployed commit SHA via systemd status.',
  '## 3. Worker tier: Enable gatetest-queue-drain.service on the worker tier pulling scan_queue jobs.',
  '## 4. Cutover rule at DNS flip: Stop and disable gatetest-tick.timer and gatetest-pull-deploy.timer on the old host before DNS flip.',
].join('\n');

describe('[GT-3.5] Stage-1a pre-cutover verifier', () => {
  it('NEGATIVE CONTROL: clean pre-cutover state passes with zero violations', () => {
    const res = verifyStage1aPreCutover(makeCleanPreCutover());
    assert.equal(res.status, STATUS.PASSED);
    assert.deepEqual(res.violations, []);
  });

  it('POSITIVE CONTROL: unhealthy gateway, SHA mismatch, or unisolated worker blocks', () => {
    const res = verifyStage1aPreCutover({
      ...makeCleanPreCutover(),
      gatewayHealthy: false,
      deployedSha: 'deadbeef1234567',
      workerIsolated: false,
    });
    assert.equal(res.status, STATUS.BLOCKED);
    const codes = res.violations.map((v) => v.code);
    assert.ok(codes.includes('GATEWAY_UNHEALTHY'));
    assert.ok(codes.includes('DEPLOY_SHA_MISMATCH'));
    assert.ok(codes.includes('WORKER_NOT_ISOLATED'));
  });

  it('HONESTY CONTROL: missing or unobserved pre-cutover invariants return NOT CHECKED', () => {
    const partial = makeCleanPreCutover();
    delete partial.dbBackupVerified;
    delete partial.oldHostDrainPlanRecorded;
    const res = verifyStage1aPreCutover(partial);
    assert.equal(res.status, STATUS.NOT_CHECKED);
    const codes = res.violations.map((v) => v.code);
    assert.ok(codes.includes('DB_BACKUP_NOT_CHECKED'));
    assert.ok(codes.includes('OLD_HOST_DRAIN_PLAN_NOT_CHECKED'));
    assert.equal(verifyStage1aPreCutover(null).status, STATUS.NOT_CHECKED);
  });
});

describe('[GT-3.5] DNS-flip split-brain guard', () => {
  it('NEGATIVE CONTROL: stopped old-host tick and pull-deploy timers before DNS flip pass', () => {
    const res = verifyDnsFlipSplitBrainGuard({
      newHostLive: true,
      dnsFlipped: true,
      oldHostTimers: {
        'gatetest-tick.timer': 'inactive',
        'gatetest-pull-deploy.timer': { active: false, enabled: false },
      },
      oldHostStoppedAt: '2026-12-04T12:00:00Z',
      dnsFlippedAt: '2026-12-04T12:00:05Z',
    });
    assert.equal(res.status, STATUS.PASSED);
    assert.deepEqual(res.violations, []);
  });

  it('POSITIVE CONTROL: active old-host tick or pull-deploy timer during live DNS flip blocks', () => {
    const tickActive = verifyDnsFlipSplitBrainGuard({
      newHostLive: true,
      oldHostTimers: { tick: 'active', pullDeploy: 'disabled' },
    });
    assert.equal(tickActive.status, STATUS.BLOCKED);
    assert.ok(tickActive.violations.some((v) => v.code === 'SPLIT_BRAIN_OLD_TICK_ACTIVE'));

    const deployActive = verifyDnsFlipSplitBrainGuard({
      dnsFlipped: true,
      oldHostTimers: { tick: 'stopped', pullDeploy: { active: true, enabled: true } },
    });
    assert.equal(deployActive.status, STATUS.BLOCKED);
    assert.ok(deployActive.violations.some((v) => v.code === 'SPLIT_BRAIN_OLD_DEPLOY_ACTIVE'));

    const stoppedLate = verifyDnsFlipSplitBrainGuard({
      newHostLive: true,
      oldHostTimers: { tick: 'inactive', pullDeploy: 'inactive' },
      oldHostStoppedAt: '2026-12-04T12:01:00Z',
      dnsFlippedAt: '2026-12-04T12:00:00Z',
    });
    assert.equal(stoppedLate.status, STATUS.BLOCKED);
    assert.ok(stoppedLate.violations.some((v) => v.code === 'SPLIT_BRAIN_STOPPED_AFTER_DNS_FLIP'));
  });

  it('HONESTY CONTROL: unobserved old-host timer states return NOT CHECKED', () => {
    const res = verifyDnsFlipSplitBrainGuard({ newHostLive: true, oldHostTimers: { tick: 'inactive' } });
    assert.equal(res.status, STATUS.NOT_CHECKED);
    assert.ok(res.violations.some((v) => v.code === 'OLD_PULL_DEPLOY_TIMER_NOT_CHECKED'));

    const unknownBoth = verifyDnsFlipSplitBrainGuard({ newHostLive: true, oldHostTimers: { tick: 'unknown', pullDeploy: null } });
    assert.equal(unknownBoth.status, STATUS.NOT_CHECKED);
    assert.equal(unknownBoth.violations.length, 2);
  });
});

describe('[GT-3.5] Stage-1a rollback plan verifier', () => {
  it('NEGATIVE CONTROL: valid rollback plan with TTL <= 300s passes', () => {
    const res = verifyStage1aRollbackPlan(makeCleanRollbackPlan());
    assert.equal(res.status, STATUS.PASSED);
    assert.deepEqual(res.violations, []);
  });

  it('POSITIVE CONTROL: high DNS TTL (> 300s) or missing rollback SHA blocks', () => {
    const highTtl = verifyStage1aRollbackPlan({ ...makeCleanRollbackPlan(), dnsTtlSeconds: 600 });
    assert.equal(highTtl.status, STATUS.BLOCKED);
    assert.ok(highTtl.violations.some((v) => v.code === 'ROLLBACK_DNS_TTL_TOO_HIGH'));

    const missingSha = verifyStage1aRollbackPlan({ ...makeCleanRollbackPlan(), lastKnownGoodSha: '' });
    assert.equal(missingSha.status, STATUS.BLOCKED);
    assert.ok(missingSha.violations.some((v) => v.code === 'ROLLBACK_SHA_MISSING'));

    const shortWindow = verifyStage1aRollbackPlan({
      ...makeCleanRollbackPlan(),
      dbCompatibilityWindowDays: 2,
      oldHostReenableSteps: ['systemctl enable --now gatetest-tick.timer'],
    });
    assert.equal(shortWindow.status, STATUS.BLOCKED);
    const codes = shortWindow.violations.map((v) => v.code);
    assert.ok(codes.includes('ROLLBACK_DB_COMPAT_WINDOW_TOO_SHORT'));
    assert.ok(codes.includes('ROLLBACK_REENABLE_STEPS_INCOMPLETE'));
  });
});

describe('[GT-3.5] Stage-1a runbook auditor & ADR-001 real doc check', () => {
  it('NEGATIVE + POSITIVE CONTROL: complete runbook passes while missing cutover rule blocks', () => {
    const clean = auditStage1aRunbookDoc(COMPLETE_RUNBOOK);
    assert.equal(clean.status, STATUS.PASSED);
    assert.deepEqual(clean.sections, { gateway: true, deploy: true, workerTier: true, dnsFlipStopRule: true });

    const missingCutover = auditStage1aRunbookDoc(COMPLETE_RUNBOOK.split('## 4.')[0]);
    assert.equal(missingCutover.status, STATUS.BLOCKED);
    assert.ok(missingCutover.violations.some((v) => v.code === 'RUNBOOK_MISSING_CUTOVER_STOP_RULE'));
    assert.equal(auditStage1aRunbookDoc(undefined).status, STATUS.NOT_CHECKED);
  });

  it('REAL DOC CHECK: docs/plans/ADR-001-production-architecture.md exists, parses cleanly, and covers stage-1a', () => {
    const adrPath = path.resolve(__dirname, '..', 'docs', 'plans', 'ADR-001-production-architecture.md');
    assert.equal(fs.existsSync(adrPath), true, 'ADR-001 design doc must exist');
    const content = fs.readFileSync(adrPath, 'utf8');
    assert.ok(content.includes('# ADR-001'), 'ADR-001 heading must be present');
    const audit = auditStage1aRunbookDoc(content);
    assert.equal(audit.status, STATUS.PASSED, `ADR-001 should cover stage-1a core sections: ${JSON.stringify(audit.violations)}`);
  });
});

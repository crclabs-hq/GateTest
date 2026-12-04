'use strict';
/**
 * Control-pair tests for GT-F.119 (ADR-012 Continuous Estate Scanning):
 * registry validation, constant-time CRON_SECRET verification, and
 * deterministic nightly estate sweep planning with Stage B owner routing.
 */

const { describe, it } = require('node:test');
const assert = require('assert/strict');
const {
  validateEstateRegistry,
  verifyCronSweepAuth,
  planNightlyEstateSweep,
} = require('../src/core/estate-nightly-sweep');
const { estateRepos } = require('../website/app/lib/estate-repos');

function makeEntry(overrides = {}) {
  return {
    repo: 'ccantynz/gatetest',
    host: 'merjax',
    ownerEmail: 'ops@gatetest.example',
    ownerHandle: '@ccantynz',
    enabled: true,
    suite: 'deterministic',
    maxDurationSec: 300,
    ...overrides,
  };
}

describe('GT-F.119 validateEstateRegistry', () => {
  it('POSITIVE: validates canonical multi-host entries and separates disabled repos', () => {
    const registry = [
      makeEntry({ repo: 'ccantynz/gatetest', host: 'merjax', suite: 'quick' }),
      makeEntry({ repo: 'ccantynz/tallrig', host: 'gluecron', suite: 'deterministic', ownerEmail: '' }),
      makeEntry({ repo: 'ccantynz/paused', host: 'github', suite: 'standard', enabled: false, ownerHandle: '' }),
    ];
    const out = validateEstateRegistry(registry);
    assert.equal(out.status, 'PASSED');
    assert.deepEqual(out.violations, []);
    assert.equal(out.validRepos.length, 2);
    assert.equal(out.disabledRepos.length, 1);
    assert.equal(out.disabledRepos[0].repo, 'ccantynz/paused');
  });

  it('POSITIVE: committed estate-repos.json passes when enriched with suite and owner route', () => {
    const committed = estateRepos().map((e) => ({
      repo: e.repo,
      host: e.host,
      ownerHandle: '@ccantynz',
      enabled: true,
      suite: 'deterministic',
    }));
    const out = validateEstateRegistry(committed);
    assert.equal(out.status, 'PASSED');
    assert.equal(out.validRepos.length, committed.length);
  });

  it('NOT CHECKED: returns NOT CHECKED for missing, non-array, or empty registry', () => {
    for (const bad of [undefined, null, {}, []]) {
      const out = validateEstateRegistry(bad);
      assert.equal(out.status, 'NOT CHECKED');
      assert.deepEqual(out.validRepos, []);
      assert.ok(out.violations.length >= 1);
    }
  });

  it('NEGATIVE: blocks malformed repo, duplicate repo, bad host, bad suite, missing owner, bad duration, IPv4', () => {
    const out = validateEstateRegistry([
      makeEntry({ repo: 'not-owner-repo' }),
      makeEntry({ repo: 'ccantynz/alpha' }),
      makeEntry({ repo: 'CCANTYNZ/ALPHA' }),
      makeEntry({ repo: 'ccantynz/bad-host', host: 'gitlab' }),
      makeEntry({ repo: 'ccantynz/bad-suite', suite: 'imaginary' }),
      makeEntry({ repo: 'ccantynz/no-owner', ownerEmail: '', ownerHandle: '' }),
      makeEntry({ repo: 'ccantynz/bad-email', ownerEmail: 'not-an-email', ownerHandle: 'bad handle!' }),
      makeEntry({ repo: 'ccantynz/bad-dur', maxDurationSec: 0, enabled: 'yes' }),
      makeEntry({ repo: 'ccantynz/has-ip', ownerHandle: '10.0.0.1' }),
    ]);
    assert.equal(out.status, 'BLOCKED');
    const codes = new Set(out.violations.map((v) => v.code));
    for (const code of [
      'invalid_repo', 'duplicate_repo', 'invalid_host', 'invalid_suite',
      'missing_owner_route', 'invalid_owner_email', 'invalid_owner_handle',
      'invalid_max_duration', 'invalid_enabled', 'ip_address_forbidden',
    ]) {
      assert.ok(codes.has(code), `expected violation code ${code}`);
    }
  });
});

describe('GT-F.119 verifyCronSweepAuth', () => {
  it('POSITIVE: authorizes exact matching CRON_SECRET', () => {
    const secret = 'cron-sweep-secret-value-2026';
    const res = verifyCronSweepAuth({ providedSecret: secret, expectedSecret: secret });
    assert.deepEqual(res, { authorized: true, status: 'PASSED', reason: null });
  });

  it('NOT CHECKED: fails closed when expectedSecret is unconfigured', () => {
    for (const expectedSecret of [undefined, null, '', '   ']) {
      const res = verifyCronSweepAuth({ providedSecret: 'any', expectedSecret });
      assert.equal(res.authorized, false);
      assert.equal(res.status, 'NOT CHECKED');
    }
    assert.equal(verifyCronSweepAuth().status, 'NOT CHECKED');
  });

  it('NEGATIVE: blocks wrong-length, same-length wrong, and missing providedSecret without leaking secrets', () => {
    const expectedSecret = 'expected-secret-32-chars-minimum';
    for (const providedSecret of [undefined, null, '', '   ', 'short', 'wrong-secret-32-chars-minimum-xx']) {
      const res = verifyCronSweepAuth({ providedSecret, expectedSecret });
      assert.equal(res.authorized, false);
      assert.equal(res.status, 'BLOCKED');
      assert.ok(!res.reason.includes(expectedSecret));
    }
  });
});

describe('GT-F.119 planNightlyEstateSweep', () => {
  const DAY1 = new Date('2026-12-04T03:30:00Z');
  const DAY2 = new Date('2026-12-05T03:30:00Z');
  const sampleRegistry = [
    makeEntry({ repo: 'ccantynz/voxlen', ownerHandle: '@voxlen-ops', ownerEmail: 'vox@example.com' }),
    makeEntry({ repo: 'ccantynz/tallrig', ownerHandle: '@tallrig-ops', ownerEmail: 'tal@example.com' }),
    makeEntry({ repo: 'ccantynz/gatetest', ownerHandle: '@gt-ops', ownerEmail: 'gt@example.com' }),
    makeEntry({ repo: 'ccantynz/davenroe', ownerHandle: '@dav-ops', ownerEmail: 'dav@example.com' }),
    makeEntry({ repo: 'ccantynz/disabled-repo', enabled: false }),
  ];

  it('POSITIVE: plans deterministically, attaches Stage B routes, skips active queued, and enforces cap', () => {
    const plan = planNightlyEstateSweep({
      registry: sampleRegistry,
      activeQueuedRepos: ['CCANTYNZ/GATETEST'],
      now: DAY1,
      maxEnqueuePerRun: 2,
    });
    assert.equal(plan.status, 'PASSED');
    assert.equal(plan.day, '2026-12-04');
    assert.deepEqual(plan.toEnqueue.map((s) => s.repo), ['ccantynz/davenroe', 'ccantynz/tallrig']);
    assert.equal(plan.toEnqueue[0].dedupeKey, 'estate:ccantynz/davenroe:2026-12-04');
    assert.equal(plan.toEnqueue[0].ownerHandle, '@dav-ops');
    assert.equal(plan.toEnqueue[0].ownerEmail, 'dav@example.com');
    assert.equal(plan.toEnqueue[0].source, 'estate');
    assert.deepEqual(plan.skippedAlreadyQueued, ['ccantynz/gatetest']);
    assert.deepEqual(plan.deferredByCap, ['ccantynz/voxlen']);
    assert.equal(plan.ownerRoutes['ccantynz/disabled-repo'], undefined);
    assert.deepEqual(plan.ownerRoutes['ccantynz/voxlen'], {
      ownerHandle: '@voxlen-ops',
      ownerEmail: 'vox@example.com',
      host: 'merjax',
    });
  });

  it('POSITIVE: output is order-independent and rotates dedupeKey on next UTC day', () => {
    const forward = planNightlyEstateSweep({ registry: sampleRegistry, now: DAY1, maxEnqueuePerRun: 20 });
    const reversed = planNightlyEstateSweep({ registry: [...sampleRegistry].reverse(), now: DAY1, maxEnqueuePerRun: 20 });
    assert.deepEqual(forward, reversed);
    const nextDay = planNightlyEstateSweep({ registry: sampleRegistry, now: DAY2, maxEnqueuePerRun: 20 });
    assert.equal(nextDay.toEnqueue[0].dedupeKey, 'estate:ccantynz/davenroe:2026-12-05');
  });

  it('POSITIVE CONTROL: all enabled repos already queued yields PASSED with zero toEnqueue', () => {
    const plan = planNightlyEstateSweep({
      registry: [makeEntry({ repo: 'ccantynz/gatetest' })],
      activeQueuedRepos: new Set(['ccantynz/gatetest']),
      now: DAY1,
    });
    assert.equal(plan.status, 'PASSED');
    assert.deepEqual(plan.toEnqueue, []);
    assert.deepEqual(plan.skippedAlreadyQueued, ['ccantynz/gatetest']);
  });

  it('NEGATIVE / NOT CHECKED: fails closed on invalid registry, all-disabled, bad now, bad cap, or bad activeQueue', () => {
    assert.equal(planNightlyEstateSweep({ registry: [makeEntry({ host: 'gitlab' })], now: DAY1 }).status, 'BLOCKED');
    assert.equal(planNightlyEstateSweep({ registry: [makeEntry({ enabled: false })], now: DAY1 }).status, 'NOT CHECKED');
    assert.equal(planNightlyEstateSweep({ registry: sampleRegistry, now: 'not-a-date' }).status, 'NOT CHECKED');
    assert.equal(planNightlyEstateSweep({ registry: sampleRegistry, now: DAY1, maxEnqueuePerRun: 0 }).status, 'BLOCKED');
    assert.equal(planNightlyEstateSweep({ registry: sampleRegistry, now: DAY1, activeQueuedRepos: 42 }).status, 'BLOCKED');
  });
});

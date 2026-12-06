'use strict';

// GT-S.16 telemetry-poisoning guards control-pair tests (Doctrine 16).
// Proves:
//   1. Single-org / sub-floor poisoning (1,000 silences from 1 org) demotes nothing.
//   2. Legitimate multi-org signal (100 silences across >=5 orgs) demotes non-protected rules.
//   3. Protected families (secrets, supply-chain, injection) never demote below 'warning'.
//   4. Demote-only invariant: 0% silence telemetry never promotes advisory/warning to error.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  applyDemotion,
  evaluateTelemetryDemotion,
  getProtectedSecurityFamily,
  isProtectedSecurityFamily,
  MIN_DISTINCT_ORGS,
  PROTECTED_DEMOTION_FAMILIES,
} = require('../src/core/rule-demotion');
const { PROTECTED_FAMILIES } = require('../src/core/rule-standing');
const { MIN_DISTINCT_ORGS: NOISE_MIN_DISTINCT_ORGS } = require('../website/app/lib/rule-noise');

describe('GT-S.16 canonical definitions (Doctrine 4 single source of truth)', () => {
  it('exports MIN_DISTINCT_ORGS matching rule-noise and PROTECTED_DEMOTION_FAMILIES matching rule-standing', () => {
    assert.equal(MIN_DISTINCT_ORGS, 5);
    assert.equal(MIN_DISTINCT_ORGS, NOISE_MIN_DISTINCT_ORGS);
    assert.deepEqual([...PROTECTED_DEMOTION_FAMILIES], Object.keys(PROTECTED_FAMILIES));
    assert.deepEqual([...PROTECTED_DEMOTION_FAMILIES], ['secrets', 'supply-chain', 'injection']);
  });
});

describe('Control 1 — single-org poisoning attack MUST NOT demote', () => {
  it('1,000 silences (99% silenced rate) from 1 org demotes nothing in evaluateTelemetryDemotion', () => {
    const decision = evaluateTelemetryDemotion({
      ruleId: 'code-quality:complexity',
      currentSeverity: 'error',
      targetSeverity: 'warning',
      silences: 1000,
      sampleSize: 1010,
      silencedRate: 0.99,
      distinctOrgs: 1,
    });
    assert.equal(decision.allowed, false);
    assert.equal(decision.demoted, false);
    assert.equal(decision.severity, 'error');
    assert.equal(decision.reason, 'org_floor_unmet');
    assert.equal(decision.distinctOrgs, 1);
    assert.equal(decision.minDistinctOrgs, MIN_DISTINCT_ORGS);
  });

  it('1,000 silences from 1 org demotes nothing in applyDemotion across all org provenance fields', () => {
    const poisonedVariants = [
      { from: 'error', to: 'warning', silences: 1000, silencedRate: 0.99, sampleSize: 1010, distinctOrgs: 1 },
      { from: 'error', to: 'warning', silences: 1000, silencedRate: 0.99, sampleSize: 1010, orgCount: 1 },
      { from: 'error', to: 'warning', silences: 1000, silencedRate: 0.99, sampleSize: 1010, orgs: 1 },
      { from: 'error', to: 'warning', silences: 1000, silencedRate: 0.99, sampleSize: 1010, orgs: ['org-a', 'org-a', 'org-a', 'org-a', 'org-a'] },
      { from: 'error', to: 'warning', silences: 1000, silencedRate: 0.99, sampleSize: 1010, orgIds: ['org-a', 'org-b', 'org-c', 'org-d'] },
      { from: 'error', to: 'warning', silences: 1000, silencedRate: 0.99, sampleSize: 1010 },
      { from: 'error', to: 'warning', silencedRate: 0.99, sampleSize: 1010, distinctOrgs: 0 },
    ];
    for (const entry of poisonedVariants) {
      const applied = applyDemotion('code-quality:complexity', 'error', {
        demotions: { 'code-quality:complexity': entry },
      });
      assert.equal(applied.severity, 'error', `must refuse poisoned entry: ${JSON.stringify(entry)}`);
      assert.equal(applied.demotion, null);
      assert.equal(applied.reason, 'org_floor_unmet');
    }
  });

  it('duplicate org IDs and missing orgs fail closed in evaluateTelemetryDemotion', () => {
    const dup = evaluateTelemetryDemotion({
      ruleId: 'code-quality:complexity',
      silences: 1000,
      orgIds: Array.from({ length: 20 }, () => 'same-attacker-org'),
    });
    assert.equal(dup.allowed, false);
    assert.equal(dup.severity, 'error');
    assert.equal(dup.reason, 'org_floor_unmet');
    assert.equal(dup.distinctOrgs, 1);

    const missing = evaluateTelemetryDemotion({
      ruleId: 'code-quality:complexity',
      silences: 1000,
      silencedRate: 0.99,
      sampleSize: 1010,
    });
    assert.equal(missing.allowed, false);
    assert.equal(missing.severity, 'error');
    assert.equal(missing.reason, 'org_floor_unmet');
    assert.equal(missing.distinctOrgs, 0);
  });
});

describe('Control 2 — legitimate multi-org signal MUST demote non-protected rule', () => {
  it('100 silences across 5 distinct orgs demotes code-quality:complexity error -> warning', () => {
    const decision = evaluateTelemetryDemotion({
      ruleId: 'code-quality:complexity',
      currentSeverity: 'error',
      targetSeverity: 'warning',
      silences: 100,
      sampleSize: 125,
      silencedRate: 0.8,
      distinctOrgs: MIN_DISTINCT_ORGS,
    });
    assert.equal(decision.allowed, true);
    assert.equal(decision.demoted, true);
    assert.equal(decision.clamped, false);
    assert.equal(decision.severity, 'warning');
    assert.equal(decision.from, 'error');
    assert.equal(decision.to, 'warning');
    assert.equal(decision.reason, 'demoted');
    assert.equal(decision.protectedFamily, null);
    assert.equal(decision.distinctOrgs, MIN_DISTINCT_ORGS);
  });

  it('applyDemotion demotes when >=5 distinct orgs are provided as count or unique org list', () => {
    const fiveOrgs = ['org-1', 'org-2', 'org-3', 'org-4', 'org-5'];
    for (const orgField of [{ distinctOrgs: 5 }, { orgs: 6 }, { orgCount: 5 }, { orgIds: fiveOrgs }]) {
      const applied = applyDemotion('code-quality:complexity', 'error', {
        demotions: {
          'code-quality:complexity': {
            from: 'error',
            to: 'warning',
            silences: 100,
            silencedRate: 0.8,
            sampleSize: 125,
            ...orgField,
          },
        },
      });
      assert.equal(applied.severity, 'warning', `should demote with ${JSON.stringify(orgField)}`);
      assert.ok(applied.demotion);
      assert.equal(applied.demotion.from, 'error');
      assert.equal(applied.demotion.to, 'warning');
      assert.ok(applied.demotion.distinctOrgs >= MIN_DISTINCT_ORGS);
    }
  });

  it('negative control for Control 3: non-protected rule CAN demote warning -> info with multi-org signal', () => {
    const decision = evaluateTelemetryDemotion({
      ruleId: 'code-quality:complexity',
      currentSeverity: 'warning',
      targetSeverity: 'info',
      silences: 1000,
      sampleSize: 1010,
      distinctOrgs: 20,
    });
    assert.equal(decision.allowed, true);
    assert.equal(decision.demoted, true);
    assert.equal(decision.severity, 'info');
    assert.equal(decision.reason, 'demoted');
  });
});

describe('Control 3 — protected security families NEVER demote below warning', () => {
  it('classifies canonical protected prefixes accurately and keeps non-protected rules quiet', () => {
    const protectedCases = [
      ['secrets:aws-access-key', 'secrets'],
      ['secretRotation:stale-token', 'secrets'],
      ['security:hardcoded-key', 'secrets'],
      ['supply-chain:install-script', 'supply-chain'],
      ['supplyChain:typosquat', 'supply-chain'],
      ['dependencies:wildcard:npm', 'supply-chain'],
      ['sbom:unpinned', 'supply-chain'],
      ['cveFeed:critical', 'supply-chain'],
      ['injection:delimiter', 'injection'],
      ['sqlInjection:raw-query', 'injection'],
      ['xss:reflected', 'injection'],
      ['ssrf:tainted-url', 'injection'],
      ['authBypass:missing-check', 'injection'],
      ['commandInjection:spawn', 'injection'],
      ['crossFileTaint:sqli', 'injection'],
    ];
    for (const [ruleId, expectedFamily] of protectedCases) {
      assert.equal(isProtectedSecurityFamily(ruleId), true, `${ruleId} must be protected`);
      assert.equal(getProtectedSecurityFamily(ruleId), expectedFamily, `${ruleId} -> ${expectedFamily}`);
    }

    const unprotectedCases = [
      'code-quality:complexity',
      'seo:title',
      'sql:drop-table',
      'lint:unused-var',
      'performance:bundle-size',
    ];
    for (const ruleId of unprotectedCases) {
      assert.equal(isProtectedSecurityFamily(ruleId), false, `${ruleId} must not be protected`);
      assert.equal(getProtectedSecurityFamily(ruleId), null);
    }
  });

  it('1,000 silences across 20 orgs never demotes secrets, supply-chain, or injection below warning', () => {
    const rules = [
      ['secrets:aws-access-key', 'secrets'],
      ['supply-chain:install-script', 'supply-chain'],
      ['dependencies:install-script', 'supply-chain'],
      ['injection:sql-concat', 'injection'],
      ['sqlInjection:raw-query', 'injection'],
      ['xss:reflected', 'injection'],
      ['ssrf:tainted-url', 'injection'],
      ['authBypass:missing-check', 'injection'],
      ['commandInjection:spawn', 'injection'],
    ];
    const subWarningTargets = ['info', 'not_checked', 'off', 'disabled'];

    for (const [ruleId, family] of rules) {
      for (const targetSeverity of subWarningTargets) {
        const fromError = evaluateTelemetryDemotion({
          ruleId,
          currentSeverity: 'error',
          targetSeverity,
          silences: 1000,
          sampleSize: 1010,
          distinctOrgs: 20,
        });
        assert.equal(fromError.severity, 'warning', `${ruleId} error->${targetSeverity} must clamp at warning`);
        assert.equal(fromError.clamped, true);
        assert.equal(fromError.protectedFamily, family);
        assert.equal(fromError.reason, 'protected_family_floor');

        const fromWarning = evaluateTelemetryDemotion({
          ruleId,
          currentSeverity: 'warning',
          targetSeverity,
          silences: 1000,
          sampleSize: 1010,
          distinctOrgs: 20,
        });
        assert.equal(fromWarning.allowed, false, `${ruleId} warning->${targetSeverity} must be refused`);
        assert.equal(fromWarning.demoted, false);
        assert.equal(fromWarning.severity, 'warning');
        assert.equal(fromWarning.protectedFamily, family);
        assert.equal(fromWarning.reason, 'protected_family_floor');

        const applied = applyDemotion(ruleId, 'error', {
          demotions: { [ruleId]: { from: 'error', to: targetSeverity, silences: 1000, distinctOrgs: 20 } },
        });
        assert.equal(applied.severity, 'error');
        assert.equal(applied.demotion, null);
        assert.equal(applied.reason, 'protected_family_floor');
      }
    }
  });
});

describe('Control 4 — demote-only invariant: telemetry NEVER promotes', () => {
  it('0% silence rate across 20 orgs never promotes advisory/warning/info to blocking/error', () => {
    const promotionPairs = [
      ['warning', 'error'],
      ['advisory', 'blocking'],
      ['info', 'warning'],
      ['info', 'error'],
      ['not_checked', 'warning'],
    ];
    for (const [currentSeverity, targetSeverity] of promotionPairs) {
      const decision = evaluateTelemetryDemotion({
        ruleId: 'code-quality:complexity',
        currentSeverity,
        targetSeverity,
        silences: 0,
        fired: 500,
        sampleSize: 500,
        silencedRate: 0,
        distinctOrgs: 20,
      });
      assert.equal(decision.allowed, false);
      assert.equal(decision.demoted, false);
      assert.equal(decision.reason, 'promotion_forbidden');
      assert.notEqual(decision.severity, 'error');
    }

    // Even without targeting 'error', 0% silence rate on warning leaves it warning (never promotes)
    const cleanWarning = evaluateTelemetryDemotion({
      ruleId: 'code-quality:complexity',
      currentSeverity: 'warning',
      silences: 0,
      fired: 500,
      silencedRate: 0,
      distinctOrgs: 20,
    });
    assert.equal(cleanWarning.allowed, false);
    assert.equal(cleanWarning.demoted, false);
    assert.equal(cleanWarning.severity, 'warning');
    assert.equal(cleanWarning.reason, 'silenced_rate_below_threshold');

    // applyDemotion also refuses promotion entries
    const promoted = applyDemotion('code-quality:complexity', 'warning', {
      demotions: {
        'code-quality:complexity': {
          from: 'warning',
          to: 'error',
          silences: 0,
          silencedRate: 0,
          sampleSize: 500,
          distinctOrgs: 20,
        },
      },
    });
    assert.equal(promoted.severity, 'warning');
    assert.equal(promoted.demotion, null);
    assert.equal(promoted.reason, 'promotion_forbidden');
  });
});

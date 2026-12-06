'use strict';
// GT-F.128 control pairs: per-rule acted-on rate (research B2), telemetry class-id
// privacy for fixed/dismissed counts, /noise publication, and per-repo dismissal mutes.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  DEFAULT_MUTE_THRESHOLD,
  buildActedOnByRule,
  computeActedOnRate,
  evaluateRepoRuleMutes,
  applyRepoRuleMutes,
} = require('../src/core/acted-on-rate');
const scanTelemetry = require('../src/core/scan-telemetry');
const noiseModel = require('../src/core/noise-model');
const { aggregateRuleNoise, noisePublication } = require('../website/app/lib/rule-noise');
const { sanitizeRecord } = require('../website/app/lib/scan-telemetry-sanitize');
const { makeTempDir } = require('./helpers/tmp-dir');

describe('GT-F.128 Control Pair 1 — acted-on rate math & /noise publication', () => {
  it('computes fixed / (fixed + dismissed) when outcomes exist and NOT CHECKED when 0+0', () => {
    assert.deepEqual(computeActedOnRate({ fixed: 8, dismissed: 2 }), {
      fixed: 8, dismissed: 2, totalActed: 10, actedOnRate: 0.8, status: 'CHECKED',
    });
    assert.deepEqual(computeActedOnRate({ fixed: 0, dismissed: 0 }), {
      fixed: 0, dismissed: 0, totalActed: 0, actedOnRate: null, status: 'NOT CHECKED',
    });
    assert.equal(computeActedOnRate({ fixed: -3, dismissed: 0 }).actedOnRate, null);
  });

  it('rule-noise publishes actedOnRate beside silencedRate and /noise renders the Acted-on column', () => {
    const rows = [
      { ts: '2026-12-01T00:00:00Z', rules: [{ id: 'a11y:img-alt', fired: 6, silenced: 4, fixed: 8, dismissed: 2 }] },
      { ts: '2026-12-02T00:00:00Z', rules: [{ id: 'seo:title', fired: 5, silenced: 0 }] },
    ];
    const agg = aggregateRuleNoise(rows, { minScans: 1 });
    const imgAlt = agg.rules.find((r) => r.id === 'a11y:img-alt');
    const title = agg.rules.find((r) => r.id === 'seo:title');
    assert.equal(imgAlt.silencedRate, 0.4);
    assert.equal(imgAlt.actedOnRate, 0.8);
    assert.equal(imgAlt.fixed, 8);
    assert.equal(imgAlt.dismissed, 2);
    assert.equal(title.actedOnRate, null, 'control: 0 outcomes stays null (not checked)');

    const pub = Object.fromEntries(noisePublication(agg).map((r) => [r.id, r]));
    assert.equal(pub['a11y:img-alt'].actedOnRate, 0.8);
    assert.equal(pub['seo:title'].actedOnRate, null);

    const page = fs.readFileSync(path.join(__dirname, '..', 'website/app/noise/page.tsx'), 'utf-8');
    assert.match(page, /Acted-on/);
    assert.match(page, /actedOnRate === null/);
    assert.match(page, /not checked/);
  });
});

describe('GT-F.128 Control Pair 2 — telemetry carries fixed/dismissed for class rule ids only (zero PII)', () => {
  it('buildActedOnByRule & scan-telemetry keep classRuleIds and drop unknown/PII strings', () => {
    const prev = [
      { name: 'dependencies:wildcard:npm:acme-billing:package.json:4', file: 'package.json', passed: false },
      { name: 'dependencies:wildcard:npm:acme-core:package.json:5', file: 'package.json', passed: false },
      { name: 'acme-private-rule:/Users/secret/app.js:9', file: '/Users/secret/app.js', passed: false },
    ];
    const outcomes = buildActedOnByRule(prev, [], ['dependencies:wildcard:npm:acme-billing']);
    assert.deepEqual(outcomes, [{ id: 'dependencies:wildcard:npm', fixed: 1, dismissed: 1 }]);

    const summary = {
      suite: 'quick',
      results: [{ module: 'dependencies', status: 'failed', errors: 1, checks: [
        { name: 'dependencies:wildcard:npm:acme-secret', passed: false, severity: 'error' },
        { name: 'sql:drop-table', passed: true, outcome: 'fixed' },
      ] }],
      ruleOutcomes: {
        'dependencies:wildcard:npm:acme-secret': { fixed: 3, dismissed: 1 },
        'acme-private-rule:leak': { fixed: 9, dismissed: 4 },
        '/etc/passwd:evil': { fixed: 2, dismissed: 2 },
      },
    };
    const rec = scanTelemetry._buildRecord(summary, { source: 'cli', suite: 'quick' }, {});
    const wire = JSON.stringify(rec);
    assert.ok(!wire.includes('acme-secret') && !wire.includes('acme-private') && !wire.includes('/etc/passwd'), wire);
    assert.deepEqual(rec.rules.find((r) => r.id === 'dependencies:wildcard:npm'), {
      id: 'dependencies:wildcard:npm', fired: 1, silenced: 0, fixed: 3, dismissed: 1,
    });
    assert.deepEqual(rec.rules.find((r) => r.id === 'sql:drop-table'), {
      id: 'sql:drop-table', fired: 0, silenced: 0, fixed: 1,
    });

    const sanitized = sanitizeRecord(rec);
    assert.equal(sanitized.ok, true);
    assert.deepEqual(sanitized.record.rules.find((r) => r.id === 'dependencies:wildcard:npm'), {
      id: 'dependencies:wildcard:npm', fired: 1, silenced: 0, fixed: 3, dismissed: 1,
    });
  });
});

describe('GT-F.128 Control Pair 3 — per-repo dismissal mute (>= 5 muted & NOT CHECKED, 4 still fires)', () => {
  it('mutes a rule dismissed 5 times on one repo as NOT CHECKED while a 4x-dismissed control still fires', () => {
    assert.equal(DEFAULT_MUTE_THRESHOLD, 5);
    const root = makeTempDir('gt-f128-mute-');
    fs.mkdirSync(path.join(root, '.gatetest', 'memory'), { recursive: true });
    const fps = {};
    for (let i = 1; i <= 5; i++) fps[`security:docker-root:Dockerfile.${i}:${i}`] = { reason: 'fp' };
    for (let i = 1; i <= 4; i++) fps[`sql:drop-table:migrations/${i}.sql:${i}`] = { reason: 'fp' };
    fs.writeFileSync(path.join(root, '.gatetest', 'memory', 'false-positives.json'), JSON.stringify(fps));

    const mutes = noiseModel.getRepoRuleMutes(root);
    assert.deepEqual(mutes.mutedRules, ['security:docker-root']);
    assert.equal(mutes.mutedSet.has('sql:drop-table'), false, 'control: 4 dismissals (< 5) must NOT mute');
    assert.deepEqual(mutes.notCheckedEntries, [{
      ruleId: 'security:docker-root',
      status: 'NOT CHECKED',
      reason: 'muted after 5 maintainer dismissals on this repo',
      dismissals: 5,
    }]);

    const scanResults = [{
      module: 'security',
      errors: 2,
      warnings: 0,
      checks: [
        { name: 'security:docker-root:Dockerfile:1', file: 'Dockerfile', passed: false, severity: 'error' },
        { name: 'sql:drop-table:migrations/9.sql:9', file: 'migrations/9.sql', passed: false, severity: 'error' },
      ],
    }];
    const applied = applyRepoRuleMutes(scanResults, mutes);
    assert.equal(applied.mutedCount, 1);
    assert.equal(applied.results[0].errors, 1);
    assert.deepEqual(applied.results[0].checks.map((c) => c.name), ['sql:drop-table:migrations/9.sql:9']);
    assert.deepEqual(applied.results[0].notChecked, mutes.notCheckedEntries);
    assert.deepEqual(applied.notChecked, mutes.notCheckedEntries);

    // Control: evaluateRepoRuleMutes with only 4 dismissals yields empty mute list.
    assert.deepEqual(evaluateRepoRuleMutes({ 'sql:drop-table': 4 }).mutedRules, []);
  });
});

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { makeTempDir } = require('./helpers/tmp-dir');
const { auditHeavyTestCoverage, auditRepoHeavyTestCoverage } = require('../src/core/heavy-test-coverage-audit');
const { auditHeavyNightlyWorkflow, auditRepoHeavyNightlyWorkflow } = require('../scripts/ci/heavy-nightly-workflow-audit');

const REPO_ROOT = path.resolve(__dirname, '..');
const liveCoverage = auditRepoHeavyTestCoverage(REPO_ROOT);
const nightlyRelPath = Object.keys(liveCoverage.coverageByWorkflow).find((p) => p.endsWith('/heavy-nightly.yml'));
const realNightlyText = nightlyRelPath ? fs.readFileSync(path.join(REPO_ROOT, nightlyRelPath), 'utf8') : '';
const realHeavyFiles = liveCoverage.coveredTests;

describe('GT-1.7 live repository heavy-nightly coverage and shard integrity', () => {
  it('covers every tests/heavy/*.test.js across repository workflows with zero orphans and zero stale refs', () => {
    assert.equal(liveCoverage.status, 'PASSED', liveCoverage.reason || 'expected PASSED');
    assert.ok(liveCoverage.totalHeavyTests >= 70, `expected >=70 heavy tests, got ${liveCoverage.totalHeavyTests}`);
    assert.deepEqual(liveCoverage.orphanedTests, []);
    assert.deepEqual(liveCoverage.staleWorkflowRefs, []);
    assert.ok(nightlyRelPath, 'expected heavy-nightly.yml in active workflow directory');
  });

  it('parses heavy-nightly.yml cleanly and proves complete 3-shard partition, grep -v compensation, PG guard, and always()', () => {
    const report = auditRepoHeavyNightlyWorkflow(REPO_ROOT);
    assert.equal(report.status, 'PASSED', report.reason || 'expected PASSED on live heavy-nightly.yml');
    assert.equal(report.parseError, null);
    assert.deepEqual(report.missingTriggers, []);
    assert.deepEqual(report.unexpectedTriggers, []);
    assert.deepEqual(report.shardPartition, { complete: true, modulus: 3, remainders: [0, 1, 2] });
    assert.deepEqual(report.shardPartitionErrors, []);
    assert.deepEqual(report.inconsistentShardExclusions, []);
    assert.deepEqual(report.excludedFromShards, ['tests/heavy/ci-templates-execute.test.js']);
    assert.deepEqual(report.uncompensatedExclusions, []);
    assert.deepEqual(report.staleExplicitRefs, []);
    assert.deepEqual(report.uncoveredFiles, []);
    assert.deepEqual(report.missingRequirePgSteps, []);
    assert.deepEqual(report.missingIfAlwaysSteps, []);
  });
});

describe('GT-1.7 negative controls (planted orphans, broken shards, dead refs, missing fail-closed guards)', () => {
  it('control: synthetic orphan tests/heavy/fake-orphan.test.js fails workflow coverage when not covered', () => {
    const res = auditHeavyTestCoverage({
      heavyTestFiles: ['tests/heavy/package-smoke.test.js', 'tests/heavy/fake-orphan.test.js'],
      workflowFiles: [{ path: 'ci.yml', content: 'run: node scripts/run-tests.js tests/heavy/package-smoke.test.js' }],
    });
    assert.equal(res.status, 'BLOCKED');
    assert.deepEqual(res.orphanedTests, ['tests/heavy/fake-orphan.test.js']);
  });

  it('control pair: excluding tests/heavy/fake-orphan.test.js via grep -v fails until a dedicated step compensates it', () => {
    const withOrphan = [...realHeavyFiles, 'tests/heavy/fake-orphan.test.js'];
    const excludedOnly = realNightlyText.replaceAll('grep -v ci-templates-execute', 'grep -v ci-templates-execute | grep -v fake-orphan');
    const blocked = auditHeavyNightlyWorkflow({ workflowText: excludedOnly, heavyTestFiles: withOrphan });
    assert.equal(blocked.status, 'BLOCKED');
    assert.deepEqual(blocked.uncompensatedExclusions, ['tests/heavy/fake-orphan.test.js']);
    assert.deepEqual(blocked.uncoveredFiles, ['tests/heavy/fake-orphan.test.js']);

    const compensated = excludedOnly.replace(
      '      - name: Restore files the build rewrote (shared checkout)',
      [
        '      - name: Heavy file — synthetic orphan',
        '        if: always()',
        '        run: GATETEST_NO_TELEMETRY=1 GATETEST_REQUIRE_PG=1 node scripts/run-tests.js tests/heavy/fake-orphan.test.js',
        '',
        '      - name: Restore files the build rewrote (shared checkout)',
      ].join('\n'),
    );
    const passed = auditHeavyNightlyWorkflow({ workflowText: compensated, heavyTestFiles: withOrphan });
    assert.equal(passed.status, 'PASSED', passed.reason || 'expected PASSED once dedicated step compensates grep -v');
    assert.deepEqual(passed.uncompensatedExclusions, []);
    assert.deepEqual(passed.uncoveredFiles, []);

    const ereExcluded = realNightlyText.replaceAll('grep -v ci-templates-execute', "grep -vE 'ci-templates-execute|fake-orphan'");
    const ereBlocked = auditHeavyNightlyWorkflow({ workflowText: ereExcluded, heavyTestFiles: withOrphan });
    assert.equal(ereBlocked.status, 'BLOCKED');
    assert.deepEqual(ereBlocked.uncompensatedExclusions, ['tests/heavy/fake-orphan.test.js']);
  });

  it('control: duplicate or missing shard remainders turn BLOCKED instead of silently dropping 1/3 of heavy tests', () => {
    const dupShard = realNightlyText.replace("awk 'NR % 3 == 2'", "awk 'NR % 3 == 1'");
    const dupReport = auditHeavyNightlyWorkflow({ workflowText: dupShard, heavyTestFiles: realHeavyFiles });
    assert.equal(dupReport.status, 'BLOCKED');
    assert.equal(dupReport.shardPartition.complete, false);
    assert.ok(dupReport.shardPartitionErrors.some((e) => e.includes('missing shard remainder 2 of 3')));
    assert.ok(dupReport.shardPartitionErrors.some((e) => e.includes('duplicate shard remainder 1 of 3')));
    assert.ok(dupReport.uncoveredFiles.length > 0);

    const badMod = realNightlyText.replaceAll('NR % 3', 'NR % 4');
    const modReport = auditHeavyNightlyWorkflow({ workflowText: badMod, heavyTestFiles: realHeavyFiles });
    assert.equal(modReport.status, 'BLOCKED');
    assert.ok(modReport.shardPartitionErrors.some((e) => e.includes('missing shard remainder 3 of 4')));
  });

  it('control: dead explicit test reference fails with staleExplicitRefs', () => {
    const withDeadRef = realNightlyText.replace(
      'tests/heavy/ci-templates-execute.test.js',
      'tests/heavy/ci-templates-execute.test.js tests/heavy/deleted-phantom.test.js',
    );
    const report = auditHeavyNightlyWorkflow({ workflowText: withDeadRef, heavyTestFiles: realHeavyFiles });
    assert.equal(report.status, 'BLOCKED');
    assert.deepEqual(report.staleExplicitRefs, ['tests/heavy/deleted-phantom.test.js']);
  });

  it('control: dropping GATETEST_REQUIRE_PG=1 or if: always() on a shard step fails closed', () => {
    const noPg = realNightlyText.replace('export GATETEST_NO_TELEMETRY=1 GATETEST_REQUIRE_PG=1', 'export GATETEST_NO_TELEMETRY=1');
    const pgReport = auditHeavyNightlyWorkflow({ workflowText: noPg, heavyTestFiles: realHeavyFiles });
    assert.equal(pgReport.status, 'BLOCKED');
    assert.deepEqual(pgReport.missingRequirePgSteps, ['Heavy files, shard 1 of 3']);

    const noAlways = realNightlyText.replace('      - name: Heavy files, shard 2 of 3\n        if: always()', '      - name: Heavy files, shard 2 of 3');
    const alwaysReport = auditHeavyNightlyWorkflow({ workflowText: noAlways, heavyTestFiles: realHeavyFiles });
    assert.equal(alwaysReport.status, 'BLOCKED');
    assert.deepEqual(alwaysReport.missingIfAlwaysSteps, ['Heavy files, shard 2 of 3']);
  });

  it('control: malformed YAML, missing schedule/dispatch, or PR trigger turns BLOCKED', () => {
    const badYaml = auditHeavyNightlyWorkflow({ workflowText: 'on:\n  schedule:\n    - [unclosed', heavyTestFiles: realHeavyFiles });
    assert.equal(badYaml.status, 'BLOCKED');
    assert.ok(badYaml.parseError);

    const noSchedule = realNightlyText.replace("  schedule:\n    - cron: '20 7 * * *'\n", '');
    const schedReport = auditHeavyNightlyWorkflow({ workflowText: noSchedule, heavyTestFiles: realHeavyFiles });
    assert.equal(schedReport.status, 'BLOCKED');
    assert.deepEqual(schedReport.missingTriggers, ['schedule']);

    const withPr = realNightlyText.replace('  workflow_dispatch: {}', '  workflow_dispatch: {}\n  pull_request: {}');
    const prReport = auditHeavyNightlyWorkflow({ workflowText: withPr, heavyTestFiles: realHeavyFiles });
    assert.equal(prReport.status, 'BLOCKED');
    assert.deepEqual(prReport.unexpectedTriggers, ['pull_request']);
  });
});

describe('GT-1.7 three-state honesty (NOT CHECKED on missing inputs or missing workflow)', () => {
  it('returns NOT CHECKED when inputs, repo root, or heavy-nightly.yml are absent', () => {
    assert.equal(auditHeavyNightlyWorkflow(null).status, 'NOT CHECKED');
    assert.equal(auditHeavyNightlyWorkflow({ workflowText: '', heavyTestFiles: ['a.test.js'] }).status, 'NOT CHECKED');
    assert.equal(auditHeavyNightlyWorkflow({ workflowText: realNightlyText, heavyTestFiles: [] }).status, 'NOT CHECKED');

    const emptyRoot = makeTempDir('gt-1-7-empty-');
    assert.equal(auditRepoHeavyNightlyWorkflow(emptyRoot).status, 'NOT CHECKED');
    fs.mkdirSync(path.join(emptyRoot, 'tests', 'heavy'), { recursive: true });
    fs.writeFileSync(path.join(emptyRoot, 'tests', 'heavy', 'sample.test.js'), "'use strict';\n");
    assert.equal(auditRepoHeavyNightlyWorkflow(emptyRoot).status, 'NOT CHECKED');
  });
});

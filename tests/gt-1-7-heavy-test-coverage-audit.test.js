'use strict';

const { describe, it } = require('node:test');
const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');

const { makeTempDir } = require('./helpers/tmp-dir');
const { extractWorkflowTestReferences, auditHeavyTestCoverage, auditRepoHeavyTestCoverage } = require('../src/core/heavy-test-coverage-audit');

const REPO_ROOT = path.resolve(__dirname, '..');

function writeFixtureRepo(spec) {
  const root = makeTempDir('gt-1-7-heavy-audit-');
  if (spec.heavyFiles) {
    fs.mkdirSync(path.join(root, 'tests', 'heavy'), { recursive: true });
    for (const name of spec.heavyFiles) {
      const target = path.join(root, 'tests', 'heavy', name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, "'use strict';\n");
    }
  }
  if (spec.workflows) {
    const wfDir = path.join(root, spec.workflowDir || '.github/workflows');
    fs.mkdirSync(wfDir, { recursive: true });
    for (const [name, body] of Object.entries(spec.workflows)) fs.writeFileSync(path.join(wfDir, name), body);
  }
  if (spec.packageJson !== undefined) fs.writeFileSync(path.join(root, 'package.json'), spec.packageJson);
  return root;
}

describe('extractWorkflowTestReferences (control pairs)', () => {
  it('extracts explicit heavy tests, globs, dirs, npm scripts, and scripts/*.js', () => {
    const refs = extractWorkflowTestReferences([{
      path: '.github/workflows/ci.yml',
      content: [
        "      - run: --lane 'smoke=node scripts/run-tests.js tests/heavy/pkg-smoke.test.js tests/heavy/db-pg.test.js'",
        '      - run: echo "# keep" && ls tests/heavy/*.test.js && node scripts/ops/verify.mjs',
        '      - run: npm run test:heavy && npm test',
        '      - run: node --test tests/heavy/',
      ].join('\n'),
    }]);
    assert.deepEqual(refs.unreadableWorkflows, []);
    assert.deepEqual(refs.explicitTests, ['tests/heavy/db-pg.test.js', 'tests/heavy/pkg-smoke.test.js']);
    assert.deepEqual(refs.globTriggers, ['tests/heavy/', 'tests/heavy/*.test.js']);
    assert.deepEqual(refs.npmScripts, ['test', 'test:heavy']);
    assert.deepEqual(refs.scriptRefs, ['scripts/ops/verify.mjs', 'scripts/run-tests.js']);
  });

  it('control: ignores comments, name metadata, traversal, and explicit-as-dir false triggers', () => {
    const refs = extractWorkflowTestReferences([{
      path: '.github/workflows/quiet.yml',
      content: [
        '# tests/heavy/*.test.js',
        '- name: Run tests/heavy/fake.test.js and tests/heavy/',
        '  run: echo "ok" # tests/heavy/commented.test.js tests/heavy/*.test.js npm run test:heavy',
        '- run: node scripts/run-tests.js tests/heavy/only-one.test.js tests/heavy/../escape.test.js',
      ].join('\n'),
    }]);
    assert.deepEqual(refs.explicitTests, ['tests/heavy/only-one.test.js']);
    assert.deepEqual(refs.globTriggers, []);
    assert.deepEqual(refs.npmScripts, []);
    assert.deepEqual(refs.scriptRefs, ['scripts/run-tests.js']);
  });
});

describe('auditHeavyTestCoverage (orphans, stale refs, package scripts, globs)', () => {
  it('positive BLOCKED: flags orphaned heavy tests and stale explicit workflow refs', () => {
    const report = auditHeavyTestCoverage({
      heavyTestFiles: ['pkg-smoke.test.js', 'tests/heavy/orphan.test.js', 'README.md'],
      workflowFiles: [{ path: 'ci.yml', content: 'run: node scripts/run-tests.js tests/heavy/pkg-smoke.test.js tests/heavy/deleted.test.js' }],
    });
    assert.equal(report.status, 'BLOCKED');
    assert.equal(report.totalHeavyTests, 2);
    assert.deepEqual(report.coveredTests, ['tests/heavy/pkg-smoke.test.js']);
    assert.deepEqual(report.orphanedTests, ['tests/heavy/orphan.test.js']);
    assert.deepEqual(report.staleWorkflowRefs, [{ workflow: 'ci.yml', testFile: 'tests/heavy/deleted.test.js', via: 'direct' }]);
  });

  it('negative PASSED: covers all heavy tests directly or via glob with zero stale refs', () => {
    const report = auditHeavyTestCoverage({
      heavyTestFiles: ['a.test.js', 'b.test.js'],
      workflowFiles: [
        { path: 'ci.yml', content: 'run: node scripts/run-tests.js tests/heavy/a.test.js' },
        { path: 'nightly.yml', content: 'run: node scripts/run-tests.js tests/heavy/*.test.js' },
      ],
    });
    assert.equal(report.status, 'PASSED');
    assert.equal(report.reason, null);
    assert.equal(report.totalHeavyTests, 2);
    assert.deepEqual(report.coveredTests, ['tests/heavy/a.test.js', 'tests/heavy/b.test.js']);
    assert.deepEqual(report.orphanedTests, []);
    assert.deepEqual(report.staleWorkflowRefs, []);
    assert.deepEqual(report.coverageByWorkflow['ci.yml'].coveredTests, ['tests/heavy/a.test.js']);
    assert.deepEqual(report.coverageByWorkflow['nightly.yml'].coveredTests, ['tests/heavy/a.test.js', 'tests/heavy/b.test.js']);
  });

  it('control: partial glob matches only matching heavy tests and leaves non-matching orphaned', () => {
    const report = auditHeavyTestCoverage({
      heavyTestFiles: ['db-pg.test.js', 'smoke.test.js'],
      workflowFiles: [{ path: 'pg.yml', content: 'run: node scripts/run-tests.js tests/heavy/*-pg.test.js' }],
    });
    assert.equal(report.status, 'BLOCKED');
    assert.deepEqual(report.coveredTests, ['tests/heavy/db-pg.test.js']);
    assert.deepEqual(report.orphanedTests, ['tests/heavy/smoke.test.js']);
  });

  it('control pair: workflow-referenced npm scripts cover transitively (cycle-safe), unreferenced do not', () => {
    const scripts = {
      'ci:heavy': 'npm run test:heavy && npm run loop:a',
      'test:heavy': 'node scripts/run-tests.js tests/heavy/*.test.js',
      'loop:a': 'npm run loop:b',
      'loop:b': 'npm run loop:a',
      'stale:heavy': 'node scripts/run-tests.js tests/heavy/gone.test.js',
    };
    const covered = auditHeavyTestCoverage({
      heavyTestFiles: ['alpha.test.js', 'beta.test.js'],
      workflowFiles: [{ path: 'nightly.yml', content: 'run: npm run ci:heavy' }],
      packageScripts: scripts,
    });
    assert.equal(covered.status, 'PASSED');
    assert.deepEqual(covered.orphanedTests, []);

    const unreferenced = auditHeavyTestCoverage({
      heavyTestFiles: ['alpha.test.js'],
      workflowFiles: [{ path: 'ci.yml', content: 'run: npm run lint' }],
      packageScripts: scripts,
    });
    assert.equal(unreferenced.status, 'BLOCKED');
    assert.deepEqual(unreferenced.orphanedTests, ['tests/heavy/alpha.test.js']);

    const staleViaNpm = auditHeavyTestCoverage({
      heavyTestFiles: ['alpha.test.js'],
      workflowFiles: [{ path: 'stale.yml', content: 'run: npm run stale:heavy && node scripts/run-tests.js tests/heavy/alpha.test.js' }],
      packageScripts: scripts,
    });
    assert.equal(staleViaNpm.status, 'BLOCKED');
    assert.deepEqual(staleViaNpm.staleWorkflowRefs, [{ workflow: 'stale.yml', testFile: 'tests/heavy/gone.test.js', via: 'npm:stale:heavy' }]);
  });

  it('three-state honesty: returns NOT CHECKED on empty, invalid, or unreadable inputs', () => {
    assert.equal(auditHeavyTestCoverage(null).status, 'NOT CHECKED');
    assert.equal(auditHeavyTestCoverage({ heavyTestFiles: [], workflowFiles: [{ path: 'a.yml', content: '' }] }).status, 'NOT CHECKED');
    assert.equal(auditHeavyTestCoverage({ heavyTestFiles: ['a.test.js'], workflowFiles: [] }).status, 'NOT CHECKED');
    assert.equal(auditHeavyTestCoverage({ heavyTestFiles: ['a.test.js'], workflowFiles: [{ path: 'bad.yml', content: null }] }).status, 'NOT CHECKED');
  });
});

describe('auditRepoHeavyTestCoverage (disk fixtures and real repository)', () => {
  it('detects BLOCKED, PASSED, and NOT CHECKED states on disk fixtures', () => {
    const blockedRoot = writeFixtureRepo({
      heavyFiles: ['keep.test.js', 'orphan.test.js'],
      workflows: { 'ci.yml': 'run: node scripts/run-tests.js tests/heavy/keep.test.js tests/heavy/removed.test.js\n' },
      packageJson: '{"scripts":{"test:heavy":"node scripts/run-tests.js tests/heavy/*.test.js"}}\n',
    });
    const blocked = auditRepoHeavyTestCoverage(blockedRoot);
    assert.equal(blocked.status, 'BLOCKED');
    assert.deepEqual(blocked.orphanedTests, ['tests/heavy/orphan.test.js']);
    assert.deepEqual(blocked.staleWorkflowRefs, [{ workflow: '.github/workflows/ci.yml', testFile: 'tests/heavy/removed.test.js', via: 'direct' }]);

    const passedRoot = writeFixtureRepo({
      heavyFiles: ['keep.test.js', 'second.test.js'],
      workflows: { 'ci.yml': 'run: npm run test:heavy\n' },
      packageJson: '{"scripts":{"test:heavy":"node scripts/run-tests.js tests/heavy/*.test.js"}}\n',
    });
    const passed = auditRepoHeavyTestCoverage(passedRoot);
    assert.equal(passed.status, 'PASSED');
    assert.equal(passed.totalHeavyTests, 2);

    const badPkgRoot = writeFixtureRepo({
      heavyFiles: ['keep.test.js'],
      workflows: { 'ci.yml': 'run: tests/heavy/*.test.js\n' },
      packageJson: '{not-valid-json',
    });
    assert.equal(auditRepoHeavyTestCoverage(badPkgRoot).status, 'NOT CHECKED');
    assert.equal(auditRepoHeavyTestCoverage(path.join(badPkgRoot, 'missing')).status, 'NOT CHECKED');
  });

  it('audits the live GateTest repository with zero orphaned tests and zero stale refs', () => {
    const live = auditRepoHeavyTestCoverage(REPO_ROOT);
    assert.equal(live.status, 'PASSED', live.reason || 'expected PASSED on live repo');
    assert.ok(live.totalHeavyTests >= 70, `expected >=70 heavy tests, got ${live.totalHeavyTests}`);
    assert.equal(live.coveredTests.length, live.totalHeavyTests);
    assert.deepEqual(live.orphanedTests, []);
    assert.deepEqual(live.staleWorkflowRefs, []);
    assert.ok(Object.keys(live.coverageByWorkflow).some((w) => w.endsWith('heavy-nightly.yml')));
    assert.ok(Object.keys(live.coverageByWorkflow).some((w) => w.endsWith('ci.yml')));
  });
});

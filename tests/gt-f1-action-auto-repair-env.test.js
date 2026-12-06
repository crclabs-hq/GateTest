'use strict';

const { describe, it } = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const {
  REQUIRED_STEP_ENV_SPECS,
  resolveAutoRepairActionEnv,
  auditCompositeActionAutoRepairWiring,
} = require('../src/core/action-auto-repair-env');

const REPO_ACTION_YML = path.join(__dirname, '..', 'action.yml');
const VALID_SHA = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
const VALID_UUID = '550e8400-e29b-41d4-a716-446655440000';

describe('GT-F.1 resolveAutoRepairActionEnv', () => {
  it('resolves explicit WORKFLOW_RUN_ID and FAILED_JOB with numeric run ID', () => {
    const res = resolveAutoRepairActionEnv({
      WORKFLOW_RUN_ID: '123456789',
      GITHUB_RUN_ID: '999999999',
      FAILED_JOB: 'gate-check',
      GITHUB_JOB: 'other-job',
      GITHUB_REPOSITORY: 'crclabs-hq/GateTest',
      GITHUB_SHA: VALID_SHA,
    });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.status, 'PASSED');
    assert.deepStrictEqual(res.missingVars, []);
    assert.deepStrictEqual(res.invalidVars, []);
    assert.deepStrictEqual(res.env, {
      WORKFLOW_RUN_ID: '123456789',
      FAILED_JOB: 'gate-check',
      REPOSITORY: 'crclabs-hq/GateTest',
      HEAD_SHA: VALID_SHA,
    });
    assert.strictEqual(res.sources.WORKFLOW_RUN_ID, 'WORKFLOW_RUN_ID');
    assert.strictEqual(res.sources.FAILED_JOB, 'FAILED_JOB');
  });

  it('resolves fallback MERJAX_RUN_ID (UUID), GITHUB_JOB, MERJAX_REPOSITORY, and MERJAX_SHA', () => {
    const res = resolveAutoRepairActionEnv({
      MERJAX_RUN_ID: VALID_UUID,
      GITHUB_JOB: 'ci/unit_tests',
      MERJAX_REPOSITORY: 'org-one/service.api',
      MERJAX_SHA: 'deadbeef1234',
    });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.status, 'PASSED');
    assert.deepStrictEqual(res.env, {
      WORKFLOW_RUN_ID: VALID_UUID,
      FAILED_JOB: 'ci/unit_tests',
      REPOSITORY: 'org-one/service.api',
      HEAD_SHA: 'deadbeef1234',
    });
    assert.strictEqual(res.sources.WORKFLOW_RUN_ID, 'MERJAX_RUN_ID');
    assert.strictEqual(res.sources.FAILED_JOB, 'GITHUB_JOB');
  });

  it('returns NOT CHECKED when required run/job context is missing or empty', () => {
    const partial = resolveAutoRepairActionEnv({ GITHUB_REPOSITORY: 'org/repo', GITHUB_SHA: VALID_SHA });
    assert.strictEqual(partial.ok, false);
    assert.strictEqual(partial.status, 'NOT CHECKED');
    assert.strictEqual(partial.env, null);
    assert.deepStrictEqual(partial.missingVars, ['WORKFLOW_RUN_ID', 'FAILED_JOB']);
    assert.match(partial.reason, /WORKFLOW_RUN_ID/);

    const empty = resolveAutoRepairActionEnv(null);
    assert.strictEqual(empty.ok, false);
    assert.strictEqual(empty.status, 'NOT CHECKED');
    assert.strictEqual(empty.env, null);
    assert.deepStrictEqual(empty.missingVars, ['WORKFLOW_RUN_ID', 'FAILED_JOB', 'REPOSITORY', 'HEAD_SHA']);
  });

  it('blocks shell-injection chars, zero/negative run IDs, path traversal, and invalid SHAs', () => {
    for (const badId of ['123; rm -rf /', '$(whoami)', '`id`', '0', '-42', '123\n456', 'not-a-uuid']) {
      const res = resolveAutoRepairActionEnv({
        WORKFLOW_RUN_ID: badId, FAILED_JOB: 'gate', GITHUB_REPOSITORY: 'org/repo', GITHUB_SHA: VALID_SHA,
      });
      assert.strictEqual(res.ok, false, badId);
      assert.strictEqual(res.status, 'BLOCKED', badId);
      assert.strictEqual(res.env, null, badId);
      assert.deepStrictEqual(res.invalidVars, ['WORKFLOW_RUN_ID'], badId);
    }

    const badFields = resolveAutoRepairActionEnv({
      WORKFLOW_RUN_ID: '42', FAILED_JOB: 'gate && curl evil', GITHUB_REPOSITORY: '../etc/passwd', GITHUB_SHA: 'not-hex!',
    });
    assert.strictEqual(badFields.ok, false);
    assert.strictEqual(badFields.status, 'BLOCKED');
    assert.deepStrictEqual(badFields.invalidVars, ['FAILED_JOB', 'REPOSITORY', 'HEAD_SHA']);
  });
});

describe('GT-F.1 auditCompositeActionAutoRepairWiring', () => {
  it('passes when auto-repair step wires required env vars and avoids unsafe interpolation', () => {
    const yaml = [
      "runs:\n  using: 'composite'\n  steps:",
      '    - name: GateTest AI auto-repair',
      '      shell: bash',
      '      env:',
      '        WORKFLOW_RUN_ID: ${{ github.run_id }}',
      '        FAILED_JOB: ${{ github.job }}',
      '        GITHUB_REPOSITORY: ${{ github.repository }}',
      '        HEAD_SHA: ${{ github.sha }}',
      '        PR_TITLE: ${{ github.event.pull_request.title }}',
      '      run: |',
      '        # Safe comment mentioning ${{ github.event.pull_request.title }}',
      '        echo "Fixing $PR_TITLE"',
      '        gatetest ci-fix --from-report .gatetest/reports/gatetest-report-latest.json',
    ].join('\n');
    const res = auditCompositeActionAutoRepairWiring(yaml);
    assert.strictEqual(res.status, 'PASSED');
    assert.strictEqual(res.hasAutoRepairStep, true);
    assert.deepStrictEqual(res.missingEnvVars, []);
    assert.deepStrictEqual(res.unsafeInterpolations, []);
    assert.ok(res.wiredEnvVars.includes('WORKFLOW_RUN_ID') && res.wiredEnvVars.includes('FAILED_JOB'));
    assert.strictEqual(REQUIRED_STEP_ENV_SPECS.length, 4);
  });

  it('supports flow-map env placed after run and Merjax aliases', () => {
    const yaml = [
      'runs:\n  steps:\n    - id: ci-fix\n      shell: bash\n      run: gatetest ci-fix',
      '      env: { WORKFLOW_RUN_ID: "${{ github.run_id }}", FAILED_JOB: "${{ github.job }}", MERJAX_REPOSITORY: "${{ github.repository }}", MERJAX_SHA: "${{ github.sha }}" }',
      '  using: composite',
    ].join('\n');
    const res = auditCompositeActionAutoRepairWiring(yaml);
    assert.strictEqual(res.status, 'PASSED');
    assert.strictEqual(res.hasAutoRepairStep, true);
    assert.deepStrictEqual(res.missingEnvVars, []);
  });

  it('blocks when WORKFLOW_RUN_ID / FAILED_JOB are missing or blank', () => {
    const yaml = [
      'runs:\n  using: composite\n  steps:\n    - name: Run auto-repair\n      shell: bash\n      env:',
      '        WORKFLOW_RUN_ID: ""',
      '        GITHUB_REPOSITORY: ${{ github.repository }}',
      '      run: gatetest ci-fix',
    ].join('\n');
    const res = auditCompositeActionAutoRepairWiring(yaml);
    assert.strictEqual(res.status, 'BLOCKED');
    assert.strictEqual(res.hasAutoRepairStep, true);
    assert.deepStrictEqual(res.missingEnvVars, ['WORKFLOW_RUN_ID', 'FAILED_JOB', 'HEAD_SHA']);
  });

  it('blocks unsafe direct ${{ github.event.* }} and ${{ github.head_ref }} shell interpolation in run', () => {
    const yaml = [
      'runs:\n  using: composite\n  steps:\n    - name: GateTest AI auto-repair\n      shell: bash\n      env:',
      '        WORKFLOW_RUN_ID: ${{ github.run_id }}',
      '        FAILED_JOB: ${{ github.job }}',
      '        GITHUB_REPOSITORY: ${{ github.repository }}',
      '        HEAD_SHA: ${{ github.sha }}',
      '      run: |',
      '        echo "${{ github.event.pull_request.title }}"',
      '        git checkout "${{ github.head_ref }}"',
    ].join('\n');
    const res = auditCompositeActionAutoRepairWiring(yaml);
    assert.strictEqual(res.status, 'BLOCKED');
    assert.deepStrictEqual(res.missingEnvVars, []);
    assert.strictEqual(res.unsafeInterpolations.length, 2);
    assert.strictEqual(res.unsafeInterpolations[0].line, 12);
    assert.strictEqual(res.unsafeInterpolations[1].line, 13);
  });

  it('returns NOT CHECKED for empty input, non-composite actions, or composite actions without auto-repair', () => {
    assert.strictEqual(auditCompositeActionAutoRepairWiring('').status, 'NOT CHECKED');
    assert.strictEqual(auditCompositeActionAutoRepairWiring('runs:\n  using: node20\n  main: index.js\n').status, 'NOT CHECKED');
    const noRepair = auditCompositeActionAutoRepairWiring('runs:\n  using: composite\n  steps:\n    - name: Lint\n      shell: bash\n      run: npm run lint\n');
    assert.strictEqual(noRepair.status, 'NOT CHECKED');
    assert.strictEqual(noRepair.hasAutoRepairStep, false);
  });

  it('honestly audits this repository real action.yml without faking a pass', () => {
    const actualYaml = fs.readFileSync(REPO_ACTION_YML, 'utf8');
    const res = auditCompositeActionAutoRepairWiring(actualYaml);
    assert.strictEqual(res.hasAutoRepairStep, true);
    assert.strictEqual(res.status, 'BLOCKED');
    assert.ok(res.missingEnvVars.includes('WORKFLOW_RUN_ID'));
    assert.ok(res.missingEnvVars.includes('FAILED_JOB'));
    assert.deepStrictEqual(res.unsafeInterpolations, []);
  });
});

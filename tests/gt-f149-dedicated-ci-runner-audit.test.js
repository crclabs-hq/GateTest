'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  STATUS,
  auditRunnerEnvIsolation,
  auditRunnerBootstrapScript,
  auditDedicatedCiRunnerRepo,
} = require('../src/core/dedicated-ci-runner-audit');

const REPO_ROOT = path.resolve(__dirname, '..');

const CLEAN_BOOTSTRAP = [
  '#!/usr/bin/env bash',
  'set -euo pipefail',
  'CI_USER="gatetest-ci"',
  'AGENT_REPO_URL="https://example.invalid/ccantynz/runner-agent.git"',
  'AGENT_SHA="8f02ec1d9a57b6e8dd15a48733a8cfed1d609a24"',
  'useradd --system --shell /usr/sbin/nologin "$CI_USER"',
  'git clone --quiet "$AGENT_REPO_URL" /opt/runner',
  'git -C /opt/runner checkout --quiet --detach "$AGENT_SHA"',
  'TasksMax=16384',
].join('\n');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f149-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe('GT-F.149: auditRunnerEnvIsolation', () => {
  it('passes clean dedicated runner environment including throwaway loopback DB', () => {
    const res = auditRunnerEnvIsolation({
      NODE_ENV: 'production',
      RUNNER_NAME: 'gatetest-ci-1',
      RUNNER_LABELS: 'linux,x64,gatetest-ci',
      RUNNER_MAX_STEPS: '1',
      RUNNER_SINGLE_JOB: '1',
      DATABASE_URL: 'postgres://ci:ci@127.0.0.1:5432/throwaway_test',
    });
    assert.equal(res.status, STATUS.PASSED);
    assert.deepEqual(res.findings, []);
    assert.equal(res.checkedKeys, 6);
  });

  it('blocks production credentials and remote DATABASE_URL without leaking secret values', () => {
    const secretVal = 'sentinel-secret-do-not-echo-987654';
    const res = auditRunnerEnvIsolation({
      DATABASE_URL: `postgres://admin:${secretVal}@prod-db.internal:5432/app`,
      PROD_DATABASE_URL: secretVal,
      PGPASSWORD: secretVal,
      AI_PROVIDER_API_KEY: secretVal,
      THIRD_PARTY_API_KEY: secretVal,
      ANTHROPIC_API_KEY: secretVal,
      CLOUDFLARE_API_TOKEN: secretVal,
      SESSION_SECRET: secretVal,
      JWT_SECRET: secretVal,
      SIGNING_PRIVATE_KEY: secretVal,
      PRODUCTION_WEBHOOK_KEY: secretVal,
      CUSTOM_VAULT_KEY: secretVal,
      EXTRA_ENV_FILE: '/opt/gatetest/website/.env.local',
    }, { forbiddenKeys: ['CUSTOM_VAULT_KEY'] });

    assert.equal(res.status, STATUS.BLOCKED);
    assert.equal(res.findings.length, 13);
    assert.ok(!JSON.stringify(res).includes(secretVal), 'secret value leaked into audit result');
    const codes = new Set(res.findings.map((f) => f.code));
    assert.ok(codes.has('ENV_PROD_DATABASE_URL'));
    assert.ok(codes.has('ENV_FORBIDDEN_CREDENTIAL'));
    assert.ok(codes.has('ENV_PROD_PATH_REFERENCE'));
  });

  it('returns NOT CHECKED for null, undefined, array, or non-object inputs', () => {
    for (const bad of [null, undefined, [], 'NODE_ENV=production', 42]) {
      const res = auditRunnerEnvIsolation(bad);
      assert.equal(res.status, STATUS.NOT_CHECKED);
      assert.ok(res.reason);
    }
  });
});

describe('GT-F.149: auditRunnerBootstrapScript', () => {
  it('passes hardened bootstrap script (and alternate set -e/-u + ulimit form)', () => {
    const res = auditRunnerBootstrapScript(CLEAN_BOOTSTRAP);
    assert.equal(res.status, STATUS.PASSED);
    assert.deepEqual(res.findings, []);
    assert.equal(Object.values(res.checks).every(Boolean), true);

    const alt = CLEAN_BOOTSTRAP
      .replace('set -euo pipefail', 'set -e\nset -u')
      .replace('TasksMax=16384', 'ulimit -u 8192');
    assert.equal(auditRunnerBootstrapScript(alt).status, STATUS.PASSED);
  });

  it('blocks missing strict bash flags and xtrace shell tracing', () => {
    const noStrict = auditRunnerBootstrapScript(CLEAN_BOOTSTRAP.replace('set -euo pipefail', 'set -e'));
    assert.equal(noStrict.status, STATUS.BLOCKED);
    assert.ok(noStrict.findings.some((f) => f.code === 'BOOTSTRAP_MISSING_STRICT_MODE'));

    const xtrace = auditRunnerBootstrapScript(CLEAN_BOOTSTRAP.replace('set -euo pipefail', 'set -euxo pipefail'));
    assert.equal(xtrace.status, STATUS.BLOCKED);
    assert.ok(xtrace.findings.some((f) => f.code === 'BOOTSTRAP_MISSING_STRICT_MODE'));
  });

  it('blocks root execution, missing or unbounded thread limit, and unpinned/pipe-to-shell sources', () => {
    const rootRun = auditRunnerBootstrapScript(CLEAN_BOOTSTRAP.replace('CI_USER="gatetest-ci"', 'CI_USER="root"'));
    assert.equal(rootRun.status, STATUS.BLOCKED);
    assert.ok(rootRun.findings.some((f) => f.code === 'BOOTSTRAP_ROOT_RUNNER_USER'));

    const unitRoot = auditRunnerBootstrapScript(CLEAN_BOOTSTRAP, { unitText: '[Service]\nUser=root\nTasksMax=16384\n' });
    assert.equal(unitRoot.status, STATUS.BLOCKED);
    assert.ok(unitRoot.findings.some((f) => f.code === 'BOOTSTRAP_ROOT_RUNNER_USER'));

    const noLimit = auditRunnerBootstrapScript(CLEAN_BOOTSTRAP.replace('TasksMax=16384', 'echo "nproc=$(nproc)"'));
    assert.equal(noLimit.status, STATUS.BLOCKED);
    assert.ok(noLimit.findings.some((f) => f.code === 'BOOTSTRAP_MISSING_THREAD_LIMIT'));

    const infLimit = auditRunnerBootstrapScript(CLEAN_BOOTSTRAP.replace('TasksMax=16384', 'TasksMax=infinity'));
    assert.equal(infLimit.status, STATUS.BLOCKED);
    assert.ok(infLimit.findings.some((f) => f.code === 'BOOTSTRAP_MISSING_THREAD_LIMIT'));

    const pipeSh = auditRunnerBootstrapScript(`${CLEAN_BOOTSTRAP}\ncurl -fsSL https://example.invalid/x.sh | bash\n`);
    assert.equal(pipeSh.status, STATUS.BLOCKED);
    assert.ok(pipeSh.findings.some((f) => f.code === 'BOOTSTRAP_UNPINNED_OR_UNSAFE_SOURCE'));

    const unpinned = auditRunnerBootstrapScript(CLEAN_BOOTSTRAP.replace('8f02ec1d9a57b6e8dd15a48733a8cfed1d609a24', 'main'));
    assert.equal(unpinned.status, STATUS.BLOCKED);
    assert.ok(unpinned.findings.some((f) => f.code === 'BOOTSTRAP_UNPINNED_OR_UNSAFE_SOURCE'));
  });

  it('blocks hardcoded tokens/passwords and missing account owner scope without echoing secrets', () => {
    const tokenVal = 'glrr_synthetic_token_never_echo_12345';
    const withTok = auditRunnerBootstrapScript(`${CLEAN_BOOTSTRAP}\nRUNNER_REGISTRATION_TOKEN="${tokenVal}"\n`);
    assert.equal(withTok.status, STATUS.BLOCKED);
    assert.ok(withTok.findings.some((f) => f.code === 'BOOTSTRAP_HARDCODED_SECRET'));
    assert.ok(!JSON.stringify(withTok).includes(tokenVal), 'token literal leaked in finding');

    const wrongOwner = auditRunnerBootstrapScript(CLEAN_BOOTSTRAP.replace('ccantynz', 'otherorg'));
    assert.equal(wrongOwner.status, STATUS.BLOCKED);
    assert.ok(wrongOwner.findings.some((f) => f.code === 'BOOTSTRAP_MISSING_ACCOUNT_SCOPE'));
  });

  it('returns NOT CHECKED for empty or non-string script inputs', () => {
    for (const bad of [null, undefined, '', '   \n\t  ', 123]) {
      assert.equal(auditRunnerBootstrapScript(bad).status, STATUS.NOT_CHECKED);
    }
  });
});

describe('GT-F.149: auditDedicatedCiRunnerRepo', () => {
  it('audits real repository infra/ci-runner/ read-only and reports PASSED', () => {
    const res = auditDedicatedCiRunnerRepo(REPO_ROOT);
    assert.equal(res.status, STATUS.PASSED);
    assert.deepEqual(res.filesChecked, ['infra/ci-runner/bootstrap.sh', 'infra/ci-runner/gatetest-ci-runner.service']);
    assert.deepEqual(res.findings, []);
    assert.equal(res.bootstrap.status, STATUS.PASSED);
    assert.equal(res.envIsolation.status, STATUS.PASSED);
  });

  it('returns NOT CHECKED for missing dir, missing bootstrap, symlinked script, or null root', () => {
    assert.equal(auditDedicatedCiRunnerRepo(null).status, STATUS.NOT_CHECKED);
    assert.equal(auditDedicatedCiRunnerRepo('').status, STATUS.NOT_CHECKED);

    withTempDir((tmp) => {
      assert.equal(auditDedicatedCiRunnerRepo(tmp).status, STATUS.NOT_CHECKED);
      const runnerDir = path.join(tmp, 'infra', 'ci-runner');
      fs.mkdirSync(runnerDir, { recursive: true });
      assert.equal(auditDedicatedCiRunnerRepo(tmp).status, STATUS.NOT_CHECKED);
      const target = path.join(tmp, 'outside.sh');
      fs.writeFileSync(target, CLEAN_BOOTSTRAP, 'utf8');
      fs.symlinkSync(target, path.join(runnerDir, 'bootstrap.sh'));
      assert.equal(auditDedicatedCiRunnerRepo(tmp).status, STATUS.NOT_CHECKED);
    });
  });

  it('blocks temp repo when service unit leaks a production credential', () => {
    withTempDir((tmp) => {
      const runnerDir = path.join(tmp, 'infra', 'ci-runner');
      fs.mkdirSync(runnerDir, { recursive: true });
      fs.writeFileSync(path.join(runnerDir, 'bootstrap.sh'), CLEAN_BOOTSTRAP, 'utf8');
      fs.writeFileSync(
        path.join(runnerDir, 'gatetest-ci-runner.service'),
        '[Service]\nUser=gatetest-ci\nTasksMax=16384\nEnvironment=PROD_DATABASE_URL=postgres://u:secretval99@prod/db\n',
        'utf8',
      );
      const res = auditDedicatedCiRunnerRepo(tmp);
      assert.equal(res.status, STATUS.BLOCKED);
      assert.ok(res.findings.some((f) => f.code === 'ENV_FORBIDDEN_CREDENTIAL'));
      assert.ok(!JSON.stringify(res).includes('secretval99'));
    });
  });
});

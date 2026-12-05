'use strict';

/**
 * SOC 2 self-remediation regression guard (Wave 1 Slice W1-D):
 * Ensures GateTest's own repository maintains clean posture across:
 *   - CC2.2 / repo-governance: root SECURITY.md disclosure policy exists
 *   - CC6.1 / env hygiene: 0 blocking findings in website/.env.example and repo env files
 *   - CC7.1 / CI posture: 0 blocking findings across all repository workflows
 *     (note: adding top-level permissions to legacy .github/workflows/deploy-box.yml
 *     and holden-mercer-gate.yml is gated by the server ruleset protected-governance-files)
 */

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { auditEnvSecretsHygiene } = require('../src/core/env-secrets-hygiene');
const { auditCiWorkflows } = require('../src/core/ci-workflow-posture');
const { auditRepoGovernance } = require('../src/core/repo-governance-auditor');

const ROOT = path.resolve(__dirname, '..');
const tmpDirs = [];

function mkTmp(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-soc2-self-'));
  tmpDirs.push(dir);
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
});

describe('SOC 2 self-remediation posture on GateTest repository', () => {
  it('SECURITY.md exists at repository root and points to verified support@gatetest.io contact', () => {
    const secPath = path.join(ROOT, 'SECURITY.md');
    assert.ok(fs.existsSync(secPath), 'SECURITY.md must exist at repo root');
    const content = fs.readFileSync(secPath, 'utf8').trim();
    assert.ok(content.length > 0, 'SECURITY.md must be non-empty');
    assert.match(content, /support@gatetest\.io/, 'SECURITY.md must reference verified contact support@gatetest.io');

    const gov = auditRepoGovernance(ROOT);
    const missingPolicy = gov.findings.filter((f) => f.ruleId === 'security:repo-missing-security-policy');
    assert.deepEqual(missingPolicy, [], 'repo-governance must report 0 missing SECURITY.md findings');
  });

  it('auditEnvSecretsHygiene reports 0 blocking findings on GateTest itself', () => {
    const report = auditEnvSecretsHygiene(ROOT);
    assert.equal(report.summary.blockingCount, 0, `unexpected blocking env findings: ${JSON.stringify(report.findings)}`);
    assert.deepEqual(report.findings, []);
    assert.equal(report.verdict, 'PASSED');
    assert.equal(report.exitCode, 0);
  });

  it('auditCiWorkflows reports 0 blocking findings on GateTest itself', () => {
    const report = auditCiWorkflows({ dir: ROOT });
    assert.equal(report.summary.blockingCount, 0, `unexpected blocking CI findings: ${JSON.stringify(report.findings)}`);
    assert.ok(report.verdict === 'PASSED' || report.verdict === 'ADVISORY', `expected PASSED/ADVISORY, got ${report.verdict}`);
    assert.ok(report.summary.workflowsAudited > 0, 'must audit repository workflows');
    assert.ok(report.workflows.some((w) => w.path === '.github/workflows/deploy-box.yml'));
    assert.ok(report.workflows.some((w) => w.path === '.github/workflows/holden-mercer-gate.yml'));
  });

  it('control pair: missing SECURITY.md, non-placeholder env secret, and missing workflow permissions still fire', () => {
    const badRepo = mkTmp({
      'src/index.js': 'module.exports = 1;\n',
      'CODEOWNERS': '* @owner\n',
      '.gitignore': '.env*\n!.env.example\n',
      '.env.example': 'SERVICE_API_TOKEN=prod9xK7mP2qW8vL4nR6tY3zB5cF1hJ\n',
      '.github/workflows/ci.yml': 'on: push\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262\n',
    });

    const gov = auditRepoGovernance(badRepo);
    assert.ok(gov.findings.some((f) => f.ruleId === 'security:repo-missing-security-policy'));

    const env = auditEnvSecretsHygiene(badRepo);
    assert.equal(env.verdict, 'BLOCKED');
    assert.ok(env.findings.some((f) => f.ruleId === 'env-hygiene:non-placeholder-env-example'));

    const ci = auditCiWorkflows({ dir: badRepo });
    assert.equal(ci.verdict, 'ADVISORY');
    assert.ok(ci.findings.some((f) => f.ruleId === 'ci:missing-explicit-permissions'));
  });
});

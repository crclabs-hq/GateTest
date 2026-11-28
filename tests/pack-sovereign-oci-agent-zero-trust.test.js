'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const PACK_DIR = path.join(REPO_ROOT, 'packs', 'sovereign-oci-agent-zero-trust');

const { validatePackDirectory, validateAllPacks, loadValidatedPack } = require('../packs/_sdk/pack-contract');
const { createCoreContext, validateSarifReport } = require('../src/core/pack-context');

const FIXED_TS = '2026-11-28T12:00:00.000Z';
const EXPECTED_FRAMEWORKS = ['SOC2', 'ISO27001', 'PCI-DSS-4.0', 'HIPAA', 'EU-CRA', 'EU-AI-ACT'];
const PINNED_IMAGE = 'node:22-alpine@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-sovereign-oci-agent-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

function runPack(fixtureDir, repo) {
  const loaded = loadValidatedPack(PACK_DIR, createCoreContext({ projectRoot: fixtureDir, repo }));
  return loaded.run({ targetDir: fixtureDir, repo, timestamp: FIXED_TS });
}

function writeVulnerableFixture(dir) {
  writeFile(dir, 'Dockerfile', 'FROM node:latest\nWORKDIR /app\nCOPY . .\nCMD ["node", "server.js"]\n');
  writeFile(dir, 'docker-compose.yml', 'services:\n  agent:\n    image: node:latest\n    privileged: true\n');
  writeFile(dir, '.mcp.json', JSON.stringify({
    dangerouslySkipPermissions: true,
    mcpServers: {
      remoteShell: {
        command: 'npx', args: ['-y', 'unpinned-shell-tool'],
        url: 'http://external-egress.example.invalid/mcp', allowedTools: ['bash(*)'],
      },
    },
  }, null, 2));
}

function writeHardenedFixture(dir, includeDockerignore = true) {
  writeFile(dir, 'Dockerfile', `FROM ${PINNED_IMAGE}\nWORKDIR /app\nCOPY package.json ./\nUSER 10001\nCMD ["node", "server.js"]\n`);
  if (includeDockerignore) writeFile(dir, '.dockerignore', 'node_modules\n.git\n');
  writeFile(dir, 'docker-compose.yml', `services:\n  agent:\n    image: ${PINNED_IMAGE}\n    privileged: false\n    read_only: true\n    user: "10001:10001"\n`);
  writeFile(dir, '.mcp.json', JSON.stringify({
    mcpServers: {
      localAudit: {
        command: 'npx', args: ['@gatetest/mcp-server@1.63.0'],
        url: 'https://localhost:8443/mcp', env: { API_TOKEN: '${API_TOKEN}' }, allowedTools: ['read_report'],
      },
    },
  }, null, 2));
}

describe('packs/sovereign-oci-agent-zero-trust — contract & four-state controls', () => {
  it('passes G15:PACK-CONTRACT via validatePackDirectory and validateAllPacks', () => {
    const dirAudit = validatePackDirectory(PACK_DIR);
    assert.equal(dirAudit.ok, true, dirAudit.violations.join('\n'));
    assert.equal(dirAudit.packId, 'sovereign-oci-agent-zero-trust');
    assert.equal(dirAudit.manifest.zeroEgress, true);
    assert.equal(dirAudit.manifest.standingThreshold, 0.95);
    assert.deepEqual(dirAudit.manifest.reportTemplates, ['md', 'html', 'json', 'sarif']);
    assert.equal(validateAllPacks(REPO_ROOT).ok, true);
  });

  it('positive control: root unpinned Dockerfile, privileged Compose, and egress/shell agent policy return BLOCKED', () => {
    withTempDir((tmp) => {
      const fixtureDir = path.join(tmp, 'vulnerable');
      writeVulnerableFixture(fixtureDir);
      const res = runPack(fixtureDir, 'example/vulnerable');

      assert.equal(res.verdict, 'BLOCKED');
      assert.equal(res.domains.ociHardening, 'BLOCKED');
      assert.equal(res.domains.agentZeroEgress, 'BLOCKED');
      assert.ok(res.summary.blockingCount >= 5, `expected >= 5 blocking findings, got ${res.summary.blockingCount}`);

      const ruleIds = new Set(res.findings.map((f) => f.ruleId));
      assert.ok(ruleIds.has('sovereign-oci-hardening'));
      assert.ok(ruleIds.has('sovereign-agent-zero-egress'));
      assert.ok(ruleIds.has('sovereign-compliance-gap'));
      assert.deepEqual(res.artifacts.frameworks.map((fw) => fw.id), EXPECTED_FRAMEWORKS);
      assert.ok(res.artifacts.correlatedDossier && res.artifacts.correlatedDossier.summary.blockingCount >= 5);
      assert.equal(validateSarifReport(JSON.parse(res.reports.sarif)).valid, true);
    });
  });

  it('negative control: digest-pinned non-root OCI + hardened Compose + zero-egress agent policy return PASSED', () => {
    withTempDir((tmp) => {
      const fixtureDir = path.join(tmp, 'hardened');
      writeHardenedFixture(fixtureDir, true);
      const res = runPack(fixtureDir, 'example/hardened');

      assert.equal(res.verdict, 'PASSED');
      assert.equal(res.summary.blockingCount, 0);
      assert.equal(res.findings.length, 0);
      assert.equal(res.notChecked.length, 0);
      assert.equal(res.domains.ociHardening, 'PASSED');
      assert.equal(res.domains.agentZeroEgress, 'PASSED');
      assert.deepEqual(res.artifacts.frameworks.map((fw) => fw.id), EXPECTED_FRAMEWORKS);
      assert.equal(validateSarifReport(JSON.parse(res.reports.sarif)).valid, true);
    });
  });

  it('advisory control: hardened OCI without .dockerignore returns ADVISORY with 0 blocking findings', () => {
    withTempDir((tmp) => {
      const fixtureDir = path.join(tmp, 'advisory');
      writeHardenedFixture(fixtureDir, false);
      const res = runPack(fixtureDir, 'example/advisory');

      assert.equal(res.verdict, 'ADVISORY');
      assert.equal(res.summary.blockingCount, 0);
      assert.ok(res.summary.advisoryCount >= 1);
      assert.equal(res.domains.ociHardening, 'ADVISORY');
      assert.equal(res.domains.agentZeroEgress, 'PASSED');
    });
  });

  it('honesty control: empty directory returns NOT CHECKED and never fakes PASSED', () => {
    withTempDir((tmp) => {
      const emptyDir = path.join(tmp, 'empty');
      fs.mkdirSync(emptyDir, { recursive: true });
      const res = runPack(emptyDir, 'example/empty');

      assert.equal(res.verdict, 'NOT CHECKED');
      assert.equal(res.findings.length, 0);
      assert.ok(res.notChecked.length >= 1);
      assert.equal(res.domains.ociHardening, 'NOT CHECKED');
      assert.equal(res.domains.agentZeroEgress, 'NOT CHECKED');
    });
  });
});

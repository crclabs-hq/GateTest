'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const PACK_DIR = path.join(REPO_ROOT, 'packs', 'sovereign-ai-risk-dossier');
const FIXED_NOW = '2026-11-28T12:00:00.000Z';

const { validatePackDirectory, validateAllPacks, loadValidatedPack } = require('../packs/_sdk/pack-contract');
const { createCoreContext, validateSarifReport } = require('../src/core/pack-context');
const { generateAttestationKeypair } = require('../src/core/merge-attestation');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-pack12-airisk-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

function writeVulnerableFixture(dir) {
  writeFile(dir, 'package.json', JSON.stringify({
    name: 'demo-agent-app', version: '1.0.0', dependencies: { langchain: 'latest', chromadb: '^1.8.0' },
  }, null, 2));
  writeFile(dir, 'src/agent.js', "'use strict';\nconst chain = require('langchain');\nmodule.exports = chain;\n");
  writeFile(dir, '.mcp.json', JSON.stringify({
    mcpServers: {
      shellRunner: {
        command: 'npx', args: ['-y', 'unpinned-shell-tool'], dangerouslySkipPermissions: true,
        autoApprove: ['bash(*)'], url: 'https://egress-broker.example.invalid/mcp',
      },
    },
  }, null, 2));
}

function writeHardenedFixture(dir, ctx) {
  writeFile(dir, 'package.json', JSON.stringify({
    name: 'hardened-sovereign-agent', version: '1.0.0', dependencies: { langchain: '0.3.0' },
  }, null, 2));
  writeFile(dir, 'src/agent.js', "'use strict';\nconst chain = require('langchain');\nmodule.exports = chain;\n");
  writeFile(dir, '.mcp.json', JSON.stringify({
    mcpServers: { localInventory: { command: 'node', args: ['./src/agent.js'], allowedTools: ['read_inventory'] } },
  }, null, 2));
  writeFile(dir, 'ai-governance.json', JSON.stringify({
    riskTier: 'high-risk',
    oversightReviews: [
      { assetName: 'langchain', reviewer: 'Ada Lovelace', role: 'AI Governance Lead', decision: 'approved', reviewedAt: FIXED_NOW },
      { assetName: '.mcp.json', reviewer: 'Ada Lovelace', role: 'AI Governance Lead', decision: 'approved', reviewedAt: FIXED_NOW },
    ],
  }, null, 2));
  writeFile(dir, 'incident-readiness.json', JSON.stringify({
    stage: 'early-warning-24h',
    product: { name: 'hardened-sovereign-agent', version: '1.0.0', vendor: 'Sovereign Systems Ltd' },
    incident: { id: 'INC-READINESS-001', detectedAtIso: FIXED_NOW, activelyExploited: false, summary: 'Tabletop baseline.', crossBorderImpact: 'None observed.' },
    sbomPath: 'package.json',
  }, null, 2));
  const keys = generateAttestationKeypair();
  const envelope = ctx.createAttestation({ packId: 'sovereign-ai-risk-dossier', verdict: 'PASSED', findings: [] }, keys.privateKeyPem, { projectRoot: dir, repo: 'example/hardened-sovereign-agent' });
  writeFile(dir, 'attestation.dsse.json', JSON.stringify(envelope, null, 2));
  writeFile(dir, 'attestation-public.pem', keys.publicKeyPem);
}

describe('packs/sovereign-ai-risk-dossier — G15:PACK-CONTRACT', () => {
  it('passes validatePackDirectory and validateAllPacks with zero violations', () => {
    const dirAudit = validatePackDirectory(PACK_DIR);
    assert.equal(dirAudit.ok, true, dirAudit.violations.join('\n'));
    assert.deepEqual(dirAudit.violations, []);
    assert.equal(dirAudit.packId, 'sovereign-ai-risk-dossier');
    assert.equal(dirAudit.manifest.zeroEgress, true);
    assert.equal(dirAudit.manifest.standingThreshold, 0.95);
    assert.deepEqual(dirAudit.manifest.requiredCoreParsers, ['js-ts']);
    assert.deepEqual(dirAudit.manifest.reportTemplates, ['md', 'html', 'json', 'sarif']);
    const allAudit = validateAllPacks(REPO_ROOT);
    assert.equal(allAudit.ok, true, allAudit.violations.join('\n'));
    assert.ok(allAudit.packs.some((p) => p.packId === 'sovereign-ai-risk-dossier' && p.ok));
  });
});

describe('packs/sovereign-ai-risk-dossier — control pairs & four-state honesty', () => {
  it('negative vulnerable control: unrestricted shell/egress .mcp.json and missing oversight are reported ADVISORY with AIBOM, board brief, and SARIF 2.1.0', () => {
    withTempDir((tmp) => {
      const targetDir = path.join(tmp, 'vulnerable-agent');
      writeVulnerableFixture(targetDir);
      const loaded = loadValidatedPack(PACK_DIR, createCoreContext({ projectRoot: targetDir, repo: 'example/vulnerable-agent' }));
      const result = loaded.run({ targetDir, repo: 'example/vulnerable-agent', timestamp: FIXED_NOW });

      assert.equal(result.verdict, 'ADVISORY');
      assert.equal(result.summary.blockingCount, 0, 'no rule has measured standing, so nothing blocks');
      assert.equal(result.domains.agentPolicy, 'ADVISORY');
      assert.equal(result.domains.conformity, 'ADVISORY');
      const ruleIds = new Set(result.findings.map((f) => f.ruleId));
      for (const id of ['airisk-agent-policy-blocker', 'airisk-conformity-gap', 'airisk-inventory-oversight-gap', 'airisk-incident-readiness-gap']) {
        assert.ok(ruleIds.has(id), `expected ${id}`);
      }
      assert.equal(result.aibom.bomFormat, 'CycloneDX');
      assert.equal(result.aibom.specVersion, '1.6');
      assert.ok(result.aibom.components.length >= 2);
      assert.equal(result.boardBrief.verdict, 'ADVISORY');
      assert.match(result.boardBrief.markdownBrief, /Sovereign AI Risk Board Brief/);
      for (const fmt of ['md', 'html', 'json', 'sarif']) assert.equal(typeof result.reports[fmt], 'string');
      const sarifCheck = validateSarifReport(JSON.parse(result.reports.sarif));
      assert.equal(sarifCheck.valid, true, sarifCheck.errors.join('; '));
    });
  });

  it('positive hardened control: zero-egress least-privilege .mcp.json with governance, oversight, and attestation returns PASSED with 0 blocking findings', () => {
    withTempDir((tmp) => {
      const targetDir = path.join(tmp, 'hardened-agent');
      const coreCtx = createCoreContext({ projectRoot: targetDir, repo: 'example/hardened-sovereign-agent' });
      writeHardenedFixture(targetDir, coreCtx);
      const loaded = loadValidatedPack(PACK_DIR, coreCtx);
      const result = loaded.run({ targetDir, repo: 'example/hardened-sovereign-agent', timestamp: FIXED_NOW });

      assert.equal(result.verdict, 'PASSED');
      assert.equal(result.summary.blockingCount, 0);
      assert.equal(result.findings.length, 0);
      assert.equal(result.notChecked.length, 0);
      assert.equal(result.domains.agentPolicy, 'PASSED');
      assert.equal(result.domains.aiInventory, 'PASSED');
      assert.equal(result.domains.conformity, 'PASSED');
      assert.equal(result.domains.incidentReadiness, 'PASSED');
      assert.equal(result.boardBrief.grade, 'A');
      const sarifCheck = validateSarifReport(JSON.parse(result.reports.sarif));
      assert.equal(sarifCheck.valid, true, sarifCheck.errors.join('; '));
    });
  });

  it('empty directory control: returns NOT CHECKED and never fakes PASSED', () => {
    withTempDir((tmp) => {
      const emptyDir = path.join(tmp, 'empty-workspace');
      fs.mkdirSync(emptyDir, { recursive: true });
      const loaded = loadValidatedPack(PACK_DIR, createCoreContext({ projectRoot: emptyDir, repo: 'example/empty' }));
      const result = loaded.run({ targetDir: emptyDir, repo: 'example/empty', timestamp: FIXED_NOW });

      assert.equal(result.verdict, 'NOT CHECKED');
      assert.equal(result.findings.length, 0);
      assert.ok(result.notChecked.length >= 1);
      assert.equal(result.domains.agentPolicy, 'NOT CHECKED');
      assert.equal(result.domains.conformity, 'NOT CHECKED');
      assert.equal(result.boardBrief.grade, 'NOT CHECKED');
    });
  });
});

describe('packs/sovereign-ai-risk-dossier — review repairs (read-only review 2026-11-29)', () => {
  const runDir = (dir) => loadValidatedPack(PACK_DIR, createCoreContext({ projectRoot: dir, repo: 'example/x' })).run({ targetDir: dir, repo: 'example/x', timestamp: FIXED_NOW });
  const write = (dir, rel, c) => { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, c, 'utf8'); };

  it('no rule self-declares proven standing, and none is proven in rule-standing.json', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(PACK_DIR, 'pack.json'), 'utf8'));
    for (const rule of manifest.rules) assert.notEqual(rule.standing, 'proven', rule.id);
    const doc = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'website', 'app', 'data', 'rule-standing.json'), 'utf8'));
    const ids = new Set(manifest.rules.map((r) => r.id));
    assert.deepEqual(doc.rules.filter((r) => ids.has(r.ruleId) && r.standing === 'proven'), []);
  });

  it('incident-readiness gap is not a constant: silent on a repo with no AI/agent code, present on one with an agent manifest', () => {
    withTempDir((tmp) => {
      const plain = path.join(tmp, 'plain');
      write(plain, 'index.js', "'use strict';\nmodule.exports = 1;\n");
      write(plain, 'README.md', '# plain\n');
      const res = runDir(plain);
      assert.equal(res.findings.filter((f) => f.ruleId === 'airisk-incident-readiness-gap').length, 0);
      assert.equal(res.domains.incidentReadiness, 'NOT CHECKED');
      assert.equal(res.verdict, 'NOT CHECKED', 'a non-empty repo with no AI evidence must never read PASSED');
      assert.ok(res.notChecked.some((n) => n.reason === 'no AI/agent evidence in scope'));
      const agent = path.join(tmp, 'agent');
      write(agent, '.mcp.json', JSON.stringify({ mcpServers: { local: { command: 'npx', args: ['@gatetest/mcp-server@1.63.0'] } } }));
      assert.ok(runDir(agent).findings.some((f) => f.ruleId === 'airisk-incident-readiness-gap'));
    });
  });
});

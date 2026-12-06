'use strict';

// =============================================================================
// Mechanical proof verification & Doctrine 3 control pairs for P2.1d Wave 4
// (GT-F.322 — Multi-Cloud Azure & GCP Terraform standing promotion):
//   - reliability-corpus/verdicts/real-world-oss-2026-12-05-wave4.json
//   - docs/proofs/p2-1d-real-world-oss-2026-12-05.json
//   - website/app/data/rule-standing.json
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.join(__dirname, '..');
const standing = require(path.join(ROOT, 'src', 'core', 'rule-standing.js'));
const { ruleIdentity } = require(path.join(ROOT, 'src', 'core', 'rule-identity.js'));
const { TestResult } = require(path.join(ROOT, 'src', 'core', 'runner.js'));
const { GateTestConfig } = require(path.join(ROOT, 'src', 'core', 'config.js'));
const TerraformModule = require(path.join(ROOT, 'src', 'modules', 'terraform.js'));

const VERDICTS_PATH = path.join(ROOT, 'reliability-corpus', 'verdicts', 'real-world-oss-2026-12-05-wave4.json');
const PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'p2-1d-real-world-oss-2026-12-05.json');
const P21_PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'p2-1-real-world-oss-2026-12-03.json');
const P21B_PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'p2-1b-real-world-oss-2026-12-04.json');
const HOLDOUT_PATH = path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json');
const REAL_WORLD_PATH = path.join(ROOT, 'reliability-corpus', 'real-world.json');
const LEDGER_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');

const verdictDoc = JSON.parse(fs.readFileSync(VERDICTS_PATH, 'utf8'));
const proofDoc = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
const p21Doc = JSON.parse(fs.readFileSync(P21_PROOF_PATH, 'utf8'));
const p21bDoc = JSON.parse(fs.readFileSync(P21B_PROOF_PATH, 'utf8'));
const holdoutDoc = JSON.parse(fs.readFileSync(HOLDOUT_PATH, 'utf8'));
const realWorldDoc = JSON.parse(fs.readFileSync(REAL_WORLD_PATH, 'utf8'));
const ledger = JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8'));

const WAVE4_RULES = [
  'terraform:azure-storage-public-network',
  'terraform:azure-storage-public-blob',
  'terraform:azure-storage-weak-tls',
  'terraform:azure-nsg-open-admin',
  'terraform:gcp-firewall-open-admin',
];

function normUrl(u) {
  return String(u || '')
    .toLowerCase()
    .replace(/^https?:\/\/github\.com\//, '')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '');
}

async function tfRulesFired(files) {
  const dir = makeTempDir('gt-p2-1d-cp-');
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
  const mod = new TerraformModule();
  const res = new TestResult('terraform');
  await mod.run(res, new GateTestConfig(dir));
  return new Set((res.checks || []).filter((c) => !c.passed).map((c) => ruleIdentity(c)));
}

describe('P2.1d Wave 4 multi-cloud Terraform provenance integrity', () => {
  it('has 1:1 matching verdict and proof entries with public GitHub URLs and 40-hex SHAs', () => {
    assert.equal(verdictDoc.schemaVersion, 2);
    assert.equal(verdictDoc.source.kind, 'real-world-oss');
    assert.equal(verdictDoc.verdicts.length, proofDoc.findings.length);
    assert.ok(proofDoc.findings.length >= 600, 'expected >= 600 Wave 4 audited findings');
    assert.ok(proofDoc.repositories.length >= 150, 'expected >= 150 distinct OSS repos');

    const repoMap = new Map();
    for (const r of proofDoc.repositories) {
      assert.match(r.url, /^https:\/\/github\.com\/[^/]+\/[^/]+$/);
      assert.match(r.sha, /^[0-9a-f]{40}$/);
      assert.equal(r.origin, 'public-oss');
      assert.ok(!/^ccantynz\/|^crclabs-hq\//i.test(normUrl(r.url)), `builder repo forbidden: ${r.url}`);
      repoMap.set(r.slug, r);
    }

    for (let i = 0; i < verdictDoc.verdicts.length; i += 1) {
      const v = verdictDoc.verdicts[i];
      const f = proofDoc.findings[i];
      assert.equal(v.fingerprint, f.fingerprint);
      assert.equal(v.rule, f.rule);
      assert.equal(v.repo, f.repo);
      assert.ok(repoMap.has(f.repo));
      assert.ok(f.file && f.line >= 1 && f.snippet && f.reason);
    }
  });

  it('has zero overlap with holdout, real-world corpus, P2.1, and P2.1b repositories', () => {
    const forbidden = new Set([
      ...(holdoutDoc.repos || holdoutDoc).map((r) => normUrl(r.url || r.repo || r)),
      ...(realWorldDoc.repos || realWorldDoc).map((r) => normUrl(r.url || r.repo || r)),
      ...(p21Doc.repositories || []).map((r) => normUrl(r.url)),
      ...(p21bDoc.repositories || []).map((r) => normUrl(r.url)),
    ]);
    for (const r of proofDoc.repositories) {
      assert.ok(!forbidden.has(normUrl(r.url)), `overlap with existing corpus/holdout: ${r.url}`);
    }
  });

  it('enforces ADR-034 §3 MAX_PER_REPO = 5 and promotes all 5 Azure/GCP Terraform rules to proven', () => {
    const perRepoRule = new Map();
    for (const v of verdictDoc.verdicts) {
      if (v.verdict !== 'real') continue;
      const k = `${v.rule}|${v.repo}`;
      perRepoRule.set(k, (perRepoRule.get(k) || 0) + 1);
      assert.ok(perRepoRule.get(k) <= standing.MAX_PER_REPO, `per-repo TP cap exceeded for ${k}`);
    }
    const byRule = new Map(ledger.rules.map((r) => [r.ruleId, r]));
    for (const ruleId of WAVE4_RULES) {
      const entry = byRule.get(ruleId);
      assert.ok(entry, `missing ${ruleId} in rule-standing.json`);
      assert.equal(entry.standing, 'proven', `${ruleId} must earn proven standing`);
      assert.ok(entry.lowerBound >= 0.95, `${ruleId} lowerBound ${entry.lowerBound} < 0.95`);
      assert.ok(entry.fp / entry.n <= 0.05, `${ruleId} FP rate > 5%`);
    }
    assert.ok(ledger.counts.proven >= 12, `expected >= 12 proven rules, got ${ledger.counts.proven}`);
  });
});

describe('P2.1d Doctrine 3 control pairs for promoted Azure & GCP Terraform rules', () => {
  it('Azure storage: unhardened storage fires all 3 rules; hardened storage stays quiet', async () => {
    const bad = await tfRulesFired({
      'main.tf': [
        'resource "azurerm_storage_account" "open" {',
        '  name = "openacct"',
        '  resource_group_name = "rg"',
        '  location = "eastus"',
        '  account_tier = "Standard"',
        '  account_replication_type = "LRS"',
        '}',
      ].join('\n'),
    });
    assert.ok(bad.has('terraform:azure-storage-public-network'));
    assert.ok(bad.has('terraform:azure-storage-public-blob'));
    assert.ok(bad.has('terraform:azure-storage-weak-tls'));

    const good = await tfRulesFired({
      'main.tf': [
        'resource "azurerm_storage_account" "locked" {',
        '  name = "lockedacct"',
        '  resource_group_name = "rg"',
        '  location = "eastus"',
        '  account_tier = "Standard"',
        '  account_replication_type = "LRS"',
        '  public_network_access_enabled = false',
        '  allow_nested_items_to_be_public = false',
        '  min_tls_version = "TLS1_2"',
        '}',
      ].join('\n'),
    });
    assert.equal(good.has('terraform:azure-storage-public-network'), false);
    assert.equal(good.has('terraform:azure-storage-public-blob'), false);
    assert.equal(good.has('terraform:azure-storage-weak-tls'), false);
  });

  it('Azure NSG & GCP Firewall: world-open SSH fires; restricted CIDR stays quiet', async () => {
    const bad = await tfRulesFired({
      'net.tf': [
        'resource "azurerm_network_security_group" "bad" {',
        '  name = "bad-nsg"',
        '  security_rule {',
        '    name = "ssh"',
        '    priority = 100',
        '    direction = "Inbound"',
        '    access = "Allow"',
        '    protocol = "Tcp"',
        '    destination_port_range = "22"',
        '    source_address_prefix = "*"',
        '  }',
        '}',
        'resource "google_compute_firewall" "bad_fw" {',
        '  name = "bad-ssh"',
        '  network = "default"',
        '  allow { protocol = "tcp" ports = ["22"] }',
        '  source_ranges = ["0.0.0.0/0"]',
        '}',
      ].join('\n'),
    });
    assert.ok(bad.has('terraform:azure-nsg-open-admin'));
    assert.ok(bad.has('terraform:gcp-firewall-open-admin'));

    const good = await tfRulesFired({
      'net.tf': [
        'resource "azurerm_network_security_group" "good" {',
        '  name = "good-nsg"',
        '  security_rule {',
        '    name = "ssh"',
        '    priority = 100',
        '    direction = "Inbound"',
        '    access = "Allow"',
        '    protocol = "Tcp"',
        '    destination_port_range = "22"',
        '    source_address_prefix = "10.0.0.0/8"',
        '  }',
        '}',
        'resource "google_compute_firewall" "good_fw" {',
        '  name = "good-ssh"',
        '  network = "default"',
        '  allow { protocol = "tcp" ports = ["22"] }',
        '  source_ranges = ["10.0.0.0/8"]',
        '}',
      ].join('\n'),
    });
    assert.equal(good.has('terraform:azure-nsg-open-admin'), false);
    assert.equal(good.has('terraform:gcp-firewall-open-admin'), false);
  });
});

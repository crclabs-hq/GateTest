'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseTerraformAst } = require('../src/core/ast-hcl');
const { directoryContext } = require('../src/core/terraform-absent-defaults');
const { scanMultiCloud } = require('../src/core/terraform-multicloud-rules');

const ROOT = path.join(__dirname, '..');
const STANDING_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');
const LIB_STANDING_PATH = path.join(ROOT, 'lib', 'rule-standing.json');
const VERDICTS_PATH = path.join(ROOT, 'reliability-corpus', 'verdicts', 'p2-1ac-real-world-oss-2026-12-05.json');
const PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'p2-1ac-real-world-oss-2026-12-05.json');
const HOLDOUT_PATH = path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json');
const REAL_WORLD_PATH = path.join(ROOT, 'reliability-corpus', 'real-world.json');

const HELD_RULES = [
  'terraform:aws-neptune-unencrypted',
  'terraform:aws-neptune-no-iam-auth',
  'terraform:azure-aks-no-rbac',
  'terraform:alicloud-rds-open-security-ips',
  'terraform:alicloud-oss-public-acl',
];

function normSlug(s) {
  const m = String(s || '').match(/github\.com\/([^/\s]+\/[^/\s#?]+)/i);
  return (m ? m[1] : String(s || '')).replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '').toLowerCase();
}

function scanGkeBasicAuth(sources) {
  const list = Array.isArray(sources) ? sources : [sources];
  const asts = list.map((src) => parseTerraformAst(src));
  const ctx = list.length > 1 ? directoryContext(asts) : undefined;
  return asts.flatMap((ast) => ast.resources.flatMap((r) => scanMultiCloud(r, ast.env, ctx).filter((h) => h.id === 'gcp-gke-basic-auth')));
}

describe('P2.1ac Wave 29 standing proof — terraform:gcp-gke-basic-auth', () => {
  it('promotes terraform:gcp-gke-basic-auth to proven with WLB >= 0.95 and keeps lib/rule-standing.json synced', () => {
    const webRaw = fs.readFileSync(STANDING_PATH, 'utf8');
    const libRaw = fs.readFileSync(LIB_STANDING_PATH, 'utf8');
    assert.equal(webRaw, libRaw, 'lib/rule-standing.json must match website/app/data/rule-standing.json byte-for-byte');
    const ledger = JSON.parse(webRaw);
    const byId = new Map(ledger.rules.map((r) => [r.ruleId, r]));
    const gke = byId.get('terraform:gcp-gke-basic-auth');
    assert.ok(
      gke && gke.standing === 'proven' && gke.controlPair === true
      && gke.n >= 73 && gke.lowerBound >= 0.95 && gke.fp === 0 && gke.distinctRepos >= 50,
      `terraform:gcp-gke-basic-auth: ${JSON.stringify(gke)}`,
    );
    for (const heldId of HELD_RULES) {
      const row = byId.get(heldId);
      assert.ok(row && row.standing !== 'proven', `${heldId} must stay honestly held: ${JSON.stringify(row)}`);
    }
  });

  it('has zero holdout/real-world overlap, zero duplicate SHAs, <= 2 TP per repo, and pinned negative controls', () => {
    const vDoc = JSON.parse(fs.readFileSync(VERDICTS_PATH, 'utf8'));
    const pDoc = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
    const hSet = new Set((JSON.parse(fs.readFileSync(HOLDOUT_PATH, 'utf8')).repos || []).map((r) => normSlug(r.url || r.repo || r)));
    const rwSet = new Set((JSON.parse(fs.readFileSync(REAL_WORLD_PATH, 'utf8')).repos || []).map((r) => normSlug(r.url || r.repo || r)));
    assert.equal(vDoc.schemaVersion, 2);
    assert.deepEqual([...vDoc.apply].sort(), ['terraform:gcp-gke-basic-auth']);
    assert.ok(vDoc.verdicts.length >= 73);
    const counts = new Map();
    const verdictRepos = new Set();
    for (const v of vDoc.verdicts) {
      assert.equal(v.rule, 'terraform:gcp-gke-basic-auth');
      const slug = normSlug(v.repo);
      assert.ok(!hSet.has(slug), `holdout overlap: ${v.repo}`);
      assert.ok(!rwSet.has(slug), `real-world.json overlap: ${v.repo}`);
      verdictRepos.add(slug);
      const k = `${v.rule}\u0000${v.repo}`;
      const n = (counts.get(k) || 0) + 1;
      assert.ok(n <= 2, `cap exceeded: ${k}`);
      counts.set(k, n);
    }
    assert.ok(Array.isArray(pDoc.repositories) && pDoc.repositories.length >= 50);
    const seenShas = new Set();
    const seenSlugs = new Set();
    const negSlugs = new Set();
    for (const r of pDoc.repositories) {
      const slug = normSlug(r.slug);
      assert.equal(r.url, `https://github.com/${r.slug}`, `missing/mismatched explicit url: ${r.slug}`);
      assert.ok(/^[0-9a-f]{40}$/.test(r.sha), `bad sha: ${r.slug}`);
      assert.ok(!seenShas.has(r.sha.toLowerCase()), `duplicate commit SHA across repositories: ${r.sha} (${r.slug})`);
      assert.ok(!seenSlugs.has(slug), `duplicate repository slug: ${r.slug}`);
      assert.ok(!hSet.has(slug) && !rwSet.has(slug), `corpus overlap in proof repositories: ${r.slug}`);
      seenShas.add(r.sha.toLowerCase());
      seenSlugs.add(slug);
      if (r.role === 'negative-control') {
        assert.ok(!verdictRepos.has(slug), `negative-control overlaps verdict repo: ${r.slug}`);
        negSlugs.add(slug);
      }
    }
    for (const slug of verdictRepos) assert.ok(seenSlugs.has(slug), `verdict repo missing from proof repositories: ${slug}`);
    assert.ok(pDoc.negativeControls && pDoc.negativeControls.cleanRepos >= 12 && pDoc.negativeControls.falseBlocks === 0 && pDoc.negativeControls.unparsedFiles === 0);
    assert.equal(negSlugs.size, pDoc.negativeControls.cleanRepos, 'pinned negative-control count must match negativeControls.cleanRepos');
    const heldSet = new Set((pDoc.rulesHonestlyHeld || []).map((h) => h.ruleId));
    for (const heldId of HELD_RULES) assert.ok(heldSet.has(heldId), `missing held rule: ${heldId}`);
  });

  // control-pair: terraform:gcp-gke-basic-auth
  it('terraform:gcp-gke-basic-auth control pair + Terraform 0.11 interpolation & module-dir env regressions', () => {
    const unsafeCases = [
      'resource "google_container_cluster" "c" {\n  master_auth {\n    username = "admin"\n  }\n}',
      'variable "u" {\n  default = "admin"\n}\nresource "google_container_cluster" "c" {\n  master_auth {\n    username = "${var.u}"\n  }\n}',
      'resource "google_container_cluster" "c" {\n  master_auth {\n    username = "admin-${var.env}"\n  }\n}',
      [
        'variable "cluster_username" {\n  default = "admin"\n}',
        'resource "google_container_cluster" "c" {\n  master_auth {\n    username = "${var.cluster_username}"\n  }\n}',
      ],
    ];
    for (const src of unsafeCases) {
      assert.equal(scanGkeBasicAuth(src).length, 1, `expected 1 hit for:\n${JSON.stringify(src)}`);
    }

    const safeCases = [
      'resource "google_container_cluster" "c" {\n  master_auth {\n    username = ""\n    password = ""\n  }\n}',
      'variable "u" {\n  default = ""\n}\nresource "google_container_cluster" "c" {\n  master_auth {\n    username = "${var.u}"\n  }\n}',
      'resource "google_container_cluster" "c" {\n  master_auth {\n    username = "${var.cluster_master_username}"\n  }\n}',
      'resource "google_container_cluster" "c" {\n  master_auth {\n    username = "${trimspace(file("${var.secrets_directory}/container_cluster/username"))}"\n  }\n}',
      [
        'variable "username" {\n  default = ""\n}',
        'resource "google_container_cluster" "c" {\n  master_auth {\n    username = "${var.username}"\n  }\n}',
      ],
    ];
    for (const src of safeCases) {
      assert.equal(scanGkeBasicAuth(src).length, 0, `expected 0 hits for:\n${JSON.stringify(src)}`);
    }
  });
});

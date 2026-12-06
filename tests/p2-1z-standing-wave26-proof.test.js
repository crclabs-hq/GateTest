'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseTerraformAst } = require('../src/core/ast-hcl');
const { scanMultiCloud } = require('../src/core/terraform-multicloud-rules');

const ROOT = path.join(__dirname, '..');
const STANDING_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');
const LIB_STANDING_PATH = path.join(ROOT, 'lib', 'rule-standing.json');
const VERDICTS_PATH = path.join(ROOT, 'reliability-corpus', 'verdicts', 'p2-1z-real-world-oss-2026-12-05.json');
const PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'p2-1z-real-world-oss-2026-12-05.json');
const HOLDOUT_PATH = path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json');

function normSlug(s) {
  const m = String(s || '').match(/github\.com\/([^/\s]+\/[^/\s#?]+)/i);
  return (m ? m[1] : String(s || '')).replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '').toLowerCase();
}

function scanGcpSqlNoSsl(src) {
  const ast = parseTerraformAst(src);
  return ast.resources.flatMap((r) => scanMultiCloud(r, ast.env).filter((h) => h.id === 'gcp-sql-no-ssl'));
}

describe('P2.1z Wave 26 standing proof — terraform:gcp-sql-no-ssl', () => {
  it('promotes terraform:gcp-sql-no-ssl to proven with WLB >= 0.95 and keeps lib/rule-standing.json synced', () => {
    const webRaw = fs.readFileSync(STANDING_PATH, 'utf8');
    const libRaw = fs.readFileSync(LIB_STANDING_PATH, 'utf8');
    assert.equal(webRaw, libRaw, 'lib/rule-standing.json must match website/app/data/rule-standing.json byte-for-byte');
    const ledger = JSON.parse(webRaw);
    const byId = new Map(ledger.rules.map((r) => [r.ruleId, r]));
    const gcp = byId.get('terraform:gcp-sql-no-ssl');
    assert.ok(
      gcp && gcp.standing === 'proven' && gcp.controlPair === true
      && gcp.n >= 73 && gcp.lowerBound >= 0.95 && gcp.fp === 0 && gcp.distinctRepos >= 50,
      `terraform:gcp-sql-no-ssl: ${JSON.stringify(gcp)}`,
    );
    const ali = byId.get('terraform:alicloud-oss-public-acl');
    assert.ok(ali && ali.standing !== 'proven', `terraform:alicloud-oss-public-acl must stay honestly held: ${JSON.stringify(ali)}`);
  });

  it('has zero holdout overlap, pinned 40-hex SHAs, and <= 2 TP per (rule, repo)', () => {
    const vDoc = JSON.parse(fs.readFileSync(VERDICTS_PATH, 'utf8'));
    const pDoc = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
    const hSet = new Set((JSON.parse(fs.readFileSync(HOLDOUT_PATH, 'utf8')).repos || []).map((r) => normSlug(r.url || r.repo || r)));
    assert.equal(vDoc.schemaVersion, 2);
    assert.deepEqual([...vDoc.apply].sort(), ['terraform:gcp-sql-no-ssl']);
    assert.ok(vDoc.verdicts.length >= 73);
    const counts = new Map();
    for (const v of vDoc.verdicts) {
      assert.equal(v.rule, 'terraform:gcp-sql-no-ssl');
      assert.ok(!hSet.has(normSlug(v.repo)), `holdout overlap: ${v.repo}`);
      const k = `${v.rule}\u0000${v.repo}`;
      const n = (counts.get(k) || 0) + 1;
      assert.ok(n <= 2, `cap exceeded: ${k}`);
      counts.set(k, n);
    }
    assert.ok(Array.isArray(pDoc.repositories) && pDoc.repositories.length >= 50);
    for (const r of pDoc.repositories) {
      assert.ok(/^[0-9a-f]{40}$/.test(r.sha) && !hSet.has(normSlug(r.url || r.slug)), `bad repo entry: ${r.slug}`);
    }
    assert.ok(
      Array.isArray(pDoc.rulesHonestlyHeld)
      && pDoc.rulesHonestlyHeld.some((h) => h.ruleId === 'terraform:alicloud-oss-public-acl'),
      'alicloud-oss-public-acl must be recorded as honestly held',
    );
  });

  // control-pair: terraform:gcp-sql-no-ssl
  it('terraform:gcp-sql-no-ssl control pair + Google provider v5/v6 ssl_mode precedence regressions', () => {
    const unsafeCases = [
      'resource "google_sql_database_instance" "d" {\n  settings {\n    ip_configuration {\n      require_ssl = false\n    }\n  }\n}',
      'resource "google_sql_database_instance" "d" {\n  settings {\n    ip_configuration {\n      ssl_mode = "ALLOW_UNENCRYPTED_AND_ENCRYPTED"\n    }\n  }\n}',
      'resource "google_sql_database_instance" "d" {\n  settings {\n    ip_configuration {\n      require_ssl = true\n      ssl_mode    = "ALLOW_UNENCRYPTED_AND_ENCRYPTED"\n    }\n  }\n}',
      'resource "google_sql_database_instance" "d" {\n  settings {\n    ip_configuration {\n      ssl_mode    = null\n      require_ssl = false\n    }\n  }\n}',
    ];
    for (const src of unsafeCases) {
      const hits = scanGcpSqlNoSsl(src);
      assert.equal(hits.length, 1, `expected 1 hit for:\n${src}`);
    }
    // Line reporting check: ssl_mode override reports ssl_mode line, not require_ssl line
    const overrideHits = scanGcpSqlNoSsl(unsafeCases[2]);
    assert.equal(overrideHits[0].line, 5);

    const safeCases = [
      'resource "google_sql_database_instance" "d" {\n  settings {\n    ip_configuration {\n      require_ssl = true\n    }\n  }\n}',
      'resource "google_sql_database_instance" "d" {\n  settings {\n    ip_configuration {\n      require_ssl = false\n      ssl_mode    = "ENCRYPTED_ONLY"\n    }\n  }\n}',
      'resource "google_sql_database_instance" "d" {\n  settings {\n    ip_configuration {\n      require_ssl = false\n      ssl_mode    = "TRUSTED_CLIENT_CERTIFICATE_REQUIRED"\n    }\n  }\n}',
      'resource "google_sql_database_instance" "d" {\n  settings {\n    ip_configuration {\n      require_ssl = false\n      ssl_mode    = var.ssl_mode\n    }\n  }\n}',
    ];
    for (const src of safeCases) {
      assert.equal(scanGcpSqlNoSsl(src).length, 0, `expected 0 hits for:\n${src}`);
    }
  });
});

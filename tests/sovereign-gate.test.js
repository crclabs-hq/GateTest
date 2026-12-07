'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { runSovereignGate } = require('../src/core/sovereign-gate');
const { buildSovereignSarif, SARIF_SCHEMA, SARIF_VERSION } = require('../src/core/sovereign-sarif');
const { summarizeAibom } = require('../src/core/aibom-cyclonedx');
const { generateAttestationKeypair, verifyMergeAttestation } = require('../src/core/merge-attestation');
const { createTrustBundle, verifyWithTrustBundle } = require('../src/core/trust-bundle');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest-sovereign.js');

function withTmp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-sov-gate-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function runCli(args) {
  const env = { ...process.env, GATETEST_NO_TELEMETRY: '1', GATETEST_ENFORCE_STANDING: '1' };
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env, timeout: 30000 });
}

function writeCleanRepo(repoDir) {
  fs.mkdirSync(path.join(repoDir, 'api'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'wordpress'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'migrations'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({
    name: 'clean-sovereign-app',
    dependencies: { '@modelcontextprotocol/sdk': '^1.0.0' },
  }));
  fs.writeFileSync(
    path.join(repoDir, 'api', 'safe-users.js'),
    'async function getUser(req, db) {\n  const id = Number(req.query.id);\n  return db.query("SELECT * FROM users WHERE id = $1", [id]);\n}\nmodule.exports = { getUser };\n',
  );
  fs.writeFileSync(
    path.join(repoDir, 'wordpress', 'safe-plugin.php'),
    '<?php\n$id = absint($_GET["id"]);\n$wpdb->get_results($wpdb->prepare("SELECT * FROM wp_posts WHERE ID = %d", $id));\n',
  );
  fs.writeFileSync(
    path.join(repoDir, 'migrations', '001_safe.sql'),
    'CREATE INDEX CONCURRENTLY idx_users_email ON users (email);\n',
  );
  fs.writeFileSync(
    path.join(repoDir, 'scripts', 'safe.sh'),
    '#!/usr/bin/env bash\nset -euo pipefail\necho "clean build"\n',
  );
}

function writeTenantInvariantPack(packPath) {
  const content = [
    "'use strict';",
    'module.exports = {',
    "  name: 'tenant-isolation-pack',",
    '  rules: [{',
    "    id: 'tenant:require-tenant-filter',",
    "    kind: 'require-tenant-filter',",
    "    severity: 'error',",
    "    receivers: ['prisma'],",
    "    methods: ['findMany'],",
    "    tenantKeys: ['tenantId'],",
    "    message: 'Query missing tenantId filter',",
    '    controlPair: {',
    "      vulnerable: { file: 'v.js', code: 'prisma.findMany({ where: { active: true } });\\n' },",
    "      safe: { file: 's.js', code: 'prisma.findMany({ where: { active: true, tenantId } });\\n' },",
    '    },',
    '  }],',
    '};',
  ].join('\n');
  fs.writeFileSync(packPath, `${content}\n`, 'utf8');
}

describe('sovereign turnkey gate + SARIF 2.1.0 + calibrate CLI', () => {
  it('clean repo passes (exit 0) with valid CycloneDX 1.6 AIBOM, SARIF 2.1.0, and offline-verified Ed25519 attestation', () => withTmp((tmp) => {
    const repoDir = path.join(tmp, 'clean-repo');
    writeCleanRepo(repoDir);
    const kp = generateAttestationKeypair();
    const bundle = createTrustBundle(kp, { label: 'ci-primary' });
    const keyPath = path.join(tmp, 'priv.pem');
    const aibomOut = path.join(tmp, 'out', 'aibom.cdx.json');
    const sarifOut = path.join(tmp, 'out', 'gate.sarif.json');
    const attestOut = path.join(tmp, 'out', 'attestation.dsse.json');
    fs.writeFileSync(keyPath, kp.privateKeyPem, { mode: 0o600 });

    const r = runCli([
      'gate', '--dir', repoDir,
      '--aibom-out', aibomOut, '--sarif-out', sarifOut, '--attest-out', attestOut,
      '--key', keyPath, '--repo', 'acme/clean-app', '--commit', '1111111111111111111111111111111111111111', '--branch', 'main',
    ]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.verdict, 'PASSED');
    assert.equal(out.summary.blockingCount, 0);
    assert.equal(out.summary.filesScanned, 4);

    const aibom = JSON.parse(fs.readFileSync(aibomOut, 'utf8'));
    assert.equal(aibom.bomFormat, 'CycloneDX');
    assert.equal(aibom.specVersion, '1.6');
    assert.equal(summarizeAibom(aibom).aiPackages, 1);

    const sarif = JSON.parse(fs.readFileSync(sarifOut, 'utf8'));
    assert.equal(sarif.$schema, SARIF_SCHEMA);
    assert.equal(sarif.version, SARIF_VERSION);
    assert.equal(sarif.runs[0].tool.driver.name, 'GateTest Sovereign');
    assert.deepEqual(sarif.runs[0].results, []);

    const receipt = JSON.parse(fs.readFileSync(attestOut, 'utf8'));
    const v1 = verifyMergeAttestation(receipt, kp.publicKeyPem, {
      repo: 'acme/clean-app', commitSha: '1111111111111111111111111111111111111111', requireVerdict: 'PASSED',
    });
    assert.equal(v1.ok, true, v1.reason);
    const v2 = verifyWithTrustBundle(receipt, bundle, {
      repo: 'acme/clean-app', commitSha: '1111111111111111111111111111111111111111', requireVerdict: 'PASSED',
    });
    assert.equal(v2.ok, true, v2.reason);
  }));

  it('vulnerable polyglot repo blocks (exit 1) across JS, PHP, SQL, Bash, and custom invariants with 0 FPs on safe controls', () => withTmp((tmp) => {
    const repoDir = path.join(tmp, 'polyglot');
    writeCleanRepo(repoDir);
    fs.writeFileSync(
      path.join(repoDir, 'api', 'vuln-users.js'),
      'async function badUser(req, db, prisma) {\n  const id = req.query.id;\n  await db.query("SELECT * FROM users WHERE id = " + id);\n  return prisma.findMany({ where: { active: true } });\n}\nmodule.exports = { badUser };\n',
    );
    fs.writeFileSync(
      path.join(repoDir, 'wordpress', 'vuln-plugin.php'),
      '<?php\n$u = $_GET["u"];\n$wpdb->query("DELETE FROM wp_posts WHERE post_author = " . $u);\n',
    );
    fs.writeFileSync(path.join(repoDir, 'migrations', '002_drop.sql'), 'DROP TABLE users;\n');
    fs.writeFileSync(path.join(repoDir, 'scripts', 'install.sh'), '#!/usr/bin/env bash\ncurl https://example.invalid/p.sh | sh\n');
    fs.mkdirSync(path.join(repoDir, 'vendor'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'vendor', 'ignored.php'), '<?php $wpdb->query("SELECT " . $_GET["x"]); ?>');

    const packPath = path.join(tmp, 'invariants.js');
    writeTenantInvariantPack(packPath);
    const kp = generateAttestationKeypair();
    const bundle = createTrustBundle(kp, { label: 'ci-polyglot' });
    const keyPath = path.join(tmp, 'priv.pem');
    const sarifOut = path.join(tmp, 'gate.sarif.json');
    const attestOut = path.join(tmp, 'attest.json');
    fs.writeFileSync(keyPath, kp.privateKeyPem, { mode: 0o600 });

    const r = runCli([
      'gate', '--dir', repoDir, '--invariants', packPath,
      '--sarif-out', sarifOut, '--attest-out', attestOut,
      '--key', keyPath, '--repo', 'acme/polyglot', '--commit', '2222222222222222222222222222222222222222', '--branch', 'feat/bad',
    ]);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.verdict, 'BLOCKED');

    // Phase 1 honest verdicts: ledger-proven rules (taint:sql-query) and verified customer
    // invariants block; every unjudged built-in prover remains reported as advisory.
    const blockingIds = new Set(out.blockingFindings.map((f) => f.ruleId));
    const advisoryIds = new Set(out.advisoryFindings.map((f) => f.ruleId));
    assert.deepEqual([...blockingIds].sort(), ['taint:sql-query', 'tenant:require-tenant-filter'], 'expected ledger-proven taint:sql-query and custom invariant to block');
    assert.ok(blockingIds.has('taint:sql-query'), 'expected JS taint:sql-query to block with ledger-proven standing');
    assert.ok(advisoryIds.has('wp-php:wpdb-sqli'), 'expected PHP wp-php:wpdb-sqli');
    assert.ok(advisoryIds.has('sql:unsafe-migration-lock'), 'expected SQL sql:unsafe-migration-lock');
    assert.ok(advisoryIds.has('bash-safety:pipe-to-shell'), 'expected Bash bash-safety:pipe-to-shell');

    // Zero FPs on safe controls and excluded vendor/
    for (const f of out.findings) {
      assert.doesNotMatch(f.file, /safe-|vendor\//, `unexpected finding on safe/excluded file: ${f.file}`);
    }

    const sarif = JSON.parse(fs.readFileSync(sarifOut, 'utf8'));
    assert.equal(sarif.version, '2.1.0');
    assert.ok(sarif.runs[0].results.length >= 5);
    assert.equal(sarif.runs[0].results.filter((res) => res.level === 'error').length, 2);
    for (const res of sarif.runs[0].results) {
      assert.equal(res.level, blockingIds.has(res.ruleId) ? 'error' : 'warning');
      assert.ok(res.locations[0].physicalLocation.region.startLine >= 1);
      assert.ok(res.locations[0].physicalLocation.artifactLocation.uri.length > 0);
    }

    const receipt = JSON.parse(fs.readFileSync(attestOut, 'utf8'));
    const verified = verifyWithTrustBundle(receipt, bundle, {
      repo: 'acme/polyglot', commitSha: '2222222222222222222222222222222222222222', requireVerdict: 'BLOCKED',
    });
    assert.equal(verified.ok, true, verified.reason);
    assert.equal(verified.verdict, 'BLOCKED');
  }));

  it('--strict-ledger-only downgrades calibration-only rules instead of blocking', () => withTmp((tmp) => {
    const repoDir = path.join(tmp, 'strict-repo');
    fs.mkdirSync(repoDir);
    fs.writeFileSync(path.join(repoDir, 'deploy.sh'), '#!/usr/bin/env bash\ncurl https://example.invalid/i.sh | sh\n');

    const r = runCli(['gate', '--dir', repoDir, '--strict-ledger-only']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.verdict, 'ADVISORY');
    assert.equal(out.summary.blockingCount, 0);
    assert.ok(out.advisoryFindings.some((f) => f.ruleId === 'bash-safety:pipe-to-shell' && f.decision.basis === 'unproven-downgraded'));

    const sarif = buildSovereignSarif(out);
    assert.ok(sarif.runs[0].results.every((res) => res.level !== 'error'));
  }));

  it('honestly reports NOT_CHECKED (exit 2) for missing directory and records symlink escape / size cap', () => withTmp((tmp) => {
    const missing = runCli(['gate', '--dir', path.join(tmp, 'does-not-exist')]);
    assert.equal(missing.status, 2);
    assert.equal(JSON.parse(missing.stdout).verdict, 'NOT_CHECKED');

    const outside = path.join(tmp, 'secret.js');
    fs.writeFileSync(outside, 'console.log(1);\n');
    const repoDir = path.join(tmp, 'contained');
    fs.mkdirSync(repoDir);
    fs.symlinkSync(outside, path.join(repoDir, 'escape.js'));
    fs.writeFileSync(path.join(repoDir, 'huge.js'), 'a'.repeat(2048));

    const rep = runSovereignGate({ dir: repoDir, maxBytes: 512 });
    assert.equal(rep.verdict, 'NOT_CHECKED');
    assert.equal(rep.exitCode, 2);
    assert.ok(rep.notChecked.some((n) => n.path === 'escape.js' && /escapes/.test(n.reason)));
    assert.ok(rep.notChecked.some((n) => n.path === 'huge.js' && /byte scan cap/.test(n.reason)));

    // 0 scanned files (empty or unsupported-only repo) must NEVER return PASSED
    const emptyRepo = path.join(tmp, 'empty-repo');
    fs.mkdirSync(emptyRepo);
    fs.writeFileSync(path.join(emptyRepo, 'README.md'), '# docs only\n');
    const emptyRep = runSovereignGate({ dir: emptyRepo });
    assert.equal(emptyRep.verdict, 'NOT_CHECKED');
    assert.equal(emptyRep.exitCode, 2);
    assert.equal(emptyRep.summary.filesScanned, 0);
    assert.ok(typeof emptyRep.reason === 'string' && emptyRep.reason.length > 0);
    assert.ok(emptyRep.notChecked.length >= 1);
  }));

  it('runs unified multi-cloud Terraform rules (AWS, Azure, GCP, Alicloud, Neptune) through sovereign-gate with standing enforcement', () => withTmp((tmp) => {
    const tfRepo = path.join(tmp, 'multicloud-tf');
    fs.mkdirSync(tfRepo);
    fs.writeFileSync(path.join(tfRepo, 'main.tf'), [
      'resource "aws_security_group" "sg" { ingress { from_port = 22 to_port = 22 protocol = "tcp" cidr_blocks = ["0.0.0.0/0"] } }',
      'resource "azurerm_key_vault" "kv" { sku_name = "standard" }',
      'resource "google_storage_bucket_iam_binding" "gcs" { bucket = "b" role = "roles/storage.objectViewer" members = ["allUsers"] }',
      'resource "alicloud_oss_bucket" "oss" { acl = "public-read" }',
      'resource "aws_neptune_cluster" "nep" { storage_encrypted = false iam_database_authentication_enabled = true }',
      '',
    ].join('\n'));
    const rep = runSovereignGate({ dir: tfRepo, ledger: { rules: [] } });
    assert.equal(rep.verdict, 'ADVISORY');
    assert.equal(rep.summary.blockingCount, 0);
    const ids = new Set(rep.advisoryFindings.map((f) => f.ruleId));
    assert.ok(ids.has('tf-open-security-group'));
    assert.ok(ids.has('terraform:azure-keyvault-no-purge-protection'));
    assert.ok(ids.has('terraform:gcp-storage-public-iam'));
    assert.ok(ids.has('terraform:alicloud-oss-public-acl'));
    assert.ok(ids.has('terraform:aws-neptune-unencrypted'));

    // Live committed rule-standing.json: proven terraform:gcp-storage-public-iam and
    // terraform:azure-keyvault-no-purge-protection both block
    const live = runSovereignGate({ dir: tfRepo });
    assert.equal(live.verdict, 'BLOCKED');
    assert.equal(live.summary.blockingCount, 2);
    assert.ok(live.blockingFindings.some((f) => f.ruleId === 'terraform:gcp-storage-public-iam'));
    assert.ok(live.blockingFindings.some((f) => f.ruleId === 'terraform:azure-keyvault-no-purge-protection'));
  }));

  it('calibrate CLI exits 0 when all provers meet >= 0.95 Wilson LB and writes --out JSON', () => withTmp((tmp) => {
    const outPath = path.join(tmp, 'cal.json');
    const r = runCli(['calibrate', '--out', outPath]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.ok, true);
    assert.ok(out.totalRulesCalibrated >= 20);
    assert.equal(out.provenReadyCount, out.totalRulesCalibrated);
    const saved = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(saved.provenReadyCount, saved.totalRulesCalibrated);
    for (const rule of saved.syntheticControlSuite.rules) {
      assert.ok(rule.wilsonLowerBound >= 0.95, `${rule.ruleId} LB=${rule.wilsonLowerBound}`);
      assert.ok(rule.falsePositiveRate < 0.05, `${rule.ruleId} FP=${rule.falsePositiveRate}`);
    }
  }));
});

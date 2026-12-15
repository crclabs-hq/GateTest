'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const PACK_DIR = path.join(REPO_ROOT, 'packs', 'polyglot-appsec');
const AUDIT_BIN = path.join(REPO_ROOT, 'scripts', 'lib', 'first-party-audit-cli.js');

const { validatePackDirectory, validateAllPacks, loadValidatedPack } = require('../packs/_sdk/pack-contract');
const { createCoreContext, validateSarifReport } = require('../src/core/pack-context');
const { generateAttestationKeypair, verifyMergeAttestation } = require('../src/core/merge-attestation');

const EXPECTED_FRAMEWORKS = ['ISO27001', 'PCI-DSS-4.0', 'HIPAA', 'EU-CRA', 'EU-AI-ACT'];
const FIXED_NOW = '2026-11-28T00:00:00.000Z';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-polyglot-appsec-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

function writeVulnerablePolyglotFixture(dir) {
  // 1. Go: dynamic SQL concatenation + *_test.go that must be skipped
  writeFile(dir, 'services/go/handler.go', [
    'package main',
    'import ("database/sql"; "net/http")',
    'func fetchAccount(db *sql.DB, r *http.Request) {',
    '  id := r.URL.Query().Get("id")',
    '  _, _ = db.Query("SELECT name FROM accounts WHERE id = " + id)',
    '}',
    '',
  ].join('\n'));
  writeFile(dir, 'services/go/handler_test.go', [
    'package main',
    'import "crypto/tls"',
    'func makeTestTls() *tls.Config {',
    '  return &tls.Config{InsecureSkipVerify: true}',
    '}',
    '',
  ].join('\n'));

  // 2. Rust: shell command injection via Command::new("sh").arg("-c").arg(user_cmd)
  writeFile(dir, 'services/rust/src/lib.rs', [
    'use std::process::Command;',
    'pub fn run_task(user_cmd: &str) {',
    '    let _ = Command::new("sh").arg("-c").arg(user_cmd).status();',
    '}',
    '',
  ].join('\n'));

  // 3. Java: SQL injection via string concatenation
  writeFile(dir, 'services/java/OrdersRepo.java', [
    'import java.sql.Statement;',
    'public class OrdersRepo {',
    '  public void findOrder(Statement stmt, String orderName) throws Exception {',
    '    stmt.executeQuery("SELECT id FROM orders WHERE name = \'" + orderName + "\'");',
    '  }',
    '}',
    '',
  ].join('\n'));

  // 4. C#: SQL injection via interpolated string in SqlCommand
  writeFile(dir, 'services/dotnet/OrdersRepo.cs', [
    'using System.Data.SqlClient;',
    'public class OrdersRepo {',
    '  public SqlCommand BuildLookup(string orderName) {',
    '    return new SqlCommand($"SELECT id FROM orders WHERE name = \'{orderName}\'");',
    '  }',
    '}',
    '',
  ].join('\n'));

  // 5. Python: Flask request.args tainted SQL execute
  writeFile(dir, 'services/python/views.py', [
    'def get_order(request, cursor):',
    '    order_id = request.args.get("id")',
    '    cursor.execute(f"SELECT name FROM orders WHERE id = {order_id}")',
    '',
  ].join('\n'));

  // 6. JS/TS: Express req.query tainted SQL query
  writeFile(dir, 'services/node/handler.js', [
    'function getOrder(req, db) {',
    '  const orderId = req.query.id;',
    '  return db.query("SELECT id FROM orders WHERE id = " + orderId);',
    '}',
    'module.exports = { getOrder };',
    '',
  ].join('\n'));
}

function writeHardenedPolyglotFixture(dir) {
  // 1. Go: parameterized query + *_test.go skipped
  writeFile(dir, 'services/go/handler.go', [
    'package main',
    'import ("database/sql"; "net/http")',
    'func fetchAccount(db *sql.DB, r *http.Request) {',
    '  id := r.URL.Query().Get("id")',
    '  _, _ = db.Query("SELECT name FROM accounts WHERE id = $1", id)',
    '}',
    '',
  ].join('\n'));
  writeFile(dir, 'services/go/handler_test.go', [
    'package main',
    'import "os/exec"',
    'func runTestHelper(arg string) {',
    '  _ = exec.Command("sh", "-c", arg)',
    '}',
    '',
  ].join('\n'));

  // 2. Rust: literal Command args (no shell wrapper, no unsafe, no SQL format!)
  writeFile(dir, 'services/rust/src/lib.rs', [
    'use std::process::Command;',
    'pub fn check_version() {',
    '    let _ = Command::new("rustc").arg("--version").status();',
    '}',
    '',
  ].join('\n'));

  // 3. Java: PreparedStatement with bound parameter
  writeFile(dir, 'services/java/OrdersRepo.java', [
    'import java.sql.Connection;',
    'import java.sql.PreparedStatement;',
    'public class OrdersRepo {',
    '  public void findOrder(Connection conn, String orderName) throws Exception {',
    '    PreparedStatement ps = conn.prepareStatement("SELECT id FROM orders WHERE name = ?");',
    '    ps.setString(1, orderName);',
    '    ps.executeQuery();',
    '  }',
    '}',
    '',
  ].join('\n'));

  // 4. C#: parameterized SqlCommand
  writeFile(dir, 'services/dotnet/OrdersRepo.cs', [
    'using System.Data.SqlClient;',
    'public class OrdersRepo {',
    '  public SqlCommand BuildLookup(string orderName) {',
    '    var cmd = new SqlCommand("SELECT id FROM orders WHERE name = @name");',
    '    cmd.Parameters.AddWithValue("@name", orderName);',
    '    return cmd;',
    '  }',
    '}',
    '',
  ].join('\n'));

  // 5. Python: numeric sanitized parameter + bound query args
  writeFile(dir, 'services/python/views.py', [
    'def get_order(request, cursor):',
    '    order_id = int(request.args.get("id"))',
    '    cursor.execute("SELECT name FROM orders WHERE id = %s", (order_id,))',
    '',
  ].join('\n'));

  // 6. JS/TS: numeric sanitization + parameterized SQL query
  writeFile(dir, 'services/node/handler.js', [
    'function getOrder(req, db) {',
    '  const orderId = Number(req.query.id);',
    '  return db.query("SELECT id FROM orders WHERE id = $1", [orderId]);',
    '}',
    'module.exports = { getOrder };',
    '',
  ].join('\n'));
}

// A roll-up has no file and no line, is advisory, never blocks, and never mentions SOC 2 (no SOC 2 mapping in any tier).
function assertRollupsHonest(result) {
  for (const r of result.rollups || []) {
    assert.equal('file' in r, false, 'roll-up must not carry a file');
    assert.equal('line' in r, false, 'roll-up must not carry a line');
    assert.equal(r.decision.effect, 'warn');
    assert.ok(r.derivedFrom && r.derivedFrom.total >= 1, 'a roll-up of nothing is not a finding');
    assert.doesNotMatch(JSON.stringify(r), /SOC ?2/i);
  }
}

describe('packs/polyglot-appsec — contract compliance', () => {
  it('passes validatePackDirectory (<= 450 LOC, zero violations) and validateAllPacks', () => {
    const dirAudit = validatePackDirectory(PACK_DIR);
    assert.equal(dirAudit.ok, true, dirAudit.violations.join('\n'));
    assert.deepEqual(dirAudit.violations, []);
    assert.equal(dirAudit.packId, 'polyglot-appsec');
    assert.ok(dirAudit.loc > 0 && dirAudit.loc <= 450, `expected <= 450 effective LOC, got ${dirAudit.loc}`);
    assert.equal(dirAudit.manifest.zeroEgress, true);
    assert.equal(dirAudit.manifest.standingThreshold, 0.95);
    assert.deepEqual(dirAudit.manifest.requiredCoreParsers, ['go', 'rust', 'java', 'python', 'js-ts']);
    assert.deepEqual(dirAudit.manifest.reportTemplates, ['md', 'html', 'json', 'sarif']);

    const allAudit = validateAllPacks(REPO_ROOT);
    assert.equal(allAudit.ok, true, allAudit.violations.join('\n'));
    assert.ok(allAudit.packs.some((p) => p.packId === 'polyglot-appsec' && p.ok));
  });
});

describe('packs/polyglot-appsec — positive, negative, and honesty controls', () => {
  it('positive control: vulnerable Go, Rust, Java, C#, Python, and JS/TS return BLOCKED + 6-framework compliance mappings', () => {
    withTempDir((tmp) => {
      const fixtureDir = path.join(tmp, 'vuln-polyglot');
      writeVulnerablePolyglotFixture(fixtureDir);

      const loaded = loadValidatedPack(PACK_DIR, createCoreContext({ projectRoot: fixtureDir, repo: 'example/vuln-polyglot' }));
      const result = loaded.run({ targetDir: fixtureDir, repo: 'example/vuln-polyglot', timestamp: FIXED_NOW });

      assert.equal(result.verdict, 'BLOCKED');
      assert.equal(result.domains.go, 'BLOCKED');
      assert.equal(result.domains.rust, 'BLOCKED');
      assert.equal(result.domains.java, 'BLOCKED');
      assert.equal(result.domains.csharp, 'BLOCKED');
      assert.equal(result.domains.python, 'BLOCKED');
      assert.equal(result.domains.jsTs, 'BLOCKED');

      const ruleIds = new Set(result.findings.map((f) => f.ruleId));
      assert.ok(ruleIds.has('polyglot-go-ast-security'), 'expected Go AST finding');
      assert.ok(ruleIds.has('polyglot-rust-ast-security'), 'expected Rust AST finding');
      assert.ok(ruleIds.has('polyglot-java-ast-security'), 'expected Java AST finding');
      assert.ok(ruleIds.has('polyglot-csharp-ast-security'), 'expected C# AST finding');
      assert.ok(ruleIds.has('polyglot-python-ast-security'), 'expected Python AST finding');
      assert.ok(ruleIds.has('polyglot-jsts-cfg-taint'), 'expected JS/TS CFG taint finding');
      assert.ok(((result.rollups) || []).some((r) => r.ruleId === 'compliance-framework-gap'), 'expected a run-level roll-up');
      assert.ok(!result.findings.some((f) => f.ruleId === 'compliance-framework-gap'), 'a roll-up is never a located finding');
      assertRollupsHonest(result);

      assert.equal(
        result.findings.some((f) => f.file.endsWith('_test.go')),
        false,
        'expected *_test.go files to be skipped by Go domain evaluator',
      );

      const mappedFrameworks = result.scorecard.frameworks.map((fw) => fw.id);
      assert.deepEqual(mappedFrameworks, EXPECTED_FRAMEWORKS);
      assert.ok(result.scorecard.frameworks.every((fw) => fw.blockedControls.length > 0));
      assert.ok(result.correlated && result.correlated.summary.blockingCount >= 6);
      assert.match(result.scorecard.audiences['plain-english'].markdown, /Polyglot Application Security Summary/);
      assert.match(result.scorecard.audiences.auditor.markdown, /Unified Compliance Verification Dossier/);

      const sarifCheck = validateSarifReport(JSON.parse(result.reports.sarif));
      assert.equal(sarifCheck.valid, true, sarifCheck.errors.join('; '));
    });
  });

  it('negative control: hardened Go, Rust, Java, C#, Python, and JS/TS return PASSED with 0 blocking findings', () => {
    withTempDir((tmp) => {
      const fixtureDir = path.join(tmp, 'hardened-polyglot');
      writeHardenedPolyglotFixture(fixtureDir);

      const loaded = loadValidatedPack(PACK_DIR, createCoreContext({ projectRoot: fixtureDir, repo: 'example/hardened-polyglot' }));
      const result = loaded.run({ targetDir: fixtureDir, repo: 'example/hardened-polyglot', timestamp: FIXED_NOW });

      assert.equal(result.verdict, 'PASSED');
      assert.equal(result.summary.blockingCount, 0);
      assert.equal(result.findings.length, 0);
      assert.equal(result.notChecked.length, 0);
      assert.equal(result.domains.go, 'PASSED');
      assert.equal(result.domains.rust, 'PASSED');
      assert.equal(result.domains.java, 'PASSED');
      assert.equal(result.domains.csharp, 'PASSED');
      assert.equal(result.domains.python, 'PASSED');
      assert.equal(result.domains.jsTs, 'PASSED');
      assert.deepEqual(result.scorecard.frameworks.map((fw) => fw.id), EXPECTED_FRAMEWORKS);

      const sarifCheck = validateSarifReport(JSON.parse(result.reports.sarif));
      assert.equal(sarifCheck.valid, true, sarifCheck.errors.join('; '));
    });
  });

  it('honesty control: empty or unrelated directory returns NOT CHECKED across all 6 domains and never fakes PASSED', () => {
    withTempDir((tmp) => {
      const emptyDir = path.join(tmp, 'empty-repo');
      fs.mkdirSync(emptyDir, { recursive: true });
      writeFile(emptyDir, 'README.md', '# Documentation Only\n');

      const loaded = loadValidatedPack(PACK_DIR, createCoreContext({ projectRoot: emptyDir, repo: 'example/docs-only' }));
      const result = loaded.run({ targetDir: emptyDir, repo: 'example/docs-only', timestamp: FIXED_NOW });

      assert.equal(result.verdict, 'NOT CHECKED');
      assert.equal(result.findings.length, 0);
      assert.ok(result.notChecked.length >= 1);
      assert.equal(result.domains.go, 'NOT CHECKED');
      assert.equal(result.domains.rust, 'NOT CHECKED');
      assert.equal(result.domains.java, 'NOT CHECKED');
      assert.equal(result.domains.csharp, 'NOT CHECKED');
      assert.equal(result.domains.python, 'NOT CHECKED');
      assert.equal(result.domains.jsTs, 'NOT CHECKED');
    });
  });
});

describe('packs/polyglot-appsec — CLI end-to-end with SARIF 2.1.0 + Ed25519 DSSE attestation', () => {
  it('runs bin/gatetest-audit.js --profile=polyglot-appsec --format=md,html,json,sarif --attest on hardened & vulnerable repos', () => {
    withTempDir((tmp) => {
      const hardenedDir = path.join(tmp, 'cli-hardened');
      const hardenedOut = path.join(tmp, 'out-hardened');
      const vulnDir = path.join(tmp, 'cli-vuln');
      const vulnOut = path.join(tmp, 'out-vuln');
      const attestKeys = generateAttestationKeypair();
      const privKeyPath = path.join(tmp, 'attest-private.pem');

      writeHardenedPolyglotFixture(hardenedDir);
      writeVulnerablePolyglotFixture(vulnDir);
      fs.writeFileSync(privKeyPath, attestKeys.privateKeyPem, { mode: 0o600 });

      const passProc = spawnSync(
        process.execPath,
        [
          AUDIT_BIN,
          hardenedDir,
          '--profile=polyglot-appsec',
          '--format=md,html,json,sarif',
          '--attest',
          '--key', privKeyPath,
          '--out-dir', hardenedOut,
        ],
        { encoding: 'utf8', cwd: REPO_ROOT },
      );

      assert.equal(passProc.error, undefined, passProc.error && passProc.error.message);
      assert.equal(passProc.status, 0, `expected exit 0, got ${passProc.status}\nSTDOUT:\n${passProc.stdout}\nSTDERR:\n${passProc.stderr}`);

      const passOut = JSON.parse(passProc.stdout);
      assert.equal(passOut.ok, true);
      assert.equal(passOut.verdict, 'PASSED');
      assert.equal(passOut.packId, 'polyglot-appsec');
      assert.equal(passOut.attestation.signed, true);
      assert.deepEqual(passOut.scorecard.frameworks.map((fw) => fw.id), EXPECTED_FRAMEWORKS);

      for (const file of ['report.md', 'report.html', 'report.json', 'report.sarif.json', 'attestation.dsse.json']) {
        assert.ok(fs.existsSync(path.join(hardenedOut, file)), `expected output artifact ${file}`);
      }

      const passSarif = JSON.parse(fs.readFileSync(path.join(hardenedOut, 'report.sarif.json'), 'utf8'));
      const passSarifCheck = validateSarifReport(passSarif);
      assert.equal(passSarifCheck.valid, true, passSarifCheck.errors.join('; '));

      const passDsse = JSON.parse(fs.readFileSync(path.join(hardenedOut, 'attestation.dsse.json'), 'utf8'));
      const passVerify = verifyMergeAttestation(passDsse, attestKeys.publicKeyPem, { requireVerdict: 'PASSED' });
      assert.equal(passVerify.ok, true, passVerify.reason);
      assert.equal(passVerify.status, 'verified');

      const blockProc = spawnSync(
        process.execPath,
        [
          AUDIT_BIN,
          vulnDir,
          '--profile=polyglot-appsec',
          '--format=md,html,json,sarif',
          '--attest',
          '--key', privKeyPath,
          '--out-dir', vulnOut,
        ],
        { encoding: 'utf8', cwd: REPO_ROOT },
      );

      assert.equal(blockProc.error, undefined, blockProc.error && blockProc.error.message);
      // Phase 1: the pack's own findings carry no ledger standing, so the audit reports them
      // as advisory (exit 0) instead of BLOCKED.
      assert.equal(blockProc.status, 0, `expected exit 0, got ${blockProc.status}\nSTDOUT:\n${blockProc.stdout}\nSTDERR:\n${blockProc.stderr}`);

      const blockOut = JSON.parse(blockProc.stdout);
      assert.equal(blockOut.ok, true);
      assert.equal(blockOut.verdict, 'ADVISORY');
      assert.equal(blockOut.summary.blockingCount, 0);
      assert.equal(blockOut.packId, 'polyglot-appsec');
      assert.equal(blockOut.attestation.signed, true);

      const blockSarif = JSON.parse(fs.readFileSync(path.join(vulnOut, 'report.sarif.json'), 'utf8'));
      const blockSarifCheck = validateSarifReport(blockSarif);
      assert.equal(blockSarifCheck.valid, true, blockSarifCheck.errors.join('; '));
      assert.ok(blockSarif.runs[0].results.length >= 6);

      const blockDsse = JSON.parse(fs.readFileSync(path.join(vulnOut, 'attestation.dsse.json'), 'utf8'));
      const blockVerify = verifyMergeAttestation(blockDsse, attestKeys.publicKeyPem, { requireVerdict: 'PASSED' });
      assert.equal(blockVerify.ok, true, blockVerify.reason);
      assert.equal(blockVerify.status, 'verified');
    });
  });
});

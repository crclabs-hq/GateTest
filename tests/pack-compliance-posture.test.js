'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const PACK_DIR = path.join(REPO_ROOT, 'packs', 'compliance-posture');
const AUDIT_BIN = path.join(REPO_ROOT, 'scripts', 'lib', 'first-party-audit-cli.js');

const { validatePackDirectory, validateAllPacks, loadValidatedPack } = require('../packs/_sdk/pack-contract');
const { createCoreContext, validateSarifReport } = require('../src/core/pack-context');
const { signEngagementScope } = require('../src/core/compliance-engagement');
const { generateAttestationKeypair, verifyMergeAttestation } = require('../src/core/merge-attestation');

const EXPECTED_FRAMEWORKS = ['ISO27001', 'PCI-DSS-4.0', 'HIPAA', 'EU-CRA', 'EU-AI-ACT'];
const FIXED_NOW = '2026-11-28T00:00:00.000Z';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-compliance-posture-'));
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

function makeSarifDoc(results) {
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'authorized-dast-scanner',
            version: '2.1.0',
            rules: [
              {
                id: 'EXT-SQLI-001',
                properties: { 'security-severity': '9.8', tags: ['CWE-89'] },
              },
            ],
          },
        },
        results,
      },
    ],
  };
}

function writeInsecureFixture(dir) {
  writeFile(dir, 'posture-snapshot.json', JSON.stringify({
    target: 'https://portal.example.invalid',
    mode: 'offline-snapshot',
    ownershipVerified: true,
    now: FIXED_NOW,
    headers: {
      server: 'nginx/1.24.0',
    },
    tls: {
      protocol: 'TLSv1.0',
      certValid: true,
      daysRemaining: 90,
      httpRedirectsToHttps: false,
    },
    probeResponses: [
      {
        path: '/.env',
        status: 200,
        contentType: 'text/plain',
        bodySnippet: 'APP_ENV_SAMPLE=production\nSERVICE_TOKEN_SAMPLE=placeholder_demo_value\n',
      },
    ],
  }, null, 2));

  writeFile(dir, 'wp-config.php', [
    '<?php',
    "define('WP_DEBUG', true);",
    "define('WP_DEBUG_DISPLAY', true);",
    "define('DISALLOW_FILE_EDIT', false);",
    "define('AUTH_KEY', 'changeme');",
    "define('AUTH_SALT', 'put your unique phrase here');",
    "$table_prefix = 'wp_';",
    '',
  ].join('\n'));

  writeFile(dir, 'external-findings.sarif', JSON.stringify(makeSarifDoc([
    {
      ruleId: 'EXT-SQLI-001',
      level: 'error',
      message: { text: 'Unsanitized query parameter concatenated into SQL statement (CWE-89)' },
      properties: { severity: 'critical', cwe: 'CWE-89' },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: 'src/api/orders.js' },
            region: { startLine: 42 },
          },
        },
      ],
    },
  ]), null, 2));
}

function writeHardenedFixture(dir, roeKeypair, nowIso = FIXED_NOW) {
  const baseMs = Date.parse(nowIso);
  const validFrom = new Date(baseMs - 86400000).toISOString();
  const validUntil = new Date(baseMs + 30 * 86400000).toISOString();
  writeFile(dir, 'posture-snapshot.json', JSON.stringify({
    target: 'https://secure.example.invalid',
    mode: 'offline-snapshot',
    ownershipVerified: true,
    now: nowIso,
    headers: {
      'strict-transport-security': 'max-age=31536000; includeSubDomains',
      'content-security-policy': "default-src 'self'; script-src 'self'; frame-ancestors 'none'",
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'strict-origin-when-cross-origin',
      'permissions-policy': 'geolocation=(), microphone=(), camera=()',
      'set-cookie': ['__Host-session=opaque_token_demo; HttpOnly; Secure; SameSite=Strict; Path=/'],
    },
    tls: {
      protocol: 'TLSv1.3',
      certValid: true,
      daysRemaining: 180,
      httpRedirectsToHttps: true,
    },
    probeResponses: [
      { path: '/.env', status: 404, contentType: 'text/plain', bodySnippet: 'Not Found' },
      { path: '/.git/HEAD', status: 404, contentType: 'text/plain', bodySnippet: 'Not Found' },
    ],
  }, null, 2));

  writeFile(dir, 'wp-config.php', [
    '<?php',
    "define('WP_DEBUG', false);",
    "define('WP_DEBUG_DISPLAY', false);",
    "define('DISALLOW_FILE_EDIT', true);",
    "define('FORCE_SSL_ADMIN', true);",
    "define('AUTH_KEY', 'gt-fixture-key-a1b2c3d4e5f6g7h8i9j0k1');",
    "define('SECURE_AUTH_KEY', 'gt-fixture-key-b2c3d4e5f6g7h8i9j0k1l2');",
    "define('LOGGED_IN_KEY', 'gt-fixture-key-c3d4e5f6g7h8i9j0k1l2m3');",
    "define('NONCE_KEY', 'gt-fixture-key-d4e5f6g7h8i9j0k1l2m3n4');",
    "define('AUTH_SALT', 'gt-fixture-salt-e5f6g7h8i9j0k1l2m3n4p5');",
    "define('SECURE_AUTH_SALT', 'gt-fixture-salt-f6g7h8i9j0k1l2m3n4p5q6');",
    "define('LOGGED_IN_SALT', 'gt-fixture-salt-g7h8i9j0k1l2m3n4p5q6r7');",
    "define('NONCE_SALT', 'gt-fixture-salt-h8i9j0k1l2m3n4p5q6r7s8');",
    "$table_prefix = 'gt_prod_';",
    '',
  ].join('\n'));

  writeFile(dir, 'external-findings.sarif', JSON.stringify(makeSarifDoc([]), null, 2));

  const roeEnvelope = signEngagementScope({
    engagementId: 'ENG-2026-W31',
    clientLegalName: 'Example Sovereign Holdings Ltd',
    authorizingOfficer: { name: 'Pat Jordan', title: 'Chief Information Security Officer' },
    counselSignoffRef: 'COUNSEL-2026-0412',
    authorizedTargets: {
      domains: ['secure.example.invalid'],
      repos: ['example-org/secure-portal'],
      stagingLoopbackOnly: true,
    },
    allowedModes: ['static-ast', 'passive-posture', 'local-staging-auth'],
    validFrom,
    validUntil,
  }, roeKeypair.privateKeyPem, { issuedAt: validFrom });

  writeFile(dir, 'roe-manifest.dsse.json', JSON.stringify(roeEnvelope, null, 2));
  writeFile(dir, 'roe-public.pem', roeKeypair.publicKeyPem);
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

describe('packs/compliance-posture — contract compliance', () => {
  it('passes validatePackDirectory (<= 1,200 LOC, zero violations) and validateAllPacks', () => {
    const dirAudit = validatePackDirectory(PACK_DIR);
    assert.equal(dirAudit.ok, true, dirAudit.violations.join('\n'));
    assert.deepEqual(dirAudit.violations, []);
    assert.equal(dirAudit.packId, 'compliance-posture');
    assert.ok(dirAudit.loc > 0 && dirAudit.loc <= 1200, `expected <= 1200 effective LOC, got ${dirAudit.loc}`);
    assert.equal(dirAudit.manifest.zeroEgress, true);
    assert.equal(dirAudit.manifest.standingThreshold, 0.95);
    assert.deepEqual(dirAudit.manifest.reportTemplates, ['md', 'html', 'json', 'sarif']);

    const allAudit = validateAllPacks(REPO_ROOT);
    assert.equal(allAudit.ok, true, allAudit.violations.join('\n'));
    assert.ok(allAudit.packs.some((p) => p.packId === 'compliance-posture' && p.ok));
  });
});

describe('packs/compliance-posture — positive, negative, and honesty controls', () => {
  it('positive control: insecure snapshot, weak wp-config.php, and critical SARIF return BLOCKED with correlated findings and 6-framework gaps', () => {
    withTempDir((tmp) => {
      const fixtureDir = path.join(tmp, 'insecure-site');
      writeInsecureFixture(fixtureDir);

      const loaded = loadValidatedPack(PACK_DIR, createCoreContext({ projectRoot: fixtureDir, repo: 'example/insecure-site' }));
      const result = loaded.run({ targetDir: fixtureDir, repo: 'example/insecure-site', timestamp: FIXED_NOW });

      assert.equal(result.verdict, 'BLOCKED');
      assert.equal(result.domains.webPosture, 'BLOCKED');
      assert.equal(result.domains.stagingIntegrity, 'BLOCKED');
      assert.equal(result.domains.externalSarif, 'BLOCKED');
      assert.equal(result.domains.roeAuthorization, 'ADVISORY');

      const ruleIds = new Set(result.findings.map((f) => f.ruleId));
      assert.ok(ruleIds.has('posture-missing-security-headers'), 'expected missing security headers finding');
      assert.ok(ruleIds.has('posture-exposed-sensitive-artifact'), 'expected exposed .env finding');
      assert.ok(ruleIds.has('staging-wp-config-hardening-gap'), 'expected wp-config hardening finding');
      assert.ok(ruleIds.has('external-sarif-critical-finding'), 'expected external SARIF critical finding');
      assert.ok(ruleIds.has('roe-scope-authorization-missing'), 'expected missing RoE advisory');
      assert.ok(((result.rollups) || []).some((r) => r.ruleId === 'compliance-framework-gap'), 'expected a run-level roll-up');
      assert.ok(!result.findings.some((f) => f.ruleId === 'compliance-framework-gap'), 'a roll-up is never a located finding');
      assertRollupsHonest(result);

      const blockingRules = new Set(result.findings.filter((f) => f.decision.effect === 'block').map((f) => f.ruleId));
      assert.ok(blockingRules.has('posture-missing-security-headers'));
      assert.ok(blockingRules.has('posture-exposed-sensitive-artifact'));
      assert.ok(blockingRules.has('staging-wp-config-hardening-gap'));
      assert.ok(blockingRules.has('external-sarif-critical-finding'));

      const mappedFrameworks = result.scorecard.frameworks.map((fw) => fw.id);
      assert.deepEqual(mappedFrameworks, EXPECTED_FRAMEWORKS);
      assert.ok(result.scorecard.frameworks.every((fw) => fw.blockedControls.length > 0));
      assert.ok(result.correlated && result.correlated.summary.blockingCount >= 4);
      assert.match(result.scorecard.audiences['plain-english'].markdown, /Compliance & Security Posture Summary/);
      assert.match(result.scorecard.audiences.auditor.markdown, /Unified Compliance Verification Dossier/);

      const sarifCheck = validateSarifReport(JSON.parse(result.reports.sarif));
      assert.equal(sarifCheck.valid, true, sarifCheck.errors.join('; '));
    });
  });

  it('negative control: hardened posture snapshot, hardened wp-config.php, clean SARIF, and signed RoE return PASSED with 0 blocking findings', () => {
    withTempDir((tmp) => {
      const fixtureDir = path.join(tmp, 'hardened-site');
      const roeKeys = generateAttestationKeypair();
      writeHardenedFixture(fixtureDir, roeKeys);

      const loaded = loadValidatedPack(PACK_DIR, createCoreContext({ projectRoot: fixtureDir, repo: 'example/hardened-site' }));
      const result = loaded.run({ targetDir: fixtureDir, repo: 'example/hardened-site', timestamp: FIXED_NOW });

      assert.equal(result.verdict, 'PASSED');
      assert.equal(result.summary.blockingCount, 0);
      assert.equal(result.findings.length, 0);
      assert.equal(result.notChecked.length, 0);
      assert.equal(result.domains.webPosture, 'PASSED');
      assert.equal(result.domains.stagingIntegrity, 'PASSED');
      assert.equal(result.domains.roeAuthorization, 'PASSED');
      assert.equal(result.domains.externalSarif, 'PASSED');
      assert.deepEqual(result.scorecard.frameworks.map((fw) => fw.id), EXPECTED_FRAMEWORKS);
      assert.equal(result.scorecard.audiences.auditor.engagement.engagementId, 'ENG-2026-W31');

      const sarifCheck = validateSarifReport(JSON.parse(result.reports.sarif));
      assert.equal(sarifCheck.valid, true, sarifCheck.errors.join('; '));
    });
  });

  it('honesty control: empty directory returns NOT CHECKED and never fakes PASSED', () => {
    withTempDir((tmp) => {
      const emptyDir = path.join(tmp, 'empty-target');
      fs.mkdirSync(emptyDir, { recursive: true });

      const loaded = loadValidatedPack(PACK_DIR, createCoreContext({ projectRoot: emptyDir, repo: 'example/empty' }));
      const result = loaded.run({ targetDir: emptyDir, repo: 'example/empty', timestamp: FIXED_NOW });

      assert.equal(result.verdict, 'NOT CHECKED');
      assert.equal(result.findings.length, 0);
      assert.ok(result.notChecked.length >= 1);
      assert.equal(result.domains.webPosture, 'NOT CHECKED');
      assert.equal(result.domains.stagingIntegrity, 'NOT CHECKED');
      assert.equal(result.domains.roeAuthorization, 'NOT CHECKED');
      assert.equal(result.domains.externalSarif, 'NOT CHECKED');
    });
  });
});

describe('packs/compliance-posture — CLI end-to-end with SARIF 2.1.0 + Ed25519 DSSE attestation', () => {
  it('runs bin/gatetest-audit.js --profile=compliance-posture --format=md,html,json,sarif --attest and verifies SARIF + DSSE offline', () => {
    withTempDir((tmp) => {
      const fixtureDir = path.join(tmp, 'cli-hardened');
      const outDir = path.join(tmp, 'audit-out');
      const roeKeys = generateAttestationKeypair();
      const attestKeys = generateAttestationKeypair();
      const privKeyPath = path.join(tmp, 'attest-private.pem');

      writeHardenedFixture(fixtureDir, roeKeys, new Date().toISOString());
      fs.writeFileSync(privKeyPath, attestKeys.privateKeyPem, { mode: 0o600 });

      const proc = spawnSync(
        process.execPath,
        [
          AUDIT_BIN,
          fixtureDir,
          '--profile=compliance-posture',
          '--format=md,html,json,sarif',
          '--attest',
          '--key', privKeyPath,
          '--out-dir', outDir,
        ],
        { encoding: 'utf8', cwd: REPO_ROOT },
      );

      assert.equal(proc.error, undefined, proc.error && proc.error.message);
      assert.equal(proc.status, 0, `expected exit 0, got ${proc.status}\nSTDOUT:\n${proc.stdout}\nSTDERR:\n${proc.stderr}`);

      const cliOut = JSON.parse(proc.stdout);
      assert.equal(cliOut.ok, true);
      assert.equal(cliOut.verdict, 'PASSED');
      assert.equal(cliOut.packId, 'compliance-posture');
      assert.equal(cliOut.attestation.signed, true);
      assert.deepEqual(cliOut.scorecard.frameworks.map((fw) => fw.id), EXPECTED_FRAMEWORKS);

      for (const file of ['report.md', 'report.html', 'report.json', 'report.sarif.json', 'attestation.dsse.json']) {
        assert.ok(fs.existsSync(path.join(outDir, file)), `expected output artifact ${file}`);
      }

      const sarifDoc = JSON.parse(fs.readFileSync(path.join(outDir, 'report.sarif.json'), 'utf8'));
      const sarifCheck = validateSarifReport(sarifDoc);
      assert.equal(sarifCheck.valid, true, sarifCheck.errors.join('; '));

      const dsseEnvelope = JSON.parse(fs.readFileSync(path.join(outDir, 'attestation.dsse.json'), 'utf8'));
      const verify = verifyMergeAttestation(dsseEnvelope, attestKeys.publicKeyPem, { requireVerdict: 'PASSED' });
      assert.equal(verify.ok, true, verify.reason);
      assert.equal(verify.status, 'verified');
    });
  });
});

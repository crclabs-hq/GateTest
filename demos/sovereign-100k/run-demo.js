#!/usr/bin/env node
'use strict';

/**
 * Turnkey 10-Minute Sovereign Verification Appliance Demo Runner (Zero-Egress).
 *
 * Executes GateTest's deterministic AST/CFG provers, custom tenant-isolation
 * invariant pack, CycloneDX 1.6 AIBOM generator, and offline-verifiable
 * Ed25519 merge attestation with progressive disclosure output.
 */

const fs = require('fs');
const path = require('path');

const DEMO_ROOT = __dirname;
const REPO_ROOT = path.resolve(DEMO_ROOT, '../..');

const { analyzeJsTaint } = require(path.join(REPO_ROOT, 'src/core/cfg-taint'));
const { analyzePhpWordPress } = require(path.join(REPO_ROOT, 'src/core/ast-php'));
const { verifyInvariantPack, evaluateInvariantPack } = require(path.join(REPO_ROOT, 'src/core/invariant-sdk'));
const { generateAibom, summarizeAibom } = require(path.join(REPO_ROOT, 'src/core/aibom-cyclonedx'));
const {
  generateAttestationKeypair,
  buildMergeAttestation,
  signMergeAttestation,
  verifyMergeAttestation,
} = require(path.join(REPO_ROOT, 'src/core/merge-attestation'));
const invariantPack = require('./invariants');

function parseOutDir(argv) {
  let outDir = '/tmp/gt-demo-out';
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out' && argv[i + 1]) {
      outDir = argv[i + 1];
      i += 1;
    } else if (argv[i].startsWith('--out=')) {
      outDir = argv[i].slice('--out='.length);
    }
  }
  return path.resolve(outDir);
}

function readFixture(relPath) {
  return fs.readFileSync(path.join(DEMO_ROOT, relPath), 'utf8');
}

function toAttestationChecks(jsFindings, phpFindings, invFindings) {
  const results = [
    {
      name: 'cfgTaint',
      checks: jsFindings.map((f) => ({
        name: `cfg-taint:${f.sink}`,
        passed: false,
        severity: 'error',
        file: 'demos/sovereign-100k/api/users.js',
        line: f.line,
        message: `Untrusted ${f.source} flows to ${f.sink}`,
      })),
    },
    {
      name: 'phpWordPress',
      checks: phpFindings.map((f) => ({
        name: f.rule,
        passed: false,
        severity: f.severity || 'error',
        file: 'demos/sovereign-100k/wordpress/acme-plugin.php',
        line: f.line,
        message: f.message,
      })),
    },
    {
      name: 'customInvariants',
      checks: invFindings.map((f) => ({
        name: f.ruleId,
        passed: false,
        severity: f.severity || 'error',
        file: `demos/sovereign-100k/api/${f.file}`,
        line: f.line,
        message: f.message,
      })),
    },
  ];
  return results;
}

function runDemo(outDir) {
  const targetOut = path.resolve(outDir || '/tmp/gt-demo-out');
  fs.mkdirSync(targetOut, { recursive: true });

  // 1. JS CFG Taint: vulnerable vs safe negative control
  const jsVuln = analyzeJsTaint(readFixture('api/users.js'), 'api/users.js');
  const jsSafe = analyzeJsTaint(readFixture('api/safe-users.js'), 'api/safe-users.js');

  // 2. PHP/WordPress AST/CFG: vulnerable vs safe negative control
  const phpVuln = analyzePhpWordPress(readFixture('wordpress/acme-plugin.php'), 'wordpress/acme-plugin.php');
  const phpSafe = analyzePhpWordPress(readFixture('wordpress/safe-plugin.php'), 'wordpress/safe-plugin.php');

  // 3. Custom AST Tenant-Isolation Invariant Pack
  const packVerification = verifyInvariantPack(invariantPack);
  const invEval = evaluateInvariantPack(invariantPack, path.join(DEMO_ROOT, 'api'));
  const invVulnFindings = invEval.findings.filter((f) => f.file === 'users.js');
  const invSafeFindings = invEval.findings.filter((f) => f.file === 'safe-users.js');

  // Assert strict zero false positives on every negative control
  const negativeControlErrors = [];
  if (jsSafe.findings.length !== 0) negativeControlErrors.push(`api/safe-users.js JS taint had ${jsSafe.findings.length} finding(s)`);
  if (invSafeFindings.length !== 0) negativeControlErrors.push(`api/safe-users.js invariants had ${invSafeFindings.length} finding(s)`);
  if (phpSafe.findings.length !== 0) negativeControlErrors.push(`wordpress/safe-plugin.php had ${phpSafe.findings.length} finding(s)`);
  if (negativeControlErrors.length > 0) {
    throw new Error(`Negative control false positive(s) detected: ${negativeControlErrors.join('; ')}`);
  }

  // 4. CycloneDX 1.6 AIBOM
  const aibom = generateAibom(DEMO_ROOT);

  // 5. Cryptographic Ed25519 Merge Attestation (ephemeral keypair + public-key-only verification)
  const blockingTotal = jsVuln.findings.length + phpVuln.findings.length + invVulnFindings.length;
  const runnerSummary = {
    gateStatus: blockingTotal > 0 ? 'BLOCKED' : 'PASSED',
    passed: blockingTotal === 0,
    blockingFailures: blockingTotal,
    standing: { enforced: true },
    results: toAttestationChecks(jsVuln.findings, phpVuln.findings, invVulnFindings),
  };

  const keypair = generateAttestationKeypair();
  const unsigned = buildMergeAttestation(runnerSummary, {
    projectRoot: DEMO_ROOT,
    repo: 'acme/sovereign-demo',
    commitSha: 'demo-local-fixture',
    branch: 'demo/sovereign-100k',
    airgap: true,
    aibom,
  });
  const receipt = signMergeAttestation(unsigned, keypair.privateKeyPem);
  const verification = verifyMergeAttestation(receipt, keypair.publicKeyPem, {
    repo: 'acme/sovereign-demo',
    requireVerdict: 'BLOCKED',
  });
  if (!verification.ok) {
    throw new Error(`Ed25519 attestation self-verification failed: ${verification.reason}`);
  }

  // 6. Progressive-disclosure summary (executive plain English + engineering proof)
  const demoSummary = {
    verdict: verification.verdict,
    airgap: true,
    plainEnglish: {
      headline: `Blocked ${blockingTotal} verified security and tenant-isolation defects with 0 false positives on clean controls.`,
      executiveTakeaways: [
        `API SQL Injection: Caught multi-line untrusted input flowing from req.query.id into db.query() (${jsVuln.findings.length} hit on users.js, 0 on safe-users.js).`,
        `Tenant Isolation Policy: Custom enterprise invariant enforced blocking standing after control-pair verification (${invVulnFindings.length} hit on users.js, 0 on safe-users.js).`,
        `WordPress Plugin Security: Caught unauthenticated AJAX mutation and $wpdb SQL injection (${phpVuln.findings.length} hits on acme-plugin.php, 0 on safe-plugin.php).`,
        `Compliance & Auditability: Generated CycloneDX ${aibom.specVersion} AIBOM and signed an offline-verifiable Ed25519 merge receipt (keyId=${verification.keyId}).`,
      ],
      negativeControlsClean: true,
      attestationVerifiedOffline: verification.ok,
    },
    engineeringProof: {
      jsTaint: {
        vulnerableFile: 'api/users.js',
        vulnerableFindings: jsVuln.findings,
        safeControlFile: 'api/safe-users.js',
        safeControlFindings: jsSafe.findings,
      },
      phpWordPress: {
        vulnerableFile: 'wordpress/acme-plugin.php',
        vulnerableFindings: phpVuln.findings,
        safeControlFile: 'wordpress/safe-plugin.php',
        safeControlFindings: phpSafe.findings,
      },
      customInvariants: {
        packName: invEval.packName,
        controlPairVerification: packVerification,
        vulnerableFindings: invVulnFindings,
        safeControlFindings: invSafeFindings,
      },
      aibom: {
        bomFormat: aibom.bomFormat,
        specVersion: aibom.specVersion,
        summary: summarizeAibom(aibom),
      },
      attestationVerification: verification,
    },
    artifacts: {
      summary: path.join(targetOut, 'demo-summary.json'),
      aibom: path.join(targetOut, 'aibom.cdx.json'),
      attestation: path.join(targetOut, 'attestation.ed25519.json'),
      publicKey: path.join(targetOut, 'public.pem'),
    },
  };

  fs.writeFileSync(demoSummary.artifacts.summary, `${JSON.stringify(demoSummary, null, 2)}\n`, 'utf8');
  fs.writeFileSync(demoSummary.artifacts.aibom, `${JSON.stringify(aibom, null, 2)}\n`, 'utf8');
  fs.writeFileSync(demoSummary.artifacts.attestation, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  fs.writeFileSync(demoSummary.artifacts.publicKey, keypair.publicKeyPem, 'utf8');

  return demoSummary;
}

if (require.main === module) {
  const outDir = parseOutDir(process.argv.slice(2));
  const summary = runDemo(outDir);
  process.stdout.write(
    `[GateTest Sovereign Demo] Verdict: ${summary.verdict}\n`
    + `  ${summary.plainEnglish.headline}\n`
    + `  Artifacts written to: ${outDir}\n`,
  );
}

module.exports = { runDemo };

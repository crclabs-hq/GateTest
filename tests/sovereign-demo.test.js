'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { verifyMergeAttestation } = require('../src/core/merge-attestation');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEMO_RUNNER = path.join(REPO_ROOT, 'demos/sovereign-100k/run-demo.js');
const INSTALLER = path.join(REPO_ROOT, 'infra/appliance/install.sh');

const tempDirs = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('sovereign 100k CISO live demo and offline appliance installer', () => {
  it('catches all intentional flaws, holds 0 FPs on negative controls, and verifies Ed25519 receipt with public.pem only', () => {
    const outDir = makeTempDir('gt-sovereign-demo-');
    const stdout = execFileSync(process.execPath, [DEMO_RUNNER, '--out', outDir], {
      cwd: REPO_ROOT,
      env: { ...process.env, GATETEST_AIRGAP: '1', GATETEST_OFFLINE: '1', GATETEST_NO_TELEMETRY: '1' },
      encoding: 'utf8',
    });
    assert.match(stdout, /Verdict:\s*BLOCKED/);

    const summary = JSON.parse(fs.readFileSync(path.join(outDir, 'demo-summary.json'), 'utf8'));
    const aibom = JSON.parse(fs.readFileSync(path.join(outDir, 'aibom.cdx.json'), 'utf8'));
    const receipt = JSON.parse(fs.readFileSync(path.join(outDir, 'attestation.ed25519.json'), 'utf8'));
    const publicPem = fs.readFileSync(path.join(outDir, 'public.pem'), 'utf8');

    // Progressive disclosure: executive plain-English + full engineering proof
    assert.equal(summary.verdict, 'BLOCKED');
    assert.equal(typeof summary.plainEnglish.headline, 'string');
    assert.ok(summary.plainEnglish.executiveTakeaways.length >= 4);
    assert.equal(summary.plainEnglish.negativeControlsClean, true);

    // 1. JS CFG taint: catches users.js SQLi, 0 FPs on safe-users.js
    const jsVuln = summary.engineeringProof.jsTaint.vulnerableFindings;
    assert.ok(jsVuln.some((f) => f.sink === 'sql-query' && f.source === 'req.query.id'), 'expected multi-line SQLi finding');
    assert.deepEqual(summary.engineeringProof.jsTaint.safeControlFindings, []);

    // 2. Custom AST tenant-isolation invariant: verified blocking standing, catches users.js, 0 FPs on safe-users.js
    const inv = summary.engineeringProof.customInvariants;
    assert.equal(inv.controlPairVerification.allVerified, true);
    assert.ok(inv.vulnerableFindings.some((f) => f.ruleId === 'tenant:require-tenant-id-filter' && f.standing === 'proven' && f.severity === 'error'));
    assert.deepEqual(inv.safeControlFindings, []);

    // 3. PHP WordPress AST: catches SQLi + unauth ajax mutation, 0 FPs on safe-plugin.php
    const phpRules = new Set(summary.engineeringProof.phpWordPress.vulnerableFindings.map((f) => f.rule));
    assert.ok(phpRules.has('wp-php:wpdb-sqli'), 'expected wp-php:wpdb-sqli finding');
    assert.ok(phpRules.has('wp-php:unauth-ajax-mutation'), 'expected wp-php:unauth-ajax-mutation finding');
    assert.deepEqual(summary.engineeringProof.phpWordPress.safeControlFindings, []);

    // 4. CycloneDX 1.6 AIBOM
    assert.equal(aibom.bomFormat, 'CycloneDX');
    assert.equal(aibom.specVersion, '1.6');

    // 5. Offline Ed25519 verification with ONLY public.pem (+ tampered negative control)
    const verified = verifyMergeAttestation(receipt, publicPem, {
      repo: 'acme/sovereign-demo',
      requireVerdict: 'BLOCKED',
    });
    assert.equal(verified.ok, true);
    assert.equal(verified.status, 'verified');

    const tampered = structuredClone(receipt);
    const decoded = JSON.parse(Buffer.from(tampered.payload, 'base64').toString('utf8'));
    decoded.predicate.verdict = 'PASSED';
    tampered.payload = Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64');
    const tamperedResult = verifyMergeAttestation(tampered, publicPem);
    assert.equal(tamperedResult.ok, false);
    assert.equal(tamperedResult.status, 'invalid');
  });

  it('passes bash -n syntax check, --dry-run, and offline keypair + manifest install', () => {
    execFileSync('bash', ['-n', INSTALLER], { cwd: REPO_ROOT, encoding: 'utf8' });

    const dryDir = path.join(makeTempDir('gt-appliance-dry-'), 'target');
    const out = execFileSync('bash', [INSTALLER, '--dry-run', '--dir', dryDir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.match(out, /\[dry-run\]/);
    assert.match(out, /Offline verification commands:/);
    assert.equal(fs.existsSync(dryDir), false, '--dry-run must not create target directory');

    const installDir = path.join(makeTempDir('gt-appliance-inst-'), 'appliance');
    execFileSync('bash', [INSTALLER, '--dir', installDir], {
      cwd: REPO_ROOT,
      env: { ...process.env, PATH: `${path.dirname(process.execPath)}:${process.env.PATH}` },
      encoding: 'utf8',
    });
    const privPath = path.join(installDir, 'keys/attestation_ed25519.pem');
    const pubPath = path.join(installDir, 'keys/attestation_ed25519.pub.pem');
    assert.equal(fs.statSync(privPath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(pubPath).mode & 0o777, 0o644);
    assert.ok(fs.existsSync(path.join(installDir, 'docker-compose.sovereign.yml')));
    assert.ok(fs.existsSync(path.join(installDir, 'gatetest-appliance.service')));
  });
});

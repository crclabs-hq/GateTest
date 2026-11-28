'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { DATAROOM_PREDICATE_TYPE, packageDataRoom, verifyDataRoom } = require('../src/core/dataroom-packager');
const { canonicalJson } = require('../src/core/sovereign-console');
const { COMPLIANCE_FILES } = require('../src/core/sovereign-console-compliance');
const { generateAttestationKeypair, createMergeAttestation } = require('../src/core/merge-attestation');
const { buildCraTechnicalAnnex, signCraAnnex } = require('../src/core/cra-annex-builder');
const { buildFleetScorecard } = require('../src/core/executive-scorecard');
const { initLedger, appendAttestation } = require('../src/core/attestation-ledger');

const COMMIT_SHA = 'b'.repeat(40);
const FIXED_ISO = '2026-11-28T06:00:00.000Z';
const CLI_BIN = path.resolve(__dirname, '../bin/gatetest-dataroom.js');

function populateEvidenceDir(dir, keys) {
  const payload = { commit: COMMIT_SHA, verdict: 'PASSED', timestamp: FIXED_ISO };
  const sig = crypto.sign(null, Buffer.from(canonicalJson(payload), 'utf8'), keys.privateKeyPem).toString('base64');
  fs.writeFileSync(path.join(dir, 'attestation.ed25519.json'), JSON.stringify({
    algorithm: 'Ed25519', keyId: keys.keyId, payload, signature: sig,
  }));
  const sbom = {
    bomFormat: 'CycloneDX', specVersion: '1.6',
    components: [{ name: 'acorn', version: '8.14.0' }, { name: 'pngjs', version: '7.0.0' }],
    dependencies: [{ ref: 'root', dependsOn: [] }],
  };
  const aibom = {
    bomFormat: 'CycloneDX', specVersion: '1.6',
    components: [{ type: 'machine-learning-model', name: 'local-embedder', version: '1.0.0' }],
  };
  fs.writeFileSync(path.join(dir, 'sbom.cdx.json'), JSON.stringify(sbom));
  fs.writeFileSync(path.join(dir, 'aibom.cdx.json'), JSON.stringify(aibom));
  fs.writeFileSync(path.join(dir, 'invariants.json'), JSON.stringify({
    packName: 'sovereign-bank-pack', verification: { verified: ['tenant-scope'], unproven: [] }, findings: [],
  }));
  fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify({
    gatetest: { gateStatus: 'PASSED', timestamp: FIXED_ISO }, findings: [],
  }));
  const craAnnex = buildCraTechnicalAnnex({
    productName: 'sovereign-vault', productVersion: '3.1.0', repo: 'acme/sovereign-vault', commitSha: COMMIT_SHA,
    sbom, vex: { bomFormat: 'CycloneDX', specVersion: '1.6', vulnerabilities: [] }, sca: { checked: true, findings: [] },
    blockingFindings: 0, attestationsVerified: 1, secretFindings: 0,
    securityTxtPresent: true, securityMdPresent: true, updateDiffAudited: true,
  }, { generatedAt: FIXED_ISO });
  fs.writeFileSync(path.join(dir, COMPLIANCE_FILES.craAnnexDsse), JSON.stringify(signCraAnnex(craAnnex, keys.privateKeyPem)));
  const scorecard = buildFleetScorecard([
    { repo: 'acme/sovereign-vault', commitSha: COMMIT_SHA, verdict: 'PASSED', blockingCount: 0, advisoryCount: 0, attestationVerified: true },
  ], { fleetName: 'Sovereign Core Fleet', generatedAt: FIXED_ISO });
  fs.writeFileSync(path.join(dir, COMPLIANCE_FILES.executiveScorecard), JSON.stringify(scorecard));
  const mergeDsse = createMergeAttestation(
    { passed: true, gateStatus: 'PASSED', results: [] }, keys.privateKeyPem, { repo: 'acme/sovereign-vault', commitSha: COMMIT_SHA },
  );
  const ledgerPath = path.join(dir, COMPLIANCE_FILES.attestationLedgerJsonl);
  initLedger(ledgerPath, {
    operatorKeyId: keys.keyId, operatorPublicKeyPem: keys.publicKeyPem,
    operatorPrivateKeyPem: keys.privateKeyPem, timestamp: '2026-11-27T00:00:00.000Z',
  });
  appendAttestation(ledgerPath, {
    dsseEnvelope: mergeDsse, commitSha: COMMIT_SHA, repo: 'acme/sovereign-vault',
    signerKeyId: keys.keyId, timestamp: FIXED_ISO, operatorPrivateKeyPem: keys.privateKeyPem,
  });
}

describe('dataroom-packager: turnkey M&A / attorney data-room packager + offline verifier', () => {
  const tempDirs = [];
  const mkDir = (prefix) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tempDirs.push(d); return d; };
  after(() => { for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true }); });

  it('positive control: packages signed Ed25519 data room with zero-JS console, index, SHA256SUMS, and verifies PASSED', () => {
    const evDir = mkDir('gt-dr-pos-ev-');
    const outDir = path.join(mkDir('gt-dr-pos-out-'), 'bundle');
    const keys = generateAttestationKeypair();
    populateEvidenceDir(evDir, keys);

    const pkg = packageDataRoom(evDir, outDir, {
      privateKeyPem: keys.privateKeyPem, publicKeyPem: keys.publicKeyPem,
      title: 'Acme Corp Series B Technical Due Diligence', client: 'Acme Corp', generatedAt: FIXED_ISO,
    });
    assert.equal(pkg.ok, true);
    assert.equal(pkg.verdict, 'PASSED');
    assert.equal(pkg.exitCode, 0);
    assert.equal(pkg.signed, true);
    assert.equal(pkg.keyId, keys.keyId);
    assert.ok(pkg.missingArtifacts.includes('roe-manifest.json'), 'absent optional artifacts must be disclosed honestly');
    assert.deepEqual(pkg.notChecked, []);

    const html = fs.readFileSync(path.join(outDir, 'audit-console.html'), 'utf8');
    assert.ok(!/<script\b/i.test(html), 'audit-console.html must contain zero <script tags');
    assert.ok(html.includes('Content-Security-Policy') && html.includes("default-src 'none'"), 'strict CSP meta required');
    assert.ok(fs.readFileSync(path.join(outDir, 'DATA-ROOM-INDEX.md'), 'utf8').includes('Acme Corp Series B Technical Due Diligence'));
    assert.ok(fs.existsSync(path.join(outDir, 'SHA256SUMS')));
    assert.ok(fs.existsSync(path.join(outDir, 'dataroom-manifest.json')));

    const dsse = JSON.parse(fs.readFileSync(path.join(outDir, 'dataroom-manifest.dsse.json'), 'utf8'));
    const stmt = JSON.parse(Buffer.from(dsse.payload, 'base64').toString('utf8'));
    assert.equal(stmt.predicateType, DATAROOM_PREDICATE_TYPE);

    const ver = verifyDataRoom(outDir, { publicKeyPem: keys.publicKeyPem, requireSignature: true });
    assert.equal(ver.ok, true);
    assert.equal(ver.verdict, 'PASSED');
    assert.equal(ver.exitCode, 0);
    assert.equal(ver.signature.verified, true);
    assert.equal(ver.signature.status, 'VERIFIED');
    assert.equal(ver.verifiedFiles.length, pkg.fileCount);
    assert.deepEqual(ver.tamperedFiles, []);
    assert.deepEqual(ver.missingFiles, []);
  });

  it('tamper detection control: mutating 1 byte of audit-console.html or report.json returns BLOCKED with exact filename', () => {
    const evDir = mkDir('gt-dr-tamp-ev-');
    const outDir = path.join(mkDir('gt-dr-tamp-out-'), 'bundle');
    const keys = generateAttestationKeypair();
    populateEvidenceDir(evDir, keys);
    packageDataRoom(evDir, outDir, { privateKeyPem: keys.privateKeyPem, publicKeyPem: keys.publicKeyPem, generatedAt: FIXED_ISO });

    const htmlPath = path.join(outDir, 'audit-console.html');
    const origHtml = fs.readFileSync(htmlPath, 'utf8');
    fs.writeFileSync(htmlPath, `${origHtml} `);
    const verHtml = verifyDataRoom(outDir, { publicKeyPem: keys.publicKeyPem, requireSignature: true });
    assert.equal(verHtml.ok, false);
    assert.equal(verHtml.verdict, 'BLOCKED');
    assert.equal(verHtml.exitCode, 1);
    assert.deepEqual(verHtml.tamperedFiles, ['audit-console.html']);

    fs.writeFileSync(htmlPath, origHtml);
    const reportPath = path.join(outDir, 'report.json');
    fs.writeFileSync(reportPath, `${fs.readFileSync(reportPath, 'utf8')} `);
    const verRep = verifyDataRoom(outDir, { publicKeyPem: keys.publicKeyPem, requireSignature: true });
    assert.equal(verRep.ok, false);
    assert.equal(verRep.verdict, 'BLOCKED');
    assert.equal(verRep.exitCode, 1);
    assert.deepEqual(verRep.tamperedFiles, ['report.json']);
  });

  it('signature tamper & missing signature control: wrong pubkey or missing .dsse.json with requireSignature returns BLOCKED', () => {
    const evDir = mkDir('gt-dr-sig-ev-');
    const outDir = path.join(mkDir('gt-dr-sig-out-'), 'bundle');
    const keys = generateAttestationKeypair();
    const wrongKeys = generateAttestationKeypair();
    populateEvidenceDir(evDir, keys);
    packageDataRoom(evDir, outDir, { privateKeyPem: keys.privateKeyPem, publicKeyPem: keys.publicKeyPem, generatedAt: FIXED_ISO });

    const wrongRes = verifyDataRoom(outDir, { publicKeyPem: wrongKeys.publicKeyPem, requireSignature: true });
    assert.equal(wrongRes.ok, false);
    assert.equal(wrongRes.verdict, 'BLOCKED');
    assert.equal(wrongRes.exitCode, 1);
    assert.equal(wrongRes.signature.verified, false);

    fs.rmSync(path.join(outDir, 'dataroom-manifest.dsse.json'));
    const missingSigRes = verifyDataRoom(outDir, { publicKeyPem: keys.publicKeyPem, requireSignature: true });
    assert.equal(missingSigRes.ok, false);
    assert.equal(missingSigRes.verdict, 'BLOCKED');
    assert.equal(missingSigRes.exitCode, 1);
    assert.equal(missingSigRes.signature.status, 'MISSING');
  });

  it('symlink & empty-dir honesty control: refuses symlinked files into notChecked and returns NOT CHECKED (exitCode 2) for empty/missing dirs', () => {
    const evDir = mkDir('gt-dr-sym-ev-');
    const outDir = path.join(mkDir('gt-dr-sym-out-'), 'bundle');
    const outsideDir = mkDir('gt-dr-sym-ext-');
    const keys = generateAttestationKeypair();
    populateEvidenceDir(evDir, keys);

    const secretTarget = path.join(outsideDir, 'outside-secret.json');
    fs.writeFileSync(secretTarget, '{"secret":"do-not-copy"}');
    fs.symlinkSync(secretTarget, path.join(evDir, 'correlator.json'));

    const pkg = packageDataRoom(evDir, outDir, { publicKeyPem: keys.publicKeyPem, generatedAt: FIXED_ISO });
    assert.equal(pkg.verdict, 'NOT CHECKED');
    assert.equal(pkg.exitCode, 2);
    assert.ok(pkg.notChecked.some((n) => n.file === 'correlator.json' && /symlink/i.test(n.reason)));
    assert.equal(fs.existsSync(path.join(outDir, 'correlator.json')), false, 'symlinked file must never be copied');

    const emptyDir = mkDir('gt-dr-empty-');
    const emptyPkg = packageDataRoom(emptyDir, path.join(mkDir('gt-dr-empty-out-'), 'b'));
    assert.equal(emptyPkg.ok, false);
    assert.equal(emptyPkg.verdict, 'NOT CHECKED');
    assert.equal(emptyPkg.exitCode, 2);

    const missingPkg = packageDataRoom(path.join(emptyDir, 'nope'), path.join(mkDir('gt-dr-miss-out-'), 'b'));
    assert.equal(missingPkg.ok, false);
    assert.equal(missingPkg.verdict, 'NOT CHECKED');
    assert.equal(missingPkg.exitCode, 2);
  });

  it('CLI end-to-end control: gatetest-dataroom packages, verifies PASSED (exit 0), and catches tamper (exit 1)', () => {
    const evDir = mkDir('gt-dr-cli-ev-');
    const keyDir = mkDir('gt-dr-cli-keys-');
    const outDir = path.join(mkDir('gt-dr-cli-out-'), 'bundle');
    const keys = generateAttestationKeypair();
    populateEvidenceDir(evDir, keys);

    const privPath = path.join(keyDir, 'ed25519.priv.pem');
    const pubPath = path.join(keyDir, 'ed25519.pub.pem');
    fs.writeFileSync(privPath, keys.privateKeyPem, 'utf8');
    fs.writeFileSync(pubPath, keys.publicKeyPem, 'utf8');

    const packProc = spawnSync(process.execPath, [
      CLI_BIN, '--evidence-dir', evDir, '--out', outDir, '--key', privPath, '--pubkey', pubPath, '--title', 'CLI Diligence Room', '--json',
    ], { encoding: 'utf8', timeout: 15000 });
    assert.equal(packProc.status, 0, `CLI pack failed: ${packProc.stderr}`);
    const packJson = JSON.parse(packProc.stdout);
    assert.equal(packJson.verdict, 'PASSED');
    assert.equal(packJson.signed, true);

    const verifyProc = spawnSync(process.execPath, [
      CLI_BIN, '--verify', outDir, '--pubkey', pubPath, '--require-signature', '--json',
    ], { encoding: 'utf8', timeout: 15000 });
    assert.equal(verifyProc.status, 0, `CLI verify failed: ${verifyProc.stderr}`);
    const verifyJson = JSON.parse(verifyProc.stdout);
    assert.equal(verifyJson.ok, true);
    assert.equal(verifyJson.verdict, 'PASSED');
    assert.equal(verifyJson.signature.verified, true);

    fs.appendFileSync(path.join(outDir, 'DATA-ROOM-INDEX.md'), '\ntampered\n');
    const tamperProc = spawnSync(process.execPath, [
      CLI_BIN, '--verify', outDir, '--pubkey', pubPath, '--require-signature', '--json',
    ], { encoding: 'utf8', timeout: 15000 });
    assert.equal(tamperProc.status, 1);
    const tamperJson = JSON.parse(tamperProc.stdout);
    assert.equal(tamperJson.verdict, 'BLOCKED');
    assert.deepEqual(tamperJson.tamperedFiles, ['DATA-ROOM-INDEX.md']);
  });
});

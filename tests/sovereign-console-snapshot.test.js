'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { canonicalJson } = require('../src/core/sovereign-console');
const { COMPLIANCE_FILES } = require('../src/core/sovereign-console-compliance');
const { SNAPSHOT_MODE_LABEL, buildConsoleSnapshot, writeConsoleSnapshot } = require('../src/core/sovereign-console-snapshot');
const { generateAttestationKeypair, createMergeAttestation } = require('../src/core/merge-attestation');
const { buildCraTechnicalAnnex, signCraAnnex } = require('../src/core/cra-annex-builder');
const { buildFleetScorecard } = require('../src/core/executive-scorecard');
const { initLedger, appendAttestation } = require('../src/core/attestation-ledger');

const COMMIT_SHA = 'a'.repeat(40);
const FIXED_ISO = '2026-11-28T00:00:00.000Z';
const CONSOLE_BIN = path.resolve(__dirname, '../bin/gatetest-console.js');

function populateFullEvidenceBundle(dir, keys, { extraFindings = [] } = {}) {
  const payload = { commit: COMMIT_SHA, verdict: 'PASSED', timestamp: FIXED_ISO };
  const sig = crypto.sign(null, Buffer.from(canonicalJson(payload), 'utf8'), keys.privateKeyPem).toString('base64');
  fs.writeFileSync(path.join(dir, 'attestation.ed25519.json'), JSON.stringify({
    algorithm: 'Ed25519', keyId: keys.keyId, payload, signature: sig,
  }));

  const sbom = {
    bomFormat: 'CycloneDX', specVersion: '1.6',
    components: [{ name: 'acorn', version: '8.14.0' }, { name: 'pngjs', version: '7.0.0' }, { name: 'pixelmatch', version: '7.2.0' }],
    dependencies: [{ ref: 'root', dependsOn: [] }],
  };
  const aibom = {
    bomFormat: 'CycloneDX', specVersion: '1.6',
    components: [
      { type: 'machine-learning-model', name: 'local-embedder', version: '1.0.0' },
      { type: 'machine-learning-model', name: 'local-reranker', version: '2.0.0' },
    ],
  };
  fs.writeFileSync(path.join(dir, 'sbom.cdx.json'), JSON.stringify(sbom));
  fs.writeFileSync(path.join(dir, 'aibom.cdx.json'), JSON.stringify(aibom));
  fs.writeFileSync(path.join(dir, 'invariants.json'), JSON.stringify({
    packName: 'sovereign-bank-pack', verification: { verified: ['tenant-scope', 'zero-egress'], unproven: [] }, findings: [],
  }));
  fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify({
    gatetest: { gateStatus: 'PASSED', timestamp: FIXED_ISO }, findings: extraFindings,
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

describe('sovereign-console-snapshot: static zero-server HTML snapshot exporter', () => {
  const tempDirs = [];
  const mkDir = (prefix) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tempDirs.push(d); return d; };
  after(() => { for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true }); });

  it('positive control: full signed evidence bundle exports deterministic zero-JS static HTML with digests and compliance', () => {
    const dir = mkDir('gt-snap-pos-');
    const outDir = mkDir('gt-snap-out-');
    const keys = generateAttestationKeypair();
    populateFullEvidenceBundle(dir, keys);

    const outA = path.join(outDir, 'snapshot-a.html');
    const outB = path.join(outDir, 'snapshot-b.html');
    const snapA = writeConsoleSnapshot({ evidenceDir: dir, publicKeyPem: keys.publicKeyPem, generatedAt: FIXED_ISO, outFile: outA });
    const snapB = writeConsoleSnapshot({ evidenceDir: dir, publicKeyPem: keys.publicKeyPem, generatedAt: FIXED_ISO, outFile: outB });

    assert.equal(snapA.ok, true);
    assert.equal(snapA.verdict, 'PASSED');
    assert.equal(snapA.outFile, path.resolve(outA));
    assert.equal(snapA.evidence.attestation.status, 'VERIFIED');
    assert.equal(snapA.compliance.craAnnex.status, 'PASSED');
    assert.equal(snapA.compliance.executiveScorecard.status, 'PASSED');
    assert.equal(snapA.compliance.attestationLedger.status, 'PASSED');
    assert.match(snapA.sha256, /^[0-9a-f]{64}$/);
    assert.match(snapA.evidenceDigest, /^[0-9a-f]{64}$/);
    assert.equal(snapA.sha256, snapB.sha256, 'identical inputs and timestamp must produce deterministic HTML hash');
    assert.equal(snapA.html, snapB.html, 'rendered HTML must be byte-for-byte deterministic');

    const diskHtml = fs.readFileSync(outA, 'utf8');
    assert.equal(diskHtml, snapA.html);
    assert.equal(Buffer.byteLength(diskHtml, 'utf8'), snapA.bytes);
    assert.ok(diskHtml.includes('PASSED') && diskHtml.includes('VERIFIED'));
    assert.ok(diskHtml.includes('3 SBOM') && diskHtml.includes('2 AIBOM'));
    assert.ok(diskHtml.includes('EU CRA Technical Annex'));
    assert.ok(diskHtml.includes(`Snapshot Generated: ${FIXED_ISO}`));
    assert.ok(diskHtml.includes('Evidence Digest (SHA-256):') && diskHtml.includes(snapA.evidenceDigest));
    assert.ok(diskHtml.includes(`Mode: ${SNAPSHOT_MODE_LABEL}`));
    assert.ok(!/<script\b/i.test(diskHtml), 'zero <script tags allowed in static snapshot');
    assert.ok(!/https?:\/\//i.test(diskHtml), 'zero external URLs allowed in zero-egress snapshot');
    assert.deepEqual(fs.readdirSync(outDir).sort(), ['snapshot-a.html', 'snapshot-b.html'], 'no leftover temp files');
  });

  it('negative / honesty control: empty evidenceDir reports NOT CHECKED and missing evidenceDir fails closed', () => {
    const emptyDir = mkDir('gt-snap-empty-');
    const snap = buildConsoleSnapshot({ evidenceDir: emptyDir, generatedAt: FIXED_ISO });
    assert.equal(snap.ok, true);
    assert.equal(snap.verdict, 'NOT CHECKED');
    assert.equal(snap.overallComplianceStatus, 'NOT CHECKED');
    assert.ok(snap.html.includes('NOT CHECKED'));
    assert.ok(!snap.html.includes('>PASSED<'), 'empty directory must never fake PASSED');

    const missingDir = path.join(emptyDir, 'does-not-exist');
    assert.throws(() => buildConsoleSnapshot({ evidenceDir: missingDir }), /Evidence directory unavailable/i);
    assert.throws(() => buildConsoleSnapshot({ evidenceDir: '' }), /requires a valid evidenceDir/i);
  });

  it('adversarial controls: escapes XSS payloads in findings and refuses symlink outFile via O_NOFOLLOW', () => {
    const dir = mkDir('gt-snap-adv-');
    const outDir = mkDir('gt-snap-adv-out-');
    const keys = generateAttestationKeypair();
    populateFullEvidenceBundle(dir, keys, {
      extraFindings: [{
        rule: 'security:xss-sink', severity: 'error', standing: 'proven', file: 'src/view.js', line: 17,
        message: 'Payload <script>alert("pwn")</script><img src=x onerror=alert(1)>',
      }],
    });

    const outHtml = path.join(outDir, 'xss-safe.html');
    const snap = writeConsoleSnapshot({ evidenceDir: dir, publicKeyPem: keys.publicKeyPem, generatedAt: FIXED_ISO, outFile: outHtml });
    assert.ok(snap.html.includes('&lt;script&gt;alert(&quot;pwn&quot;)&lt;/script&gt;'));
    assert.ok(!/<script\b/i.test(snap.html), 'raw <script tag must never appear');

    const victimFile = path.join(outDir, 'victim.txt');
    fs.writeFileSync(victimFile, 'DO_NOT_OVERWRITE');
    const symlinkTarget = path.join(outDir, 'evil-link.html');
    fs.symlinkSync(victimFile, symlinkTarget);
    assert.throws(
      () => writeConsoleSnapshot({ evidenceDir: dir, publicKeyPem: keys.publicKeyPem, outFile: symlinkTarget }),
      /symlink/i,
    );
    assert.equal(fs.readFileSync(victimFile, 'utf8'), 'DO_NOT_OVERWRITE', 'symlink target file must remain untouched');
    assert.equal(fs.readdirSync(outDir).filter((f) => f.endsWith('.tmp')).length, 0, 'zero temp leaks after symlink refusal');
  });

  it('CLI end-to-end control: gatetest-console --export-html writes snapshot, exits 0, and leaves zero temp files', () => {
    const dir = mkDir('gt-snap-cli-ev-');
    const outDir = mkDir('gt-snap-cli-out-');
    const keys = generateAttestationKeypair();
    populateFullEvidenceBundle(dir, keys);

    const pubPath = path.join(outDir, 'ed25519.pub.pem');
    fs.writeFileSync(pubPath, keys.publicKeyPem, 'utf8');
    const outPath = path.join(outDir, 'console-snapshot.html');

    const proc = spawnSync(process.execPath, [
      CONSOLE_BIN, '--dir', dir, '--pubkey', pubPath, '--export-html', outPath,
    ], { encoding: 'utf8', timeout: 15000 });

    assert.equal(proc.status, 0, `CLI failed: ${proc.stderr}`);
    assert.match(proc.stdout, /Wrote static Sovereign Audit Console snapshot: .* \(verdict=PASSED, sha256=[0-9a-f]{64}\)/);
    assert.ok(fs.existsSync(outPath), 'exported HTML file must exist');
    const html = fs.readFileSync(outPath, 'utf8');
    assert.ok(html.includes('PASSED') && html.includes('VERIFIED') && html.includes(`Mode: ${SNAPSHOT_MODE_LABEL}`));
    assert.ok(!/<script\b/i.test(html), 'CLI snapshot must contain zero script tags');

    const outPathEq = path.join(outDir, 'console-eq.html');
    const procEq = spawnSync(process.execPath, [
      CONSOLE_BIN, '--dir', dir, '--pubkey', pubPath, `--export-html=${outPathEq}`,
    ], { encoding: 'utf8', timeout: 15000 });
    assert.equal(procEq.status, 0, `CLI --export-html= failed: ${procEq.stderr}`);
    assert.ok(fs.existsSync(outPathEq));

    const leftovers = fs.readdirSync(outDir).filter((f) => f.endsWith('.tmp') || f.startsWith('.gatetest-'));
    assert.deepEqual(leftovers, [], 'CLI export must leave zero temp files');
  });
});

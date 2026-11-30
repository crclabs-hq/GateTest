'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SECURITY_HEADERS, startSovereignConsole } = require('../src/core/sovereign-console');
const { COMPLIANCE_FILES, loadComplianceEvidence } = require('../src/core/sovereign-console-compliance');
const { generateAttestationKeypair, createMergeAttestation } = require('../src/core/merge-attestation');
const { buildCraTechnicalAnnex, signCraAnnex } = require('../src/core/cra-annex-builder');
const { evaluateAiActReadiness, signAiActDossier } = require('../src/core/eu-ai-act-conformity');
const { buildFleetScorecard } = require('../src/core/executive-scorecard');
const { initLedger, appendAttestation } = require('../src/core/attestation-ledger');

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const COMMIT_SHA = '1'.repeat(40);

function flipBase64Byte(b64) {
  const buf = Buffer.from(b64, 'base64');
  buf[0] ^= 0x01;
  return buf.toString('base64');
}

function buildPassingComplianceFixtures(keys, { productName = 'sovereign-core' } = {}) {
  const sbom = { bomFormat: 'CycloneDX', specVersion: '1.6', components: [{ name: 'acorn', version: '8.14.0' }] };
  const vex = { bomFormat: 'CycloneDX', specVersion: '1.6', vulnerabilities: [] };
  const sca = { checked: true, findings: [] };
  const craAnnex = buildCraTechnicalAnnex({
    productName, productVersion: '2.4.0', repo: 'acme/sovereign-core', commitSha: COMMIT_SHA,
    sbom, vex, sca, blockingFindings: 0, attestationsVerified: 1, secretFindings: 0,
    securityTxtPresent: true, securityMdPresent: true, updateDiffAudited: true,
  }, { generatedAt: '2026-11-27T00:00:00.000Z' });
  const craDsse = signCraAnnex(craAnnex, keys.privateKeyPem);

  const mergeDsse = createMergeAttestation(
    { passed: true, gateStatus: 'PASSED', results: [] },
    keys.privateKeyPem,
    { repo: 'acme/sovereign-core', commitSha: COMMIT_SHA },
  );
  const aibom = {
    bomFormat: 'CycloneDX', specVersion: '1.6',
    components: [{
      id: 'model-weight:local-embed', name: 'local-embed', type: 'machine-learning-model',
      version: '1.0.0', hashes: [{ alg: 'SHA-256', content: SHA_A }],
    }],
  };
  const aiDossier = evaluateAiActReadiness({
    systemName: 'sovereign-assistant', commitSha: COMMIT_SHA, riskTier: 'high-risk',
    aibom, attestations: [mergeDsse], publicKeyPem: keys.publicKeyPem,
    oversightReviews: [{ assetId: 'model-weight:local-embed', reviewer: 'alice.sec@acme.test', decision: 'approved', role: 'security-lead' }],
    securitySummary: { gateStatus: 'PASSED', blockingFindings: 0, promptBoundaryChecks: { passed: true }, agentBoundaryChecks: { passed: true } },
  }, { evaluatedAt: '2026-11-27T00:00:00.000Z' });
  const aiDsse = signAiActDossier(aiDossier, keys.privateKeyPem);

  const scorecard = buildFleetScorecard([
    { repo: 'acme/sovereign-core', commitSha: COMMIT_SHA, verdict: 'PASSED', blockingCount: 0, advisoryCount: 0, attestationVerified: true },
    { repo: 'acme/billing-edge', commitSha: '2'.repeat(40), verdict: 'PASSED', blockingCount: 0, advisoryCount: 0, attestationVerified: true },
  ], { fleetName: 'Sovereign Estate', generatedAt: '2026-11-27T00:00:00.000Z' });

  return { craAnnex, craDsse, aiDossier, aiDsse, mergeDsse, scorecard };
}

describe('sovereign-console-compliance: offline compliance & governance views', () => {
  const tempDirs = [];
  const mkDir = (prefix) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tempDirs.push(d); return d; };
  after(() => { for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true }); });

  it('positive control: verifies signed CRA, signed EU AI Act, fleet scorecard, and hash-chained ledger; escapes HTML safely', async () => {
    const dir = mkDir('gt-comp-pos-');
    const keys = generateAttestationKeypair();
    const xssProduct = 'core-<script>alert("xss")</script>';
    const fx = buildPassingComplianceFixtures(keys, { productName: xssProduct });

    fs.writeFileSync(path.join(dir, COMPLIANCE_FILES.craAnnexDsse), JSON.stringify(fx.craDsse));
    fs.writeFileSync(path.join(dir, COMPLIANCE_FILES.euAiActDsse), JSON.stringify(fx.aiDsse));
    fs.writeFileSync(path.join(dir, COMPLIANCE_FILES.executiveScorecard), JSON.stringify(fx.scorecard));

    const ledgerPath = path.join(dir, COMPLIANCE_FILES.attestationLedgerJsonl);
    initLedger(ledgerPath, {
      operatorKeyId: keys.keyId, operatorPublicKeyPem: keys.publicKeyPem,
      operatorPrivateKeyPem: keys.privateKeyPem, timestamp: '2026-11-26T00:00:00.000Z',
    });
    appendAttestation(ledgerPath, {
      dsseEnvelope: fx.mergeDsse, commitSha: COMMIT_SHA, repo: 'acme/sovereign-core',
      signerKeyId: keys.keyId, timestamp: '2026-11-27T00:00:00.000Z', operatorPrivateKeyPem: keys.privateKeyPem,
    });

    const instance = await startSovereignConsole({ evidenceDir: dir, host: '127.0.0.1', port: 0, publicKeyPem: keys.publicKeyPem });
    try {
      const apiRes = await fetch(`${instance.url}/api/compliance`);
      assert.equal(apiRes.status, 200);
      for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
        assert.equal(apiRes.headers.get(k.toLowerCase()), v, `header ${k}`);
      }
      assert.equal(apiRes.headers.get('cache-control'), 'private, no-store');

      const data = await apiRes.json();
      assert.equal(data.ok, true);
      assert.equal(data.overallStatus, 'PASSED');
      assert.equal(data.craAnnex.status, 'PASSED');
      assert.equal(data.craAnnex.signatureStatus, 'verified');
      assert.equal(data.craAnnex.verified, true);
      assert.equal(data.euAiAct.status, 'PASSED');
      assert.equal(data.euAiAct.signatureStatus, 'verified');
      assert.equal(data.euAiAct.verified, true);
      assert.equal(data.executiveScorecard.status, 'PASSED');
      assert.equal(data.executiveScorecard.totalRepos, 2);
      assert.equal(data.executiveScorecard.totalBlocking, 0);
      assert.equal(data.attestationLedger.status, 'PASSED');
      assert.equal(data.attestationLedger.integrity, 'verified');
      assert.equal(data.attestationLedger.verified, true);
      assert.equal(data.attestationLedger.entriesVerified, 2);
      assert.deepEqual(data.refusedFiles, []);

      const homeRes = await fetch(`${instance.url}/`);
      assert.equal(homeRes.status, 200);
      const html = await homeRes.text();
      assert.ok(html.includes('Compliance &amp; Governance Posture'));
      assert.ok(html.includes('EU CRA Technical Annex'));
      assert.ok(html.includes('EU AI Act Conformity'));
      assert.ok(html.includes('Fleet Executive Scorecard'));
      assert.ok(html.includes('Attestation Ledger'));
      assert.ok(html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'), 'compliance XSS payload must be escaped');
      assert.ok(!html.includes('<script>'), 'no raw script tag may ever render');
      assert.ok(!/https?:\/\//i.test(html), 'zero external URLs allowed in zero-egress console HTML');
    } finally {
      await instance.close();
    }
  });

  it('tamper control: 1-byte tampered CRA DSSE signature reports BLOCKED / tampered and never PASSED', async () => {
    const dir = mkDir('gt-comp-tamper-cra-');
    const keys = generateAttestationKeypair();
    const fx = buildPassingComplianceFixtures(keys);
    const tampered = {
      ...fx.craDsse,
      signatures: [{ ...fx.craDsse.signatures[0], sig: flipBase64Byte(fx.craDsse.signatures[0].sig) }],
    };
    fs.writeFileSync(path.join(dir, COMPLIANCE_FILES.craAnnexDsse), JSON.stringify(tampered));

    const instance = await startSovereignConsole({ evidenceDir: dir, host: '127.0.0.1', port: 0, publicKeyPem: keys.publicKeyPem });
    try {
      const data = await (await fetch(`${instance.url}/api/compliance`)).json();
      assert.equal(data.craAnnex.status, 'BLOCKED');
      assert.equal(data.craAnnex.signatureStatus, 'tampered');
      assert.equal(data.craAnnex.verified, false);
      assert.equal(data.overallStatus, 'BLOCKED');
    } finally {
      await instance.close();
    }
  });

  it('tamper control: broken hash chain in attestation ledger reports BLOCKED / tampered', async () => {
    const dir = mkDir('gt-comp-tamper-ledger-');
    const keys = generateAttestationKeypair();
    const fx = buildPassingComplianceFixtures(keys);
    const ledgerPath = path.join(dir, COMPLIANCE_FILES.attestationLedgerJsonl);
    initLedger(ledgerPath, {
      operatorKeyId: keys.keyId, operatorPublicKeyPem: keys.publicKeyPem,
      operatorPrivateKeyPem: keys.privateKeyPem, timestamp: '2026-11-26T00:00:00.000Z',
    });
    appendAttestation(ledgerPath, {
      dsseEnvelope: fx.mergeDsse, commitSha: COMMIT_SHA, repo: 'acme/sovereign-core',
      signerKeyId: keys.keyId, timestamp: '2026-11-27T00:00:00.000Z', operatorPrivateKeyPem: keys.privateKeyPem,
    });
    const lines = fs.readFileSync(ledgerPath, 'utf8').trim().split('\n');
    const second = JSON.parse(lines[1]);
    second.prevHash = SHA_B;
    lines[1] = JSON.stringify(second);
    fs.writeFileSync(ledgerPath, `${lines.join('\n')}\n`);

    const instance = await startSovereignConsole({ evidenceDir: dir, host: '127.0.0.1', port: 0, publicKeyPem: keys.publicKeyPem });
    try {
      const data = await (await fetch(`${instance.url}/api/compliance`)).json();
      assert.equal(data.attestationLedger.status, 'BLOCKED');
      assert.equal(data.attestationLedger.integrity, 'tampered');
      assert.equal(data.attestationLedger.verified, false);
      assert.equal(data.overallStatus, 'BLOCKED');
    } finally {
      await instance.close();
    }
  });

  it('honesty control: empty evidenceDir and invalid JSON report NOT CHECKED; unsigned annexes summarize honestly', async () => {
    const emptyDir = mkDir('gt-comp-empty-');
    const emptyRes = loadComplianceEvidence(emptyDir, null);
    assert.equal(emptyRes.overallStatus, 'NOT CHECKED');
    assert.equal(emptyRes.craAnnex.status, 'NOT CHECKED');
    assert.equal(emptyRes.euAiAct.status, 'NOT CHECKED');
    assert.equal(emptyRes.executiveScorecard.status, 'NOT CHECKED');
    assert.equal(emptyRes.attestationLedger.status, 'NOT CHECKED');

    const badJsonDir = mkDir('gt-comp-badjson-');
    fs.writeFileSync(path.join(badJsonDir, COMPLIANCE_FILES.craAnnex), '{broken json');
    fs.writeFileSync(path.join(badJsonDir, COMPLIANCE_FILES.executiveScorecard), '{not-valid');
    const badRes = loadComplianceEvidence(badJsonDir, null);
    assert.equal(badRes.craAnnex.status, 'NOT CHECKED');
    assert.equal(badRes.executiveScorecard.status, 'NOT CHECKED');

    const unsignedDir = mkDir('gt-comp-unsigned-');
    const keys = generateAttestationKeypair();
    const fx = buildPassingComplianceFixtures(keys);
    fs.writeFileSync(path.join(unsignedDir, COMPLIANCE_FILES.craAnnex), JSON.stringify(fx.craAnnex));
    fs.writeFileSync(path.join(unsignedDir, COMPLIANCE_FILES.euAiAct), JSON.stringify(fx.aiDossier));
    const unsignedRes = loadComplianceEvidence(unsignedDir, null);
    assert.equal(unsignedRes.craAnnex.status, 'PASSED');
    assert.equal(unsignedRes.craAnnex.signatureStatus, 'unsigned');
    assert.equal(unsignedRes.craAnnex.verified, false);
    assert.equal(unsignedRes.euAiAct.status, 'PASSED');
    assert.equal(unsignedRes.euAiAct.signatureStatus, 'unsigned');
    assert.equal(unsignedRes.euAiAct.verified, false);
  });

  it('security control: symlink cra-annex.json pointing outside evidenceDir is refused fail-closed with symlink reason', async () => {
    const outside = mkDir('gt-comp-outside-');
    const dir = mkDir('gt-comp-symlink-');
    const secretFile = path.join(outside, 'secret-cra.json');
    fs.writeFileSync(secretFile, JSON.stringify({ verdict: 'PASSED', product: { name: 'SECRET_LEAK_TOKEN_999' }, clauses: [] }));
    fs.symlinkSync(secretFile, path.join(dir, COMPLIANCE_FILES.craAnnex));

    const instance = await startSovereignConsole({ evidenceDir: dir, host: '127.0.0.1', port: 0 });
    try {
      const apiRes = await fetch(`${instance.url}/api/compliance`);
      assert.equal(apiRes.status, 200);
      const raw = await apiRes.text();
      assert.ok(!raw.includes('SECRET_LEAK_TOKEN_999'), 'escaped symlink content must never leak');
      const data = JSON.parse(raw);
      assert.equal(data.craAnnex.status, 'BLOCKED');
      assert.equal(data.craAnnex.signatureStatus, 'refused');
      assert.match(data.craAnnex.reason, /symlink/i);
      assert.equal(data.overallStatus, 'BLOCKED');
      assert.equal(data.refusedFiles.length, 1);
      assert.equal(data.refusedFiles[0].file, COMPLIANCE_FILES.craAnnex);
      assert.match(data.refusedFiles[0].reason, /symlink/i);

      const html = await (await fetch(`${instance.url}/`)).text();
      assert.ok(!html.includes('SECRET_LEAK_TOKEN_999'));
      assert.ok(html.includes('Compliance Containment Refusal'));
    } finally {
      await instance.close();
    }
  });
});

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  CRA_REGULATION,
  CRA_PREDICATE_TYPE,
  CRA_CLAUSES,
  readJsonArtifactNoFollow,
  buildCraTechnicalAnnex,
  signCraAnnex,
  verifyCraAnnex,
  renderCraAnnexMarkdown,
  generateAttestationKeypair,
} = require('../src/core/cra-annex-builder');

const FIXED_TIME = '2026-11-27T12:00:00.000Z';
const SAMPLE_COMMIT = '0123456789abcdef0123456789abcdef01234567';

function sampleSbom(overrides = {}) {
  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    serialNumber: 'urn:uuid:11111111-2222-4333-8444-555555555555',
    version: 1,
    components: [
      { type: 'library', name: 'acorn', version: '8.17.0', purl: 'pkg:npm/acorn@8.17.0' },
    ],
    ...overrides,
  };
}

function sampleVex(vulnerabilities = []) {
  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    vulnerabilities,
  };
}

function fullCleanEvidence(overrides = {}) {
  return {
    productName: 'sovereign-appliance',
    productVersion: '2.4.0',
    repo: 'acme/sovereign-appliance',
    commitSha: SAMPLE_COMMIT,
    reachableExploitableCount: 0,
    vex: sampleVex([
      { id: 'CVE-2026-0001', analysis: { state: 'not_affected', justification: 'code_not_reachable' } },
    ]),
    sca: { tool: 'deterministic-sca', scannedPackages: 1, reachableCritical: 0 },
    scaChecked: true,
    blockingFindings: 0,
    secureByDefault: true,
    attestationsVerified: 2,
    attestationsFailed: 0,
    secretFindings: 0,
    sbom: sampleSbom(),
    sbomValid: true,
    securityTxtPresent: true,
    securityMdPresent: true,
    updateDiffAudited: true,
    updateChannelSigned: true,
    ...overrides,
  };
}

describe('cra-annex-builder — full PASSED release (negative control)', () => {
  it('evaluates all 8 CRA clauses as PASSED with deterministic canonical SHA-256 digests', () => {
    const evA = fullCleanEvidence();
    // Reorder JSON object keys in SBOM to verify canonical SHA-256 determinism
    const evB = fullCleanEvidence({
      sbom: {
        version: 1,
        components: [{ purl: 'pkg:npm/acorn@8.17.0', version: '8.17.0', name: 'acorn', type: 'library' }],
        specVersion: '1.6',
        serialNumber: 'urn:uuid:11111111-2222-4333-8444-555555555555',
        bomFormat: 'CycloneDX',
      },
    });

    const annexA = buildCraTechnicalAnnex(evA, { generatedAt: FIXED_TIME });
    const annexB = buildCraTechnicalAnnex(evB, { generatedAt: FIXED_TIME });

    assert.equal(CRA_CLAUSES.length, 8);
    assert.equal(annexA.regulation, CRA_REGULATION);
    assert.equal(annexA.verdict, 'PASSED');
    assert.equal(annexA.counts.passed, 8);
    assert.equal(annexA.counts.blocked, 0);
    assert.equal(annexA.counts.advisory, 0);
    assert.equal(annexA.counts.notChecked, 0);
    assert.match(annexA.digests.sbomSha256, /^[a-f0-9]{64}$/);
    assert.match(annexA.digests.vexSha256, /^[a-f0-9]{64}$/);
    assert.match(annexA.digests.annexSha256, /^[a-f0-9]{64}$/);
    assert.equal(annexA.digests.sbomSha256, annexB.digests.sbomSha256);
    assert.equal(annexA.digests.annexSha256, annexB.digests.annexSha256);
  });
});

describe('cra-annex-builder — BLOCKED violations (positive controls)', () => {
  it('blocks release on known exploitable reachable vulnerability (CRA-ANNEX1-I-1)', () => {
    const annex = buildCraTechnicalAnnex(fullCleanEvidence({
      reachableExploitableCount: 2,
      vex: sampleVex([
        { id: 'CVE-2026-9001', reachable: true, analysis: { state: 'exploitable' } },
        { id: 'CVE-2026-9002', reachable: true, analysis: { state: 'exploitable' } },
      ]),
    }), { generatedAt: FIXED_TIME });

    assert.equal(annex.verdict, 'BLOCKED');
    const c1 = annex.clauses.find((c) => c.id === 'CRA-ANNEX1-I-1');
    assert.equal(c1.status, 'BLOCKED');
    assert.match(c1.detail, /2 known exploitable reachable/);
    assert.equal(annex.counts.blocked, 1);
  });

  it('blocks on blocking static findings, hardcoded secrets, zero attestations, or invalid SBOM', () => {
    const annex = buildCraTechnicalAnnex(fullCleanEvidence({
      blockingFindings: 3,
      secretFindings: 1,
      attestationsVerified: 0,
      sbom: sampleSbom({ specVersion: '1.4' }),
      securityTxtPresent: false,
      securityMdPresent: false,
      updateDiffAudited: false,
    }), { generatedAt: FIXED_TIME });

    assert.equal(annex.verdict, 'BLOCKED');
    const byId = Object.fromEntries(annex.clauses.map((c) => [c.id, c.status]));
    assert.equal(byId['CRA-ANNEX1-I-2'], 'BLOCKED');
    assert.equal(byId['CRA-ANNEX1-I-3'], 'BLOCKED');
    assert.equal(byId['CRA-ANNEX1-I-4'], 'BLOCKED');
    assert.equal(byId['CRA-ANNEX1-II-1'], 'BLOCKED');
    assert.equal(byId['CRA-ANNEX1-II-2'], 'BLOCKED');
    assert.equal(byId['CRA-ANNEX1-II-3'], 'BLOCKED');
  });
});

describe('cra-annex-builder — four-state honesty (NOT CHECKED & ADVISORY)', () => {
  it('reports NOT CHECKED (never PASSED) when SBOM or VEX evidence is missing', () => {
    const missingSbomVex = fullCleanEvidence({
      sbom: undefined,
      sbomValid: undefined,
      sbomSha256: undefined,
      vex: undefined,
      vexChecked: undefined,
      reachableExploitableCount: 0,
    });
    const annex = buildCraTechnicalAnnex(missingSbomVex, { generatedAt: FIXED_TIME });

    assert.equal(annex.verdict, 'NOT CHECKED');
    const byId = Object.fromEntries(annex.clauses.map((c) => [c.id, c.status]));
    assert.equal(byId['CRA-ANNEX1-I-1'], 'NOT CHECKED');
    assert.equal(byId['CRA-ANNEX1-II-1'], 'NOT CHECKED');
    assert.equal(byId['CRA-ANNEX7-1'], 'NOT CHECKED');
    assert.equal(annex.counts.blocked, 0);
    assert.ok(annex.counts.notChecked >= 3);
  });

  it('reports NOT CHECKED for every clause when evidence object is empty', () => {
    const annex = buildCraTechnicalAnnex({}, { generatedAt: FIXED_TIME });
    assert.equal(annex.verdict, 'NOT CHECKED');
    assert.equal(annex.counts.notChecked, 8);
    assert.equal(annex.counts.passed, 0);
  });

  it('reports ADVISORY when all clauses pass with optional hardening warnings only', () => {
    const annex = buildCraTechnicalAnnex(fullCleanEvidence({
      advisoryFindings: 2,
      updateChannelSigned: false,
    }), { generatedAt: FIXED_TIME });

    assert.equal(annex.verdict, 'ADVISORY');
    const byId = Object.fromEntries(annex.clauses.map((c) => [c.id, c.status]));
    assert.equal(byId['CRA-ANNEX1-I-2'], 'ADVISORY');
    assert.equal(byId['CRA-ANNEX1-II-3'], 'ADVISORY');
    assert.equal(annex.counts.blocked, 0);
    assert.equal(annex.counts.notChecked, 0);
  });
});

describe('cra-annex-builder — DSSE v1 in-toto Ed25519 sign & offline verify', () => {
  it('signs and verifies offline with real Ed25519 keys and rejects 1-byte tampering fail-closed', () => {
    const keypair = generateAttestationKeypair();
    const otherKeypair = generateAttestationKeypair();
    const annex = buildCraTechnicalAnnex(fullCleanEvidence(), { generatedAt: FIXED_TIME });
    const envelope = signCraAnnex(annex, keypair.privateKeyPem);

    assert.equal(envelope.payloadType, 'application/vnd.in-toto+json');
    assert.equal(envelope.signatures.length, 1);
    assert.equal(envelope.signatures[0].keyid, keypair.keyId);

    const verified = verifyCraAnnex(envelope, keypair.publicKeyPem, {
      requireVerdict: 'PASSED',
      sbomSha256: annex.digests.sbomSha256,
    });
    assert.equal(verified.ok, true);
    assert.equal(verified.status, 'verified');
    assert.equal(verified.verdict, 'PASSED');
    assert.equal(verified.predicateType, CRA_PREDICATE_TYPE);

    // 1-byte tamper on DSSE payload bytes MUST fail closed
    const rawPayload = Buffer.from(envelope.payload, 'base64');
    rawPayload[Math.floor(rawPayload.length / 2)] ^= 0x01;
    const tamperedPayloadEnv = { ...envelope, payload: rawPayload.toString('base64') };
    const tamperPayloadRes = verifyCraAnnex(tamperedPayloadEnv, keypair.publicKeyPem);
    assert.equal(tamperPayloadRes.ok, false);
    assert.equal(tamperPayloadRes.status, 'invalid');

    // 1-byte tamper on Ed25519 signature bytes MUST fail closed
    const rawSig = Buffer.from(envelope.signatures[0].sig, 'base64');
    rawSig[0] ^= 0x01;
    const tamperedSigEnv = {
      ...envelope,
      signatures: [{ keyid: envelope.signatures[0].keyid, sig: rawSig.toString('base64') }],
    };
    const tamperSigRes = verifyCraAnnex(tamperedSigEnv, keypair.publicKeyPem);
    assert.equal(tamperSigRes.ok, false);
    assert.equal(tamperSigRes.status, 'invalid');

    // Wrong public key MUST fail closed
    const wrongKeyRes = verifyCraAnnex(envelope, otherKeypair.publicKeyPem);
    assert.equal(wrongKeyRes.ok, false);
    assert.equal(wrongKeyRes.status, 'invalid');

    // Missing public key reports honest not-checked
    const noKeyRes = verifyCraAnnex(envelope, null);
    assert.equal(noKeyRes.ok, false);
    assert.equal(noKeyRes.status, 'not-checked');
  });

  it('refuses to sign an annex whose verdict violates four-state honesty', () => {
    const keypair = generateAttestationKeypair();
    const annex = buildCraTechnicalAnnex(fullCleanEvidence({ blockingFindings: 1 }), { generatedAt: FIXED_TIME });
    const forged = { ...annex, verdict: 'PASSED' };
    assert.throws(() => signCraAnnex(forged, keypair.privateKeyPem), /Honesty violation/);
  });
});

describe('cra-annex-builder — Markdown rendering & TOCTOU-free artifact reader', () => {
  it('renders executive & conformity-assessor Markdown covering all 8 CRA clauses', () => {
    const annex = buildCraTechnicalAnnex(fullCleanEvidence({ reachableExploitableCount: 1 }), { generatedAt: FIXED_TIME });
    const md = renderCraAnnexMarkdown(annex);

    assert.match(md, /# EU Cyber Resilience Act \(CRA\) Technical Documentation Annex/);
    assert.match(md, /Regulation \(EU\) 2024\/2847/);
    assert.match(md, /\*\*BLOCKED\*\*/);
    assert.match(md, /https:\/\/gatetest\.io\/attestations\/eu-cra-annex\/v1/);
    for (const clause of CRA_CLAUSES) {
      assert.ok(md.includes(`\`${clause.id}\``), `Markdown missing clause ${clause.id}`);
    }
    assert.ok(!md.includes('/Users/'), 'Markdown must not leak host paths');
  });

  it('reads regular JSON artifacts via openSync(O_NOFOLLOW) and rejects symlinks cleanly', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-cra-test-'));
    try {
      const sbomPath = path.join(tmpDir, 'sbom.json');
      const linkPath = path.join(tmpDir, 'sbom-link.json');
      fs.writeFileSync(sbomPath, JSON.stringify(sampleSbom()), 'utf8');
      fs.symlinkSync(sbomPath, linkPath);

      const okRes = readJsonArtifactNoFollow(sbomPath);
      assert.equal(okRes.ok, true);
      assert.match(okRes.sha256, /^[a-f0-9]{64}$/);
      assert.equal(okRes.value.bomFormat, 'CycloneDX');

      const linkRes = readJsonArtifactNoFollow(linkPath);
      assert.equal(linkRes.ok, false);
      assert.match(linkRes.reason, /Symlink/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

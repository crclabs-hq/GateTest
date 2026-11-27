'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { generateAttestationKeypair } = require('../src/core/merge-attestation');
const {
  ROE_PREDICATE_TYPE,
  ALLOWED_DEFENSIVE_MODES,
  IMMUTABLE_FORBIDDEN_ACTIONS,
  createEngagementScope,
  signEngagementScope,
  verifyEngagementScope,
  isTargetAuthorized,
  buildComplianceReadinessDossier,
  renderComplianceReadinessMarkdown,
} = require('../src/core/compliance-engagement');

function baseScopeInput(overrides = {}) {
  return {
    engagementId: 'ENG-2026-0042',
    clientLegalName: 'Acme Sovereign Holdings Ltd.',
    authorizingOfficer: { name: 'Elena Vance', title: 'CISO', email: 'evance@example.com' },
    counselSignoffRef: 'GC-MEMO-2026-8841',
    authorizedTargets: {
      domains: ['example.com', '*.staging.example.com'],
      repos: ['acme/checkout-api', 'acme/web-portal'],
      stagingLoopbackOnly: true,
    },
    allowedModes: ['static-ast', 'passive-posture', 'local-staging-auth', 'sbom-vex', 'supply-chain'],
    validFrom: '2026-01-01T00:00:00Z',
    validUntil: '2026-06-30T23:59:59Z',
    ...overrides,
  };
}

describe('Signed Rules-of-Engagement (RoE) Scope Authorization', () => {
  it('positive control: creates, signs, verifies RoE scope and authorizes exact domain, wildcard subdomain, repo, and loopback staging', () => {
    const kp = generateAttestationKeypair();
    const scope = createEngagementScope(baseScopeInput());
    assert.deepStrictEqual(scope.forbiddenActions, [...IMMUTABLE_FORBIDDEN_ACTIONS]);
    assert.deepStrictEqual(scope.allowedModes, [...ALLOWED_DEFENSIVE_MODES].sort());

    const envelope = signEngagementScope(scope, kp.privateKeyPem);
    assert.strictEqual(envelope.payloadType, 'application/vnd.in-toto+json');
    assert.strictEqual(envelope.signatures.length, 1);
    assert.strictEqual(envelope.signatures[0].keyid, kp.keyId);

    const verified = verifyEngagementScope(envelope, kp.publicKeyPem, { nowIso: '2026-03-15T12:00:00Z' });
    assert.strictEqual(verified.ok, true);
    assert.strictEqual(verified.status, 'PASSED');
    assert.strictEqual(verified.keyId, kp.keyId);
    assert.strictEqual(verified.statement.predicateType, ROE_PREDICATE_TYPE);
    assert.match(verified.subjectSha256, /^[0-9a-f]{64}$/);

    const exactDomain = isTargetAuthorized(verified, 'example.com', 'passive-posture', '2026-03-15T12:00:00Z');
    assert.strictEqual(exactDomain.authorized, true);

    const wildcardDomain = isTargetAuthorized(verified, 'https://api.staging.example.com/health', 'passive-posture', '2026-03-15T12:00:00Z');
    assert.strictEqual(wildcardDomain.authorized, true);

    const nestedWildcard = isTargetAuthorized(verified, 'v2.payments.staging.example.com', 'passive-posture', '2026-03-15T12:00:00Z');
    assert.strictEqual(nestedWildcard.authorized, true);

    const repoAuth = isTargetAuthorized(verified, 'acme/checkout-api', 'static-ast', '2026-03-15T12:00:00Z');
    assert.strictEqual(repoAuth.authorized, true);

    const loopbackAuth = isTargetAuthorized(verified, 'http://127.0.0.1:4100/login', 'local-staging-auth', '2026-03-15T12:00:00Z');
    assert.strictEqual(loopbackAuth.authorized, true);
  });

  it('security control: rejects 1-byte tampered DSSE signature and payload fail-closed', () => {
    const kp = generateAttestationKeypair();
    const envelope = signEngagementScope(baseScopeInput(), kp.privateKeyPem);

    const sigTampered = structuredClone(envelope);
    const sigStr = sigTampered.signatures[0].sig;
    sigTampered.signatures[0].sig = (sigStr[0] === 'A' ? 'B' : 'A') + sigStr.slice(1);
    const resSig = verifyEngagementScope(sigTampered, kp.publicKeyPem, { nowIso: '2026-03-15T12:00:00Z' });
    assert.strictEqual(resSig.ok, false);
    assert.strictEqual(resSig.status, 'BLOCKED');
    assert.match(resSig.reason, /signature/i);

    const payloadTampered = structuredClone(envelope);
    const decoded = JSON.parse(Buffer.from(payloadTampered.payload, 'base64').toString('utf8'));
    decoded.predicate.scope.clientLegalName = 'Tampered Corp';
    payloadTampered.payload = Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64');
    const resPayload = verifyEngagementScope(payloadTampered, kp.publicKeyPem, { nowIso: '2026-03-15T12:00:00Z' });
    assert.strictEqual(resPayload.ok, false);
    assert.strictEqual(resPayload.status, 'BLOCKED');

    const noKey = verifyEngagementScope(envelope, '', { nowIso: '2026-03-15T12:00:00Z' });
    assert.strictEqual(noKey.ok, false);
    assert.strictEqual(noKey.status, 'NOT CHECKED');
  });

  it('security control: rejects expired and not-yet-active engagement windows and windows exceeding 365 days', () => {
    const kp = generateAttestationKeypair();
    const envelope = signEngagementScope(baseScopeInput(), kp.privateKeyPem);

    const expired = verifyEngagementScope(envelope, kp.publicKeyPem, { nowIso: '2026-07-01T00:00:00Z' });
    assert.strictEqual(expired.ok, false);
    assert.strictEqual(expired.status, 'BLOCKED');
    assert.match(expired.reason, /expired/i);

    const tooEarly = verifyEngagementScope(envelope, kp.publicKeyPem, { nowIso: '2025-12-31T23:59:59Z' });
    assert.strictEqual(tooEarly.ok, false);
    assert.strictEqual(tooEarly.status, 'BLOCKED');
    assert.match(tooEarly.reason, /not yet active/i);

    const verified = verifyEngagementScope(envelope, kp.publicKeyPem, { nowIso: '2026-03-15T12:00:00Z' });
    assert.strictEqual(verified.ok, true);

    const expiredAuth = isTargetAuthorized(verified, 'example.com', 'passive-posture', '2026-07-02T00:00:00Z');
    assert.strictEqual(expiredAuth.authorized, false);
    assert.match(expiredAuth.reason, /expired/i);

    const earlyAuth = isTargetAuthorized(verified, 'example.com', 'passive-posture', '2025-12-01T00:00:00Z');
    assert.strictEqual(earlyAuth.authorized, false);
    assert.match(earlyAuth.reason, /not yet active/i);

    assert.throws(
      () => createEngagementScope(baseScopeInput({ validFrom: '2026-01-01T00:00:00Z', validUntil: '2027-01-03T00:00:00Z' })),
      /365 days/,
    );
  });

  it('security control: blocks suffix-spoofing domains and out-of-scope repos', () => {
    const kp = generateAttestationKeypair();
    const envelope = signEngagementScope(baseScopeInput(), kp.privateKeyPem);
    const verified = verifyEngagementScope(envelope, kp.publicKeyPem, { nowIso: '2026-03-15T12:00:00Z' });

    for (const spoof of [
      'notexample.com',
      'evil-example.com',
      'evilstaging.example.com',
      'staging.example.com',
      'example.com.attacker.org',
      'sub.example.com',
    ]) {
      const res = isTargetAuthorized(verified, spoof, 'passive-posture', '2026-03-15T12:00:00Z');
      assert.strictEqual(res.authorized, false, `Expected "${spoof}" to be rejected`);
      assert.match(res.reason, /outside authorized scope/i);
    }

    const rogueRepo = isTargetAuthorized(verified, 'attacker/other-repo', 'static-ast', '2026-03-15T12:00:00Z');
    assert.strictEqual(rogueRepo.authorized, false);
    assert.match(rogueRepo.reason, /outside authorized scope/i);
  });

  it('security control: rejects disallowed offensive modes at creation, verification, and target check', () => {
    assert.throws(
      () => createEngagementScope(baseScopeInput({ allowedModes: ['static-ast', 'exploit-payloads'] })),
      /Disallowed engagement mode/,
    );

    // Forge a validly signed DSSE envelope containing an offensive mode to prove verifyEngagementScope fails closed
    const kp = generateAttestationKeypair();
    const crypto = require('node:crypto');
    const { dssePae, DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, keyIdForPublicKey } = require('../src/core/merge-attestation');
    const { canonicalJson } = require('../src/core/report-provenance');
    const badScope = { ...createEngagementScope(baseScopeInput()), allowedModes: ['static-ast', 'exploit-payloads'] };
    const digest = crypto.createHash('sha256').update(canonicalJson(badScope)).digest('hex');
    const stmt = {
      _type: IN_TOTO_STATEMENT_TYPE,
      subject: [{ name: `engagement/${badScope.engagementId}`, digest: { sha256: digest } }],
      predicateType: ROE_PREDICATE_TYPE,
      predicate: { issuedAt: badScope.validFrom, scope: badScope },
    };
    const payloadBuf = Buffer.from(canonicalJson(stmt), 'utf8');
    const privKey = crypto.createPrivateKey(kp.privateKeyPem);
    const sig = crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64');
    const forgedEnvelope = {
      payloadType: DSSE_PAYLOAD_TYPE,
      payload: payloadBuf.toString('base64'),
      signatures: [{ keyid: keyIdForPublicKey(kp.publicKeyPem), sig }],
    };

    const verBad = verifyEngagementScope(forgedEnvelope, kp.publicKeyPem, { nowIso: '2026-03-15T12:00:00Z' });
    assert.strictEqual(verBad.ok, false);
    assert.strictEqual(verBad.status, 'BLOCKED');
    assert.match(verBad.reason, /Disallowed engagement mode/);

    const goodEnv = signEngagementScope(baseScopeInput({ allowedModes: ['static-ast'] }), kp.privateKeyPem);
    const goodVer = verifyEngagementScope(goodEnv, kp.publicKeyPem, { nowIso: '2026-03-15T12:00:00Z' });
    const offensiveCheck = isTargetAuthorized(goodVer, 'acme/checkout-api', 'exploit-payloads', '2026-03-15T12:00:00Z');
    assert.strictEqual(offensiveCheck.authorized, false);
    assert.match(offensiveCheck.reason, /not a permitted defensive mode/i);

    const unauthorizedMode = isTargetAuthorized(goodVer, 'example.com', 'passive-posture', '2026-03-15T12:00:00Z');
    assert.strictEqual(unauthorizedMode.authorized, false);
    assert.match(unauthorizedMode.reason, /not authorized under engagement/i);
  });
});

describe('Multi-Framework Compliance Readiness Dossier', () => {
  const fullPassEvidence = {
    staticAudit: { status: 'PASSED', blocking: 0, advisory: 0, detail: '0 blocking AST/CFG findings' },
    webPosture: { status: 'PASSED', blocking: 0, detail: 'HSTS, CSP, TLS posture verified' },
    stagingIntegrity: { status: 'PASSED', blocking: 0, detail: 'Loopback staging auth verified' },
    sbomVex: { status: 'PASSED', blocking: 0, detail: 'CycloneDX 1.6 SBOM + VEX clean' },
    attestationsVerified: { ok: true, detail: 'Ed25519 DSSE merge receipts verified' },
    roeVerified: { ok: true, detail: 'Signed RoE scope active' },
  };

  it('positive control: complete passing evidence emits PASSED across all 6 frameworks and renders vendor-neutral Markdown', () => {
    const scope = createEngagementScope(baseScopeInput());
    const dossier = buildComplianceReadinessDossier(fullPassEvidence, {
      scope,
      generatedAt: '2026-03-15T12:00:00.000Z',
    });

    assert.strictEqual(dossier.overallStatus, 'PASSED');
    assert.strictEqual(dossier.frameworks.length, 6);
    assert.strictEqual(dossier.summary.passed, 6);
    assert.strictEqual(dossier.summary.blocked, 0);
    assert.strictEqual(dossier.summary.notChecked, 0);

    for (const id of ['SOC2', 'ISO27001', 'PCI-DSS-4.0', 'HIPAA', 'EU-CRA', 'EU-AI-ACT']) {
      assert.strictEqual(dossier.byFramework[id].status, 'PASSED', `Expected ${id} PASSED`);
    }

    const md = renderComplianceReadinessMarkdown(dossier);
    assert.match(md, /# Compliance Readiness Dossier/);
    assert.match(md, /ENG-2026-0042/);
    assert.match(md, /GC-MEMO-2026-8841/);
    for (const id of ['SOC2', 'ISO27001', 'PCI-DSS-4.0', 'HIPAA', 'EU-CRA', 'EU-AI-ACT']) {
      assert.ok(md.includes(id), `Markdown missing ${id}`);
    }
    const lowerMd = md.toLowerCase();
    for (const vendor of ['open' + 'ai', 'anthro' + 'pic', 'clau' + 'de', 'gpt-' + '4', 'gem' + 'ini', 'copi' + 'lot']) {
      assert.strictEqual(lowerMd.includes(vendor), false, `Markdown must remain vendor-neutral (found "${vendor}")`);
    }
  });

  it('honesty control: partial/missing evidence and reportOnly runs emit NOT CHECKED, never fake PASSED', () => {
    const partial = buildComplianceReadinessDossier({
      staticAudit: { status: 'PASSED' },
      roeVerified: { ok: true },
      webPosture: { status: 'PASSED', reportOnly: true },
    });
    assert.strictEqual(partial.overallStatus, 'NOT CHECKED');
    assert.strictEqual(partial.evidence.webPosture.status, 'NOT CHECKED');
    assert.strictEqual(partial.evidence.sbomVex.status, 'NOT CHECKED');
    assert.strictEqual(partial.summary.passed, 0);
    assert.strictEqual(partial.summary.notChecked, 6);

    for (const fw of partial.frameworks) {
      assert.strictEqual(fw.status, 'NOT CHECKED');
    }
  });

  it('blocking control: any blocking finding emits BLOCKED on affected frameworks and overall status', () => {
    const blocked = buildComplianceReadinessDossier({
      ...fullPassEvidence,
      staticAudit: { status: 'BLOCKED', blocking: 2, detail: '2 critical SQLi findings' },
    });
    assert.strictEqual(blocked.overallStatus, 'BLOCKED');
    assert.strictEqual(blocked.summary.blocked, 6);
    for (const fw of blocked.frameworks) {
      assert.strictEqual(fw.status, 'BLOCKED');
    }

    const advisory = buildComplianceReadinessDossier({
      ...fullPassEvidence,
      webPosture: { status: 'ADVISORY', advisory: 1, detail: 'Optional Referrer-Policy advisory' },
    });
    assert.strictEqual(advisory.overallStatus, 'ADVISORY');
    assert.strictEqual(advisory.summary.advisory, 6);
  });
});

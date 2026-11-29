'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const {
  SCHEMA_VERSION,
  REGULATION_ID,
  EU_AI_ACT_PREDICATE_TYPE,
  EU_AI_ACT_ARTICLES,
  evaluateAiActReadiness,
  signAiActDossier,
  verifyAiActDossier,
  renderAiActMarkdown,
} = require('../src/core/eu-ai-act-conformity');
const {
  DSSE_PAYLOAD_TYPE,
  IN_TOTO_STATEMENT_TYPE,
  generateAttestationKeypair,
  createMergeAttestation,
} = require('../src/core/merge-attestation');

const SAMPLE_COMMIT = '4f8c2a9b7d1e3c5a6b8d0e2f4a6c8e0b2d4f6a8c';
const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);
const DIGEST_C = 'c'.repeat(64);
const DIGEST_D = 'd'.repeat(64);
const VENDOR_BLOCKLIST_RE = /\b(?:openai|anthropic|claude|gpt-?[345]|gemini|llama|mistral|deepseek|cohere|bedrock|perplexity|grok)\b/i;

function makeCleanAibom(extraComponents = [], extraProps = []) {
  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    serialNumber: 'urn:uuid:11111111-2222-4333-8444-555555555555',
    version: 1,
    metadata: {
      timestamp: '2026-11-27T12:00:00Z',
      properties: [{ name: 'gatetest:bom-kind', value: 'aibom' }, ...extraProps],
    },
    components: [
      {
        type: 'machine-learning-model',
        'bom-ref': 'aibom:model:sovereign-risk-scorer-v2',
        name: 'sovereign-risk-scorer-v2',
        version: '2.1.0',
        hashes: [{ alg: 'SHA-256', content: DIGEST_A }],
        properties: [{ name: 'gatetest:aibom:category', value: 'model-weight' }],
      },
      {
        type: 'data',
        'bom-ref': 'aibom:prompt:triage-system-prompt',
        name: 'triage-system-prompt',
        version: '1.4.0',
        hashes: [{ alg: 'SHA-256', content: DIGEST_B }],
        properties: [{ name: 'gatetest:aibom:category', value: 'prompt-template' }],
      },
      {
        type: 'data',
        'bom-ref': 'aibom:dataset:regulated-eval-corpus',
        name: 'regulated-eval-corpus',
        version: '2026.11',
        hashes: [{ alg: 'SHA-256', content: DIGEST_C }],
        properties: [{ name: 'gatetest:aibom:category', value: 'dataset-ref' }],
      },
      {
        type: 'application',
        'bom-ref': 'aibom:tool:policy-lookup-mcp',
        name: 'policy-lookup-mcp',
        version: '1.2.3',
        hashes: [{ alg: 'SHA-256', content: DIGEST_D }],
        properties: [{ name: 'gatetest:aibom:category', value: 'agent-tool-manifest' }],
      },
      ...extraComponents,
    ],
  };
}

function makeSignedMergeAttestation(keypair, summaryOverrides = {}) {
  const summary = {
    passed: true,
    gateStatus: 'PASSED',
    results: [{ module: 'security', status: 'passed', checks: [] }],
    trust: { mode: 'trusted', total: 0, counts: {} },
    ...summaryOverrides,
  };
  return createMergeAttestation(summary, keypair.privateKeyPem, {
    repo: 'acme/credit-decision-engine',
    commitSha: SAMPLE_COMMIT,
    issuedAt: '2026-11-27T12:05:00Z',
  });
}

function makeFullOversightReviews(keyId) {
  return [
    { assetId: 'aibom:model:sovereign-risk-scorer-v2', reviewer: 'elena.vargas@acme.example', role: 'AI Risk Officer', decision: 'approved', reviewedAt: '2026-11-27T11:50:00Z', attestationKeyId: keyId },
    { assetId: 'aibom:prompt:triage-system-prompt', reviewer: 'marcus.chen@acme.example', role: 'Principal Security Engineer', decision: 'approved', reviewedAt: '2026-11-27T11:52:00Z', attestationKeyId: keyId },
    { assetId: 'aibom:dataset:regulated-eval-corpus', reviewer: 'elena.vargas@acme.example', role: 'AI Risk Officer', decision: 'approved', reviewedAt: '2026-11-27T11:54:00Z', attestationKeyId: keyId },
    { assetId: 'aibom:tool:policy-lookup-mcp', reviewer: 'marcus.chen@acme.example', role: 'Principal Security Engineer', decision: 'approved', reviewedAt: '2026-11-27T11:56:00Z', attestationKeyId: keyId },
  ];
}

function makeCleanSecuritySummary() {
  return {
    passed: true,
    gateStatus: 'PASSED',
    blockingFindings: 0,
    advisoryFindings: 0,
    promptBoundaryChecks: { status: 'PASSED', passed: true, blocking: 0 },
    agentBoundaryChecks: { status: 'PASSED', passed: true, blocking: 0 },
    trust: { mode: 'trusted', total: 0, counts: {} },
  };
}

describe('eu-ai-act-conformity — catalog & full PASSED high-risk dossier', () => {
  it('exposes the five EU AI Act governance articles and passes a fully evidenced high-risk system', () => {
    assert.deepEqual(Object.keys(EU_AI_ACT_ARTICLES), ['ART-11', 'ART-12', 'ART-14', 'ART-15', 'ART-53']);
    const kp = generateAttestationKeypair();
    const mergeAtt = makeSignedMergeAttestation(kp);

    const dossier = evaluateAiActReadiness({
      systemName: 'acme/credit-decision-engine',
      commitSha: SAMPLE_COMMIT,
      riskTier: 'high-risk',
      aibom: makeCleanAibom(),
      attestations: [mergeAtt],
      publicKeyPem: kp.publicKeyPem,
      oversightReviews: makeFullOversightReviews(kp.keyId),
      securitySummary: makeCleanSecuritySummary(),
    }, { evaluatedAt: '2026-11-27T12:10:00Z' });

    assert.equal(dossier.schemaVersion, SCHEMA_VERSION);
    assert.equal(dossier.regulation, REGULATION_ID);
    assert.equal(dossier.verdict, 'PASSED');
    assert.equal(dossier.riskTier, 'high-risk');
    assert.equal(dossier.summary.passed, 5);
    assert.equal(dossier.summary.blocked, 0);
    assert.equal(dossier.summary.notChecked, 0);
    assert.match(dossier.aibomDigest, /^[a-f0-9]{64}$/);
    for (const id of ['ART-11', 'ART-12', 'ART-14', 'ART-15', 'ART-53']) {
      assert.equal(dossier.articles[id].status, 'PASSED', `${id} must be PASSED`);
    }
    assert.equal(dossier.oversightLog.length, 4);
    assert.ok(dossier.oversightLog.every((row) => row.compliant && row.dsseStatus === 'verified' && row.reviewer));
    assert.equal(dossier.inventorySummary.modelWeights, 1);
    assert.equal(dossier.inventorySummary.promptTemplates, 1);
    assert.equal(dossier.inventorySummary.datasetRefs, 1);
    assert.equal(dossier.inventorySummary.agentToolManifests, 1);
    assert.equal(dossier.inventorySummary.shadowCount, 0);
    assert.equal(dossier.inventorySummary.unpinnedCount, 0);
  });

  it('rejects invalid riskTier values fail-closed', () => {
    assert.throws(() => evaluateAiActReadiness({ riskTier: 'unknown-tier' }), /Invalid EU AI Act riskTier/);
  });
});

describe('eu-ai-act-conformity — positive controls (BLOCKED on tampering or shadow AI)', () => {
  it('blocks ART-12 and overall dossier when a DSSE merge attestation is tampered by 1 byte', () => {
    const kp = generateAttestationKeypair();
    const att = makeSignedMergeAttestation(kp);
    const decoded = Buffer.from(att.payload, 'base64').toString('utf8');
    const tampered = { ...att, payload: Buffer.from(decoded.replace('PASSED', 'PASSEd'), 'utf8').toString('base64') };

    const dossier = evaluateAiActReadiness({
      systemName: 'acme/credit-decision-engine',
      commitSha: SAMPLE_COMMIT,
      riskTier: 'high-risk',
      aibom: makeCleanAibom(),
      attestations: [tampered],
      publicKeyPem: kp.publicKeyPem,
      oversightReviews: makeFullOversightReviews(kp.keyId),
      securitySummary: makeCleanSecuritySummary(),
    });

    assert.equal(dossier.verdict, 'BLOCKED');
    assert.equal(dossier.articles['ART-12'].status, 'BLOCKED');
    assert.equal(dossier.articles['ART-14'].status, 'BLOCKED');
    assert.equal(dossier.auditTrail.tamperedCount, 1);
    assert.ok(dossier.oversightLog.every((row) => row.dsseStatus === 'tampered'));
  });

  it('blocks ART-14 and ART-53 on an unreviewed shadow AI weight and unpinned agent tool', () => {
    const kp = generateAttestationKeypair();
    const att = makeSignedMergeAttestation(kp);
    const dossier = evaluateAiActReadiness({
      systemName: 'acme/credit-decision-engine',
      commitSha: SAMPLE_COMMIT,
      riskTier: 'high-risk',
      aibom: makeCleanAibom(),
      inventory: {
        modelWeights: [{ id: 'weight:shadow-unapproved-v0', name: 'shadow-unapproved-v0', shadow: true, pinned: false }],
        agentToolManifests: [{ id: 'tool:unpinned-shell-exec', name: 'unpinned-shell-exec', version: 'latest', pinned: false }],
      },
      attestations: [att],
      publicKeyPem: kp.publicKeyPem,
      oversightReviews: makeFullOversightReviews(kp.keyId),
      securitySummary: makeCleanSecuritySummary(),
    });

    assert.equal(dossier.verdict, 'BLOCKED');
    assert.equal(dossier.articles['ART-11'].status, 'BLOCKED');
    assert.equal(dossier.articles['ART-14'].status, 'BLOCKED');
    assert.equal(dossier.articles['ART-53'].status, 'BLOCKED');
    assert.ok(dossier.inventorySummary.shadowCount >= 2);
    assert.ok(dossier.inventorySummary.unpinnedCount >= 2);
    assert.ok(dossier.oversightLog.some((r) => r.assetName === 'shadow-unapproved-v0' && r.reviewStatus === 'unreviewed' && !r.compliant));
  });

  it('blocks ART-14 when an automated bot signs off a high-risk asset or untrusted softening is withheld', () => {
    const kp = generateAttestationKeypair();
    const att = makeSignedMergeAttestation(kp);
    const reviews = makeFullOversightReviews(kp.keyId);
    reviews[0] = { ...reviews[0], reviewer: 'ci-auto-approver', reviewerType: 'bot', automated: true };

    const dossier = evaluateAiActReadiness({
      systemName: 'acme/credit-decision-engine',
      riskTier: 'high-risk',
      aibom: makeCleanAibom(),
      attestations: [att],
      publicKeyPem: kp.publicKeyPem,
      oversightReviews: reviews,
      securitySummary: {
        ...makeCleanSecuritySummary(),
        trust: { mode: 'untrusted', total: 2, counts: { ignore: 2 } },
      },
    });

    assert.equal(dossier.verdict, 'BLOCKED');
    assert.equal(dossier.articles['ART-14'].status, 'BLOCKED');
    assert.equal(dossier.trustContext.mode, 'untrusted');
    assert.equal(dossier.trustContext.softenedCount, 2);
    assert.ok(dossier.blockers.some((b) => b.includes('accountable human reviewer')));
    assert.ok(dossier.blockers.some((b) => b.includes('Untrusted context withheld 2')));
  });

  it('blocks ART-15 when blocking AST/CFG findings or prompt boundary failures exist', () => {
    const kp = generateAttestationKeypair();
    const dossier = evaluateAiActReadiness({
      systemName: 'acme/credit-decision-engine',
      riskTier: 'high-risk',
      aibom: makeCleanAibom(),
      attestations: [makeSignedMergeAttestation(kp)],
      publicKeyPem: kp.publicKeyPem,
      oversightReviews: makeFullOversightReviews(kp.keyId),
      securitySummary: {
        passed: false,
        gateStatus: 'BLOCKED',
        blockingFindings: 2,
        promptBoundaryChecks: { status: 'BLOCKED', passed: false, blocking: 1 },
        agentBoundaryChecks: { status: 'PASSED', passed: true, blocking: 0 },
      },
    });

    assert.equal(dossier.verdict, 'BLOCKED');
    assert.equal(dossier.articles['ART-15'].status, 'BLOCKED');
    assert.ok(dossier.blockers.some((b) => b.includes('ART-15')));
  });
});

describe('eu-ai-act-conformity — four-state honesty (NOT CHECKED when evidence omitted)', () => {
  it('marks ART-11, ART-53 and overall dossier NOT CHECKED when AIBOM is omitted', () => {
    const kp = generateAttestationKeypair();
    const dossier = evaluateAiActReadiness({
      systemName: 'acme/partial-system',
      riskTier: 'high-risk',
      attestations: [makeSignedMergeAttestation(kp)],
      publicKeyPem: kp.publicKeyPem,
      oversightReviews: [],
      securitySummary: makeCleanSecuritySummary(),
    });

    assert.equal(dossier.verdict, 'NOT CHECKED');
    assert.notEqual(dossier.verdict, 'PASSED');
    assert.equal(dossier.articles['ART-11'].status, 'NOT CHECKED');
    assert.equal(dossier.articles['ART-53'].status, 'NOT CHECKED');
    assert.equal(dossier.aibomDigest, null);
    assert.ok(dossier.notCheckedReasons.some((r) => r.startsWith('ART-11:')));
  });

  it('marks ART-14 and overall dossier NOT CHECKED when oversightReviews are omitted', () => {
    const kp = generateAttestationKeypair();
    const dossier = evaluateAiActReadiness({
      systemName: 'acme/no-oversight-yet',
      riskTier: 'high-risk',
      aibom: makeCleanAibom(),
      attestations: [makeSignedMergeAttestation(kp)],
      publicKeyPem: kp.publicKeyPem,
      securitySummary: makeCleanSecuritySummary(),
    });

    assert.equal(dossier.verdict, 'NOT CHECKED');
    assert.equal(dossier.articles['ART-14'].status, 'NOT CHECKED');
    assert.equal(dossier.articles['ART-11'].status, 'PASSED');
    assert.equal(dossier.articles['ART-12'].status, 'PASSED');
    assert.equal(dossier.articles['ART-15'].status, 'PASSED');
    assert.equal(dossier.articles['ART-53'].status, 'PASSED');
    assert.ok(dossier.oversightLog.every((r) => r.reviewStatus === 'unreviewed' && !r.compliant));
  });

  it('marks ART-12 NOT CHECKED when attestations lack a trusted public key and ART-15 NOT CHECKED when reportOnly', () => {
    const kp = generateAttestationKeypair();
    const dossier = evaluateAiActReadiness({
      systemName: 'acme/incomplete-checks',
      riskTier: 'gpai',
      aibom: makeCleanAibom(),
      attestations: [makeSignedMergeAttestation(kp)],
      oversightReviews: makeFullOversightReviews(kp.keyId),
      securitySummary: { ...makeCleanSecuritySummary(), reportOnly: true },
    });

    assert.equal(dossier.verdict, 'NOT CHECKED');
    assert.equal(dossier.articles['ART-12'].status, 'NOT CHECKED');
    assert.equal(dossier.articles['ART-15'].status, 'NOT CHECKED');
  });
});

describe('eu-ai-act-conformity — Ed25519 DSSE v1 / in-toto v1 sign, verify & tamper rejection', () => {
  it('signs and verifies a conformity dossier and rejects 1-byte payload, sig, keyid, or wrong-key tampering', () => {
    const kp = generateAttestationKeypair();
    const otherKp = generateAttestationKeypair();
    const dossier = evaluateAiActReadiness({
      systemName: 'acme/credit-decision-engine',
      commitSha: SAMPLE_COMMIT,
      riskTier: 'high-risk',
      aibom: makeCleanAibom(),
      attestations: [makeSignedMergeAttestation(kp)],
      publicKeyPem: kp.publicKeyPem,
      oversightReviews: makeFullOversightReviews(kp.keyId),
      securitySummary: makeCleanSecuritySummary(),
    }, { evaluatedAt: '2026-11-27T12:15:00Z' });

    const envelope = signAiActDossier(dossier, kp.privateKeyPem);
    assert.equal(envelope.payloadType, DSSE_PAYLOAD_TYPE);
    assert.equal(envelope.signatures.length, 1);
    assert.equal(envelope.signatures[0].keyid, kp.keyId);

    const ok = verifyAiActDossier(envelope, kp.publicKeyPem, { commitSha: SAMPLE_COMMIT, requireVerdict: 'PASSED' });
    assert.equal(ok.ok, true);
    assert.equal(ok.status, 'verified');
    assert.equal(ok.verdict, 'PASSED');
    assert.equal(ok.statement._type, IN_TOTO_STATEMENT_TYPE);
    assert.equal(ok.statement.predicateType, EU_AI_ACT_PREDICATE_TYPE);
    assert.equal(ok.statement.predicateType, 'https://gatetest.io/attestations/eu-ai-act-conformity/v1');

    // 1-byte payload tamper
    const rawPayload = Buffer.from(envelope.payload, 'base64');
    const flippedPayload = Buffer.from(rawPayload);
    flippedPayload[flippedPayload.length - 2] ^= 0x01;
    const payloadTampered = verifyAiActDossier({ ...envelope, payload: flippedPayload.toString('base64') }, kp.publicKeyPem);
    assert.equal(payloadTampered.ok, false);
    assert.equal(payloadTampered.status, 'invalid');

    // 1-byte signature tamper
    const rawSig = Buffer.from(envelope.signatures[0].sig, 'base64');
    rawSig[0] ^= 0x01;
    const sigTampered = verifyAiActDossier(
      { ...envelope, signatures: [{ keyid: kp.keyId, sig: rawSig.toString('base64') }] },
      kp.publicKeyPem,
    );
    assert.equal(sigTampered.ok, false);
    assert.equal(sigTampered.status, 'invalid');

    // Wrong public key fails closed
    const wrongKey = verifyAiActDossier(envelope, otherKp.publicKeyPem);
    assert.equal(wrongKey.ok, false);
    assert.equal(wrongKey.status, 'invalid');

    // Missing public key yields not-checked
    const noKey = verifyAiActDossier(envelope, null);
    assert.equal(noKey.ok, false);
    assert.equal(noKey.status, 'not-checked');

    // Non-Ed25519 key rejected
    const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    assert.throws(() => signAiActDossier(dossier, rsa.privateKey), /expected ed25519/);
  });

  it('refuses to sign a dishonest dossier claiming PASSED while an article is NOT CHECKED', () => {
    const kp = generateAttestationKeypair();
    const dossier = evaluateAiActReadiness({ systemName: 'acme/dishonest' });
    const forged = { ...dossier, verdict: 'PASSED' };
    assert.throws(() => signAiActDossier(forged, kp.privateKeyPem), /Four-state honesty violation/);
  });
});

describe('eu-ai-act-conformity — vendor-neutral Markdown report', () => {
  it('renders compliance officer and engineering Markdown with zero AI vendor or model-family names', () => {
    const kp = generateAttestationKeypair();
    const dossier = evaluateAiActReadiness({
      systemName: 'acme/credit-decision-engine',
      commitSha: SAMPLE_COMMIT,
      riskTier: 'high-risk',
      aibom: makeCleanAibom(),
      attestations: [makeSignedMergeAttestation(kp)],
      publicKeyPem: kp.publicKeyPem,
      oversightReviews: makeFullOversightReviews(kp.keyId),
      securitySummary: makeCleanSecuritySummary(),
    }, { evaluatedAt: '2026-11-27T12:20:00Z' });

    const md = renderAiActMarkdown(dossier);
    assert.match(md, /# EU AI Act Conformity & Human-Oversight Dossier — PASSED/);
    assert.match(md, /Regulation \(EU\) 2024\/1689/);
    assert.match(md, /## Article Conformity Matrix/);
    for (const id of ['ART-11', 'ART-12', 'ART-14', 'ART-15', 'ART-53']) {
      assert.ok(md.includes(`\`${id}\``), `Markdown missing ${id}`);
    }
    assert.match(md, /## Human Oversight & Accountability Log/);
    assert.match(md, /elena\.vargas@acme\.example/);
    assert.match(md, /## Supply-Chain Provenance & Inventory Summary/);
    assert.match(md, /## Coverage Honesty \(NOT CHECKED\)/);
    assert.match(md, /https:\/\/gatetest\.io\/attestations\/eu-ai-act-conformity\/v1/);
    assert.doesNotMatch(md, VENDOR_BLOCKLIST_RE, 'Rendered compliance report must remain 100% vendor-neutral');
  });
});

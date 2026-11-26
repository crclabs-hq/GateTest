'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  DSSE_PAYLOAD_TYPE,
  IN_TOTO_STATEMENT_TYPE,
  PREDICATE_TYPE,
  dssePae,
  generateAttestationKeypair,
  buildMergeAttestation,
  createMergeAttestation,
  signMergeAttestation,
  verifyMergeAttestation,
  deriveAttestationVerdict,
} = require('../src/core/merge-attestation');
const {
  generateAibom,
  generateAibomCycloneDx,
  generateCombinedBom,
  summarizeAibom,
} = require('../src/core/aibom-cyclonedx');

describe('Sovereign DSSE v1 + in-toto Statement v1 Ed25519 Merge Attestations', () => {
  it('emits a standard DSSE v1 envelope wrapping an in-toto Statement v1 and verifies independently via raw crypto.verify(dssePae)', () => {
    const kp = generateAttestationKeypair();
    assert.strictEqual(kp.keyId.length, 64, 'keyId must be full SHA-256 hex SPKI fingerprint');

    const summary = {
      gateStatus: 'PASSED',
      passed: true,
      timestamp: '2026-11-27T00:00:00Z',
      trust: { mode: 'untrusted' },
      standing: { enforced: true },
      results: [{ module: 'security', status: 'passed', checks: [{ name: 'security:sqli', passed: true }] }],
    };
    const statement = buildMergeAttestation(summary, {
      repo: 'acme/payments-api',
      commitSha: 'abc1234567890',
      branch: 'feat/ledger',
      prNumber: 42,
      airgap: true,
    });
    assert.strictEqual(statement._type, IN_TOTO_STATEMENT_TYPE);
    assert.strictEqual(statement.predicateType, PREDICATE_TYPE);
    assert.deepStrictEqual(statement.subject, [
      { name: 'acme/payments-api', digest: { gitCommit: 'abc1234567890' } },
    ]);
    assert.strictEqual(statement.predicate.verdict, 'PASSED');
    assert.strictEqual(statement.predicate.trustContext.untrustedSuppressionRefused, true);
    assert.strictEqual(statement.predicate.policy.airgap, true);

    const envelope = createMergeAttestation(statement, kp.privateKeyPem);
    assert.strictEqual(signMergeAttestation, createMergeAttestation);
    assert.strictEqual(envelope.payloadType, DSSE_PAYLOAD_TYPE);
    assert.strictEqual(envelope.signatures.length, 1);
    assert.strictEqual(envelope.signatures[0].keyid, kp.keyId);

    // Independent auditor verification using Node's raw crypto.verify over official DSSE PAE
    const rawPayloadBuf = Buffer.from(envelope.payload, 'base64');
    const rawPae = dssePae(envelope.payloadType, rawPayloadBuf);
    const expectedPrefix = `DSSEv1 ${Buffer.byteLength(DSSE_PAYLOAD_TYPE, 'utf8')} ${DSSE_PAYLOAD_TYPE} ${rawPayloadBuf.length} `;
    assert.strictEqual(rawPae.subarray(0, expectedPrefix.length).toString('utf8'), expectedPrefix);
    const independentSigOk = crypto.verify(
      null,
      rawPae,
      crypto.createPublicKey(kp.publicKeyPem),
      Buffer.from(envelope.signatures[0].sig, 'base64'),
    );
    assert.strictEqual(independentSigOk, true, 'raw crypto.verify over DSSE PAE must succeed with ONLY the public key');

    // Tampered payload fails raw crypto.verify as well as verifyMergeAttestation
    const decoded = JSON.parse(rawPayloadBuf.toString('utf8'));
    decoded.predicate.verdict = 'BLOCKED';
    const tamperedBuf = Buffer.from(JSON.stringify(decoded), 'utf8');
    const tamperedSigOk = crypto.verify(
      null,
      dssePae(envelope.payloadType, tamperedBuf),
      crypto.createPublicKey(kp.publicKeyPem),
      Buffer.from(envelope.signatures[0].sig, 'base64'),
    );
    assert.strictEqual(tamperedSigOk, false, 'tampered payload must fail raw DSSE PAE verification');

    const ok = verifyMergeAttestation(envelope, kp.publicKeyPem, {
      repo: 'acme/payments-api',
      commitSha: 'abc1234567890',
      requireVerdict: 'PASSED',
    });
    assert.strictEqual(ok.ok, true);
    assert.strictEqual(ok.status, 'verified');
    assert.strictEqual(ok.verdict, 'PASSED');
    assert.strictEqual(ok.statement._type, IN_TOTO_STATEMENT_TYPE);
  });

  it('rejects tampered payloads/verdicts, tampered keyid, replayed commit SHAs, and wrong public keys', () => {
    const kp1 = generateAttestationKeypair();
    const kp2 = generateAttestationKeypair();
    const envelope = createMergeAttestation(
      { gateStatus: 'BLOCKED', passed: false, results: [{ module: 'security', checks: [{ name: 'security:sqli', passed: false, severity: 'error' }] }] },
      kp1.privateKeyPem,
      { repo: 'acme/core', commitSha: 'deadbeef001' },
    );

    // Tamper verdict BLOCKED -> PASSED inside base64 DSSE payload
    const tamperedPayload = JSON.parse(JSON.stringify(envelope));
    const mutatedStmt = JSON.parse(Buffer.from(tamperedPayload.payload, 'base64').toString('utf8'));
    mutatedStmt.predicate.verdict = 'PASSED';
    tamperedPayload.payload = Buffer.from(JSON.stringify(mutatedStmt), 'utf8').toString('base64');
    const resTamper = verifyMergeAttestation(tamperedPayload, kp1.publicKeyPem);
    assert.strictEqual(resTamper.ok, false);
    assert.strictEqual(resTamper.status, 'invalid');

    // Tamper keyid while keeping valid signature bytes
    const tamperedKeyId = JSON.parse(JSON.stringify(envelope));
    tamperedKeyId.signatures[0].keyid = '0'.repeat(64);
    const resKeyId = verifyMergeAttestation(tamperedKeyId, kp1.publicKeyPem);
    assert.strictEqual(resKeyId.ok, false);
    assert.strictEqual(resKeyId.status, 'invalid');
    assert.match(resKeyId.reason, /keyid mismatch/i);

    // Wrong public key
    const resWrongKey = verifyMergeAttestation(envelope, kp2.publicKeyPem);
    assert.strictEqual(resWrongKey.ok, false);
    assert.strictEqual(resWrongKey.status, 'invalid');

    // Replay against a different commit SHA
    const resReplay = verifyMergeAttestation(envelope, kp1.publicKeyPem, { commitSha: 'feedface999' });
    assert.strictEqual(resReplay.ok, false);
    assert.match(resReplay.reason, /Commit SHA mismatch/);

    // Missing public key reports not-checked honestly (never verified)
    const resNoKey = verifyMergeAttestation(envelope, null);
    assert.strictEqual(resNoKey.ok, false);
    assert.strictEqual(resNoKey.status, 'not-checked');
  });

  it('enforces three-state honesty: reportOnly, budgetLimited, interrupted, or nothingChecked never attest PASSED', () => {
    assert.strictEqual(deriveAttestationVerdict({ gateStatus: 'PASSED', reportOnly: true }), 'NOT_CHECKED');
    assert.strictEqual(deriveAttestationVerdict({ gateStatus: 'PASSED', budgetLimited: true }), 'NOT_CHECKED');
    assert.strictEqual(deriveAttestationVerdict({ gateStatus: 'PASSED', nothingChecked: true }), 'NOT_CHECKED');
    assert.strictEqual(deriveAttestationVerdict({ gateStatus: 'PASSED', interrupted: true }), 'NOT_CHECKED');
    assert.strictEqual(deriveAttestationVerdict({ gateStatus: 'BLOCKED' }), 'BLOCKED');

    // Even if someone hand-forges a statement claiming PASSED with reportOnly=true, signing refuses it
    const kp = generateAttestationKeypair();
    const forged = buildMergeAttestation({ gateStatus: 'PASSED', reportOnly: true }, { repo: 'acme/x', commitSha: 'aaa111' });
    assert.strictEqual(forged.predicate.verdict, 'NOT_CHECKED');
    forged.predicate.verdict = 'PASSED';
    assert.throws(() => createMergeAttestation(forged, kp.privateKeyPem), /Honesty violation/);
  });
});

describe('Strict CycloneDX 1.6 AIBOM + Combined SBOM/AIBOM Bundle', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-aibom-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('inventories AI SDKs, MCP servers, hashed agent instructions, and static model references in strict CycloneDX 1.6 format', () => {
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({
      name: 'client-app',
      version: '1.0.0',
      dependencies: {
        '@modelcontextprotocol/sdk': '^1.32.0',
        'openai': '^4.80.0',
        'express': '^4.21.0',
      },
    }));
    const validSha512 = crypto.createHash('sha512').update('express-4.21.0').digest('base64');
    fs.writeFileSync(path.join(tmp, 'package-lock.json'), JSON.stringify({
      name: 'client-app',
      lockfileVersion: 3,
      packages: {
        '': { dependencies: { express: '^4.21.0' } },
        'node_modules/express': { version: '4.21.0', integrity: `sha512-${validSha512}` },
      },
    }));
    fs.writeFileSync(path.join(tmp, '.mcp.json'), JSON.stringify({
      mcpServers: {
        gatetest: { command: 'npx', args: ['-y', '@gatetest/mcp-server'] },
        remoteAudit: { url: 'https://mcp.internal.example/sse' },
      },
    }));
    fs.writeFileSync(path.join(tmp, 'AGENTS.md'), '# Policy\nNever bypass verification.\n');
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src', 'ai.js'), 'const cfg = { model: "gpt-4o-mini" };\nmodule.exports = cfg;\n');

    assert.strictEqual(generateAibomCycloneDx, generateAibom);
    const aibom = generateAibom(tmp);
    assert.strictEqual(aibom.bomFormat, 'CycloneDX');
    assert.strictEqual(aibom.specVersion, '1.6');
    assert.match(aibom.serialNumber, /^urn:uuid:[0-9a-f-]{36}$/);
    // Strict CycloneDX 1.6 forbids top-level summary / notChecked additionalProperties
    assert.strictEqual('summary' in aibom, false);
    assert.strictEqual('notChecked' in aibom, false);

    const summary = summarizeAibom(aibom);
    assert.strictEqual(summary.aiPackages, 2);
    assert.strictEqual(summary.mcpServers, 2);
    assert.strictEqual(summary.agentInstructions, 1);
    assert.strictEqual(summary.modelReferences, 1);
    assert.strictEqual(summary.totalComponents, 6);
    assert.deepStrictEqual(summary.notChecked, []);

    const agentsComp = aibom.components.find((c) => c.name === 'AGENTS.md');
    assert.ok(agentsComp && agentsComp.hashes[0].alg === 'SHA-256' && agentsComp.hashes[0].content.length === 64);

    // Combined SBOM + AIBOM merges dependency graph and AI components into one strict CycloneDX 1.6 bundle
    const combined = generateCombinedBom(tmp);
    assert.strictEqual(combined.bomFormat, 'CycloneDX');
    assert.strictEqual(combined.specVersion, '1.6');
    assert.strictEqual('aibomSummary' in combined, false);
    assert.strictEqual('notChecked' in combined, false);
    assert.ok(combined.components.some((c) => c.name === 'express'));
    assert.ok(combined.components.some((c) => c.type === 'machine-learning-model' && c.name === 'gpt-4o-mini'));
  });

  it('control: non-AI repository yields clean zero-component AIBOM without false positives', () => {
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({
      name: 'plain-lib',
      version: '1.0.0',
      dependencies: { lodash: '^4.17.21' },
    }));
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src', 'car.js'), 'const car = { model: "sedan-lx" };\n');

    const aibom = generateAibom(tmp);
    const summary = summarizeAibom(aibom);
    assert.strictEqual(summary.totalComponents, 0);
    assert.deepStrictEqual(summary.notChecked, []);
  });
});

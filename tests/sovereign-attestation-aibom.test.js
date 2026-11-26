'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  generateAttestationKeypair,
  buildMergeAttestation,
  signMergeAttestation,
  verifyMergeAttestation,
  deriveAttestationVerdict,
} = require('../src/core/merge-attestation');
const { generateAibom, generateCombinedBom } = require('../src/core/aibom-cyclonedx');

describe('Sovereign Ed25519 Merge Attestations', () => {
  it('signs and verifies a PASSED merge receipt offline using ONLY the public key', () => {
    const kp = generateAttestationKeypair();
    const summary = {
      gateStatus: 'PASSED',
      passed: true,
      timestamp: '2026-11-27T00:00:00Z',
      trust: { mode: 'untrusted' },
      standing: { enforced: true },
      results: [{ module: 'security', status: 'passed', checks: [{ name: 'security:sqli', passed: true }] }],
    };
    const att = buildMergeAttestation(summary, {
      repo: 'acme/payments-api',
      commitSha: 'abc1234567890',
      branch: 'feat/ledger',
      prNumber: 42,
      airgap: true,
    });
    assert.strictEqual(att.verdict, 'PASSED');
    assert.strictEqual(att.trustContext.untrustedSuppressionRefused, true);
    assert.strictEqual(att.policy.airgap, true);

    const signed = signMergeAttestation(att, kp.privateKeyPem);
    assert.strictEqual(signed.signature.algorithm, 'Ed25519');
    assert.strictEqual(signed.signature.keyId, kp.keyId);

    const ok = verifyMergeAttestation(signed, kp.publicKeyPem, {
      repo: 'acme/payments-api',
      commitSha: 'abc1234567890',
      requireVerdict: 'PASSED',
    });
    assert.strictEqual(ok.ok, true);
    assert.strictEqual(ok.status, 'verified');
  });

  it('rejects tampered verdicts, replayed commit SHAs, and wrong public keys', () => {
    const kp1 = generateAttestationKeypair();
    const kp2 = generateAttestationKeypair();
    const att = buildMergeAttestation(
      { gateStatus: 'BLOCKED', passed: false, results: [{ module: 'security', checks: [{ name: 'security:sqli', passed: false, severity: 'error' }] }] },
      { repo: 'acme/core', commitSha: 'deadbeef001' },
    );
    const signed = signMergeAttestation(att, kp1.privateKeyPem);

    // Tamper verdict BLOCKED -> PASSED
    const tampered = JSON.parse(JSON.stringify(signed));
    tampered.attestation.verdict = 'PASSED';
    const resTamper = verifyMergeAttestation(tampered, kp1.publicKeyPem);
    assert.strictEqual(resTamper.ok, false);
    assert.strictEqual(resTamper.status, 'invalid');

    // Wrong public key
    const resWrongKey = verifyMergeAttestation(signed, kp2.publicKeyPem);
    assert.strictEqual(resWrongKey.ok, false);

    // Replay against a different commit SHA
    const resReplay = verifyMergeAttestation(signed, kp1.publicKeyPem, { commitSha: 'feedface999' });
    assert.strictEqual(resReplay.ok, false);
    assert.match(resReplay.reason, /Commit SHA mismatch/);

    // Missing public key reports not-checked honestly (never verified)
    const resNoKey = verifyMergeAttestation(signed, null);
    assert.strictEqual(resNoKey.ok, false);
    assert.strictEqual(resNoKey.status, 'not-checked');
  });

  it('enforces three-state honesty: reportOnly, budgetLimited, or nothingChecked never attest PASSED', () => {
    assert.strictEqual(deriveAttestationVerdict({ gateStatus: 'PASSED', reportOnly: true }), 'NOT_CHECKED');
    assert.strictEqual(deriveAttestationVerdict({ gateStatus: 'PASSED', budgetLimited: true }), 'NOT_CHECKED');
    assert.strictEqual(deriveAttestationVerdict({ gateStatus: 'PASSED', nothingChecked: true }), 'NOT_CHECKED');
    assert.strictEqual(deriveAttestationVerdict({ gateStatus: 'PASSED', interrupted: true }), 'NOT_CHECKED');
    assert.strictEqual(deriveAttestationVerdict({ gateStatus: 'BLOCKED' }), 'BLOCKED');
  });
});

describe('CycloneDX 1.6 AIBOM + Combined SBOM/AIBOM Bundle', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-aibom-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('inventories AI SDKs, MCP servers, hashed agent instructions, and static model references', () => {
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({
      name: 'client-app',
      version: '1.0.0',
      dependencies: {
        '@modelcontextprotocol/sdk': '^1.32.0',
        'openai': '^4.80.0',
        'express': '^4.21.0',
      },
    }));
    fs.writeFileSync(path.join(tmp, 'package-lock.json'), JSON.stringify({
      name: 'client-app',
      lockfileVersion: 3,
      packages: {
        '': { dependencies: { express: '^4.21.0' } },
        'node_modules/express': { version: '4.21.0', integrity: 'sha512-AAAA' },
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

    const aibom = generateAibom(tmp);
    assert.strictEqual(aibom.bomFormat, 'CycloneDX');
    assert.strictEqual(aibom.specVersion, '1.6');
    assert.strictEqual(aibom.summary.aiPackages, 2);
    assert.strictEqual(aibom.summary.mcpServers, 2);
    assert.strictEqual(aibom.summary.agentInstructions, 1);
    assert.strictEqual(aibom.summary.modelReferences, 1);

    const agentsComp = aibom.components.find((c) => c.name === 'AGENTS.md');
    assert.ok(agentsComp && agentsComp.hashes[0].alg === 'SHA-256' && agentsComp.hashes[0].content.length === 64);

    // Combined SBOM + AIBOM merges dependency graph and AI components into one CycloneDX 1.6 bundle
    const combined = generateCombinedBom(tmp);
    assert.strictEqual(combined.bomFormat, 'CycloneDX');
    assert.strictEqual(combined.specVersion, '1.6');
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
    assert.strictEqual(aibom.summary.totalComponents, 0);
    assert.deepStrictEqual(aibom.notChecked, []);
  });
});

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { generateAttestationKeypair } = require('../src/core/merge-attestation');
const { SARIF_GATE_PREDICATE_TYPE, signWaiverBundle, evaluateSarifPolicyGate, evaluateSarifFiles, verifySarifGateDsse } = require('../src/core/sarif-policy-gate');

const CLI_BIN = path.join(__dirname, '..', 'bin', 'gatetest-sarif-gate.js');
const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';

function makeSarif(toolName, results = []) {
  const ruleIds = [...new Set(results.map((r) => r.ruleId))];
  return {
    $schema: SARIF_SCHEMA, version: '2.1.0',
    runs: [{
      tool: { driver: { name: toolName, rules: ruleIds.map((id) => ({ id })) } },
      results: results.map((r) => ({ ruleId: r.ruleId, level: r.level || 'error', message: { text: r.message || `Finding for ${r.ruleId}` }, locations: [{ physicalLocation: { artifactLocation: { uri: r.file || 'src/app.js' }, region: { startLine: r.line || 10 } } }] })),
    }],
  };
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-sarif-gate-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe('sarif-policy-gate', () => {
  it('passes clean multi-SARIF inputs and verifies Ed25519 DSSE attestation', () => {
    const keys = generateAttestationKeypair();
    const res = evaluateSarifPolicyGate([makeSarif('scanner-alpha', []), makeSarif('scanner-beta', [])], { nowIso: '2026-11-28T00:00:00Z', privateKeyPem: keys.privateKeyPem, subject: 'demo-repo' });
    assert.equal(res.verdict, 'PASSED');
    assert.equal(res.exitCode, 0);
    assert.deepEqual(res.tools, ['scanner-alpha', 'scanner-beta']);
    assert.equal(res.summary.validRunCount, 2);
    const ver = verifySarifGateDsse(res.dsse, keys.publicKeyPem);
    assert.equal(ver.ok, true);
    assert.equal(ver.status, 'VERIFIED');
    assert.equal(ver.predicateType, SARIF_GATE_PREDICATE_TYPE);
    assert.equal(ver.gateDigestSha256, res.gateDigestSha256);
    assert.equal(verifySarifGateDsse(res.dsse, generateAttestationKeypair().publicKeyPem).ok, false);
  });

  it('blocks on error finding and downgrades to ADVISORY only with valid future signed Ed25519 waiver', () => {
    const waiverKeys = generateAttestationKeypair();
    const doc = makeSarif('static-check', [{ ruleId: 'SEC-001', level: 'error', file: 'src/auth.js', line: 42, message: 'Unsafe token compare' }]);
    const blocked = evaluateSarifPolicyGate([doc], { nowIso: '2026-11-28T00:00:00Z' });
    assert.equal(blocked.verdict, 'BLOCKED');
    assert.equal(blocked.exitCode, 1);

    const waiverBundle = signWaiverBundle([{ ruleId: 'SEC-001', file: 'src/auth.js', reason: 'Remediation ticket SEC-900', approvedBy: 'security-lead@example.org', expiresAtIso: '2026-12-15T00:00:00Z' }], waiverKeys.privateKeyPem, { issuedAt: '2026-11-28T00:00:00Z' });
    const advisory = evaluateSarifPolicyGate([doc], { nowIso: '2026-11-28T00:00:00Z', waiversEnvelope: waiverBundle, waiverPublicKeyPem: waiverKeys.publicKeyPem });
    assert.equal(advisory.verdict, 'ADVISORY');
    assert.equal(advisory.exitCode, 0);
    assert.equal(advisory.waiverSignatureValid, true);
    assert.equal(advisory.appliedWaivers.length, 1);
    assert.equal(advisory.summary.blockingCount, 0);
  });

  it('refuses expired, incomplete, and tampered DSSE waivers fail-closed (remains BLOCKED)', () => {
    const waiverKeys = generateAttestationKeypair();
    const doc = makeSarif('static-check', [{ ruleId: 'SEC-002', level: 'error', file: 'src/db.js', line: 17, message: 'Unparameterized query' }]);
    const expiredRes = evaluateSarifPolicyGate([doc], { nowIso: '2026-11-28T00:00:00Z', waivers: [{ ruleId: 'SEC-002', file: 'src/db.js', reason: 'Old exception', approvedBy: 'sec-team', expiresAtIso: '2026-11-01T00:00:00Z' }] });
    assert.equal(expiredRes.verdict, 'BLOCKED');
    assert.equal(expiredRes.exitCode, 1);
    assert.equal(expiredRes.appliedWaivers.length, 0);
    assert.equal(expiredRes.refusedWaivers.length, 1);

    const incompleteRes = evaluateSarifPolicyGate([doc], { nowIso: '2026-11-28T00:00:00Z', waivers: [{ ruleId: 'SEC-002', reason: 'No approver', approvedBy: '', expiresAtIso: '2026-12-31T00:00:00Z' }] });
    assert.equal(incompleteRes.verdict, 'BLOCKED');
    assert.equal(incompleteRes.refusedWaivers.length, 1);

    const signedBundle = signWaiverBundle([{ ruleId: 'SEC-002', file: 'src/db.js', reason: 'Temp mitigation', approvedBy: 'ciso@example.org', expiresAtIso: '2026-12-31T00:00:00Z' }], waiverKeys.privateKeyPem);
    const rawSig = Buffer.from(signedBundle.signatures[0].sig, 'base64');
    rawSig[0] ^= 0xff;
    const tampered = { ...signedBundle, signatures: [{ ...signedBundle.signatures[0], sig: rawSig.toString('base64') }] };
    const tamperedRes = evaluateSarifPolicyGate([doc], { nowIso: '2026-11-28T00:00:00Z', waiversEnvelope: tampered, waiverPublicKeyPem: waiverKeys.publicKeyPem });
    assert.equal(tamperedRes.verdict, 'BLOCKED');
    assert.equal(tamperedRes.exitCode, 1);
    assert.equal(tamperedRes.waiverSignatureValid, false);
    assert.equal(tamperedRes.appliedWaivers.length, 0);
  });

  it('enforces NOT CHECKED on empty/missing SARIF and refuses symlinked SARIF inputs', () => {
    const empty = evaluateSarifPolicyGate([]);
    assert.equal(empty.verdict, 'NOT CHECKED');
    assert.equal(empty.exitCode, 2);
    withTempDir((dir) => {
      assert.equal(evaluateSarifFiles([path.join(dir, 'does-not-exist.sarif')]).exitCode, 2);
      const realSarif = path.join(dir, 'real.sarif'); const linkSarif = path.join(dir, 'link.sarif');
      fs.writeFileSync(realSarif, JSON.stringify(makeSarif('tool-a', [])));
      fs.symlinkSync(realSarif, linkSarif);
      const symRes = evaluateSarifFiles([linkSarif]);
      assert.equal(symRes.verdict, 'NOT CHECKED');
      assert.equal(symRes.exitCode, 2);
      assert.ok(symRes.notChecked.some((n) => n.reason.includes('O_NOFOLLOW')));
    });
  });

  it('runs bin/gatetest-sarif-gate.js end-to-end (sign, verify, waiver, and symlink --out refusal)', () => {
    withTempDir((dir) => {
      const gateKeys = generateAttestationKeypair(); const waiverKeys = generateAttestationKeypair();
      const s1 = path.join(dir, 'a.sarif'); const s2 = path.join(dir, 'b.sarif');
      const waiversFile = path.join(dir, 'waivers.dsse.json');
      const gatePriv = path.join(dir, 'gate-priv.pem'); const gatePub = path.join(dir, 'gate-pub.pem');
      const waiverPub = path.join(dir, 'waiver-pub.pem'); const outJson = path.join(dir, 'gate-out.json');
      const realTarget = path.join(dir, 'real-out.json'); const symOut = path.join(dir, 'sym-out.json');
      fs.writeFileSync(s1, JSON.stringify(makeSarif('tool-a', [])));
      fs.writeFileSync(s2, JSON.stringify(makeSarif('tool-b', [{ ruleId: 'SEC-009', level: 'error', file: 'src/net.js', line: 8, message: 'TLS check' }])));
      fs.writeFileSync(gatePriv, gateKeys.privateKeyPem); fs.writeFileSync(gatePub, gateKeys.publicKeyPem); fs.writeFileSync(waiverPub, waiverKeys.publicKeyPem);
      fs.writeFileSync(waiversFile, JSON.stringify(signWaiverBundle([{ ruleId: 'SEC-009', file: 'src/net.js', reason: 'Compensating control active', approvedBy: 'appsec@example.org', expiresAtIso: '2026-12-20T00:00:00Z' }], waiverKeys.privateKeyPem)));
      fs.writeFileSync(realTarget, '{}'); fs.symlinkSync(realTarget, symOut);

      const blockedRun = spawnSync(process.execPath, [CLI_BIN, '--sarif', `${s1},${s2}`, '--json'], { encoding: 'utf8' });
      assert.equal(blockedRun.status, 1);
      assert.equal(JSON.parse(blockedRun.stdout).verdict, 'BLOCKED');

      const signedRun = spawnSync(process.execPath, [CLI_BIN, '--sarif', `${s1},${s2}`, '--waivers', waiversFile, '--waiver-pubkey', waiverPub, '--sign-key', gatePriv, '--now', '2026-11-28T00:00:00Z', '--out', outJson, '--json'], { encoding: 'utf8' });
      assert.equal(signedRun.status, 0, signedRun.stderr);
      const parsedOut = JSON.parse(fs.readFileSync(outJson, 'utf8'));
      assert.equal(parsedOut.verdict, 'ADVISORY');
      assert.equal(parsedOut.appliedWaivers.length, 1);

      const verifyRun = spawnSync(process.execPath, [CLI_BIN, '--verify', outJson, '--pubkey', gatePub, '--json'], { encoding: 'utf8' });
      assert.equal(verifyRun.status, 0, verifyRun.stderr);
      assert.equal(JSON.parse(verifyRun.stdout).status, 'VERIFIED');

      const symOutRun = spawnSync(process.execPath, [CLI_BIN, '--sarif', s1, '--out', symOut], { encoding: 'utf8' });
      assert.equal(symOutRun.status, 2);
      assert.match(symOutRun.stderr, /O_NOFOLLOW/i);
    });
  });
});

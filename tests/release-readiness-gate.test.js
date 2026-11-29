'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const {
  RELEASE_GATE_PREDICATE_TYPE, evaluateReleaseReadiness, renderMarkdown,
  signReleaseCertificate, verifyReleaseCertificate,
} = require('../src/core/release-readiness-gate');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('../src/core/merge-attestation');
const { canonicalJson } = require('../src/core/report-provenance');

const CLI_PATH = path.join(__dirname, '..', 'bin', 'gatetest-release-gate.js');
const NOW_ISO = '2026-11-28T12:00:00.000Z';
const FRESH_ISO = '2026-11-28T06:00:00.000Z';
const STALE_ISO = '2026-11-20T06:00:00.000Z';

const genKeypair = () => crypto.generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

function makeDsse(privateKeyPem, timestamp = FRESH_ISO) {
  const priv = crypto.createPrivateKey(privateKeyPem);
  const keyid = keyIdForPublicKey(crypto.createPublicKey(priv));
  const stmt = {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [{ name: 'app-release', digest: { sha256: 'a'.repeat(64) } }],
    predicateType: 'https://gatetest.io/attestation/merge-verdict/v1',
    predicate: { verdict: 'PASSED', timestamp },
  };
  const payloadBuf = Buffer.from(canonicalJson(stmt), 'utf8');
  const sig = crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), priv).toString('base64');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig }] };
}

function buildCleanBundle(tmpDir, privPem, opts = {}) {
  const ts = opts.timestamp || FRESH_ISO;
  const sarif = {
    version: '2.1.0',
    runs: [{
      tool: { driver: { name: 'GateTest', rules: [{ id: 'sec-1', defaultConfiguration: { level: 'error' } }] } },
      invocations: [{ executionSuccessful: true, endTimeUtc: ts }],
      results: opts.sarifResults || [{ ruleId: 'style-1', level: 'note', message: { text: 'info' } }],
    }],
  };
  const sbom = {
    bomFormat: 'CycloneDX', specVersion: '1.6', metadata: { timestamp: ts },
    components: opts.sbomComponents || [{ type: 'library', name: 'safe-lib', version: '1.0.0', licenses: [{ license: { id: 'MIT' } }] }],
  };
  const testSummary = opts.testSummary || { passed: 42, failed: 0, allPassed: true, timestamp: ts };
  fs.writeFileSync(path.join(tmpDir, 'scan.sarif.json'), JSON.stringify(sarif, null, 2));
  fs.writeFileSync(path.join(tmpDir, 'release-sbom.json'), JSON.stringify(sbom, null, 2));
  fs.writeFileSync(path.join(tmpDir, 'merge.dsse.json'), JSON.stringify(opts.dsse || makeDsse(privPem, ts), null, 2));
  fs.writeFileSync(path.join(tmpDir, 'test-summary.json'), JSON.stringify(testSummary, null, 2));
}

function runCli(args) {
  try {
    return { status: 0, stdout: execFileSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), stderr: '' };
  } catch (err) {
    return { status: err.status, stdout: err.stdout || '', stderr: err.stderr || '' };
  }
}

describe('sovereign release-readiness gate', () => {
  it('control (clean): passes full release bundle with deterministic digest and Markdown checklist', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rg-clean-'));
    try {
      const kp = genKeypair();
      buildCleanBundle(tmp, kp.privateKey);
      const r1 = evaluateReleaseReadiness(tmp, { release: 'v2.4.0', trustedPublicKeysPem: [kp.publicKey], nowIso: NOW_ISO });
      const r2 = evaluateReleaseReadiness(tmp, { release: 'v2.4.0', trustedPublicKeysPem: [kp.publicKey], nowIso: NOW_ISO });
      assert.equal(r1.verdict, 'PASSED');
      assert.equal(r1.decision, 'GO');
      assert.equal(r1.exitCode, 0);
      assert.equal(r1.artifacts.length, 4);
      assert.match(r1.releaseDigestSha256, /^[0-9a-f]{64}$/);
      assert.equal(r1.releaseDigestSha256, r2.releaseDigestSha256);
      assert.ok(r1.gates.every((g) => g.status === 'PASSED'));
      const md = renderMarkdown(r1);
      assert.match(md, /# Release Readiness Gate — v2\.4\.0/);
      assert.match(md, /`GO`/);
      assert.match(md, /gate:sarif-blocking-findings/);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('control (blocking): blocks on SARIF error, forbidden AGPL license, tampered DSSE, and failing tests', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rg-block-'));
    try {
      const kp = genKeypair();
      const mkSub = (name, cfg) => { const d = path.join(tmp, name); fs.mkdirSync(d); buildCleanBundle(d, kp.privateKey, cfg); return evaluateReleaseReadiness(d, { trustedPublicKeysPem: [kp.publicKey], nowIso: NOW_ISO }); };
      const resSarif = mkSub('sarif', { sarifResults: [{ ruleId: 'sec-1', level: 'error', message: { text: 'sqli' } }] });
      assert.equal(resSarif.verdict, 'BLOCKED');
      assert.equal(resSarif.decision, 'NO-GO');
      assert.equal(resSarif.gates.find((g) => g.id === 'gate:sarif-blocking-findings').status, 'BLOCKED');

      const resSbom = mkSub('sbom', { sbomComponents: [{ name: 'copyleft-pkg', licenses: [{ license: { id: 'AGPL-3.0-only' } }] }] });
      assert.equal(resSbom.verdict, 'BLOCKED');
      assert.equal(resSbom.gates.find((g) => g.id === 'gate:sbom-present-and-clean').status, 'BLOCKED');

      const tampered = makeDsse(kp.privateKey);
      tampered.payload = Buffer.from('{"tampered":true}', 'utf8').toString('base64');
      const resDsse = mkSub('dsse', { dsse: tampered });
      assert.equal(resDsse.verdict, 'BLOCKED');
      assert.equal(resDsse.gates.find((g) => g.id === 'gate:dsse-attestation-verified').status, 'BLOCKED');

      const resTests = mkSub('tests', { testSummary: { passed: 40, failed: 2, allPassed: false, timestamp: FRESH_ISO } });
      assert.equal(resTests.verdict, 'BLOCKED');
      assert.equal(resTests.gates.find((g) => g.id === 'gate:test-proof-passing').status, 'BLOCKED');
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('freshness gate: returns ADVISORY by default on stale timestamps and BLOCKED when enforceFreshness is true', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rg-fresh-'));
    try {
      const kp = genKeypair();
      buildCleanBundle(tmp, kp.privateKey, { timestamp: STALE_ISO });
      const adv = evaluateReleaseReadiness(tmp, { trustedPublicKeysPem: [kp.publicKey], nowIso: NOW_ISO });
      assert.equal(adv.verdict, 'ADVISORY');
      assert.equal(adv.decision, 'CONDITIONAL');
      assert.equal(adv.exitCode, 0);
      const strict = evaluateReleaseReadiness(tmp, { trustedPublicKeysPem: [kp.publicKey], nowIso: NOW_ISO, policy: { enforceFreshness: true } });
      assert.equal(strict.verdict, 'BLOCKED');
      assert.equal(strict.decision, 'NO-GO');
      assert.equal(strict.exitCode, 1);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('four-state honesty: empty directory and symlinked release dir return NOT CHECKED', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rg-empty-'));
    try {
      const emptyDir = path.join(tmp, 'empty'); fs.mkdirSync(emptyDir);
      const rEmpty = evaluateReleaseReadiness(emptyDir, { nowIso: NOW_ISO });
      assert.equal(rEmpty.verdict, 'NOT CHECKED');
      assert.equal(rEmpty.decision, 'NOT CHECKED');
      assert.equal(rEmpty.exitCode, 2);
      const linkDir = path.join(tmp, 'link-dir');
      fs.symlinkSync(emptyDir, linkDir);
      const rLink = evaluateReleaseReadiness(linkDir, { nowIso: NOW_ISO });
      assert.equal(rLink.verdict, 'NOT CHECKED');
      assert.equal(rLink.exitCode, 2);
      assert.match(rLink.reason, /symlink/i);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('signs and verifies Release Approval Certificates and rejects tampering or wrong keys', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rg-cert-'));
    try {
      const kp = genKeypair(); const other = genKeypair();
      buildCleanBundle(tmp, kp.privateKey);
      const report = evaluateReleaseReadiness(tmp, { release: 'v3.0.0', trustedPublicKeysPem: [kp.publicKey], nowIso: NOW_ISO });
      const cert = signReleaseCertificate(report, kp.privateKey);
      const okRes = verifyReleaseCertificate(cert, kp.publicKey);
      assert.equal(okRes.ok, true);
      assert.equal(okRes.decision, 'GO');
      assert.equal(okRes.statement.predicateType, RELEASE_GATE_PREDICATE_TYPE);
      assert.equal(verifyReleaseCertificate(cert, other.publicKey).ok, false);
      const tampered = structuredClone(cert);
      const raw = JSON.parse(Buffer.from(tampered.payload, 'base64').toString('utf8'));
      raw.predicate.release = 'v9.9.9-tampered';
      tampered.payload = Buffer.from(JSON.stringify(raw), 'utf8').toString('base64');
      assert.equal(verifyReleaseCertificate(tampered, kp.publicKey).ok, false);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('CLI end-to-end: returns exit codes 0 (GO + verify), 1 (NO-GO + tampered cert), and 2 (empty dir / bad args)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rg-cli-'));
    try {
      const kp = genKeypair();
      const [cleanDir, badDir, emptyDir] = ['clean', 'bad', 'empty'].map((n) => { const d = path.join(tmp, n); fs.mkdirSync(d); return d; });
      const [privPath, pubPath, certPath, mdPath] = ['priv.pem', 'pub.pem', 'approval.dsse.json', 'CHECKLIST.md'].map((n) => path.join(tmp, n));
      fs.writeFileSync(privPath, kp.privateKey); fs.writeFileSync(pubPath, kp.publicKey);
      buildCleanBundle(cleanDir, kp.privateKey);
      buildCleanBundle(badDir, kp.privateKey, { sarifResults: [{ ruleId: 'sec-1', level: 'error', message: { text: 'bad' } }] });

      const go = runCli(['--dir', cleanDir, '--release', 'v4.1.0', '--pubkey', pubPath, '--sign-key', privPath, '--now', NOW_ISO, '--out', certPath, '--markdown', mdPath, '--json']);
      assert.equal(go.status, 0, go.stderr);
      assert.ok(fs.existsSync(certPath) && fs.existsSync(mdPath));
      const verOk = runCli(['--verify', certPath, '--pubkey', pubPath, '--json']);
      assert.equal(verOk.status, 0, verOk.stderr);
      assert.equal(JSON.parse(verOk.stdout).ok, true);

      const certObj = JSON.parse(fs.readFileSync(certPath, 'utf8'));
      certObj.signatures[0].sig = Buffer.alloc(64, 7).toString('base64');
      fs.writeFileSync(certPath, JSON.stringify(certObj));
      assert.equal(runCli(['--verify', certPath, '--pubkey', pubPath]).status, 1);
      assert.equal(runCli(['--dir', badDir, '--pubkey', pubPath, '--now', NOW_ISO]).status, 1);
      assert.equal(runCli(['--dir', emptyDir, '--now', NOW_ISO]).status, 2);
      assert.equal(runCli(['--unknown-flag']).status, 2);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('regression: a release is GO only when every default-required gate passes (partial bundles are NOT CHECKED, opt-out is explicit)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rg-partial-'));
    try {
      const kp = genKeypair();
      const only = (name, file, body) => { const d = path.join(tmp, name); fs.mkdirSync(d); fs.writeFileSync(path.join(d, file), JSON.stringify(body)); return d; };
      const onlyTests = only('tests-only', 'test-summary.json', { passed: 42, failed: 0, allPassed: true, timestamp: FRESH_ISO });
      const rTests = evaluateReleaseReadiness(onlyTests, { nowIso: NOW_ISO });
      assert.notEqual(rTests.decision, 'GO');
      assert.equal(rTests.verdict, 'NOT CHECKED');
      assert.equal(rTests.exitCode, 2);
      const onlyBom = only('bom-only', 'bom.json', { bomFormat: 'CycloneDX', specVersion: '1.6', components: [] });
      const rBom = evaluateReleaseReadiness(onlyBom, { nowIso: NOW_ISO, trustedPublicKeysPem: [kp.publicKey] });
      assert.notEqual(rBom.decision, 'GO');
      assert.equal(rBom.exitCode, 2);
      const optOut = { requireSarif: false, requireSbom: false, requireAttestation: false, requireTestProof: true };
      const rOpt = evaluateReleaseReadiness(onlyTests, { nowIso: NOW_ISO, policy: optOut });
      assert.equal(rOpt.decision, 'GO');
      const full = path.join(tmp, 'full'); fs.mkdirSync(full); buildCleanBundle(full, kp.privateKey);
      assert.equal(evaluateReleaseReadiness(full, { nowIso: NOW_ISO, trustedPublicKeysPem: [kp.publicKey] }).decision, 'GO');
      assert.equal(evaluateReleaseReadiness(full, { nowIso: NOW_ISO }).decision, 'NOT CHECKED');
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});

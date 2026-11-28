'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { PKI_AUDIT_PREDICATE_TYPE, auditPki, toSarif, renderMarkdown, signPkiAuditReport, verifyPkiAuditEnvelope } = require('../src/core/pki-cert-auditor');
const { generateAttestationKeypair } = require('../src/core/merge-attestation');

const CLI_BIN = path.resolve(__dirname, '../bin/gatetest-pki-audit.js');
const FIXED_NOW = '2026-11-28T00:00:00.000Z';

// Minimal pure-Node RFC 5280 ASN.1 DER X.509 v3 builder (zero subprocesses, zero committed keys).
function derLen(len) {
  if (len < 128) return Buffer.from([len]);
  const bytes = [];
  for (let n = len; n > 0; n >>= 8) bytes.unshift(n & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const derTlv = (tag, body) => Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
const derSeq = (...items) => derTlv(0x30, Buffer.concat(items));
const derSet = (...items) => derTlv(0x31, Buffer.concat(items));
const derInt = (num) => { const h = num.toString(16); const b = Buffer.from(h.length % 2 ? `0${h}` : h, 'hex'); return derTlv(0x02, b[0] & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b); };
function derOid(oid) {
  const parts = oid.split('.').map(Number);
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i += 1) {
    let v = parts[i];
    const enc = [v & 0x7f];
    while (v >= 128) { v >>= 7; enc.unshift((v & 0x7f) | 0x80); }
    out.push(...enc);
  }
  return derTlv(0x06, Buffer.from(out));
}
const derGenTime = (iso) => derTlv(0x18, Buffer.from(`${new Date(iso).toISOString().replace(/[-:T]/g, '').slice(0, 14)}Z`, 'ascii'));
const derName = (cn) => derSeq(derSet(derSeq(derOid('2.5.4.3'), derTlv(0x0c, Buffer.from(cn, 'utf8')))));
const sigAlgFor = (kt) => (kt === 'ed25519' ? derSeq(derOid('1.3.101.112')) : (kt === 'rsa' ? derSeq(derOid('1.2.840.113549.1.1.11'), Buffer.from([0x05, 0x00])) : derSeq(derOid('1.2.840.10045.4.3.2'))));
function makeCertPem({ subjectCn, issuerCn, subjectPubKey, issuerPrivKey, notBefore, notAfter, isCa = false, dnsNames = [], serial = 1001 }) {
  const kt = issuerPrivKey.asymmetricKeyType;
  const sigAlg = sigAlgFor(kt);
  const exts = [derSeq(derOid('2.5.29.19'), Buffer.from([0x01, 0x01, 0xff]), derTlv(0x04, isCa ? derSeq(Buffer.from([0x01, 0x01, 0xff])) : derSeq()))];
  if (dnsNames.length > 0) exts.push(derSeq(derOid('2.5.29.17'), derTlv(0x04, derSeq(...dnsNames.map((d) => derTlv(0x82, Buffer.from(d, 'ascii')))))));
  const tbs = derSeq(derTlv(0xa0, derInt(2)), derInt(serial), sigAlg, derName(issuerCn), derSeq(derGenTime(notBefore), derGenTime(notAfter)), derName(subjectCn), subjectPubKey.export({ type: 'spki', format: 'der' }), derTlv(0xa3, derSeq(...exts)));
  const sig = kt === 'ed25519' ? crypto.sign(null, tbs, issuerPrivKey) : crypto.sign('sha256', tbs, issuerPrivKey);
  const b64 = derSeq(tbs, sigAlg, derTlv(0x03, Buffer.concat([Buffer.from([0x00]), sig]))).toString('base64').replace(/.{1,64}/g, '$&\n').trim();
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
}

describe('pki-cert-auditor: offline X.509 PKI & JWKS cryptographic posture auditor', () => {
  const tmpDirs = [];
  const mkDir = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); tmpDirs.push(d); return d; };
  after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

  const caKeys = crypto.generateKeyPairSync('ed25519');
  const leafKeys = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const otherCa = crypto.generateKeyPairSync('ed25519');
  const weakRsa = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
  const strongRsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const validCaPem = makeCertPem({ subjectCn: 'Sovereign Root CA', issuerCn: 'Sovereign Root CA', subjectPubKey: caKeys.publicKey, issuerPrivKey: caKeys.privateKey, notBefore: '2025-01-01T00:00:00Z', notAfter: '2030-01-01T00:00:00Z', isCa: true, serial: 1 });

  it('control (quiet): valid CA-signed 2-cert PEM chain + matching --host passes with deterministic fingerprints', () => {
    const dir = mkDir('gt-pki-ok-');
    const leafPem = makeCertPem({ subjectCn: 'api.example.test', issuerCn: 'Sovereign Root CA', subjectPubKey: leafKeys.publicKey, issuerPrivKey: caKeys.privateKey, notBefore: '2026-01-01T00:00:00Z', notAfter: '2027-06-01T00:00:00Z', dnsNames: ['api.example.test'], serial: 2 });
    const chainFile = path.join(dir, 'chain.pem');
    fs.writeFileSync(chainFile, `${leafPem}\n${validCaPem}`);
    const r1 = auditPki({ files: [chainFile], host: 'api.example.test', now: FIXED_NOW });
    const r2 = auditPki({ files: [chainFile], host: 'api.example.test', now: FIXED_NOW });
    assert.equal(r1.verdict, 'PASSED');
    assert.equal(r1.exitCode, 0);
    assert.equal(r1.summary.certificatesAudited, 2);
    assert.equal(r1.findings.length, 0);
    assert.equal(r1.reportSha256, r2.reportSha256);
    assert.match(r1.certificates[0].fingerprint256, /^[0-9a-f]{64}$/);
  });

  it('control (fires): expired, not-yet-valid, and expiring-soon certificates trigger exact severities', () => {
    const dir = mkDir('gt-pki-dates-');
    const expiredFile = path.join(dir, 'expired.pem');
    const futureFile = path.join(dir, 'future.pem');
    const soonFile = path.join(dir, 'soon.pem');
    fs.writeFileSync(expiredFile, makeCertPem({ subjectCn: 'old.example.test', issuerCn: 'Sovereign Root CA', subjectPubKey: leafKeys.publicKey, issuerPrivKey: caKeys.privateKey, notBefore: '2024-01-01T00:00:00Z', notAfter: '2026-10-01T00:00:00Z', serial: 3 }));
    fs.writeFileSync(futureFile, makeCertPem({ subjectCn: 'future.example.test', issuerCn: 'Sovereign Root CA', subjectPubKey: leafKeys.publicKey, issuerPrivKey: caKeys.privateKey, notBefore: '2027-01-01T00:00:00Z', notAfter: '2028-01-01T00:00:00Z', serial: 4 }));
    fs.writeFileSync(soonFile, makeCertPem({ subjectCn: 'soon.example.test', issuerCn: 'Sovereign Root CA', subjectPubKey: leafKeys.publicKey, issuerPrivKey: caKeys.privateKey, notBefore: '2026-01-01T00:00:00Z', notAfter: '2026-12-10T00:00:00Z', serial: 5 }));

    assert.ok(auditPki({ files: [expiredFile], now: FIXED_NOW }).findings.some((f) => f.ruleId === 'tls-security:expired-certificate' && f.severity === 'BLOCKED'));
    assert.ok(auditPki({ files: [futureFile], now: FIXED_NOW }).findings.some((f) => f.ruleId === 'tls-security:not-yet-valid-certificate' && f.severity === 'BLOCKED'));
    const advRes = auditPki({ files: [soonFile], now: FIXED_NOW, warnDays: 30 });
    assert.equal(advRes.verdict, 'ADVISORY');
    assert.equal(advRes.exitCode, 0);
    assert.ok(advRes.findings.some((f) => f.ruleId === 'tls-security:expiring-soon-certificate' && f.severity === 'ADVISORY'));
    const strictRes = auditPki({ files: [soonFile], now: FIXED_NOW, warnDays: 30, failOnExpiringSoon: true });
    assert.equal(strictRes.verdict, 'BLOCKED');
    assert.equal(strictRes.exitCode, 1);
  });

  it('control (fires): RSA-1024 weak key, broken chain, non-CA issuer, and host mismatch all BLOCK', () => {
    const dir = mkDir('gt-pki-weak-');
    const weakFile = path.join(dir, 'weak.pem');
    fs.writeFileSync(weakFile, makeCertPem({ subjectCn: 'weak.example.test', issuerCn: 'Sovereign Root CA', subjectPubKey: weakRsa.publicKey, issuerPrivKey: caKeys.privateKey, notBefore: '2026-01-01T00:00:00Z', notAfter: '2027-06-01T00:00:00Z', serial: 6 }));
    const weakRes = auditPki({ files: [weakFile], now: FIXED_NOW });
    assert.equal(weakRes.verdict, 'BLOCKED');
    assert.ok(weakRes.findings.some((f) => f.ruleId === 'tls-security:weak-cryptographic-key'));

    const badChainFile = path.join(dir, 'bad-chain.pem');
    const nonCaIssuer = makeCertPem({ subjectCn: 'Not A CA', issuerCn: 'Not A CA', subjectPubKey: otherCa.publicKey, issuerPrivKey: otherCa.privateKey, notBefore: '2026-01-01T00:00:00Z', notAfter: '2028-01-01T00:00:00Z', isCa: false, serial: 7 });
    const leafPem = makeCertPem({ subjectCn: 'api.example.test', issuerCn: 'Sovereign Root CA', subjectPubKey: leafKeys.publicKey, issuerPrivKey: caKeys.privateKey, notBefore: '2026-01-01T00:00:00Z', notAfter: '2027-06-01T00:00:00Z', dnsNames: ['api.example.test'], serial: 8 });
    fs.writeFileSync(badChainFile, `${leafPem}\n${nonCaIssuer}`);
    const chainRes = auditPki({ files: [badChainFile], host: 'wrong.example.test', now: FIXED_NOW });
    assert.equal(chainRes.verdict, 'BLOCKED');
    assert.ok(chainRes.findings.filter((f) => f.ruleId === 'tls-security:broken-chain-or-host-mismatch').length >= 3);
  });

  it('JWKS control pair: clean public JWKS passes; leaked private JWK, alg:none, and kty:oct BLOCK', () => {
    const dir = mkDir('gt-pki-jwks-');
    const goodFile = path.join(dir, 'good.jwks.json');
    fs.writeFileSync(goodFile, JSON.stringify({ keys: [{ ...strongRsa.publicKey.export({ format: 'jwk' }), kid: 'rsa-2048-pub', alg: 'RS256', use: 'sig' }] }));
    const goodRes = auditPki({ files: [goodFile], now: FIXED_NOW });
    assert.equal(goodRes.verdict, 'PASSED');
    assert.equal(goodRes.summary.jwksKeysAudited, 1);

    const leakedPriv = { ...strongRsa.privateKey.export({ format: 'jwk' }), kid: 'leaked-rsa', alg: 'none' };
    const badFile = path.join(dir, 'bad.jwks.json');
    fs.writeFileSync(badFile, JSON.stringify({ keys: [leakedPriv, { kty: 'oct', kid: 'sym-1', k: 'c2VjcmV0' }] }));
    const badRes = auditPki({ files: [badFile], now: FIXED_NOW });
    assert.equal(badRes.verdict, 'BLOCKED');
    assert.ok(badRes.findings.some((f) => f.ruleId === 'tls-security:private-key-material-in-jwks'));
    assert.ok(badRes.findings.some((f) => f.ruleId === 'tls-security:weak-cryptographic-key' && f.message.includes('none')));
    assert.ok(badRes.findings.some((f) => f.ruleId === 'tls-security:weak-cryptographic-key' && f.message.includes('oct')));
  });

  it('four-state honesty: empty directory and symlink refusal return NOT CHECKED (never PASSED)', () => {
    const emptyRes = auditPki({ dirs: [mkDir('gt-pki-empty-')], now: FIXED_NOW });
    assert.equal(emptyRes.verdict, 'NOT CHECKED');
    assert.equal(emptyRes.exitCode, 2);

    const symDir = mkDir('gt-pki-sym-');
    const realFile = path.join(symDir, 'real.pem');
    const linkFile = path.join(symDir, 'link.pem');
    fs.writeFileSync(realFile, validCaPem);
    fs.symlinkSync(realFile, linkFile);
    const symRes = auditPki({ files: [linkFile], now: FIXED_NOW });
    assert.equal(symRes.verdict, 'NOT CHECKED');
    assert.equal(symRes.exitCode, 2);
    assert.ok(symRes.notChecked.some((nc) => nc.reason.includes('symlink')));
  });

  it('SARIF 2.1.0, Markdown, Ed25519 DSSE sign/verify + tamper rejection, and CLI exit codes 0/1/2', () => {
    const dir = mkDir('gt-pki-cli-');
    const keys = generateAttestationKeypair();
    const privFile = path.join(dir, 'sign.priv.pem');
    const pubFile = path.join(dir, 'sign.pub.pem');
    const certFile = path.join(dir, 'ca.pem');
    const badFile = path.join(dir, 'bad.pem');
    const outFile = path.join(dir, 'audit.dsse.json');
    const sarifFile = path.join(dir, 'audit.sarif');
    fs.writeFileSync(privFile, keys.privateKeyPem);
    fs.writeFileSync(pubFile, keys.publicKeyPem);
    fs.writeFileSync(certFile, validCaPem);
    fs.writeFileSync(badFile, '-----BEGIN CERTIFICATE-----\nNOT_VALID_DER\n-----END CERTIFICATE-----\n');

    const runCli = (args) => spawnSync(process.execPath, [CLI_BIN, ...args], { encoding: 'utf8' });
    const okRun = runCli(['--file', certFile, '--now', FIXED_NOW, '--sign-key', privFile, '--out', outFile, '--sarif', sarifFile, '--json']);
    assert.equal(okRun.status, 0, okRun.stderr);
    assert.equal(JSON.parse(fs.readFileSync(sarifFile, 'utf8')).version, '2.1.0');

    const verRun = runCli(['--verify', outFile, '--pubkey', pubFile, '--json']);
    assert.equal(verRun.status, 0, verRun.stderr);
    const verJson = JSON.parse(verRun.stdout);
    assert.equal(verJson.ok, true);
    assert.equal(verJson.statement.predicateType, PKI_AUDIT_PREDICATE_TYPE);

    const env = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    const tampered = { ...env, payload: Buffer.from(JSON.stringify({ ...verJson.statement, predicate: { ...verJson.report, verdict: 'BLOCKED' } })).toString('base64') };
    assert.equal(verifyPkiAuditEnvelope(tampered, keys.publicKeyPem).ok, false);
    assert.equal(signPkiAuditReport(verJson.report, keys.privateKeyPem).signatures.length, 1);
    assert.ok(renderMarkdown(verJson.report).includes('GateTest PKI & JWKS'));
    assert.equal(toSarif(verJson.report).version, '2.1.0');
    assert.equal(runCli(['--file', badFile, '--now', FIXED_NOW]).status, 1);
    assert.equal(runCli(['--dir', mkDir('gt-pki-cli-empty-'), '--now', FIXED_NOW]).status, 2);
  });
});

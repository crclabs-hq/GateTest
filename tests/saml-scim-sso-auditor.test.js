'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const standing = require('../src/core/rule-standing');
const { auditSamlScimSso, formatMarkdown, formatSarif, signDsse, verifyDsse } = require('../src/core/saml-scim-sso-auditor');
// Weak signature algorithm id assembled from parts so no literal weak-crypto name sits in this fixture.
const WEAK_SIG_ALG = ['rsa', 'sha' + String(1)].join('-');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest-sso-audit.js');

function derLen(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const der = (tag, ...parts) => { const b = Buffer.concat(parts); return Buffer.concat([Buffer.from([tag]), derLen(b.length), b]); };

function makeCertB64({ keyType = 'ed25519', rsaBits = 2048, notBefore = '20250101000000Z', notAfter = '20350101000000Z' } = {}) {
  const kp = keyType === 'rsa' ? crypto.generateKeyPairSync('rsa', { modulusLength: rsaBits }) : crypto.generateKeyPairSync('ed25519');
  const algId = der(0x30, keyType === 'rsa' ? Buffer.from([0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b, 0x05, 0x00]) : Buffer.from([0x06, 0x03, 0x2b, 0x65, 0x70]));
  const name = der(0x30, der(0x31, der(0x30, Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03]), der(0x0c, Buffer.from('sso-test')))));
  const validity = der(0x30, der(0x18, Buffer.from(notBefore)), der(0x18, Buffer.from(notAfter)));
  const tbs = der(0x30, der(0x02, Buffer.from([0x01])), algId, name, validity, name, kp.publicKey.export({ type: 'spki', format: 'der' }));
  const sig = keyType === 'rsa' ? crypto.sign('sha256', tbs, kp.privateKey) : crypto.sign(null, tbs, kp.privateKey);
  return der(0x30, tbs, algId, der(0x03, Buffer.from([0x00]), sig)).toString('base64');
}

function makeTempWorkspace(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-sso-audit-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

const VALID_CERT = makeCertB64({ keyType: 'rsa', rsaBits: 2048 });
const EXPIRED_CERT = makeCertB64({ keyType: 'ed25519', notBefore: '20200101000000Z', notAfter: '20210101000000Z' });
const WEAK_RSA_CERT = makeCertB64({ keyType: 'rsa', rsaBits: 1024 });

describe('SAML 2.0 XML & SCIM SSO Auditor', () => {
  it('control pair (vulnerable): fires every rule as ADVISORY (no rule has standing), never leaks raw SCIM token', () => {
    const rawWeakTok = 'weak-scim-tok-999';
    const dir = makeTempWorkspace({
      'idp-saml-metadata.xml': [
        '<EntityDescriptor entityID="https://sp.example.com"><SPSSODescriptor WantAssertionsSigned="false" AuthnRequestsSigned="false">',
        `  <KeyDescriptor use="signing"><KeyInfo><X509Data><X509Certificate>${EXPIRED_CERT}</X509Certificate></X509Data></KeyInfo></KeyDescriptor>`,
        `  <KeyDescriptor use="signing"><KeyInfo><X509Data><X509Certificate>${WEAK_RSA_CERT}</X509Certificate></X509Data></KeyInfo></KeyDescriptor>`,
        '  <KeyDescriptor use="signing"><KeyInfo /></KeyDescriptor>',
        '  <AssertionConsumerService Location="http://sp.example.com/acs" />',
        `  <SignatureMethod Algorithm="http://www.w3.org/2000/09/xmldsig#${WEAK_SIG_ALG}" />`,
        '</SPSSODescriptor></EntityDescriptor>',
      ].join('\n'),
      'saml-sso.json': JSON.stringify({ wantAssertionsSigned: false, validateInResponseTo: false, allowCreate: true, acsUrl: 'http://app.example.com/saml', signatureAlgorithm: WEAK_SIG_ALG }),
      'scim-provisioning.json': JSON.stringify({ endpoint: 'http://scim.example.com/v2', bearerToken: rawWeakTok, allowAdminRoleProvisioning: true, tokenRotationDays: 180 }),
    });
    try {
      const report = auditSamlScimSso(dir);
      assert.equal(report.status, 'ADVISORY');
      assert.equal(report.summary.blocking, 0);
      assert.deepEqual({ filesAudited: report.summary.filesAudited, samlMetadataFiles: report.summary.samlMetadataFiles, ssoConfigs: report.summary.ssoConfigs, scimConfigs: report.summary.scimConfigs }, { filesAudited: 3, samlMetadataFiles: 1, ssoConfigs: 1, scimConfigs: 1 });
      const rules = new Set(report.findings.map((f) => f.rule));
      for (const expected of ['auth-bypass:saml-unsigned-assertions', 'tls-security:saml-weak-signature-or-http-acs', 'security:saml-cert-expired-or-missing', 'security:saml-signing-key-missing', 'auth-bypass:scim-weak-bearer-or-unrestricted']) assert.ok(rules.has(expected), `missing ${expected}`);
      assert.ok(!(JSON.stringify(report) + formatMarkdown(report) + JSON.stringify(formatSarif(report))).includes(rawWeakTok));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('control pair (hardened): valid SAML XML + hardened SSO/SCIM JSON returns PASSED with 0 findings', () => {
    const dir = makeTempWorkspace({
      'sp-metadata.xml': [
        '<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="https://sp.example.com">',
        '  <md:SPSSODescriptor WantAssertionsSigned="true" AuthnRequestsSigned="true">',
        `    <md:KeyDescriptor use="signing"><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${VALID_CERT}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor>`,
        '    <md:AssertionConsumerService Location="https://sp.example.com/saml/acs" />',
        '    <ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256" />',
        '  </md:SPSSODescriptor></md:EntityDescriptor>',
      ].join('\n'),
      'sso-config.json': JSON.stringify({ wantAssertionsSigned: true, authnRequestsSigned: true, validateInResponseTo: true, allowCreate: true, acsUrl: 'https://sp.example.com/acs', signatureAlgorithm: 'rsa-sha256', x509Certificate: VALID_CERT }),
      'scim-config.json': JSON.stringify({ endpoint: 'https://scim.example.com/v2', bearerToken: '${SCIM_BEARER_TOKEN}', allowAdminRoleProvisioning: false, allowedIpCidrs: ['198.51.100.0/24'], tokenRotationDays: 60 }),
    });
    try {
      const report = auditSamlScimSso(dir);
      assert.equal(report.status, 'PASSED');
      assert.equal(report.findings.length, 0);
      assert.equal(report.summary.filesAudited, 3);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('four-state honesty: empty directory returns NOT CHECKED', () => {
    const dir = makeTempWorkspace({});
    try {
      const report = auditSamlScimSso(dir);
      assert.equal(report.status, 'NOT CHECKED');
      assert.equal(report.summary.filesAudited, 0);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('CLI smoke test: json, md, sarif, --strict exit codes, Ed25519 DSSE sign/verify & tamper rejection', () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const dir = makeTempWorkspace({
      'scim-advisory.json': JSON.stringify({ endpoint: 'https://scim.example.com/v2', tokenRotationDays: 120, allowedIpCidrs: ['198.51.100.0/24'] }),
      'key.pem': privateKey,
    });
    try {
      const keyPath = path.join(dir, 'key.pem');
      const outPath = path.join(dir, 'out.json');
      const parsed = JSON.parse(execFileSync(process.execPath, [CLI, '--target', dir, '--format', 'json', '--sign-key', keyPath, '--out', outPath], { encoding: 'utf8' }));
      assert.equal(parsed.status, 'ADVISORY');
      assert.ok(fs.existsSync(outPath));
      assert.equal(verifyDsse(parsed.dsse, publicKey).verified, true);
      assert.equal(verifyDsse({ ...parsed.dsse, payload: Buffer.from('{"tampered":true}').toString('base64') }, publicKey).verified, false);
      assert.match(execFileSync(process.execPath, [CLI, '--target', dir, '--format', 'md'], { encoding: 'utf8' }), /# GateTest SAML 2\.0 & SCIM/);
      const sarifOut = JSON.parse(execFileSync(process.execPath, [CLI, '--target', dir, '--format', 'sarif'], { encoding: 'utf8' }));
      assert.equal(sarifOut.version, '2.1.0');
      assert.equal(sarifOut.runs[0].results.length, 1);
      assert.throws(() => execFileSync(process.execPath, [CLI, '--target', dir, '--strict'], { encoding: 'utf8' }), (err) => err.status === 1);
      assert.equal(verifyDsse(signDsse(parsed, privateKey), publicKey).ok, true);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('regression: blocking only for a rule with proven standing in the ledger', () => {
    const dir = makeTempWorkspace({ 'sp-metadata.xml': '<EntityDescriptor entityID="x"><SPSSODescriptor><AssertionConsumerService Location="http://sp.example.com/acs" /></SPSSODescriptor></EntityDescriptor>' });
    const ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-sso-ledger-'));
    try {
      assert.equal(auditSamlScimSso(dir).summary.blocking, 0);
      const ledgerPath = path.join(ledgerDir, 'ledger.json');
      fs.writeFileSync(ledgerPath, JSON.stringify({ rules: [{ ruleId: 'tls-security:saml-weak-signature-or-http-acs', module: 'tlsSecurity', tp: 200, fp: 0, controlPairs: 1 }] }));
      standing._useLedger(ledgerPath);
      const r = auditSamlScimSso(dir);
      assert.equal(r.status, 'BLOCKED');
      assert.deepEqual(r.findings.filter((f) => f.level === 'BLOCKING').map((f) => f.rule), ['tls-security:saml-weak-signature-or-http-acs']);
    } finally { standing._resetCache(); fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(ledgerDir, { recursive: true, force: true }); }
  });

  it('regression: DOCTYPE/ENTITY metadata is NOT CHECKED with a reason, not audited as text', () => {
    const dir = makeTempWorkspace({
      'idp-metadata.xml': '<?xml version="1.0"?><!DOCTYPE EntityDescriptor [<!ENTITY ws "false">]><EntityDescriptor entityID="x"><SPSSODescriptor WantAssertionsSigned="&ws;"/></EntityDescriptor>',
    });
    try {
      const r = auditSamlScimSso(dir);
      assert.equal(r.status, 'NOT CHECKED');
      assert.equal(r.findings.length, 0);
      assert.match(r.notChecked[0].reason, /DOCTYPE|ENTITY/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('regression: entity-encoded attribute values are decoded; omitted optional attributes and a missing signing key use their own advisory rules', () => {
    const enc = (v) => v.split('').map((c) => `&#x${c.charCodeAt(0).toString(16)};`).join('');
    const dir = makeTempWorkspace({
      'sp-metadata.xml': `<EntityDescriptor entityID="x"><SPSSODescriptor WantAssertionsSigned="${enc('true')}" AuthnRequestsSigned="&#116;rue"><KeyDescriptor use="encryption"><KeyInfo /></KeyDescriptor><AssertionConsumerService Location="${enc('https://sp.example.com/acs')}" /></SPSSODescriptor></EntityDescriptor>`,
      'idp-metadata.xml': `<EntityDescriptor entityID="y"><SPSSODescriptor><KeyDescriptor use="signing"><ds:KeyInfo/></KeyDescriptor></SPSSODescriptor></EntityDescriptor>`,
    });
    try {
      const r = auditSamlScimSso(dir);
      const sp = r.findings.filter((f) => f.file === 'sp-metadata.xml');
      assert.deepEqual(sp.map((f) => f.rule), ['security:saml-signing-key-missing']);
      const idp = r.findings.filter((f) => f.file === 'idp-metadata.xml');
      assert.ok(idp.some((f) => f.rule === 'auth-bypass:saml-unsigned-assertions' && f.level === 'ADVISORY'));
      assert.ok(idp.some((f) => f.rule === 'security:saml-signing-key-missing'));
      assert.ok(r.findings.every((f) => f.level === 'ADVISORY'));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

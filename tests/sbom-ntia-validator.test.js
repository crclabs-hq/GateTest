'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  SBOM_NTIA_PREDICATE_TYPE, validateSbomDocument, validateSbomFiles, validateSbomDirectory,
  toSarif, signSbomValidationReport, verifySbomValidationEnvelope,
} = require('../src/core/sbom-ntia-validator');
const { validateSarif210 } = require('../src/core/sarif-validator');

const BIN = path.resolve(__dirname, '../bin/gatetest-sbom-validate.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-sbom-ntia-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const SHA = 'a'.repeat(64);
const validCdx = () => ({
  bomFormat: 'CycloneDX', specVersion: '1.6', version: 1,
  metadata: { timestamp: '2026-11-28T10:00:00Z', tools: { components: [{ type: 'application', name: 'GateTest', version: '1.0.0' }] }, component: { type: 'application', 'bom-ref': 'app-root', name: 'sovereign-app', version: '1.0.0' } },
  components: [
    { type: 'library', 'bom-ref': 'pkg-lib', name: 'lib', version: '2.1.0', purl: 'pkg:npm/lib@2.1.0', supplier: { name: 'Acme' }, hashes: [{ alg: 'SHA-256', content: SHA }] },
    { type: 'machine-learning-model', 'bom-ref': 'model-1', name: 'classifier', version: '1.0.0', purl: 'pkg:generic/classifier@1.0.0', publisher: 'Acme Labs', hashes: [{ alg: 'SHA-512', content: SHA + SHA }] },
  ],
  dependencies: [{ ref: 'app-root', dependsOn: ['pkg-lib', 'model-1'] }, { ref: 'pkg-lib', dependsOn: [] }],
});

const validSpdx = () => ({
  spdxVersion: 'SPDX-2.3', dataLicense: 'CC0-1.0', SPDXID: 'SPDXRef-DOCUMENT', name: 'demo',
  creationInfo: { created: '2026-11-28T10:00:00Z', creators: ['Tool: gatetest-1.0'] },
  packages: [{ SPDXID: 'SPDXRef-pkg-a', name: 'pkg-a', versionInfo: '1.2.3', supplier: 'Organization: Acme', checksums: [{ algorithm: 'SHA256', checksumValue: SHA }], externalRefs: [{ referenceCategory: 'PACKAGE-MANAGER', referenceType: 'purl', referenceLocator: 'pkg:npm/pkg-a@1.2.3' }] }],
  relationships: [{ spdxElementId: 'SPDXRef-DOCUMENT', relationshipType: 'DESCRIBES', relatedSpdxElement: 'SPDXRef-pkg-a' }],
});

const writeJson = (name, obj) => { const p = path.join(TMP, name); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(obj, null, 2)); return p; };
const runCli = (args) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8' });

describe('NTIA & EU CRA SBOM/AIBOM Validator', () => {
  it('control (quiet): NTIA-complete CycloneDX 1.6 AIBOM and SPDX 2.3 SBOM pass with valid SARIF 2.1.0', () => {
    const cdxPath = writeJson('valid-cdx.json', validCdx());
    const spdxPath = writeJson('valid-spdx.json', validSpdx());
    const r1 = validateSbomFiles([cdxPath, spdxPath]);
    const r2 = validateSbomFiles([cdxPath, spdxPath]);
    assert.equal(r1.verdict, 'PASSED');
    assert.equal(r1.findings.length, 0);
    assert.equal(r1.summary.documentsValidated, 2);
    assert.equal(r1.digestSha256, r2.digestSha256);
    assert.equal(validateSarif210(toSarif(r1)).ok, true);
  });

  it('control (fires): rejects unsupported specVersion and malformed JSON', () => {
    const badSpec = validCdx(); badSpec.specVersion = '1.2';
    const badSpdx = validSpdx(); badSpdx.spdxVersion = 'SPDX-2.1';
    for (const r of [validateSbomDocument(badSpec, 'bad-cdx.json'), validateSbomDocument(badSpdx, 'bad-spdx.json'), validateSbomDocument('{not-json', 'broken.json')]) {
      assert.ok(r.findings.some((f) => f.ruleId === 'sbom:invalid-format-or-spec-version' && f.verdict === 'BLOCKED'));
    }
  });

  it('control (fires): flags missing metadata, duplicate bom-ref/missing PURL, and dangling dependency refs', () => {
    const bad = validCdx();
    bad.metadata.timestamp = 'not-a-date'; delete bad.metadata.tools;
    bad.components[1]['bom-ref'] = 'pkg-lib'; delete bad.components[1].purl;
    bad.dependencies.push({ ref: 'app-root', dependsOn: ['ghost-ref'] });
    const rules = new Set(validateSbomDocument(bad, 'bad.json').findings.map((f) => f.ruleId));
    assert.ok(rules.has('sbom:missing-ntia-metadata') && rules.has('sbom:missing-component-identity') && rules.has('sbom:broken-dependency-graph'));
    const badSpdx = validSpdx();
    badSpdx.relationships.push({ spdxElementId: 'SPDXRef-pkg-a', relationshipType: 'DEPENDS_ON', relatedSpdxElement: 'SPDXRef-missing' });
    assert.ok(validateSbomDocument(badSpdx, 'bad-spdx.json').findings.some((f) => f.ruleId === 'sbom:broken-dependency-graph'));
  });

  it('returns ADVISORY when only hashes or supplier/publisher are omitted', () => {
    const advCdx = validCdx(); delete advCdx.components[0].hashes; delete advCdx.components[0].supplier;
    const report = validateSbomFiles([writeJson('advisory.json', advCdx)]);
    assert.equal(report.verdict, 'ADVISORY');
    assert.equal(report.exitCode, 0);
    assert.ok(report.findings.every((f) => f.ruleId === 'sbom:missing-hashes-or-supplier'));
    assert.equal(validateSarif210(toSarif(report)).ok, true);
  });

  it('returns NOT CHECKED for empty dir and refuses symlinks via O_NOFOLLOW', () => {
    const emptyDir = path.join(TMP, 'empty-dir'); fs.mkdirSync(emptyDir, { recursive: true });
    assert.equal(validateSbomDirectory(emptyDir).verdict, 'NOT CHECKED');
    const symDir = path.join(TMP, 'sym-dir'); fs.mkdirSync(symDir, { recursive: true });
    fs.symlinkSync(writeJson('sym-target.json', validCdx()), path.join(symDir, 'link.json'));
    const symReport = validateSbomDirectory(symDir);
    assert.equal(symReport.verdict, 'NOT CHECKED');
    assert.ok(symReport.notChecked.some((n) => n.reason === 'symlink-refused'));
  });

  it('signs Ed25519 DSSE v1 envelopes, verifies offline, and rejects tampering', () => {
    const kp = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const other = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const report = validateSbomFiles([writeJson('sign-cdx.json', validCdx())], { privateKeyPem: kp.privateKey });
    const okRes = verifySbomValidationEnvelope(report.dsse, kp.publicKey);
    assert.equal(okRes.verified, true);
    assert.equal(okRes.statement.predicateType, SBOM_NTIA_PREDICATE_TYPE);
    assert.equal(verifySbomValidationEnvelope(report.dsse, other.publicKey).verified, false);
    assert.equal(verifySbomValidationEnvelope({ ...report.dsse, payload: Buffer.from('{"tampered":true}').toString('base64') }, kp.publicKey).verified, false);
    assert.equal(signSbomValidationReport(report, kp.privateKey).signatures.length, 1);
  });

  it('CLI enforces exit codes 0 (PASSED/ADVISORY/verified), 1 (BLOCKED/tampered), and 2 (NOT CHECKED/symlink/args)', () => {
    const kp = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const privFile = path.join(TMP, 'priv.pem'); const pubFile = path.join(TMP, 'pub.pem');
    fs.writeFileSync(privFile, kp.privateKey); fs.writeFileSync(pubFile, kp.publicKey);
    const outFile = path.join(TMP, 'out.json'); const sarifFile = path.join(TMP, 'out.sarif');

    assert.equal(runCli(['--file', writeJson('cli-ok.json', validCdx()), '--sign-key', privFile, '--out', outFile, '--sarif', sarifFile, '--json']).status, 0);
    assert.equal(validateSarif210(JSON.parse(fs.readFileSync(sarifFile, 'utf8'))).ok, true);
    assert.equal(runCli(['--verify', outFile, '--pubkey', pubFile, '--json']).status, 0);

    const badDoc = validCdx(); delete badDoc.metadata.timestamp;
    assert.equal(runCli(['--file', writeJson('cli-blocked.json', badDoc)]).status, 1);
    const tamperedFile = writeJson('tampered-env.json', { ...JSON.parse(fs.readFileSync(outFile, 'utf8')).dsse, payload: Buffer.from('{}').toString('base64') });
    assert.equal(runCli(['--verify', tamperedFile, '--pubkey', pubFile]).status, 1);

    const symFile = path.join(TMP, 'cli-link.json');
    fs.symlinkSync(path.join(TMP, 'cli-ok.json'), symFile);
    assert.equal(runCli(['--file', symFile]).status, 2);
    assert.equal(runCli(['--unknown']).status, 2);
  });
});

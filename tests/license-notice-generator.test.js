'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const { generateAttestationKeypair } = require('../src/core/merge-attestation');
const { NOTICE_PREDICATE_TYPE, generateThirdPartyNotices, generateNoticesFromSbomFile, writeThirdPartyNotices, verifyThirdPartyNoticesDsse } = require('../src/core/license-notice-generator');
const CLI_BIN = path.join(__dirname, '..', 'bin', 'gatetest-notices.js');
const makeSbom = (components, name = 'acme-appliance', version = '2.4.0') => ({
  bomFormat: 'CycloneDX', specVersion: '1.6', version: 1, serialNumber: 'urn:uuid:11111111-2222-4333-8444-555555555555',
  metadata: { component: { type: 'application', name, version, 'bom-ref': 'root' } }, components,
});
const comp = (name, version, spdx, purl) => ({ type: 'library', name, version, purl: purl || `pkg:npm/${name}@${version}`, licenses: spdx ? [{ license: { id: spdx } }] : [] });
const runCli = (args) => spawnSync(process.execPath, [CLI_BIN, ...args], { encoding: 'utf8', timeout: 15000 });

describe('Offline THIRD-PARTY-NOTICES & Attribution Bundle Generator', () => {
  let tmp;
  beforeEach(() => { tmp = makeTempDir('gt-notices-'); });
  afterEach(() => { if (tmp) removeTempDir(tmp); tmp = null; });

  it('Positive permissive control: MIT + Apache-2.0 -> PASSED, deterministic bundle, Ed25519 DSSE sign/verify PASS', () => {
    const keys = generateAttestationKeypair();
    const sbomA = makeSbom([comp('zeta-http', '2.1.0', 'Apache-2.0'), comp('alpha-util', '1.0.3', 'MIT')]);
    const resA = generateThirdPartyNotices(sbomA, { privateKeyPem: keys.privateKeyPem });
    const resB = generateThirdPartyNotices(makeSbom([...sbomA.components].reverse()), { privateKeyPem: keys.privateKeyPem });
    assert.strictEqual(resA.verdict, 'PASSED');
    assert.strictEqual(resA.exitCode, 0);
    assert.strictEqual(resA.noticesMarkdown, resB.noticesMarkdown);
    assert.deepStrictEqual(resA.attributionJson, resB.attributionJson);
    assert.deepStrictEqual(resA.dsse, resB.dsse);
    assert.strictEqual(resA.attributionJson.schemaVersion, 1);
    assert.strictEqual(resA.attributionJson.product, 'acme-appliance');
    assert.strictEqual(resA.attributionJson.componentCount, 2);
    assert.deepStrictEqual(resA.attributionJson.bySpdx, { 'Apache-2.0': 1, MIT: 1 });
    assert.deepStrictEqual(resA.attributionJson.byCategory, { permissive: 2, 'weak-copyleft': 0, 'strong-copyleft': 0, unknown: 0 });
    assert.deepStrictEqual(resA.attributionJson.strongCopyleftComponents, []);
    assert.deepStrictEqual(resA.attributionJson.unknownLicenseComponents, []);
    assert.match(resA.noticesMarkdown, /# THIRD-PARTY NOTICES[\s\S]*zeta-http[\s\S]*alpha-util/);
    assert.strictEqual(resA.attributionJson.noticesDigestSha256, crypto.createHash('sha256').update(resA.noticesMarkdown).digest('hex'));
    const verified = verifyThirdPartyNoticesDsse(resA.dsse, keys.publicKeyPem);
    assert.strictEqual(verified.verified, true);
    assert.strictEqual(verified.verdict, 'PASSED');
    assert.strictEqual(verified.statement.predicateType, NOTICE_PREDICATE_TYPE);
  });

  it('Copyleft & unknown-license controls: AGPL ADVISORY default, BLOCKED with failOnStrongCopyleft; unknown flagged explicitly', () => {
    const agplSbom = makeSbom([comp('safe-lib', '1.0.0', 'MIT'), comp('pdf-renderer', '3.2.0', 'AGPL-3.0-only')]);
    const advisory = generateThirdPartyNotices(agplSbom);
    assert.strictEqual(advisory.verdict, 'ADVISORY');
    assert.strictEqual(advisory.exitCode, 0);
    assert.strictEqual(advisory.attributionJson.strongCopyleftComponents.length, 1);
    assert.strictEqual(advisory.attributionJson.strongCopyleftComponents[0].name, 'pdf-renderer');
    const blocked = generateThirdPartyNotices(agplSbom, { failOnStrongCopyleft: true });
    assert.strictEqual(blocked.verdict, 'BLOCKED');
    assert.strictEqual(blocked.exitCode, 1);
    assert.strictEqual(blocked.attributionJson.byCategory['strong-copyleft'], 1);
    const unk = generateThirdPartyNotices(makeSbom([comp('ok-lib', '1.0.0', 'MIT'), comp('mystery-pkg', '0.4.0', null, 'pkg:golang/example.com/mystery@v0.4.0')]));
    assert.strictEqual(unk.verdict, 'ADVISORY');
    assert.strictEqual(unk.exitCode, 0);
    assert.strictEqual(unk.attributionJson.unknownLicenseComponents.length, 1);
    assert.strictEqual(unk.attributionJson.unknownLicenseComponents[0].spdx, 'UNKNOWN');
    assert.match(unk.noticesMarkdown, /mystery-pkg@0\.4\.0/);
  });

  it('Honesty & adversarial controls: empty/missing/malformed SBOM -> NOT CHECKED (2), symlink refusal (2), tampered DSSE -> verified: false', () => {
    assert.strictEqual(generateThirdPartyNotices(makeSbom([])).verdict, 'NOT CHECKED');
    assert.strictEqual(generateThirdPartyNotices(makeSbom([])).exitCode, 2);
    assert.strictEqual(generateThirdPartyNotices({ bomFormat: 'CycloneDX', specVersion: '1.4', components: [{ name: 'x' }] }).exitCode, 2);
    assert.strictEqual(generateNoticesFromSbomFile(path.join(tmp, 'missing.cdx.json')).exitCode, 2);
    const badJsonPath = path.join(tmp, 'bad.cdx.json');
    fs.writeFileSync(badJsonPath, '{broken json', 'utf8');
    assert.strictEqual(generateNoticesFromSbomFile(badJsonPath).exitCode, 2);
    const realSbomPath = path.join(tmp, 'real.cdx.json');
    fs.writeFileSync(realSbomPath, JSON.stringify(makeSbom([comp('core-lib', '1.0.0', 'MIT')])), 'utf8');
    const symSbomPath = path.join(tmp, 'sym.cdx.json');
    fs.symlinkSync(realSbomPath, symSbomPath);
    const symRead = generateNoticesFromSbomFile(symSbomPath);
    assert.strictEqual(symRead.verdict, 'NOT CHECKED');
    assert.strictEqual(symRead.exitCode, 2);
    assert.match(symRead.reason, /symlink/i);
    const keys = generateAttestationKeypair();
    const otherKeys = generateAttestationKeypair();
    const valid = generateNoticesFromSbomFile(realSbomPath, { privateKeyPem: keys.privateKeyPem });
    const realOut = path.join(tmp, 'real-out'); fs.mkdirSync(realOut);
    const symOut = path.join(tmp, 'sym-out'); fs.symlinkSync(realOut, symOut);
    const symWrite = writeThirdPartyNotices(valid, symOut);
    assert.strictEqual(symWrite.ok, false);
    assert.strictEqual(symWrite.exitCode, 2);
    assert.match(symWrite.reason, /symlink/i);
    const tamperedPayload = { ...valid.dsse, payload: Buffer.from('{"tampered":true}', 'utf8').toString('base64') };
    assert.strictEqual(verifyThirdPartyNoticesDsse(tamperedPayload, keys.publicKeyPem).verified, false);
    const rawSig = Buffer.from(valid.dsse.signatures[0].sig, 'base64');
    rawSig[0] ^= 0xff;
    assert.strictEqual(verifyThirdPartyNoticesDsse({ ...valid.dsse, signatures: [{ keyid: valid.dsse.signatures[0].keyid, sig: rawSig.toString('base64') }] }, keys.publicKeyPem).verified, false);
    assert.strictEqual(verifyThirdPartyNoticesDsse(valid.dsse, otherKeys.publicKeyPem).verified, false);
  });

  it('End-to-end CLI: generate, sign, write bundle, verify DSSE, enforce --fail-on-copyleft, refuse symlinks', () => {
    const keys = generateAttestationKeypair();
    const privPath = path.join(tmp, 'sign.key.pem'); const pubPath = path.join(tmp, 'sign.pub.pem');
    const sbomPath = path.join(tmp, 'clean.cdx.json'); const agplPath = path.join(tmp, 'agpl.cdx.json');
    const outDir = path.join(tmp, 'bundle');
    fs.writeFileSync(privPath, keys.privateKeyPem, 'utf8'); fs.writeFileSync(pubPath, keys.publicKeyPem, 'utf8');
    fs.writeFileSync(sbomPath, JSON.stringify(makeSbom([comp('kit-a', '1.2.0', 'MIT'), comp('kit-b', '2.0.0', 'Apache-2.0')])), 'utf8');
    fs.writeFileSync(agplPath, JSON.stringify(makeSbom([comp('gpl-mod', '1.0.0', 'AGPL-3.0-only')])), 'utf8');
    const gen = runCli(['--sbom', sbomPath, '--out', outDir, '--product', 'Sovereign Suite', '--sign-key', privPath, '--json']);
    assert.strictEqual(gen.status, 0, gen.stderr);
    const genJson = JSON.parse(gen.stdout);
    assert.strictEqual(genJson.verdict, 'PASSED');
    assert.strictEqual(genJson.product, 'Sovereign Suite');
    assert.strictEqual(genJson.signed, true);
    assert.ok(fs.existsSync(path.join(outDir, 'THIRD-PARTY-NOTICES.md')));
    assert.ok(fs.existsSync(path.join(outDir, 'third-party-attributions.json')));
    const dssePath = path.join(outDir, 'third-party-notices.dsse.json');
    assert.ok(fs.existsSync(dssePath));
    const ver = runCli(['--verify', dssePath, '--pubkey', pubPath, '--json']);
    assert.strictEqual(ver.status, 0, ver.stderr);
    assert.strictEqual(JSON.parse(ver.stdout).verified, true);
    const dsseObj = JSON.parse(fs.readFileSync(dssePath, 'utf8'));
    dsseObj.payload = Buffer.from('{"tampered":1}', 'utf8').toString('base64');
    const badDssePath = path.join(tmp, 'tampered.dsse.json');
    fs.writeFileSync(badDssePath, JSON.stringify(dsseObj), 'utf8');
    const badVer = runCli(['--verify', badDssePath, '--pubkey', pubPath, '--json']);
    assert.strictEqual(badVer.status, 1);
    assert.strictEqual(JSON.parse(badVer.stdout).verified, false);
    const copyleftBlock = runCli(['--sbom', agplPath, '--fail-on-copyleft', '--json']);
    assert.strictEqual(copyleftBlock.status, 1);
    assert.strictEqual(JSON.parse(copyleftBlock.stdout).verdict, 'BLOCKED');
    const symSbom = path.join(tmp, 'link.cdx.json'); fs.symlinkSync(sbomPath, symSbom);
    const symOut = path.join(tmp, 'link-out'); fs.symlinkSync(outDir, symOut);
    assert.strictEqual(runCli(['--sbom', symSbom]).status, 2);
    assert.strictEqual(runCli(['--sbom', sbomPath, '--out', symOut]).status, 2);
    assert.strictEqual(runCli(['--help']).status, 0);
  });
});

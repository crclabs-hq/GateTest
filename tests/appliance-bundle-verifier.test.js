'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { APPLIANCE_PREDICATE_TYPE, verifyApplianceBundle, signIntakeReceiptEnvelope, verifyIntakeReceiptEnvelope } = require('../src/core/appliance-bundle-verifier');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('../src/core/merge-attestation');
const { canonicalJson } = require('../src/core/report-provenance');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest-appliance-verify.js');
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const genKeys = () => crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });

function buildSyntheticBundle(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-app-verify-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = opts.files || {
    'package.json': JSON.stringify({ name: 'gatetest-appliance', version: '2.0.0' }),
    'bin/gatetest-sovereign.js': '#!/usr/bin/env node\nconsole.log("ok");\n',
    'packs/demo-pack/pack.json': JSON.stringify({ id: 'demo-pack', version: '1.0.0', zeroEgress: opts.packZeroEgress !== undefined ? opts.packZeroEgress : true }),
  };
  const entries = []; let totalBytes = 0;
  for (const [rel, body] of Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const full = path.join(dir, ...rel.split('/')); fs.mkdirSync(path.dirname(full), { recursive: true });
    const buf = Buffer.from(body, 'utf8'); fs.writeFileSync(full, buf);
    entries.push({ path: rel, sha256: sha256(buf), bytes: buf.length }); totalBytes += buf.length;
  }
  const sumsBuf = Buffer.from(`${entries.map((e) => `${e.sha256}  ${e.path}`).join('\n')}\n`, 'utf8');
  fs.writeFileSync(path.join(dir, 'SHA256SUMS'), sumsBuf);
  const sha256sumsDigest = sha256(sumsBuf);
  const manifestName = opts.manifestName || 'release-manifest.json';
  const manifest = { schemaVersion: '1.0.0', version: '2.0.0', fileCount: entries.length, totalBytes, sha256sumsDigest, files: entries };
  if (opts.manifestZeroEgress !== undefined) manifest.zeroEgress = opts.manifestZeroEgress;
  const manifestBuf = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(dir, manifestName), manifestBuf);
  const manifestSha256 = sha256(manifestBuf);
  if (opts.privateKeyPem) {
    const priv = crypto.createPrivateKey(opts.privateKeyPem); const keyid = keyIdForPublicKey(crypto.createPublicKey(priv));
    const stmt = { _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: manifestName, digest: { sha256: manifestSha256 } }, { name: 'SHA256SUMS', digest: { sha256: sha256sumsDigest } }], predicateType: APPLIANCE_PREDICATE_TYPE, predicate: { schemaVersion: '1.0.0', version: '2.0.0', fileCount: entries.length, totalBytes, sha256sumsDigest, manifestSha256 } };
    const payloadBuf = Buffer.from(canonicalJson(stmt), 'utf8');
    const sig = crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), priv).toString('base64');
    fs.writeFileSync(path.join(dir, manifestName.replace(/\.json$/, '.dsse.json')), JSON.stringify({ payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig }] }, null, 2));
  }
  return dir;
}

describe('appliance-bundle-verifier (Wave 72A)', () => {
  it('verifies a real signed bundle produced by scripts/package-sovereign-appliance.mjs as PASSED', async (t) => {
    const { packageSovereignAppliance } = await import('../scripts/package-sovereign-appliance.mjs');
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-app-real-'));
    t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
    const keys = genKeys();
    const pkgRes = packageSovereignAppliance({ outDir, privateKeyPem: keys.privateKey });
    const res = verifyApplianceBundle(outDir, { publicKeyPem: keys.publicKey, requireSigned: true });
    assert.equal(pkgRes.ok, true); assert.equal(res.verdict, 'PASSED', JSON.stringify(res.findings));
    assert.equal(res.exitCode, 0); assert.equal(res.findings.length, 0); assert.equal(res.signature.verified, true);
    assert.equal(res.verifiedFileCount, pkgRes.fileCount);
  });

  it('control pair: valid signed bundle PASSES while tampered file byte triggers appliance-file-hash-mismatch', (t) => {
    const keys = genKeys(); const dir = buildSyntheticBundle(t, { privateKeyPem: keys.privateKey });
    const clean = verifyApplianceBundle(dir, { publicKeyPem: keys.publicKey, requireSigned: true });
    assert.equal(clean.verdict, 'PASSED'); assert.equal(clean.findings.length, 0);
    fs.appendFileSync(path.join(dir, 'bin', 'gatetest-sovereign.js'), ' ');
    const tampered = verifyApplianceBundle(dir, { publicKeyPem: keys.publicKey, requireSigned: true });
    assert.equal(tampered.verdict, 'BLOCKED'); assert.equal(tampered.exitCode, 1);
    assert.ok(tampered.findings.some((f) => f.ruleId === 'appliance-file-hash-mismatch' && f.file === 'bin/gatetest-sovereign.js'));
  });

  it('blocks smuggled unlisted .js file with appliance-smuggled-unlisted-file', (t) => {
    const keys = genKeys(); const dir = buildSyntheticBundle(t, { privateKeyPem: keys.privateKey });
    fs.writeFileSync(path.join(dir, 'smuggled-drop.js'), 'module.exports = 1;\n');
    const res = verifyApplianceBundle(dir, { publicKeyPem: keys.publicKey });
    assert.equal(res.verdict, 'BLOCKED');
    assert.ok(res.findings.some((f) => f.ruleId === 'appliance-smuggled-unlisted-file' && f.file === 'smuggled-drop.js'));
  });

  it('blocks forged or wrong-key DSSE signature with appliance-dsse-signature-invalid', (t) => {
    const signer = genKeys(); const other = genKeys();
    const dir = buildSyntheticBundle(t, { privateKeyPem: signer.privateKey });
    assert.ok(verifyApplianceBundle(dir, { publicKeyPem: other.publicKey }).findings.some((f) => f.ruleId === 'appliance-dsse-signature-invalid'));
    const dssePath = path.join(dir, 'release-manifest.dsse.json');
    const env = JSON.parse(fs.readFileSync(dssePath, 'utf8'));
    env.signatures[0].sig = Buffer.alloc(64, 7).toString('base64');
    fs.writeFileSync(dssePath, JSON.stringify(env));
    const forged = verifyApplianceBundle(dir, { publicKeyPem: signer.publicKey });
    assert.equal(forged.verdict, 'BLOCKED');
    assert.ok(forged.findings.some((f) => f.ruleId === 'appliance-dsse-signature-invalid'));
  });

  it('blocks pack with zeroEgress: false and corrupt/missing manifest', (t) => {
    const badPack = verifyApplianceBundle(buildSyntheticBundle(t, { packZeroEgress: false }));
    assert.equal(badPack.verdict, 'BLOCKED');
    assert.ok(badPack.findings.some((f) => f.ruleId === 'appliance-zero-egress-violation' && f.file === 'packs/demo-pack/pack.json'));
    const corruptDir = buildSyntheticBundle(t);
    fs.writeFileSync(path.join(corruptDir, 'release-manifest.json'), '{not-json');
    const corrupt = verifyApplianceBundle(corruptDir);
    assert.equal(corrupt.verdict, 'BLOCKED');
    assert.ok(corrupt.findings.some((f) => f.ruleId === 'appliance-manifest-missing-or-corrupt'));
  });

  it('returns NOT CHECKED (exitCode 2) for missing or empty bundle directory', (t) => {
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-app-empty-'));
    t.after(() => fs.rmSync(emptyDir, { recursive: true, force: true }));
    assert.equal(verifyApplianceBundle(emptyDir).verdict, 'NOT CHECKED');
    assert.equal(verifyApplianceBundle(emptyDir).exitCode, 2);
    assert.equal(verifyApplianceBundle(path.join(emptyDir, 'missing')).verdict, 'NOT CHECKED');
    assert.equal(verifyApplianceBundle(path.join(emptyDir, 'missing')).exitCode, 2);
  });

  it('CLI end-to-end + Ed25519 intake-receipt sign, verify, and tamper detection', (t) => {
    const rel = genKeys(); const enc = genKeys();
    const dir = buildSyntheticBundle(t, { privateKeyPem: rel.privateKey });
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-app-cli-'));
    t.after(() => fs.rmSync(work, { recursive: true, force: true }));
    const relPub = path.join(work, 'rel.pub.pem'); const encPriv = path.join(work, 'enc.priv.pem');
    const encPub = path.join(work, 'enc.pub.pem'); const outFile = path.join(work, 'receipt.json');
    fs.writeFileSync(relPub, rel.publicKey); fs.writeFileSync(encPriv, enc.privateKey); fs.writeFileSync(encPub, enc.publicKey);
    const run = spawnSync(process.execPath, [CLI, '--bundle', dir, '--verify-pub', relPub, '--require-signed', '--sign-key', encPriv, '--out', outFile, '--json'], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.verdict, 'PASSED'); assert.ok(report.dsse && report.dsse.signatures.length === 1);
    const okCli = spawnSync(process.execPath, [CLI, '--verify-envelope', outFile, '--verify-pub', encPub, '--json'], { encoding: 'utf8' });
    assert.equal(okCli.status, 0, okCli.stderr); assert.equal(JSON.parse(okCli.stdout).verified, true);
    const saved = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.equal(verifyIntakeReceiptEnvelope(signIntakeReceiptEnvelope(saved, enc.privateKey), enc.publicKey).verified, true);
    const payload = JSON.parse(Buffer.from(saved.dsse.payload, 'base64').toString('utf8'));
    payload.predicate.verdict = 'ADVISORY';
    saved.dsse.payload = Buffer.from(JSON.stringify(payload)).toString('base64');
    fs.writeFileSync(outFile, JSON.stringify(saved));
    const badCli = spawnSync(process.execPath, [CLI, '--verify-envelope', outFile, '--verify-pub', encPub, '--json'], { encoding: 'utf8' });
    assert.equal(badCli.status, 1); assert.equal(JSON.parse(badCli.stdout).verified, false);
  });

  it('unverified signature is never PASSED: signed bundle with no key and stripped signature are NOT CHECKED; --allow-unsigned is ADVISORY; keyed control PASSES', (t) => {
    const keys = genKeys(); const dir = buildSyntheticBundle(t, { privateKeyPem: keys.privateKey });
    assert.equal(verifyApplianceBundle(dir, { publicKeyPem: keys.publicKey }).verdict, 'PASSED');
    const noKey = verifyApplianceBundle(dir);
    assert.equal(noKey.verdict, 'NOT CHECKED'); assert.equal(noKey.exitCode, 2);
    const adv = verifyApplianceBundle(dir, { allowUnsigned: true });
    assert.equal(adv.verdict, 'ADVISORY'); assert.equal(adv.exitCode, 0);
    fs.rmSync(path.join(dir, 'release-manifest.dsse.json'));
    const stripped = verifyApplianceBundle(dir);
    assert.equal(stripped.verdict, 'NOT CHECKED'); assert.equal(stripped.exitCode, 2);
    assert.equal(verifyApplianceBundle(dir, { allowUnsigned: true }).verdict, 'ADVISORY');
    assert.equal(verifyApplianceBundle(dir, { publicKeyPem: keys.publicKey }).verdict, 'BLOCKED');
    assert.equal(spawnSync(process.execPath, [CLI, '--bundle', dir, '--json'], { encoding: 'utf8' }).status, 2);
    assert.equal(spawnSync(process.execPath, [CLI, '--bundle', dir, '--allow-unsigned', '--json'], { encoding: 'utf8' }).status, 0);
  });
});

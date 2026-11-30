'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  MODEL_VERIFY_PREDICATE_TYPE, verifyModelArtifacts, toSarif, renderMarkdown,
  signModelVerificationReport, verifyModelVerificationEnvelope,
} = require('../src/core/model-artifact-verifier');
const { DSSE_PAYLOAD_TYPE, dssePae, keyIdForPublicKey } = require('../src/core/merge-attestation');
const { canonicalJson } = require('../src/core/report-provenance');

const CLI_PATH = path.resolve(__dirname, '..', 'bin', 'gatetest-model-verify.js');
const tmpDirs = [];
const makeTempDir = (prefix = 'gt-model-verify-') => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tmpDirs.push(d); return d; };
const genPair = () => crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const makeSafetensors = (hdr, dataBytes = 16) => {
  const hBuf = Buffer.from(JSON.stringify(hdr), 'utf8');
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(hBuf.length), 0);
  return Buffer.concat([len, hBuf, Buffer.alloc(dataBytes, 1)]);
};
const makeGguf = (ver = 3, magic = 'GGUF') => { const b = Buffer.alloc(24); b.write(magic, 0, 'ascii'); b.writeUInt32LE(ver, 4); return b; };
const makeZipSingle = (entry, payload) => {
  const name = Buffer.from(entry, 'utf8');
  const h = Buffer.alloc(30);
  h.writeUInt32LE(0x04034b50, 0);
  h.writeUInt16LE(20, 4);
  h.writeUInt32LE(payload.length, 18);
  h.writeUInt32LE(payload.length, 22);
  h.writeUInt16LE(name.length, 26);
  return Buffer.concat([h, name, payload]);
};
const signManifestDsse = (files, privPem) => {
  const priv = crypto.createPrivateKey(privPem);
  const keyid = keyIdForPublicKey(crypto.createPublicKey(priv));
  const payloadBuf = Buffer.from(canonicalJson({ files }), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), priv).toString('base64') }] };
};
afterEach(() => { for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

describe('model-artifact-verifier: positive clean control & signed manifest', () => {
  it('passes valid safetensors + gguf with signed Ed25519 DSSE manifest and attestation round-trip', () => {
    const dir = makeTempDir();
    const { publicKey, privateKey } = genPair();
    const stBuf = makeSafetensors({ __metadata__: { format: 'pt' }, 'weights.0': { dtype: 'F32', shape: [2, 2], data_offsets: [0, 16] } }, 16);
    const ggufBuf = makeGguf(3);
    fs.writeFileSync(path.join(dir, 'acme-embed-v1.safetensors'), stBuf);
    fs.writeFileSync(path.join(dir, 'model-shard-001.gguf'), ggufBuf);
    fs.writeFileSync(path.join(dir, 'model-manifest.dsse.json'), JSON.stringify(signManifestDsse({ 'acme-embed-v1.safetensors': sha(stBuf), 'model-shard-001.gguf': sha(ggufBuf) }, privateKey)), 'utf8');

    const report = verifyModelArtifacts(dir, { publicKeyPem: publicKey, privateKeyPem: privateKey });
    assert.equal(report.verdict, 'PASSED');
    assert.equal(report.exitCode, 0);
    assert.equal(report.manifestVerified, true);
    assert.equal(report.artifacts.length, 2);
    assert.deepEqual(report.findings, []);
    assert.match(renderMarkdown(report), /Model Artifact Verification: PASSED/);
    assert.equal(toSarif(report).version, '2.1.0');
    const verified = verifyModelVerificationEnvelope(report.dsse, publicKey);
    assert.equal(verified.verified, true);
    assert.equal(verified.predicateType, MODEL_VERIFY_PREDICATE_TYPE);
  });
});

describe('model-artifact-verifier: pickle opcode & benign controls', () => {
  it('blocks Pickle proto 2 GLOBAL os.system and proto 4 STACK_GLOBAL subprocess.Popen (including ZIP .pt)', () => {
    const dir = makeTempDir();
    const pkl2 = Buffer.concat([Buffer.from([0x80, 0x02]), Buffer.from('cos\nsystem\n.', 'ascii')]);
    const pkl4 = Buffer.concat([Buffer.from([0x80, 0x04, 0x8c, 10]), Buffer.from('subprocess'), Buffer.from([0x94, 0x8c, 5]), Buffer.from('Popen'), Buffer.from([0x94, 0x93, 0x2e])]);
    fs.writeFileSync(path.join(dir, 'local-classifier.pkl'), pkl2);
    fs.writeFileSync(path.join(dir, 'archive-weights.pt'), makeZipSingle('archive/data.pkl', pkl4));

    const report = verifyModelArtifacts(dir);
    assert.equal(report.verdict, 'BLOCKED');
    assert.equal(report.exitCode, 1);
    const hits = report.findings.filter((f) => f.ruleId === 'ai:unsafe-pickle-opcode');
    assert.equal(hits.length, 2);
    assert.equal(toSarif(report).runs[0].results.length, 2);
  });

  it('emits ADVISORY (0 blockers) for benign collections.OrderedDict pickle', () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, 'benign-meta.pkl'), Buffer.concat([Buffer.from([0x80, 0x02]), Buffer.from('ccollections\nOrderedDict\n)\x81.', 'latin1')]));
    const report = verifyModelArtifacts(dir);
    assert.equal(report.verdict, 'ADVISORY');
    assert.equal(report.exitCode, 0);
    assert.equal(report.findings.filter((f) => f.severity === 'BLOCKED').length, 0);
    assert.equal(report.findings.filter((f) => f.ruleId === 'ai:pickle-format-advisory').length, 1);
  });
});

describe('model-artifact-verifier: malformed headers, manifest tampering & honesty', () => {
  it('blocks truncated/overlapping safetensors headers and corrupted gguf magic/version', () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, 'overlap.safetensors'), makeSafetensors({ a: { dtype: 'F32', shape: [2], data_offsets: [0, 8] }, b: { dtype: 'F32', shape: [2], data_offsets: [4, 12] } }, 16));
    fs.writeFileSync(path.join(dir, 'truncated.safetensors'), makeSafetensors({ t: { dtype: 'F32', shape: [8], data_offsets: [0, 32] } }, 8));
    fs.writeFileSync(path.join(dir, 'bad-magic.gguf'), makeGguf(3, 'BAD!'));
    fs.writeFileSync(path.join(dir, 'bad-ver.gguf'), makeGguf(99, 'GGUF'));

    const report = verifyModelArtifacts(dir);
    assert.equal(report.verdict, 'BLOCKED');
    assert.equal(report.findings.filter((f) => f.ruleId === 'ai:malformed-safetensors-header').length, 2);
    assert.equal(report.findings.filter((f) => f.ruleId === 'ai:invalid-gguf-header').length, 2);
  });

  it('blocks tampered weight file and untrusted signature against signed manifest', () => {
    const dir = makeTempDir();
    const pairA = genPair();
    const pairB = genPair();
    const stBuf = makeSafetensors({ w: { dtype: 'F32', shape: [1], data_offsets: [0, 4] } }, 4);
    const stPath = path.join(dir, 'acme-embed-v1.safetensors');
    const manifestPath = path.join(dir, 'manifest.dsse.json');
    fs.writeFileSync(stPath, stBuf);
    fs.writeFileSync(manifestPath, JSON.stringify(signManifestDsse({ 'acme-embed-v1.safetensors': sha(stBuf) }, pairA.privateKey)), 'utf8');

    assert.equal(verifyModelArtifacts(dir, { manifestPath, publicKeyPem: pairB.publicKey }).verdict, 'BLOCKED');
    fs.writeFileSync(stPath, makeSafetensors({ w: { dtype: 'F32', shape: [1], data_offsets: [0, 4] } }, 8));
    const tampered = verifyModelArtifacts(dir, { manifestPath, publicKeyPem: pairA.publicKey });
    assert.equal(tampered.verdict, 'BLOCKED');
    assert.match(tampered.findings[0].message, /SHA-256 digest mismatch/);
  });

  it('returns NOT CHECKED (exit 2) for empty dir or symlinked artifact, and rejects tampered DSSE envelopes', () => {
    const emptyDir = makeTempDir();
    assert.equal(verifyModelArtifacts(emptyDir).verdict, 'NOT CHECKED');
    assert.equal(verifyModelArtifacts(emptyDir).exitCode, 2);

    const outside = makeTempDir('gt-out-');
    const realModel = path.join(outside, 'real.gguf');
    fs.writeFileSync(realModel, makeGguf(3));
    const linkDir = makeTempDir('gt-sym-');
    fs.symlinkSync(realModel, path.join(linkDir, 'link.gguf'));
    const symReport = verifyModelArtifacts(linkDir);
    assert.equal(symReport.verdict, 'NOT CHECKED');
    assert.equal(symReport.exitCode, 2);
    assert.ok(symReport.notChecked.some((nc) => nc.reason === 'symlink-refused'));

    const pair = genPair();
    const env = signModelVerificationReport(verifyModelArtifacts(outside), pair.privateKey);
    assert.equal(verifyModelVerificationEnvelope(env, pair.publicKey).verified, true);
    assert.equal(verifyModelVerificationEnvelope({ ...env, payload: Buffer.from('{"forged":true}', 'utf8').toString('base64') }, pair.publicKey).verified, false);
  });
});

describe('gatetest-model-verify CLI end-to-end', () => {
  it('supports --help, --dir, --sign-key, --out, --sarif, --verify, and exit codes 0 / 1 / 2', () => {
    const dir = makeTempDir('gt-cli-');
    const { publicKey, privateKey } = genPair();
    const privPath = path.join(dir, 'priv.pem');
    const pubPath = path.join(dir, 'pub.pem');
    const outPath = path.join(dir, 'report.json');
    const sarifPath = path.join(dir, 'report.sarif');
    const cleanDir = path.join(dir, 'clean');
    const badDir = path.join(dir, 'bad');
    const emptyDir = path.join(dir, 'empty');
    fs.writeFileSync(privPath, privateKey, 'utf8');
    fs.writeFileSync(pubPath, publicKey, 'utf8');
    fs.mkdirSync(cleanDir, { recursive: true });
    fs.mkdirSync(badDir, { recursive: true });
    fs.mkdirSync(emptyDir, { recursive: true });
    fs.writeFileSync(path.join(cleanDir, 'model-shard-001.gguf'), makeGguf(2));
    fs.writeFileSync(path.join(badDir, 'evil.pkl'), Buffer.from('cos\nsystem\n.', 'ascii'));

    assert.match(execFileSync(process.execPath, [CLI_PATH, '--help'], { encoding: 'utf8' }), /--sarif/);
    const passRun = spawnSync(process.execPath, [CLI_PATH, '--dir', cleanDir, '--sign-key', privPath, '--out', outPath, '--sarif', sarifPath, '--json'], { encoding: 'utf8' });
    assert.equal(passRun.status, 0, passRun.stderr);
    assert.equal(JSON.parse(fs.readFileSync(outPath, 'utf8')).verdict, 'PASSED');
    assert.equal(JSON.parse(fs.readFileSync(sarifPath, 'utf8')).version, '2.1.0');
    const verifyRun = spawnSync(process.execPath, [CLI_PATH, '--verify', outPath, '--pubkey', pubPath, '--json'], { encoding: 'utf8' });
    assert.equal(verifyRun.status, 0, verifyRun.stderr);
    assert.equal(JSON.parse(verifyRun.stdout).verified, true);
    assert.equal(spawnSync(process.execPath, [CLI_PATH, '--dir', badDir, '--json'], { encoding: 'utf8' }).status, 1);
    assert.equal(spawnSync(process.execPath, [CLI_PATH, '--dir', emptyDir, '--json'], { encoding: 'utf8' }).status, 2);
  });
});

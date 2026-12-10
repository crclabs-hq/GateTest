'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { generateAttestationKeypair } = require('../src/core/merge-attestation');
const { buildEvidenceBundle } = require('../src/core/evidence-bundle');
const { verifyEvidenceBundle } = require('../src/core/evidence-bundle-verify');

const FX = path.join(__dirname, 'fixtures', 'evidence-bundle');
const report = JSON.parse(fs.readFileSync(path.join(FX, 'report.json'), 'utf8'));
const keys = generateAttestationKeypair();

function build(extra = {}) {
  const outDir = path.join(makeTempDir('evb-'), 'bundle');
  const { manifest } = buildEvidenceBundle(report, { outDir, privateKeyPem: keys.privateKeyPem, projectRoot: path.join(FX, 'project'), ...extra });
  return { outDir, manifest };
}

test('bundle from fixture verifies offline with the public key only', () => {
  const { outDir, manifest } = build();
  const names = manifest.artifacts.map((a) => a.name);
  for (const n of ['sbom.cdx.json', 'aibom.cdx.json', 'coverage.json', 'compliance-map.json', 'attestation.dsse.json']) assert.ok(names.includes(n), n);
  const r = verifyEvidenceBundle(outDir, keys.publicKeyPem);
  assert.strictEqual(r.ok, true, r.reason);
});

test('control: tampering any artifact byte fails verification', () => {
  const { outDir } = build();
  const f = path.join(outDir, 'coverage.json');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('"modulesRun": 2', '"modulesRun": 9'));
  const r = verifyEvidenceBundle(outDir, keys.publicKeyPem);
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /SHA-256 mismatch/);
});

test('control: tampering the manifest fails verification', () => {
  const { outDir } = build();
  const f = path.join(outDir, 'manifest.json');
  const m = JSON.parse(fs.readFileSync(f, 'utf8'));
  m.artifacts[0].sha256 = 'f'.repeat(64);
  fs.writeFileSync(f, JSON.stringify(m, null, 2));
  assert.strictEqual(verifyEvidenceBundle(outDir, keys.publicKeyPem).ok, false);
});

test('control: wrong public key and missing key do not verify', () => {
  const { outDir } = build();
  assert.strictEqual(verifyEvidenceBundle(outDir, generateAttestationKeypair().publicKeyPem).ok, false);
  assert.strictEqual(verifyEvidenceBundle(outDir, '').status, 'not-checked');
});

test('control: an unlisted extra file is rejected', () => {
  const { outDir } = build();
  fs.writeFileSync(path.join(outDir, 'extra.txt'), 'x');
  assert.strictEqual(verifyEvidenceBundle(outDir, keys.publicKeyPem).ok, false);
});

test('missing inputs are NOT CHECKED with a reason, never omitted', () => {
  const outDir = path.join(makeTempDir('evb-'), 'bundle');
  const { manifest } = buildEvidenceBundle(report, { outDir, privateKeyPem: keys.privateKeyPem });
  for (const k of ['sbom', 'aibom', 'vex']) {
    assert.strictEqual(manifest.notChecked[k].status, 'NOT CHECKED');
    assert.ok(manifest.notChecked[k].reason.length > 0);
  }
  assert.strictEqual(verifyEvidenceBundle(outDir, keys.publicKeyPem).ok, true);
});

test('vex: missing advisories NOT CHECKED; supplied advisory yields a vex artifact', () => {
  assert.strictEqual(build().manifest.notChecked.vex.status, 'NOT CHECKED');
  const adv = [{ id: 'GHSA-x', packageName: 'left-pad', version: '1.3.0', ecosystem: 'npm', severity: 'low' }];
  const { outDir, manifest } = build({ advisories: adv });
  assert.ok(manifest.artifacts.some((a) => a.name === 'vex.cdx.json'));
  assert.strictEqual(manifest.notChecked.vex, undefined);
  assert.strictEqual(verifyEvidenceBundle(outDir, keys.publicKeyPem).ok, true);
});

test('CLI: build then verify round-trip exits 0; tampered exits 1', async () => {
  const { main } = require('../src/core/evidence-bundle-cli');
  const base = makeTempDir('evb-cli-');
  const out = path.join(base, 'b');
  const log = console.log; console.log = () => {};
  try {
    assert.strictEqual(await main(['--report', path.join(FX, 'report.json'), '--out', out, '--project', path.join(FX, 'project')]), 0);
    assert.strictEqual(await main(['verify', out, '--pubkey', `${out}.pub.pem`]), 0);
    fs.appendFileSync(path.join(out, 'sbom.cdx.json'), ' ');
    assert.strictEqual(await main(['verify', out, '--pubkey', `${out}.pub.pem`]), 1);
  } finally { console.log = log; }
});

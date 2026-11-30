'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');

const { generateAttestationKeypair } = require('../src/core/merge-attestation');
const {
  SBOM_VEX_DIFF_PREDICATE_TYPE,
  STRONG_COPYLEFT_IDS,
  diffCycloneDxBundles,
  diffCycloneDxFiles,
  verifySbomVexDiffEnvelope,
} = require('../src/core/sbom-vex-diff');

const CLI_PATH = path.resolve(__dirname, '..', 'bin', 'gatetest-sbom-diff.js');
const makeBom = ({ components = [], vulnerabilities = [] } = {}) => ({
  bomFormat: 'CycloneDX', specVersion: '1.6', version: 1, components, vulnerabilities,
});
const comp = (name, version, licenseId, eco = 'npm') => ({
  type: 'library', 'bom-ref': `pkg:${eco}/${name}@${version}`, name, version,
  purl: `pkg:${eco}/${name}@${version}`,
  licenses: licenseId ? [{ license: { id: licenseId } }] : [],
});
const writeJson = (dir, name, obj) => {
  const full = path.join(dir, name);
  fs.writeFileSync(full, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  return full;
};

describe('Deterministic CycloneDX 1.6 SBOM/AIBOM & VEX Release Diff Engine', () => {
  let tmp;
  beforeEach(() => { tmp = makeTempDir('gt-sbom-diff-'); });
  afterEach(() => { if (tmp) removeTempDir(tmp); tmp = null; });

  it('exports predicate type and strong copyleft catalog', () => {
    assert.strictEqual(SBOM_VEX_DIFF_PREDICATE_TYPE, 'https://gatetest.io/attestations/sbom-vex-diff/v1');
    assert.ok(Object.isFrozen(STRONG_COPYLEFT_IDS));
    for (const id of ['AGPL-3.0-only', 'GPL-3.0-only', 'SSPL-1.0', 'EUPL-1.2']) {
      assert.ok(STRONG_COPYLEFT_IDS.includes(id), `expected ${id}`);
    }
  });

  it('Positive clean upgrade control: MIT bump + resolved VEX advisory -> PASSED with verified Ed25519 DSSE', () => {
    const base = makeBom({
      components: [comp('safe-lib', '1.0.0', 'MIT')],
      vulnerabilities: [{ id: 'CVE-2026-1001', ratings: [{ severity: 'high' }], affects: [{ ref: 'pkg:npm/safe-lib@1.0.0' }], analysis: { state: 'exploitable' } }],
    });
    const head = makeBom({
      components: [comp('safe-lib', '1.2.0', 'MIT')],
      vulnerabilities: [{ id: 'CVE-2026-1001', ratings: [{ severity: 'high' }], affects: [{ ref: 'pkg:npm/safe-lib@1.2.0' }], analysis: { state: 'resolved' } }],
    });

    const kp = generateAttestationKeypair();
    const r1 = diffCycloneDxBundles(base, head, { privateKeyPem: kp.privateKeyPem, subject: 'acme/app' });
    const r2 = diffCycloneDxBundles(base, head, { privateKeyPem: kp.privateKeyPem, subject: 'acme/app' });

    assert.strictEqual(r1.verdict, 'PASSED');
    assert.strictEqual(r1.exitCode, 0);
    assert.strictEqual(r1.upgraded.length, 1);
    assert.strictEqual(r1.upgraded[0].fromVersion, '1.0.0');
    assert.strictEqual(r1.upgraded[0].toVersion, '1.2.0');
    assert.strictEqual(r1.resolvedVulnerabilities.length, 1);
    assert.strictEqual(r1.resolvedVulnerabilities[0].id, 'CVE-2026-1001');
    assert.strictEqual(r1.newActiveVulnerabilities.length, 0);
    assert.strictEqual(r1.newCopyleftRisks.length, 0);
    assert.match(r1.diffDigestSha256, /^[0-9a-f]{64}$/);
    assert.strictEqual(r1.diffDigestSha256, r2.diffDigestSha256);
    assert.ok(r1.markdownSummary.includes('PASSED') && r1.markdownSummary.includes(r1.diffDigestSha256));

    const verified = verifySbomVexDiffEnvelope(r1.dsse, kp.publicKeyPem);
    assert.strictEqual(verified.ok, true);
    assert.strictEqual(verified.verdict, 'PASSED');
    assert.strictEqual(verified.statement.predicateType, SBOM_VEX_DIFF_PREDICATE_TYPE);

    const tampered = { ...r1.dsse, payload: Buffer.from('{"tampered":true}', 'utf8').toString('base64') };
    assert.strictEqual(verifySbomVexDiffEnvelope(tampered, kp.publicKeyPem).ok, false);
  });

  it('Negative copyleft regression control: newly added AGPL-3.0-only -> BLOCKED, quiet when blockCopyleft=false', () => {
    const base = makeBom({ components: [comp('core-util', '2.0.0', 'Apache-2.0')] });
    const head = makeBom({ components: [comp('core-util', '2.0.0', 'Apache-2.0'), comp('viral-pdf', '3.1.0', 'AGPL-3.0-only')] });

    const blocked = diffCycloneDxBundles(base, head);
    assert.strictEqual(blocked.verdict, 'BLOCKED');
    assert.strictEqual(blocked.exitCode, 1);
    assert.strictEqual(blocked.newCopyleftRisks.length, 1);
    assert.strictEqual(blocked.newCopyleftRisks[0].name, 'viral-pdf');
    assert.deepStrictEqual(blocked.newCopyleftRisks[0].licenses, ['AGPL-3.0-only']);

    const allowed = diffCycloneDxBundles(base, head, { blockCopyleft: false });
    assert.strictEqual(allowed.verdict, 'PASSED');
    assert.strictEqual(allowed.exitCode, 0);
    assert.strictEqual(allowed.newCopyleftRisks.length, 1);
  });

  it('Negative VEX regression control: newly introduced exploitable/affected advisory -> BLOCKED', () => {
    const base = makeBom({ components: [comp('xmlkit', '1.4.0', 'BSD-3-Clause', 'pypi')], vulnerabilities: [] });
    const head = makeBom({
      components: [comp('xmlkit', '1.4.0', 'BSD-3-Clause', 'pypi')],
      vulnerabilities: [{ id: 'CVE-2026-9999', ratings: [{ severity: 'critical' }], affects: [{ ref: 'pkg:pypi/xmlkit@1.4.0' }], analysis: { state: 'exploitable' } }],
    });

    const res = diffCycloneDxBundles(base, head);
    assert.strictEqual(res.verdict, 'BLOCKED');
    assert.strictEqual(res.exitCode, 1);
    assert.strictEqual(res.newActiveVulnerabilities.length, 1);
    assert.strictEqual(res.newActiveVulnerabilities[0].id, 'CVE-2026-9999');
    assert.strictEqual(res.newActiveVulnerabilities[0].state, 'exploitable');
  });

  it('Advisory control: downgrade or newly unknown license produces ADVISORY with exitCode 0', () => {
    const base = makeBom({ components: [comp('codec', '2.1.0', 'MIT')] });
    const head = makeBom({ components: [comp('codec', '2.0.0', 'MIT'), comp('mystery-pkg', '0.1.0', '')] });

    const res = diffCycloneDxBundles(base, head);
    assert.strictEqual(res.verdict, 'ADVISORY');
    assert.strictEqual(res.exitCode, 0);
    assert.strictEqual(res.downgraded.length, 1);
    assert.strictEqual(res.newUnknownLicenses.length, 1);
  });

  it('Four-state honesty & adversarial controls: malformed JSON and symlinked files -> NOT CHECKED (exitCode 2)', () => {
    const malformed = diffCycloneDxBundles({ bomFormat: 'CycloneDX' }, makeBom());
    assert.strictEqual(malformed.verdict, 'NOT CHECKED');
    assert.strictEqual(malformed.exitCode, 2);
    assert.ok(malformed.notChecked.length >= 1);

    const realBase = writeJson(tmp, 'base.cdx.json', makeBom());
    const realHead = writeJson(tmp, 'head.cdx.json', makeBom());
    const symBase = path.join(tmp, 'sym-base.cdx.json');
    const symHead = path.join(tmp, 'sym-head.cdx.json');
    fs.symlinkSync(realBase, symBase);
    fs.symlinkSync(realHead, symHead);

    const rBaseSym = diffCycloneDxFiles(symBase, realHead);
    assert.strictEqual(rBaseSym.verdict, 'NOT CHECKED');
    assert.strictEqual(rBaseSym.exitCode, 2);
    assert.strictEqual(rBaseSym.notChecked[0].reason, 'symlink-refused');

    const rHeadSym = diffCycloneDxFiles(realBase, symHead);
    assert.strictEqual(rHeadSym.verdict, 'NOT CHECKED');
    assert.strictEqual(rHeadSym.exitCode, 2);
    assert.strictEqual(rHeadSym.notChecked[0].reason, 'symlink-refused');

    const badJsonPath = path.join(tmp, 'broken.cdx.json');
    fs.writeFileSync(badJsonPath, '{not-valid-json', 'utf8');
    const rBadJson = diffCycloneDxFiles(badJsonPath, realHead);
    assert.strictEqual(rBadJson.verdict, 'NOT CHECKED');
    assert.strictEqual(rBadJson.exitCode, 2);
  });

  it('End-to-end CLI: clean signed diff, copyleft block vs --allow-copyleft, and symlink --out refusal', () => {
    const baseFile = writeJson(tmp, 'base.cdx.json', makeBom({ components: [comp('alpha', '1.0.0', 'MIT')] }));
    const cleanHeadFile = writeJson(tmp, 'head-clean.cdx.json', makeBom({ components: [comp('alpha', '1.1.0', 'MIT')] }));
    const agplHeadFile = writeJson(tmp, 'head-agpl.cdx.json', makeBom({
      components: [comp('alpha', '1.1.0', 'MIT'), { ...comp('beta', '1.0.0', ''), licenses: [{ expression: 'AGPL-3.0-only' }] }],
    }));

    const kp = generateAttestationKeypair();
    const keyFile = path.join(tmp, 'sign.pem');
    const outFile = path.join(tmp, 'diff-out.json');
    fs.writeFileSync(keyFile, kp.privateKeyPem, 'utf8');

    const rClean = spawnSync(process.execPath, [CLI_PATH, '--base', baseFile, '--head', cleanHeadFile, '--sign-key', keyFile, '--out', outFile, '--json'], { encoding: 'utf8' });
    assert.strictEqual(rClean.status, 0, rClean.stderr);
    const parsedOut = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.strictEqual(parsedOut.verdict, 'PASSED');
    assert.strictEqual(verifySbomVexDiffEnvelope(parsedOut.dsse, kp.publicKeyPem).ok, true);

    const rBlock = spawnSync(process.execPath, [CLI_PATH, '--base', baseFile, '--head', agplHeadFile, '--json'], { encoding: 'utf8' });
    assert.strictEqual(rBlock.status, 1, rBlock.stderr);
    assert.strictEqual(JSON.parse(rBlock.stdout).verdict, 'BLOCKED');

    const rAllow = spawnSync(process.execPath, [CLI_PATH, '--base', baseFile, '--head', agplHeadFile, '--allow-copyleft', '--json'], { encoding: 'utf8' });
    assert.strictEqual(rAllow.status, 0, rAllow.stderr);
    assert.strictEqual(JSON.parse(rAllow.stdout).verdict, 'PASSED');

    const realTarget = path.join(tmp, 'target.json');
    const symOut = path.join(tmp, 'sym-out.json');
    fs.writeFileSync(realTarget, '{}', 'utf8');
    fs.symlinkSync(realTarget, symOut);
    const rSymOut = spawnSync(process.execPath, [CLI_PATH, '--base', baseFile, '--head', cleanHeadFile, '--out', symOut], { encoding: 'utf8' });
    assert.strictEqual(rSymOut.status, 2);
    assert.ok(rSymOut.stderr.includes('symlink-refused'));
  });
});

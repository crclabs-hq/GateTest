'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { generateAttestationKeypair } = require('../src/core/merge-attestation');
const { verifyDataRoom } = require('../src/core/dataroom-packager');
const { computeBurndown, severityCountsFromReport, buildPresaleExport, BURNDOWN_FILE } = require('../src/core/presale-audit');

const RESCANS = [
  { scannedAt: '2026-12-03T10:00:00Z', critical: 4, high: 9 },
  { scannedAt: '2026-12-05T10:00:00Z', critical: 1, high: 3 },
  { scannedAt: '2026-12-08T10:00:00Z', critical: 0, high: 0 },
];
const SBOM = { bomFormat: 'CycloneDX', specVersion: '1.6', components: [{ name: 'acorn', version: '8.14.0' }] };

describe('presale burn-down', () => {
  it('three rescans trend to zero (oldest first, whatever the input order)', () => {
    const b = computeBurndown([RESCANS[2], RESCANS[0], RESCANS[1]]);
    assert.equal(b.status, 'CHECKED');
    assert.deepEqual(b.rescans.map((r) => r.total), [13, 4, 0]);
    assert.deepEqual(b.rescans.map((r) => r.delta), [null, -9, -4]);
    assert.equal(b.trend, 'down');
    assert.equal(b.cleared, true);
  });
  it('control: a regression is reported as up and not cleared', () => {
    const b = computeBurndown([RESCANS[1], { scannedAt: '2026-12-09T00:00:00Z', critical: 2, high: 5 }]);
    assert.equal(b.trend, 'up');
    assert.equal(b.cleared, false);
  });
  it('a row with no severity counts is NOT CHECKED, never zero', () => {
    const b = computeBurndown([{ scannedAt: '2026-12-01T00:00:00Z' }, RESCANS[0]]);
    assert.equal(b.rescans[0].status, 'NOT CHECKED');
    assert.equal(b.rescans[0].critical, null);
    assert.equal(b.checkedCount, 1);
    assert.equal(b.trend, 'baseline');
    assert.equal(computeBurndown([{ scannedAt: '2026-12-01T00:00:00Z' }]).status, 'NOT CHECKED');
    assert.equal(computeBurndown([]).status, 'NOT CHECKED');
  });
  it('severityCountsFromReport tallies findings and refuses a report without them', () => {
    assert.deepEqual(severityCountsFromReport({ findings: [{ severity: 'critical' }, { severity: 'HIGH' }, { severity: 'low' }] }), { critical: 1, high: 1 });
    assert.deepEqual(severityCountsFromReport({}), { critical: null, high: null });
  });
});

describe('presale data-room export', () => {
  const keys = generateAttestationKeypair();
  const base = () => ({ report: { findings: [] }, sbom: SBOM, history: RESCANS, generatedAt: '2026-12-08T10:00:00.000Z',
    privateKeyPem: keys.privateKeyPem, publicKeyPem: keys.publicKeyPem });

  it('bundles report, SBOM and burn-down; the bundle verifies, signed', () => {
    const outDir = path.join(makeTempDir('gt-presale-out-'), 'room');
    const r = buildPresaleExport({ ...base(), outDir });
    assert.equal(r.ok, true, JSON.stringify(r.verification));
    assert.equal(r.verification.signature.verified, true);
    const burn = JSON.parse(fs.readFileSync(path.join(outDir, BURNDOWN_FILE), 'utf8'));
    assert.deepEqual(burn.rescans.map((x) => x.total), [13, 4, 0]);
    assert.ok(fs.existsSync(path.join(outDir, 'license-sbom.cdx.json')));
  });
  it('control: a tampered burn-down fails verification', () => {
    const outDir = path.join(makeTempDir('gt-presale-out-'), 'room');
    assert.equal(buildPresaleExport({ ...base(), outDir }).ok, true);
    fs.writeFileSync(path.join(outDir, BURNDOWN_FILE), '{"forged":true}\n');
    const v = verifyDataRoom(outDir, { publicKeyPem: keys.publicKeyPem });
    assert.equal(v.verdict, 'BLOCKED');
    assert.deepEqual(v.tamperedFiles, ['presale-burndown.json']);
  });
  it('control: no signing key is NOT CHECKED, nothing written', () => {
    const outDir = path.join(makeTempDir('gt-presale-out-'), 'room');
    const r = buildPresaleExport({ ...base(), privateKeyPem: undefined, outDir });
    assert.equal(r.verdict, 'NOT CHECKED');
    assert.equal(r.ok, false);
    assert.equal(fs.existsSync(outDir), false);
  });
});

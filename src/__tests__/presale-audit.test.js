'use strict';

const { describe, test, expect, beforeEach, afterEach, spyOn } = require('bun:test');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  BURNDOWN_FILE,
  computeBurndown,
  severityCountsFromReport,
  buildPresaleExport,
} = require('../core/presale-audit');

// Two source behaviours are deliberately not locked in here and are worth reviewing:
// 1. `cleared` comes from the last CHECKED rescan, so it can stay true when a newer rescan is NOT CHECKED.
// 2. `scannedAt: null` is parsed by `new Date(null)` as 1970-01-01 instead of being dropped.

const row = (day, critical, high) => ({ scannedAt: `2026-01-${day}T00:00:00.000Z`, critical, high });

describe('severityCountsFromReport', () => {
  test('returns unknown counts, not zero, when there is no usable report', () => {
    for (const input of [undefined, null, 'report', 7, {}, { findings: 'none' }]) {
      expect(severityCountsFromReport(input)).toEqual({ critical: null, high: null });
    }
  });

  test('prefers explicit summary counts over findings', () => {
    const report = { summary: { critical: 2, high: 5 }, findings: [{ severity: 'critical' }] };
    expect(severityCountsFromReport(report)).toEqual({ critical: 2, high: 5 });
  });

  test('accepts a counts object', () => {
    expect(severityCountsFromReport({ counts: { critical: 0, high: 3 } })).toEqual({ critical: 0, high: 3 });
  });

  test('tallies findings case-insensitively and ignores other severities', () => {
    const findings = [
      { severity: 'CRITICAL' },
      { severity: 'High' },
      { severity: 'high' },
      { severity: 'medium' },
      {},
      null,
    ];
    expect(severityCountsFromReport({ findings })).toEqual({ critical: 1, high: 2 });
  });

  test('falls back to findings when summary counts are partial or invalid', () => {
    const findings = [{ severity: 'critical' }];
    for (const summary of [{ critical: 4 }, { critical: -1, high: 0 }, { critical: 1.5, high: 0 }, { critical: '1', high: '0' }]) {
      expect(severityCountsFromReport({ summary, findings })).toEqual({ critical: 1, high: 0 });
    }
  });

  test('reports zero for an empty findings array', () => {
    expect(severityCountsFromReport({ findings: [] })).toEqual({ critical: 0, high: 0 });
  });
});

describe('computeBurndown', () => {
  test('is NOT CHECKED without any history', () => {
    for (const input of [undefined, null, [], {}]) {
      expect(computeBurndown(input)).toEqual({
        status: 'NOT CHECKED',
        rescans: [],
        checkedCount: 0,
        trend: 'not_checked',
        cleared: false,
        reason: 'no rescans in scan history',
      });
    }
  });

  test('orders rescans oldest first and computes totals and deltas', () => {
    const result = computeBurndown([row('03', 0, 1), row('01', 3, 4), row('02', 1, 2)]);

    expect(result.status).toBe('CHECKED');
    expect(result.rescans.map((r) => r.rescan)).toEqual([1, 2, 3]);
    expect(result.rescans.map((r) => r.total)).toEqual([7, 3, 1]);
    expect(result.rescans.map((r) => r.delta)).toEqual([null, -4, -2]);
    expect(result.checkedCount).toBe(3);
    expect(result.trend).toBe('down');
    expect(result.cleared).toBe(false);
  });

  test('accepts Date objects and normalises to ISO strings', () => {
    const result = computeBurndown([{ scannedAt: new Date('2026-02-01T12:00:00Z'), critical: 0, high: 0 }]);
    expect(result.rescans[0].scannedAt).toBe('2026-02-01T12:00:00.000Z');
  });

  test('drops rows with an unparseable date', () => {
    const result = computeBurndown([{ scannedAt: 'not a date', critical: 9, high: 9 }, row('01', 1, 0)]);
    expect(result.rescans).toHaveLength(1);
    expect(result.rescans[0].total).toBe(1);
  });

  test('never counts a rescan with missing counts as zero, and deltas skip over it', () => {
    const result = computeBurndown([row('01', 2, 2), row('02', undefined, 0), row('03', 1, 1)]);

    expect(result.rescans[1]).toMatchObject({
      status: 'NOT CHECKED',
      critical: null,
      high: 0,
      total: null,
      delta: null,
    });
    expect(result.rescans[2].delta).toBe(-2);
    expect(result.checkedCount).toBe(2);
  });

  test('is NOT CHECKED when no rescan carries counts', () => {
    const result = computeBurndown([{ scannedAt: '2026-01-01' }, { scannedAt: '2026-01-02', critical: -1, high: 0 }]);

    expect(result.status).toBe('NOT CHECKED');
    expect(result.rescans).toHaveLength(2);
    expect(result.checkedCount).toBe(0);
    expect(result.trend).toBe('not_checked');
    expect(result.cleared).toBe(false);
    expect(result.reason).toBe('stored scan history carries no critical/high counts');
  });

  test('classifies baseline, up and flat trends', () => {
    expect(computeBurndown([row('01', 1, 1)]).trend).toBe('baseline');
    expect(computeBurndown([row('01', 0, 1), row('02', 2, 1)]).trend).toBe('up');
    expect(computeBurndown([row('01', 1, 1), row('02', 0, 2)]).trend).toBe('flat');
  });

  test('is cleared only when the latest rescan has no critical and no high', () => {
    expect(computeBurndown([row('01', 1, 1), row('02', 0, 0)]).cleared).toBe(true);
    expect(computeBurndown([row('01', 0, 0), row('02', 0, 1)]).cleared).toBe(false);
  });

  test('does not mutate the input history', () => {
    const history = [row('02', 0, 0), row('01', 1, 1)];
    const copy = structuredClone(history);
    computeBurndown(history);
    expect(history).toEqual(copy);
  });
});

describe('buildPresaleExport', () => {
  const keys = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  let root;
  let input;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-presale-test-'));
    input = {
      report: { summary: { critical: 0, high: 0 }, findings: [] },
      sbom: { bomFormat: 'CycloneDX', specVersion: '1.5', components: [] },
      history: [row('01', 2, 3), row('02', 0, 0)],
      outDir: path.join(root, 'dataroom'),
      privateKeyPem: keys.privateKey,
      publicKeyPem: keys.publicKey,
      generatedAt: '2026-01-03T00:00:00.000Z',
    };
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const findFile = (dir, name) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const found = findFile(full, name);
        if (found) return found;
      } else if (entry.name === name) {
        return full;
      }
    }
    return null;
  };

  test('refuses when called with no arguments', () => {
    const result = buildPresaleExport();
    expect(result).toMatchObject({ ok: false, verdict: 'NOT CHECKED', reason: 'latest report is required' });
    expect(result.burndown.status).toBe('NOT CHECKED');
  });

  test.each([
    ['report', 'latest report is required'],
    ['sbom', 'SBOM is required'],
    ['privateKeyPem', 'signing key pair is required for a signed export'],
    ['publicKeyPem', 'signing key pair is required for a signed export'],
  ])('refuses without %s and writes nothing', (field, reason) => {
    const result = buildPresaleExport({ ...input, [field]: undefined });

    expect(result).toMatchObject({ ok: false, verdict: 'NOT CHECKED', reason });
    expect(result.burndown.cleared).toBe(true);
    expect(fs.existsSync(input.outDir)).toBe(false);
  });

  test('produces an intact signed bundle without upgrading the packager verdict', () => {
    const result = buildPresaleExport(input);

    expect(result.ok).toBe(true);
    expect(result.verdict).toBe(result.package.verdict);
    expect(result.verification.signature.verified).toBe(true);
    expect(result.verification.tamperedFiles).toEqual([]);
    expect(result.verification.missingFiles).toEqual([]);
    expect(result.verification.extraFiles).toEqual([]);
  });

  test('includes the versioned burn-down history in the bundle', () => {
    const result = buildPresaleExport(input);
    const file = findFile(result.package.outDir, BURNDOWN_FILE);

    expect(file).not.toBeNull();
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ schemaVersion: 1, ...result.burndown });
  });

  test('removes the temporary staging directory', () => {
    const original = fs.mkdtempSync;
    const created = [];
    const spy = spyOn(fs, 'mkdtempSync').mockImplementation((...args) => {
      const dir = original(...args);
      created.push(dir);
      return dir;
    });
    try {
      buildPresaleExport(input);
    } finally {
      spy.mockRestore();
    }
    const stages = created.filter((dir) => path.basename(dir).startsWith('gt-presale-'));

    expect(stages.length).toBeGreaterThan(0);
    for (const dir of stages) expect(fs.existsSync(dir)).toBe(false);
  });
});

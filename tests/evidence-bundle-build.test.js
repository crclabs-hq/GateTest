'use strict';

const { describe, test, expect, beforeEach, afterEach } = require('./helpers/bun-compat');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {
  buildEvidenceBundle,
  BUNDLE_PREDICATE_TYPE,
  MANIFEST_FILE,
  SIGNATURE_FILE,
  canonicalJson,
} = require('../src/core/evidence-bundle');
const dsse = require('../src/core/dsse-envelope');
const { getComplianceMapping } = require('../src/core/compliance-mappings');

const ISSUED_AT = '2026-01-15T12:00:00.000Z';

const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });

function sampleReport() {
  return {
    results: [
      { module: 'secrets', checks: [{ name: 'a', passed: false }, { name: 'b', passed: true }] },
      { module: 'syntax', checks: [{ name: 'c', passed: true }] },
    ],
  };
}

const readText = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');
const readJson = (dir, name) => JSON.parse(readText(dir, name));
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

/** DSSE v1 pre-authentication encoding. */
function pae(payloadType, payload) {
  return Buffer.concat([
    Buffer.from(`DSSEv1 ${Buffer.byteLength(payloadType)} ${payloadType} ${payload.length} `, 'utf8'),
    payload,
  ]);
}

let tmp;
let outDir;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-bundle-'));
  outDir = path.join(tmp, 'nested', 'bundle');
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function build(report = sampleReport(), extra = {}) {
  return buildEvidenceBundle(report, { outDir, privateKeyPem, issuedAt: ISSUED_AT, ...extra });
}

describe('exports', () => {
  test('exposes the bundle constants', () => {
    expect(BUNDLE_PREDICATE_TYPE).toBe('https://gatetest.io/attestation/evidence-bundle/v1');
    expect(MANIFEST_FILE).toBe('manifest.json');
    expect(SIGNATURE_FILE).toBe('manifest.dsse.json');
  });

  test('re-exports canonicalJson from the DSSE module', () => {
    expect(canonicalJson).toBe(dsse.canonicalJson);
  });
});

describe('buildEvidenceBundle input validation', () => {
  test('rejects a missing or non-object report', () => {
    for (const bad of [undefined, null, 'report', 42]) {
      expect(() => buildEvidenceBundle(bad, { outDir, privateKeyPem })).toThrow('report must be an object');
    }
    expect(fs.existsSync(outDir)).toBe(false);
  });

  test('requires outDir', () => {
    expect(() => buildEvidenceBundle(sampleReport(), { privateKeyPem })).toThrow('outDir is required');
    expect(() => buildEvidenceBundle(sampleReport())).toThrow('outDir is required');
  });

  test('requires a private key and writes nothing without one', () => {
    expect(() => buildEvidenceBundle(sampleReport(), { outDir })).toThrow('Ed25519 private key PEM is required');
    expect(fs.existsSync(outDir)).toBe(false);
  });

  test('writes nothing when the private key is malformed', () => {
    expect(() => build(sampleReport(), { privateKeyPem: 'not a key' })).toThrow();
    expect(fs.existsSync(outDir)).toBe(false);
  });
});

describe('bundle contents', () => {
  test('creates the output directory and returns the manifest written to disk', () => {
    const result = build();

    expect(result.outDir).toBe(outDir);
    expect(readJson(outDir, MANIFEST_FILE)).toEqual(result.manifest);
    expect(result.manifest.schema).toBe(BUNDLE_PREDICATE_TYPE);
    expect(result.manifest.issuedAt).toBe(ISSUED_AT);
    expect(fs.existsSync(path.join(outDir, SIGNATURE_FILE))).toBe(true);
  });

  test('records a matching SHA-256 and byte length for every artifact', () => {
    const { manifest } = build();

    expect(manifest.artifacts.map((a) => a.name)).toEqual([
      'coverage.json',
      'compliance-map.json',
      'attestation.dsse.json',
    ]);
    for (const artifact of manifest.artifacts) {
      const data = fs.readFileSync(path.join(outDir, artifact.name));
      expect(artifact.sha256).toBe(sha256(data));
      expect(artifact.bytes).toBe(data.length);
      expect(data.toString('utf8').endsWith('\n')).toBe(true);
    }
  });

  test('defaults issuedAt to the current time', () => {
    const before = Date.now();
    const { manifest } = buildEvidenceBundle(sampleReport(), { outDir, privateKeyPem });
    const after = Date.now();

    const issued = Date.parse(manifest.issuedAt);
    expect(issued).toBeGreaterThanOrEqual(before);
    expect(issued).toBeLessThanOrEqual(after);
  });
});

describe('coverage and compliance', () => {
  test('counts modules, checks and failures', () => {
    build();

    expect(readJson(outDir, 'coverage.json')).toEqual({
      modulesRun: 2,
      checksRun: 3,
      modules: [
        { module: 'secrets', checks: 2, failed: 1 },
        { module: 'syntax', checks: 1, failed: 0 },
      ],
    });
  });

  test('falls back to name, then unknown, for the module label', () => {
    build({ results: [{ name: 'lint', checks: [] }, { checks: [] }] });

    expect(readJson(outDir, 'coverage.json').modules.map((m) => m.module)).toEqual(['lint', 'unknown']);
  });

  test('maps only modules with failing checks, with sorted control lists', () => {
    build();
    const map = readJson(outDir, 'compliance-map.json');
    const expected = getComplianceMapping('secrets');

    expect(Object.keys(map.byModule)).toEqual(['secrets']);
    for (const key of ['owasp', 'cis', 'soc2']) {
      expect(map[key]).toEqual([...new Set(expected[key] || [])].sort());
    }
  });

  test('produces an empty mapping when nothing failed', () => {
    build({ results: [{ module: 'syntax', checks: [{ name: 'c', passed: true }] }] });

    expect(readJson(outDir, 'compliance-map.json')).toEqual({ owasp: [], cis: [], soc2: [], byModule: {} });
  });
});

describe('NOT CHECKED reporting', () => {
  test('records sbom, aibom and vex as NOT CHECKED without a project directory', () => {
    const { manifest } = build();
    const expected = { status: 'NOT CHECKED', reason: 'no --project directory supplied' };

    expect(manifest.notChecked).toEqual({ sbom: expected, aibom: expected, vex: expected });
  });

  test('records why VEX was skipped when no advisories are supplied', () => {
    const projectRoot = path.join(tmp, 'project');
    fs.mkdirSync(projectRoot);

    const { manifest } = build(sampleReport(), { projectRoot });

    expect(manifest.notChecked.vex).toEqual({
      status: 'NOT CHECKED',
      reason: 'no offline advisory input supplied (--advisories)',
    });
    expect(manifest.artifacts.map((a) => a.name)).not.toContain('vex.cdx.json');
  });

  test('never silently omits an optional artifact', () => {
    const projectRoot = path.join(tmp, 'project');
    fs.mkdirSync(projectRoot);

    const { manifest } = build(sampleReport(), { projectRoot, advisories: [] });
    const names = manifest.artifacts.map((a) => a.name);

    for (const key of ['sbom', 'aibom', 'vex']) {
      const included = names.includes(`${key}.cdx.json`);
      const skipped = Object.prototype.hasOwnProperty.call(manifest.notChecked, key);
      expect(included).toBe(!skipped);
      if (skipped) {
        expect(manifest.notChecked[key].status).toBe('NOT CHECKED');
        expect(manifest.notChecked[key].reason).toBeTruthy();
      }
    }
  });
});

describe('manifest signature', () => {
  test('is a valid Ed25519 DSSE v1 signature under the matching public key only', () => {
    build();
    const envelope = readJson(outDir, SIGNATURE_FILE);
    const payload = Buffer.from(envelope.payload, 'base64');
    const signature = Buffer.from(envelope.signatures[0].sig, 'base64');
    const message = pae(envelope.payloadType, payload);
    const other = crypto.generateKeyPairSync('ed25519').publicKey;

    expect(crypto.verify(null, message, publicKey, signature)).toBe(true);
    expect(crypto.verify(null, message, other, signature)).toBe(false);
  });

  test('binds the predicate type and every artifact digest', () => {
    const { manifest } = build();
    const envelope = readJson(outDir, SIGNATURE_FILE);
    const statement = JSON.parse(Buffer.from(envelope.payload, 'base64').toString('utf8'));

    expect(statement.predicateType).toBe(BUNDLE_PREDICATE_TYPE);
    expect(statement.subject).toEqual(
      manifest.artifacts.map((a) => ({ name: a.name, digest: { sha256: a.sha256 } })),
    );
  });
});

'use strict';

const { describe, test, expect, beforeEach, afterEach } = require('./helpers/bun-compat');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const dsse = require('../src/core/dsse-envelope');
const { BUNDLE_PREDICATE_TYPE, MANIFEST_FILE, SIGNATURE_FILE } = require('../src/core/evidence-bundle');

// These tests cover the verifier's own logic. DSSE signature verification is
// stubbed: the stub is swapped in only while the verifier is loaded, so the
// verifier captures it and other test files still see the real function.
let sigCalls = [];
let sigImpl;
const realVerify = dsse.verifyDsseStatement;
const verifierPath = require.resolve('../src/core/evidence-bundle-verify');

delete require.cache[verifierPath];
dsse.verifyDsseStatement = (...args) => {
  sigCalls.push(args);
  return sigImpl(...args);
};
let verifyEvidenceBundle;
try {
  ({ verifyEvidenceBundle } = require(verifierPath));
} finally {
  dsse.verifyDsseStatement = realVerify;
  delete require.cache[verifierPath];
}

const KEY = 'test-public-key-pem';
const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');

let dir;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-verify-'));
  sigCalls = [];
  sigImpl = (envelope) => ({ ok: true, predicate: envelope.signed, keyId: 'key-1' });
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const write = (name, data) => fs.writeFileSync(path.join(dir, name), data);

function writeBundle({ files = { 'a.txt': 'alpha', 'b.json': '{"b":1}' }, manifest, signed } = {}) {
  for (const [name, data] of Object.entries(files)) write(name, data);
  const m = manifest || {
    artifacts: Object.entries(files).map(([name, data]) => ({ name, sha256: sha(data) })),
  };
  write(MANIFEST_FILE, JSON.stringify(m));
  write(SIGNATURE_FILE, JSON.stringify({ signed: signed === undefined ? m : signed }));
  return m;
}

const expectInvalid = (result, reason) => {
  expect(result.ok).toBe(false);
  expect(result.status).toBe('invalid');
  expect(result.reason).toMatch(reason);
};

describe('verifyEvidenceBundle: success', () => {
  test('verifies an intact bundle and reports the key id', () => {
    writeBundle();
    expect(verifyEvidenceBundle(dir, KEY)).toEqual({
      ok: true,
      status: 'verified',
      reason: '2 artifacts verified, 0 NOT CHECKED',
      notChecked: {},
      keyId: 'key-1',
    });
  });

  test('passes the envelope, key and predicate type to signature verification', () => {
    const m = writeBundle();
    verifyEvidenceBundle(dir, KEY);
    expect(sigCalls).toEqual([[{ signed: m }, KEY, { predicateType: BUNDLE_PREDICATE_TYPE }]]);
  });

  test('surfaces NOT CHECKED entries from the manifest', () => {
    const notChecked = { sbom: 'not generated', scan: 'scanner unavailable' };
    write('a.txt', 'alpha');
    writeBundle({ files: { 'a.txt': 'alpha' }, manifest: { artifacts: [{ name: 'a.txt', sha256: sha('alpha') }], notChecked } });
    const result = verifyEvidenceBundle(dir, KEY);
    expect(result.ok).toBe(true);
    expect(result.notChecked).toEqual(notChecked);
    expect(result.reason).toBe('1 artifacts verified, 2 NOT CHECKED');
  });
});

describe('verifyEvidenceBundle: key and signature handling', () => {
  test.each([undefined, null, ''])('returns not-checked without a public key (%p)', (key) => {
    writeBundle();
    expect(verifyEvidenceBundle(dir, key)).toEqual({ ok: false, status: 'not-checked', reason: 'no public key supplied' });
    expect(sigCalls).toHaveLength(0);
  });

  test('keeps a not-checked signature status', () => {
    writeBundle();
    sigImpl = () => ({ ok: false, status: 'not-checked', reason: 'unsupported' });
    expect(verifyEvidenceBundle(dir, KEY)).toEqual({ ok: false, status: 'not-checked', reason: 'manifest signature: unsupported' });
  });

  test('maps any other signature failure to invalid', () => {
    writeBundle();
    sigImpl = () => ({ ok: false, status: 'failed', reason: 'bad signature' });
    expectInvalid(verifyEvidenceBundle(dir, KEY), 'manifest signature: bad signature');
  });

  test('rejects a manifest that differs from the signed one', () => {
    writeBundle({ signed: { artifacts: [{ name: 'a.txt', sha256: sha('other') }] } });
    expectInvalid(verifyEvidenceBundle(dir, KEY), 'does not match the signed manifest');
  });
});

describe('verifyEvidenceBundle: tampering and malformed input', () => {
  test('reports a missing manifest', () => {
    writeBundle();
    fs.rmSync(path.join(dir, MANIFEST_FILE));
    expectInvalid(verifyEvidenceBundle(dir, KEY), `cannot read ${MANIFEST_FILE}: ENOENT`);
  });

  test('reports a missing signature file', () => {
    writeBundle();
    fs.rmSync(path.join(dir, SIGNATURE_FILE));
    expectInvalid(verifyEvidenceBundle(dir, KEY), `cannot read ${SIGNATURE_FILE}: ENOENT`);
  });

  test.each([MANIFEST_FILE, SIGNATURE_FILE])('reports unparseable JSON in %s', (file) => {
    writeBundle();
    write(file, '{not json');
    expectInvalid(verifyEvidenceBundle(dir, KEY), `cannot read ${file}`);
  });

  test.each([{}, { artifacts: [] }, { artifacts: 'a.txt' }])('rejects a manifest without artifacts: %p', (manifest) => {
    writeBundle({ files: {}, manifest });
    expectInvalid(verifyEvidenceBundle(dir, KEY), 'lists no artifacts');
  });

  test.each([null, {}, { name: 5 }, { name: '../outside.txt' }, { name: 'sub/a.txt' }, { name: '/etc/hosts' }])(
    'rejects an artifact entry that is not a plain file name: %p',
    (entry) => {
      writeBundle({ files: {}, manifest: { artifacts: [entry] } });
      expectInvalid(verifyEvidenceBundle(dir, KEY), 'not a plain file name');
    },
  );

  test('rejects ".." as an artifact name', () => {
    writeBundle({ files: {}, manifest: { artifacts: [{ name: '..', sha256: sha('') }] } });
    expectInvalid(verifyEvidenceBundle(dir, KEY), 'artifact .. unreadable');
  });

  test('rejects a deleted artifact', () => {
    writeBundle();
    fs.rmSync(path.join(dir, 'a.txt'));
    expectInvalid(verifyEvidenceBundle(dir, KEY), 'artifact a.txt unreadable: ENOENT');
  });

  test('rejects a modified artifact', () => {
    writeBundle();
    write('b.json', '{"b":2}');
    expectInvalid(verifyEvidenceBundle(dir, KEY), 'artifact b.json SHA-256 mismatch');
  });

  test('rejects unlisted files and names each of them', () => {
    writeBundle();
    write('extra.txt', 'x');
    write('.hidden', 'y');
    const result = verifyEvidenceBundle(dir, KEY);
    expectInvalid(result, 'unlisted file(s) in bundle');
    expect(result.reason).toContain('extra.txt');
    expect(result.reason).toContain('.hidden');
  });

  test('rejects an unlisted subdirectory', () => {
    writeBundle();
    fs.mkdirSync(path.join(dir, 'nested'));
    expectInvalid(verifyEvidenceBundle(dir, KEY), 'nested');
  });
});

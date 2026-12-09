'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dsse = require('../src/core/dsse-envelope');
const drBackup = require('../src/core/dr-backup-verifier');
const vault = require('../src/core/evidence-vault-archiver');
const gqlAudit = require('../src/core/graphql-security-auditor');
const hostAudit = require('../src/core/systemd-cron-auditor');

const ROOT = path.resolve(__dirname, '..');
const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const UNIFIED_MODULES = Object.freeze([
  'src/core/dr-backup-verifier.js',
  'src/core/evidence-vault-archiver.js',
  'src/core/graphql-security-auditor.js',
  'src/core/systemd-cron-auditor.js',
]);

function walkJsFiles(dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkJsFiles(full));
    else if (ent.isFile() && ent.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function makeNonCanonicalSig(sig) {
  assert.equal(sig.length, 88);
  assert.equal(sig.endsWith('=='), true);
  const idx = B64_ALPHABET.indexOf(sig[85]);
  assert.ok(idx >= 0);
  const mutated = `${sig.slice(0, 85)}${B64_ALPHABET[idx ^ 1]}==`;
  assert.notEqual(mutated, sig);
  assert.equal(Buffer.from(mutated, 'base64').equals(Buffer.from(sig, 'base64')), true);
  return mutated;
}

function genEd25519() {
  return crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

describe('[GT-S.0] Unify final 4 arrow-function decodeStrictBase64 stragglers onto src/core/dsse-envelope.js', () => {
  it('anti-accretion: 0 const/let/var decodeStrictBase64 or safeHexEqual remain across src/core and src/modules', () => {
    const offenders = [];
    for (const relRoot of ['src/core', 'src/modules']) {
      for (const full of walkJsFiles(path.join(ROOT, relRoot))) {
        const rel = path.relative(ROOT, full).replace(/\\/g, '/');
        if (rel === 'src/core/dsse-envelope.js') continue;
        const src = fs.readFileSync(full, 'utf8');
        if (/\b(?:const|let|var)\s+decodeStrictBase64\s*=/.test(src)) offenders.push(`${rel}:decodeStrictBase64`);
        if (/\b(?:const|let|var)\s+safeHexEqual\s*=/.test(src)) offenders.push(`${rel}:safeHexEqual`);
      }
    }
    assert.deepEqual(offenders, [], `Found forbidden local const/let/var helpers: ${offenders.join(', ')}`);

    const forbiddenLocal = [
      /\bSTRICT_B64_RE\b/,
      /\b(?:function|const|let|var)\s+decodeStrictBase64\b/,
      /\b(?:function|const|let|var)\s+sha256Hex\b/,
    ];
    for (const rel of UNIFIED_MODULES) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /require\(['"]\.\/dsse-envelope['"]\)/, `${rel} must import ./dsse-envelope`);
      assert.match(src, /\bdecodeStrictBase64\b/, `${rel} must use canonical decodeStrictBase64`);
      assert.match(src, /\bsha256Hex\b/, `${rel} must use canonical sha256Hex`);
      for (const re of forbiddenLocal) {
        assert.equal(re.test(src), false, `${rel} must not define local ${re}`);
      }
    }
  });

  it('canonical decodeStrictBase64 edge-case parity: empty, non-string, whitespace, non-canonical bits, bad padding, valid', () => {
    for (const bad of ['', null, undefined, 123, {}, [], ' YWJj', 'YWJj ', 'YWJj\n', 'YW Jj', 'AB==', 'YWJ', 'A===', 'A=A=', '====', 'YWJ-']) {
      assert.equal(dsse.decodeStrictBase64(bad), null, `decodeStrictBase64(${JSON.stringify(bad)}) must return null`);
    }
    assert.deepEqual(dsse.decodeStrictBase64('YWJj'), Buffer.from('abc'));
    assert.deepEqual(dsse.decodeStrictBase64('YQ=='), Buffer.from('a'));
    assert.deepEqual(dsse.decodeStrictBase64('YWI='), Buffer.from('ab'));
  });

  it('control-pair parity across all 4 modules: valid passes; tampered, non-canonical, whitespace, bad-padding, empty, non-string reject', () => {
    const kp1 = genEd25519();
    const kp2 = genEd25519();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s0-b64-arrows-'));
    try {
      const drRep = { schemaVersion: '1.0.0', predicateType: drBackup.DR_BACKUP_PREDICATE_TYPE, evaluatedAt: '2026-12-08T00:00:00Z', target: 'dr', verdict: 'PASSED', reason: 'ok', digest: 'a'.repeat(64), artifacts: [], findings: [], notChecked: [] };
      const gqlRep = { schemaVersion: '1.0.0', predicateType: gqlAudit.GRAPHQL_AUDIT_PREDICATE_TYPE, generatedAt: '2026-12-08T00:00:00Z', target: 'gql', verdict: 'PASSED', reason: 'ok', digest: 'b'.repeat(64), files: [], findings: [], notChecked: [] };
      const hostRep = { schemaVersion: '1.0.0', predicateType: hostAudit.HOST_HARDENING_PREDICATE_TYPE, generatedAt: '2026-12-08T00:00:00Z', target: 'host', verdict: 'PASSED', reason: 'ok', files: [], findings: [], notChecked: [] };

      const directCases = [
        { name: 'dr-backup-verifier', env: drBackup.signDrVerificationReport(drRep, kp1.privateKey), verify: (e, k) => drBackup.verifyDrVerificationEnvelope(e, k) },
        { name: 'graphql-security-auditor', env: gqlAudit.signGraphqlAuditReport(gqlRep, kp1.privateKey), verify: (e, k) => gqlAudit.verifyGraphqlAuditEnvelope(e, k) },
        { name: 'systemd-cron-auditor', env: hostAudit.signHostAuditReport(hostRep, kp1.privateKey), verify: (e, k) => hostAudit.verifyHostAuditEnvelope(e, k) },
      ];

      for (const c of directCases) {
        const sig = c.env.signatures[0].sig;
        const kid = c.env.signatures[0].keyid;
        assert.equal(c.verify(c.env, kp1.publicKey).ok, true, `${c.name}: valid envelope passes`);
        assert.equal(c.verify(c.env, kp2.publicKey).ok, false, `${c.name}: wrong key rejected`);

        const tamperedSig = Buffer.from(sig, 'base64');
        tamperedSig[0] ^= 0xff;
        const badEnvelopes = [
          ['tampered payload', { ...c.env, payload: Buffer.from('{"tampered":true}').toString('base64') }],
          ['tampered sig', { ...c.env, signatures: [{ keyid: kid, sig: tamperedSig.toString('base64') }] }],
          ['non-canonical trailing-bits sig', { ...c.env, signatures: [{ keyid: kid, sig: makeNonCanonicalSig(sig) }] }],
          ['whitespace-padded payload', { ...c.env, payload: ` ${c.env.payload}\n` }],
          ['whitespace-padded sig', { ...c.env, signatures: [{ keyid: kid, sig: ` ${sig}\n` }] }],
          ['unpadded sig', { ...c.env, signatures: [{ keyid: kid, sig: sig.slice(0, -2) }] }],
          ['empty payload', { ...c.env, payload: '' }],
          ['empty sig', { ...c.env, signatures: [{ keyid: kid, sig: '' }] }],
          ['non-string payload', { ...c.env, payload: 12345 }],
          ['non-string sig', { ...c.env, signatures: [{ keyid: kid, sig: null }] }],
        ];
        for (const [label, badEnv] of badEnvelopes) {
          assert.equal(c.verify(badEnv, kp1.publicKey).ok, false, `${c.name}: ${label} must be rejected`);
        }
      }

      // Module 4: evidence-vault-archiver (seal + verifyEvidenceVault with DSSE mutations on disk)
      const inDir = path.join(tmp, 'vault-in');
      const outDir = path.join(tmp, 'vault-out');
      fs.mkdirSync(inDir, { recursive: true });
      fs.writeFileSync(path.join(inDir, 'report.json'), '{"verdict":"PASSED"}\n');
      const sealed = vault.sealEvidenceVault({ inDir, outDir, org: 'ParityOrg', signKeyPem: kp1.privateKey, now: '2026-12-08T00:00:00Z' });
      assert.equal(sealed.verdict, 'PASSED');
      assert.equal(vault.verifyEvidenceVault({ vaultDir: outDir, verifyPubPem: kp1.publicKey, requireSignature: true }).verdict, 'PASSED');
      assert.equal(vault.verifyEvidenceVault({ vaultDir: outDir, verifyPubPem: kp2.publicKey, requireSignature: true }).verdict, 'BLOCKED');

      const dssePath = path.join(outDir, vault.DSSE_FILE);
      const origEnv = JSON.parse(fs.readFileSync(dssePath, 'utf8'));
      const origSig = origEnv.signatures[0].sig;
      const origKid = origEnv.signatures[0].keyid;
      const vaultTamperedSig = Buffer.from(origSig, 'base64');
      vaultTamperedSig[0] ^= 0xff;
      const vaultBadEnvelopes = [
        ['tampered payload', { ...origEnv, payload: Buffer.from('{"tampered":true}').toString('base64') }],
        ['tampered sig', { ...origEnv, signatures: [{ keyid: origKid, sig: vaultTamperedSig.toString('base64') }] }],
        ['non-canonical trailing-bits sig', { ...origEnv, signatures: [{ keyid: origKid, sig: makeNonCanonicalSig(origSig) }] }],
        ['whitespace-padded payload', { ...origEnv, payload: ` ${origEnv.payload}\n` }],
        ['whitespace-padded sig', { ...origEnv, signatures: [{ keyid: origKid, sig: ` ${origSig}\n` }] }],
        ['unpadded sig', { ...origEnv, signatures: [{ keyid: origKid, sig: origSig.slice(0, -2) }] }],
        ['empty payload', { ...origEnv, payload: '' }],
        ['empty sig', { ...origEnv, signatures: [{ keyid: origKid, sig: '' }] }],
        ['non-string payload', { ...origEnv, payload: { bad: true } }],
        ['non-string sig', { ...origEnv, signatures: [{ keyid: origKid, sig: 42 }] }],
      ];
      for (const [label, badEnv] of vaultBadEnvelopes) {
        fs.writeFileSync(dssePath, `${JSON.stringify(badEnv, null, 2)}\n`);
        const res = vault.verifyEvidenceVault({ vaultDir: outDir, verifyPubPem: kp1.publicKey, requireSignature: true });
        assert.equal(res.verdict, 'BLOCKED', `evidence-vault-archiver: ${label} must return BLOCKED`);
        assert.equal(res.signature.verified, false, `evidence-vault-archiver: ${label} must not verify`);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

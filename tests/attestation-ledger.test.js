'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const {
  canonicalJson,
  initLedger,
  appendAttestation,
  recordKeyRotation,
  recordKeyRevocation,
  verifyLedger,
  buildConsistencyProof,
  verifyConsistencyProof,
} = require('../src/core/attestation-ledger');

const DSSE_PAYLOAD_TYPE = 'application/vnd.in-toto+json';

function makeEd25519Keypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { publicKeyPem: publicKey, privateKeyPem: privateKey };
}

function makeSignedDsseEnvelope({ commitSha, repo, verdict = 'PASSED', keyid, privateKeyPem }) {
  const statement = {
    _type: 'https://in-toto.io/Statement/v1',
    subject: [{ name: repo, digest: { gitCommit: commitSha } }],
    predicateType: 'https://gatetest.io/attestation/merge-verdict/v1',
    predicate: { verdict, commitSha, repo },
  };
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  const ptBuf = Buffer.from(DSSE_PAYLOAD_TYPE, 'utf8');
  const pae = Buffer.concat([
    Buffer.from(`DSSEv1 ${ptBuf.length} `, 'ascii'),
    ptBuf,
    Buffer.from(` ${payloadBuf.length} `, 'ascii'),
    payloadBuf,
  ]);
  const sig = crypto.sign(null, pae, crypto.createPrivateKey(privateKeyPem)).toString('base64');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig }] };
}

function setupLedgerPath(t, prefix = 'gt-attest-ledger-') {
  const dir = makeTempDir(prefix);
  t.after(() => removeTempDir(dir));
  return { dir, ledgerPath: path.join(dir, 'ledger.ndjson') };
}

function appendSigned(ledgerPath, { sha, repo, signerKeyId, signerPriv, opPriv, timestamp }) {
  const dsseEnvelope = makeSignedDsseEnvelope({ commitSha: sha, repo, keyid: signerKeyId, privateKeyPem: signerPriv });
  return appendAttestation(ledgerPath, {
    dsseEnvelope,
    commitSha: sha,
    repo,
    signerKeyId,
    timestamp,
    operatorPrivateKeyPem: opPriv,
  });
}

describe('attestation-ledger: canonicalJson', () => {
  it('serializes objects identically regardless of key insertion order', () => {
    const a = { z: 1, a: { d: true, c: [3, 2, 1] }, b: 'hello' };
    const b = { b: 'hello', a: { c: [3, 2, 1], d: true }, z: 1 };
    assert.equal(canonicalJson(a), canonicalJson(b));
    assert.equal(canonicalJson({ x: 1, y: undefined }), '{"x":1}');
  });
});

describe('attestation-ledger: init, append, and offline verification', () => {
  it('initializes genesis, appends DSSE attestations, refuses overwrite, and verifies cleanly', (t) => {
    const { ledgerPath } = setupLedgerPath(t);
    const op = makeEd25519Keypair();

    const gen = initLedger(ledgerPath, {
      operatorKeyId: 'op-2026-01',
      operatorPublicKeyPem: op.publicKeyPem,
      operatorPrivateKeyPem: op.privateKeyPem,
      timestamp: '2026-01-01T00:00:00.000Z',
    });
    assert.equal(gen.seq, 0);
    assert.equal(gen.prevHash, 'GENESIS');

    assert.throws(
      () => initLedger(ledgerPath, { operatorKeyId: 'op-2026-01', operatorPublicKeyPem: op.publicKeyPem }),
      /overwrite|exists|symlink/i
    );

    const r1 = appendSigned(ledgerPath, {
      sha: '1'.repeat(40), repo: 'acme/core-api', signerKeyId: 'op-2026-01',
      signerPriv: op.privateKeyPem, opPriv: op.privateKeyPem, timestamp: '2026-01-02T00:00:00.000Z',
    });
    assert.equal(r1.seq, 1);
    assert.equal(r1.prevHash, gen.entryHash);

    const r2 = appendSigned(ledgerPath, {
      sha: '2'.repeat(40), repo: 'acme/core-api', signerKeyId: 'op-2026-01',
      signerPriv: op.privateKeyPem, opPriv: op.privateKeyPem, timestamp: '2026-01-03T00:00:00.000Z',
    });
    assert.equal(r2.seq, 2);
    assert.equal(r2.prevHash, r1.entryHash);

    const verified = verifyLedger(ledgerPath, { operatorPublicKeyPem: op.publicKeyPem });
    assert.equal(verified.ok, true);
    assert.equal(verified.entriesVerified, 3);
    assert.equal(verified.headSeq, 2);
    assert.equal(verified.headHash, r2.entryHash);
    assert.deepEqual(verified.activeKeys, ['op-2026-01']);
    assert.deepEqual(verified.revokedKeys, []);
    assert.deepEqual(verified.errors, []);
  });
});

describe('attestation-ledger: key rotation and revocation lifecycle', () => {
  it('keeps pre-revocation historical attestations valid and rejects post-revocation signing', (t) => {
    const { ledgerPath } = setupLedgerPath(t);
    const k1 = makeEd25519Keypair();
    const k2 = makeEd25519Keypair();

    initLedger(ledgerPath, {
      operatorKeyId: 'ci-key-v1',
      operatorPublicKeyPem: k1.publicKeyPem,
      operatorPrivateKeyPem: k1.privateKeyPem,
      timestamp: '2026-02-01T00:00:00.000Z',
    });

    appendSigned(ledgerPath, {
      sha: 'a'.repeat(40), repo: 'acme/payments', signerKeyId: 'ci-key-v1',
      signerPriv: k1.privateKeyPem, opPriv: k1.privateKeyPem, timestamp: '2026-02-05T12:00:00.000Z',
    });

    recordKeyRotation(ledgerPath, {
      oldKeyId: 'ci-key-v1',
      newKeyId: 'ci-key-v2',
      newPublicKeyPem: k2.publicKeyPem,
      effectiveAt: '2026-02-10T00:00:00.000Z',
      operatorPrivateKeyPem: k1.privateKeyPem,
    });

    recordKeyRevocation(ledgerPath, {
      revokedKeyId: 'ci-key-v1',
      reason: 'scheduled-rotation-retire',
      revokedAt: '2026-02-10T00:00:00.000Z',
      operatorPrivateKeyPem: k2.privateKeyPem,
    });

    assert.throws(
      () => appendSigned(ledgerPath, {
        sha: 'b'.repeat(40), repo: 'acme/payments', signerKeyId: 'ci-key-v1',
        signerPriv: k1.privateKeyPem, opPriv: k2.privateKeyPem, timestamp: '2026-02-10T00:00:00.000Z',
      }),
      /revoked/i
    );

    appendSigned(ledgerPath, {
      sha: 'c'.repeat(40), repo: 'acme/payments', signerKeyId: 'ci-key-v2',
      signerPriv: k2.privateKeyPem, opPriv: k2.privateKeyPem, timestamp: '2026-02-11T00:00:00.000Z',
    });

    const verified = verifyLedger(ledgerPath, { operatorPublicKeyPem: k1.publicKeyPem });
    assert.equal(verified.ok, true, `unexpected errors: ${verified.errors.join('; ')}`);
    assert.equal(verified.entriesVerified, 5);
    assert.deepEqual(verified.activeKeys, ['ci-key-v2']);
    assert.deepEqual(verified.revokedKeys, ['ci-key-v1']);
  });
});

describe('attestation-ledger: tamper detection suite', () => {
  function buildSampleLedger(t) {
    const { ledgerPath } = setupLedgerPath(t);
    const op = makeEd25519Keypair();
    initLedger(ledgerPath, {
      operatorKeyId: 'op-main',
      operatorPublicKeyPem: op.publicKeyPem,
      operatorPrivateKeyPem: op.privateKeyPem,
      timestamp: '2026-03-01T00:00:00.000Z',
    });
    for (let i = 1; i <= 3; i += 1) {
      appendSigned(ledgerPath, {
        sha: String(i).repeat(40), repo: 'acme/web', signerKeyId: 'op-main',
        signerPriv: op.privateKeyPem, opPriv: op.privateKeyPem, timestamp: `2026-03-0${i + 1}T00:00:00.000Z`,
      });
    }
    return { ledgerPath, op };
  }

  it('detects 1-byte payload mutation', (t) => {
    const { ledgerPath, op } = buildSampleLedger(t);
    const lines = fs.readFileSync(ledgerPath, 'utf8').trim().split('\n');
    const entry = JSON.parse(lines[2]);
    entry.payload.repo = 'acme/wec';
    lines[2] = JSON.stringify(entry);
    fs.writeFileSync(ledgerPath, `${lines.join('\n')}\n`);

    const res = verifyLedger(ledgerPath, { operatorPublicKeyPem: op.publicKeyPem });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => /payloadHash|entryHash/i.test(e)));
  });

  it('detects deleted middle entry', (t) => {
    const { ledgerPath, op } = buildSampleLedger(t);
    const lines = fs.readFileSync(ledgerPath, 'utf8').trim().split('\n');
    lines.splice(2, 1);
    fs.writeFileSync(ledgerPath, `${lines.join('\n')}\n`);

    const res = verifyLedger(ledgerPath, { operatorPublicKeyPem: op.publicKeyPem });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => /expected seq|prevHash/i.test(e)));
  });

  it('detects reordered entries', (t) => {
    const { ledgerPath, op } = buildSampleLedger(t);
    const lines = fs.readFileSync(ledgerPath, 'utf8').trim().split('\n');
    [lines[1], lines[2]] = [lines[2], lines[1]];
    fs.writeFileSync(ledgerPath, `${lines.join('\n')}\n`);

    const res = verifyLedger(ledgerPath, { operatorPublicKeyPem: op.publicKeyPem });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => /expected seq/i.test(e)));
    assert.ok(res.errors.some((e) => /prevHash/i.test(e)));
  });

  it('detects forged logSignature', (t) => {
    const { ledgerPath, op } = buildSampleLedger(t);
    const attacker = makeEd25519Keypair();
    const lines = fs.readFileSync(ledgerPath, 'utf8').trim().split('\n');
    const entry = JSON.parse(lines[1]);
    entry.logSignature = crypto.sign(null, Buffer.from(entry.entryHash, 'utf8'), crypto.createPrivateKey(attacker.privateKeyPem)).toString('base64');
    lines[1] = JSON.stringify(entry);
    fs.writeFileSync(ledgerPath, `${lines.join('\n')}\n`);

    const res = verifyLedger(ledgerPath, { operatorPublicKeyPem: op.publicKeyPem });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => /logSignature/i.test(e)));
  });

  it('detects directly injected post-revocation attestation entry', (t) => {
    const { ledgerPath, op } = buildSampleLedger(t);
    recordKeyRevocation(ledgerPath, {
      revokedKeyId: 'op-main',
      reason: 'key-compromise',
      revokedAt: '2026-03-05T00:00:00.000Z',
      operatorPrivateKeyPem: op.privateKeyPem,
    });

    const lines = fs.readFileSync(ledgerPath, 'utf8').trim().split('\n');
    const head = JSON.parse(lines[lines.length - 1]);
    const env = makeSignedDsseEnvelope({ commitSha: '9'.repeat(40), repo: 'acme/web', keyid: 'op-main', privateKeyPem: op.privateKeyPem });
    const payload = { commitSha: '9'.repeat(40), repo: 'acme/web', dsseEnvelope: env };
    const payloadHash = crypto.createHash('sha256').update(canonicalJson(payload)).digest('hex');
    const core = { seq: head.seq + 1, timestamp: '2026-03-06T00:00:00.000Z', kind: 'attestation', keyId: 'op-main', payloadHash, payload };
    const entryHash = crypto.createHash('sha256').update(`${head.entryHash}\n${canonicalJson(core)}`).digest('hex');
    const logSignature = crypto.sign(null, Buffer.from(entryHash, 'utf8'), crypto.createPrivateKey(op.privateKeyPem)).toString('base64');
    fs.appendFileSync(ledgerPath, `${canonicalJson({ ...core, prevHash: head.entryHash, entryHash, logSignature })}\n`);

    const res = verifyLedger(ledgerPath, { operatorPublicKeyPem: op.publicKeyPem });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => /revoked/i.test(e)));
  });
});

describe('attestation-ledger: consistency proofs & fork detection', () => {
  it('proves append-only prefix and detects forked history at same seq', (t) => {
    const { dir, ledgerPath: ledgerA } = setupLedgerPath(t, 'gt-attest-fork-');
    const ledgerB = path.join(dir, 'ledger-b.ndjson');
    const op = makeEd25519Keypair();

    initLedger(ledgerA, {
      operatorKeyId: 'op-fork',
      operatorPublicKeyPem: op.publicKeyPem,
      operatorPrivateKeyPem: op.privateKeyPem,
      timestamp: '2026-04-01T00:00:00.000Z',
    });
    appendSigned(ledgerA, {
      sha: '1'.repeat(40), repo: 'acme/svc', signerKeyId: 'op-fork',
      signerPriv: op.privateKeyPem, opPriv: op.privateKeyPem, timestamp: '2026-04-02T00:00:00.000Z',
    });

    const checkpointA = verifyLedger(ledgerA, { operatorPublicKeyPem: op.publicKeyPem });
    assert.equal(checkpointA.headSeq, 1);

    fs.writeFileSync(ledgerB, `${fs.readFileSync(ledgerA, 'utf8').split('\n')[0]}\n`);
    for (let i = 2; i <= 3; i += 1) {
      appendSigned(ledgerA, {
        sha: String(i).repeat(40), repo: 'acme/svc', signerKeyId: 'op-fork',
        signerPriv: op.privateKeyPem, opPriv: op.privateKeyPem, timestamp: `2026-04-0${i + 1}T00:00:00.000Z`,
      });
    }
    for (let i = 1; i <= 3; i += 1) {
      appendSigned(ledgerB, {
        sha: String(i + 5).repeat(40), repo: 'acme/svc', signerKeyId: 'op-fork',
        signerPriv: op.privateKeyPem, opPriv: op.privateKeyPem, timestamp: `2026-04-0${i + 1}T00:00:00.000Z`,
      });
    }

    const checkA = verifyConsistencyProof(checkpointA, buildConsistencyProof(ledgerA, 1));
    assert.equal(checkA.ok, true);
    assert.equal(checkA.stepsVerified, 2);

    const checkB = verifyConsistencyProof(checkpointA, buildConsistencyProof(ledgerB, 1));
    assert.equal(checkB.ok, false);
    assert.ok(checkB.errors.some((e) => /fork|equivocation|mismatch/i.test(e)));
  });
});

describe('attestation-ledger: O_NOFOLLOW symlink refusal', () => {
  it('refuses symlink targets for initLedger, appendAttestation, verifyLedger, and buildConsistencyProof', (t) => {
    const { dir, ledgerPath: realLedger } = setupLedgerPath(t, 'gt-attest-sym-');
    const symLedger = path.join(dir, 'link.ndjson');
    const op = makeEd25519Keypair();

    initLedger(realLedger, {
      operatorKeyId: 'op-sym',
      operatorPublicKeyPem: op.publicKeyPem,
      operatorPrivateKeyPem: op.privateKeyPem,
      timestamp: '2026-05-01T00:00:00.000Z',
    });
    fs.symlinkSync(realLedger, symLedger);

    assert.throws(
      () => initLedger(symLedger, { operatorKeyId: 'op-sym', operatorPublicKeyPem: op.publicKeyPem }),
      /symlink|overwrite/i
    );
    assert.throws(() => verifyLedger(symLedger, { operatorPublicKeyPem: op.publicKeyPem }), /symlink|ELOOP/i);
    assert.throws(() => buildConsistencyProof(symLedger, 0), /symlink|ELOOP/i);
    assert.throws(
      () => appendSigned(symLedger, {
        sha: 'd'.repeat(40), repo: 'acme/sym', signerKeyId: 'op-sym',
        signerPriv: op.privateKeyPem, opPriv: op.privateKeyPem, timestamp: '2026-05-02T00:00:00.000Z',
      }),
      /symlink|ELOOP/i
    );
  });
});

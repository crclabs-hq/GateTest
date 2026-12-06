'use strict';

// Control pairs for [GT-F.264] (KI 202): hosted MCP keys are stored strictly as
// lowercase 64-char SHA-256 hex digests, never plaintext; legacy plaintext columns
// are backfilled idempotently without silent overwrites and audited with three-state honesty.

const { describe, it } = require('node:test');
const assert = require('assert/strict');
const crypto = require('crypto');

const {
  HOSTED_MCP_KEY_PREFIX,
  isValidKeyHash,
  redactHostedMcpKey,
  hashHostedMcpKey,
  verifyHostedMcpKeyHash,
  planMcpKeyHashBackfill,
  auditMcpKeyStorageCompliance,
} = require('../src/core/mcp-key-hash-migration');
const { hashCredential } = require('../website/app/lib/credential-hash');

function makeMcpKey(seedHex) {
  const body = seedHex || crypto.randomBytes(32).toString('hex');
  return `${HOSTED_MCP_KEY_PREFIX}${body}`;
}

describe('[GT-F.264] hashHostedMcpKey & verifyHostedMcpKeyHash (KI 202 control pairs)', () => {
  it('POSITIVE + ALIGNMENT: computes lowercase 64-hex SHA-256 matching website credential-hash and verifies via timingSafeEqual', () => {
    const rawKey = makeMcpKey('0123456789abcdef'.repeat(4));
    const storedHash = hashHostedMcpKey(rawKey);

    assert.equal(storedHash.length, 64);
    assert.equal(isValidKeyHash(storedHash), true);
    assert.equal(storedHash, hashCredential(rawKey), 'must match website/app/lib/credential-hash.js');
    assert.equal(verifyHostedMcpKeyHash(rawKey, storedHash), true);
  });

  it('NEGATIVE CONTROLS: wrong key, hash used as key, and malformed/non-64-hex hashes all fail closed', () => {
    const rawKey = makeMcpKey('a'.repeat(64));
    const wrongKey = makeMcpKey('b'.repeat(64));
    const storedHash = hashHostedMcpKey(rawKey);

    assert.equal(verifyHostedMcpKeyHash(wrongKey, storedHash), false, 'wrong raw key must fail');
    assert.equal(verifyHostedMcpKeyHash(storedHash, storedHash), false, 'stored hash presented as raw key must fail');
    assert.equal(verifyHostedMcpKeyHash(rawKey, storedHash.toUpperCase()), false, 'uppercase hash must fail closed');
    assert.equal(verifyHostedMcpKeyHash(rawKey, storedHash.slice(0, 63)), false, 'truncated hash must fail closed');
    assert.equal(verifyHostedMcpKeyHash(rawKey, 'z'.repeat(64)), false, 'non-hex 64-char hash must fail closed');
    assert.equal(verifyHostedMcpKeyHash(rawKey, null), false);
    assert.equal(verifyHostedMcpKeyHash(null, storedHash), false);
    assert.equal(verifyHostedMcpKeyHash('', storedHash), false);

    assert.throws(() => hashHostedMcpKey(storedHash), TypeError, 'bare hash without gtmcp_ prefix must be refused');
    assert.throws(() => hashHostedMcpKey(''), TypeError);
    assert.throws(() => hashHostedMcpKey(null), TypeError);
    assert.throws(() => hashHostedMcpKey('gtmcp_'), TypeError);
    assert.throws(() => hashHostedMcpKey('gtmcp_has space'), TypeError);
  });

  it('redactHostedMcpKey masks plaintext keys to prefix+tail or [redacted]', () => {
    const rawKey = makeMcpKey('111122223333444455556666777788889999aaaabbbbccccddddeeeeffff9f2a');
    assert.equal(redactHostedMcpKey(rawKey), 'gtmcp_...9f2a');
    assert.equal(redactHostedMcpKey('gtmcp_short'), 'gtmcp_...[redacted]');
    assert.equal(redactHostedMcpKey('not-an-mcp-key'), '[redacted]');
    assert.equal(redactHostedMcpKey(null), '[redacted]');
  });
});

describe('[GT-F.264] planMcpKeyHashBackfill (idempotency, redaction, and anomaly blocking)', () => {
  it('POSITIVE + IDEMPOTENCY: plans backfill + legacy clear, never leaks plaintext, and becomes a no-op once applied', () => {
    const k1 = makeMcpKey('10'.repeat(32));
    const k2 = makeMcpKey('20'.repeat(32));
    const k3 = makeMcpKey('30'.repeat(32));
    const rows = [
      { id: 'sub_1', keyHash: null, legacyPlaintextKey: k1, revoked: false },
      { id: 'sub_2', keyHash: hashHostedMcpKey(k2), legacyPlaintextKey: k2, revoked: false },
      { id: 'sub_3', keyHash: hashHostedMcpKey(k3), legacyPlaintextKey: null, revoked: false },
      { id: 'sub_4', keyHash: null, legacyPlaintextKey: null, revoked: true },
    ];

    const plan = planMcpKeyHashBackfill(rows);
    assert.equal(plan.status, 'PASSED');
    assert.deepEqual(plan.anomalies, []);
    assert.deepEqual(plan.alreadyMigratedIds, ['sub_3', 'sub_4']);
    assert.equal(plan.updates.length, 2);
    assert.deepEqual(plan.updates[0], {
      id: 'sub_1',
      keyHash: hashHostedMcpKey(k1),
      clearLegacyColumn: true,
      keyHint: 'gtmcp_...1010',
    });
    assert.deepEqual(plan.updates[1], {
      id: 'sub_2',
      keyHash: hashHostedMcpKey(k2),
      clearLegacyColumn: true,
      keyHint: 'gtmcp_...2020',
    });

    const serialized = JSON.stringify(plan);
    assert.equal(serialized.includes(k1), false, 'plan output must never include plaintext k1');
    assert.equal(serialized.includes(k2), false, 'plan output must never include plaintext k2');

    // Apply planned updates and verify idempotency + post-migration compliance.
    const updateById = new Map(plan.updates.map((u) => [u.id, u]));
    const migratedRows = rows.map((r) => {
      const upd = updateById.get(r.id);
      return upd ? { ...r, keyHash: upd.keyHash, legacyPlaintextKey: null } : r;
    });

    const secondPlan = planMcpKeyHashBackfill(migratedRows);
    assert.equal(secondPlan.status, 'PASSED');
    assert.deepEqual(secondPlan.updates, []);
    assert.deepEqual(secondPlan.anomalies, []);
    assert.equal(auditMcpKeyStorageCompliance(migratedRows).status, 'PASSED');
  });

  it('NEGATIVE CONTROL: detects hash mismatches as BLOCKED anomalies without silently overwriting or leaking plaintext', () => {
    const legacyKey = makeMcpKey('aa'.repeat(32));
    const differentKey = makeMcpKey('bb'.repeat(32));
    const rows = [
      { id: 'sub_mismatch', keyHash: hashHostedMcpKey(differentKey), legacyPlaintextKey: legacyKey, revoked: false },
      { id: 'sub_empty_active', keyHash: null, legacyPlaintextKey: null, revoked: false },
      { id: 'sub_corrupt_hash', keyHash: 'not-a-sha256', legacyPlaintextKey: null, revoked: false },
      null,
    ];

    const plan = planMcpKeyHashBackfill(rows);
    assert.equal(plan.status, 'BLOCKED');
    assert.deepEqual(plan.updates, [], 'mismatched row must never be silently overwritten');
    assert.deepEqual(
      plan.anomalies.map((a) => [a.id, a.reason]),
      [
        ['sub_mismatch', 'hash_mismatch'],
        ['sub_empty_active', 'missing_key_hash_and_legacy_key'],
        ['sub_corrupt_hash', 'invalid_stored_key_hash'],
        ['row[3]', 'invalid_row'],
      ],
    );
    assert.equal(plan.anomalies[0].keyHint, 'gtmcp_...aaaa');
    assert.equal(JSON.stringify(plan).includes(legacyKey), false, 'anomaly log must not leak plaintext key');
  });

  it('THREE-STATE HONESTY: returns NOT CHECKED when rows input is null or unreadable', () => {
    assert.equal(planMcpKeyHashBackfill(null).status, 'NOT CHECKED');
    assert.equal(planMcpKeyHashBackfill(undefined).status, 'NOT CHECKED');
    assert.equal(planMcpKeyHashBackfill({ rows: [] }).status, 'NOT CHECKED');
  });
});

describe('[GT-F.264] auditMcpKeyStorageCompliance (KI 202 invariant)', () => {
  it('POSITIVE CONTROL: returns PASSED when every active row has a valid hash and zero rows retain plaintext', () => {
    const rows = [
      { id: 'a1', keyHash: hashHostedMcpKey(makeMcpKey('41'.repeat(32))), legacyPlaintextKey: null, revoked: false },
      { id: 'r1', keyHash: null, legacyPlaintextKey: null, revoked: true },
      { id: 'r2', keyHash: hashHostedMcpKey(makeMcpKey('42'.repeat(32))), legacyPlaintextKey: '', revoked: true },
    ];
    const audit = auditMcpKeyStorageCompliance(rows);
    assert.equal(audit.status, 'PASSED');
    assert.equal(audit.activeRows, 1);
    assert.deepEqual(audit.offendingRowIds, []);
  });

  it('NEGATIVE CONTROLS: returns BLOCKED with offending row IDs for plaintext (active or revoked) or invalid hashes', () => {
    const leaked = makeMcpKey('cc'.repeat(32));
    const validHash = hashHostedMcpKey(makeMcpKey('dd'.repeat(32)));
    const rows = [
      { id: 'ok_1', keyHash: validHash, legacyPlaintextKey: null, revoked: false },
      { id: 'plain_active', keyHash: validHash, legacyPlaintextKey: leaked, revoked: false },
      { id: 'plain_revoked', keyHash: null, legacyPlaintextKey: leaked, revoked: true },
      { id: 'missing_hash', keyHash: null, legacyPlaintextKey: null, revoked: false },
      { id: 'upper_hash', keyHash: validHash.toUpperCase(), legacyPlaintextKey: null, revoked: false },
    ];
    const audit = auditMcpKeyStorageCompliance(rows);
    assert.equal(audit.status, 'BLOCKED');
    assert.deepEqual(audit.plaintextRowIds, ['plain_active', 'plain_revoked']);
    assert.deepEqual(audit.invalidHashRowIds, ['missing_hash', 'upper_hash']);
    assert.deepEqual(audit.offendingRowIds, ['plain_active', 'plain_revoked', 'missing_hash', 'upper_hash']);
    assert.equal(JSON.stringify(audit).includes(leaked), false, 'audit output must never include plaintext');
  });

  it('THREE-STATE HONESTY: returns NOT CHECKED when rows is null or unreadable', () => {
    assert.equal(auditMcpKeyStorageCompliance(null).status, 'NOT CHECKED');
    assert.equal(auditMcpKeyStorageCompliance(undefined).status, 'NOT CHECKED');
    assert.equal(auditMcpKeyStorageCompliance('unreadable').status, 'NOT CHECKED');
  });
});

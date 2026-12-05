'use strict';
/**
 * Hosted MCP key SHA-256 hash verification and legacy plaintext migration audit (KI 202 / GT-F.264).
 *
 * Aligns with website/app/lib/credential-hash.js and website/app/lib/mcp-subscription-store.js:
 * hosted MCP keys carry the `gtmcp_` prefix and are stored strictly as lowercase 64-char hex
 * SHA-256 digests (`api_key_hash`), never as plaintext (`api_key`).
 */

const crypto = require('crypto');

const HOSTED_MCP_KEY_PREFIX = 'gtmcp_';
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SHA256_BYTE_LENGTH = 32;
const MIN_TAIL_REDACTION_BODY_LEN = 12;

function hasNonEmptyValue(value) {
  return value !== null && value !== undefined && value !== '';
}

function hasRowId(id) {
  return (typeof id === 'string' && id.length > 0) || (typeof id === 'number' && Number.isFinite(id));
}

function isValidKeyHash(value) {
  return typeof value === 'string' && SHA256_HEX_RE.test(value);
}

function isValidRawMcpKey(value) {
  return (
    typeof value === 'string' &&
    value.startsWith(HOSTED_MCP_KEY_PREFIX) &&
    value.length > HOSTED_MCP_KEY_PREFIX.length &&
    !/\s/.test(value)
  );
}

/**
 * Redact a raw hosted MCP key for audit logs and migration summaries.
 * Never returns the full plaintext key; shows only `gtmcp_...xxxx` for normal keys.
 */
function redactHostedMcpKey(rawKey) {
  if (typeof rawKey !== 'string' || !rawKey.startsWith(HOSTED_MCP_KEY_PREFIX)) {
    return '[redacted]';
  }
  const body = rawKey.slice(HOSTED_MCP_KEY_PREFIX.length);
  if (body.length < MIN_TAIL_REDACTION_BODY_LEN || /\s/.test(body)) {
    return HOSTED_MCP_KEY_PREFIX + '...[redacted]';
  }
  return HOSTED_MCP_KEY_PREFIX + '...' + body.slice(-4);
}

/**
 * Compute the canonical lowercase 64-char hex SHA-256 digest of a raw hosted MCP key.
 * Refuses malformed values (including bare hashes without the `gtmcp_` prefix) fail-closed.
 */
function hashHostedMcpKey(rawKey) {
  if (!isValidRawMcpKey(rawKey)) {
    throw new TypeError(`Invalid hosted MCP key: expected a non-empty string with prefix "${HOSTED_MCP_KEY_PREFIX}"`);
  }
  return crypto.createHash('sha256').update(rawKey, 'utf8').digest('hex');
}

/**
 * Verify a raw hosted MCP key against a stored lowercase 64-char hex SHA-256 digest
 * using constant-time Buffer comparison. Fails closed on invalid keys or hashes.
 */
function verifyHostedMcpKeyHash(rawKey, storedHash) {
  if (!isValidRawMcpKey(rawKey) || !isValidKeyHash(storedHash)) {
    return false;
  }
  const computedHex = hashHostedMcpKey(rawKey);
  const computedBuf = Buffer.from(computedHex, 'hex');
  const storedBuf = Buffer.from(storedHash, 'hex');
  if (computedBuf.length !== SHA256_BYTE_LENGTH || storedBuf.length !== SHA256_BYTE_LENGTH) {
    return false;
  }
  return crypto.timingSafeEqual(computedBuf, storedBuf);
}

function classifyBackfillRow(row, idx, acc) {
  if (!row || typeof row !== 'object' || !hasRowId(row.id)) {
    acc.anomalies.push({ id: `row[${idx}]`, reason: 'invalid_row', keyHint: null });
    return;
  }
  const hasLegacy = hasNonEmptyValue(row.legacyPlaintextKey);
  const hasStored = hasNonEmptyValue(row.keyHash);

  if (!hasLegacy) {
    if (isValidKeyHash(row.keyHash) || (!hasStored && Boolean(row.revoked))) {
      acc.alreadyMigratedIds.push(row.id);
    } else if (!hasStored) {
      acc.anomalies.push({ id: row.id, reason: 'missing_key_hash_and_legacy_key', keyHint: null });
    } else {
      acc.anomalies.push({ id: row.id, reason: 'invalid_stored_key_hash', keyHint: null });
    }
    return;
  }

  const keyHint = redactHostedMcpKey(row.legacyPlaintextKey);
  if (!isValidRawMcpKey(row.legacyPlaintextKey)) {
    acc.anomalies.push({ id: row.id, reason: 'invalid_legacy_plaintext_key', keyHint });
    return;
  }
  const computedHash = hashHostedMcpKey(row.legacyPlaintextKey);

  if (!hasStored) {
    acc.updates.push({ id: row.id, keyHash: computedHash, clearLegacyColumn: true, keyHint });
    return;
  }
  if (!isValidKeyHash(row.keyHash)) {
    acc.anomalies.push({ id: row.id, reason: 'invalid_stored_key_hash', keyHint });
    return;
  }
  if (!verifyHostedMcpKeyHash(row.legacyPlaintextKey, row.keyHash)) {
    acc.anomalies.push({ id: row.id, reason: 'hash_mismatch', keyHint });
    return;
  }
  acc.updates.push({ id: row.id, keyHash: computedHash, clearLegacyColumn: true, keyHint });
}

/**
 * Audit hosted MCP key rows and produce an idempotent backfill + legacy-column clearing plan.
 * Detects hash mismatches as BLOCKED integrity anomalies rather than silently overwriting.
 * Never returns plaintext keys in updates, anomalies, or summaries.
 */
function planMcpKeyHashBackfill(rows) {
  if (!Array.isArray(rows)) {
    return {
      status: 'NOT CHECKED',
      reason: 'rows_unreadable',
      updates: [],
      anomalies: [],
      alreadyMigratedIds: [],
      summary: { totalRows: 0, updatesPlanned: 0, alreadyMigrated: 0, anomalies: 0 },
    };
  }
  const acc = { updates: [], anomalies: [], alreadyMigratedIds: [] };
  for (let i = 0; i < rows.length; i += 1) {
    classifyBackfillRow(rows[i], i, acc);
  }
  const blocked = acc.anomalies.length > 0;
  const reason = blocked
    ? `${acc.anomalies.length} integrity anomaly(s) detected; refusing silent overwrite`
    : acc.updates.length > 0
      ? `${acc.updates.length} row(s) queued for idempotent hash backfill and legacy-column clear`
      : 'all rows already migrated to hash-only storage';

  return {
    status: blocked ? 'BLOCKED' : 'PASSED',
    reason,
    updates: acc.updates,
    anomalies: acc.anomalies,
    alreadyMigratedIds: acc.alreadyMigratedIds,
    summary: {
      totalRows: rows.length,
      updatesPlanned: acc.updates.length,
      alreadyMigrated: acc.alreadyMigratedIds.length,
      anomalies: acc.anomalies.length,
    },
  };
}

function inspectComplianceRow(row, idx, state) {
  if (!row || typeof row !== 'object') {
    const label = `row[${idx}]`;
    state.malformedRowIndices.push(idx);
    state.offendingSet.add(label);
    return;
  }
  const rowId = hasRowId(row.id) ? row.id : `row[${idx}]`;
  const isRevoked = Boolean(row.revoked);

  if (hasNonEmptyValue(row.legacyPlaintextKey)) {
    state.plaintextRowIds.push(rowId);
    state.offendingSet.add(rowId);
  }
  if (!isRevoked) {
    state.activeRows += 1;
    if (!isValidKeyHash(row.keyHash)) {
      state.invalidHashRowIds.push(rowId);
      state.offendingSet.add(rowId);
    }
  } else if (hasNonEmptyValue(row.keyHash) && !isValidKeyHash(row.keyHash)) {
    state.invalidHashRowIds.push(rowId);
    state.offendingSet.add(rowId);
  }
}

/**
 * Enforce the KI 202 storage invariant across hosted MCP key rows:
 * - PASSED only when every active row has a valid 64-char hex keyHash AND zero rows retain legacyPlaintextKey.
 * - BLOCKED with offending row IDs when any plaintext column remains populated or any hash is missing/invalid.
 * - NOT CHECKED when rows is null/unreadable.
 */
function auditMcpKeyStorageCompliance(rows) {
  if (!Array.isArray(rows)) {
    return {
      status: 'NOT CHECKED',
      reason: 'rows_unreadable',
      totalRows: 0,
      activeRows: 0,
      offendingRowIds: [],
      plaintextRowIds: [],
      invalidHashRowIds: [],
      malformedRowIndices: [],
    };
  }
  const state = {
    activeRows: 0,
    plaintextRowIds: [],
    invalidHashRowIds: [],
    malformedRowIndices: [],
    offendingSet: new Set(),
  };
  for (let i = 0; i < rows.length; i += 1) {
    inspectComplianceRow(rows[i], i, state);
  }
  const offendingRowIds = Array.from(state.offendingSet);
  const blocked = offendingRowIds.length > 0;

  return {
    status: blocked ? 'BLOCKED' : 'PASSED',
    reason: blocked
      ? `${offendingRowIds.length} row(s) violate KI 202 hash-only MCP key storage`
      : 'all active hosted MCP keys stored as valid SHA-256 hashes with zero legacy plaintext rows',
    totalRows: rows.length,
    activeRows: state.activeRows,
    offendingRowIds,
    plaintextRowIds: state.plaintextRowIds,
    invalidHashRowIds: state.invalidHashRowIds,
    malformedRowIndices: state.malformedRowIndices,
  };
}

module.exports = {
  HOSTED_MCP_KEY_PREFIX,
  isValidKeyHash,
  isValidRawMcpKey,
  redactHostedMcpKey,
  hashHostedMcpKey,
  verifyHostedMcpKeyHash,
  planMcpKeyHashBackfill,
  auditMcpKeyStorageCompliance,
};

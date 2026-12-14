'use strict';

const crypto = require('crypto');

const ALLOWED_ARTIFACT_KINDS = Object.freeze([
  'scan-report',
  'sbom',
  'evidence-pack',
  'snapshot',
]);
const ALLOWED_KIND_SET = new Set(ALLOWED_ARTIFACT_KINDS);
const DEFAULT_MAX_DELETE_BATCH = 500;
const MS_PER_DAY = 86400000;

const TENANT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const EXTENSION_RE = /^[a-z0-9]{1,12}(?:\.[a-z0-9]{1,8})?$/;
const SHA256_HEX_RE = /^[a-fA-F0-9]{64}$/;
const ARTIFACT_KEY_RE = /^tenants\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})\/([a-z-]+)\/([a-f0-9]{2})\/([a-f0-9]{64})\.([a-z0-9]{1,12}(?:\.[a-z0-9]{1,8})?)$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function toContentBuffer(content) {
  if (Buffer.isBuffer(content)) return content;
  if (typeof content === 'string') return Buffer.from(content, 'utf8');
  if (content instanceof Uint8Array) {
    return Buffer.from(content.buffer, content.byteOffset, content.byteLength);
  }
  return null;
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function timingSafeHexEqual(hexA, hexB) {
  if (typeof hexA !== 'string' || typeof hexB !== 'string') return false;
  if (!SHA256_HEX_RE.test(hexA) || !SHA256_HEX_RE.test(hexB)) return false;
  const bufA = Buffer.from(hexA.toLowerCase(), 'hex');
  const bufB = Buffer.from(hexB.toLowerCase(), 'hex');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isValidTenantId(tenantId) {
  return typeof tenantId === 'string' && TENANT_ID_RE.test(tenantId);
}

function parseArtifactKey(key) {
  if (typeof key !== 'string' || key.includes('..') || key.includes('\\') || key.includes('\0')) {
    return null;
  }
  const match = ARTIFACT_KEY_RE.exec(key);
  if (!match) return null;
  const [, tenantId, kind, shard, sha256, extension] = match;
  if (!ALLOWED_KIND_SET.has(kind)) return null;
  if (shard !== sha256.slice(0, 2)) return null;
  return { tenantId, kind, shard, sha256, extension };
}

function buildContentAddressedArtifactKey(input) {
  const opts = isPlainObject(input) ? input : {};
  const { tenantId, kind, content, extension = 'json' } = opts;
  const fail = (reason) => ({ ok: false, key: null, sha256: null, bytes: 0, reason });

  if (!isValidTenantId(tenantId)) return fail('invalid_tenant_id');
  if (typeof kind !== 'string' || !ALLOWED_KIND_SET.has(kind)) return fail('invalid_artifact_kind');
  if (typeof extension !== 'string' || !EXTENSION_RE.test(extension)) return fail('invalid_extension');
  if (content === undefined || content === null) return fail('missing_content');

  const buf = toContentBuffer(content);
  if (!buf) return fail('invalid_content_type');

  const digestHex = sha256Hex(buf);
  const key = `tenants/${tenantId}/${kind}/${digestHex.slice(0, 2)}/${digestHex}.${extension}`;
  return { ok: true, key, sha256: digestHex, bytes: buf.byteLength };
}

function verifyArtifactIntegrity(input) {
  const opts = isPlainObject(input) ? input : {};
  const { key, expectedSha256, content, expectedTenantId } = opts;
  const result = (status, reason, sha256 = null, bytes = 0) => ({ status, sha256, bytes, reason });

  if (typeof key !== 'string' || key.length === 0) return result('NOT CHECKED', 'missing_key');
  const parsed = parseArtifactKey(key);
  if (!parsed) return result('BLOCKED', 'invalid_artifact_key');

  if (expectedTenantId === undefined || expectedTenantId === null || expectedTenantId === '') {
    return result('NOT CHECKED', 'missing_expected_tenant');
  }
  if (!isValidTenantId(expectedTenantId)) return result('NOT CHECKED', 'invalid_expected_tenant');
  if (parsed.tenantId !== expectedTenantId) {
    return result('BLOCKED', 'cross_tenant_key_substitution');
  }

  if (typeof expectedSha256 !== 'string' || !SHA256_HEX_RE.test(expectedSha256)) {
    return result('NOT CHECKED', 'invalid_expected_digest');
  }
  if (content === undefined || content === null) return result('NOT CHECKED', 'missing_content');

  const buf = toContentBuffer(content);
  if (!buf) return result('NOT CHECKED', 'invalid_content_type');

  const actualHex = sha256Hex(buf);
  const expectedHex = expectedSha256.toLowerCase();
  if (!timingSafeHexEqual(actualHex, expectedHex)) {
    return result('BLOCKED', 'digest_mismatch', actualHex, buf.byteLength);
  }
  if (!timingSafeHexEqual(parsed.sha256, expectedHex)) {
    return result('BLOCKED', 'key_digest_mismatch', actualHex, buf.byteLength);
  }
  return result('PASSED', 'verified', actualHex, buf.byteLength);
}

function parseTimestampMs(value) {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function validateRetentionPolicy(retentionDaysByKind) {
  if (!isPlainObject(retentionDaysByKind)) return false;
  for (const [kind, days] of Object.entries(retentionDaysByKind)) {
    if (!ALLOWED_KIND_SET.has(kind)) return false;
    if (typeof days !== 'number' || !Number.isFinite(days) || days <= 0) return false;
  }
  return true;
}

function classifyRetentionObject(obj, retentionDaysByKind, nowMs) {
  if (!isPlainObject(obj)) {
    return { bucket: 'invalid', entry: { key: null, reason: 'malformed_object_entry' } };
  }
  const key = obj.key;
  if (typeof key !== 'string' || key.length === 0 || key.includes('..') || key.includes('\\') || key.includes('\0')) {
    return { bucket: 'invalid', entry: { key: typeof key === 'string' ? key : null, reason: 'invalid_key' } };
  }
  const parsedKey = parseArtifactKey(key);
  const kind = obj.kind !== undefined ? obj.kind : (parsedKey ? parsedKey.kind : null);
  if (typeof kind !== 'string' || !ALLOWED_KIND_SET.has(kind)) {
    return { bucket: 'invalid', entry: { key, reason: 'invalid_artifact_kind' } };
  }
  if (parsedKey && parsedKey.kind !== kind) {
    return { bucket: 'invalid', entry: { key, kind, reason: 'key_kind_mismatch' } };
  }
  if (obj.legalHold === true) {
    return { bucket: 'held', entry: { key, kind, reason: 'legal_hold' } };
  }
  if (obj.legalHold !== undefined && obj.legalHold !== false) {
    return { bucket: 'invalid', entry: { key, kind, reason: 'invalid_legal_hold_flag' } };
  }
  const rawTs = obj.createdAt !== undefined ? obj.createdAt : obj.lastModified;
  const createdMs = parseTimestampMs(rawTs);
  if (createdMs === null) {
    return { bucket: 'invalid', entry: { key, kind, reason: 'invalid_timestamp' } };
  }
  const retentionDays = retentionDaysByKind[kind];
  if (typeof retentionDays !== 'number' || !Number.isFinite(retentionDays) || retentionDays <= 0) {
    return { bucket: 'invalid', entry: { key, kind, reason: 'missing_retention_policy' } };
  }
  const ageMs = nowMs - createdMs;
  const entry = { key, kind, createdAt: new Date(createdMs).toISOString(), retentionDays };
  if (ageMs > retentionDays * MS_PER_DAY) {
    return { bucket: 'expired', entry: { ...entry, reason: 'retention_expired' }, createdMs };
  }
  return { bucket: 'retained', entry: { ...entry, reason: 'within_retention' }, createdMs };
}

function planArtifactRetentionLifecycle(input) {
  const empty = (reason) => ({
    status: 'NOT CHECKED',
    toDelete: [],
    retained: [],
    heldByLegalHold: [],
    skippedInvalid: [],
    reason,
  });
  if (!isPlainObject(input)) return empty('invalid_input');

  const { objects, retentionDaysByKind, now, maxDeleteBatch = DEFAULT_MAX_DELETE_BATCH } = input;
  if (!Array.isArray(objects)) return empty('invalid_inventory');
  if (!validateRetentionPolicy(retentionDaysByKind)) return empty('invalid_retention_policy');
  if (!Number.isInteger(maxDeleteBatch) || maxDeleteBatch <= 0) return empty('invalid_max_delete_batch');

  const nowMs = now === undefined ? Date.now() : parseTimestampMs(now);
  if (nowMs === null) return empty('invalid_now_timestamp');

  const expired = [];
  const retained = [];
  const heldByLegalHold = [];
  const skippedInvalid = [];

  for (const obj of objects) {
    const classified = classifyRetentionObject(obj, retentionDaysByKind, nowMs);
    if (classified.bucket === 'expired') expired.push(classified);
    else if (classified.bucket === 'retained') retained.push(classified.entry);
    else if (classified.bucket === 'held') heldByLegalHold.push(classified.entry);
    else skippedInvalid.push(classified.entry);
  }

  expired.sort((a, b) => (a.createdMs - b.createdMs) || a.entry.key.localeCompare(b.entry.key));
  const toDelete = expired.slice(0, maxDeleteBatch).map((item) => item.entry);
  for (const deferred of expired.slice(maxDeleteBatch)) {
    retained.push({ ...deferred.entry, reason: 'deferred_by_batch_limit' });
  }

  const status = skippedInvalid.length > 0 ? 'NOT CHECKED' : 'PASSED';
  return { status, toDelete, retained, heldByLegalHold, skippedInvalid };
}

/**
 * Offload a full artifact payload (e.g. multi-MB signed scan report) to an
 * S3-compatible object store under a content-addressed key, returning only a
 * compact metadata/digest pointer suitable for database persistence.
 */
async function offloadArtifactToStore(store, input) {
  if (!store || typeof store.put !== 'function') {
    return { ok: false, status: 'NOT CHECKED', pointer: null, reason: 'object_store_unavailable' };
  }
  const opts = isPlainObject(input) ? input : {};
  const extension = opts.extension !== undefined ? opts.extension : 'json';
  const built = buildContentAddressedArtifactKey({
    tenantId: opts.tenantId,
    kind: opts.kind,
    content: opts.content,
    extension,
  });
  if (!built.ok) {
    return { ok: false, status: 'BLOCKED', pointer: null, reason: built.reason };
  }
  const buf = toContentBuffer(opts.content);
  const putRes = await store.put(built.key, buf);
  if (!putRes || putRes.ok !== true) {
    return {
      ok: false,
      status: putRes && putRes.status === 'BLOCKED' ? 'BLOCKED' : 'NOT CHECKED',
      pointer: null,
      reason: (putRes && (putRes.code || putRes.reason)) || 'object_store_put_failed',
    };
  }
  const nowMs = opts.now !== undefined ? parseTimestampMs(opts.now) : Date.now();
  const storedAt = new Date(nowMs === null ? Date.now() : nowMs).toISOString();
  const pointer = {
    tenantId: opts.tenantId,
    kind: opts.kind,
    key: built.key,
    sha256: built.sha256,
    bytes: built.bytes,
    extension,
    storedAt,
  };
  if (isPlainObject(opts.metadata)) {
    const safeMeta = {};
    for (const [k, v] of Object.entries(opts.metadata)) {
      if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        safeMeta[k] = v;
      }
    }
    if (Object.keys(safeMeta).length > 0) pointer.metadata = safeMeta;
  }
  return { ok: true, status: 'PASSED', pointer, reason: 'offloaded' };
}

/**
 * Fetch an offloaded artifact from the object store and verify tenant prefix,
 * key digest, and payload SHA-256 before returning bytes.
 */
async function fetchVerifiedArtifact(store, input) {
  if (!store || typeof store.get !== 'function') {
    return { status: 'NOT CHECKED', body: null, sha256: null, bytes: 0, reason: 'object_store_unavailable' };
  }
  const opts = isPlainObject(input) ? input : {};
  const parsed = parseArtifactKey(opts.key);
  if (!parsed) return { status: 'BLOCKED', body: null, sha256: null, bytes: 0, reason: 'invalid_artifact_key' };
  if (!isValidTenantId(opts.expectedTenantId)) {
    return { status: 'NOT CHECKED', body: null, sha256: null, bytes: 0, reason: 'invalid_expected_tenant' };
  }
  if (parsed.tenantId !== opts.expectedTenantId) {
    return { status: 'BLOCKED', body: null, sha256: null, bytes: 0, reason: 'cross_tenant_key_substitution' };
  }
  const fetched = await store.get(opts.key);
  if (!fetched || fetched.ok !== true) {
    return {
      status: fetched && fetched.status === 'BLOCKED' ? 'BLOCKED' : 'NOT CHECKED',
      body: null,
      sha256: null,
      bytes: 0,
      reason: (fetched && (fetched.code || fetched.reason)) || 'object_store_get_failed',
    };
  }
  if (!fetched.found) {
    return { status: 'NOT CHECKED', body: null, sha256: null, bytes: 0, reason: 'artifact_not_found' };
  }
  const check = verifyArtifactIntegrity({
    key: opts.key,
    expectedSha256: opts.expectedSha256,
    content: fetched.body,
    expectedTenantId: opts.expectedTenantId,
  });
  if (check.status !== 'PASSED') {
    return { ...check, body: null };
  }
  return { ...check, body: fetched.body };
}

/**
 * Plan and execute bounded retention expiry pruning against an object store.
 * Refuses deletion whenever planArtifactRetentionLifecycle returns NOT CHECKED.
 */
async function pruneExpiredArtifacts(store, planInput) {
  const plan = planArtifactRetentionLifecycle(planInput);
  if (plan.status !== 'PASSED') {
    return { ...plan, deleted: [], failed: [] };
  }
  if (!store || typeof store.del !== 'function') {
    return {
      status: 'NOT CHECKED',
      deleted: [],
      failed: plan.toDelete.map((e) => ({ key: e.key, reason: 'object_store_delete_unavailable' })),
      retained: plan.retained,
      heldByLegalHold: plan.heldByLegalHold,
      skippedInvalid: plan.skippedInvalid,
    };
  }
  const deleted = [];
  const failed = [];
  for (const entry of plan.toDelete) {
    const res = await store.del(entry.key);
    if (res && res.ok === true) deleted.push(entry);
    else failed.push({ ...entry, reason: (res && (res.code || res.reason)) || 'object_store_delete_failed' });
  }
  return {
    status: failed.length === 0 ? 'PASSED' : 'NOT CHECKED',
    deleted,
    failed,
    retained: plan.retained,
    heldByLegalHold: plan.heldByLegalHold,
    skippedInvalid: plan.skippedInvalid,
  };
}

module.exports = {
  ALLOWED_ARTIFACT_KINDS,
  DEFAULT_MAX_DELETE_BATCH,
  parseArtifactKey,
  buildContentAddressedArtifactKey,
  verifyArtifactIntegrity,
  planArtifactRetentionLifecycle,
  offloadArtifactToStore,
  fetchVerifiedArtifact,
  pruneExpiredArtifacts,
};

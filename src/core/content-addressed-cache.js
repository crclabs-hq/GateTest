'use strict';

/**
 * Tenant-Scoped Content-Addressed Snapshot & Scan-Result Cache Contract (GT-S.25 / GT-4.5).
 * Deterministic key derivation, constant-time integrity checks, three-state honesty
 * (never serves partial or NOT CHECKED verdicts as PASSED), and TTL + LRU eviction.
 */

const crypto = require('crypto');

const CACHE_KEY_VERSION = 'v1';
const CACHE_KEY_PREFIX = `cas/${CACHE_KEY_VERSION}`;
const DEFAULT_MAX_TTL_MS = 24 * 60 * 60 * 1000;
const COMPLETE_VERDICTS = new Set(['PASSED', 'BLOCKED']);
const VALID_KINDS = new Set(['snapshots', 'results']);
const EMPTY_SHA256 = crypto.createHash('sha256').update('', 'utf8').digest('hex');

const fail = (status, code, reason, extra = {}) => ({ ok: false, status, code, reason, ...extra });

function sha256Parts(parts) {
  return crypto.createHash('sha256').update(parts.map(String).join('\0'), 'utf8').digest('hex');
}

function isSha256Hex(value) {
  if (typeof value !== 'string' || value.length !== 64) return false;
  for (let i = 0; i < 64; i += 1) {
    const c = value.charCodeAt(i);
    if (!((c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102))) return false;
  }
  return true;
}

function isSafeIdentifier(value, maxLen) {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLen || value.includes('..')) return false;
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    const ok = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)
      || c === 45 || c === 46 || c === 58 || c === 64 || c === 95;
    if (!ok) return false;
  }
  return true;
}

const deriveTenantHash = (tenantId) => sha256Parts(['cas:v1:tenant', tenantId]);

function validateTenantId(tenantId) {
  if (typeof tenantId !== 'string' || tenantId.trim().length === 0) return fail('BLOCKED', 'MISSING_TENANT_ID', 'tenantId is required', { key: null });
  if (!isSafeIdentifier(tenantId, 128)) return fail('BLOCKED', 'INVALID_TENANT_ID', 'tenantId contains disallowed characters or path traversal', { key: null });
  return { ok: true, tenantId, tenantHash: deriveTenantHash(tenantId) };
}

function parseCacheKey(key) {
  if (typeof key !== 'string' || key.length === 0 || key.includes('..') || key.includes('\\')) return null;
  const parts = key.split('/');
  if (parts.length !== 5 || parts[0] !== 'cas' || parts[1] !== CACHE_KEY_VERSION) return null;
  const [, , kind, tenantHash, digest] = parts;
  if (!VALID_KINDS.has(kind) || !isSha256Hex(tenantHash) || !isSha256Hex(digest)) return null;
  if (tenantHash !== tenantHash.toLowerCase() || digest !== digest.toLowerCase()) return null;
  return { kind, tenantHash, digest };
}

function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(',')}]`;
  const pairs = [];
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) pairs.push(`${JSON.stringify(key)}:${canonicalStringify(value[key])}`);
  }
  return `{${pairs.join(',')}}`;
}

function hashPayload(payload) {
  if (payload === undefined || payload === null) return null;
  const data = Buffer.isBuffer(payload)
    ? payload
    : Buffer.from(typeof payload === 'string' ? payload : canonicalStringify(payload), 'utf8');
  return crypto.createHash('sha256').update(data).digest('hex');
}

function timingSafeHexEqual(a, b) {
  if (!isSha256Hex(a) || !isSha256Hex(b)) return false;
  return crypto.timingSafeEqual(Buffer.from(a.toLowerCase(), 'hex'), Buffer.from(b.toLowerCase(), 'hex'));
}

function timingSafeStringEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const da = crypto.createHash('sha256').update(a, 'utf8').digest();
  const db = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(da, db);
}

function isExpiredEntry(entry, nowMs, maxTtlMs) {
  if (!Number.isFinite(nowMs) || !Number.isFinite(maxTtlMs) || maxTtlMs <= 0 || !Number.isFinite(entry.createdAtMs)) {
    return { expired: true, ageMs: NaN };
  }
  const ageMs = nowMs - entry.createdAtMs;
  const pastExplicit = Number.isFinite(entry.expiresAtMs) && nowMs >= entry.expiresAtMs;
  return { expired: ageMs < 0 || ageMs >= maxTtlMs || pastExplicit, ageMs };
}

function isCacheableResult(entry, kind = 'results') {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { ok: false, code: 'PARTIAL_OR_UNCHECKED_VERDICT', reason: 'Cache entry must be a plain object' };
  }
  const hasUnparsed = (Number.isFinite(entry.unparsedFiles) && entry.unparsedFiles > 0)
    || (Array.isArray(entry.unparsedFiles) && entry.unparsedFiles.length > 0);
  if (entry.partial === true || hasUnparsed) {
    return { ok: false, code: 'PARTIAL_OR_UNCHECKED_VERDICT', reason: 'Partial or unparsed result cannot be cached or served as PASSED' };
  }
  if (kind === 'results' && !COMPLETE_VERDICTS.has(entry.verdict)) {
    return { ok: false, code: 'PARTIAL_OR_UNCHECKED_VERDICT', reason: 'Refusing to cache or serve NOT CHECKED or unknown verdict' };
  }
  if (kind === 'snapshots' && entry.verdict !== undefined && !COMPLETE_VERDICTS.has(entry.verdict)) {
    return { ok: false, code: 'PARTIAL_OR_UNCHECKED_VERDICT', reason: 'Snapshot entry carries non-cacheable verdict' };
  }
  return { ok: true, code: 'OK', reason: null };
}

function buildSnapshotCacheKey(input = {}) {
  const tenant = validateTenantId(input.tenantId);
  if (!tenant.ok) return tenant;
  if (!isSha256Hex(input.repoDigestSha256) || !isSha256Hex(input.treeHashSha256)) {
    return fail('NOT CHECKED', 'INVALID_DIGEST', 'repoDigestSha256 and treeHashSha256 must be 64-hex SHA-256 digests', { key: null });
  }
  const excludeHash = input.excludeRulesHash === undefined ? EMPTY_SHA256 : input.excludeRulesHash;
  if (!isSha256Hex(excludeHash)) return fail('NOT CHECKED', 'INVALID_DIGEST', 'excludeRulesHash must be a 64-hex SHA-256 digest', { key: null });
  const digest = sha256Parts([
    'cas:v1:snapshot', tenant.tenantHash,
    input.repoDigestSha256.toLowerCase(), input.treeHashSha256.toLowerCase(), excludeHash.toLowerCase(),
  ]);
  const key = `${CACHE_KEY_PREFIX}/snapshots/${tenant.tenantHash}/${digest}`;
  return { ok: true, status: 'PASSED', code: 'OK', key, tenantHash: tenant.tenantHash, digest, version: CACHE_KEY_VERSION };
}

function buildResultCacheKey(input = {}) {
  const tenant = validateTenantId(input.tenantId);
  if (!tenant.ok) return tenant;
  const parsedSnap = parseCacheKey(input.snapshotKey);
  if (!parsedSnap || parsedSnap.kind !== 'snapshots') return fail('BLOCKED', 'INVALID_SNAPSHOT_KEY', 'snapshotKey must be a canonical cas/v1/snapshots key', { key: null });
  if (!timingSafeHexEqual(parsedSnap.tenantHash, tenant.tenantHash)) return fail('BLOCKED', 'CROSS_TENANT_CACHE_VIOLATION', 'snapshotKey belongs to a different tenant', { key: null });
  if (!isSafeIdentifier(input.engineVersion, 64)) return fail('NOT CHECKED', 'INVALID_ENGINE_VERSION', 'engineVersion must be a safe non-empty identifier', { key: null });
  if (!isSafeIdentifier(input.suite, 64)) return fail('NOT CHECKED', 'INVALID_SUITE', 'suite must be a safe non-empty identifier', { key: null });
  if (!isSha256Hex(input.rulesetSha256) || !isSha256Hex(input.configSha256)) {
    return fail('NOT CHECKED', 'INVALID_DIGEST', 'rulesetSha256 and configSha256 must be 64-hex SHA-256 digests', { key: null });
  }
  const digest = sha256Parts([
    'cas:v1:result', tenant.tenantHash, input.snapshotKey,
    input.engineVersion, input.rulesetSha256.toLowerCase(), input.suite, input.configSha256.toLowerCase(),
  ]);
  const key = `${CACHE_KEY_PREFIX}/results/${tenant.tenantHash}/${digest}`;
  return { ok: true, status: 'PASSED', code: 'OK', key, tenantHash: tenant.tenantHash, digest, version: CACHE_KEY_VERSION };
}

function verifyEntryOwnershipAndKey(entry, expectedKey, tenant) {
  if (typeof entry.tenantId !== 'string' && typeof entry.tenantHash !== 'string') return fail('BLOCKED', 'CROSS_TENANT_CACHE_VIOLATION', 'Cache entry is missing tenant ownership metadata');
  if (entry.tenantId !== undefined && !timingSafeStringEqual(entry.tenantId, tenant.tenantId)) return fail('BLOCKED', 'CROSS_TENANT_CACHE_VIOLATION', 'Cache entry tenantId does not match caller tenant');
  if (entry.tenantHash !== undefined && !timingSafeHexEqual(entry.tenantHash, tenant.tenantHash)) return fail('BLOCKED', 'CROSS_TENANT_CACHE_VIOLATION', 'Cache entry tenantHash does not match caller tenant');
  const parsedEntryKey = parseCacheKey(entry.key);
  if (parsedEntryKey && !timingSafeHexEqual(parsedEntryKey.tenantHash, tenant.tenantHash)) return fail('BLOCKED', 'CROSS_TENANT_CACHE_VIOLATION', 'Cache entry key belongs to another tenant');
  if (typeof entry.key !== 'string' || !timingSafeStringEqual(entry.key, expectedKey)) return fail('BLOCKED', 'CACHE_KEY_MISMATCH', 'Cache entry key does not match expected key');
  return { ok: true };
}

function verifyCachedEntryIntegrity(entry, options = {}) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return fail('NOT CHECKED', 'MALFORMED_CACHE_ENTRY', 'Cache entry must be a plain object');
  const tenant = validateTenantId(options.expectedTenantId);
  if (!tenant.ok) return tenant;
  const parsedExpected = parseCacheKey(options.expectedKey);
  if (!parsedExpected) return fail('BLOCKED', 'INVALID_CACHE_KEY', 'expectedKey is not a canonical cas/v1 key');
  if (!timingSafeHexEqual(parsedExpected.tenantHash, tenant.tenantHash)) {
    return fail('BLOCKED', 'CROSS_TENANT_CACHE_VIOLATION', 'expectedKey does not belong to expectedTenantId');
  }
  const ownerCheck = verifyEntryOwnershipAndKey(entry, options.expectedKey, tenant);
  if (!ownerCheck.ok) return ownerCheck;
  const actualDigest = hashPayload(entry.payload);
  if (!actualDigest || !timingSafeHexEqual(actualDigest, entry.payloadSha256)) {
    return fail('BLOCKED', 'PAYLOAD_DIGEST_MISMATCH', 'Cached payload SHA-256 verification failed');
  }
  if (options.expectedEngineVersion !== undefined) {
    if (typeof entry.engineVersion !== 'string' || !entry.engineVersion || !timingSafeStringEqual(entry.engineVersion, String(options.expectedEngineVersion))) {
      return fail('NOT CHECKED', 'ENGINE_VERSION_MISMATCH', 'Cached entry engine version is stale');
    }
  }
  const nowMs = options.nowMs === undefined ? Date.now() : options.nowMs;
  const maxTtlMs = options.maxTtlMs === undefined ? DEFAULT_MAX_TTL_MS : options.maxTtlMs;
  const ttl = isExpiredEntry(entry, nowMs, maxTtlMs);
  if (ttl.expired) return fail('NOT CHECKED', 'CACHE_EXPIRED', 'Cache entry TTL has expired or timestamp is invalid');
  const cacheable = isCacheableResult(entry, parsedExpected.kind);
  if (!cacheable.ok) return fail('NOT CHECKED', cacheable.code, cacheable.reason);
  return { ok: true, status: 'PASSED', code: 'OK', key: options.expectedKey, tenantHash: tenant.tenantHash, verdict: entry.verdict || null, ageMs: ttl.ageMs };
}

function compareLruEvictFirst(a, b) {
  const accessA = Number.isFinite(a.lastAccessedAtMs) ? a.lastAccessedAtMs : a.createdAtMs;
  const accessB = Number.isFinite(b.lastAccessedAtMs) ? b.lastAccessedAtMs : b.createdAtMs;
  if (accessA !== accessB) return accessA - accessB;
  if (a.createdAtMs !== b.createdAtMs) return a.createdAtMs - b.createdAtMs;
  return a.key < b.key ? 1 : (a.key > b.key ? -1 : 0);
}

function planCacheEviction(entries, options = {}) {
  if (!Array.isArray(entries)) return { keep: [], evict: [], reclaimedBytes: 0, totalKeptBytes: 0 };
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const maxBytes = options.maxBytes === undefined ? Infinity : options.maxBytes;
  const maxTtlMs = Number.isFinite(options.maxTtlMs) && options.maxTtlMs > 0 ? options.maxTtlMs : DEFAULT_MAX_TTL_MS;
  const evict = [];
  const live = [];
  let reclaimedBytes = 0;
  for (const entry of entries) {
    const valid = entry && typeof entry === 'object' && typeof entry.key === 'string' && entry.key.length > 0
      && Number.isFinite(entry.sizeBytes) && entry.sizeBytes >= 0 && Number.isFinite(entry.createdAtMs);
    if (!valid) {
      evict.push({ ...(entry && typeof entry === 'object' ? entry : {}), reason: 'INVALID_ENTRY' });
      reclaimedBytes += entry && Number.isFinite(entry.sizeBytes) && entry.sizeBytes > 0 ? entry.sizeBytes : 0;
    } else if (isExpiredEntry(entry, nowMs, maxTtlMs).expired) {
      evict.push({ ...entry, reason: 'TTL_EXPIRED' });
      reclaimedBytes += entry.sizeBytes;
    } else live.push(entry);
  }
  live.sort(compareLruEvictFirst);
  let liveBytes = live.reduce((sum, item) => sum + item.sizeBytes, 0);
  const keep = [];
  for (const item of live) {
    if (liveBytes > maxBytes) { evict.push({ ...item, reason: 'SIZE_BUDGET' }); liveBytes -= item.sizeBytes; reclaimedBytes += item.sizeBytes; }
    else keep.push(item);
  }
  return { keep, evict, reclaimedBytes, totalKeptBytes: liveBytes };
}

module.exports = {
  CACHE_KEY_VERSION, CACHE_KEY_PREFIX, DEFAULT_MAX_TTL_MS, EMPTY_SHA256,
  deriveTenantHash, hashPayload, isCacheableResult, parseCacheKey,
  buildSnapshotCacheKey, buildResultCacheKey, verifyCachedEntryIntegrity, planCacheEviction,
};

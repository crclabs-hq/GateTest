'use strict';

/**
 * Strictly tenant-scoped store for `live_scan_consents` (GT-F.124, schema 16).
 * Runs every query inside `withTenantQuery()` with transaction-local
 * `app.tenant_id` and `app.rls_enforce = 'strict'` (`is_local = true`).
 */

const { assertSchema } = require('./migrate/require-schema');
const { TenantScopeError, normalizeTenantId, withTenantQuery } = require('./tenant-rls');

const LIVE_SCAN_CONSENT_SCHEMA_VERSION = 16;
const MAX_HOST_LENGTH = 253;
const MAX_GRANTED_BY_LENGTH = 320;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const FORBIDDEN_HOST_CHAR_RE = /[\s/:?#@*\\[\]]/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DNS_TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9](?:[a-z0-9-]{0,57}[a-z0-9])?)$/;
const ISO_TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(Z|([+-])(\d{2}):(\d{2}))$/;

function assertTransactionalSql(sql) {
  if (!sql || typeof sql.transaction !== 'function') {
    throw new TenantScopeError('live-scan-consent-store requires a SQL client exposing .transaction().');
  }
}

/** Normalize and validate a bare DNS target hostname; fail closed on invalid inputs. */
function normalizeTargetHost(host) {
  if (typeof host !== 'string') throw new TypeError('targetHost must be a non-empty string.');
  if (CONTROL_CHAR_RE.test(host)) throw new Error('targetHost must not contain control characters.');
  let normalized = host.trim().toLowerCase();
  if (!normalized) throw new Error('targetHost must not be empty.');
  if (FORBIDDEN_HOST_CHAR_RE.test(normalized)) {
    throw new Error('targetHost must be a bare DNS hostname without scheme, path, port, whitespace, or wildcards.');
  }
  if (normalized.endsWith('.')) normalized = normalized.slice(0, -1);
  if (!normalized || normalized.length > MAX_HOST_LENGTH) {
    throw new Error(`targetHost must be between 1 and ${MAX_HOST_LENGTH} characters.`);
  }
  const labels = normalized.split('.');
  if (labels.length < 2 || normalized === 'localhost' || normalized.endsWith('.localhost')) {
    throw new Error('targetHost must be a multi-label non-localhost DNS hostname.');
  }
  if (!labels.every((label) => DNS_LABEL_RE.test(label)) || !DNS_TLD_RE.test(labels[labels.length - 1])) {
    throw new Error('targetHost contains an invalid DNS label or TLD.');
  }
  return normalized;
}

function normalizeGrantedBy(grantedBy) {
  if (grantedBy === null || grantedBy === undefined) return null;
  if (typeof grantedBy !== 'string') throw new TypeError('grantedBy must be a string or null.');
  if (CONTROL_CHAR_RE.test(grantedBy)) throw new Error('grantedBy must not contain control characters.');
  const trimmed = grantedBy.trim();
  return trimmed ? trimmed.slice(0, MAX_GRANTED_BY_LENGTH) : null;
}

function parseOptionalTimestamp(value, label) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new TypeError(`${label} must be a valid Date.`);
    return value.toISOString();
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const m = ISO_TIMESTAMP_RE.exec(trimmed);
    if (m) {
      const [y, mo, d, h, mi, s] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])];
      const tzOk = m[7] === 'Z' || (Number(m[9]) <= 23 && Number(m[10]) <= 59);
      const cal = new Date(Date.UTC(y, mo - 1, d));
      const calOk = mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && h <= 23 && mi <= 59 && s <= 59 && tzOk
        && cal.getUTCFullYear() === y && cal.getUTCMonth() === mo - 1 && cal.getUTCDate() === d;
      const ms = calOk ? Date.parse(trimmed) : NaN;
      if (!Number.isNaN(ms)) return new Date(ms).toISOString();
    }
  }
  throw new TypeError(`${label} must be a valid Date or ISO-8601 timestamp.`);
}

function clampListLimit(raw) {
  const floored = typeof raw === 'boolean' ? NaN : Math.floor(Number(raw));
  return Number.isFinite(floored) && floored >= 1 ? Math.min(floored, MAX_LIST_LIMIT) : DEFAULT_LIST_LIMIT;
}

async function grantLiveScanConsent(sql, { tenantId, targetHost, grantedBy = null, expiresAt = null } = {}) {
  assertTransactionalSql(sql);
  const tenant = normalizeTenantId(tenantId);
  const host = normalizeTargetHost(targetHost);
  const actor = normalizeGrantedBy(grantedBy);
  const expIso = parseOptionalTimestamp(expiresAt, 'expiresAt');
  await assertSchema(LIVE_SCAN_CONSENT_SCHEMA_VERSION);
  const rows = await withTenantQuery(sql, tenant, (tx) => tx`INSERT INTO live_scan_consents
    (tenant_id, target_host, granted_by, expires_at)
    VALUES (${tenant}, ${host}, ${actor}, ${expIso}::timestamptz)
    RETURNING id, tenant_id, target_host, granted_by, created_at, expires_at, revoked_at`);
  if (!Array.isArray(rows) || !rows[0]) {
    throw new Error('grantLiveScanConsent failed closed: INSERT RETURNING returned no rows.');
  }
  return rows[0];
}

async function hasActiveLiveScanConsent(sql, { tenantId, targetHost, now = new Date() } = {}) {
  assertTransactionalSql(sql);
  const tenant = normalizeTenantId(tenantId);
  const host = normalizeTargetHost(targetHost);
  const nowIso = parseOptionalTimestamp(now, 'now');
  if (!nowIso) throw new TypeError('now must be a valid Date or ISO-8601 timestamp.');
  await assertSchema(LIVE_SCAN_CONSENT_SCHEMA_VERSION);
  const rows = await withTenantQuery(sql, tenant, (tx) => tx`SELECT id, target_host, expires_at
    FROM live_scan_consents
    WHERE LOWER(tenant_id) = ${tenant} AND LOWER(target_host) = ${host}
      AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ${nowIso}::timestamptz)
    ORDER BY created_at DESC, id DESC LIMIT 1`, { readOnly: true });
  const consent = Array.isArray(rows) && rows[0] ? rows[0] : null;
  return { active: Boolean(consent), consent };
}

async function revokeLiveScanConsent(sql, { tenantId, targetHost } = {}) {
  assertTransactionalSql(sql);
  const tenant = normalizeTenantId(tenantId);
  const host = normalizeTargetHost(targetHost);
  await assertSchema(LIVE_SCAN_CONSENT_SCHEMA_VERSION);
  const rows = await withTenantQuery(sql, tenant, (tx) => tx`UPDATE live_scan_consents
    SET revoked_at = NOW()
    WHERE LOWER(tenant_id) = ${tenant} AND LOWER(target_host) = ${host} AND revoked_at IS NULL
    RETURNING id, target_host, revoked_at`);
  const list = Array.isArray(rows) ? rows : [];
  return { revokedCount: list.length, ids: list.map((r) => Number(r.id)) };
}

async function listLiveScanConsentsForTenant(sql, tenantId, { includeRevoked = false, limit = DEFAULT_LIST_LIMIT } = {}) {
  assertTransactionalSql(sql);
  const tenant = normalizeTenantId(tenantId);
  const boundedLimit = clampListLimit(limit);
  await assertSchema(LIVE_SCAN_CONSENT_SCHEMA_VERSION);
  const rows = await withTenantQuery(sql, tenant, (tx) => (includeRevoked
    ? tx`SELECT id, tenant_id, target_host, granted_by, created_at, expires_at, revoked_at
      FROM live_scan_consents WHERE LOWER(tenant_id) = ${tenant}
      ORDER BY created_at DESC, id DESC LIMIT ${boundedLimit}`
    : tx`SELECT id, tenant_id, target_host, granted_by, created_at, expires_at, revoked_at
      FROM live_scan_consents WHERE LOWER(tenant_id) = ${tenant} AND revoked_at IS NULL
      ORDER BY created_at DESC, id DESC LIMIT ${boundedLimit}`), { readOnly: true });
  return Array.isArray(rows) ? rows : [];
}

module.exports = {
  LIVE_SCAN_CONSENT_SCHEMA_VERSION,
  normalizeTargetHost,
  grantLiveScanConsent,
  hasActiveLiveScanConsent,
  revokeLiveScanConsent,
  listLiveScanConsentsForTenant,
};

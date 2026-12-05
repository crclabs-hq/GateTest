'use strict';

/**
 * Deterministic tenant shard-key calculator and PostgreSQL declarative
 * range-partition planner for `scan_queue` (GT-S.23).
 *
 * Pure, zero-dependency, fail-closed: invalid identifiers, malformed dates,
 * or corrupted partition metadata always return `{ status: 'not_checked' }`.
 */

const crypto = require('crypto');

const DEFAULT_SHARD_COUNT = 16;
const MIN_SHARD_COUNT = 1;
const MAX_SHARD_COUNT = 1024;
const DEFAULT_TABLE_NAME = 'scan_queue';
const DEFAULT_MONTHS = 3;
const MAX_MONTHS = 60;
const DEFAULT_RETAIN_DAYS = 90;
const MAX_RETAIN_DAYS = 3650;
const MS_PER_DAY = 86_400_000;
const PG_MAX_IDENT_LEN = 63;
const MAX_BASE_TABLE_LEN = 30;
const MAX_PARTITION_NAME_LEN = 38;

const SQL_IDENT_RE = /^[a-z_][a-z0-9_]{0,62}$/;
const SEGMENT_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(Z|[+-]\d{2}:\d{2}))?$/;

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isSafeIdentifier(name, maxLen = PG_MAX_IDENT_LEN) {
  return typeof name === 'string' && name.length > 0 && name.length <= maxLen && SQL_IDENT_RE.test(name);
}

function parseUtcDate(input) {
  if (input instanceof Date) return Number.isFinite(input.getTime()) ? new Date(input.getTime()) : null;
  if (typeof input === 'number') return Number.isFinite(input) ? new Date(input) : null;
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  const match = ISO_DATE_RE.exec(trimmed);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) return null;
  const iso = match[4] === undefined ? `${match[1]}-${match[2]}-${match[3]}T00:00:00.000Z` : trimmed;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms) : null;
}

function extractCanonicalOwner(ownerOrRepo) {
  if (typeof ownerOrRepo !== 'string') return null;
  const trimmed = ownerOrRepo.trim();
  if (!trimmed || /[\s\0]/.test(trimmed)) return null;
  const parts = trimmed.split('/');
  if (parts.length > 2) return null;
  const owner = parts[0].toLowerCase();
  if (!SEGMENT_RE.test(owner) || owner === '.' || owner === '..') return null;
  if (parts.length === 2) {
    const repo = parts[1].toLowerCase();
    if (!SEGMENT_RE.test(repo) || repo === '.' || repo === '..') return null;
  }
  return owner;
}

function validatePartitionSpec(spec) {
  if (!isPlainObject(spec)) return { ok: false, reason: 'invalid-partition-spec' };
  if (!isSafeIdentifier(spec.tableName, MAX_BASE_TABLE_LEN)) return { ok: false, reason: 'invalid-table-name' };
  if (!isSafeIdentifier(spec.partitionName, MAX_PARTITION_NAME_LEN)) return { ok: false, reason: 'invalid-partition-name' };
  if (!spec.partitionName.startsWith(`${spec.tableName}_`)) return { ok: false, reason: 'partition-table-mismatch' };
  const fromDate = parseUtcDate(spec.from);
  const toDate = parseUtcDate(spec.to);
  if (!fromDate || !toDate || fromDate.getTime() >= toDate.getTime()) return { ok: false, reason: 'invalid-partition-range' };
  return {
    ok: true,
    tableName: spec.tableName,
    partitionName: spec.partitionName,
    fromDate,
    toDate,
    fromIso: fromDate.toISOString(),
    toIso: toDate.toISOString(),
  };
}

function buildParentTableSpec(tableName) {
  return {
    action: 'ensure-partitioned-parent-table',
    tableName,
    partitionStrategy: 'RANGE',
    partitionKey: 'created_at',
    primaryKey: ['id', 'created_at'],
    columns: [
      { name: 'id', type: 'BIGSERIAL', nullable: false },
      { name: 'repo_full_name', type: 'TEXT', nullable: false },
      { name: 'owner', type: 'TEXT', nullable: false },
      { name: 'shard_key', type: 'INTEGER', nullable: false },
      { name: 'status', type: 'TEXT', nullable: false, defaultValue: 'queued' },
      { name: 'created_at', type: 'TIMESTAMPTZ', nullable: false, defaultValue: 'NOW()' },
    ],
  };
}

function computeTenantShardKey(ownerOrRepo, options = {}) {
  const fail = (reason) => ({ status: 'not_checked', reason, tenantKey: null, shardId: null, shardCount: null });
  if (!isPlainObject(options)) return fail('invalid-options');
  const shardCount = options.shardCount === undefined ? DEFAULT_SHARD_COUNT : options.shardCount;
  if (!Number.isInteger(shardCount) || shardCount < MIN_SHARD_COUNT || shardCount > MAX_SHARD_COUNT) {
    return fail('invalid-shard-count');
  }
  const tenantKey = extractCanonicalOwner(ownerOrRepo);
  if (!tenantKey) return fail('invalid-owner-or-repo');
  const digestHex = crypto.createHash('sha256').update(tenantKey, 'utf8').digest('hex');
  const shardId = Number(BigInt(`0x${digestHex}`) % BigInt(shardCount));
  return { status: 'ok', tenantKey, shardId, shardCount };
}

function planMonthlyPartitions(options = {}) {
  const fail = (reason) => ({
    status: 'not_checked', reason, tableName: null, partitionBy: null, parentTableSpec: null, partitions: [],
  });
  if (!isPlainObject(options)) return fail('invalid-options');
  const tableName = options.tableName === undefined ? DEFAULT_TABLE_NAME : options.tableName;
  const months = options.months === undefined ? DEFAULT_MONTHS : options.months;
  if (!isSafeIdentifier(tableName, MAX_BASE_TABLE_LEN)) return fail('invalid-table-name');
  if (!Number.isInteger(months) || months < 1 || months > MAX_MONTHS) return fail('invalid-month-count');
  const startDate = parseUtcDate(options.startDate);
  if (!startDate) return fail('invalid-start-date');

  const startYear = startDate.getUTCFullYear();
  const startMonth = startDate.getUTCMonth();
  const partitions = [];
  for (let i = 0; i < months; i += 1) {
    const fromDate = new Date(Date.UTC(startYear, startMonth + i, 1, 0, 0, 0, 0));
    const toDate = new Date(Date.UTC(startYear, startMonth + i + 1, 1, 0, 0, 0, 0));
    const yyyy = String(fromDate.getUTCFullYear()).padStart(4, '0');
    const mm = String(fromDate.getUTCMonth() + 1).padStart(2, '0');
    partitions.push({
      tableName,
      partitionName: `${tableName}_${yyyy}_${mm}`,
      partitionBy: 'RANGE (created_at)',
      year: fromDate.getUTCFullYear(),
      month: fromDate.getUTCMonth() + 1,
      from: fromDate.toISOString(),
      to: toDate.toISOString(),
    });
  }
  return {
    status: 'ok',
    tableName,
    partitionBy: 'RANGE (created_at)',
    migrationHome: 'website/migrations/schema/',
    parentTableSpec: buildParentTableSpec(tableName),
    partitions,
  };
}

function buildPartitionPlan(partitionSpec) {
  const checked = validatePartitionSpec(partitionSpec);
  if (!checked.ok) return { status: 'not_checked', reason: checked.reason, operation: null, operations: [] };
  const { tableName, partitionName, fromIso, toIso } = checked;
  const indexName = `idx_${partitionName}_shard_status_created`;
  if (!isSafeIdentifier(indexName, PG_MAX_IDENT_LEN)) {
    return { status: 'not_checked', reason: 'index-name-too-long', operation: null, operations: [] };
  }
  const indexSpec = {
    indexName,
    tableName: partitionName,
    columns: ['shard_key', 'status', 'created_at'],
    ifNotExists: true,
  };
  const operation = {
    action: 'ensure-range-partition',
    tableName,
    partitionName,
    rangeFrom: fromIso,
    rangeTo: toIso,
    ifNotExists: true,
    indexSpec,
  };
  return {
    status: 'ok',
    tableName,
    partitionName,
    indexName,
    from: fromIso,
    to: toIso,
    migrationHome: 'website/migrations/schema/',
    indexSpec,
    operation,
    operations: [operation],
  };
}

function validateExistingPartitions(existingPartitions) {
  if (!Array.isArray(existingPartitions)) return { ok: false, reason: 'invalid-existing-partitions' };
  const validated = [];
  const seen = new Set();
  for (let i = 0; i < existingPartitions.length; i += 1) {
    const check = validatePartitionSpec(existingPartitions[i]);
    if (!check.ok) return { ok: false, reason: `invalid-partition-${i}:${check.reason}` };
    if (seen.has(check.partitionName)) return { ok: false, reason: `duplicate-partition:${check.partitionName}` };
    seen.add(check.partitionName);
    validated.push(check);
  }
  validated.sort((a, b) => a.fromDate.getTime() - b.fromDate.getTime() || a.partitionName.localeCompare(b.partitionName));
  return { ok: true, validated };
}

function planPartitionRetentionDrop(options = {}) {
  const fail = (reason) => ({ status: 'not_checked', reason, dropCandidates: [], retained: [], operations: [] });
  if (!isPlainObject(options)) return fail('invalid-options');
  const retainDays = options.retainDays === undefined ? DEFAULT_RETAIN_DAYS : options.retainDays;
  if (!Number.isInteger(retainDays) || retainDays < 1 || retainDays > MAX_RETAIN_DAYS) return fail('invalid-retain-days');
  const nowDate = options.now === undefined ? new Date() : parseUtcDate(options.now);
  if (!nowDate) return fail('invalid-now-date');
  const listCheck = validateExistingPartitions(options.existingPartitions);
  if (!listCheck.ok) return fail(listCheck.reason);

  const nowMs = nowDate.getTime();
  const cutoffMs = nowMs - retainDays * MS_PER_DAY;
  const currentMonthStartMs = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), 1, 0, 0, 0, 0);
  const dropCandidates = [];
  const retained = [];
  const operations = [];

  for (const part of listCheck.validated) {
    const isExpired = part.toDate.getTime() <= cutoffMs && part.toDate.getTime() <= currentMonthStartMs && part.fromDate.getTime() < nowMs;
    if (isExpired) {
      const operation = {
        action: 'detach-and-drop-partition',
        tableName: part.tableName,
        partitionName: part.partitionName,
        concurrently: true,
        ifExists: true,
      };
      dropCandidates.push({
        tableName: part.tableName,
        partitionName: part.partitionName,
        from: part.fromIso,
        to: part.toIso,
        operation,
      });
      operations.push(operation);
    } else {
      retained.push({ tableName: part.tableName, partitionName: part.partitionName, from: part.fromIso, to: part.toIso });
    }
  }
  return {
    status: 'ok',
    now: nowDate.toISOString(),
    cutoff: new Date(cutoffMs).toISOString(),
    retainDays,
    migrationHome: 'website/migrations/schema/',
    dropCandidates,
    retained,
    operations,
  };
}

module.exports = {
  DEFAULT_SHARD_COUNT,
  MIN_SHARD_COUNT,
  MAX_SHARD_COUNT,
  DEFAULT_TABLE_NAME,
  DEFAULT_MONTHS,
  DEFAULT_RETAIN_DAYS,
  computeTenantShardKey,
  planMonthlyPartitions,
  buildPartitionPlan,
  planPartitionRetentionDrop,
};

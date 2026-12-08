'use strict';
/** finding_labels & finding_label_rejects store (ADR-025 stage 2, migration 0017; zero DDL). */

const { assertSchema } = require('./migrate/require-schema');
const { scopeOf } = require('./scan-finding-ids-store');
const { parseNearby, evidenceWeight } = require('../../../src/core/finding-labels-contract');

const SCHEMA_VERSION = 17;
const RETENTION_DAYS = 400;
const REJECT_RETENTION_DAYS = 30;
const REJECT_REASONS = new Set(['malformed_json', 'schema_invalid', 'stale_batch', 'unknown_finding_id', 'finding_mismatch', 'payload_too_large', 'invalid_signature', 'rejected']);

async function requireSql(sql, fn) {
  if (typeof sql !== 'function') throw new Error(`${fn}: sql is required`);
  await assertSchema(SCHEMA_VERSION);
}

async function recordFindingLabels(sql, batch) {
  await requireSql(sql, 'recordFindingLabels');
  const s = scopeOf(batch.host, batch.repository);
  const labels = Array.isArray(batch.labels) ? batch.labels : [];
  const uniqueIds = [...new Set(labels.map((l) => l.findingId))];
  const found = uniqueIds.length === 0 ? [] : await sql`
    SELECT finding_id AS "findingId", pr_number AS "prNumber", rule, file, line, trusted FROM scan_finding_ids
    WHERE tenant = ${s.tenant} AND host = ${s.host} AND repository = ${s.repository}
      AND finding_id = ANY(${uniqueIds}::text[])`;
  const byId = new Map((found || []).map((r) => [r.findingId, r]));
  const unknownIds = uniqueIds.filter((id) => !byId.has(id));
  if (unknownIds.length > 0) return { ok: false, code: 'unknown_finding_id', unknownIds };

  const mismatchedIds = [...new Set(labels.filter((l) => {
    const r = byId.get(l.findingId);
    const prBad = batch.prNumber !== undefined && batch.prNumber !== null && r.prNumber !== null && r.prNumber !== undefined && batch.prNumber !== Number(r.prNumber);
    return prBad || (l.rule !== undefined && l.rule !== r.rule) || (l.file !== undefined && l.file !== r.file) || (l.line !== undefined && l.line !== r.line);
  }).map((l) => l.findingId))];
  if (mismatchedIds.length > 0) return { ok: false, code: 'finding_mismatch', mismatchedIds };

  let accepted = 0;
  let duplicates = 0;
  for (const l of labels) {
    const weight = evidenceWeight(l.evidence, byId.get(l.findingId).trusted === true);
    const inserted = await sql`
      INSERT INTO finding_labels (finding_id, tenant, host, repository, merge_sha, label, evidence, nearby, reason, weight, emitted_at, check_state)
      VALUES (${l.findingId}, ${s.tenant}, ${s.host}, ${s.repository}, ${batch.mergeSha}, ${l.label},
        ${l.evidence}, ${parseNearby(l.evidence)}, ${typeof l.reason === 'string' ? l.reason : null}, ${weight}, ${batch.emittedAt}, 'checked')
      ON CONFLICT (finding_id, evidence) DO NOTHING RETURNING finding_id`;
    if (inserted && inserted.length > 0) accepted += 1; else duplicates += 1;
  }
  return { ok: true, accepted, duplicates, total: labels.length };
}

async function recordLabelReject(sql, { host, repository, reason }) {
  await requireSql(sql, 'recordLabelReject');
  const { tenant } = scopeOf(host, repository);
  await sql`INSERT INTO finding_label_rejects (reason, tenant) VALUES (${REJECT_REASONS.has(reason) ? reason : 'rejected'}, ${tenant || 'unknown'})`;
}

async function listFindingLabels(sql, { host, repository, findingId } = {}) {
  await requireSql(sql, 'listFindingLabels');
  const s = scopeOf(host, repository);
  const fid = findingId || null;
  return (await sql`
    SELECT id, finding_id AS "findingId", tenant, host, repository, merge_sha AS "mergeSha",
           label, evidence, nearby, reason, weight, received_at AS "receivedAt", emitted_at AS "emittedAt", check_state AS "checkState"
    FROM finding_labels
    WHERE tenant = ${s.tenant} AND host = ${s.host} AND repository = ${s.repository} AND (${fid}::text IS NULL OR finding_id = ${fid})
    ORDER BY received_at DESC, id DESC`) || [];
}

const assertPositiveDays = (d) => { if (!Number.isInteger(d) || d < 1) throw new RangeError('prune days must be a positive integer'); };
const MAX_AGG_WINDOW_DAYS = 365;
const MAX_AGG_LIMIT = 100000;
const assertIntRange = (v, min, max, name) => {
  if (!Number.isInteger(v) || v < min || v > max) throw new RangeError(`${name} must be an integer between ${min} and ${max}`);
};

async function listLabelsForShadowAggregation(sql, { windowDays = 90, limit = 50000 } = {}) {
  assertIntRange(windowDays, 1, MAX_AGG_WINDOW_DAYS, 'windowDays');
  assertIntRange(limit, 1, MAX_AGG_LIMIT, 'limit');
  await requireSql(sql, 'listLabelsForShadowAggregation');
  const raw = (await sql`
    SELECT fl.finding_id AS "findingId", sf.rule AS "ruleId", sf.module AS "moduleId",
           fl.tenant, fl.host, fl.repository, fl.merge_sha AS "mergeSha",
           fl.label, fl.evidence, fl.nearby, fl.reason, fl.weight,
           fl.received_at AS "receivedAt", fl.emitted_at AS "emittedAt",
           fl.check_state AS "checkState", sf.trusted
    FROM finding_labels fl
    INNER JOIN scan_finding_ids sf ON sf.finding_id = fl.finding_id
    WHERE fl.received_at >= NOW() - (${windowDays} * INTERVAL '1 day')
    ORDER BY fl.received_at ASC, fl.id ASC
    LIMIT ${limit + 1}`) || [];
  const truncated = raw.length > limit;
  return { rows: truncated ? raw.slice(0, limit) : raw, truncated };
}

async function pruneFindingLabels(sql, days = RETENTION_DAYS) {
  assertPositiveDays(days);
  await requireSql(sql, 'pruneFindingLabels');
  const rows = await sql`DELETE FROM finding_labels WHERE received_at < NOW() - (${days} * INTERVAL '1 day') RETURNING id`;
  return rows ? rows.length : 0;
}

async function pruneLabelRejects(sql, days = REJECT_RETENTION_DAYS) {
  assertPositiveDays(days);
  await requireSql(sql, 'pruneLabelRejects');
  const rows = await sql`DELETE FROM finding_label_rejects WHERE received_at < NOW() - (${days} * INTERVAL '1 day') RETURNING id`;
  return rows ? rows.length : 0;
}

module.exports = {
  recordFindingLabels, recordLabelReject, listFindingLabels, listLabelsForShadowAggregation,
  pruneFindingLabels, pruneLabelRejects, scopeOf,
  SCHEMA_VERSION, RETENTION_DAYS, REJECT_RETENTION_DAYS, REJECT_REASONS, MAX_AGG_WINDOW_DAYS, MAX_AGG_LIMIT,
};

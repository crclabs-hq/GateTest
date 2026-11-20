'use strict';
/**
 * scan_finding_ids (ADR-025 stage 1): the ids a Merjax callback listed, per tenant.
 *
 * The table is owned by website/migrations/schema/0006 (ADR-003): this file runs no DDL and asks
 * assertSchema(SCHEMA_VERSION), which throws schema_not_checked when the database is behind.
 * Every read is scoped by (tenant, host, repository): one repository can never read another's ids.
 * Tenant is the repository owner, lowercased. Retention: RETENTION_DAYS, pruned by pruneFindingIds.
 */

const { assertSchema } = require('./migrate/require-schema');

const SCHEMA_VERSION = 6;
const RETENTION_DAYS = 120;

/** The scope every row and read carries. */
function scopeOf(host, repository) {
  const repo = String(repository || '').toLowerCase();
  const slash = repo.indexOf('/');
  return { tenant: slash > 0 ? repo.slice(0, slash) : repo, host: String(host || '').toLowerCase(), repository: repo };
}

/**
 * Write one row per listed finding. Idempotent: a finding id already stored is left alone.
 * @param {Function} sql
 * @param {{host:string, repository:string, sha:string, eventId?:string|null, scanId?:string|null, prNumber?:number|null,
 *   trusted:boolean, findings:{findingId:string, rule:string, module:string, file:string, line:number|null, severity?:string}[]}} scan
 * @returns {Promise<number>} rows offered (rows already present are skipped by the database)
 */
async function recordFindingIds(sql, scan) {
  if (typeof sql !== 'function') throw new Error('recordFindingIds: sql is required');
  await assertSchema(SCHEMA_VERSION);
  const { tenant, host, repository } = scopeOf(scan.host, scan.repository);
  const eventId = scan.eventId || null;
  const scanId = scan.scanId || null;
  const prNumber = Number.isInteger(scan.prNumber) ? scan.prNumber : null;
  for (const f of scan.findings) {
    const line = Number.isInteger(f.line) ? f.line : null;
    await sql`
      INSERT INTO scan_finding_ids
        (finding_id, scan_id, event_id, tenant, host, repository, sha, pr_number, rule, module, file, line, severity, trusted)
      VALUES
        (${f.findingId}, ${scanId}, ${eventId}, ${tenant}, ${host}, ${repository}, ${String(scan.sha || '')}, ${prNumber},
         ${f.rule}, ${f.module}, ${f.file}, ${line}, ${f.severity || 'error'}, ${scan.trusted === true})
      ON CONFLICT (finding_id) DO NOTHING
    `;
  }
  return scan.findings.length;
}

/** One stored id, or null when this repository did not receive it. */
async function readFindingId(sql, { host, repository, findingId }) {
  if (typeof sql !== 'function') throw new Error('readFindingId: sql is required');
  await assertSchema(SCHEMA_VERSION);
  const s = scopeOf(host, repository);
  const rows = await sql`
    SELECT finding_id AS "findingId", event_id AS "eventId", sha, pr_number AS "prNumber", rule, module, file, line, severity, trusted
    FROM scan_finding_ids
    WHERE finding_id = ${findingId} AND tenant = ${s.tenant} AND host = ${s.host} AND repository = ${s.repository}
  `;
  return rows && rows[0] ? rows[0] : null;
}

/** Every stored id for a repository's pull request. */
async function listFindingIds(sql, { host, repository, prNumber }) {
  if (typeof sql !== 'function') throw new Error('listFindingIds: sql is required');
  await assertSchema(SCHEMA_VERSION);
  const s = scopeOf(host, repository);
  const rows = await sql`
    SELECT finding_id AS "findingId", sha, rule, file, line FROM scan_finding_ids
    WHERE tenant = ${s.tenant} AND host = ${s.host} AND repository = ${s.repository} AND pr_number = ${prNumber}
    ORDER BY file, line, finding_id
  `;
  return rows || [];
}

/** Delete rows older than the retention window. @returns {Promise<number>} rows deleted */
async function pruneFindingIds(sql, days = RETENTION_DAYS) {
  if (typeof sql !== 'function') throw new Error('pruneFindingIds: sql is required');
  await assertSchema(SCHEMA_VERSION);
  const rows = await sql`
    DELETE FROM scan_finding_ids WHERE created_at < NOW() - (${Number(days)} * INTERVAL '1 day') RETURNING finding_id
  `;
  return rows ? rows.length : 0;
}

module.exports = { recordFindingIds, readFindingId, listFindingIds, pruneFindingIds, scopeOf, SCHEMA_VERSION, RETENTION_DAYS };

'use strict';
/**
 * The scan supervisor's whole database surface (ADR-010): five SECURITY DEFINER
 * functions (infra/postgres/gatetest-scan-role.sql), each after the claim bound to
 * the claim token the claim returned. The role has no table right, so nothing
 * here can be widened by editing a statement: the database refuses it.
 */

function dbApi(sql, concurrency = 1) {
  return {
    /** @returns {Promise<{state:'idle'|'deferred'|'claimed', job?:object}>} */
    async claim() {
      const rows = await sql`SELECT * FROM public.scan_worker_claim(${concurrency}::int)`;
      const r = Array.isArray(rows) ? rows[0] : null;
      if (!r) return { state: 'idle' };
      if (r.outcome === 'at-cap') return { state: 'deferred' };
      const { outcome, ...job } = r; // eslint-disable-line no-unused-vars
      return { state: 'claimed', job };
    },
    async heartbeat(job) {
      const rows = await sql`SELECT public.scan_worker_heartbeat(${job.id}::bigint, ${job.claim_token}) AS ok`;
      return Boolean(rows[0] && rows[0].ok);
    },
    /** The job's own credential: { token, expires_at } or null. */
    async credential(job) {
      const rows = await sql`SELECT token, expires_at FROM public.scan_worker_credential(${job.id}::bigint, ${job.claim_token})`;
      return rows[0] || null;
    },
    /** outcome: 'done' (result stored) | 'retry' | 'dead'. Returns whether this claim still held the row. */
    async finish(job, outcome, result, error) {
      const json = result === undefined || result === null ? null : JSON.stringify(result);
      const rows = await sql`SELECT public.scan_worker_finish(${job.id}::bigint, ${job.claim_token}, ${outcome}, ${json}::jsonb, ${error || null}) AS ok`;
      return Boolean(rows[0] && rows[0].ok);
    },
  };
}

module.exports = { dbApi };

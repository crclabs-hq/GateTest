'use strict';

/**
 * Stored-scan binding for the hosted-MCP-key and admin /api/scan/fix paths
 * (GT-F.303 / GT-F.291, KI 246 / KI 232). Refuses client-supplied
 * originalFileContents, runtimeEvents, and originalFindingsByModule; requires a
 * completed stored scan bound to repoUrl; fails closed on DB/lookup errors.
 */

const { canonicalRepo } = require('./paid-session');
const { planPaidFix, buildPaidInput } = require('./paid-fix-worklist');

const UNTRUSTED_CLIENT_FIELDS = Object.freeze([
  'originalFileContents',
  'runtimeEvents',
  'originalFindingsByModule',
]);

function findUntrustedClientFields(body) {
  if (!body || typeof body !== 'object') return [];
  return UNTRUSTED_CLIENT_FIELDS.filter((k) => body[k] !== undefined && body[k] !== null);
}

/**
 * Read a completed stored scan by `scanId` (`scans.id` or `scans.session_id`)
 * and/or `sessionId` (`scans.session_id`). Never throws.
 */
async function loadStoredScanByRef(sql, ref) {
  if (typeof sql !== 'function') return { state: 'not_checked', reason: 'no_database' };
  const scanId = ref && typeof ref.scanId === 'string' ? ref.scanId.trim() : '';
  const sessionId = ref && typeof ref.sessionId === 'string' ? ref.sessionId.trim() : '';
  if (!scanId && !sessionId) return { state: 'not_checked', reason: 'missing_scan_ref' };
  let rows;
  try {
    if (scanId && sessionId && scanId !== sessionId) {
      rows = await sql`SELECT repo_url, status, results FROM scans WHERE id = ${scanId} AND session_id = ${sessionId} LIMIT 1`;
    } else if (scanId) {
      rows = await sql`SELECT repo_url, status, results FROM scans WHERE id = ${scanId} OR session_id = ${scanId} LIMIT 1`;
    } else {
      rows = await sql`SELECT repo_url, status, results FROM scans WHERE session_id = ${sessionId} LIMIT 1`;
    }
  } catch (err) { // error-ok: an unreadable store is "not checked", reported by the caller
    console.warn('[fix-stored-binding] stored scan read failed:', err instanceof Error ? err.name : 'error');
    return { state: 'not_checked', reason: 'store_unreadable' };
  }
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row) return { state: 'not_checked', reason: 'no_stored_scan' };
  if (row.status !== 'completed') return { state: 'not_checked', reason: 'scan_not_complete' };
  let results = row.results;
  if (typeof results === 'string') {
    try { results = JSON.parse(results); } catch { return { state: 'not_checked', reason: 'store_unreadable' }; } // error-ok: reported as not_checked
  }
  if (!Array.isArray(results)) return { state: 'not_checked', reason: 'store_unreadable' };
  const repo = canonicalRepo(row.repo_url);
  return { state: 'found', repoKey: repo ? repo.key : null, modules: results };
}

function errorCodeForPlanFailure(planned) {
  if (planned.status === 503) return 'fix_stored_scan_not_checked';
  const reason = planned.body && planned.body.reason;
  if (reason === 'scan_other_repo') return 'repo_target_mismatch';
  if (reason === 'no_valid_findings') return 'fix_finding_not_in_stored_scan';
  return 'invalid_request';
}

async function bindStoredScanFix({ sql, input, repoUrl, tier }) {
  const b = input && typeof input === 'object' ? input : {};
  const refusedFields = findUntrustedClientFields(b);
  if (refusedFields.length > 0) {
    return {
      ok: false,
      status: 400,
      body: {
        status: 'refused',
        reason: 'client_fields_refused',
        code: 'fix_client_fields_refused',
        error: 'Client-supplied originalFileContents, runtimeEvents, and originalFindingsByModule are not accepted on this fix path. Bind the request to a stored scan instead.',
        refusedFields,
      },
    };
  }
  const scanId = typeof b.scanId === 'string' ? b.scanId.trim() : '';
  const sessionId = typeof b.sessionId === 'string' ? b.sessionId.trim() : '';
  if (!scanId && !sessionId) {
    return {
      ok: false,
      status: 400,
      body: {
        status: 'refused',
        reason: 'stored_scan_required',
        code: 'fix_stored_scan_required',
        error: 'A stored scanId or sessionId is required to run /api/scan/fix; client-supplied issues without a stored scan are refused.',
      },
    };
  }
  const target = canonicalRepo(repoUrl);
  if (!target) {
    return {
      ok: false,
      status: 400,
      body: { status: 'refused', reason: 'target_invalid', code: 'repo_url_invalid', error: 'The repository URL is not a valid address.' },
    };
  }
  const loaded = await loadStoredScanByRef(sql, { scanId, sessionId });
  const planned = planPaidFix(loaded, target.key, { findingIds: b.findingIds, issues: Array.isArray(b.issues) ? b.issues : undefined });
  if (!planned.ok) {
    return { ok: false, status: planned.status, headers: planned.headers, body: { ...planned.body, code: errorCodeForPlanFailure(planned) } };
  }
  const resolvedTier = typeof tier === 'string' && tier.trim() ? tier.trim() : 'full';
  return { ok: true, plan: planned, input: buildPaidInput(b, planned, resolvedTier), targetKey: target.key };
}

module.exports = { UNTRUSTED_CLIENT_FIELDS, findUntrustedClientFields, loadStoredScanByRef, bindStoredScanFix };

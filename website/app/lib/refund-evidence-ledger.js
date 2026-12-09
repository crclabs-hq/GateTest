'use strict';

/**
 * Server-side Transaction & Delivery Evidence Ledger wrapping `audit-log-store.js`.
 * Fails closed on forbidden privacy fields, missing/non-integer/duplicate row IDs,
 * missing/broken hashes, global chain breaks across `[minId..maxId]`, and truncated
 * event histories.
 *
 * KNOWN LIMIT (inherited from `audit-log-store.js:95-98`): the PostgreSQL `audit_log`
 * chain tail is not externally anchored. `verifyChain` proves no row was altered or
 * removed inside the verified span, but deletion of the newest rows after the verified
 * span is undetected until external tail anchoring is added.
 */

const auditLog = require('./audit-log-store');
const {
  EVIDENCE_ACTIONS,
  sanitizeEvidenceMetadata,
  evaluateRefundEligibility,
  buildDisputeEvidencePacket,
} = require('./refund-eligibility');

const VALID_ACTIONS = new Set(Object.values(EVIDENCE_ACTIONS));
const EVIDENCE_LIMIT = 1000;
const POSITIVE_INT_RE = /^[1-9]\d*$/;

function parseRowId(v) {
  if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 1 ? v : null;
  if (typeof v === 'string') {
    const trimmed = v.trim();
    if (!POSITIVE_INT_RE.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

async function recordEvidenceEvent(sql, { actor, action, resourceType = 'scan', resourceId, metadata = {}, safe = false, hmacSecret, auditStore = auditLog }) {
  if (!VALID_ACTIONS.has(action)) {
    throw new Error(`unknown evidence action "${action}"`);
  }
  const cleanMetadata = sanitizeEvidenceMetadata(metadata, { strict: true, hmacSecret });
  const payload = { actor, action, resourceType, resourceId, metadata: cleanMetadata };
  return safe ? auditStore.recordEventSafe(sql, payload) : auditStore.recordEvent(sql, payload);
}

/**
 * Load all hash-chained evidence events for a scoped `(resourceType, scanId)` in
 * ascending integer-ID order, verify every row's SHA-256 `row_hash`, and verify the
 * spanning global `audit_log` chain `[minId..maxId]` via `auditStore.verifyChain`.
 * Missing/non-integer/duplicate IDs, missing hashes, or any global chain verification
 * failure fail closed (`hashIntact = false`). Inherits the `audit-log-store.js`
 * unanchored-tail known limit (newest-row tail deletion is not externally anchored).
 */
async function loadScanEvidence(sql, scanId, { auditStore = auditLog, limit = EVIDENCE_LIMIT, resourceType = 'scan' } = {}) {
  if (typeof scanId !== 'string' || scanId.trim().length === 0) throw new Error('scanId is required');
  if (typeof resourceType !== 'string' || resourceType.trim().length === 0) throw new Error('resourceType is required');
  const effectiveLimit = Math.min(Math.max(parseInt(limit, 10) || EVIDENCE_LIMIT, 1), EVIDENCE_LIMIT);
  const rows = await auditStore.listEvents(sql, { resourceType, resourceId: scanId, limit: effectiveLimit });
  const truncated = rows.length >= effectiveLimit;
  const hasNullRow = rows.some((r) => !r || typeof r !== 'object');
  const scopedRows = hasNullRow
    ? []
    : rows.filter((r) => r.resource_type === resourceType && r.resource_id === scanId);
  const parsedIds = scopedRows.map((r) => parseRowId(r.id));
  const hasInvalidId = parsedIds.some((id) => id === null);
  const hasDuplicateId = !hasInvalidId && new Set(parsedIds).size !== parsedIds.length;
  const events = hasInvalidId
    ? [...scopedRows]
    : [...scopedRows].sort((a, b) => parseRowId(a.id) - parseRowId(b.id));

  let hashIntact = !hasNullRow && !hasInvalidId && !hasDuplicateId;
  let prevRow = null;
  if (hashIntact) {
    for (const row of events) {
      if (typeof row.prev_hash !== 'string' || !row.prev_hash || typeof row.row_hash !== 'string' || !row.row_hash || row.metadata == null || typeof row.metadata !== 'object' || Array.isArray(row.metadata)) {
        hashIntact = false;
        break;
      }
      if (prevRow && parseRowId(row.id) === parseRowId(prevRow.id) + 1 && row.prev_hash !== prevRow.row_hash) {
        hashIntact = false;
        break;
      }
      const expected = auditStore.computeRowHash(row.prev_hash, {
        actor: row.actor, action: row.action, resourceType: row.resource_type, resourceId: row.resource_id, metadata: row.metadata,
      });
      if (expected !== row.row_hash) {
        hashIntact = false;
        break;
      }
      prevRow = row;
    }
  }

  if (hashIntact && events.length > 0) {
    if (typeof auditStore.verifyChain !== 'function') {
      hashIntact = false;
    } else {
      const fromId = parseRowId(events[0].id);
      const toId = parseRowId(events[events.length - 1].id);
      try {
        const chainCheck = await auditStore.verifyChain(sql, { fromId, toId });
        if (!chainCheck || chainCheck.ok !== true || !Number.isInteger(chainCheck.rowsChecked) || chainCheck.rowsChecked < events.length) {
          hashIntact = false;
        }
      } catch {
        hashIntact = false;
      }
    }
  }

  return { scanId, events, hashIntact, truncated };
}

/**
 * Assess a customer refund or re-run claim against PostgreSQL evidence.
 * Fails closed to HUMAN_LEGAL_REVIEW (with NO dispute rebuttal packet) whenever
 * hash chain integrity is broken or the event history was truncated.
 */
async function assessRefundClaim(sql, scanId, claim = {}, { auditStore = auditLog, resourceType = 'scan' } = {}) {
  const { events, hashIntact, truncated } = await loadScanEvidence(sql, scanId, { auditStore, resourceType });
  if (!hashIntact || truncated) {
    return {
      scanId,
      hashIntact,
      truncated,
      eventCount: events.length,
      evaluation: {
        decision: 'HUMAN_LEGAL_REVIEW',
        reason: !hashIntact ? 'LEDGER_INTEGRITY_FAILED' : 'LEDGER_HISTORY_TRUNCATED',
        recommendedAction: !hashIntact
          ? 'Audit hash chain verification failed; do not auto-refuse or submit a dispute packet until an engineer investigates.'
          : 'Scan event history exceeded query limit; inspect full PostgreSQL audit trail manually before deciding.',
        policyRef: '/legal/refunds#scan-did-not-complete',
        abuseFlag: false,
        summary: { delivered: false, hasConsentRecord: false, b2bInTrade: false, immediateConsent: false, deliveryCount: 0 },
        deliveryProof: [],
      },
      disputePacket: null,
    };
  }
  const evaluation = evaluateRefundEligibility(events, claim);
  const disputePacket = evaluation.decision === 'DOES_NOT_QUALIFY'
    ? buildDisputeEvidencePacket(events, { ...(claim || {}), scanId })
    : null;
  return {
    scanId,
    hashIntact,
    truncated,
    eventCount: events.length,
    evaluation,
    disputePacket,
  };
}

module.exports = {
  EVIDENCE_ACTIONS,
  recordEvidenceEvent,
  loadScanEvidence,
  assessRefundClaim,
};

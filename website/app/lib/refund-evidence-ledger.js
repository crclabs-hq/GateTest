'use strict';

/**
 * Server-side Transaction & Delivery Evidence Ledger wrapping `audit-log-store.js`.
 * Fails closed on forbidden privacy fields, missing/broken hashes, contiguous
 * chain breaks, and truncated event histories.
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

async function recordEvidenceEvent(sql, { actor, action, resourceType = 'scan', resourceId, metadata = {}, safe = false, auditStore = auditLog }) {
  if (!VALID_ACTIONS.has(action)) {
    throw new Error(`unknown evidence action "${action}"`);
  }
  const cleanMetadata = sanitizeEvidenceMetadata(metadata, { strict: true });
  const payload = { actor, action, resourceType, resourceId, metadata: cleanMetadata };
  return safe ? auditStore.recordEventSafe(sql, payload) : auditStore.recordEvent(sql, payload);
}

/**
 * Load all hash-chained evidence events for a scan/order ID in deterministic
 * chronological order and verify EVERY row's hash and contiguous prev_hash linkage.
 * Missing hashes fail closed (`hashIntact = false`).
 */
const parseRowId = (v) => (v !== null && v !== undefined && v !== '' && Number.isInteger(Number(v)) ? Number(v) : null);

async function loadScanEvidence(sql, scanId, { auditStore = auditLog, limit = EVIDENCE_LIMIT } = {}) {
  if (typeof scanId !== 'string' || scanId.trim().length === 0) throw new Error('scanId is required');
  const effectiveLimit = Math.min(Math.max(parseInt(limit, 10) || EVIDENCE_LIMIT, 1), EVIDENCE_LIMIT);
  const rows = await auditStore.listEvents(sql, { resourceId: scanId, limit: effectiveLimit });
  const truncated = rows.length >= effectiveLimit;
  const hasNullRow = rows.some((r) => !r || typeof r !== 'object');
  const events = hasNullRow ? [] : [...rows].sort((a, b) => {
    const idA = parseRowId(a.id);
    const idB = parseRowId(b.id);
    if (idA !== null && idB !== null && idA !== idB) return idA - idB;
    return new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime();
  });

  let hashIntact = !hasNullRow;
  let prevRow = null;
  for (const row of events) {
    if (typeof row.prev_hash !== 'string' || !row.prev_hash || typeof row.row_hash !== 'string' || !row.row_hash || row.metadata == null || typeof row.metadata !== 'object' || Array.isArray(row.metadata)) {
      hashIntact = false;
      break;
    }
    const prevId = prevRow ? parseRowId(prevRow.id) : null;
    const curId = parseRowId(row.id);
    if (prevId !== null && curId !== null && curId === prevId + 1 && row.prev_hash !== prevRow.row_hash) {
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

  return { scanId, events, hashIntact, truncated };
}

/**
 * Assess a customer refund or re-run claim against PostgreSQL evidence.
 * Fails closed to HUMAN_LEGAL_REVIEW (with NO dispute rebuttal packet) whenever
 * hash chain integrity is broken or the event history was truncated.
 */
async function assessRefundClaim(sql, scanId, claim = {}, { auditStore = auditLog } = {}) {
  const { events, hashIntact, truncated } = await loadScanEvidence(sql, scanId, { auditStore });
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

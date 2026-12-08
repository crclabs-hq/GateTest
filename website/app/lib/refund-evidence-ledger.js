'use strict';

/**
 * Server-side Transaction & Delivery Evidence Ledger.
 *
 * Wraps the existing cryptographic hash-chained PostgreSQL `audit_log` store
 * (`audit-log-store.js`, 7-year retention) with strict anti-keylogging /
 * PII-scrubbing sanitisation and deterministic refund-eligibility + Stripe
 * chargeback evidence packet generation.
 *
 * Privacy guarantee: NEVER logs raw keystrokes, form inputs, passwords,
 * source code, secrets, or unhashed IP/email addresses.
 */

const auditLog = require('./audit-log-store');
const {
  EVIDENCE_ACTIONS,
  sanitizeEvidenceMetadata,
  evaluateRefundEligibility,
  buildDisputeEvidencePacket,
} = require('./refund-eligibility');

const VALID_ACTIONS = new Set(Object.values(EVIDENCE_ACTIONS));

/**
 * Record one tamper-evident legal/delivery evidence event into `audit_log`.
 * Fails closed on unknown action names or forbidden privacy keys (keystrokes, secrets, raw code).
 */
async function recordEvidenceEvent(sql, { actor, action, resourceType = 'scan', resourceId, metadata = {}, safe = false, auditStore = auditLog }) {
  if (!VALID_ACTIONS.has(action)) {
    throw new Error(`unknown evidence action "${action}"`);
  }
  const cleanMetadata = sanitizeEvidenceMetadata(metadata, { strict: true });
  const payload = { actor, action, resourceType, resourceId, metadata: cleanMetadata };
  return safe ? auditStore.recordEventSafe(sql, payload) : auditStore.recordEvent(sql, payload);
}

/**
 * Load all hash-chained evidence events for a given scan/order resource ID
 * in chronological order and verify each row's cryptographic hash chain linkage
 * where contiguous prev_hash links exist.
 */
async function loadScanEvidence(sql, scanId, { auditStore = auditLog } = {}) {
  if (typeof scanId !== 'string' || scanId.trim().length === 0) {
    throw new Error('scanId is required');
  }
  const rows = await auditStore.listEvents(sql, { resourceId: scanId, limit: 500 });
  const events = [...rows].reverse();
  let hashIntact = true;
  for (const row of events) {
    if (row.prev_hash && row.row_hash && typeof row.actor === 'string' && typeof row.action === 'string') {
      const expected = auditStore.computeRowHash(row.prev_hash, {
        actor: row.actor,
        action: row.action,
        resourceType: row.resource_type,
        resourceId: row.resource_id,
        metadata: row.metadata || {},
      });
      if (expected !== row.row_hash) {
        hashIntact = false;
        break;
      }
    }
  }
  return { scanId, events, hashIntact };
}

/**
 * Assess a customer refund or re-run claim against real PostgreSQL evidence
 * and automatically attach a Stripe Chargeback Dispute Evidence Packet when
 * the claim does not qualify.
 */
async function assessRefundClaim(sql, scanId, claim = {}, { auditStore = auditLog } = {}) {
  const { events, hashIntact } = await loadScanEvidence(sql, scanId, { auditStore });
  const evaluation = evaluateRefundEligibility(events, claim);
  const disputePacket = evaluation.decision === 'DOES_NOT_QUALIFY'
    ? buildDisputeEvidencePacket(events, { ...claim, scanId })
    : null;
  return {
    scanId,
    hashIntact,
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

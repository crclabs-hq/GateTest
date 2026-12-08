'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { computeRowHash } = require('../website/app/lib/audit-log-store');
const {
  EVIDENCE_ACTIONS,
  sanitizeEvidenceMetadata,
  evaluateRefundEligibility,
  buildDisputeEvidencePacket,
} = require('../website/app/lib/refund-eligibility');
const {
  recordEvidenceEvent,
  loadScanEvidence,
  assessRefundClaim,
} = require('../website/app/lib/refund-evidence-ledger');

function makeChain(items) {
  let prev = 'GENESIS';
  return items.map((item, idx) => {
    const rowHash = computeRowHash(prev, {
      actor: item.actor,
      action: item.action,
      resourceType: item.resourceType || 'scan',
      resourceId: item.resourceId || 'scan-001',
      metadata: item.metadata || {},
    });
    const row = {
      id: idx + 1,
      created_at: item.created_at || `2026-12-08T00:0${idx}:00.000Z`,
      actor: item.actor,
      action: item.action,
      resource_type: item.resourceType || 'scan',
      resource_id: item.resourceId || 'scan-001',
      metadata: item.metadata || {},
      prev_hash: prev,
      row_hash: rowHash,
    };
    prev = rowHash;
    return row;
  });
}

describe('anti-keylogging and PII sanitiser (control pair)', () => {
  it('blocks keystrokes, raw text input, passwords, secrets, and source code fail-closed', () => {
    for (const forbidden of [
      { keystrokes: 'abc123' }, { rawInput: 'typed text' }, { password: 'hunter2' },
      { sourceCode: 'const secret = 1;' }, { sessionReplay: { events: [] } }, { cardNumber: '4242' },
    ]) {
      assert.throws(() => sanitizeEvidenceMetadata(forbidden), /forbidden evidence field/i);
    }
  });

  it('hashes raw IP, email, userAgent, and target while preserving allow-listed proof', () => {
    const clean = sanitizeEvidenceMetadata({
      ip: '203.0.113.42', email: 'Buyer@Example.com', userAgent: 'Mozilla/5.0 Test',
      target: 'https://github.com/acme/app', policyVersion: '2026-12-08',
      b2bInTrade: true, immediateDeliveryConsent: true, unknownExtraNoise: 'dropped',
    });
    assert.equal(clean.ip, undefined);
    assert.equal(clean.email, undefined);
    assert.equal(clean.unknownExtraNoise, undefined);
    assert.match(clean.ipHash, /^[0-9a-f]{32}$/);
    assert.match(clean.emailHash, /^[0-9a-f]{32}$/);
    assert.equal(clean.b2bInTrade, true);
  });
});

describe('refund eligibility evaluator & chargeback packet (control pairs)', () => {
  const deliveredB2b = makeChain([
    { actor: 'acct-1', action: EVIDENCE_ACTIONS.CONSENT_ACCEPTED, metadata: { policyVersion: '2026-12-08', b2bInTrade: true, immediateDeliveryConsent: true, targetAuthorised: true } },
    { actor: 'system', action: EVIDENCE_ACTIONS.SCAN_COMPLETED, metadata: { tier: 'full', findingsCount: 12, verdict: 'BLOCKED' } },
    { actor: 'acct-1', action: EVIDENCE_ACTIONS.REPORT_VIEWED, metadata: { channel: 'web_ui' } },
    { actor: 'system', action: EVIDENCE_ACTIONS.REPORT_EMAIL_DELIVERED, metadata: { channel: 'email', providerMessageId: 're_abc123' } },
  ]);

  it('enforces billing error refund, delivered B2B refusal, abuse flag, and failure re-run/refund rules', () => {
    assert.equal(evaluateRefundEligibility(deliveredB2b, { reason: 'duplicate_charge' }).decision, 'QUALIFIES_REFUND');
    const b2bRefusal = evaluateRefundEligibility(deliveredB2b, { reason: 'changed_mind' });
    assert.equal(b2bRefusal.decision, 'DOES_NOT_QUALIFY');
    assert.equal(b2bRefusal.reason, 'DELIVERED_FINAL_B2B_CGA_FTA_EXCLUDED');
    assert.equal(evaluateRefundEligibility(deliveredB2b, { reason: 'non_delivery', priorFalseNonDeliveryClaims: 2 }).abuseFlag, true);

    const failed = makeChain([{ actor: 'system', action: EVIDENCE_ACTIONS.SCAN_FAILED, metadata: { failureOrigin: 'gatetest_fault' } }]);
    assert.equal(evaluateRefundEligibility(failed, { reason: 'non_delivery' }).decision, 'QUALIFIES_RERUN_ONLY');
    assert.equal(evaluateRefundEligibility(failed, { reason: 'non_delivery', priorRerunFailed: true }).decision, 'QUALIFIES_REFUND');

    const external = makeChain([{ actor: 'system', action: EVIDENCE_ACTIONS.SCAN_FAILED, metadata: { failureOrigin: 'external_access' } }]);
    assert.equal(evaluateRefundEligibility(external, { reason: 'non_delivery' }).reason, 'EXTERNAL_CAUSE_RERUN_ONLY');
  });

  it('routes EU missing-waiver & NZ CGA statutory claims to HUMAN_LEGAL_REVIEW, while refusing consented change-of-mind', () => {
    const noWaiver = makeChain([
      { actor: 'acct-eu', action: EVIDENCE_ACTIONS.CONSENT_ACCEPTED, metadata: { b2bInTrade: false, immediateDeliveryConsent: false } },
      { actor: 'system', action: EVIDENCE_ACTIONS.SCAN_COMPLETED, metadata: { tier: 'quick' } },
      { actor: 'acct-eu', action: EVIDENCE_ACTIONS.REPORT_VIEWED, metadata: { channel: 'web_ui' } },
    ]);
    const withWaiver = makeChain([
      { actor: 'acct-eu', action: EVIDENCE_ACTIONS.CONSENT_ACCEPTED, metadata: { b2bInTrade: false, immediateDeliveryConsent: true } },
      { actor: 'system', action: EVIDENCE_ACTIONS.SCAN_COMPLETED, metadata: { tier: 'quick' } },
      { actor: 'acct-eu', action: EVIDENCE_ACTIONS.REPORT_VIEWED, metadata: { channel: 'web_ui' } },
    ]);
    assert.equal(evaluateRefundEligibility(noWaiver, { reason: 'changed_mind', jurisdiction: 'DE', requestedAt: '2026-12-09T00:00:00.000Z' }).decision, 'HUMAN_LEGAL_REVIEW');
    assert.equal(evaluateRefundEligibility(withWaiver, { reason: 'changed_mind', jurisdiction: 'DE', requestedAt: '2026-12-09T00:00:00.000Z' }).decision, 'DOES_NOT_QUALIFY');
    assert.equal(evaluateRefundEligibility(withWaiver, { reason: 'statutory_substantial_failure', jurisdiction: 'NZ' }).decision, 'HUMAN_LEGAL_REVIEW');
  });

  it('builds a clean Stripe dispute packet and verifies hash-chain tamper detection through loadScanEvidence / assessRefundClaim', async () => {
    const packet = buildDisputeEvidencePacket(deliveredB2b, { scanId: 'scan-001', tier: 'Full Scan', reason: 'changed_mind' });
    assert.equal(packet.decision, 'DOES_NOT_QUALIFY');
    assert.equal(packet.access_activity_log.length, 4);
    assert.match(packet.markdown, /re_abc123/);
    assert.match(packet.markdown, /Zero Keystroke Logging/);

    await assert.rejects(() => recordEvidenceEvent(null, { actor: 'u1', action: 'evil.keylog', resourceId: 's1' }), /unknown evidence action/);
    await assert.rejects(() => recordEvidenceEvent(null, {
      actor: 'u1', action: EVIDENCE_ACTIONS.REPORT_VIEWED, resourceId: 's1', metadata: { keystrokes: 'typed' },
    }), /forbidden evidence field/);

    const tampered = deliveredB2b.map((r, i) => (i === 1 ? { ...r, metadata: { tier: 'tampered' } } : r));
    const makeStore = (rows) => ({ computeRowHash, async listEvents() { return [...rows].reverse(); } });

    assert.equal((await loadScanEvidence(null, 'scan-001', { auditStore: makeStore(deliveredB2b) })).hashIntact, true);
    assert.equal((await loadScanEvidence(null, 'scan-001', { auditStore: makeStore(tampered) })).hashIntact, false);
    const assessed = await assessRefundClaim(null, 'scan-001', { reason: 'changed_mind' }, { auditStore: makeStore(deliveredB2b) });
    assert.equal(assessed.evaluation.decision, 'DOES_NOT_QUALIFY');
    assert.equal(assessed.disputePacket.access_activity_log.length, 4);
  });
});

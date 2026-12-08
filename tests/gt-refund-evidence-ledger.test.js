'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { computeRowHash } = require('../website/app/lib/audit-log-store');
const {
  EVIDENCE_ACTIONS,
  EU_UK_JURISDICTIONS,
  sanitizeEvidenceMetadata,
  evaluateRefundEligibility,
  buildDisputeEvidencePacket,
} = require('../website/app/lib/refund-eligibility');
const {
  recordEvidenceEvent,
  loadScanEvidence,
  assessRefundClaim,
} = require('../website/app/lib/refund-evidence-ledger');

function makeChain(items, { asDate = false } = {}) {
  let prev = 'GENESIS';
  return items.map((item, idx) => {
    const rowHash = computeRowHash(prev, {
      actor: item.actor,
      action: item.action,
      resourceType: item.resourceType || 'scan',
      resourceId: item.resourceId || 'scan-001',
      metadata: item.metadata || {},
    });
    const ts = item.created_at || `2026-12-08T00:0${idx}:00.000Z`;
    const row = {
      id: item.id ?? (idx + 1),
      created_at: asDate ? new Date(ts) : ts,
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

describe('anti-keylogging and PII sanitiser (control pairs)', () => {
  it('blocks keystrokes, nested/snake_case secrets, and unvalidated raw PII in *Hash keys fail-closed', () => {
    for (const bad of [
      { keystrokes: 'abc' }, { raw_input: 'x' }, { api_key: 'k' }, { source_code: 'c' },
      { card_number: '4242' }, { session_replay: {} }, { extra: { keystrokes: 'nested' } },
      { ipHash: '203.0.113.42' }, { emailHash: 'buyer@example.com' },
    ]) {
      assert.throws(() => sanitizeEvidenceMetadata(bad));
    }
  });

  it('hashes case-insensitive ip/email/userAgent/target, rejects NaN/Infinity, and preserves valid hex digests', () => {
    const clean = sanitizeEvidenceMetadata({
      IP: '203.0.113.42', Email: 'Buyer@Example.com', userAgent: 'Mozilla/5.0', target: 'https://github.com/a/b',
      ipHash: 'should-not-overwrite', findingsCount: Number.NaN, modulesCount: 12,
      policyVersion: '2026-12-08\ninjected', b2bInTrade: true,
    });
    assert.match(clean.ipHash, /^[0-9a-f]{32}$/);
    assert.match(clean.emailHash, /^[0-9a-f]{32}$/);
    assert.match(clean.userAgentHash, /^[0-9a-f]{32}$/);
    assert.match(clean.targetHash, /^[0-9a-f]{32}$/);
    assert.equal(clean.findingsCount, undefined);
    assert.equal(clean.modulesCount, 12);
    assert.equal(clean.policyVersion, '2026-12-08 injected');
  });
});

describe('refund eligibility & dispute packet (control pairs including Date TIMESTAMPTZ)', () => {
  const deliveredB2b = makeChain([
    { actor: 'acct-1', action: EVIDENCE_ACTIONS.CONSENT_ACCEPTED, metadata: { policyVersion: '2026-12-08', b2bInTrade: true, immediateDeliveryConsent: true, targetAuthorised: true } },
    { actor: 'system', action: EVIDENCE_ACTIONS.SCAN_COMPLETED, metadata: { tier: 'full', verdict: 'BLOCKED' } },
    { actor: 'acct-1', action: EVIDENCE_ACTIONS.REPORT_VIEWED, metadata: { channel: 'web_ui' } },
    { actor: 'system', action: EVIDENCE_ACTIONS.REPORT_EMAIL_DELIVERED, metadata: { channel: 'email', providerMessageId: 're_abc123' } },
  ], { asDate: true });

  it('handles billing errors, empty evidence, multi-failure latest origin, B2B refusal, and abuse boundary', () => {
    assert.equal(evaluateRefundEligibility(deliveredB2b, { reason: 'duplicate_charge' }).decision, 'QUALIFIES_REFUND');
    assert.equal(evaluateRefundEligibility([], { reason: 'non_delivery', priorRerunFailed: true }).reason, 'NO_EVIDENCE_EVENTS_RECORDED');
    assert.equal(evaluateRefundEligibility(deliveredB2b, { reason: 'non_delivery', priorFalseNonDeliveryClaims: 1 }).abuseFlag, false);
    assert.equal(evaluateRefundEligibility(deliveredB2b, { reason: 'non_delivery', priorFalseNonDeliveryClaims: 2 }).abuseFlag, true);

    const multiFail = makeChain([
      { actor: 'sys', action: EVIDENCE_ACTIONS.SCAN_FAILED, metadata: { failureOrigin: 'external_access' } },
      { actor: 'sys', action: EVIDENCE_ACTIONS.SCAN_FAILED, metadata: { failureOrigin: 'gatetest_fault' } },
    ]);
    assert.equal(evaluateRefundEligibility(multiFail, { reason: 'non_delivery', priorRerunFailed: true }).decision, 'QUALIFIES_REFUND');
  });

  it('enforces EU-27 Date TIMESTAMPTZ 14-day checks, missing-consent honesty, and refuses caller B2B override', () => {
    for (const code of ['BG', 'HR', 'CY', 'EE', 'LV', 'LT', 'LU', 'MT', 'SK', 'SI']) assert.ok(EU_UK_JURISDICTIONS.has(code));
    const euNoWaiver = makeChain([
      { actor: 'u', action: EVIDENCE_ACTIONS.CONSENT_ACCEPTED, metadata: { b2bInTrade: false, immediateDeliveryConsent: false } },
      { actor: 'sys', action: EVIDENCE_ACTIONS.SCAN_COMPLETED, metadata: { tier: 'quick' } },
      { actor: 'u', action: EVIDENCE_ACTIONS.REPORT_VIEWED, metadata: { channel: 'web_ui' } },
    ], { asDate: true });
    // Even if caller claims b2bInTrade: true, recorded consumer consent wins.
    assert.equal(evaluateRefundEligibility(euNoWaiver, { reason: 'changed_mind', jurisdiction: 'EE', b2bInTrade: true, requestedAt: '2026-12-09T00:00:00Z' }).decision, 'HUMAN_LEGAL_REVIEW');
    // Negative control: >14 days after purchase -> DOES_NOT_QUALIFY.
    assert.equal(evaluateRefundEligibility(euNoWaiver, { reason: 'changed_mind', jurisdiction: 'EE', requestedAt: '2027-01-10T00:00:00Z' }).decision, 'DOES_NOT_QUALIFY');
    // Delivered without consent record must NOT falsely claim DELIVERED_FINAL_WITH_CONSENT.
    const noConsent = makeChain([
      { actor: 'sys', action: EVIDENCE_ACTIONS.SCAN_COMPLETED, metadata: { tier: 'quick' } },
      { actor: 'u', action: EVIDENCE_ACTIONS.REPORT_VIEWED, metadata: { channel: 'web_ui' } },
    ]);
    assert.equal(evaluateRefundEligibility(noConsent, { reason: 'changed_mind', jurisdiction: 'US' }).reason, 'DELIVERED_FINAL_NO_CLICKWRAP_RECORD');
    assert.equal(evaluateRefundEligibility(euNoWaiver, { reason: 'statutory_substantial_failure', jurisdiction: 'NZ' }).decision, 'HUMAN_LEGAL_REVIEW');
    // Tolerates null elements & null meta safely.
    assert.equal(buildDisputeEvidencePacket([null, ...deliveredB2b], null).decision, 'DOES_NOT_QUALIFY');
  });

  it('exercises recordEvidenceEvent (safe/strict) and fails closed on missing hash, broken linkage, or tampered ledger', async () => {
    const written = [];
    const writeStore = {
      recordEvent: async (_s, p) => { written.push({ mode: 'strict', p }); return { id: 1, rowHash: 'a'.repeat(64) }; },
      recordEventSafe: async (_s, p) => { written.push({ mode: 'safe', p }); return { id: 2, rowHash: 'b'.repeat(64) }; },
    };
    await recordEvidenceEvent(null, { actor: 'u1', action: EVIDENCE_ACTIONS.REPORT_VIEWED, resourceId: 's1', metadata: { ip: '1.2.3.4' }, auditStore: writeStore });
    await recordEvidenceEvent(null, { actor: 'u1', action: EVIDENCE_ACTIONS.REPORT_DOWNLOADED, resourceId: 's1', safe: true, metadata: { format: 'pdf' }, auditStore: writeStore });
    assert.equal(written.length, 2);
    assert.match(written[0].p.metadata.ipHash, /^[0-9a-f]{32}$/);

    const makeReadStore = (rows) => ({ computeRowHash, async listEvents() { return [...rows].reverse(); } });
    // Missing hash fails closed.
    const missingHash = deliveredB2b.map((r, i) => (i === 0 ? { ...r, row_hash: null } : r));
    assert.equal((await loadScanEvidence(null, 'scan-001', { auditStore: makeReadStore(missingHash) })).hashIntact, false);
    // Forged contiguous prev_hash splice fails closed.
    const forgedPrev = 'f'.repeat(64);
    const splicedRow = {
      ...deliveredB2b[1],
      prev_hash: forgedPrev,
      row_hash: computeRowHash(forgedPrev, { actor: deliveredB2b[1].actor, action: deliveredB2b[1].action, resourceType: 'scan', resourceId: 'scan-001', metadata: deliveredB2b[1].metadata }),
    };
    const spliced = [deliveredB2b[0], splicedRow, ...deliveredB2b.slice(2)];
    assert.equal((await loadScanEvidence(null, 'scan-001', { auditStore: makeReadStore(spliced) })).hashIntact, false);
    // Tampered ledger MUST fail closed in assessRefundClaim (HUMAN_LEGAL_REVIEW, null disputePacket).
    const assessedBad = await assessRefundClaim(null, 'scan-001', { reason: 'changed_mind' }, { auditStore: makeReadStore(spliced) });
    assert.equal(assessedBad.hashIntact, false);
    assert.equal(assessedBad.evaluation.decision, 'HUMAN_LEGAL_REVIEW');
    assert.equal(assessedBad.evaluation.reason, 'LEDGER_INTEGRITY_FAILED');
    assert.equal(assessedBad.disputePacket, null);
  });
});

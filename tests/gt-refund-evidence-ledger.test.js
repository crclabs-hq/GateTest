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

  it('hashes case-insensitive ip/email/userAgent/target, rejects invalid *Hash regardless of key order, and drops NaN', () => {
    const clean = sanitizeEvidenceMetadata({
      IP: '203.0.113.42', Email: 'Buyer@Example.com', userAgent: 'Mozilla/5.0', target: 'https://github.com/a/b',
      findingsCount: Number.NaN, modulesCount: 12, policyVersion: '2026-12-08\ninjected', b2bInTrade: true,
    });
    assert.match(clean.ipHash, /^[0-9a-f]{32}$/);
    assert.match(clean.emailHash, /^[0-9a-f]{32}$/);
    assert.match(clean.userAgentHash, /^[0-9a-f]{32}$/);
    assert.match(clean.targetHash, /^[0-9a-f]{32}$/);
    assert.equal(clean.findingsCount, undefined);
    assert.equal(clean.modulesCount, 12);
    assert.equal(clean.policyVersion, '2026-12-08 injected');
    assert.throws(() => sanitizeEvidenceMetadata({ IP: '1.2.3.4', ipHash: 'not-hex' }), /invalid hash field/);
    assert.throws(() => sanitizeEvidenceMetadata({ ipHash: 'not-hex', IP: '1.2.3.4' }), /invalid hash field/);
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

    const extFail = makeChain([{ actor: 'sys', action: EVIDENCE_ACTIONS.SCAN_FAILED, metadata: { failureOrigin: 'external_access' } }]);
    assert.equal(evaluateRefundEligibility(extFail, { reason: 'non_delivery' }).reason, 'EXTERNAL_CAUSE_RERUN_ONLY');
    const multiFail = makeChain([
      { actor: 'sys', action: EVIDENCE_ACTIONS.SCAN_FAILED, metadata: { failureOrigin: 'external_access' } },
      { actor: 'sys', action: EVIDENCE_ACTIONS.SCAN_FAILED, metadata: { failureOrigin: 'gatetest_fault' } },
    ]);
    assert.equal(evaluateRefundEligibility(multiFail, { reason: 'non_delivery' }).reason, 'NON_DELIVERED_RERUN_FIRST');
    assert.equal(evaluateRefundEligibility(multiFail, { reason: 'non_delivery', priorRerunFailed: true }).decision, 'QUALIFIES_REFUND');
  });

  it('enforces EU-27 Date TIMESTAMPTZ 14-day checks (including consent jurisdiction fallback), strict boolean markdown, and refuses caller B2B override', () => {
    for (const code of ['BG', 'HR', 'CY', 'EE', 'LV', 'LT', 'LU', 'MT', 'SK', 'SI']) assert.ok(EU_UK_JURISDICTIONS.has(code));
    const euNoWaiver = makeChain([
      { actor: 'u', action: EVIDENCE_ACTIONS.CONSENT_ACCEPTED, metadata: { jurisdiction: 'EE', b2bInTrade: 'false', immediateDeliveryConsent: false } },
      { actor: 'sys', action: EVIDENCE_ACTIONS.SCAN_COMPLETED, metadata: { tier: 'quick' } },
      { actor: 'u', action: EVIDENCE_ACTIONS.REPORT_VIEWED, metadata: { channel: 'web_ui' } },
    ], { asDate: true });
    // Consent-stored EU jurisdiction fires even when claim omits jurisdiction, and caller cannot override b2bInTrade.
    assert.equal(evaluateRefundEligibility(euNoWaiver, { reason: 'changed_mind', b2bInTrade: true, requestedAt: '2026-12-09T00:00:00Z' }).decision, 'HUMAN_LEGAL_REVIEW');
    assert.match(buildDisputeEvidencePacket(euNoWaiver, { scanId: 's', requestedAt: '2026-12-09T00:00:00Z' }).markdown, /b2bInTrade=false/);
    assert.equal(evaluateRefundEligibility(euNoWaiver, { reason: 'changed_mind', jurisdiction: 'EE', requestedAt: '2027-01-10T00:00:00Z' }).decision, 'DOES_NOT_QUALIFY');
    const noConsent = makeChain([
      { actor: 'sys', action: EVIDENCE_ACTIONS.SCAN_COMPLETED, metadata: { tier: 'quick' } },
      { actor: 'u', action: EVIDENCE_ACTIONS.REPORT_VIEWED, metadata: { channel: 'web_ui' } },
    ]);
    assert.equal(evaluateRefundEligibility(noConsent, { reason: 'changed_mind', jurisdiction: 'US' }).reason, 'DELIVERED_FINAL_NO_CLICKWRAP_RECORD');
    assert.equal(evaluateRefundEligibility(euNoWaiver, { reason: 'statutory_substantial_failure', jurisdiction: 'NZ' }).decision, 'HUMAN_LEGAL_REVIEW');
    assert.equal(buildDisputeEvidencePacket([null, ...deliveredB2b], null).decision, 'DOES_NOT_QUALIFY');
  });

  it('exercises recordEvidenceEvent, assessRefundClaim happy/fail-closed paths, truncation, null rows & spliced chains', async () => {
    const written = [];
    const writeStore = {
      recordEvent: async (_s, p) => { written.push(p); return { id: 1, rowHash: 'a'.repeat(64) }; },
      recordEventSafe: async (_s, p) => { written.push(p); return { id: 2, rowHash: 'b'.repeat(64) }; },
    };
    await recordEvidenceEvent(null, { actor: 'u1', action: EVIDENCE_ACTIONS.REPORT_VIEWED, resourceId: 's1', metadata: { ip: '1.2.3.4' }, auditStore: writeStore });
    await recordEvidenceEvent(null, { actor: 'u1', action: EVIDENCE_ACTIONS.REPORT_DOWNLOADED, resourceId: 's1', safe: true, metadata: { format: 'pdf' }, auditStore: writeStore });
    assert.equal(written.length, 2);
    await assert.rejects(() => recordEvidenceEvent(null, { actor: 'u1', action: 'bad.action', resourceId: 's1', auditStore: writeStore }), /unknown evidence action/);
    await assert.rejects(() => recordEvidenceEvent(null, { actor: 'u1', action: EVIDENCE_ACTIONS.REPORT_VIEWED, resourceId: 's1', safe: true, metadata: { keystrokes: 'x' }, auditStore: writeStore }), /forbidden evidence field/);
    await assert.rejects(() => loadScanEvidence(null, '  ', { auditStore: writeStore }), /scanId is required/);

    const makeReadStore = (rows) => ({ computeRowHash, async listEvents(_s, opts) { return [...rows].reverse().slice(0, opts.limit); } });
    // Happy path: valid chain -> DOES_NOT_QUALIFY + non-null disputePacket; billing error -> QUALIFIES_REFUND + null disputePacket.
    const okRefusal = await assessRefundClaim(null, 'scan-001', { reason: 'changed_mind' }, { auditStore: makeReadStore(deliveredB2b) });
    assert.equal(okRefusal.hashIntact, true);
    assert.equal(okRefusal.evaluation.decision, 'DOES_NOT_QUALIFY');
    assert.ok(okRefusal.disputePacket && okRefusal.disputePacket.access_activity_log.length === 4);
    const okRefund = await assessRefundClaim(null, 'scan-001', { reason: 'duplicate_charge' }, { auditStore: makeReadStore(deliveredB2b) });
    assert.equal(okRefund.evaluation.decision, 'QUALIFIES_REFUND');
    assert.equal(okRefund.disputePacket, null);

    // Truncated / null-row / missing-hash / null-metadata / spliced-chain ALL fail closed.
    assert.equal((await loadScanEvidence(null, 'scan-001', { auditStore: makeReadStore(deliveredB2b), limit: 4 })).truncated, true);
    assert.equal((await loadScanEvidence(null, 'scan-001', { auditStore: makeReadStore([null, ...deliveredB2b]) })).hashIntact, false);
    assert.equal((await loadScanEvidence(null, 'scan-001', { auditStore: makeReadStore(deliveredB2b.map((r, i) => (i === 0 ? { ...r, metadata: null } : r))) })).hashIntact, false);
    const forgedPrev = 'f'.repeat(64);
    const spliced = [deliveredB2b[0], { ...deliveredB2b[1], prev_hash: forgedPrev, row_hash: computeRowHash(forgedPrev, { actor: deliveredB2b[1].actor, action: deliveredB2b[1].action, resourceType: 'scan', resourceId: 'scan-001', metadata: deliveredB2b[1].metadata }) }, ...deliveredB2b.slice(2)];
    const bad = await assessRefundClaim(null, 'scan-001', { reason: 'changed_mind' }, { auditStore: makeReadStore(spliced) });
    assert.equal(bad.hashIntact, false);
    assert.equal(bad.evaluation.reason, 'LEDGER_INTEGRITY_FAILED');
    assert.equal(bad.disputePacket, null);
  });
});

describe('ledger ordering, limit clamping, and fail-closed priority (control pairs)', () => {
  const ev = (action, id, extra = {}) => ({ actor: 'sys', action, id, metadata: { tier: 'quick' }, ...extra });
  const storeOf = (rows, limits = []) => ({ computeRowHash, async listEvents(_s, opts) { limits.push(opts.limit); return rows; } });

  it('clamps the query limit into [1, 1000] and defaults resourceType/claim', async () => {
    const limits = [];
    for (const limit of [5000, -10, 0, 'invalid', 25]) await loadScanEvidence(null, 's', { auditStore: storeOf([], limits), limit });
    assert.deepEqual(limits, [1000, 1, 1000, 1000, 25]);
    const written = [];
    await recordEvidenceEvent(null, { actor: 'u', action: EVIDENCE_ACTIONS.REPORT_VIEWED, resourceId: 's', auditStore: { recordEvent: async (_s, p) => written.push(p) } });
    assert.deepEqual(written[0], { actor: 'u', action: EVIDENCE_ACTIONS.REPORT_VIEWED, resourceType: 'scan', resourceId: 's', metadata: {} });
    const chain = makeChain([ev(EVIDENCE_ACTIONS.SCAN_COMPLETED, 1)]);
    const res = await assessRefundClaim(null, 'scan-001', undefined, { auditStore: storeOf(chain) });
    assert.deepEqual(res.evaluation, evaluateRefundEligibility(chain, {}));
  });

  it('sorts by integer id without mutating input, falls back to created_at, and allows interleaved non-contiguous chains', async () => {
    const chain = makeChain([ev(EVIDENCE_ACTIONS.SCAN_COMPLETED, '1'), ev(EVIDENCE_ACTIONS.REPORT_VIEWED, '2'), ev(EVIDENCE_ACTIONS.REPORT_DOWNLOADED, '10')]);
    const input = [chain[2], chain[0], chain[1]];
    const sorted = await loadScanEvidence(null, 'scan-001', { auditStore: storeOf(input) });
    assert.deepEqual(input.map((r) => r.id), ['10', '1', '2']);
    assert.deepEqual(sorted.events.map((r) => r.id), ['1', '2', '10']);
    assert.equal(sorted.hashIntact, true);

    const byTime = makeChain([ev(EVIDENCE_ACTIONS.SCAN_COMPLETED, 'x'), ev(EVIDENCE_ACTIONS.REPORT_VIEWED, 'y')]);
    const fallback = await loadScanEvidence(null, 'scan-001', { auditStore: storeOf([byTime[1], byTime[0]]) });
    assert.deepEqual(fallback.events.map((r) => r.id), ['x', 'y']);
    assert.equal(fallback.hashIntact, true);

    const interleaved = [makeChain([ev(EVIDENCE_ACTIONS.SCAN_COMPLETED, 1)])[0], makeChain([ev(EVIDENCE_ACTIONS.REPORT_VIEWED, 5)])[0]];
    assert.equal((await loadScanEvidence(null, 'scan-001', { auditStore: storeOf(interleaved) })).hashIntact, true);
    const tampered = chain.map((r, i) => (i === 1 ? { ...r, actor: 'forged' } : r));
    assert.equal((await loadScanEvidence(null, 'scan-001', { auditStore: storeOf(tampered) })).hashIntact, false);
  });

  it('reports LEDGER_INTEGRITY_FAILED over LEDGER_HISTORY_TRUNCATED when 1000 rows are both truncated and corrupted', async () => {
    const full = makeChain(Array.from({ length: 1000 }, (_, i) => ev(EVIDENCE_ACTIONS.REPORT_VIEWED, i + 1, { created_at: '2026-12-08T00:00:00.000Z' })));
    const truncatedOnly = await assessRefundClaim(null, 'scan-001', {}, { auditStore: storeOf(full) });
    assert.equal(truncatedOnly.evaluation.reason, 'LEDGER_HISTORY_TRUNCATED');
    const corrupted = full.map((r, i) => (i === 500 ? { ...r, actor: 'corrupted' } : r));
    const both = await assessRefundClaim(null, 'scan-001', {}, { auditStore: storeOf(corrupted) });
    assert.deepEqual([both.hashIntact, both.truncated, both.eventCount], [false, true, 1000]);
    assert.equal(both.evaluation.reason, 'LEDGER_INTEGRITY_FAILED');
    assert.equal(both.disputePacket, null);
  });
});

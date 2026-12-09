'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ledger = require('./helpers/schema-ledger');
const auditLog = require('../website/app/lib/audit-log-store');
const { computeRowHash, GENESIS_HASH } = auditLog;
const {
  EVIDENCE_ACTIONS,
  EU_UK_JURISDICTIONS,
  CHAIN_INTEGRITY_DISCLOSURE,
  hashEvidenceField,
  sanitizeEvidenceMetadata,
  evaluateRefundEligibility,
  buildDisputeEvidencePacket,
} = require('../website/app/lib/refund-eligibility');
const {
  recordEvidenceEvent,
  loadScanEvidence,
  assessRefundClaim,
} = require('../website/app/lib/refund-evidence-ledger');

const TEST_HMAC_SECRET = 'test-evidence-hmac-secret-32-chars-ok';

function makeChain(items, { asDate = false, startPrev = GENESIS_HASH } = {}) {
  let prev = startPrev;
  return items.map((item, idx) => {
    const resourceType = item.resourceType || 'scan';
    const resourceId = item.resourceId || 'scan-001';
    const metadata = item.metadata || {};
    const rowHash = computeRowHash(prev, {
      actor: item.actor, action: item.action, resourceType, resourceId, metadata,
    });
    const ts = item.created_at || `2026-12-08T00:${String(idx).padStart(2, '0')}:00.000Z`;
    const row = {
      id: item.id !== undefined ? item.id : (idx + 1),
      created_at: asDate ? new Date(ts) : ts,
      actor: item.actor,
      action: item.action,
      resource_type: resourceType,
      resource_id: resourceId,
      metadata,
      prev_hash: prev,
      row_hash: rowHash,
    };
    prev = rowHash;
    return row;
  });
}

function makeAuditStore(globalRows, { limits = [], listOpts = [], verifyCalls = [] } = {}) {
  return {
    computeRowHash,
    async listEvents(_sql, opts = {}) {
      limits.push(opts.limit);
      listOpts.push(opts);
      const filtered = globalRows.filter((r) => {
        if (!r || typeof r !== 'object') return true;
        if (opts.resourceType !== undefined && r.resource_type !== opts.resourceType) return false;
        if (opts.resourceId !== undefined && r.resource_id !== opts.resourceId) return false;
        return true;
      });
      return [...filtered].reverse().slice(0, opts.limit);
    },
    async verifyChain(_sql, { fromId = 1, toId = null } = {}) {
      verifyCalls.push({ fromId, toId });
      const lowerId = parseInt(fromId, 10);
      const upperId = toId ? parseInt(toId, 10) : null;
      const validRows = globalRows
        .filter((r) => r && typeof r === 'object' && Number.isInteger(Number(r.id)))
        .map((r) => ({ ...r, _numId: Number(r.id) }))
        .sort((a, b) => a._numId - b._numId);
      const span = validRows.filter((r) => r._numId >= lowerId && (upperId === null || r._numId <= upperId));
      if (span.length === 0) return { ok: true, rowsChecked: 0 };
      const prior = lowerId > 1 ? [...validRows].reverse().find((r) => r._numId < lowerId) : null;
      let priorHash = prior ? prior.row_hash : GENESIS_HASH;
      for (const r of span) {
        if (r.prev_hash !== priorHash) return { ok: false, brokenAt: r.id };
        const expected = computeRowHash(r.prev_hash, {
          actor: r.actor, action: r.action, resourceType: r.resource_type, resourceId: r.resource_id, metadata: r.metadata,
        });
        if (expected !== r.row_hash) return { ok: false, brokenAt: r.id };
        priorHash = r.row_hash;
      }
      return { ok: true, rowsChecked: span.length };
    },
  };
}

function makeMockSqlForRealVerifyChain(globalRows) {
  const sorted = [...globalRows].sort((a, b) => Number(a.id) - Number(b.id));
  const tagged = async (strings, ...values) => {
    const text = strings.join('$').toLowerCase();
    if (text.includes('where id <')) {
      const lower = Number(values[0]);
      const prior = [...sorted].reverse().find((r) => Number(r.id) < lower);
      return prior ? [{ row_hash: prior.row_hash }] : [];
    }
    if (text.includes('where id >=')) {
      const lower = Number(values[0]);
      const upper = values[1] === null ? Infinity : Number(values[1]);
      return sorted.filter((r) => Number(r.id) >= lower && Number(r.id) <= upper);
    }
    throw new Error(`unexpected sql query: ${text}`);
  };
  tagged.query = async (_text, params = []) => {
    const [resourceType, resourceId] = params;
    return [...sorted].filter((r) => r.resource_type === resourceType && r.resource_id === resourceId).reverse();
  };
  return tagged;
}

describe('anti-keylogging, keyed HMAC PII sanitiser & external packet redaction (control pairs)', () => {
  it('blocks keystrokes, nested/snake_case secrets, and unvalidated raw PII in *Hash keys fail-closed', () => {
    for (const bad of [
      { keystrokes: 'abc' }, { raw_input: 'x' }, { api_key: 'k' }, { source_code: 'c' },
      { card_number: '4242' }, { session_replay: {} }, { extra: { keystrokes: 'nested' } },
      { ipHash: '203.0.113.42' }, { emailHash: 'buyer@example.com' },
    ]) {
      assert.throws(() => sanitizeEvidenceMetadata(bad, { hmacSecret: TEST_HMAC_SECRET }));
    }
  });

  it('fails closed without GATETEST_EVIDENCE_HMAC_SECRET and hashes with keyed HMAC when configured', () => {
    const prevSecret = process.env.GATETEST_EVIDENCE_HMAC_SECRET;
    delete process.env.GATETEST_EVIDENCE_HMAC_SECRET;
    try {
      assert.throws(() => hashEvidenceField('ip', '203.0.113.42'), /GATETEST_EVIDENCE_HMAC_SECRET/);
      assert.throws(() => hashEvidenceField('ip', '203.0.113.42', { hmacSecret: 'too-short' }), /GATETEST_EVIDENCE_HMAC_SECRET/);
      assert.throws(() => sanitizeEvidenceMetadata({ IP: '203.0.113.42' }), /GATETEST_EVIDENCE_HMAC_SECRET/);
      // Non-strict read drops raw PII when secret is unset instead of emitting unsalted sha256.
      assert.equal(sanitizeEvidenceMetadata({ ip: '203.0.113.42', tier: 'quick' }, { strict: false }).ipHash, undefined);

      const cleanA = sanitizeEvidenceMetadata({
        IP: '203.0.113.42', Email: 'Buyer@Example.com', userAgent: 'Mozilla/5.0', target: 'https://github.com/a/b',
        findingsCount: Number.NaN, modulesCount: 12, policyVersion: '2026-12-08\ninjected', b2bInTrade: true,
      }, { hmacSecret: TEST_HMAC_SECRET });
      const cleanB = sanitizeEvidenceMetadata({ IP: '203.0.113.42' }, { hmacSecret: 'different-evidence-hmac-secret-999' });
      assert.match(cleanA.ipHash, /^[0-9a-f]{32}$/);
      assert.match(cleanA.emailHash, /^[0-9a-f]{32}$/);
      assert.match(cleanA.userAgentHash, /^[0-9a-f]{32}$/);
      assert.match(cleanA.targetHash, /^[0-9a-f]{32}$/);
      assert.notEqual(cleanA.ipHash, cleanB.ipHash);
      assert.equal(cleanA.findingsCount, undefined);
      assert.equal(cleanA.modulesCount, 12);
      assert.equal(cleanA.policyVersion, '2026-12-08 injected');
      assert.throws(() => sanitizeEvidenceMetadata({ IP: '1.2.3.4', ipHash: 'not-hex' }, { hmacSecret: TEST_HMAC_SECRET }), /invalid hash field/);
      assert.throws(() => sanitizeEvidenceMetadata({ ipHash: 'not-hex', IP: '1.2.3.4' }, { hmacSecret: TEST_HMAC_SECRET }), /invalid hash field/);
    } finally {
      if (prevSecret === undefined) delete process.env.GATETEST_EVIDENCE_HMAC_SECRET;
      else process.env.GATETEST_EVIDENCE_HMAC_SECRET = prevSecret;
    }
  });

  it('omits ipHash/emailHash/userAgentHash from external dispute packets and states unanchored-tail limit', () => {
    const piiMeta = sanitizeEvidenceMetadata({
      ip: '203.0.113.42', email: 'buyer@example.com', userAgent: 'Mozilla/5.0', target: 'https://github.com/a/b',
      policyVersion: '2026-12-08', b2bInTrade: true, immediateDeliveryConsent: true,
    }, { hmacSecret: TEST_HMAC_SECRET });
    const chain = makeChain([
      { actor: 'acct-1', action: EVIDENCE_ACTIONS.CONSENT_ACCEPTED, metadata: piiMeta },
      { actor: 'system', action: EVIDENCE_ACTIONS.SCAN_COMPLETED, metadata: { tier: 'full' } },
      { actor: 'acct-1', action: EVIDENCE_ACTIONS.REPORT_VIEWED, metadata: { channel: 'web_ui', ipHash: piiMeta.ipHash, emailHash: piiMeta.emailHash, userAgentHash: piiMeta.userAgentHash } },
    ]);
    const packet = buildDisputeEvidencePacket(chain, { scanId: 'scan-001' });
    for (const k of ['ipHash', 'emailHash', 'userAgentHash']) {
      assert.equal(packet.consent_receipt[k], undefined);
      for (const entry of packet.access_activity_log) assert.equal(entry.metadata[k], undefined);
    }
    assert.equal(packet.consent_receipt.policyVersion, '2026-12-08');
    assert.equal(packet.consent_receipt.targetHash, piiMeta.targetHash);
    assert.equal(packet.chain_integrity_disclosure, CHAIN_INTEGRITY_DISCLOSURE);
    assert.match(packet.markdown, /unanchored|not externally anchored/i);
  });
});

describe('refund eligibility, actor-bound delivery & live legal anchor checks (control pairs)', () => {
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

  it('binds REPORT_VIEWED/DOWNLOADED/MCP delivery proof to customer/owner and excludes non-customer/wrong actors', () => {
    for (const badActor of ['admin:ops', 'support', 'system', 'anonymous', '', 'acct-other']) {
      const nonOwnerView = makeChain([
        { actor: 'acct-1', action: EVIDENCE_ACTIONS.CONSENT_ACCEPTED, metadata: { b2bInTrade: true, immediateDeliveryConsent: true } },
        { actor: 'system', action: EVIDENCE_ACTIONS.SCAN_COMPLETED, metadata: { tier: 'quick' } },
        { actor: badActor, action: EVIDENCE_ACTIONS.REPORT_VIEWED, metadata: { channel: 'web_ui' } },
      ]);
      const res = evaluateRefundEligibility(nonOwnerView, { reason: 'non_delivery' });
      assert.equal(res.summary.delivered, false, `actor "${badActor}" must not count as customer delivery`);
      assert.notEqual(res.decision, 'DOES_NOT_QUALIFY');
    }
    // Positive control: matching customer actor DOES count as delivery.
    const ownerView = makeChain([
      { actor: 'acct-1', action: EVIDENCE_ACTIONS.CONSENT_ACCEPTED, metadata: { b2bInTrade: true, immediateDeliveryConsent: true } },
      { actor: 'system', action: EVIDENCE_ACTIONS.SCAN_COMPLETED, metadata: { tier: 'quick' } },
      { actor: 'acct-1', action: EVIDENCE_ACTIONS.REPORT_VIEWED, metadata: { channel: 'web_ui' } },
    ]);
    const ok = evaluateRefundEligibility(ownerView, { reason: 'non_delivery', customerActor: 'acct-1' });
    assert.equal(ok.summary.delivered, true);
    assert.equal(ok.decision, 'DOES_NOT_QUALIFY');
    // Caller-supplied customerActor mismatch fails closed even without consent event.
    const noConsentMismatch = makeChain([
      { actor: 'system', action: EVIDENCE_ACTIONS.SCAN_COMPLETED, metadata: { tier: 'quick' } },
      { actor: 'acct-other', action: EVIDENCE_ACTIONS.REPORT_DOWNLOADED, metadata: { format: 'pdf' } },
    ]);
    assert.equal(evaluateRefundEligibility(noConsentMismatch, { customerActor: 'acct-1' }).summary.delivered, false);
    assert.equal(evaluateRefundEligibility(noConsentMismatch, { customerActor: 'acct-other' }).summary.delivered, true);
    // System email delivery counts for system, never for arbitrary third-party actor.
    const badEmailActor = makeChain([
      { actor: 'acct-1', action: EVIDENCE_ACTIONS.CONSENT_ACCEPTED, metadata: { b2bInTrade: true } },
      { actor: 'system', action: EVIDENCE_ACTIONS.SCAN_COMPLETED, metadata: { tier: 'quick' } },
      { actor: 'acct-other', action: EVIDENCE_ACTIONS.REPORT_EMAIL_DELIVERED, metadata: { channel: 'email' } },
    ]);
    assert.equal(evaluateRefundEligibility(badEmailActor, { reason: 'non_delivery' }).summary.delivered, false);
  });

  it('enforces EU-27 14-day checks, valid refunds-content.ts policyRef anchors, and refuses caller B2B override', () => {
    for (const code of ['BG', 'HR', 'CY', 'EE', 'LV', 'LT', 'LU', 'MT', 'SK', 'SI']) assert.ok(EU_UK_JURISDICTIONS.has(code));
    const euNoWaiver = makeChain([
      { actor: 'u', action: EVIDENCE_ACTIONS.CONSENT_ACCEPTED, metadata: { jurisdiction: 'EE', b2bInTrade: 'false', immediateDeliveryConsent: false } },
      { actor: 'sys', action: EVIDENCE_ACTIONS.SCAN_COMPLETED, metadata: { tier: 'quick' } },
      { actor: 'u', action: EVIDENCE_ACTIONS.REPORT_VIEWED, metadata: { channel: 'web_ui' } },
    ], { asDate: true });
    const euRes = evaluateRefundEligibility(euNoWaiver, { reason: 'changed_mind', b2bInTrade: true, requestedAt: '2026-12-09T00:00:00Z' });
    assert.equal(euRes.decision, 'HUMAN_LEGAL_REVIEW');
    assert.equal(euRes.policyRef, '/legal/refunds#scan-delivered-no-refund');
    assert.match(buildDisputeEvidencePacket(euNoWaiver, { scanId: 's', requestedAt: '2026-12-09T00:00:00Z' }).markdown, /b2bInTrade=false/);
    assert.equal(evaluateRefundEligibility(euNoWaiver, { reason: 'changed_mind', jurisdiction: 'EE', requestedAt: '2027-01-10T00:00:00Z' }).decision, 'DOES_NOT_QUALIFY');

    const statRes = evaluateRefundEligibility(euNoWaiver, { reason: 'statutory_substantial_failure', jurisdiction: 'NZ' });
    assert.equal(statRes.decision, 'HUMAN_LEGAL_REVIEW');
    assert.equal(statRes.policyRef, '/legal/refunds#scan-delivered-no-refund');

    // Regression guard: every emitted policyRef anchor must exist in website/app/legal/refunds/refunds-content.ts.
    const refundsSrc = fs.readFileSync(path.resolve(__dirname, '../website/app/legal/refunds/refunds-content.ts'), 'utf8');
    const anchors = new Set([...refundsSrc.matchAll(/id:\s*"([^"]+)"/g)].map((m) => m[1]));
    for (const out of [
      evaluateRefundEligibility(deliveredB2b, { reason: 'duplicate_charge' }),
      evaluateRefundEligibility([], {}),
      evaluateRefundEligibility(deliveredB2b, {}),
      euRes,
      statRes,
    ]) {
      assert.ok(out.policyRef.startsWith('/legal/refunds#'));
      assert.ok(anchors.has(out.policyRef.slice('/legal/refunds#'.length)), `dead anchor: ${out.policyRef}`);
    }

    const noConsent = makeChain([
      { actor: 'sys', action: EVIDENCE_ACTIONS.SCAN_COMPLETED, metadata: { tier: 'quick' } },
      { actor: 'u', action: EVIDENCE_ACTIONS.REPORT_VIEWED, metadata: { channel: 'web_ui' } },
    ]);
    assert.equal(evaluateRefundEligibility(noConsent, { reason: 'changed_mind', jurisdiction: 'US' }).reason, 'DELIVERED_FINAL_NO_CLICKWRAP_RECORD');
    assert.equal(buildDisputeEvidencePacket([null, ...deliveredB2b], null).decision, 'DOES_NOT_QUALIFY');
  });
});

describe('global chain verification, resourceType scoping & store write contracts (control pairs)', () => {
  beforeEach(() => ledger.at(1));
  afterEach(() => ledger.reset());

  it('rejects unknown actions and forbidden fields WITHOUT writing, and preserves custom resourceType with safe: true', async () => {
    const recordCalls = [];
    const safeCalls = [];
    const writeStore = {
      recordEvent: async (_s, p) => { recordCalls.push(p); return { id: 1, rowHash: 'a'.repeat(64) }; },
      recordEventSafe: async (_s, p) => { safeCalls.push(p); return { id: 2, rowHash: 'b'.repeat(64) }; },
    };
    await assert.rejects(() => recordEvidenceEvent(null, { actor: 'u1', action: 'bad.action', resourceId: 's1', auditStore: writeStore }), /unknown evidence action/);
    await assert.rejects(() => recordEvidenceEvent(null, { actor: 'u1', action: EVIDENCE_ACTIONS.REPORT_VIEWED, resourceId: 's1', safe: true, metadata: { keystrokes: 'x' }, auditStore: writeStore }), /forbidden evidence field/);
    assert.equal(recordCalls.length, 0);
    assert.equal(safeCalls.length, 0);

    await recordEvidenceEvent(null, { actor: 'u1', action: EVIDENCE_ACTIONS.REPORT_VIEWED, resourceId: 's1', metadata: { ip: '1.2.3.4' }, hmacSecret: TEST_HMAC_SECRET, auditStore: writeStore });
    await recordEvidenceEvent(null, { actor: 'u1', action: EVIDENCE_ACTIONS.REPORT_DOWNLOADED, resourceType: 'order', resourceId: 'ord-1', safe: true, metadata: { format: 'pdf' }, auditStore: writeStore });
    assert.equal(recordCalls.length, 1);
    assert.equal(recordCalls[0].resourceType, 'scan');
    assert.equal(safeCalls.length, 1);
    assert.deepEqual(safeCalls[0], { actor: 'u1', action: EVIDENCE_ACTIONS.REPORT_DOWNLOADED, resourceType: 'order', resourceId: 'ord-1', metadata: { format: 'pdf' } });
    await assert.rejects(() => loadScanEvidence(null, '  ', { auditStore: writeStore }), /scanId is required/);
  });

  it('returns empty intact non-truncated result when no rows exist and clamps query limit into [1, 1000]', async () => {
    const limits = [];
    const listOpts = [];
    const empty = await loadScanEvidence(null, 'scan-empty', { auditStore: makeAuditStore([], { limits, listOpts }) });
    assert.deepEqual(empty, { scanId: 'scan-empty', events: [], hashIntact: true, truncated: false });
    assert.deepEqual(listOpts[0], { resourceType: 'scan', resourceId: 'scan-empty', limit: 1000 });

    const clampLimits = [];
    for (const limit of [5000, -10, 0, 'invalid', 25]) {
      await loadScanEvidence(null, 's', { auditStore: makeAuditStore([], { limits: clampLimits }), limit });
    }
    assert.deepEqual(clampLimits, [1000, 1, 1000, 1000, 25]);
  });

  it('scopes listEvents to resourceType="scan" so stripe_session rows with same resourceId never count as scan evidence', async () => {
    const mixed = makeChain([
      { id: 1, actor: 'acct-1', action: EVIDENCE_ACTIONS.CONSENT_ACCEPTED, resourceType: 'stripe_session', resourceId: 'scan-001', metadata: { b2bInTrade: true } },
      { id: 2, actor: 'system', action: EVIDENCE_ACTIONS.SCAN_COMPLETED, resourceType: 'stripe_session', resourceId: 'scan-001', metadata: { tier: 'full' } },
      { id: 3, actor: 'acct-1', action: EVIDENCE_ACTIONS.REPORT_VIEWED, resourceType: 'stripe_session', resourceId: 'scan-001', metadata: { channel: 'web_ui' } },
    ]);
    const listOpts = [];
    const res = await assessRefundClaim(null, 'scan-001', { reason: 'non_delivery' }, { auditStore: makeAuditStore(mixed, { listOpts }) });
    assert.equal(listOpts[0].resourceType, 'scan');
    assert.equal(res.eventCount, 0);
    assert.equal(res.evaluation.reason, 'NO_EVIDENCE_EVENTS_RECORDED');
    assert.equal(res.disputePacket, null);

    // Even if a misbehaving store ignores opts.resourceType, defense-in-depth still filters out non-scan rows.
    const leakyStore = { ...makeAuditStore(mixed), async listEvents() { return mixed; } };
    const filtered = await loadScanEvidence(null, 'scan-001', { auditStore: leakyStore });
    assert.equal(filtered.events.length, 0);
    // Positive control: requesting resourceType="stripe_session" loads them cleanly.
    const explicit = await loadScanEvidence(null, 'scan-001', { auditStore: makeAuditStore(mixed), resourceType: 'stripe_session' });
    assert.equal(explicit.events.length, 3);
    assert.equal(explicit.hashIntact, true);
  });

  it('control pair: rejects forged non-consecutive GENESIS/spliced rows, accepts genuine interleaved global chain via real audit-log-store verifyChain', async () => {
    // 1. Positive control: genuine interleaved global chain across ids 1..6 (other scan occupies ids 2, 3, 4).
    const globalChain = makeChain([
      { id: 1, actor: 'acct-1', action: EVIDENCE_ACTIONS.CONSENT_ACCEPTED, resourceId: 'scan-001', metadata: { b2bInTrade: true, immediateDeliveryConsent: true } },
      { id: 2, actor: 'acct-9', action: EVIDENCE_ACTIONS.CONSENT_ACCEPTED, resourceId: 'scan-other', metadata: { b2bInTrade: false } },
      { id: 3, actor: 'system', action: EVIDENCE_ACTIONS.SCAN_COMPLETED, resourceId: 'scan-other', metadata: { tier: 'quick' } },
      { id: 4, actor: 'acct-9', action: EVIDENCE_ACTIONS.REPORT_VIEWED, resourceId: 'scan-other', metadata: { channel: 'web_ui' } },
      { id: 5, actor: 'system', action: EVIDENCE_ACTIONS.SCAN_COMPLETED, resourceId: 'scan-001', metadata: { tier: 'full' } },
      { id: 6, actor: 'acct-1', action: EVIDENCE_ACTIONS.REPORT_VIEWED, resourceId: 'scan-001', metadata: { channel: 'web_ui' } },
    ]);
    const realSql = makeMockSqlForRealVerifyChain(globalChain);
    const intact = await assessRefundClaim(realSql, 'scan-001', { reason: 'changed_mind' }, { auditStore: auditLog });
    assert.equal(intact.hashIntact, true);
    assert.equal(intact.eventCount, 3);
    assert.equal(intact.evaluation.decision, 'DOES_NOT_QUALIFY');
    assert.ok(intact.disputePacket && intact.disputePacket.access_activity_log.length === 3);

    // 2. Attack control A: two forged GENESIS rows at non-consecutive ids 1 and 5 MUST fail closed.
    const forgedTwoGenesis = [
      makeChain([{ id: 1, actor: 'system', action: EVIDENCE_ACTIONS.SCAN_COMPLETED, resourceId: 'scan-001', metadata: { tier: 'quick' } }])[0],
      makeChain([{ id: 5, actor: 'acct-1', action: EVIDENCE_ACTIONS.REPORT_VIEWED, resourceId: 'scan-001', metadata: { channel: 'web_ui' } }])[0],
    ];
    const forgedRes = await assessRefundClaim(makeMockSqlForRealVerifyChain(forgedTwoGenesis), 'scan-001', { reason: 'changed_mind' }, { auditStore: auditLog });
    assert.equal(forgedRes.hashIntact, false);
    assert.equal(forgedRes.evaluation.decision, 'HUMAN_LEGAL_REVIEW');
    assert.equal(forgedRes.evaluation.reason, 'LEDGER_INTEGRITY_FAILED');
    assert.equal(forgedRes.disputePacket, null);

    // 3. Attack control B: spliced row at non-consecutive id 5 (valid self-hash, forged prev_hash) in interleaved chain MUST fail closed.
    const forgedPrev = 'f'.repeat(64);
    const splicedGlobal = globalChain.map((r) => (r.id === 5
      ? {
        ...r,
        prev_hash: forgedPrev,
        row_hash: computeRowHash(forgedPrev, { actor: r.actor, action: r.action, resourceType: r.resource_type, resourceId: r.resource_id, metadata: r.metadata }),
      }
      : r));
    const splicedRes = await assessRefundClaim(makeMockSqlForRealVerifyChain(splicedGlobal), 'scan-001', { reason: 'changed_mind' }, { auditStore: auditLog });
    assert.equal(splicedRes.hashIntact, false);
    assert.equal(splicedRes.evaluation.reason, 'LEDGER_INTEGRITY_FAILED');
    assert.equal(splicedRes.disputePacket, null);
  });

  it('sorts string/int IDs without mutating input and fails closed on non-integer/duplicate IDs, missing verifyChain, null rows, and truncation priority', async () => {
    const chain = makeChain([
      { id: '1', actor: 'system', action: EVIDENCE_ACTIONS.SCAN_COMPLETED, metadata: { tier: 'quick' } },
      { id: '2', actor: 'acct-1', action: EVIDENCE_ACTIONS.REPORT_VIEWED, metadata: { channel: 'web_ui' } },
      { id: '10', actor: 'acct-1', action: EVIDENCE_ACTIONS.REPORT_DOWNLOADED, metadata: { format: 'pdf' } },
    ]);
    const input = [chain[2], chain[0], chain[1]];
    const noSortStore = { ...makeAuditStore(chain), async listEvents() { return input; } };
    const sorted = await loadScanEvidence(null, 'scan-001', { auditStore: noSortStore });
    assert.deepEqual(input.map((r) => r.id), ['10', '1', '2']);
    assert.deepEqual(sorted.events.map((r) => r.id), ['1', '2', '10']);
    assert.equal(sorted.hashIntact, true);

    // Non-integer IDs and mixed int/non-int IDs fail closed.
    const badIds = makeChain([{ id: 'x', actor: 'system', action: EVIDENCE_ACTIONS.SCAN_COMPLETED }, { id: 2, actor: 'acct-1', action: EVIDENCE_ACTIONS.REPORT_VIEWED }]);
    assert.equal((await loadScanEvidence(null, 'scan-001', { auditStore: makeAuditStore(badIds) })).hashIntact, false);

    // Missing verifyChain, throwing verifyChain, or rowsChecked=0 fail closed.
    assert.equal((await loadScanEvidence(null, 'scan-001', { auditStore: { computeRowHash, async listEvents() { return chain; } } })).hashIntact, false);
    assert.equal((await loadScanEvidence(null, 'scan-001', { auditStore: { ...makeAuditStore(chain), async verifyChain() { throw new Error('db down'); } } })).hashIntact, false);
    assert.equal((await loadScanEvidence(null, 'scan-001', { auditStore: { ...makeAuditStore(chain), async verifyChain() { return { ok: true, rowsChecked: 0 }; } } })).hashIntact, false);

    // Null row / null metadata / tampered payload fail closed.
    assert.equal((await loadScanEvidence(null, 'scan-001', { auditStore: makeAuditStore([null, ...chain]) })).hashIntact, false);
    assert.equal((await loadScanEvidence(null, 'scan-001', { auditStore: makeAuditStore(chain.map((r, i) => (i === 0 ? { ...r, metadata: null } : r))) })).hashIntact, false);
    assert.equal((await loadScanEvidence(null, 'scan-001', { auditStore: makeAuditStore(chain.map((r, i) => (i === 1 ? { ...r, actor: 'forged' } : r))) })).hashIntact, false);

    // Truncated vs corrupted+truncated priority.
    const full = makeChain(Array.from({ length: 1000 }, (_, i) => ({ id: i + 1, actor: 'acct-1', action: EVIDENCE_ACTIONS.REPORT_VIEWED, created_at: '2026-12-08T00:00:00.000Z' })));
    const truncatedOnly = await assessRefundClaim(null, 'scan-001', {}, { auditStore: makeAuditStore(full) });
    assert.equal(truncatedOnly.evaluation.reason, 'LEDGER_HISTORY_TRUNCATED');
    const corrupted = full.map((r, i) => (i === 500 ? { ...r, actor: 'corrupted' } : r));
    const both = await assessRefundClaim(null, 'scan-001', {}, { auditStore: makeAuditStore(corrupted) });
    assert.deepEqual([both.hashIntact, both.truncated, both.eventCount], [false, true, 1000]);
    assert.equal(both.evaluation.reason, 'LEDGER_INTEGRITY_FAILED');
    assert.equal(both.disputePacket, null);
  });
});

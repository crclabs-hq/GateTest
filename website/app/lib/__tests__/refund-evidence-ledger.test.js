'use strict';

const crypto = require('node:crypto');
const { describe, expect, test } = require('bun:test');
const {
  EVIDENCE_ACTIONS,
  recordEvidenceEvent,
  loadScanEvidence,
  assessRefundClaim,
} = require('../refund-evidence-ledger');
const {
  evaluateRefundEligibility,
  buildDisputeEvidencePacket,
} = require('../refund-eligibility');

const ACTION_VALUES = Object.values(EVIDENCE_ACTIONS);
const FIRST_ACTION = ACTION_VALUES[0];
const GENESIS_HASH = '0'.repeat(64);

function computeTestRowHash(prevHash, { actor, action, resourceType, resourceId, metadata }) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ prevHash, actor, action, resourceType, resourceId, metadata }))
    .digest('hex');
}

function makeRow({
  id = 1,
  prev_hash = GENESIS_HASH,
  actor = 'system',
  action = FIRST_ACTION,
  resource_type = 'scan',
  resource_id = 'scan_123',
  metadata = {},
  created_at = '2026-01-01T00:00:00.000Z',
} = {}) {
  const row_hash = computeTestRowHash(prev_hash, {
    actor,
    action,
    resourceType: resource_type,
    resourceId: resource_id,
    metadata,
  });
  return {
    id,
    prev_hash,
    actor,
    action,
    resource_type,
    resource_id,
    metadata,
    created_at,
    row_hash,
  };
}

function makeChainedRows(count, { startId = 1, resourceId = 'scan_123', action = FIRST_ACTION } = {}) {
  const rows = [];
  let prevHash = GENESIS_HASH;
  for (let i = 0; i < count; i += 1) {
    const row = makeRow({
      id: startId + i,
      prev_hash: prevHash,
      action,
      resource_id: resourceId,
      created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
    });
    rows.push(row);
    prevHash = row.row_hash;
  }
  return rows;
}

function createMockAuditStore({
  rows = [],
  recordResult = { id: 101 },
  safeResult = { id: 202 },
} = {}) {
  const listCalls = [];
  const recordCalls = [];
  const safeCalls = [];
  const hashCalls = [];

  return {
    listCalls,
    recordCalls,
    safeCalls,
    hashCalls,
    async listEvents(sql, opts) {
      listCalls.push({ sql, opts });
      return rows;
    },
    async recordEvent(sql, payload) {
      recordCalls.push({ sql, payload });
      return recordResult;
    },
    async recordEventSafe(sql, payload) {
      safeCalls.push({ sql, payload });
      return safeResult;
    },
    computeRowHash(prevHash, fields) {
      hashCalls.push({ prevHash, fields });
      return computeTestRowHash(prevHash, fields);
    },
  };
}

describe('refund-evidence-ledger', () => {
  test('re-exports EVIDENCE_ACTIONS as a non-empty map of string actions', () => {
    expect(EVIDENCE_ACTIONS).toBeDefined();
    expect(typeof EVIDENCE_ACTIONS).toBe('object');
    expect(ACTION_VALUES.length).toBeGreaterThan(0);
    for (const action of ACTION_VALUES) {
      expect(typeof action).toBe('string');
      expect(action.length).toBeGreaterThan(0);
    }
  });

  describe('recordEvidenceEvent', () => {
    test('rejects unknown actions without calling the audit store', async () => {
      const sql = Symbol('sql');
      const auditStore = createMockAuditStore();

      await expect(
        recordEvidenceEvent(sql, {
          actor: 'billing',
          action: 'not.a.valid.evidence.action',
          resourceId: 'scan_1',
          auditStore,
        }),
      ).rejects.toThrow('unknown evidence action "not.a.valid.evidence.action"');

      await expect(
        recordEvidenceEvent(sql, {
          actor: 'billing',
          action: undefined,
          resourceId: 'scan_1',
          auditStore,
        }),
      ).rejects.toThrow('unknown evidence action');

      expect(auditStore.recordCalls).toHaveLength(0);
      expect(auditStore.safeCalls).toHaveLength(0);
    });

    test('records a valid action with default resourceType and metadata via recordEvent', async () => {
      const sql = Symbol('sql');
      const auditStore = createMockAuditStore({ recordResult: { id: 7, ok: true } });

      const result = await recordEvidenceEvent(sql, {
        actor: 'worker',
        action: FIRST_ACTION,
        resourceId: 'scan_abc',
        auditStore,
      });

      expect(result).toEqual({ id: 7, ok: true });
      expect(auditStore.recordCalls).toHaveLength(1);
      expect(auditStore.safeCalls).toHaveLength(0);
      expect(auditStore.recordCalls[0]).toEqual({
        sql,
        payload: {
          actor: 'worker',
          action: FIRST_ACTION,
          resourceType: 'scan',
          resourceId: 'scan_abc',
          metadata: {},
        },
      });
    });

    test('routes to recordEventSafe when safe is true and preserves custom resourceType', async () => {
      const sql = Symbol('sql');
      const auditStore = createMockAuditStore({ safeResult: { id: 9, safe: true } });

      const result = await recordEvidenceEvent(sql, {
        actor: 'checkout',
        action: FIRST_ACTION,
        resourceType: 'order',
        resourceId: 'ord_99',
        metadata: {},
        safe: true,
        auditStore,
      });

      expect(result).toEqual({ id: 9, safe: true });
      expect(auditStore.recordCalls).toHaveLength(0);
      expect(auditStore.safeCalls).toHaveLength(1);
      expect(auditStore.safeCalls[0]).toEqual({
        sql,
        payload: {
          actor: 'checkout',
          action: FIRST_ACTION,
          resourceType: 'order',
          resourceId: 'ord_99',
          metadata: {},
        },
      });
    });

    test('fails closed on forbidden privacy fields in strict mode without writing to audit store', async () => {
      const sql = Symbol('sql');
      const auditStore = createMockAuditStore();

      await expect(
        recordEvidenceEvent(sql, {
          actor: 'checkout',
          action: FIRST_ACTION,
          resourceId: 'scan_pii',
          metadata: {
            email: 'customer@example.com',
            ip: '203.0.113.10',
            ip_address: '203.0.113.10',
            ipAddress: '203.0.113.10',
            password: 'secret-password',
            authorization: 'Bearer secret-token',
            cookie: 'session=abc',
            source_code: 'console.log(1)',
            raw_body: 'raw payload',
            credit_card: '4242424242424242',
            card_number: '4242424242424242',
            phone: '+6421000000',
          },
          auditStore,
        }),
      ).rejects.toThrow();

      expect(auditStore.recordCalls).toHaveLength(0);
      expect(auditStore.safeCalls).toHaveLength(0);
    });
  });

  describe('loadScanEvidence', () => {
    test('throws when scanId is missing, empty, whitespace, or non-string', async () => {
      const sql = Symbol('sql');
      const auditStore = createMockAuditStore();

      for (const badId of ['', '   ', null, undefined, 12345]) {
        await expect(loadScanEvidence(sql, badId, { auditStore })).rejects.toThrow('scanId is required');
      }
      expect(auditStore.listCalls).toHaveLength(0);
    });

    test('returns empty intact non-truncated result when no rows exist', async () => {
      const sql = Symbol('sql');
      const auditStore = createMockAuditStore({ rows: [] });

      const result = await loadScanEvidence(sql, 'scan_empty', { auditStore });

      expect(result).toEqual({
        scanId: 'scan_empty',
        events: [],
        hashIntact: true,
        truncated: false,
      });
      expect(auditStore.listCalls).toEqual([
        { sql, opts: { resourceId: 'scan_empty', limit: 1000 } },
      ]);
    });

    test('clamps and defaults the query limit into [1, 1000]', async () => {
      const sql = Symbol('sql');
      const auditStore = createMockAuditStore({ rows: [] });

      await loadScanEvidence(sql, 'scan_1', { auditStore, limit: 5000 });
      await loadScanEvidence(sql, 'scan_2', { auditStore, limit: -10 });
      await loadScanEvidence(sql, 'scan_3', { auditStore, limit: 0 });
      await loadScanEvidence(sql, 'scan_4', { auditStore, limit: 'invalid' });
      await loadScanEvidence(sql, 'scan_5', { auditStore, limit: 25 });

      expect(auditStore.listCalls.map((c) => c.opts.limit)).toEqual([1000, 1, 1000, 1000, 25]);
    });

    test('marks truncated true when row count reaches effectiveLimit', async () => {
      const sql = Symbol('sql');
      const rows = makeChainedRows(2, { resourceId: 'scan_lim' });
      const auditStore = createMockAuditStore({ rows });

      const exactLimit = await loadScanEvidence(sql, 'scan_lim', { auditStore, limit: 2 });
      expect(exactLimit.truncated).toBe(true);
      expect(exactLimit.hashIntact).toBe(true);
      expect(exactLimit.events).toHaveLength(2);

      const belowLimit = await loadScanEvidence(sql, 'scan_lim', { auditStore, limit: 3 });
      expect(belowLimit.truncated).toBe(false);
      expect(belowLimit.hashIntact).toBe(true);
    });

    test('sorts rows by numeric integer ID without mutating input array and verifies contiguous hashes', async () => {
      const sql = Symbol('sql');
      const row1 = makeRow({ id: '1', prev_hash: GENESIS_HASH, created_at: '2026-01-01T00:00:03.000Z' });
      const row2 = makeRow({ id: '2', prev_hash: row1.row_hash, created_at: '2026-01-01T00:00:02.000Z' });
      const row10 = makeRow({ id: '10', prev_hash: 'a'.repeat(64), created_at: '2026-01-01T00:00:01.000Z' });
      const rows = [row10, row1, row2];
      const auditStore = createMockAuditStore({ rows });

      const result = await loadScanEvidence(sql, 'scan_123', { auditStore });

      expect(rows.map((r) => r.id)).toEqual(['10', '1', '2']);
      expect(result.events.map((r) => r.id)).toEqual(['1', '2', '10']);
      expect(result.hashIntact).toBe(true);
      expect(result.truncated).toBe(false);
      expect(auditStore.hashCalls[0]).toEqual({
        prevHash: GENESIS_HASH,
        fields: {
          actor: row1.actor,
          action: row1.action,
          resourceType: row1.resource_type,
          resourceId: row1.resource_id,
          metadata: row1.metadata,
        },
      });
    });

    test('falls back to created_at chronological ordering when IDs are missing or non-integer', async () => {
      const sql = Symbol('sql');
      const later = makeRow({ id: null, prev_hash: 'b'.repeat(64), created_at: '2026-01-01T00:10:00.000Z' });
      const earlier = makeRow({ id: 'non-int', prev_hash: 'a'.repeat(64), created_at: '2026-01-01T00:05:00.000Z' });
      const auditStore = createMockAuditStore({ rows: [later, earlier] });

      const result = await loadScanEvidence(sql, 'scan_123', { auditStore });

      expect(result.events.map((r) => r.created_at)).toEqual([
        '2026-01-01T00:05:00.000Z',
        '2026-01-01T00:10:00.000Z',
      ]);
      expect(result.hashIntact).toBe(true);
    });

    test('allows non-contiguous IDs with independent prev_hash values from interleaved scans', async () => {
      const sql = Symbol('sql');
      const row1 = makeRow({ id: 1, prev_hash: GENESIS_HASH });
      const row5 = makeRow({ id: 5, prev_hash: 'c'.repeat(64) });
      const auditStore = createMockAuditStore({ rows: [row1, row5] });

      const result = await loadScanEvidence(sql, 'scan_123', { auditStore });

      expect(result.hashIntact).toBe(true);
      expect(result.events).toHaveLength(2);
    });

    test('fails closed when rows contain null or non-object entries', async () => {
      const sql = Symbol('sql');
      const validRow = makeRow({ id: 1 });
      const auditStore = createMockAuditStore({ rows: [validRow, null] });

      const result = await loadScanEvidence(sql, 'scan_123', { auditStore });

      expect(result.hashIntact).toBe(false);
      expect(result.events).toEqual([]);
    });

    test('fails closed on missing or invalid prev_hash, row_hash, or metadata', async () => {
      const sql = Symbol('sql');
      const invalidCases = [
        { ...makeRow({ id: 1 }), prev_hash: '' },
        { ...makeRow({ id: 1 }), prev_hash: null },
        { ...makeRow({ id: 1 }), row_hash: '' },
        { ...makeRow({ id: 1 }), row_hash: undefined },
        { ...makeRow({ id: 1 }), metadata: null },
        { ...makeRow({ id: 1 }), metadata: 'not-an-object' },
        { ...makeRow({ id: 1 }), metadata: [] },
      ];

      for (const badRow of invalidCases) {
        const auditStore = createMockAuditStore({ rows: [badRow] });
        const result = await loadScanEvidence(sql, 'scan_123', { auditStore });
        expect(result.hashIntact).toBe(false);
      }
    });

    test('fails closed when contiguous rows break prev_hash linkage even if each row hash self-matches', async () => {
      const sql = Symbol('sql');
      const row1 = makeRow({ id: 10, prev_hash: GENESIS_HASH });
      const row2 = makeRow({ id: 11, prev_hash: 'f'.repeat(64) });
      const auditStore = createMockAuditStore({ rows: [row1, row2] });

      const result = await loadScanEvidence(sql, 'scan_123', { auditStore });

      expect(result.hashIntact).toBe(false);
    });

    test('fails closed when a row payload was tampered with after hashing', async () => {
      const sql = Symbol('sql');
      const row = makeRow({ id: 1, actor: 'system' });
      row.actor = 'tampered-actor';
      const auditStore = createMockAuditStore({ rows: [row] });

      const result = await loadScanEvidence(sql, 'scan_123', { auditStore });

      expect(result.hashIntact).toBe(false);
    });
  });

  describe('assessRefundClaim', () => {
    test('propagates scanId validation errors', async () => {
      const sql = Symbol('sql');
      const auditStore = createMockAuditStore();

      await expect(assessRefundClaim(sql, '', {}, { auditStore })).rejects.toThrow('scanId is required');
    });

    test('fails closed to HUMAN_LEGAL_REVIEW with no dispute packet when hash integrity fails', async () => {
      const sql = Symbol('sql');
      const rows = makeChainedRows(2, { resourceId: 'scan_tampered' });
      rows[1].metadata = { altered: true };
      const auditStore = createMockAuditStore({ rows });

      const assessment = await assessRefundClaim(sql, 'scan_tampered', { reason: 'chargeback' }, { auditStore });

      expect(assessment).toEqual({
        scanId: 'scan_tampered',
        hashIntact: false,
        truncated: false,
        eventCount: 2,
        evaluation: {
          decision: 'HUMAN_LEGAL_REVIEW',
          reason: 'LEDGER_INTEGRITY_FAILED',
          recommendedAction:
            'Audit hash chain verification failed; do not auto-refuse or submit a dispute packet until an engineer investigates.',
          policyRef: '/legal/refunds#scan-did-not-complete',
          abuseFlag: false,
          summary: {
            delivered: false,
            hasConsentRecord: false,
            b2bInTrade: false,
            immediateConsent: false,
            deliveryCount: 0,
          },
          deliveryProof: [],
        },
        disputePacket: null,
      });
    });

    test('fails closed to HUMAN_LEGAL_REVIEW with LEDGER_HISTORY_TRUNCATED when 1000 rows are returned', async () => {
      const sql = Symbol('sql');
      const rows = makeChainedRows(1000, { resourceId: 'scan_huge' });
      const auditStore = createMockAuditStore({ rows });

      const assessment = await assessRefundClaim(sql, 'scan_huge', {}, { auditStore });

      expect(assessment).toEqual({
        scanId: 'scan_huge',
        hashIntact: true,
        truncated: true,
        eventCount: 1000,
        evaluation: {
          decision: 'HUMAN_LEGAL_REVIEW',
          reason: 'LEDGER_HISTORY_TRUNCATED',
          recommendedAction:
            'Scan event history exceeded query limit; inspect full PostgreSQL audit trail manually before deciding.',
          policyRef: '/legal/refunds#scan-did-not-complete',
          abuseFlag: false,
          summary: {
            delivered: false,
            hasConsentRecord: false,
            b2bInTrade: false,
            immediateConsent: false,
            deliveryCount: 0,
          },
          deliveryProof: [],
        },
        disputePacket: null,
      });
    });

    test('prioritizes LEDGER_INTEGRITY_FAILED when history is both truncated and corrupted', async () => {
      const sql = Symbol('sql');
      const rows = makeChainedRows(1000, { resourceId: 'scan_both' });
      rows[500].actor = 'corrupted';
      const auditStore = createMockAuditStore({ rows });

      const assessment = await assessRefundClaim(sql, 'scan_both', {}, { auditStore });

      expect(assessment.hashIntact).toBe(false);
      expect(assessment.truncated).toBe(true);
      expect(assessment.eventCount).toBe(1000);
      expect(assessment.evaluation.decision).toBe('HUMAN_LEGAL_REVIEW');
      expect(assessment.evaluation.reason).toBe('LEDGER_INTEGRITY_FAILED');
      expect(assessment.disputePacket).toBeNull();
    });

    test('evaluates intact non-truncated history and builds disputePacket only for DOES_NOT_QUALIFY', async () => {
      const sql = Symbol('sql');
      const rows = makeChainedRows(2, { resourceId: 'scan_valid' });
      const auditStore = createMockAuditStore({ rows });
      const claim = { reason: 'customer_request' };

      const assessment = await assessRefundClaim(sql, 'scan_valid', claim, { auditStore });
      const expectedEvaluation = evaluateRefundEligibility(rows, claim);
      const expectedPacket = expectedEvaluation.decision === 'DOES_NOT_QUALIFY'
        ? buildDisputeEvidencePacket(rows, { ...claim, scanId: 'scan_valid' })
        : null;

      expect(assessment).toEqual({
        scanId: 'scan_valid',
        hashIntact: true,
        truncated: false,
        eventCount: 2,
        evaluation: expectedEvaluation,
        disputePacket: expectedPacket,
      });
    });

    test('defaults claim argument cleanly when omitted', async () => {
      const sql = Symbol('sql');
      const rows = makeChainedRows(1, { resourceId: 'scan_default_claim' });
      const auditStore = createMockAuditStore({ rows });

      const assessment = await assessRefundClaim(sql, 'scan_default_claim', undefined, { auditStore });
      const expectedEvaluation = evaluateRefundEligibility(rows, {});

      expect(assessment.scanId).toBe('scan_default_claim');
      expect(assessment.hashIntact).toBe(true);
      expect(assessment.truncated).toBe(false);
      expect(assessment.eventCount).toBe(1);
      expect(assessment.evaluation).toEqual(expectedEvaluation);
    });
  });
});

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { buildProvenance, signProvenance } = require('../src/core/report-provenance');
const {
  ESTATE_FRESHNESS_MAX_AGE_MS, SUBMIT_FAILURE_EXIT_CODE,
  verifyEstateReportSubmission, evaluateEstateFreshness, formatSubmitFailure,
} = require('../src/core/estate-daily-intake');

const NOW_ISO = '2026-12-04T12:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);
const HOUR_MS = 60 * 60 * 1000;
const TEST_KEY = 'estate-signing-key-unit-test-2026-01';
const VALID_SIG = () => ({ ok: true });

function makeReport(overrides = {}) {
  return {
    suite: 'full', commitSha: 'a1b2c3d4e5f6',
    timestamp: new Date(NOW_MS - 10 * 60 * 1000).toISOString(),
    capped: false, truncated: false, filesRead: 420, filesTotal: 420,
    findingsCount: 3, blockingCount: 1, notCheckedCount: 0,
    signature: { algorithm: 'HMAC-SHA256', keyId: 'abc123def456', signature: 'deadbeef' },
    ...overrides,
  };
}

function makeHmacReport(key) {
  const results = [{ module: 'security', status: 'passed', checks: [] }];
  const provenance = buildProvenance({
    timestamp: new Date(NOW_MS - 5 * 60 * 1000).toISOString(),
    gateStatus: 'PASSED', results, deferred: [], notChecked: [],
  }, { env: { GIT_COMMIT: 'f00ba4deadbeef' } });
  return {
    suite: 'full',
    gatetest: { version: '1.64.1', timestamp: provenance.timestamp, gateStatus: 'PASSED' },
    summary: { budgetLimited: false, interrupted: false, nothingChecked: false, deferred: [] },
    results, findings: [], findingSummary: { total: 0, blocking: 0 },
    provenance, signature: signProvenance(provenance, key),
  };
}

describe('GT-F.240 verifyEstateReportSubmission control pairs', () => {
  it('(a) accepts valid signed uncapped full report and real HMAC round-trip (200)', () => {
    const res = verifyEstateReportSubmission({
      repo: 'ccantynz/tallrig', tokenRepo: 'ccantynz/tallrig',
      report: makeReport(), verifySignature: VALID_SIG, now: NOW_MS,
    });
    assert.equal(res.accepted, true);
    assert.equal(res.statusCode, 200);
    assert.equal(res.record.repo, 'ccantynz/tallrig');
    assert.equal(res.record.commitSha, 'a1b2c3d4e5f6');
    assert.equal(res.record.acceptedAt, NOW_ISO);
    assert.deepEqual([res.record.findingsCount, res.record.blockingCount, res.record.notCheckedCount], [3, 1, 0]);
    assert.match(res.record.digest, /^[a-f0-9]{64}$/);

    const hmacOk = verifyEstateReportSubmission({
      repo: 'ccantynz/gatetest', tokenRepo: 'ccantynz/gatetest',
      report: makeHmacReport(TEST_KEY), signingKey: TEST_KEY, now: NOW_MS,
    });
    assert.equal(hmacOk.accepted, true);
    assert.equal(hmacOk.statusCode, 200);
    assert.equal(hmacOk.record.commitSha, 'f00ba4deadbeef');
  });

  it('(b) tenant pair: rejects token scoped to ccantynz/tallrig filing ccantynz/merjax.com (403)', () => {
    for (const tokenRepo of ['ccantynz/tallrig', '', null]) {
      const res = verifyEstateReportSubmission({
        repo: 'ccantynz/merjax.com', tokenRepo,
        report: makeReport(), verifySignature: VALID_SIG, now: NOW_MS,
      });
      assert.equal(res.accepted, false);
      assert.equal(res.statusCode, 403);
      assert.equal(res.reason, 'tenant_repo_mismatch');
    }
  });

  it('(c) rejects missing, unsigned, failing, or tampered signature (401)', () => {
    const tampered = makeHmacReport(TEST_KEY);
    tampered.gatetest.gateStatus = 'BLOCKED';
    const cases = [
      { report: makeReport({ signature: null }), verifySignature: VALID_SIG },
      { report: makeReport(), verifySignature: () => false },
      { report: tampered, signingKey: TEST_KEY },
    ];
    for (const c of cases) {
      const res = verifyEstateReportSubmission({
        repo: 'ccantynz/tallrig', tokenRepo: 'ccantynz/tallrig', now: NOW_MS, ...c,
      });
      assert.equal(res.accepted, false);
      assert.equal(res.statusCode, 401);
      assert.equal(res.reason, 'invalid_signature');
    }
  });

  it('(d) rejects non-full suite such as suite: quick (400)', () => {
    const res = verifyEstateReportSubmission({
      repo: 'ccantynz/tallrig', tokenRepo: 'ccantynz/tallrig',
      report: makeReport({ suite: 'quick' }), verifySignature: VALID_SIG, now: NOW_MS,
    });
    assert.equal(res.accepted, false);
    assert.equal(res.statusCode, 400);
    assert.equal(res.reason, 'suite_must_be_full');
  });

  it('(e) rejects capped/truncated/partial scans (400) and allows explicit clean exclusion (200)', () => {
    for (const patch of [{ capped: true }, { truncated: true }, { filesRead: 300, filesTotal: 420 }, { summary: { budgetLimited: true } }]) {
      const res = verifyEstateReportSubmission({
        repo: 'ccantynz/tallrig', tokenRepo: 'ccantynz/tallrig',
        report: makeReport(patch), verifySignature: VALID_SIG, now: NOW_MS,
      });
      assert.equal(res.accepted, false);
      assert.equal(res.statusCode, 400);
      assert.equal(res.reason, 'scan_must_be_uncapped');
    }
    const cleanExcl = verifyEstateReportSubmission({
      repo: 'ccantynz/tallrig', tokenRepo: 'ccantynz/tallrig',
      report: makeReport({ filesRead: 400, filesTotal: 420, filesExcluded: 20 }),
      verifySignature: VALID_SIG, now: NOW_MS,
    });
    assert.equal(cleanExcl.accepted, true);
    assert.equal(cleanExcl.statusCode, 200);
  });

  it('(f) rejects stale, future, or missing timestamps outside replay window (400)', () => {
    const badTimestamps = [new Date(NOW_MS - 3 * HOUR_MS).toISOString(), new Date(NOW_MS + 15 * 60 * 1000).toISOString(), null];
    for (const timestamp of badTimestamps) {
      const res = verifyEstateReportSubmission({
        repo: 'ccantynz/tallrig', tokenRepo: 'ccantynz/tallrig',
        report: makeReport({ timestamp }), verifySignature: VALID_SIG, now: NOW_MS,
      });
      assert.equal(res.accepted, false);
      assert.equal(res.statusCode, 400);
      assert.equal(res.reason, 'timestamp_out_of_window');
    }
  });
});

describe('GT-F.240 evaluateEstateFreshness control pairs', () => {
  it('reads green at 12h, red (stale_over_26h) at 27h, red (never_reported) when absent', () => {
    assert.equal(ESTATE_FRESHNESS_MAX_AGE_MS, 26 * HOUR_MS);
    const allFresh = evaluateEstateFreshness({
      expectedRepos: ['ccantynz/tallrig', 'ccantynz/gatetest'],
      latestByRepo: {
        'ccantynz/tallrig': { acceptedAt: new Date(NOW_MS - 12 * HOUR_MS).toISOString(), commitSha: 'aaa111' },
        'ccantynz/gatetest': { acceptedAt: new Date(NOW_MS - 2 * HOUR_MS).toISOString(), commitSha: 'bbb222' },
      },
      now: NOW_MS,
    });
    assert.equal(allFresh.status, 'green');
    assert.equal(allFresh.checked, true);
    assert.equal(allFresh.healthy, true);
    assert.deepEqual(allFresh.staleRepos, []);
    assert.deepEqual([allFresh.platforms[0].ageHours, allFresh.platforms[0].commitSha], [12, 'aaa111']);

    const mixed = evaluateEstateFreshness({
      expectedRepos: ['ccantynz/tallrig', 'ccantynz/merjax.com', 'ccantynz/sazvy'],
      latestByRepo: {
        'ccantynz/tallrig': { acceptedAt: new Date(NOW_MS - 12 * HOUR_MS).toISOString(), commitSha: 'aaa111' },
        'ccantynz/merjax.com': { acceptedAt: new Date(NOW_MS - 27 * HOUR_MS).toISOString(), commitSha: 'ccc333' },
      },
      now: NOW_MS,
    });
    assert.equal(mixed.status, 'red');
    assert.equal(mixed.healthy, false);
    assert.deepEqual(mixed.staleRepos, ['ccantynz/merjax.com', 'ccantynz/sazvy']);
    assert.equal(mixed.platforms[1].reason, 'stale_over_26h');
    assert.equal(mixed.platforms[1].ageHours, 27);
    assert.equal(mixed.platforms[2].reason, 'never_reported');
  });

  it('returns honest not_checked when intake store is unreadable', () => {
    const res = evaluateEstateFreshness({ expectedRepos: ['ccantynz/tallrig'], latestByRepo: null, now: NOW_MS });
    assert.equal(res.status, 'not_checked');
    assert.equal(res.checked, false);
    assert.equal(res.healthy, false);
    assert.equal(res.reason, 'intake_store_unreadable');
    assert.deepEqual(res.platforms, []);
  });
});

describe('GT-F.240 formatSubmitFailure non-silence control', () => {
  it('always returns exitCode 4, ok false, and redacts bearer/estate tokens', () => {
    assert.equal(SUBMIT_FAILURE_EXIT_CODE, 4);
    const netErr = formatSubmitFailure(new Error('ECONNREFUSED Bearer gtes_secret1234567890'));
    assert.equal(netErr.exitCode, 4);
    assert.equal(netErr.ok, false);
    assert.doesNotMatch(netErr.message, /gtes_secret/);
    assert.match(netErr.message, /SUBMIT: NOT SENT/);

    const rej = formatSubmitFailure({ accepted: false, statusCode: 403, reason: 'tenant_repo_mismatch' });
    assert.equal(rej.exitCode, 4);
    assert.equal(rej.ok, false);
    assert.match(rej.message, /SUBMIT: REJECTED 403 tenant_repo_mismatch/);

    const empty = formatSubmitFailure(null);
    assert.deepEqual([empty.exitCode, empty.ok], [4, false]);
  });
});

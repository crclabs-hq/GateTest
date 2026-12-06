'use strict';

// Control pairs & stage-1 schema test for [GT-F.224] (ADR-026 engine-fix rescans).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  ENGINE_FIX_SOURCE,
  BUDGET_POOL,
  DEFAULT_WINDOW_MS,
  getEngineFixRescanMode,
  isEngineFixRescanEnabled,
  pickSupersedesEventId,
  isEligibleForRescan,
  planEngineFixRescans,
  buildEngineFixCallbackPayload,
  validateVerdictEngineFixPayload,
  parseOpenPrHeadsResponse,
  classifyCallbackResponse,
} = require('../src/core/engine-fix-rescan');

const ROOT = path.resolve(__dirname, '..');
const VER_1 = '7c7a331687e2f0b4d95a1c6e3b8f204d5a9c7e11';
const VER_2 = '9e4b11223344556677889900aabbccddeeff0011';
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const EVT_1 = '3f2b8c1e-0d4a-4b7e-9a51-6c2d8e4f1a07';
const EVT_2 = '7d1c4e52-9b3a-4f6e-8a20-3e5b9c1d7f44';

function makeHead(over = {}) {
  return {
    repo: 'acme/widgets',
    prNumber: 42,
    headSha: SHA_A,
    verdictStatus: 'cut',
    eventId: EVT_1,
    headPushedAt: '2026-11-20T02:51:12.000Z',
    ...over,
  };
}

describe('[GT-F.224] ADR-026 engine-fix rescans (control pairs)', () => {
  it('Control 1: eligible verdicts fire; completed verdicts, host-word disagreements, and missing supersedes stay quiet', () => {
    for (const status of ['cut', 'truncated', 'scope_fallback', 'diff_scope_fallback', 'errored', 'not_checked']) {
      const res = isEligibleForRescan(makeHead({ verdictStatus: status }), { targetEngineVersion: VER_1 });
      assert.equal(res.eligible, true, `expected ${status} to be eligible`);
    }
    for (const status of ['completed', 'passed', 'failed']) {
      const res = isEligibleForRescan(makeHead({ verdictStatus: status, scanComplete: true }), { targetEngineVersion: VER_1 });
      assert.equal(res.eligible, false, `completed verdict ${status} must NOT be eligible`);
      assert.equal(res.reason, 'verdict_completed');
    }
    // Host-word cross-check: host claims cut, GateTest stored row says complete -> skipped_disagree
    const disagree = isEligibleForRescan(makeHead({ verdictStatus: 'cut' }), {
      targetEngineVersion: VER_1,
      storedRowsByEventId: { [EVT_1]: { status: 'passed', scanComplete: true, diffScopeFallback: false } },
    });
    assert.deepEqual({ eligible: disagree.eligible, reason: disagree.reason }, { eligible: false, reason: 'skipped_disagree' });
    const agree = isEligibleForRescan(makeHead({ verdictStatus: 'cut' }), {
      targetEngineVersion: VER_1,
      storedRowsByEventId: { [EVT_1]: { status: 'error', scanComplete: false } },
    });
    assert.equal(agree.eligible, true);
    // Supersedes pick: gatetest.event_id -> gatetest_request.event_id -> null (not eligible)
    assert.equal(pickSupersedesEventId({ gatetest: { event_id: EVT_1 }, gatetest_request: { event_id: EVT_2 } }), EVT_1);
    assert.equal(pickSupersedesEventId({ gatetest: null, gatetest_request: { event_id: EVT_2 } }), EVT_2);
    const noSup = isEligibleForRescan(makeHead({ eventId: null }), { targetEngineVersion: VER_1 });
    assert.equal(noSup.eligible, false);
    assert.equal(noSup.reason, 'missing_supersedes_event_id');
  });

  it('Control 2: once per (head, version); same version skips (including cut-again), next version is eligible', () => {
    const prior = [{ repo: 'acme/widgets', headSha: SHA_A, engineVersion: VER_1 }];
    const dup = isEligibleForRescan(makeHead(), { targetEngineVersion: VER_1, priorRescans: prior });
    assert.equal(dup.eligible, false);
    assert.equal(dup.reason, 'already_rescanned_for_version');
    const shortDup = isEligibleForRescan(makeHead(), { targetEngineVersion: VER_1, priorRescans: [{ repo: 'acme/widgets', headSha: SHA_A, engineVersion: VER_1.slice(0, 10) }] });
    assert.equal(shortDup.eligible, false);
    const bumped = isEligibleForRescan(makeHead(), { targetEngineVersion: VER_2, priorRescans: prior });
    assert.equal(bumped.eligible, true);
  });

  it('Control 3: rate limit 2 per 5 minutes, newest-pushed first, and 3rd launch allowed at 5m+1s', () => {
    const t0 = Date.parse('2026-11-20T03:00:00.000Z');
    const heads = [1, 2, 3, 4, 5].map((n) => makeHead({
      prNumber: n,
      headSha: String(n).repeat(40),
      eventId: `00000000-0000-4000-8000-00000000000${n}`,
      headPushedAt: `2026-11-20T02:0${n}:00.000Z`,
    }));
    const plan = planEngineFixRescans(heads, {
      env: { GATETEST_ENGINE_FIX_RESCANS: '1' },
      targetEngineVersion: VER_1,
      nowMs: t0,
    });
    assert.equal(plan.eligibleCount, 5);
    assert.equal(plan.scheduled.length, 2);
    assert.equal(plan.deferredByRateLimit.length, 3);
    assert.deepEqual(plan.scheduled.map((j) => j.prNumber), [5, 4]);
    // 3rd launch inside 5m is deferred; at 5m + 1s it fires
    const inside = planEngineFixRescans([heads[0]], {
      env: { GATETEST_ENGINE_FIX_RESCANS: '1' }, targetEngineVersion: VER_1,
      recentEnqueuedAt: [t0, t0 + 1000], nowMs: t0 + DEFAULT_WINDOW_MS - 1000,
    });
    assert.equal(inside.scheduled.length, 0);
    assert.equal(inside.deferredByRateLimit.length, 1);
    const after = planEngineFixRescans([heads[0]], {
      env: { GATETEST_ENGINE_FIX_RESCANS: '1' }, targetEngineVersion: VER_1,
      recentEnqueuedAt: [t0, t0 + 1000], nowMs: t0 + DEFAULT_WINDOW_MS + 1000,
    });
    assert.equal(after.scheduled.length, 1);
  });

  it('Control 4: stale heads and closed PRs are dropped; customer caps remain untouched', () => {
    const stale = makeHead({ prNumber: 9, headSha: SHA_A, headPushedAt: '2026-11-20T01:00:00.000Z' });
    const newer = makeHead({ prNumber: 9, headSha: SHA_B, headPushedAt: '2026-11-20T02:00:00.000Z', eventId: EVT_2 });
    const closed = makeHead({ prNumber: 10, headSha: 'c'.repeat(40), isOpen: false });
    const plan = planEngineFixRescans([stale, newer, closed], {
      env: { GATETEST_ENGINE_RESCAN: 'on' },
      targetEngineVersion: VER_1,
    });
    assert.equal(plan.eligibleCount, 1);
    assert.equal(plan.scheduled.length, 1);
    assert.equal(plan.scheduled[0].headSha, SHA_B);
    assert.equal(plan.reasons.superseded_by_newer_head, 1);
    assert.equal(plan.reasons.dropped_closed, 1);
    assert.equal(plan.budgetPool, BUDGET_POOL);
    assert.equal(plan.countsAgainstCustomerCap, false);
    assert.equal(plan.scheduled[0].countsAgainstCustomerCap, false);
    assert.equal(plan.scheduled[0].priority, 'low');
  });

  it('Control 5: dark flag defaults OFF, dry run reports eligible count and scan-box minutes, callback and fixtures validate', () => {
    assert.equal(isEngineFixRescanEnabled({}), false);
    assert.equal(getEngineFixRescanMode({}), 'off');
    assert.equal(isEngineFixRescanEnabled({ GATETEST_ENGINE_FIX_RESCANS: '1' }), true);
    assert.equal(getEngineFixRescanMode({ GATETEST_ENGINE_RESCAN: 'dry' }), 'dry');
    assert.equal(isEngineFixRescanEnabled({ GATETEST_ENGINE_RESCAN: 'dry' }), false);

    const heads = [makeHead({ prNumber: 1, headSha: SHA_A }), makeHead({ prNumber: 2, headSha: SHA_B, eventId: EVT_2 })];
    const offPlan = planEngineFixRescans(heads, { env: {}, targetEngineVersion: VER_1 });
    assert.equal(offPlan.enabled, false);
    assert.equal(offPlan.scheduled.length, 0);

    const dryPlan = planEngineFixRescans(heads, { env: {}, dryRun: true, targetEngineVersion: VER_1 });
    assert.equal(dryPlan.enabled, false);
    assert.equal(dryPlan.dryRun, true);
    assert.equal(dryPlan.eligibleCount, 2);
    assert.equal(dryPlan.estimatedScanBoxMinutes, 8.33);

    // Callback additive fields & non-mutation of customer scan payload + fail-closed checks
    const base = { repository: 'acme/widgets', sha: SHA_A, ref: 'refs/heads/feat', status: 'passed', eventId: EVT_2 };
    const beforeKeys = Object.keys(base);
    const cb = buildEngineFixCallbackPayload(base, { engineVersion: VER_1, supersedesEventId: EVT_1 });
    assert.deepEqual(Object.keys(base), beforeKeys);
    assert.equal(cb.source, ENGINE_FIX_SOURCE);
    assert.equal(cb.engine_version, VER_1);
    assert.equal(cb.supersedes_event_id, EVT_1);
    assert.throws(() => buildEngineFixCallbackPayload(base, { engineVersion: 'bad', supersedesEventId: EVT_1 }));
    assert.throws(() => buildEngineFixCallbackPayload({ ...base, eventId: EVT_1 }, { engineVersion: VER_1, supersedesEventId: EVT_1 }));

    // 200 duplicate / 503 retry stored bytes / 409 refused
    assert.equal(classifyCallbackResponse(200, { duplicate: true }).duplicate, true);
    assert.deepEqual(classifyCallbackResponse(503), { action: 'retry_stored_bytes', state: 'queued', retryable: true, duplicate: false });
    assert.deepEqual(classifyCallbackResponse(409), { action: 'fail', state: 'refused', retryable: false, duplicate: false });

    // Discovery NOT_CHECKED on 404 / 429 / malformed
    assert.equal(parseOpenPrHeadsResponse(null, { httpStatus: 404 }).status, 'NOT_CHECKED');
    assert.equal(parseOpenPrHeadsResponse({ error: 'Rate limit exceeded' }, { httpStatus: 429 }).reason, 'rate_limited');

    // Stage 1 schema test: parse & validate both committed ADR-026 wire-contract fixtures
    const verdictFixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/contracts/verdict-engine-fix.v1.json'), 'utf8'));
    const headsFixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/contracts/open-pr-heads.v1.json'), 'utf8'));
    assert.equal(verdictFixture.contract, 'verdict-engine-fix.v1');
    assert.deepEqual(validateVerdictEngineFixPayload(verdictFixture.example), { ok: true, errors: [] });

    assert.equal(headsFixture.contract, 'open-pr-heads.v1');
    const parsed = parseOpenPrHeadsResponse(headsFixture.example, { httpStatus: 200 });
    assert.equal(parsed.status, 'OK');
    assert.equal(parsed.complete, true);
    const fixturePlan = planEngineFixRescans(parsed.pullRequests, {
      env: {}, dryRun: true, repo: parsed.repository, targetEngineVersion: VER_1,
    });
    assert.equal(fixturePlan.eligibleCount, 1);
    assert.equal(fixturePlan.scheduled[0].prNumber, 42);
    assert.equal(fixturePlan.skippedCount, 1);
  });
});

'use strict';

const { describe, it } = require('node:test');
const assert = require('assert/strict');
const {
  evaluateSecondOpinionEligibility,
  findRawSecretMatch,
  runGuardedSecondOpinion,
} = require('../src/core/forensic-second-opinion-guard');

const CLEAN_FINDING = Object.freeze({
  id: 'finding-sql-1',
  ruleId: 'taint-sql-sink',
  file: 'src/db/orders.js',
  snippet: 'db.query("SELECT id FROM orders WHERE user_id = " + req.params.id)',
  estimatedCents: 6,
});

function makeDoubles(overrides = {}) {
  const order = [];
  const calls = { reserve: [], model: [], settle: [], release: [], meter: [] };
  const reserveFn = overrides.reserveFn || (async (req) => {
    order.push('reserve'); calls.reserve.push(req);
    return { allowed: true, reservationId: 'resv-101' };
  });
  const callModelFn = overrides.callModelFn || (async (req) => {
    order.push('model'); calls.model.push(req);
    return { verdict: 'confirmed', patch: 'parameterized', tokensIn: 420, tokensOut: 180, actualCents: 4 };
  });
  const settleFn = overrides.settleFn || (async (req) => {
    order.push('settle'); calls.settle.push(req);
    return { settled: true };
  });
  const releaseFn = overrides.releaseFn || (async (req) => {
    order.push('release'); calls.release.push(req);
    return { released: true };
  });
  const recordUsageFn = overrides.recordUsageFn || (async (rec) => {
    order.push('meter'); calls.meter.push(rec);
    return { receiptId: 'rcpt-202', ...rec };
  });
  return { order, calls, reserveFn, callModelFn, settleFn, releaseFn, recordUsageFn };
}

describe('evaluateSecondOpinionEligibility (GT-F.104)', () => {
  it('allows eligible finding under budget, within ceiling, on allowlisted provider', () => {
    const res = evaluateSecondOpinionEligibility({
      finding: CLEAN_FINDING, budgetSnapshot: { remainingCents: 50 },
      maxEstimatedCents: 15, allowedProviders: ['openai', 'anthropic'], provider: 'OpenAI',
    });
    assert.deepEqual([res.allowed, res.status, res.provider, res.estimatedCents], [true, 'PASSED', 'openai', 6]);
  });

  it('blocks over-budget, per-call ceiling violation, disallowed provider, and empty finding', () => {
    const cases = [
      [{ finding: CLEAN_FINDING, budgetSnapshot: { remainingCents: 5 }, maxEstimatedCents: 15, allowedProviders: ['openai'], provider: 'openai' }, 'budget_exhausted'],
      [{ finding: { ...CLEAN_FINDING, estimatedCents: 20 }, budgetSnapshot: { remainingCents: 100 }, maxEstimatedCents: 15, allowedProviders: ['openai'], provider: 'openai' }, 'per_call_ceiling_exceeded'],
      [{ finding: CLEAN_FINDING, budgetSnapshot: { remainingCents: 100 }, allowedProviders: ['anthropic'], provider: 'openai' }, 'provider_not_allowed'],
      [{ finding: {}, budgetSnapshot: { remainingCents: 100 }, allowedProviders: ['openai'], provider: 'openai' }, 'empty_finding'],
    ];
    for (const [opts, reason] of cases) {
      const res = evaluateSecondOpinionEligibility(opts);
      assert.deepEqual([res.allowed, res.status, res.reason], [false, 'BLOCKED', reason]);
    }
  });

  it('returns honest NOT CHECKED when budget store is missing or unreadable', () => {
    for (const snap of [null, undefined, { unreadable: true }, { remainingCents: Number.NaN }, { status: 'NOT CHECKED' }]) {
      const res = evaluateSecondOpinionEligibility({
        finding: CLEAN_FINDING, budgetSnapshot: snap, allowedProviders: ['openai'], provider: 'openai',
      });
      assert.deepEqual([res.allowed, res.status, res.reason], [false, 'NOT CHECKED', 'budget_unreadable']);
    }
  });
});

describe('runGuardedSecondOpinion control pairs (GT-F.104)', () => {
  it('Control 1: reserves -> calls model -> settles actual cost -> records usage metering receipt', async () => {
    const d = makeDoubles();
    const out = await runGuardedSecondOpinion({
      finding: CLEAN_FINDING, prompt: 'Review this parameterized query fix.',
      provider: 'openai', model: 'gpt-5-mini', estimatedCents: 6, ...d,
    });
    assert.deepEqual([out.ok, out.status, out.modelCalled, out.settled, out.metered, out.released], [true, 'PASSED', true, true, true, false]);
    assert.deepEqual(d.order, ['reserve', 'model', 'settle', 'meter']);
    assert.deepEqual([d.calls.settle[0].actualCents, d.calls.settle[0].reservationId], [4, 'resv-101']);
    assert.deepEqual(Object.keys(d.calls.meter[0]).sort(), ['actualCents', 'durationMs', 'model', 'provider', 'tokensIn', 'tokensOut']);
    assert.deepEqual([d.calls.meter[0].tokensIn, d.calls.meter[0].tokensOut, out.usageReceipt.receiptId], [420, 180, 'rcpt-202']);
  });

  it('Control 2: exhausted budget or unreadable budget store blocks/NOT CHECKED with modelCalled === false', async () => {
    const d1 = makeDoubles({ reserveFn: async () => ({ allowed: false, reason: 'daily_budget_reached' }) });
    const blocked = await runGuardedSecondOpinion({
      finding: CLEAN_FINDING, provider: 'openai', model: 'gpt-5-mini', estimatedCents: 6, ...d1,
    });
    assert.deepEqual([blocked.ok, blocked.status, blocked.modelCalled, d1.calls.model.length], [false, 'BLOCKED', false, 0]);

    const d2 = makeDoubles({ reserveFn: async () => { throw new Error('budget ledger ECONNREFUSED'); } });
    const unreadable = await runGuardedSecondOpinion({
      finding: CLEAN_FINDING, provider: 'openai', model: 'gpt-5-mini', estimatedCents: 6, ...d2,
    });
    assert.deepEqual([unreadable.ok, unreadable.status, unreadable.modelCalled, d2.calls.model.length], [false, 'NOT CHECKED', false, 0]);
  });

  it('Control 3: secret-bearing prompt or finding is blocked BEFORE model call and releases reservation', async () => {
    const secrets = [
      `token=${'sk_'}${'live_'}0123456789abcdef0123`,
      `key=${'AK'}${'IAIOSFODNN7EXAMPLE'}`,
      `gh=${'gh'}${'p_'}1234567890abcdef1234567890`,
      `${'-----BEGIN RSA '}${'PRIVATE KEY-----'}\nMIIEpAIBAAKCAQEA`,
    ];
    for (const secretPrompt of secrets) {
      const d = makeDoubles();
      const out = await runGuardedSecondOpinion({
        finding: CLEAN_FINDING, prompt: secretPrompt, provider: 'openai', model: 'gpt-5-mini', estimatedCents: 6, ...d,
      });
      assert.deepEqual([out.ok, out.status, out.reason, out.modelCalled, out.released], [false, 'BLOCKED', 'raw_secret_in_prompt', false, true]);
      assert.deepEqual([d.calls.model.length, d.calls.release.length, d.calls.release[0].reservationId], [0, 1, 'resv-101']);
    }
    const dNested = makeDoubles();
    const nestedOut = await runGuardedSecondOpinion({
      finding: { ...CLEAN_FINDING, snippet: `const k = "${'sk_'}${'live_'}0123456789abcdef0123";` },
      provider: 'openai', model: 'gpt-5-mini', estimatedCents: 6, ...dNested,
    });
    assert.deepEqual([nestedOut.status, nestedOut.modelCalled, nestedOut.released], ['BLOCKED', false, true]);
    assert.equal(findRawSecretMatch(CLEAN_FINDING), null);
  });

  it('Control 4: throwing or timed-out model call releases reservation and returns honest NOT CHECKED', async () => {
    const dThrow = makeDoubles({ callModelFn: async () => { throw new Error('upstream 503'); } });
    const failed = await runGuardedSecondOpinion({
      finding: CLEAN_FINDING, provider: 'openai', model: 'gpt-5-mini', estimatedCents: 6, ...dThrow,
    });
    assert.deepEqual([failed.ok, failed.status, failed.reason, failed.released, failed.settled], [false, 'NOT CHECKED', 'model_error', true, false]);
    assert.deepEqual([dThrow.calls.release.length, dThrow.calls.meter.length], [1, 0]);

    let aborted = false;
    const dTimeout = makeDoubles({
      callModelFn: ({ signal }) => new Promise(() => {
        if (signal) signal.addEventListener('abort', () => { aborted = true; });
      }),
    });
    const timedOut = await runGuardedSecondOpinion({
      finding: CLEAN_FINDING, provider: 'openai', model: 'gpt-5-mini', estimatedCents: 6, timeoutMs: 25, ...dTimeout,
    });
    assert.deepEqual([timedOut.ok, timedOut.status, timedOut.reason, timedOut.released, aborted], [false, 'NOT CHECKED', 'model_timeout', true, true]);
    assert.deepEqual([dTimeout.calls.release.length, dTimeout.calls.settle.length], [1, 0]);
  });

  it('fails closed honestly on settlement/metering failure and preflight provider/ceiling violations', async () => {
    const dSettle = makeDoubles({ settleFn: async () => { throw new Error('ledger write failed'); } });
    const sFail = await runGuardedSecondOpinion({
      finding: CLEAN_FINDING, provider: 'openai', model: 'gpt-5-mini', estimatedCents: 6, ...dSettle,
    });
    assert.deepEqual([sFail.ok, sFail.status, sFail.reason, sFail.settled], [false, 'NOT CHECKED', 'settlement_failed', false]);

    const dMeter = makeDoubles({ recordUsageFn: async () => { throw new Error('meter unavailable'); } });
    const mFail = await runGuardedSecondOpinion({
      finding: CLEAN_FINDING, provider: 'openai', model: 'gpt-5-mini', estimatedCents: 6, ...dMeter,
    });
    assert.deepEqual([mFail.ok, mFail.status, mFail.reason, mFail.settled, mFail.metered], [false, 'NOT CHECKED', 'metering_failed', true, false]);

    const dBadProv = makeDoubles();
    const pFail = await runGuardedSecondOpinion({
      finding: CLEAN_FINDING, provider: 'unknown-llm', allowedProviders: ['openai'], model: 'm1', estimatedCents: 6, ...dBadProv,
    });
    assert.deepEqual([pFail.status, pFail.reason, pFail.modelCalled, dBadProv.calls.reserve.length], ['BLOCKED', 'provider_not_allowed', false, 0]);
  });
});

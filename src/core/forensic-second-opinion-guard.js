'use strict';

/**
 * Spend-guarded and metered second-opinion wrapper for the Forensic fix path (GT-F.104).
 * Enforces fail-closed eligibility, pre-call reservation, raw-secret blocking,
 * bounded model timeouts, actual-cost settlement, usage metering, and release on failure.
 */

const DEFAULT_MAX_ESTIMATED_CENTS = 15;
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_SCAN_DEPTH = 8;

const RAW_CREDENTIAL_MATCHERS = Object.freeze([
  { type: 'live_api_key', pattern: /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{8,}\b/ },
  { type: 'provider_api_key', pattern: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}\b/ },
  { type: 'github_token', pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/ },
  { type: 'github_pat', pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { type: 'aws_access_key', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { type: 'pem_private_key', pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/ },
]);

const isPosNum = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;
const nonNegNum = (v, fb) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fb);
const errMessage = (err) => (err && typeof err.message === 'string' && err.message.trim() ? err.message.trim() : String(err || 'unknown error'));
const normProvider = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');

function normalizeAllowlist(allowedProviders) {
  const list = allowedProviders instanceof Set
    ? Array.from(allowedProviders)
    : Array.isArray(allowedProviders) ? allowedProviders : [];
  return new Set(list.map(normProvider).filter(Boolean));
}

function isNonEmptyFinding(finding) {
  if (!finding || typeof finding !== 'object' || Array.isArray(finding)) return false;
  return Object.values(finding).some((val) => {
    if (typeof val === 'string') return val.trim().length > 0;
    if (Array.isArray(val)) return val.length > 0;
    if (val && typeof val === 'object') return Object.keys(val).length > 0;
    return typeof val === 'number' && Number.isFinite(val);
  });
}

function findRawSecretMatch(value, seen = new Set(), depth = 0) {
  if (value === null || value === undefined || depth > MAX_SCAN_DEPTH) return null;
  if (typeof value === 'string') {
    for (const { type, pattern } of RAW_CREDENTIAL_MATCHERS) {
      if (pattern.test(value)) return { type };
    }
    return null;
  }
  if (typeof value !== 'object' || seen.has(value)) return null;
  seen.add(value);
  const items = Array.isArray(value) ? value : Object.values(value);
  for (const item of items) {
    const hit = findRawSecretMatch(item, seen, depth + 1);
    if (hit) return hit;
  }
  return null;
}

function evaluateSecondOpinionEligibility({
  finding,
  budgetSnapshot,
  maxEstimatedCents = DEFAULT_MAX_ESTIMATED_CENTS,
  allowedProviders,
  provider,
  estimatedCents,
} = {}) {
  if (!isNonEmptyFinding(finding)) return { allowed: false, status: 'BLOCKED', reason: 'empty_finding' };
  const allowSet = normalizeAllowlist(allowedProviders);
  const prov = normProvider(provider);
  if (allowSet.size === 0 || !prov || !allowSet.has(prov)) {
    return { allowed: false, status: 'BLOCKED', reason: 'provider_not_allowed' };
  }
  if (!isPosNum(maxEstimatedCents)) return { allowed: false, status: 'BLOCKED', reason: 'invalid_per_call_ceiling' };
  const cost = estimatedCents ?? finding.estimatedCents ?? (budgetSnapshot && budgetSnapshot.estimatedCents) ?? maxEstimatedCents;
  if (!isPosNum(cost)) return { allowed: false, status: 'BLOCKED', reason: 'invalid_cost_estimate' };
  if (cost > maxEstimatedCents) {
    return { allowed: false, status: 'BLOCKED', reason: 'per_call_ceiling_exceeded', estimatedCents: cost, maxEstimatedCents };
  }
  const readable = budgetSnapshot && typeof budgetSnapshot === 'object'
    && budgetSnapshot.unreadable !== true && budgetSnapshot.status !== 'NOT CHECKED'
    && typeof budgetSnapshot.remainingCents === 'number' && Number.isFinite(budgetSnapshot.remainingCents);
  if (!readable) return { allowed: false, status: 'NOT CHECKED', reason: 'budget_unreadable' };
  if (budgetSnapshot.remainingCents <= 0 || budgetSnapshot.remainingCents < cost) {
    return {
      allowed: false, status: 'BLOCKED', reason: 'budget_exhausted',
      remainingCents: budgetSnapshot.remainingCents, estimatedCents: cost,
    };
  }
  return {
    allowed: true, status: 'PASSED', reason: 'eligible', provider: prov,
    estimatedCents: cost, remainingCents: budgetSnapshot.remainingCents, maxEstimatedCents,
  };
}

async function safeRelease(releaseFn, payload) {
  try {
    await releaseFn(payload);
    return { released: true, error: null };
  } catch (err) {
    return { released: false, error: errMessage(err) };
  }
}

function invokeWithTimeout(callModelFn, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    let done = false;
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      if (ctrl) ctrl.abort();
      const err = new Error(`Second-opinion model call timed out after ${timeoutMs}ms`);
      err.code = 'SECOND_OPINION_TIMEOUT';
      reject(err);
    }, timeoutMs);
    const callPayload = ctrl ? { ...payload, signal: ctrl.signal } : payload;
    Promise.resolve().then(() => callModelFn(callPayload)).then(
      (res) => { if (!done) { done = true; clearTimeout(timer); resolve(res); } },
      (err) => { if (!done) { done = true; clearTimeout(timer); reject(err); } },
    );
  });
}

function extractUsage(result, estimatedCents, provider, model, durationMs) {
  const u = result && typeof result === 'object' && result.usage ? result.usage : {};
  const tokensIn = nonNegNum(result && result.tokensIn !== undefined ? result.tokensIn : (u.input_tokens ?? u.prompt_tokens), 0);
  const tokensOut = nonNegNum(result && result.tokensOut !== undefined ? result.tokensOut : (u.output_tokens ?? u.completion_tokens), 0);
  const rawCost = result && result.actualCents !== undefined ? result.actualCents : result && result.costCents;
  return { provider, model, tokensIn, tokensOut, actualCents: nonNegNum(rawCost, estimatedCents), durationMs };
}

async function reserveBudget(reserveFn, req) {
  let res;
  try {
    res = await reserveFn(req);
  } catch (err) {
    return { ok: false, status: 'NOT CHECKED', reason: 'budget_unreadable', error: errMessage(err) };
  }
  if (!res || typeof res !== 'object' || res.unreadable === true || res.status === 'NOT CHECKED') {
    return { ok: false, status: 'NOT CHECKED', reason: (res && res.reason) || 'budget_unreadable' };
  }
  if (res.allowed === false || res.ok === false || res.reserved === false) {
    return { ok: false, status: 'BLOCKED', reason: res.reason || 'budget_exhausted' };
  }
  const confirmed = res.allowed === true || res.ok === true || res.reserved === true || Boolean(res.reservationId || res.id);
  if (!confirmed) return { ok: false, status: 'NOT CHECKED', reason: 'budget_unreadable' };
  return { ok: true, reservationId: res.reservationId || res.id || null };
}

function preflightGuard(opts) {
  const { finding, provider, model, estimatedCents, maxEstimatedCents, allowedProviders, budgetSnapshot, timeoutMs } = opts;
  const fns = [opts.reserveFn, opts.settleFn, opts.releaseFn, opts.recordUsageFn, opts.callModelFn];
  if (!fns.every((fn) => typeof fn === 'function')) return { status: 'NOT CHECKED', reason: 'guard_misconfigured' };
  if (!isNonEmptyFinding(finding)) return { status: 'BLOCKED', reason: 'empty_finding' };
  const prov = normProvider(provider);
  if (!prov || typeof model !== 'string' || !model.trim()) return { status: 'BLOCKED', reason: 'invalid_provider_or_model' };
  if (!isPosNum(maxEstimatedCents)) return { status: 'BLOCKED', reason: 'invalid_per_call_ceiling' };
  if (!isPosNum(estimatedCents)) return { status: 'BLOCKED', reason: 'invalid_cost_estimate' };
  if (estimatedCents > maxEstimatedCents) return { status: 'BLOCKED', reason: 'per_call_ceiling_exceeded' };
  if (!isPosNum(timeoutMs)) return { status: 'BLOCKED', reason: 'invalid_timeout' };
  if (allowedProviders !== undefined && !normalizeAllowlist(allowedProviders).has(prov)) {
    return { status: 'BLOCKED', reason: 'provider_not_allowed' };
  }
  if (budgetSnapshot !== undefined) {
    const check = evaluateSecondOpinionEligibility({
      finding, budgetSnapshot, maxEstimatedCents, allowedProviders: allowedProviders ?? [prov], provider: prov, estimatedCents,
    });
    if (!check.allowed) return { status: check.status, reason: check.reason };
  }
  return null;
}

async function settleAndMeter({ settleFn, recordUsageFn, reservationId, estimatedCents, usage, modelResult }) {
  try {
    await settleFn({ reservationId, estimatedCents, ...usage });
  } catch (err) {
    return {
      ok: false, status: 'NOT CHECKED', reason: 'settlement_failed', error: errMessage(err),
      reservationId, durationMs: usage.durationMs, modelCalled: true, settled: false, metered: false, released: false,
    };
  }
  try {
    const usageReceipt = await recordUsageFn(usage);
    return {
      ok: true, status: 'PASSED', reason: 'completed', reservationId, result: modelResult,
      usage, usageReceipt: usageReceipt ?? null, durationMs: usage.durationMs,
      modelCalled: true, settled: true, metered: true, released: false,
    };
  } catch (err) {
    return {
      ok: false, status: 'NOT CHECKED', reason: 'metering_failed', error: errMessage(err),
      reservationId, durationMs: usage.durationMs, modelCalled: true, settled: true, metered: false, released: false,
    };
  }
}

async function runGuardedSecondOpinion(opts = {}) {
  const {
    finding, prompt, provider, model, estimatedCents,
    maxEstimatedCents = DEFAULT_MAX_ESTIMATED_CENTS, timeoutMs = DEFAULT_TIMEOUT_MS,
    reserveFn, settleFn, releaseFn, recordUsageFn, callModelFn,
  } = opts;
  const preErr = preflightGuard({ ...opts, maxEstimatedCents, timeoutMs });
  if (preErr) return { ok: false, ...preErr, modelCalled: false, settled: false, released: false };
  const prov = normProvider(provider);
  const modelName = model.trim();
  const resv = await reserveBudget(reserveFn, {
    provider: prov, model: modelName, estimatedCents, findingId: finding.id || null,
  });
  if (!resv.ok) return { ...resv, modelCalled: false, settled: false, released: false };

  const secretHit = findRawSecretMatch(prompt) || findRawSecretMatch(finding);
  if (secretHit) {
    const rel = await safeRelease(releaseFn, {
      reservationId: resv.reservationId, provider: prov, model: modelName, estimatedCents, reason: 'raw_secret_in_prompt',
    });
    return {
      ok: false, status: 'BLOCKED', reason: 'raw_secret_in_prompt', secretType: secretHit.type,
      reservationId: resv.reservationId, modelCalled: false, settled: false, released: rel.released, releaseError: rel.error,
    };
  }
  const startedAt = Date.now();
  try {
    const modelResult = await invokeWithTimeout(
      callModelFn,
      { finding, prompt, provider: prov, model: modelName, reservationId: resv.reservationId, timeoutMs },
      timeoutMs,
    );
    const usage = extractUsage(modelResult, estimatedCents, prov, modelName, Math.max(0, Date.now() - startedAt));
    return await settleAndMeter({ settleFn, recordUsageFn, reservationId: resv.reservationId, estimatedCents, usage, modelResult });
  } catch (err) {
    const durationMs = Math.max(0, Date.now() - startedAt);
    const reason = err && err.code === 'SECOND_OPINION_TIMEOUT' ? 'model_timeout' : 'model_error';
    const rel = await safeRelease(releaseFn, {
      reservationId: resv.reservationId, provider: prov, model: modelName, estimatedCents, reason, durationMs,
    });
    return {
      ok: false, status: 'NOT CHECKED', reason, error: errMessage(err), reservationId: resv.reservationId,
      durationMs, modelCalled: true, settled: false, released: rel.released, releaseError: rel.error,
    };
  }
}

module.exports = {
  DEFAULT_MAX_ESTIMATED_CENTS,
  DEFAULT_TIMEOUT_MS,
  evaluateSecondOpinionEligibility,
  findRawSecretMatch,
  runGuardedSecondOpinion,
};

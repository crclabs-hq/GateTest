'use strict';
/**
 * Runner integration for the demote-only BYOK AI referee (GT-F.329 / ADR-034 section 9).
 *
 * Off by default unless explicitly opted in via:
 *   1. Runner option `options.aiReferee` (boolean or config object),
 *   2. Environment variable `GATETEST_AI_REFEREE=1`, or
 *   3. Trusted `.gatetest.json` `gate.aiReferee` (withheld in untrusted scans).
 *
 * Invariants:
 *   - Strictly demote-only: inspects ONLY live blocking checks; can demote a
 *     false positive to a visible warning, never create, delete, or promote.
 *   - Routes default model calls through ADR-030 gateway (src/core/ai-gateway.js).
 *   - Fail closed & honest three-state: missing BYOK key, offline mode, call cap,
 *     or model/parse error keeps the finding blocking, stamps `not_refereed`,
 *     and reports `status: 'not_checked'` (or `'partial'`) in `summary.aiReferee`.
 */

const { isBlockingCheck } = require('./confidence');
const { ruleIdentity } = require('./rule-identity');
const { CHEAP_MODEL } = require('./engine-models');
const { isOffline } = require('./offline');
const {
  DEFAULT_MIN_CONFIDENCE,
  DEFAULT_MAX_CALLS,
  refereeBlockingFindings,
} = require('./ai-referee');

const CODE_WINDOW_LINES = 40;
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isEnvTrue = (v) => v === '1' || v === 'true';
const isEnvFalse = (v) => v === '0' || v === 'false';

function readConfigReferee(config) {
  try {
    if (config && typeof config.get === 'function') return config.get('gate.aiReferee');
    return config && config.gate ? config.gate.aiReferee : undefined;
  } catch {
    return undefined;
  }
}

function clampConfigConfidence(val) {
  if (typeof val !== 'number' || !Number.isFinite(val) || val > 1) return DEFAULT_MIN_CONFIDENCE;
  return Math.max(DEFAULT_MIN_CONFIDENCE, val);
}

function clampConfigMaxCalls(val) {
  if (!Number.isInteger(val) || val < 0) return DEFAULT_MAX_CALLS;
  return Math.min(DEFAULT_MAX_CALLS, val);
}

/**
 * Resolve opt-in state and bounded referee parameters.
 * Precedence: explicit `options.aiReferee` > `GATETEST_AI_REFEREE` > trusted `gate.aiReferee`.
 */
function resolveAiRefereeConfig({ config, options = {}, trust, env } = {}) {
  const rawOpt = options.aiReferee;
  const optObj = isObj(rawOpt) ? rawOpt : null;
  const activeEnv = (optObj && optObj.env) || env || process.env;
  const untrusted = Boolean(trust && trust.untrusted === true);
  const rawCfg = untrusted ? undefined : readConfigReferee(config);
  const cfgObj = isObj(rawCfg) ? rawCfg : null;

  let enabled = false;
  let source = 'default';
  if (rawOpt === false || (optObj && optObj.enabled === false)) {
    enabled = false;
    source = 'option';
  } else if (rawOpt === true || optObj) {
    enabled = true;
    source = 'option';
  } else if (isEnvFalse(activeEnv && activeEnv.GATETEST_AI_REFEREE)) {
    enabled = false;
    source = 'env';
  } else if (isEnvTrue(activeEnv && activeEnv.GATETEST_AI_REFEREE)) {
    enabled = true;
    source = 'env';
  } else if (rawCfg === true || (cfgObj && cfgObj.enabled !== false)) {
    enabled = true;
    source = 'config';
  }

  if (!enabled) return { enabled: false, source };

  const minConfidence = optObj && typeof optObj.minConfidence === 'number' && Number.isFinite(optObj.minConfidence)
    ? optObj.minConfidence
    : (cfgObj ? clampConfigConfidence(cfgObj.minConfidence) : DEFAULT_MIN_CONFIDENCE);
  const maxCalls = optObj && Number.isInteger(optObj.maxCalls) && optObj.maxCalls >= 0
    ? optObj.maxCalls
    : (cfgObj ? clampConfigMaxCalls(cfgObj.maxCalls) : DEFAULT_MAX_CALLS);

  return {
    enabled: true,
    source,
    env: activeEnv,
    minConfidence,
    maxCalls,
    byokKey: optObj ? optObj.byokKey : undefined,
    apiKey: optObj ? optObj.apiKey : undefined,
    allowServerKey: optObj ? optObj.allowServerKey === true : false,
    serverKey: optObj ? optObj.serverKey : undefined,
    judgeFn: optObj && typeof optObj.judgeFn === 'function' ? optObj.judgeFn : undefined,
    gateway: optObj && isObj(optObj.gateway) && typeof optObj.gateway.callModel === 'function' ? optObj.gateway : undefined,
    cache: optObj && optObj.cache instanceof Map ? optObj.cache : new Map(),
    model: (optObj && typeof optObj.model === 'string' && optObj.model.trim()) || CHEAP_MODEL,
    provider: optObj && typeof optObj.provider === 'string' && optObj.provider.trim() ? optObj.provider.trim() : undefined,
    fetchImpl: optObj && typeof optObj.fetchImpl === 'function' ? optObj.fetchImpl : undefined,
    timeoutMs: optObj && typeof optObj.timeoutMs === 'number' && optObj.timeoutMs > 0 ? optObj.timeoutMs : undefined,
  };
}

function extractCodeWindow(check, sourceCache) {
  const filePath = check && (check.file || check.filePath);
  if (filePath && sourceCache && typeof sourceCache.read === 'function') {
    const text = sourceCache.read(filePath);
    if (typeof text === 'string' && text.length > 0) {
      const lines = text.split(/\r?\n/);
      const lineNo = Number(check.line) || 1;
      const start = Math.max(0, lineNo - Math.floor(CODE_WINDOW_LINES / 2));
      return lines.slice(start, start + CODE_WINDOW_LINES).join('\n');
    }
  }
  return String((check && (check.evidence || check.snippet)) || '');
}

function createDefaultGateway(cfg) {
  return {
    async callModel(req) {
      const { callModel: gatewayCallModel } = require('./ai-gateway');
      const res = await gatewayCallModel({
        ...(cfg.provider ? { provider: cfg.provider } : {}),
        model: cfg.model,
        apiKey: req.apiKey,
        keySource: req.keyKind === 'server' ? 'server' : 'customer',
        messages: [{ role: 'user', content: req.prompt }],
        ...(cfg.fetchImpl ? { fetchImpl: cfg.fetchImpl } : {}),
        ...(cfg.timeoutMs ? { timeoutMs: cfg.timeoutMs } : {}),
      });
      if (!res || res.ok !== true) {
        throw new Error((res && (res.code || res.reason)) || 'referee_gateway_unavailable');
      }
      return { text: res.text };
    },
  };
}

function stampCheckNotRefereed(check, reason) {
  check.refereeStatus = 'not_refereed';
  check.refereed = false;
  check.refereeReason = reason;
}

function collectBlockingEntries(results, blockThreshold, modelVerdictsBlock, sourceCache) {
  const items = [];
  const entryById = new Map();
  let seq = 0;
  for (const result of Array.isArray(results) ? results : []) {
    for (const check of Array.isArray(result && result.checks) ? result.checks : []) {
      if (!isBlockingCheck(check, blockThreshold, modelVerdictsBlock)) continue;
      seq += 1;
      const findingId = `ref_chk_${seq}`;
      const file = check.file || check.filePath || '';
      const ruleId = ruleIdentity({ name: check.name, file });
      items.push({
        findingId,
        ruleId,
        module: result.module || '',
        file,
        line: check.line,
        severity: check.severity || 'error',
        blocking: true,
        message: String(check.message || check.name || ''),
        codeWindow: extractCodeWindow(check, sourceCache),
      });
      entryById.set(findingId, { result, check });
    }
  }
  return { items, entryById };
}

function summarizeStatus(summary, firstNotRefereedReason) {
  if (summary.blockingInput === 0) return { status: 'no_blocking_findings', reason: 'no_blocking_findings' };
  const evaluated = summary.demoted + summary.confirmed + summary.unsure;
  if (summary.notRefereed === 0) return { status: 'ok', reason: null };
  if (evaluated === 0) return { status: 'not_checked', reason: firstNotRefereedReason || 'referee_error_or_invalid_reply' };
  return { status: 'partial', reason: firstNotRefereedReason || 'referee_error_or_invalid_reply' };
}

/**
 * Run the optional demote-only AI referee over live blocking checks in `results`.
 * Returns `null` when opted out (default), or a three-state referee summary.
 */
async function applyRunnerAiReferee(results, ctx = {}) {
  const cfg = resolveAiRefereeConfig(ctx);
  if (!cfg.enabled) return null;

  const { items, entryById } = collectBlockingEntries(
    results,
    ctx.blockThreshold,
    ctx.modelVerdictsBlock === true,
    ctx.sourceCache,
  );
  if (items.length === 0) {
    return {
      enabled: true, status: 'no_blocking_findings', reason: 'no_blocking_findings',
      keySource: 'none', source: cfg.source, maxCalls: cfg.maxCalls, minConfidence: cfg.minConfidence,
      blockingInput: 0, demoted: 0, confirmed: 0, unsure: 0, notRefereed: 0, rejectedMutations: 0,
    };
  }

  const usingDefaultGateway = !cfg.judgeFn && !cfg.gateway;
  const offline = Boolean(ctx.options && (ctx.options.offline || ctx.options.sovereign)) || isOffline(cfg.env);
  if (usingDefaultGateway && offline) {
    for (const { check } of entryById.values()) stampCheckNotRefereed(check, 'offline');
    return {
      enabled: true, status: 'not_checked', reason: 'offline',
      keySource: 'none', source: cfg.source, maxCalls: cfg.maxCalls, minConfidence: cfg.minConfidence,
      blockingInput: items.length, demoted: 0, confirmed: 0, unsure: 0, notRefereed: items.length, rejectedMutations: 0,
    };
  }

  const refereeRes = await refereeBlockingFindings(items, {
    env: cfg.env,
    byokKey: cfg.byokKey,
    apiKey: cfg.apiKey,
    allowServerKey: cfg.allowServerKey,
    serverKey: cfg.serverKey,
    minConfidence: cfg.minConfidence,
    maxCalls: cfg.maxCalls,
    cache: cfg.cache,
    ...(cfg.judgeFn ? { judgeFn: cfg.judgeFn } : { gateway: cfg.gateway || createDefaultGateway(cfg) }),
  });

  const verdictById = new Map((refereeRes.findings || []).map((f) => [f.findingId, f]));
  const touchedResults = new Set();
  let firstNotRefereedReason = null;

  for (const [id, { result, check }] of entryById.entries()) {
    const verdict = verdictById.get(id);
    if (verdict && verdict.refereeStatus === 'demoted' && verdict.blocking === false && verdict.severity === 'warning') {
      check.originalSeverity = check.severity;
      check.severity = 'warning';
      check.refereeStatus = 'demoted';
      check.refereed = true;
      check.refereeConfidence = verdict.refereeConfidence;
      check.refereeReason = verdict.refereeReason;
      touchedResults.add(result);
    } else if (verdict && (verdict.refereeStatus === 'confirmed' || verdict.refereeStatus === 'unsure')) {
      check.refereeStatus = verdict.refereeStatus;
      check.refereed = true;
      if (verdict.refereeReason) check.refereeReason = verdict.refereeReason;
      if (typeof verdict.refereeConfidence === 'number') check.refereeConfidence = verdict.refereeConfidence;
    } else {
      const reason = (verdict && verdict.reason) || 'referee_error_or_invalid_reply';
      if (!firstNotRefereedReason) firstNotRefereedReason = reason;
      stampCheckNotRefereed(check, reason);
    }
  }

  for (const result of touchedResults) {
    if (result && typeof result.resettleAfterFindingsChange === 'function') {
      result.resettleAfterFindingsChange();
    }
  }

  const { status, reason } = summarizeStatus(refereeRes.summary, firstNotRefereedReason);
  return {
    enabled: true,
    status,
    reason,
    keySource: refereeRes.keySource,
    source: cfg.source,
    maxCalls: cfg.maxCalls,
    minConfidence: cfg.minConfidence,
    blockingInput: refereeRes.summary.blockingInput,
    demoted: refereeRes.summary.demoted,
    confirmed: refereeRes.summary.confirmed,
    unsure: refereeRes.summary.unsure,
    notRefereed: refereeRes.summary.notRefereed,
    rejectedMutations: refereeRes.summary.rejectedMutations,
  };
}

module.exports = {
  resolveAiRefereeConfig,
  applyRunnerAiReferee,
};

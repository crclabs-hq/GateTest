'use strict';
/**
 * Running the two judges: the Anthropic transport, the spend caps and the cache.
 *
 * - BYOK only. The key comes from ANTHROPIC_API_KEY in the environment; absent,
 *   every judgement is NOT CHECKED and nothing is sent. No server key exists here.
 * - Endpoint, redaction, and untrusted boundaries come from src/core/ai-gateway.js
 *   (ADR-030 / GT-S.17), so ANTHROPIC_BASE_URL, outbound secret scrubbing, and
 *   SSRF-guarded fetches are honoured automatically.
 * - Caps fail closed: a call that would pass --max-calls or --max-usd is not made
 *   and its judgement is NOT CHECKED. The estimate over-counts on purpose.
 * - Cached by finding identity plus code hash plus role, model and prompt version.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { callModel, untrusted, scrubError } = require('../../../src/core/ai-gateway');
const { redactText } = require('../../../src/core/redact');
const { usdFor, estimateTokens } = require('../../../src/core/budget-tracker');
const { SYSTEM, PROMPT_VERSION, userMessage, parseJudgement } = require('./prompts');

const MAX_OUTPUT_TOKENS = 400;
const ROLES = Object.freeze(['ai-a', 'ai-b']);

/** Whole micro-dollars, rounded up so the cap can only trip early. */
const toMicro = (dollars) => Math.ceil(dollars * 1e6);

/** Call and spend caps. Both must be finite and positive: no cap is not a cap. */
class Caps {
  constructor({ maxCalls, maxUsd }) {
    if (!(Number.isFinite(maxCalls) && maxCalls > 0) || !(Number.isFinite(maxUsd) && maxUsd > 0)) {
      throw new Error('--max-calls and --max-usd must both be positive numbers');
    }
    Object.assign(this, { maxCalls, maxUsd, calls: 0, spentMicro: 0, inputTokens: 0, outputTokens: 0 });
  }

  /** @returns {string|null} the reason the call may not be made, or null when it may */
  refusal(estimatedUsd) {
    if (this.calls + 1 > this.maxCalls) return 'max-calls';
    if (this.spentMicro + toMicro(estimatedUsd) > toMicro(this.maxUsd)) return 'max-usd';
    return null;
  }

  record(model, usage, estimatedUsd) {
    const inT = usage && Number.isFinite(usage.input) ? usage.input : null;
    const outT = usage && Number.isFinite(usage.output) ? usage.output : null;
    this.calls += 1;
    this.inputTokens += inT ?? 0; this.outputTokens += outT ?? 0;
    this.spentMicro += toMicro(inT !== null && outT !== null ? usdFor(model, inT, outT) : estimatedUsd);
  }

  /** Spend so far in dollars (accumulated as whole micro-dollars, never as float sums). */
  get usd() { return this.spentMicro / 1e6; }
}

function estimateUsd(model, system, user) {
  return usdFor(model, estimateTokens(system) + estimateTokens(user), MAX_OUTPUT_TOKENS);
}

/** The real transport: one Messages call via canonical ai-gateway, no tools, temperature 0. */
function anthropicJudge({ apiKey, fetchImpl, timeoutMs } = {}) {
  const safeFetch = typeof fetchImpl === 'function' ? fetchImpl : undefined;
  return async ({ model, system, user }) => {
    const res = await callModel({
      model,
      apiKey,
      keySource: 'cli',
      system,
      messages: [{ role: 'user', content: Array.isArray(user) ? user : untrusted('judge_packet', user) }],
      maxTokens: MAX_OUTPUT_TOKENS,
      temperature: 0,
      ...(Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : {}),
      fetchImpl: safeFetch,
    });
    if (!res.ok) {
      if (res.code === 'TIMEOUT') throw new Error('model call timed out');
      if (res.code === 'PROVIDER_ERROR') throw new Error(`model call failed: HTTP ${res.httpStatus} (${scrubError(res.reason, apiKey)})`);
      throw new Error(scrubError(res.reason || res.code || 'model call failed', apiKey));
    }
    if (res.data && res.data.error) {
      const rawMsg = typeof res.data.error === 'string'
        ? res.data.error
        : (res.data.error.message || res.data.error.type || 'model error');
      throw new Error(`model call failed: ${scrubError(rawMsg, apiKey)}`);
    }
    const usage = (res.data && res.data.usage) || {};
    return { text: res.text || '', usage: { input: usage.input_tokens, output: usage.output_tokens } };
  };
}

const cacheKey = (packet, role, model) => crypto.createHash('sha256').update([packet.identity, packet.codeHash, role, model, PROMPT_VERSION].join('\u0000')).digest('hex');

function cacheGet(dir, key) {
  if (!dir) return null;
  try { return JSON.parse(fs.readFileSync(path.join(dir, `${key}.json`), 'utf8')); } catch { return null; }
}
function cachePut(dir, key, value) {
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${key}.json`), JSON.stringify(value));
}

const notChecked = (reason) => ({ valid: false, notChecked: true, label: null, evidence: '', reason: '', invalidReason: reason });

/**
 * One judge's verdict on one packet.
 * @param {{packet:object, role:string, model:string, judge:Function, caps:Caps, cacheDir?:string|null}} o
 */
async function judgeOne({ packet, role, model, judge, caps, cacheDir = null }) {
  const key = cacheKey(packet, role, model);
  let entry = cacheGet(cacheDir, key);
  let cached = Boolean(entry);
  if (!entry) {
    const system = SYSTEM[role]; const user = userMessage(packet);
    const est = estimateUsd(model, system, user);
    const refused = caps.refusal(est);
    if (refused) return { ...notChecked(refused), cached: false };
    try { entry = await judge({ role, model, system, user, packet }); } catch (err) { return { ...notChecked(`call-failed: ${redactText(String(err && err.message || err)).slice(0, 120)}`), cached: false }; }
    caps.record(model, entry.usage, est);
    cachePut(cacheDir, key, entry);
    cached = false;
  }
  return { ...parseJudgement(entry.text ?? entry.raw, packet), model, role, cached };
}

/** Both judges on every packet, one finding at a time. @returns {Promise<Array<{id,packet,a,b}>>} */
async function judgeAll({ packets, judge, models, caps, cacheDir }) {
  const rows = [];
  for (const packet of packets) {
    const a = await judgeOne({ packet, role: ROLES[0], model: models['ai-a'], judge, caps, cacheDir });
    const b = await judgeOne({ packet, role: ROLES[1], model: models['ai-b'], judge, caps, cacheDir });
    rows.push({ id: packet.identity, packet, a, b });
  }
  return rows;
}

module.exports = { Caps, ROLES, MAX_OUTPUT_TOKENS, anthropicJudge, judgeOne, judgeAll, estimateUsd, notChecked };

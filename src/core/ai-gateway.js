'use strict';

/**
 * Canonical model gateway (ADR-030 / GT-S.17).
 * Enforces untrusted boundaries, mandatory pre-flight secret redaction,
 * fail-closed server-key metering, offline/no-key refusal, and error redaction.
 */
const { AsyncLocalStorage } = require('node:async_hooks');
const { redactText } = require('./redact');
const { endpoint: anthropicEndpoint, apiPath: anthropicApiPath, apiUrl: anthropicApiUrl, apiVersion: anthropicVersion, headers: anthropicHeaders } = require('./anthropic-config');
const { usdFor } = require('./budget-tracker');
const { guardedFetch } = require('./guarded-fetch');

const NATIVE_FETCH = globalThis.fetch;
const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/;
const HEADER_VALUE_BAD_RE = /[\x00-\x08\x0a-\x1f\x7f]/;
const PROTECTED_HEADERS = new Set([
  'x-api-key', 'anthropic-version', 'content-type', 'host', 'authorization',
  'proxy-authorization', 'cookie', 'transfer-encoding', 'content-length',
  'connection', 'te', 'upgrade',
]);

function isPlainObject(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function scrubErrorTree(val, apiKey, seen = new WeakSet(), depth = 0) {
  if (typeof val === 'string') return scrubError(val, apiKey);
  if (!val || typeof val !== 'object') return val;
  if (depth >= 8) return '[Truncated]';
  if (seen.has(val)) return '[Circular]';
  seen.add(val);
  if (Array.isArray(val)) return val.map((item) => scrubErrorTree(item, apiKey, seen, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(val)) out[k] = scrubErrorTree(v, apiKey, seen, depth + 1);
  return out;
}

const AI_USAGE_METER_KEY = Symbol.for('gatetest.aiUsageMeterStore');

/** One store per process, shared by every copy of this file a bundler makes. */
function aiUsageMeterStore() {
  if (!(globalThis[AI_USAGE_METER_KEY] instanceof AsyncLocalStorage)) {
    globalThis[AI_USAGE_METER_KEY] = new AsyncLocalStorage();
  }
  return globalThis[AI_USAGE_METER_KEY];
}

/** Record one provider response's token/USD usage into the active run-scoped meter. */
function recordAiUsage({ model, usage, inputTokens, outputTokens, costUsd } = {}) {
  const bucket = aiUsageMeterStore().getStore();
  if (!bucket) return false;
  const rawIn = inputTokens !== undefined ? inputTokens : (usage && (usage.input_tokens ?? usage.prompt_tokens ?? usage.inputTokens));
  const rawOut = outputTokens !== undefined ? outputTokens : (usage && (usage.output_tokens ?? usage.completion_tokens ?? usage.outputTokens));
  const inTok = Number.isFinite(Number(rawIn)) && Number(rawIn) > 0 ? Math.round(Number(rawIn)) : 0;
  const outTok = Number.isFinite(Number(rawOut)) && Number(rawOut) > 0 ? Math.round(Number(rawOut)) : 0;
  const modelName = typeof model === 'string' && model.trim() ? model.trim() : '';
  const usd = Number.isFinite(Number(costUsd)) && Number(costUsd) > 0 ? Number(costUsd) : (inTok > 0 || outTok > 0 ? usdFor(modelName, inTok, outTok) : 0);
  const micros = Number.isFinite(usd) && usd > 0 ? Math.round(usd * 1e6) : 0;
  if (micros === 0 && inTok === 0 && outTok === 0) return false;
  bucket.micros += micros; bucket.inputTokens += inTok; bucket.outputTokens += outTok; bucket.calls += 1;
  if (modelName && !bucket.models.includes(modelName)) bucket.models.push(modelName);
  return true;
}

/** Snapshot accumulated usage for the active (or given) meter, or null when no AI usage occurred. */
function snapshotAiUsageMeter(bucket = aiUsageMeterStore().getStore()) {
  if (!bucket || (bucket.micros === 0 && bucket.inputTokens === 0 && bucket.outputTokens === 0 && bucket.calls === 0)) return null;
  return { costUsd: Number((bucket.micros / 1e6).toFixed(6)), inputTokens: bucket.inputTokens, outputTokens: bucket.outputTokens, calls: bucket.calls, models: [...bucket.models] };
}

/** Run `fn(snapshot)` inside a fresh run-scoped AI usage meter. */
function runWithAiUsageMeter(fn) {
  const bucket = { micros: 0, inputTokens: 0, outputTokens: 0, calls: 0, models: [] };
  return aiUsageMeterStore().run(bucket, () => fn(() => snapshotAiUsageMeter(bucket)));
}

const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_MAX_TOKENS = 1024;
const CLOSE_TAG_RE = /<\/untrusted_input\s*>/gi;

const isUntrusted = (v) => Boolean(v && typeof v === 'object' && v.__untrusted === true);
const isTrusted = (v) => Boolean(v && typeof v === 'object' && v.__trusted === true);

/** Tag repo- or visitor-derived text so it is redacted and wrapped in XML boundaries. */
function untrusted(label, value) {
  const cleanLabel = String(label || 'input').replace(/[\x00-\x1f\x7f"'<>]/g, '').trim() || 'input';
  return Object.freeze({ __untrusted: true, label: cleanLabel, value: value == null ? '' : String(value) });
}

/** Explicitly mark developer-controlled values for tagged `buildPrompt` templates. */
function trusted(value) {
  return Object.freeze({ __trusted: true, value: value == null ? '' : String(value) });
}

function serializePart(part, strict) {
  if (isUntrusted(part)) {
    const safe = redactText(part.value).replace(CLOSE_TAG_RE, '&lt;/untrusted_input&gt;');
    return `<untrusted_input label="${part.label}">\n${safe}\n</untrusted_input>`;
  }
  if (isTrusted(part)) return redactText(part.value);
  if (!strict && typeof part === 'string') return redactText(part);
  throw new TypeError('buildPrompt values must be created with untrusted() or trusted()');
}

/** Build a redacted prompt string from an array of parts or a tagged template literal. */
function buildPrompt(parts, ...values) {
  if (Array.isArray(parts) && Array.isArray(parts.raw)) {
    let out = '';
    for (let i = 0; i < parts.length; i += 1) {
      out += redactText(parts[i]);
      if (i < values.length) out += serializePart(values[i], true);
    }
    return redactText(out);
  }
  if (Array.isArray(parts)) return redactText(parts.map((p) => serializePart(p, false)).join(''));
  if (typeof parts === 'string' || isUntrusted(parts) || isTrusted(parts)) return redactText(serializePart(parts, false));
  throw new TypeError('buildPrompt expects an array of parts or a tagged template');
}

function scrubError(raw, apiKey) {
  let msg = redactText(raw == null ? 'Unknown model error' : String(raw));
  if (typeof apiKey === 'string') {
    const trimmed = apiKey.trim();
    if (trimmed && msg.includes(trimmed)) msg = msg.split(trimmed).join('[REDACTED:api_key]');
    if (apiKey && apiKey !== trimmed && msg.includes(apiKey)) msg = msg.split(apiKey).join('[REDACTED:api_key]');
  }
  return msg.slice(0, 240);
}

function getHeaderIgnoreCase(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  if (typeof headers === 'object') {
    const target = name.toLowerCase();
    const key = Object.keys(headers).find((k) => k.toLowerCase() === target);
    return key !== undefined ? headers[key] : null;
  }
  return null;
}

function getGatewayEndpointMeta() {
  const ep = anthropicEndpoint();
  return Object.freeze({ host: ep.hostname, port: ep.port, path: anthropicApiPath('/v1/messages'), version: anthropicVersion() });
}

function extractText(data) {
  if (!data || !Array.isArray(data.content)) return '';
  return data.content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('');
}

async function checkServerMeter(meter, ctx, apiKey) {
  if (!meter || typeof meter.check !== 'function') {
    return { ok: false, status: 'not_checked', code: 'SERVER_KEY_UNMETERED', reason: 'Server-key model calls require a meter with check()' };
  }
  try {
    const verdict = await meter.check(ctx);
    if (!verdict || verdict.allowed === false || verdict.ok === false) {
      return { ok: false, status: 'not_checked', code: 'SERVER_KEY_UNMETERED', reason: scrubError((verdict && verdict.reason) || 'Server-key meter refused call', apiKey) };
    }
    return null;
  } catch (err) {
    return { ok: false, status: 'not_checked', code: 'SERVER_KEY_UNMETERED', reason: scrubError(err && err.message, apiKey) };
  }
}

async function checkInjectedEndpoint(rawUrl) {
  let parsed;
  try { parsed = new URL(rawUrl); } catch { return { ok: false, reason: 'invalid-url' }; }
  if (parsed.protocol !== 'https:') return { ok: false, reason: 'https-required' };
  const host = parsed.hostname.toLowerCase();
  if (!host || host === 'localhost' || host === '127.0.0.1' || host === '::1') {
    return { ok: false, reason: 'private-host-blocked' };
  }
  return { ok: true, hostname: host };
}

function buildSystemSafe(system) {
  try {
    if (Array.isArray(system) && system.length > 0 && system.some((b) => b && typeof b === 'object' && !isUntrusted(b) && !isTrusted(b))) {
      const blocks = [];
      for (const b of system) {
        if (!isPlainObject(b) || b.type !== 'text' || !('text' in b)) {
          return { ok: false, reason: 'Structured system blocks must be plain { type: "text", text } objects' };
        }
        if (b.cache_control !== undefined && !isPlainObject(b.cache_control)) {
          return { ok: false, reason: 'system block cache_control must be a plain object' };
        }
        const text = buildPrompt(b.text);
        blocks.push({ type: 'text', text, ...(b.cache_control !== undefined ? { cache_control: b.cache_control } : {}) });
      }
      return { ok: true, value: blocks };
    }
    return { ok: true, value: buildPrompt(system) };
  } catch (err) {
    return { ok: false, reason: err && err.message ? err.message : 'Invalid system prompt' };
  }
}

function sanitizeExtraHeaders(extraHeaders) {
  if (extraHeaders === undefined || extraHeaders === null) return { ok: true, headers: null };
  if (!isPlainObject(extraHeaders)) {
    return { ok: false, reason: 'extraHeaders must be a plain object' };
  }
  const out = {};
  for (const [k, v] of Object.entries(extraHeaders)) {
    if (!HEADER_NAME_RE.test(k) || typeof v !== 'string' || HEADER_VALUE_BAD_RE.test(v) || PROTECTED_HEADERS.has(k.toLowerCase())) {
      return { ok: false, reason: 'extraHeaders contains an invalid or protected header' };
    }
    out[k] = v;
  }
  return { ok: true, headers: out };
}

/** Execute a model call through the single gateway with fail-closed gates and redaction. */
async function callModel(opts = {}) {
  const {
    provider = 'anthropic', model, system, messages, apiKey,
    keySource = 'cli', meter, fetchImpl, timeoutMs = DEFAULT_TIMEOUT_MS, maxTokens = DEFAULT_MAX_TOKENS,
    temperature, extraHeaders, outputConfig, fallbacks,
  } = opts;

  if (process.env.GATETEST_OFFLINE === '1') {
    return { ok: false, status: 'not_checked', code: 'OFFLINE', reason: 'Model calls are disabled while GATETEST_OFFLINE=1' };
  }
  if (keySource === 'server') {
    const blocked = await checkServerMeter(meter, { provider, model, keySource }, apiKey);
    if (blocked) return blocked;
  }
  const trimmedKey = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!trimmedKey) {
    return { ok: false, status: 'not_checked', code: 'NO_API_KEY', reason: 'No API key provided for model call' };
  }
  if (provider !== 'anthropic') {
    return { ok: false, status: 'not_checked', code: 'UNSUPPORTED_PROVIDER', reason: scrubError(`Unsupported provider: ${provider}`, trimmedKey) };
  }
  if (!Array.isArray(messages) || messages.length === 0) {
    return { ok: false, status: 'not_checked', code: 'INVALID_MESSAGES', reason: 'messages must be a non-empty array' };
  }
  if (temperature !== undefined && (typeof temperature !== 'number' || !Number.isFinite(temperature) || temperature < 0 || temperature > 1)) {
    return { ok: false, status: 'not_checked', code: 'INVALID_TEMPERATURE', reason: 'temperature must be a finite number between 0 and 1' };
  }
  const extraCheck = sanitizeExtraHeaders(extraHeaders);
  if (!extraCheck.ok) {
    return { ok: false, status: 'not_checked', code: 'INVALID_HEADERS', reason: extraCheck.reason };
  }

  let builtMessages;
  try {
    builtMessages = messages.map((m) => ({ role: String(m.role || 'user'), content: buildPrompt(m.content) }));
  } catch (err) {
    return { ok: false, status: 'not_checked', code: 'INVALID_MESSAGES', reason: scrubError(err && err.message, trimmedKey) };
  }
  const payload = { model, max_tokens: maxTokens, messages: builtMessages };
  if (system !== undefined && system !== null) {
    const sysRes = buildSystemSafe(system);
    if (!sysRes.ok) {
      return { ok: false, status: 'not_checked', code: 'INVALID_SYSTEM', reason: scrubError(sysRes.reason, trimmedKey) };
    }
    payload.system = sysRes.value;
  }
  if (temperature !== undefined) payload.temperature = temperature;
  if (outputConfig !== undefined && outputConfig !== null) payload.output_config = outputConfig;
  if (fallbacks !== undefined && fallbacks !== null) payload.fallbacks = fallbacks;

  const url = anthropicApiUrl('/v1/messages');
  const reqHeaders = extraCheck.headers ? { ...extraCheck.headers, ...anthropicHeaders(trimmedKey) } : anthropicHeaders(trimmedKey);
  const body = JSON.stringify(payload);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const useCustomFetch = typeof fetchImpl === 'function' && fetchImpl !== NATIVE_FETCH;
    const fetchOpts = useCustomFetch ? { fetchImpl, validate: checkInjectedEndpoint } : {};
    const { response } = await guardedFetch(url, { method: 'POST', headers: reqHeaders, body, signal: controller.signal }, fetchOpts);
    let rawText = '';
    let readFailed = false;
    try {
      rawText = typeof response.text === 'function'
        ? await response.text()
        : (typeof response.json === 'function' ? JSON.stringify(await response.json()) : '');
    } catch {
      readFailed = true; // error-ok — non-2xx still classifies by status; 2xx reports INVALID_RESPONSE
    }
    if (!response.ok) {
      const retryAfter = getHeaderIgnoreCase(response.headers, 'retry-after');
      return {
        ok: false, status: 'error', code: 'PROVIDER_ERROR', httpStatus: response.status,
        ...(retryAfter != null ? { retryAfter: String(retryAfter) } : {}),
        reason: scrubError(rawText || `HTTP ${response.status}`, apiKey),
      };
    }
    if (readFailed) {
      return { ok: false, status: 'error', code: 'INVALID_RESPONSE', httpStatus: response.status, reason: 'Provider response body unreadable' };
    }
    let data;
    try {
      data = rawText ? JSON.parse(rawText) : {};
    } catch {
      return { ok: false, status: 'error', code: 'INVALID_RESPONSE', httpStatus: response.status, reason: 'Provider returned unparseable JSON' };
    }
    if (data && data.error != null) {
      data.error = scrubErrorTree(data.error, apiKey);
    }
    if (data && data.usage) recordAiUsage({ model: data.model || model, usage: data.usage });
    if (keySource === 'server' && meter && typeof meter.record === 'function') {
      await meter.record({ provider, model, usage: data && data.usage });
    }
    return { ok: true, status: 'passed', provider, model, data, text: extractText(data) };
  } catch (err) {
    const code = err && err.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_ERROR';
    const rawErrCode = err && (err.code || (err.cause && err.cause.code));
    const errorCode = typeof rawErrCode === 'string' && /^[A-Z0-9_]{1,32}$/.test(rawErrCode) ? rawErrCode : undefined;
    return { ok: false, status: 'not_checked', code, ...(errorCode ? { errorCode } : {}), reason: scrubError(err && err.message, apiKey) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The one key-liveness request (GET /v1/models, no body, no prompt). Returns the url and fetch init
 * so a caller probes through the gateway's endpoint and header definition, never its own.
 */
function providerProbeRequest(apiKey) {
  return { url: anthropicApiUrl('/v1/models'), init: { method: 'GET', headers: anthropicHeaders(String(apiKey || '').trim()) } };
}

module.exports = { providerProbeRequest, untrusted, trusted, buildPrompt, callModel, scrubError, getGatewayEndpointMeta, recordAiUsage, snapshotAiUsageMeter, runWithAiUsageMeter };

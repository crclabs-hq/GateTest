'use strict';

/**
 * GT-F.52 — Public Status Page Probe Integrity & Honest Classification Verifier.
 * Aligns with website/app/lib/public-status.js component names and vocabulary.
 * Pure, zero-egress, fail-closed: never reports operational over missing,
 * stale, or unreadable probes and never leaks infrastructure secrets.
 */

const REQUIRED_COMPONENTS = Object.freeze([
  'Website', 'Hosted scans', 'Scan worker', 'GitHub App webhooks',
  'API', 'AI-assisted features', 'MCP hosted endpoint', 'Payments',
]);
const CRITICAL_COMPONENTS = Object.freeze(['Website', 'API', 'Hosted scans', 'Scan worker']);
const DEFAULT_MAX_PROBE_AGE_MS = 300000;
const DEFAULT_MAX_CACHE_AGE_SECONDS = 30;
const MAX_FUTURE_SKEW_MS = 60000;
const MAX_MESSAGE_LENGTH = 180;
const UNKNOWN_DETAIL = 'Could not be verified just now.';
const SAFE_ERROR_DETAIL = 'Service check failed; details withheld.';
const VALID_COMPONENT_STATES = new Set(['operational', 'degraded', 'down', 'unknown', 'paused']);
const VALID_OVERALLS = new Set(['operational', 'partial', 'major', 'degraded', 'major_outage', 'unknown']);

const CONN_URL_RE = /\b(?:postgres(?:ql)?|rediss?|mongodb(?:\+srv)?|mysql|amqps?|https?|wss?):\/\/[^\s'"`<>]+/gi;
const CRED_URL_RE = /\b(?:postgres(?:ql)?|rediss?|mongodb(?:\+srv)?|mysql|amqps?):\/\/[^\s'"`<>]+/i;
const AUTH_TOKEN_RE = /\b(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const KEY_PREFIX_RE = /\b(?:sk|rk|pk|re|whsec|ghp|gho|ghs|github_pat|xox[baprs])_[A-Za-z0-9_-]{6,}\b|\bAKIA[0-9A-Z]{16}\b/g;
const KV_SECRET_RE = /\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)\s*[:=]\s*[^\s,;'"`]+/gi;
const IPV4_RE = /\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}(?::\d{1,5})?\b/g;
const IPV6_RE = /\[?(?:(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,6}:[0-9a-f]{0,4}|::1)\]?(?::\d{1,5})?/gi;
const INTERNAL_HOST_RE = /\b(?:localhost(?::\d{1,5})?|[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:internal|local|lan|corp|home|arpa|svc|cluster\.local|neon\.tech|tallrig\.com)(?::\d{1,5})?)\b/gi;
const FQDN_RE = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\.[a-z]{2,}(?::\d{1,5})?\b/gi;
const UNIX_PATH_RE = /(?:^|[\s('"`])(?:\/(?:app|opt|etc|var|usr|tmp|home|root|srv|Users|Volumes|private|proc|sys)(?:\/[\w.@+-]+)*|(?:\/[\w.-]+){2,})/g;
const WIN_PATH_RE = /\b[A-Za-z]:\\(?:[^\\\s'"`]+\\)*[^\\\s'"`]+/g;
const STACK_RE = /(?:\r?\n\s*at\s+[\s\S]*|\s+at\s+[\w.<>$]+\s*\([^)]*:\d+:\d+\)[\s\S]*)/;
const ENV_VAR_RE = /\b[A-Z][A-Z0-9]*_(?:URL|URI|DSN|HOST|PORT|SECRET|TOKEN|KEY|PASSWORD|PASS|CREDENTIALS?|ENV|API|WEBHOOK|DATABASE|DB|REDIS|POSTGRES|PG)[A-Z0-9_]*\b/g;
const SYS_ERR_RE = /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|EPIPE|EACCES|ENOENT)\b/g;

const LEAK_RULES = [
  ['connection-url', [CRED_URL_RE]],
  ['credential-token', [AUTH_TOKEN_RE, JWT_RE, KEY_PREFIX_RE, KV_SECRET_RE]],
  ['internal-ip', [IPV4_RE, IPV6_RE]],
  ['internal-hostname', [INTERNAL_HOST_RE]],
  ['file-path', [UNIX_PATH_RE, WIN_PATH_RE]],
  ['stack-trace', [STACK_RE]],
  ['env-var-name', [ENV_VAR_RE]],
];
const SANITIZE_RULES = [
  [CONN_URL_RE, '[redacted]'], [AUTH_TOKEN_RE, '[redacted]'], [JWT_RE, '[redacted]'],
  [KEY_PREFIX_RE, '[redacted]'], [KV_SECRET_RE, '[redacted]'], [IPV4_RE, '[redacted]'],
  [IPV6_RE, '[redacted]'], [INTERNAL_HOST_RE, '[redacted]'], [FQDN_RE, '[redacted]'],
  [UNIX_PATH_RE, ' [redacted]'], [WIN_PATH_RE, '[redacted]'], [ENV_VAR_RE, '[redacted]'],
  [SYS_ERR_RE, 'network error'],
];
const testRegex = (re, text) => { re.lastIndex = 0; return re.test(text); };

function parseTimestamp(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.getTime();
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string' && value.trim()) { const parsed = Date.parse(value); return Number.isNaN(parsed) ? null : parsed; }
  return null;
}

function collectStrings(value, out, depth = 0) {
  if (depth > 12 || value === null || value === undefined) return;
  if (typeof value === 'string') { out.push(value); return; }
  if (Array.isArray(value)) { for (const item of value) collectStrings(item, out, depth + 1); return; }
  if (typeof value === 'object') { for (const v of Object.values(value)) collectStrings(v, out, depth + 1); }
}

function detectPublicStatusLeaks(input) {
  const strings = [];
  collectStrings(input, strings);
  const found = new Set();
  for (const text of strings) {
    for (const [category, patterns] of LEAK_RULES) if (patterns.some((re) => testRegex(re, text))) found.add(category);
  }
  return [...found].sort();
}

function sanitizePublicStatusMessage(rawError) {
  let text = '';
  if (rawError instanceof Error) text = String(rawError.message || '');
  else if (typeof rawError === 'string') text = rawError;
  else if (rawError && typeof rawError === 'object' && typeof rawError.message === 'string') text = rawError.message;
  if (!text.trim()) return SAFE_ERROR_DETAIL;
  let cleaned = text.replace(STACK_RE, '').split(/\r?\n/)[0];
  for (const [re, replacement] of SANITIZE_RULES) cleaned = cleaned.replace(re, replacement);
  cleaned = cleaned.replace(/(?:\[redacted\]\s*){2,}/g, '[redacted] ').replace(/\s+/g, ' ').trim();
  const stripped = cleaned.replace(/\[redacted\]/g, '').replace(/[^A-Za-z0-9]+/g, '');
  if (!cleaned || !stripped || /^(?:error|failed)$/i.test(stripped) || detectPublicStatusLeaks(cleaned).length > 0) {
    return SAFE_ERROR_DETAIL;
  }
  return cleaned.length > MAX_MESSAGE_LENGTH ? `${cleaned.slice(0, MAX_MESSAGE_LENGTH - 3).trimEnd()}...` : cleaned;
}

function evaluateSingleProbe(name, probe, { nowMs, maxAgeMs, criticalSet }) {
  const base = { name, state: 'unknown', status: 'NOT CHECKED', latencyMs: null, checkedAt: null, ageMs: null, stale: false, missing: false, detail: UNKNOWN_DETAIL };
  if (!probe || typeof probe !== 'object') return { ...base, missing: true };
  const checkedAtMs = parseTimestamp(probe.checkedAt);
  if (checkedAtMs === null || checkedAtMs - nowMs > MAX_FUTURE_SKEW_MS) return { ...base, stale: true };
  const ageMs = Math.max(0, nowMs - checkedAtMs);
  const checkedAt = new Date(checkedAtMs).toISOString();
  const latencyMs = typeof probe.latencyMs === 'number' && Number.isFinite(probe.latencyMs) && probe.latencyMs >= 0 ? Math.round(probe.latencyMs) : null;
  if (ageMs > maxAgeMs) return { ...base, latencyMs, checkedAt, ageMs, stale: true, detail: 'Probe reading is stale and could not be verified just now.' };
  if (probe.ok === true) return { ...base, state: 'operational', status: 'PASSED', latencyMs, checkedAt, ageMs, detail: latencyMs !== null ? `Responding normally (${latencyMs} ms).` : 'Responding normally.' };
  if (probe.ok === false) {
    const isCritical = criticalSet.has(name) && probe.severity !== 'degraded' && probe.impact !== 'minor';
    return { ...base, state: isCritical ? 'down' : 'degraded', status: 'BLOCKED', latencyMs, checkedAt, ageMs, detail: sanitizePublicStatusMessage(probe.error) };
  }
  return { ...base, latencyMs, checkedAt, ageMs };
}

function indexLatestProbes(probes, required) {
  const canonicalByLower = new Map(required.map((name) => [name.toLowerCase(), name]));
  const byName = new Map();
  for (const probe of probes) {
    if (!probe || typeof probe !== 'object' || typeof probe.component !== 'string' || !probe.component.trim()) continue;
    const key = canonicalByLower.get(probe.component.trim().toLowerCase()) || probe.component.trim();
    const prev = byName.get(key);
    const prevTs = prev ? parseTimestamp(prev.checkedAt) : null;
    const nextTs = parseTimestamp(probe.checkedAt);
    if (!prev || (nextTs !== null && (prevTs === null || nextTs >= prevTs))) byName.set(key, probe);
  }
  return byName;
}

function headlineFor(overall, unknownCount) {
  const suffix = unknownCount > 0 && overall !== 'unknown'
    ? ` ${unknownCount} component${unknownCount === 1 ? '' : 's'} could not be verified.` : '';
  if (overall === 'operational') return `All systems operational.${suffix}`;
  if (overall === 'degraded') return `Partial degradation — some features are slower or limited.${suffix}`;
  if (overall === 'major_outage') return `Major outage — a core surface is down.${suffix}`;
  return 'Status could not be verified just now.';
}

function evaluatePublicStatusSnapshot(probes, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const required = Array.isArray(opts.requiredComponents) ? [...opts.requiredComponents] : [...REQUIRED_COMPONENTS];
  const criticalSet = new Set(Array.isArray(opts.criticalComponents) ? opts.criticalComponents : CRITICAL_COMPONENTS);
  const maxAgeMs = typeof opts.maxProbeAgeMs === 'number' && Number.isFinite(opts.maxProbeAgeMs) && opts.maxProbeAgeMs > 0 ? opts.maxProbeAgeMs : DEFAULT_MAX_PROBE_AGE_MS;
  const nowMs = opts.now === undefined ? Date.now() : parseTimestamp(opts.now);
  const checkedAt = nowMs === null ? null : new Date(nowMs).toISOString();
  if (nowMs === null || opts.probeStoreError || !Array.isArray(probes)) {
    const components = required.map((name) => evaluateSingleProbe(name, null, { nowMs: 0, maxAgeMs, criticalSet }));
    return { overall: 'unknown', publicOverall: 'unknown', status: 'NOT CHECKED', headline: headlineFor('unknown', components.length), components, missingComponents: required, staleComponents: [], failedComponents: [], probeStoreReadable: false, maxProbeAgeMs: maxAgeMs, checkedAt };
  }
  const byName = indexLatestProbes(probes, required);
  const allNames = [...required, ...[...byName.keys()].filter((name) => !required.includes(name))];
  const components = allNames.map((name) => evaluateSingleProbe(name, byName.get(name), { nowMs, maxAgeMs, criticalSet }));
  const missingComponents = components.filter((c) => c.missing).map((c) => c.name);
  const staleComponents = components.filter((c) => c.stale).map((c) => c.name);
  const failedComponents = components.filter((c) => c.state === 'down' || c.state === 'degraded').map((c) => c.name);
  const downCount = components.filter((c) => c.state === 'down').length;
  const unknownCount = components.filter((c) => c.state === 'unknown').length;
  let overall = 'operational';
  let publicOverall = 'operational';
  let status = 'PASSED';
  if (downCount > 0) { overall = 'major_outage'; publicOverall = 'major'; status = 'BLOCKED'; }
  else if (failedComponents.length > 0) { overall = 'degraded'; publicOverall = 'partial'; status = 'BLOCKED'; }
  else if (required.length === 0 || components.length === 0 || unknownCount > 0) { overall = 'unknown'; publicOverall = 'unknown'; status = 'NOT CHECKED'; }
  return { overall, publicOverall, status, headline: headlineFor(overall, unknownCount), components, missingComponents, staleComponents, failedComponents, probeStoreReadable: true, maxProbeAgeMs: maxAgeMs, checkedAt };
}

function getHeaderValue(headers, targetName) {
  if (!headers || typeof headers !== 'object') return null;
  if (typeof headers.get === 'function') return headers.get(targetName);
  const lower = targetName.toLowerCase();
  for (const [key, value] of Object.entries(headers)) if (key.toLowerCase() === lower) return Array.isArray(value) ? value.join(', ') : String(value);
  return null;
}

function auditCacheControl(cacheControl, maxCacheAgeSeconds) {
  if (typeof cacheControl !== 'string' || !cacheControl.trim()) return ['cache-control-missing'];
  const violations = [];
  const directives = cacheControl.toLowerCase().split(',').map((part) => part.trim()).filter(Boolean);
  let validShortMaxAge = false;
  if (directives.includes('immutable')) violations.push('cache-control-immutable');
  for (const dir of directives) {
    const match = /^(s-maxage|max-age)=(\d+)$/.exec(dir);
    if (!match) continue;
    if (Number(match[2]) > maxCacheAgeSeconds) violations.push('cache-control-too-long');
    else if (match[1] === 'max-age') validShortMaxAge = true;
  }
  if (!directives.includes('no-store') && !validShortMaxAge) violations.push('cache-control-unsafe');
  return [...new Set(violations)];
}

function auditStatusAlignment(httpStatus, parsed, options) {
  const violations = [];
  const isSummary = typeof parsed.overall === 'string' && Array.isArray(parsed.components);
  const isReadiness = typeof parsed.ready === 'boolean' && (typeof parsed.alive === 'boolean' || typeof parsed.ok === 'boolean');
  if (!isSummary && !isReadiness) return ['invalid-status-schema'];
  const rawTs = parsed.checkedAt ?? parsed.checked_at ?? parsed.generated_at;
  if (rawTs !== undefined) {
    const ts = parseTimestamp(rawTs);
    const nowMs = options.now === undefined ? null : parseTimestamp(options.now);
    const maxAgeMs = typeof options.maxProbeAgeMs === 'number' && options.maxProbeAgeMs > 0 ? options.maxProbeAgeMs : DEFAULT_MAX_PROBE_AGE_MS;
    if (ts === null) violations.push('invalid-checked-at');
    else if (nowMs !== null && nowMs - ts > maxAgeMs) violations.push('stale-status-snapshot');
  }
  if (isSummary) {
    if (!VALID_OVERALLS.has(parsed.overall)) violations.push('invalid-overall-state');
    const states = parsed.components.map((c) => (c && typeof c === 'object' ? c.state : null));
    if (states.some((s) => !VALID_COMPONENT_STATES.has(s))) violations.push('invalid-component-state');
    if (parsed.overall === 'operational') {
      if (httpStatus < 200 || httpStatus >= 300) violations.push('status-mismatch-non200-operational');
      if (parsed.components.length === 0) violations.push('dishonest-operational-empty-components');
      if (states.some((s) => s === 'down' || s === 'degraded')) violations.push('dishonest-operational-with-failed-component');
      if (states.some((s) => s === 'unknown')) violations.push('dishonest-operational-with-unknown-component');
    }
    if (parsed.overall === 'unknown' && parsed.status === 'PASSED') violations.push('dishonest-unknown-passed');
    if (states.includes('down') && parsed.overall !== 'major' && parsed.overall !== 'major_outage') violations.push('dishonest-overall-hides-down-component');
    if (states.includes('degraded') && (parsed.overall === 'operational' || parsed.overall === 'unknown')) violations.push('dishonest-overall-hides-degraded-component');
  }
  if (isReadiness) {
    if (parsed.ready === false && httpStatus >= 200 && httpStatus < 300) violations.push('status-mismatch-200-not-ready');
    if (parsed.ready === true && parsed.healthy === true && (httpStatus < 200 || httpStatus >= 300)) violations.push('status-mismatch-non200-operational');
    if (parsed.healthy === false && (!Array.isArray(parsed.healthReasons) || parsed.healthReasons.length === 0)) violations.push('unexplained-unhealthy');
  }
  return [...new Set(violations)];
}

function verifyPublicStatusResponseContract(response, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (!response || typeof response !== 'object' || typeof response.httpStatus !== 'number'
    || !Number.isFinite(response.httpStatus) || response.httpStatus < 100 || response.httpStatus > 599) {
    return { ok: false, status: 'NOT CHECKED', httpStatus: null, violations: ['missing-or-invalid-response'], leakedCategories: [] };
  }
  const maxCacheAgeSeconds = typeof opts.maxCacheAgeSeconds === 'number' && opts.maxCacheAgeSeconds >= 0 ? opts.maxCacheAgeSeconds : DEFAULT_MAX_CACHE_AGE_SECONDS;
  const violations = [...auditCacheControl(getHeaderValue(response.headers, 'cache-control'), maxCacheAgeSeconds)];
  let parsed = null;
  if (typeof response.body === 'string') { try { parsed = JSON.parse(response.body); } catch { violations.push('invalid-json'); } }
  else if (response.body && typeof response.body === 'object' && !Array.isArray(response.body)) parsed = response.body;
  else violations.push('invalid-json');
  const leakedCategories = detectPublicStatusLeaks(parsed !== null ? parsed : response.body);
  if (leakedCategories.length > 0) violations.push('leaked-internal-detail');
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) violations.push(...auditStatusAlignment(response.httpStatus, parsed, opts));
  const uniqueViolations = [...new Set(violations)];
  return { ok: uniqueViolations.length === 0, status: uniqueViolations.length === 0 ? 'PASSED' : 'BLOCKED', httpStatus: response.httpStatus, violations: uniqueViolations, leakedCategories };
}

module.exports = {
  REQUIRED_COMPONENTS, CRITICAL_COMPONENTS, DEFAULT_MAX_PROBE_AGE_MS, DEFAULT_MAX_CACHE_AGE_SECONDS,
  UNKNOWN_DETAIL, SAFE_ERROR_DETAIL, detectPublicStatusLeaks, sanitizePublicStatusMessage,
  evaluatePublicStatusSnapshot, verifyPublicStatusResponseContract,
};

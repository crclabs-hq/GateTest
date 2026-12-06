'use strict';

/**
 * Deduplicated defect-intake core for the `report_defect` MCP tool (GT-F.142).
 * Files agent-reported GateTest defects into one deduplicated Merjax issue on
 * `ccantynz/gatetest`, rejecting secrets fail-closed and returning `not_checked`
 * when no git-host credential or bridge is configured.
 */

const crypto = require('crypto');
const { merjaxEnv, gitHostBaseUrl } = require('./git-host-config');
const { inspectEnvValue } = require('./env-placeholder');
const { resolveAndValidateUrl, literalHostBlockReason } = require('./ssrf-guard');

const DEFAULT_DEFECT_REPO = Object.freeze({ owner: 'ccantynz', repo: 'gatetest' });
const DEFAULT_DEDUPE_WINDOW_DAYS = 14;
const MAX_PAYLOAD_BYTES = 32 * 1024;
const DAY_MS = 86400000;
const REQUIRED_FIELDS = Object.freeze(['module', 'rule', 'reproduction', 'expected', 'actual']);
const ALLOWED_SEVERITIES = Object.freeze(['low', 'medium', 'high', 'critical']);

const SECRET_RULES = Object.freeze([
  { kind: 'private_key', re: /-----BEGIN\s+(?:[A-Z0-9]+\s+)?PRIVATE\s+KEY-----/ },
  { kind: 'aws_access_key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { kind: 'git_host_token', re: /\b(?:glc|mjx)_[A-Za-z0-9]{20,}\b/ },
  { kind: 'github_token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { kind: 'provider_secret_key', re: /\bsk_(?:live|test)_[A-Za-z0-9]{16,}\b/ },
  { kind: 'api_secret_key', re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/ },
  { kind: 'slack_token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { kind: 'bearer_token', re: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/i },
  { kind: 'assigned_secret', re: /(?:api[_-]?key|auth[_-]?token|access[_-]?token|secret[_-]?key|client[_-]?secret)\s*[:=]\s*['"]?[A-Za-z0-9._~+/=-]{20,}['"]?/i },
]);

const DEFECT_INTAKE_TOOL_SPEC = Object.freeze({
  name: 'report_defect',
  description: 'Report a GateTest defect (module, rule, minimal reproduction, expected vs actual) into one deduplicated Merjax issue on ccantynz/gatetest.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: [...REQUIRED_FIELDS],
    properties: {
      module: { type: 'string', minLength: 1, maxLength: 128, description: 'GateTest module identifier.' },
      rule: { type: 'string', minLength: 1, maxLength: 128, description: 'Rule identifier exhibiting the defect.' },
      reproduction: { type: 'string', minLength: 1, maxLength: 16384, description: 'Minimal self-contained reproduction without secrets.' },
      expected: { type: 'string', minLength: 1, maxLength: 4096, description: 'Expected GateTest verdict or behavior.' },
      actual: { type: 'string', minLength: 1, maxLength: 4096, description: 'Actual observed GateTest verdict or behavior.' },
      repo: { type: 'string', maxLength: 256, description: 'Optional repository slug (owner/name).' },
      severity: { type: 'string', enum: [...ALLOWED_SEVERITIES], description: 'Optional defect severity.' },
      engineVersion: { type: 'string', maxLength: 64, description: 'Optional GateTest engine version.' },
    },
  },
});

function detectSecretKind(text) {
  if (typeof text !== 'string' || !text) return null;
  const hit = SECRET_RULES.find((rule) => rule.re.test(text));
  return hit ? hit.kind : null;
}

function measurePayloadBytes(input) {
  try { return Buffer.byteLength(JSON.stringify(input), 'utf8'); } catch (err) { return err ? Infinity : Infinity; }
}

function validateOptionalField(val, name, maxLen, errors) {
  if (val === undefined || val === null) return null;
  if (typeof val !== 'string') { errors.push(`${name} must be a string`); return null; }
  const trimmed = val.trim();
  if (trimmed.length > maxLen) { errors.push(`${name} exceeds ${maxLen} characters`); return null; }
  if (/[\r\n\0]/.test(val)) { errors.push(`${name} must not contain control characters`); return null; }
  return trimmed || null;
}

function validateDefectReport(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, reason: 'invalid_input', errors: ['input must be a JSON object'] };
  }
  const bytes = measurePayloadBytes(input);
  if (!Number.isFinite(bytes) || bytes > MAX_PAYLOAD_BYTES) {
    return { ok: false, reason: 'payload_too_large', errors: [`payload exceeds ${MAX_PAYLOAD_BYTES} byte limit`] };
  }
  const errors = [];
  const normalized = {};
  for (const field of REQUIRED_FIELDS) {
    const raw = input[field];
    if (typeof raw !== 'string' || !raw.trim()) {
      errors.push(`${field} is required and must be a non-empty string`);
    } else {
      normalized[field] = raw.trim();
    }
  }
  for (const idField of ['module', 'rule']) {
    if (normalized[idField] && (normalized[idField].length > 128 || /[\r\n\0]/.test(normalized[idField]))) {
      errors.push(`${idField} must be a single line under 128 characters`);
    }
  }
  const repo = validateOptionalField(input.repo, 'repo', 256, errors);
  if (repo) normalized.repo = repo;
  const engineVersion = validateOptionalField(input.engineVersion, 'engineVersion', 64, errors);
  if (engineVersion) normalized.engineVersion = engineVersion;
  if (input.severity !== undefined && input.severity !== null) {
    const sev = typeof input.severity === 'string' ? input.severity.trim().toLowerCase() : '';
    if (!ALLOWED_SEVERITIES.includes(sev)) errors.push(`severity must be one of: ${ALLOWED_SEVERITIES.join(', ')}`);
    else normalized.severity = sev;
  }
  if (errors.length > 0) return { ok: false, reason: 'validation_failed', errors };

  const secretFields = Object.entries(normalized)
    .map(([key, val]) => { const kind = detectSecretKind(val); return kind ? `${key} contains potential secret (${kind}); redact before filing` : null; })
    .filter(Boolean);
  if (secretFields.length > 0) return { ok: false, reason: 'secret_detected', errors: secretFields };
  return { ok: true, value: normalized };
}

function defectFingerprint({ module: mod, rule, repo = '' }) {
  const canonical = JSON.stringify([mod, rule, repo].map((v) => String(v || '').trim().toLowerCase()));
  return `gt-defect:${crypto.createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 12)}`;
}

const fingerprintMarker = (fingerprint) => `<!-- gt-defect-fp:${fingerprint} -->`;
const safeCodeFence = (text) => { const f = text.includes('```') ? '~~~~' : '```'; return `${f}\n${text}\n${f}`; };
const formatIssueTitle = (report) => `[defect] ${report.module}/${report.rule}`.slice(0, 180);

function formatReportSections(report) {
  return [
    '', '### Expected', report.expected,
    '', '### Actual', report.actual,
    '', '### Minimal Reproduction', safeCodeFence(report.reproduction),
  ];
}

function formatIssueBody(report, fingerprint) {
  const meta = [
    `- **Module:** \`${report.module}\``,
    `- **Rule:** \`${report.rule}\``,
    report.repo ? `- **Repo:** \`${report.repo}\`` : null,
    report.severity ? `- **Severity:** \`${report.severity}\`` : null,
    report.engineVersion ? `- **Engine version:** \`${report.engineVersion}\`` : null,
  ].filter(Boolean);
  return [fingerprintMarker(fingerprint), '', '## Defect Report', ...meta, ...formatReportSections(report)].join('\n');
}

function formatRepeatComment(report, fingerprint) {
  const meta = [
    report.repo ? `- **Repo:** \`${report.repo}\`` : null,
    report.severity ? `- **Severity:** \`${report.severity}\`` : null,
    report.engineVersion ? `- **Engine version:** \`${report.engineVersion}\`` : null,
  ].filter(Boolean);
  return [
    fingerprintMarker(fingerprint), '',
    'Duplicate defect report received inside the deduplication window.',
    ...meta, ...formatReportSections(report),
  ].join('\n');
}

function issueTimestampMs(issue) {
  const raw = issue.updatedAt ?? issue.updated_at ?? issue.createdAt ?? issue.created_at;
  if (raw === undefined || raw === null) return null;
  const ts = typeof raw === 'number' ? raw : Date.parse(String(raw));
  return Number.isFinite(ts) ? ts : NaN;
}

function isOpenWithinWindow(issue, cutoffMs, allowMissingTimestamp) {
  if (!issue || typeof issue !== 'object') return false;
  const num = Number(issue.number ?? issue.issueNumber);
  if (!Number.isInteger(num) || num <= 0) return false;
  if (issue.state !== undefined && String(issue.state).toLowerCase() !== 'open') return false;
  const ts = issueTimestampMs(issue);
  return ts === null ? allowMissingTimestamp : (Number.isFinite(ts) && ts >= cutoffMs);
}

async function findMatchingOpenIssue(bridge, targetRepo, fingerprint, { token, cutoffMs, dedupeWindowDays }) {
  if (typeof bridge.findOpenIssueByFingerprint === 'function') {
    const match = await bridge.findOpenIssueByFingerprint(
      targetRepo.owner, targetRepo.repo, fingerprint, { token, sinceMs: cutoffMs, dedupeWindowDays },
    );
    return isOpenWithinWindow(match, cutoffMs, true) ? match : null;
  }
  const issues = await bridge.listIssues(targetRepo.owner, targetRepo.repo, {
    state: 'open', labels: ['defect-intake'], token,
  });
  if (!Array.isArray(issues)) return null;
  const marker = fingerprintMarker(fingerprint);
  const candidates = issues.filter((issue) => (
    isOpenWithinWindow(issue, cutoffMs, false)
    && typeof issue.body === 'string'
    && (issue.body.includes(marker) || issue.body.includes(fingerprint))
  ));
  candidates.sort((a, b) => (issueTimestampMs(b) || 0) - (issueTimestampMs(a) || 0));
  return candidates[0] || null;
}

function hasUsableBridge(bridge) {
  if (!bridge || typeof bridge !== 'object') return false;
  const canFind = typeof bridge.findOpenIssueByFingerprint === 'function' || typeof bridge.listIssues === 'function';
  return canFind && typeof bridge.createIssue === 'function' && typeof bridge.addIssueComment === 'function';
}

function resolveIntakeContext(deps) {
  const { repo = DEFAULT_DEFECT_REPO, dedupeWindowDays = DEFAULT_DEDUPE_WINDOW_DAYS, now = Date.now } = deps;
  const targetRepo = { owner: (repo && repo.owner) || DEFAULT_DEFECT_REPO.owner, repo: (repo && repo.repo) || DEFAULT_DEFECT_REPO.repo };
  const nowVal = typeof now === 'function' ? Number(now()) : Number(now);
  const windowDays = Number.isFinite(Number(dedupeWindowDays)) && Number(dedupeWindowDays) > 0 ? Number(dedupeWindowDays) : DEFAULT_DEDUPE_WINDOW_DAYS;
  return { targetRepo, windowDays, cutoffMs: (Number.isFinite(nowVal) ? nowVal : Date.now()) - (windowDays * DAY_MS) };
}

async function fileOrComment({ bridge, targetRepo, report, fingerprint, authToken, cutoffMs, windowDays }) {
  const repoSlug = `${targetRepo.owner}/${targetRepo.repo}`;
  const existing = await findMatchingOpenIssue(bridge, targetRepo, fingerprint, { token: authToken, cutoffMs, dedupeWindowDays: windowDays });
  if (existing) {
    const issueNumber = Number(existing.number ?? existing.issueNumber);
    const res = await bridge.addIssueComment(targetRepo.owner, targetRepo.repo, issueNumber, formatRepeatComment(report, fingerprint), { token: authToken });
    return {
      ok: true, checked: true, status: 'passed', action: 'commented', deduplicated: true,
      issueNumber, fingerprint, repo: repoSlug, url: (res && (res.html_url || res.url)) || existing.html_url || existing.url || null,
    };
  }
  const labels = report.module === 'defect-intake' ? ['defect-intake'] : ['defect-intake', report.module];
  const created = await bridge.createIssue(
    targetRepo.owner, targetRepo.repo,
    { title: formatIssueTitle(report), body: formatIssueBody(report, fingerprint), labels, fingerprint },
    { token: authToken },
  );
  const issueNumber = Number(created && (created.number ?? created.issueNumber));
  if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
    return { ok: false, checked: true, status: 'blocked', reason: 'invalid_bridge_response', fingerprint };
  }
  return {
    ok: true, checked: true, status: 'passed', action: 'created', deduplicated: false,
    issueNumber, fingerprint, repo: repoSlug, url: (created && (created.html_url || created.url)) || null,
  };
}

async function handleDefectIntake(input, deps = {}) {
  const validation = validateDefectReport(input);
  if (!validation.ok) return { ok: false, checked: true, status: 'blocked', reason: validation.reason, errors: validation.errors };
  const { bridge, token } = deps;
  const authToken = normalizeValidToken(token);
  if (!authToken || !hasUsableBridge(bridge)) {
    return { ok: false, checked: false, status: 'not_checked', reason: 'no_git_host_credential' };
  }
  const report = validation.value;
  const ctx = resolveIntakeContext(deps);
  const fingerprint = defectFingerprint(report);
  try {
    return await fileOrComment({ bridge, report, fingerprint, authToken, ...ctx });
  } catch (err) {
    return {
      ok: false, checked: false, status: 'not_checked', reason: 'bridge_error',
      error: err && err.message ? String(err.message) : String(err), fingerprint,
    };
  }
}

function normalizeValidToken(raw, name = 'MERJAX_API_TOKEN') {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !inspectEnvValue(name, trimmed).ok) return null;
  return trimmed;
}

function resolveDefectToken(env = process.env) {
  const candidates = [
    ['MERJAX_FEEDBACK_TOKEN', merjaxEnv('FEEDBACK_TOKEN', env)],
    ['MERJAX_API_TOKEN', merjaxEnv('API_TOKEN', env)],
    ['MERJAX_TOKEN', merjaxEnv('TOKEN', env)],
  ];
  for (const [name, raw] of candidates) {
    const valid = normalizeValidToken(raw, name);
    if (valid) return valid;
  }
  return null;
}

function parseSecureMerjaxOrigin(rawUrl) {
  let parsed;
  try { parsed = new URL(String(rawUrl || '')); } catch { throw new Error('invalid Merjax base URL'); }
  if (parsed.protocol !== 'https:') throw new Error('Merjax base URL must use https:');
  if (parsed.username || parsed.password) throw new Error('Merjax base URL must not embed credentials');
  if (parsed.search || parsed.hash) throw new Error('Merjax base URL must not include query or hash');
  const literalReason = literalHostBlockReason(parsed.hostname);
  if (literalReason) throw new Error(`refused Merjax host (${literalReason})`);
  const basePath = parsed.pathname.replace(/\/+$/, '');
  return { origin: parsed.origin, base: `${parsed.origin}${basePath}` };
}

function createMerjaxDefectBridge({ baseUrl, fetchImpl = globalThis.fetch, dnsAdapter, env = process.env } = {}) {
  const resolvedBase = baseUrl !== undefined ? baseUrl : gitHostBaseUrl(env);
  const { origin, base } = parseSecureMerjaxOrigin(resolvedBase);
  async function requestJson(method, pathname, { token, body } = {}) {
    if (typeof fetchImpl !== 'function') throw new Error('fetch is unavailable');
    const validToken = normalizeValidToken(token);
    if (!validToken) throw new Error('invalid Merjax token');
    const checked = await resolveAndValidateUrl(origin, dnsAdapter ? { _dnsAdapter: dnsAdapter } : {});
    if (!checked.ok) throw new Error(`refused Merjax host (${checked.reason})`);
    const res = await fetchImpl(`${base}${pathname}`, {
      method,
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${validToken}`,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok) throw new Error(`Merjax API HTTP ${res.status}`);
    return data;
  }
  return {
    async listIssues(owner, repo, { state = 'open', labels = [], token } = {}) {
      const qs = new URLSearchParams({ state, ...(labels.length ? { labels: labels.join(',') } : {}) });
      const data = await requestJson('GET', `/api/v3/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?${qs}`, { token });
      return Array.isArray(data) ? data : (data && Array.isArray(data.issues) ? data.issues : []);
    },
    async createIssue(owner, repo, payload, { token } = {}) {
      return requestJson('POST', `/api/v3/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`, {
        token,
        body: { title: payload.title, body: payload.body, labels: payload.labels },
      });
    },
    async addIssueComment(owner, repo, issueNumber, body, { token } = {}) {
      const num = Number(issueNumber);
      if (!Number.isInteger(num) || num <= 0) throw new Error('issueNumber must be a positive integer');
      return requestJson('POST', `/api/v3/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${num}/comments`, {
        token,
        body: { body },
      });
    },
  };
}

async function dispatchDefectIntakeTool(args, options = {}) {
  const env = options.env || process.env;
  const token = options.token !== undefined
    ? normalizeValidToken(options.token)
    : resolveDefectToken(env);
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  let bridge = options.bridge || null;
  if (!bridge && token && typeof fetchImpl === 'function') {
    try {
      bridge = createMerjaxDefectBridge({
        baseUrl: options.baseUrl !== undefined ? options.baseUrl : gitHostBaseUrl(env),
        fetchImpl,
        dnsAdapter: options.dnsAdapter,
        env,
      });
    } catch (err) {
      return toMcpToolResult({
        ok: false, checked: false, status: 'not_checked', reason: 'invalid_git_host_config',
        error: err && err.message ? String(err.message) : String(err),
      });
    }
  }
  const result = await handleDefectIntake(args, {
    bridge, token, now: options.now, repo: options.repo, dedupeWindowDays: options.dedupeWindowDays,
  });
  return toMcpToolResult(result);
}

function toMcpToolResult(result) {
  return {
    content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    ...(result && !result.ok && result.status !== 'not_checked' ? { isError: true } : {}),
  };
}

module.exports = {
  DEFAULT_DEFECT_REPO, DEFAULT_DEDUPE_WINDOW_DAYS, MAX_PAYLOAD_BYTES, DEFECT_INTAKE_TOOL_SPEC,
  detectSecretKind, validateDefectReport, defectFingerprint, fingerprintMarker,
  formatIssueTitle, formatIssueBody, formatRepeatComment, handleDefectIntake, toMcpToolResult,
  normalizeValidToken, resolveDefectToken, createMerjaxDefectBridge, dispatchDefectIntakeTool,
};

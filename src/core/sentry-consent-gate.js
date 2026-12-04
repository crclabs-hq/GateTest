'use strict';

/**
 * Fail-closed opt-in consent gate and static Sentry config auditor (GT-F.280, KI 225).
 * Session Replay and sendDefaultPii stay disabled until explicit, non-expired,
 * version-matched opt-in consent is recorded.
 */

const fs = require('fs');
const path = require('path');
const { tokenize } = require('./ts-tokens');

const DEFAULT_REQUIRED_VERSION = '1.0';
const DEFAULT_SESSION_RATE = 0.1;
const DEFAULT_ERROR_RATE = 1.0;
const MAX_FILE_BYTES = 512 * 1024;
const ALLOWED_EXTS = new Set(['.js', '.ts', '.mjs', '.cjs']);
const REPLAY_RATE_KEYS = new Set(['replaysSessionSampleRate', 'replaysOnErrorSampleRate']);
const CONSENT_GATE_IDENTIFIERS = Object.freeze(new Set([
  'evaluateTelemetryConsent', 'buildSentryReplayOptions', 'hasAnalyticsConsent',
  'hasConsent', 'getConsent', 'consentGranted', 'hasTelemetryConsent', 'hasReplayConsent',
]));

const parseTimestampMs = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim()) { const ms = Date.parse(v); return Number.isFinite(ms) ? ms : null; }
  return null;
};

const clampRate = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) ? (v <= 0 ? 0 : Math.min(1, v)) : fallback);

const makeDenied = (reason, consentVersion, requiredVersion, nowMs) => ({
  status: 'DENIED', replayEnabled: false, sendDefaultPii: false, reason,
  consentVersion: typeof consentVersion === 'string' ? consentVersion : null, requiredVersion, evaluatedAt: nowMs,
});

function evaluateTelemetryConsent(consentRecord, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const requiredVersion = typeof opts.requiredVersion === 'string' && opts.requiredVersion ? opts.requiredVersion : DEFAULT_REQUIRED_VERSION;
  const nowMs = parseTimestampMs(opts.nowMs) ?? Date.now();
  if (!consentRecord || typeof consentRecord !== 'object' || Array.isArray(consentRecord)) {
    return makeDenied('MISSING_OR_MALFORMED_CONSENT', null, requiredVersion, nowMs);
  }
  const version = typeof consentRecord.consentVersion === 'string' ? consentRecord.consentVersion : null;
  if (consentRecord.withdrawn === true || consentRecord.revoked === true || consentRecord.withdrawnAt != null) {
    return makeDenied('CONSENT_WITHDRAWN', version, requiredVersion, nowMs);
  }
  if (consentRecord.status !== undefined && consentRecord.status !== 'granted') return makeDenied('CONSENT_STATUS_DENIED', version, requiredVersion, nowMs);
  if (version !== requiredVersion) return makeDenied('CONSENT_VERSION_MISMATCH', version, requiredVersion, nowMs);
  if (consentRecord.expiresAt != null) {
    const expMs = parseTimestampMs(consentRecord.expiresAt);
    if (expMs === null) return makeDenied('MALFORMED_EXPIRY', version, requiredVersion, nowMs);
    if (expMs <= nowMs) return makeDenied('CONSENT_EXPIRED', version, requiredVersion, nowMs);
  } else if (opts.requireExpiry === true) return makeDenied('MISSING_EXPIRY', version, requiredVersion, nowMs);
  if (consentRecord.grantedAt != null) {
    const grantedMs = parseTimestampMs(consentRecord.grantedAt);
    if (grantedMs === null) return makeDenied('MALFORMED_TIMESTAMP', version, requiredVersion, nowMs);
    if (typeof opts.maxAgeMs === 'number' && Number.isFinite(opts.maxAgeMs) && nowMs - grantedMs > opts.maxAgeMs) {
      return makeDenied('CONSENT_EXPIRED', version, requiredVersion, nowMs);
    }
  }
  const replayEnabled = consentRecord.sessionReplay === true;
  const sendDefaultPii = opts.allowPiiOptIn === true && consentRecord.sendDefaultPii === true;
  if (!replayEnabled && !sendDefaultPii) return makeDenied('NO_EXPLICIT_OPT_IN', version, requiredVersion, nowMs);
  return { status: 'GRANTED', replayEnabled, sendDefaultPii, reason: 'EXPLICIT_OPT_IN', consentVersion: version, requiredVersion, evaluatedAt: nowMs };
}

function buildSentryReplayOptions(consentRecord, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const decision = evaluateTelemetryConsent(consentRecord, opts);
  const sessionRate = clampRate(opts.replaysSessionSampleRate, DEFAULT_SESSION_RATE);
  const errorRate = clampRate(opts.replaysOnErrorSampleRate, DEFAULT_ERROR_RATE);
  return {
    consentStatus: decision.status, replayEnabled: decision.replayEnabled,
    replaysSessionSampleRate: decision.replayEnabled ? sessionRate : 0,
    replaysOnErrorSampleRate: decision.replayEnabled ? errorRate : 0,
    sendDefaultPii: decision.sendDefaultPii, maskAllText: true, blockAllMedia: true, reason: decision.reason,
  };
}

function checkBalancedTokens(tokens) {
  const stack = [];
  const pairs = { '(': ')', '{': '}', '[': ']' };
  for (const tok of tokens) {
    if (tok.t !== 'p') continue;
    if (pairs[tok.v]) stack.push(pairs[tok.v]);
    else if ((tok.v === ')' || tok.v === '}' || tok.v === ']') && stack.pop() !== tok.v) return false;
  }
  return stack.length === 0;
}

function collectConsentVars(tokens) {
  const vars = new Set();
  for (let i = 0; i < tokens.length - 3; i += 1) {
    const kw = tokens[i];
    if (kw.t !== 'id' || (kw.v !== 'const' && kw.v !== 'let' && kw.v !== 'var')) continue;
    if (tokens[i + 1]?.t !== 'id' || tokens[i + 2]?.v !== '=') continue;
    for (let j = i + 3; j < tokens.length && j < i + 12 && tokens[j].v !== ';' && !tokens[j].nl; j += 1) {
      if (tokens[j].t === 'id' && CONSENT_GATE_IDENTIFIERS.has(tokens[j].v) && tokens[j + 1]?.v === '(') {
        vars.add(tokens[i + 1].v); break;
      }
    }
  }
  return vars;
}

function isConsentExpr(tokens, start, end, consentVars) {
  for (let i = start; i < end; i += 1) {
    const t = tokens[i];
    if (t.t === 'id' && ((CONSENT_GATE_IDENTIFIERS.has(t.v) && tokens[i + 1]?.v === '(') || consentVars.has(t.v))) return true;
  }
  return false;
}

function findMatchingClose(tokens, openIdx, openChar, closeChar) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    if (tokens[i].t === 'p' && tokens[i].v === openChar) depth += 1;
    else if (tokens[i].t === 'p' && tokens[i].v === closeChar && --depth === 0) return i;
  }
  return -1;
}

function computeGatedMask(tokens, consentVars) {
  const gated = new Array(tokens.length).fill(false);
  for (let i = 0; i < tokens.length - 2; i += 1) {
    if (tokens[i].t !== 'id' || tokens[i].v !== 'if' || tokens[i + 1].v !== '(') continue;
    const condEnd = findMatchingClose(tokens, i + 1, '(', ')');
    if (condEnd < 0 || !isConsentExpr(tokens, i + 2, condEnd, consentVars) || condEnd + 1 >= tokens.length) continue;
    const bodyStart = condEnd + 1;
    let bodyEnd = tokens[bodyStart].v === '{' ? findMatchingClose(tokens, bodyStart, '{', '}') : bodyStart;
    if (tokens[bodyStart].v !== '{') while (bodyEnd + 1 < tokens.length && tokens[bodyEnd].v !== ';' && !tokens[bodyEnd + 1].nl) bodyEnd += 1;
    if (bodyEnd < 0) bodyEnd = tokens.length - 1;
    for (let k = bodyStart; k <= bodyEnd; k += 1) gated[k] = true;
  }
  return gated;
}

function hasInlineConsentGuard(tokens, idx, consentVars) {
  let depth = 0;
  for (let j = idx - 1; j >= 0; j -= 1) {
    const v = tokens[j].v;
    if (v === ')' || v === ']' || v === '}') { depth += 1; continue; }
    if (v === '(' || v === '[' || v === '{') { if (depth > 0) { depth -= 1; continue; } if (v === '{') return false; continue; }
    if (depth === 0 && (v === ';' || v === ',')) return false;
    if (depth === 0 && (v === '&&' || v === '?')) {
      let start = j - 1;
      while (start > 0 && !';,{:'.includes(tokens[start].v)) start -= 1;
      return isConsentExpr(tokens, start, j, consentVars);
    }
  }
  return false;
}

function scanDepth(tokens, start, end, onZero) {
  let depth = 0;
  for (let i = start; i < end; i += 1) {
    const v = tokens[i].v;
    if (v === '(' || v === '{' || v === '[') depth += 1;
    else if (v === ')' || v === '}' || v === ']') { if (depth === 0 && onZero(v, i, true)) return i; depth -= 1; }
    else if (depth === 0 && onZero(v, i, false)) return i;
  }
  return -1;
}

function auditPropertyValue(tokens, start, end, key, isGated, consentVars, file, line, findings) {
  if (isGated) return;
  const isPii = key === 'sendDefaultPii';
  const hasUnsafe = (s, e) => tokens.slice(s, e).some((t) => (
    isPii ? (t.t === 'id' && t.v === 'true') : (t.t === 'num' && Number.isFinite(Number(t.v)) && Number(t.v) > 0)
  ));
  const qIdx = scanDepth(tokens, start, end, (v, _i, isClose) => !isClose && v === '?');
  const cIdx = qIdx >= 0 ? scanDepth(tokens, qIdx + 1, end, (v, _i, isClose) => !isClose && v === ':') : -1;
  if (qIdx >= 0 && cIdx > qIdx) {
    const condGated = isConsentExpr(tokens, start, qIdx, consentVars);
    const elseUnsafe = hasUnsafe(cIdx + 1, end);
    if ((!elseUnsafe && condGated) || (!hasUnsafe(qIdx + 1, cIdx) && !elseUnsafe)) return;
  } else if (!hasUnsafe(start, end)) {
    return;
  }
  findings.push({
    rule: isPii ? 'security:sentry-unconditional-send-default-pii' : 'security:sentry-unconditional-replay-sample-rate',
    severity: 'BLOCKED', file, line,
    message: isPii ? 'sendDefaultPii: true is enabled unconditionally outside a consent gate'
      : `${key} enables non-zero Session Replay unconditionally outside a consent gate`,
  });
}

function auditSentryConfigSource(filePath, sourceText) {
  const file = typeof filePath === 'string' && filePath ? filePath : '<memory>';
  if (typeof sourceText !== 'string') return { file, status: 'NOT CHECKED', reason: 'UNREADABLE_SOURCE', findings: [] };
  const { tokens } = tokenize(sourceText);
  if (!checkBalancedTokens(tokens)) return { file, status: 'NOT CHECKED', reason: 'PARSE_ERROR', findings: [] };
  const consentVars = collectConsentVars(tokens);
  const gated = computeGatedMask(tokens, consentVars);
  const findings = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.t === 'id' && tok.v === 'replayIntegration' && tokens[i + 1]?.v === '(') {
      if (!gated[i] && !hasInlineConsentGuard(tokens, i, consentVars)) {
        findings.push({ rule: 'security:sentry-unconditional-replay-integration', severity: 'BLOCKED', file, line: tok.line, message: 'replayIntegration() is invoked unconditionally outside a consent gate' });
      }
      continue;
    }
    if (tokens[i + 1]?.v !== ':') continue;
    const key = tok.t === 'id' ? tok.v : (tok.t === 'str' ? sourceText.slice(tok.s + 1, tok.e - 1) : '');
    if (key !== 'sendDefaultPii' && !REPLAY_RATE_KEYS.has(key)) continue;
    const endIdx = scanDepth(tokens, i + 2, tokens.length, (v, _idx, isClose) => isClose || v === ',' || v === ';');
    auditPropertyValue(tokens, i + 2, endIdx < 0 ? tokens.length : endIdx, key, gated[i], consentVars, file, tok.line, findings);
  }
  return { file, status: findings.length > 0 ? 'BLOCKED' : 'PASSED', reason: findings.length > 0 ? 'UNGATED_TELEMETRY_ENABLED' : 'COMPLIANT', findings };
}

function isSentryConfigName(name) {
  return ALLOWED_EXTS.has(path.extname(name)) && (name.startsWith('instrumentation') || (name.startsWith('sentry.') && name.includes('.config.')));
}

function auditRepoSentryConfigs(repoRoot) {
  const root = path.resolve(typeof repoRoot === 'string' && repoRoot ? repoRoot : '.');
  const websiteDir = path.join(root, 'website');
  const names = fs.existsSync(websiteDir) ? fs.readdirSync(websiteDir).filter(isSentryConfigName).sort() : [];
  if (names.length === 0) {
    return { status: 'NOT CHECKED', reason: 'NO_SENTRY_CONFIG_FILES', repoRoot: root, checkedFiles: 0, unparsedFiles: 0, blockingTotal: 0, files: [], findings: [] };
  }
  const files = [];
  const findings = [];
  let unparsedFiles = 0;
  for (const name of names) {
    const abs = path.join(websiteDir, name);
    const rel = path.join('website', name);
    let st = null;
    try { st = fs.lstatSync(abs); } catch { st = null; }
    if (!st || !st.isFile() || st.isSymbolicLink() || st.size > MAX_FILE_BYTES) {
      unparsedFiles += 1;
      files.push({ file: rel, status: 'NOT CHECKED', reason: 'UNSAFE_OR_UNREADABLE_FILE', findings: [] });
      continue;
    }
    const res = auditSentryConfigSource(rel, fs.readFileSync(abs, 'utf8'));
    if (res.status === 'NOT CHECKED') unparsedFiles += 1;
    files.push(res);
    findings.push(...res.findings);
  }
  const status = findings.length > 0 ? 'BLOCKED' : (unparsedFiles > 0 ? 'NOT CHECKED' : 'PASSED');
  const reason = status === 'BLOCKED' ? 'UNGATED_TELEMETRY_ENABLED' : (status === 'NOT CHECKED' ? 'UNPARSED_CONFIG_FILES' : 'ALL_CONFIGS_COMPLIANT');
  return { status, reason, repoRoot: root, checkedFiles: files.length - unparsedFiles, unparsedFiles, blockingTotal: findings.length, files, findings };
}

module.exports = {
  DEFAULT_REQUIRED_VERSION, CONSENT_GATE_IDENTIFIERS, evaluateTelemetryConsent,
  buildSentryReplayOptions, auditSentryConfigSource, auditRepoSentryConfigs,
};

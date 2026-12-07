'use strict';
/**
 * Structured secret-detection adapters wiring GT-S.1 (AI-agent config/transcript
 * JSON/JSONL inspector) and GT-S.2 (provider key-shape + Shannon-entropy
 * classifier) into `src/modules/secrets.js`.
 *
 * Pure structural / character-class scanning (zero regular expressions).
 */

const {
  classifyAgentCredentialFile,
  inspectAgentJsonForInlineCredentials,
} = require('../core/agent-file-secrets');
const {
  PROVIDER_KEY_SPECS,
  classifyProviderKeyToken,
  scanTokensForProviderKeys,
} = require('../core/provider-key-shapes');

const PROVIDER_PREFIXES = Object.freeze(PROVIDER_KEY_SPECS.map((s) => s.prefix));
const MIN_PROVIDER_TOKEN_LEN = Math.min(...PROVIDER_KEY_SPECS.map((s) => s.minTotalLen));

const PROVIDER_LABELS = Object.freeze({
  anthropic: 'Anthropic API Key',
  'gitlab-pat': 'GitLab PAT',
  'npm-token': 'npm Access Token',
  'github-app': 'GitHub App Token',
  'stripe-restricted': 'Stripe Restricted Live Key',
  'google-api': 'Google API Key',
  'slack-token': 'Slack Token',
});

function isTokenCharCode(c) {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45;
}

function hasAnyProviderPrefix(text) {
  for (let i = 0; i < PROVIDER_PREFIXES.length; i += 1) {
    if (text.indexOf(PROVIDER_PREFIXES[i]) !== -1) return true;
  }
  return false;
}

/**
 * Extract contiguous `[A-Za-z0-9_-]` spans long enough to match any provider spec.
 * @param {string} text
 * @returns {Array<{token: string, start: number, end: number}>}
 */
function extractKeyTokens(text) {
  if (typeof text !== 'string' || text.length < MIN_PROVIDER_TOKEN_LEN || !hasAnyProviderPrefix(text)) {
    return [];
  }
  const out = [];
  let start = -1;
  for (let i = 0; i <= text.length; i += 1) {
    const ok = i < text.length && isTokenCharCode(text.charCodeAt(i));
    if (ok) {
      if (start === -1) start = i;
    } else if (start !== -1) {
      if (i - start >= MIN_PROVIDER_TOKEN_LEN) {
        out.push({ token: text.slice(start, i), start, end: i });
      }
      start = -1;
    }
  }
  return out;
}

function providerLabel(providerId) {
  return PROVIDER_LABELS[providerId] || providerId || 'Provider API Key';
}

/**
 * Redact any high-entropy provider key shape recognized by `provider-key-shapes.js`.
 * @param {string} text
 * @returns {string}
 */
function redactProviderKeys(text) {
  const spans = extractKeyTokens(text);
  if (spans.length === 0) return text;
  let out = '';
  let cursor = 0;
  let changed = false;
  for (let i = 0; i < spans.length; i += 1) {
    const s = spans[i];
    const cls = classifyProviderKeyToken(s.token);
    if (!cls.matched) continue;
    out += text.slice(cursor, s.start) + `[REDACTED ${providerLabel(cls.providerId)}]`;
    cursor = s.end;
    changed = true;
  }
  return changed ? out + text.slice(cursor) : text;
}

function isAgentCredentialPath(relUnix) {
  return classifyAgentCredentialFile(relUnix).scanAsCredentialFile;
}

function isAgentJsonPath(relUnix) {
  const lower = String(relUnix || '').toLowerCase();
  return lower.endsWith('.json') || lower.endsWith('.jsonl') || lower.endsWith('.ndjson');
}

function findJsonKeyLine(lines, key, foundLines) {
  if (!key) return 1;
  const needle = `"${key}"`;
  let fallback = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].indexOf(needle) === -1) continue;
    if (!fallback) fallback = i + 1;
    if (!foundLines.has(i + 1) && lines[i].indexOf('${') === -1) return i + 1;
  }
  return fallback || 1;
}

/**
 * Run structured GT-S.2 provider key-shape scanning and GT-S.1 agent-file JSON/JSONL
 * credential inspection, deduplicating against already-found lines.
 *
 * @param {object} params
 * @param {string} params.content
 * @param {string} params.relUnix
 * @param {string[]} params.lines
 * @param {Array<string|null>} params.scanLines
 * @param {Set<number>} params.foundLines
 * @param {object} params.ctx
 * @returns {{ findings: object[], unparsedFiles: object[] }}
 */
function findStructuredSecrets({ content, relUnix, lines, scanLines, foundLines, ctx }) {
  const findings = [];
  const unparsedFiles = [];

  // GT-S.2: structural prefix + charset + Shannon-entropy provider key classifier.
  for (let i = 0; i < scanLines.length; i += 1) {
    const scanLine = scanLines[i];
    if (!scanLine || foundLines.has(i + 1)) continue;
    const spans = extractKeyTokens(scanLine);
    if (spans.length === 0) continue;
    const scan = scanTokensForProviderKeys(spans.map((s) => s.token));
    if (scan.findings.length === 0) continue;
    const rawLine = lines[i] || '';
    for (const hit of scan.findings) {
      const tok = spans[hit.index].token;
      const col = rawLine.indexOf(tok);
      if (ctx.isRegexLiteral && ctx.isRegexLiteral(i, col)) continue;
      if (ctx.documentedExamplesIn && ctx.documentedExamplesIn(tok).length > 0) continue;
      const label = providerLabel(hit.providerId);
      foundLines.add(i + 1);
      findings.push({
        type: label,
        line: i + 1,
        preview: ctx.safePreview(rawLine, tok, label),
        shape: hit.redactedPreview,
        live: true,
        liveCredential: Boolean(ctx.isLiveCredential && ctx.isLiveCredential(label, tok, i)),
      });
      break;
    }
  }

  // GT-S.1: structured JSON/JSONL inspection for AI-agent config & transcript files.
  const agentClass = classifyAgentCredentialFile(relUnix);
  if (agentClass.scanAsCredentialFile && isAgentJsonPath(relUnix)) {
    const res = inspectAgentJsonForInlineCredentials(relUnix, content);
    for (const u of res.unparsedFiles) unparsedFiles.push(u);
    for (const hit of res.findings) {
      const lineNum = typeof hit.line === 'number' && hit.line > 0 ? hit.line : findJsonKeyLine(lines, hit.key, foundLines);
      if (foundLines.has(lineNum)) continue;
      if (ctx.isLineSuppressed && ctx.isLineSuppressed(lineNum)) continue;
      const rawLine = lines[lineNum - 1] || '';
      if (ctx.documentedExamplesIn && ctx.documentedExamplesIn(rawLine).length > 0) continue;
      foundLines.add(lineNum);
      findings.push({
        type: `Agent File Credential (${hit.context})`,
        line: lineNum,
        preview: hit.preview,
        shape: hit.preview,
        live: false,
        liveCredential: false,
      });
    }
  }

  return { findings, unparsedFiles };
}

function buildSecretCheckPayload(found, { relPath, isTest, isProse }) {
  const live = found.some((f) => f.live);
  const details = found.map(({ live: _live, liveCredential: _lc, shape: _shape, ...f }) => f);
  const liveCredential = !isTest && found.some((f) => f.liveCredential);
  const evidence = found.slice(0, 5)
    .map((f) => `${f.type} at line ${f.line}: ${f.shape}`)
    .join('; ') + (found.length > 5 ? `; and ${found.length - 5} more` : '');
  let severity = 'error';
  let message = `${found.length} potential secret(s) found (${[...new Set(found.map((f) => f.type))].slice(0, 4).join(', ')})`;
  let suggestion = 'Move secrets to environment variables and add file to .gitignore';
  if (isTest && !live) {
    severity = 'info';
    message = `${found.length} credential-shaped fixture(s) in a test file — on record, not a leak`;
    suggestion = 'Nothing to change unless one of these is a real credential — then it does not belong in a test either: read it from an env var.';
  } else if (isTest) {
    severity = 'warning';
  } else if (isProse && !live) {
    severity = 'info';
    message = `${found.length} credential-shaped example(s) in documentation — on record, not a leak`;
    suggestion = 'Nothing to change unless one of these is a real credential — then rotate it and replace it with a placeholder such as `<your-api-key>`.';
  }
  return {
    severity, file: relPath, line: found[0].line, message, evidence, details,
    ...(isProse && live ? { confidence: 1 } : {}),
    ...(liveCredential ? { liveCredential: true } : {}),
    suggestion,
  };
}

module.exports = {
  PROVIDER_LABELS,
  extractKeyTokens,
  redactProviderKeys,
  isAgentCredentialPath,
  findStructuredSecrets,
  buildSecretCheckPayload,
};

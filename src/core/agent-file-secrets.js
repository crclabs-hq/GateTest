'use strict';
/**
 * Structured classifier and JSON/JSONL inline-credential inspector for AI
 * coding-agent config and transcript files (GT-S.1).
 * Uses explicit path-segment matching and JSON.parse structural traversal
 * (never regex heuristics) with three-state honesty: PASSED / BLOCKED / NOT CHECKED.
 */

const MAX_WALK_DEPTH = 32;
const AUTH_SCHEMES = ['bearer ', 'basic ', 'token ', 'apikey ', 'api-key ', 'digest '];
const REF_PREFIXES = ['op://', 'vault://', 'aws-sm://', 'gcp-sm://', 'env:'];
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '::1']);
const URL_KEY_WORDS = new Set(['url', 'uri', 'dsn', 'connection']);
const CREDENTIAL_WORDS = new Set('authorization token tokens secret secrets password passwd pwd credential credentials bearer apikey cookie cookies'.split(' '));
const KEY_PAIR_WORDS = new Set('api access private signing client master encryption auth session webhook oauth service pat'.split(' '));
const NON_CREDENTIAL_WORDS = new Set('expires expiry expiration expired ttl count max min length len header headers name names type types ref refs path file policy scheme mode enabled required present valid status version input output cache prompt completion usage budget limit'.split(' '));
const EXACT_FILLER_VALUES = new Set([...('changeme change_me change-me change-me-in-production changethis replace_me replace-me example sample dummy fake mock test testing dev development local localhost tbd redacted masked unset empty n/a na none null undefined true false yes no on off auto default bearer basic oauth jwt secret password token apikey api_key api-key your_key_here your-key-here your_api_key your-api-key your_token_here your-token-here insert_here paste_here'.split(' ')), 'x'.repeat(3), 'x'.repeat(4)]);
const FILLER_SUBSTRINGS = 'your-api-key your_api_key your-token your_token your-secret your_secret your-password your_password your-key your_key change-me change_me changeme replace-me replace_me replace-this replace_this paste-your paste_your insert-your insert_your insert-here insert_here example- -example example_ _example dummy- -dummy dummy_ _dummy sample- -sample sample_ _sample fake- -fake fake_ _fake xxxx'.split(' ');
const KNOWN_CREDENTIAL_PREFIXES = [
  'sk-ant-', 'sk-proj-', 'sk_live_', 'sk_test_', 'rk_live_', 'rk_test_',
  'ghp_', 'gho_', 'ghs_', 'ghu_', 'ghr_', 'github_pat_', 'glpat-', 'npm_',
  'hf_', 'xoxb-', 'xoxp-', 'xoxa-', 'xoxr-', 'AKIA', 'AIza', 'whsec_', '-----BEGIN ',
];

function normalizeSegments(relPath) {
  if (typeof relPath !== 'string') return [];
  return relPath.trim().split('\\').join('/').split('/')
    .filter((s) => s.length > 0 && s !== '.').map((s) => s.toLowerCase());
}

/**
 * Structurally classify a repo-relative path as an AI-agent credential surface.
 * @param {string} relPath
 * @returns {{ isAgentFile: boolean, kind: 'agent_settings'|'mcp_config'|'agent_transcript'|null, scanAsCredentialFile: boolean }}
 */
function classifyAgentCredentialFile(relPath) {
  const segs = normalizeSegments(relPath);
  if (segs.length === 0) return { isAgentFile: false, kind: null, scanAsCredentialFile: false };
  const last = segs[segs.length - 1];
  const parent = segs.length >= 2 ? segs[segs.length - 2] : '';

  if ((parent === '.claude' && (last === 'settings.json' || last === 'settings.local.json'))
    || last === 'opencode.json' || (parent === '.codex' && last === 'config.toml')) {
    return { isAgentFile: true, kind: 'agent_settings', scanAsCredentialFile: true };
  }
  if (last === '.mcp.json' || (parent === '.cursor' && last === 'mcp.json')
    || (parent === '.windsurf' && last === 'mcp_config.json')) {
    return { isAgentFile: true, kind: 'mcp_config', scanAsCredentialFile: true };
  }
  if (last.endsWith('.jsonl') && last.length > 6) {
    if (last.startsWith('transcript')) {
      return { isAgentFile: true, kind: 'agent_transcript', scanAsCredentialFile: true };
    }
    for (let i = 0; i + 2 < segs.length; i += 1) {
      if (segs[i] === '.claude' && segs[i + 1] === 'projects') {
        return { isAgentFile: true, kind: 'agent_transcript', scanAsCredentialFile: true };
      }
    }
  }
  return { isAgentFile: false, kind: null, scanAsCredentialFile: false };
}

function splitKeyWords(key) {
  const text = String(key || '');
  const words = [];
  let cur = '';
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    const alnum = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
    if (!alnum) { if (cur) { words.push(cur.toLowerCase()); cur = ''; } continue; }
    const prev = i > 0 ? text.charCodeAt(i - 1) : 0;
    const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
    const isUp = c >= 65 && c <= 90;
    const prevLowNum = (prev >= 97 && prev <= 122) || (prev >= 48 && prev <= 57);
    const acronymEnd = (prev >= 65 && prev <= 90) && (next >= 97 && next <= 122);
    if (cur && isUp && (prevLowNum || acronymEnd)) { words.push(cur.toLowerCase()); cur = ''; }
    cur += text[i];
  }
  if (cur) words.push(cur.toLowerCase());
  return words;
}

function isCredentialKey(key) {
  const words = splitKeyWords(key);
  if (words.length === 0 || words.some((w) => NON_CREDENTIAL_WORDS.has(w))) return false;
  if (words[words.length - 1] === 'env' || (words.includes('env') && words.includes('var'))) return false;
  if (words.some((w) => CREDENTIAL_WORDS.has(w))) return true;
  if (words.includes('session') && words.includes('id')) return true;
  return words.includes('key') && words.some((w) => KEY_PAIR_WORDS.has(w));
}

function stripAuthScheme(raw) {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  for (const scheme of AUTH_SCHEMES) {
    if (lower.startsWith(scheme)) return { scheme: trimmed.slice(0, scheme.length), body: trimmed.slice(scheme.length).trim() };
  }
  return { scheme: '', body: trimmed };
}

function isEnvVarIdentifier(text) {
  if (!text) return false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (!((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || (i > 0 && c >= 48 && c <= 57))) return false;
  }
  return true;
}

function isFillerOrEmpty(raw) {
  const { body } = stripAuthScheme(raw);
  if (body.length === 0) return true;
  const lower = body.toLowerCase();
  if (EXACT_FILLER_VALUES.has(lower)) return true;
  if (body.includes('...') || body.includes('\u2026') || body.includes('***') || body.includes('\u2022\u2022\u2022')) return true;
  return FILLER_SUBSTRINGS.some((marker) => lower.includes(marker));
}

function isEnvRefOrTemplate(raw) {
  const { body } = stripAuthScheme(raw);
  if (!body) return true;
  if (body.startsWith('${') && body.endsWith('}')) {
    const inner = body.slice(2, -1).trim();
    const fbIdx = inner.indexOf(':-');
    if (fbIdx !== -1) {
      const fb = inner.slice(fbIdx + 2).trim();
      return fb.length === 0 || isFillerOrEmpty(fb);
    }
    return inner.length > 0 && !inner.includes(' ');
  }
  if (body.startsWith('$') && isEnvVarIdentifier(body.slice(1))) return true;
  if (body.startsWith('{{') && body.endsWith('}}')) return true;
  if (body.startsWith('<') && body.endsWith('>') && body.length <= 64) return true;
  return REF_PREFIXES.some((prefix) => body.toLowerCase().startsWith(prefix));
}

function hasKnownCredentialPrefix(raw) {
  const { body } = stripAuthScheme(raw);
  return body.length >= 16 && KNOWN_CREDENTIAL_PREFIXES.some((prefix) => body.startsWith(prefix));
}

function redactSecretPreview(raw) {
  const { scheme, body } = stripAuthScheme(raw);
  if (body.length <= 8) return `${scheme}[REDACTED]`;
  const head = body.length > 16 ? body.slice(0, 4) : body.slice(0, 2);
  return scheme + head + '...' + body.slice(-2) + ' [REDACTED len=' + body.length + ']';
}

function inspectUrlCredential(raw) {
  if (!raw.includes('://') || !raw.includes('@')) return null;
  let parsed;
  try { parsed = new URL(raw.trim()); } catch { return null; }
  if (!parsed.password) return null;
  let pass = parsed.password;
  try { pass = decodeURIComponent(pass); } catch { pass = parsed.password; }
  if (isEnvRefOrTemplate(pass) || isFillerOrEmpty(pass)) return null;
  if (LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()) && parsed.username === pass) return null;
  return `${parsed.protocol}//${parsed.username}:[REDACTED]@${parsed.host}${parsed.pathname}`;
}

function evaluateStringField(key, val, keyPath, state, ctx) {
  if (splitKeyWords(key).some((w) => URL_KEY_WORDS.has(w))) {
    const redactedUrl = inspectUrlCredential(val);
    if (redactedUrl) {
      state.findings.push({
        file: state.file, kind: state.kind, line: state.line, keyPath, key,
        context: 'url_credential', preview: redactedUrl, reason: `Inline credential embedded in URL field "${key}"`,
      });
    }
    return;
  }
  const knownVal = (ctx.inEnv || ctx.inHeaders) && hasKnownCredentialPrefix(val);
  if ((!isCredentialKey(key) && !knownVal) || isEnvRefOrTemplate(val) || isFillerOrEmpty(val)) return;
  const context = ctx.inMcp && ctx.inEnv ? 'mcp_env' : ctx.inEnv ? 'env' : ctx.inHeaders ? 'headers' : 'credential_field';
  state.findings.push({
    file: state.file, kind: state.kind, line: state.line, keyPath, key, context,
    preview: redactSecretPreview(val), reason: `Inline credential literal in "${keyPath}" (use an environment variable reference instead)`,
  });
}

function walkNode(node, state, ctx) {
  if (node === null || typeof node !== 'object') return;
  if (ctx.depth > MAX_WALK_DEPTH) {
    state.unparsedFiles.push({ file: state.file, line: state.line, reason: 'Exceeded maximum JSON nesting depth' });
    return;
  }
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) walkNode(node[i], state, { ...ctx, path: `${ctx.path}[${i}]`, depth: ctx.depth + 1 });
    return;
  }
  for (const [key, val] of Object.entries(node)) {
    const keyPath = ctx.path ? `${ctx.path}.${key}` : key;
    const keyLower = key.toLowerCase();
    if (typeof val === 'string') {
      evaluateStringField(key, val, keyPath, state, ctx);
    } else if (val !== null && typeof val === 'object') {
      walkNode(val, state, {
        path: keyPath, depth: ctx.depth + 1,
        inMcp: ctx.inMcp || keyLower === 'mcpservers' || keyLower === 'mcp_servers',
        inEnv: ctx.inEnv || keyLower === 'env',
        inHeaders: ctx.inHeaders || keyLower === 'headers',
      });
    }
  }
}

function parseAndWalk(raw, state, label) {
  try {
    walkNode(JSON.parse(raw), state, { path: '', depth: 0, inMcp: false, inEnv: false, inHeaders: false });
  } catch (err) {
    const entry = { file: state.file, reason: `Malformed ${label}: ${err.message}` };
    if (state.line !== null) entry.line = state.line;
    state.unparsedFiles.push(entry);
  }
}

/**
 * Parse and structurally inspect JSON or JSONL AI-agent files for inline credentials.
 * @param {string} relPath
 * @param {string} content
 * @returns {{ status: 'PASSED'|'BLOCKED'|'NOT CHECKED', findings: Array, unparsedFiles: Array }}
 */
function inspectAgentJsonForInlineCredentials(relPath, content) {
  const file = typeof relPath === 'string' && relPath.trim() ? relPath.trim().split('\\').join('/') : '<unknown>';
  const { kind } = classifyAgentCredentialFile(file);
  const findings = [];
  const unparsedFiles = [];
  if (typeof content !== 'string') {
    unparsedFiles.push({ file, reason: 'Content is not a string' });
    return { status: 'NOT CHECKED', findings, unparsedFiles };
  }
  const text = content.charCodeAt(0) === 0xFEFF ? content.slice(1) : content;
  const lower = file.toLowerCase();
  if (kind === 'agent_transcript' || lower.endsWith('.jsonl') || lower.endsWith('.ndjson')) {
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const rawLine = lines[i].trim();
      if (rawLine) parseAndWalk(rawLine, { file, kind, line: i + 1, findings, unparsedFiles }, `JSONL on line ${i + 1}`);
    }
  } else if (!text.trim()) {
    unparsedFiles.push({ file, reason: 'Empty JSON document' });
  } else {
    parseAndWalk(text.trim(), { file, kind, line: null, findings, unparsedFiles }, 'JSON');
  }
  const status = findings.length > 0 ? 'BLOCKED' : unparsedFiles.length > 0 ? 'NOT CHECKED' : 'PASSED';
  return { status, findings, unparsedFiles };
}

module.exports = { classifyAgentCredentialFile, inspectAgentJsonForInlineCredentials, redactSecretPreview };

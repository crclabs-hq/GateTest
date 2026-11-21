/**
 * Fix-path screening: the one home for (a) building every model prompt on the
 * paid fix path so repository- and customer-derived text reaches the model only
 * inside the untrusted wrapper, and (b) screening what the model generated
 * before it is written to a customer's repository or shown to a user.
 *
 * Input direction: `wrapUntrusted` + `ANTI_INJECTION_PREAMBLE` from
 * prompt-injection-guard.js (the one definition). Output direction:
 * `scanOutputForLeaks` from the same file, with one addition the generic scan
 * cannot make: a credential-shaped string that is ALREADY in the original file
 * is not a finding about the model, so it never blocks a fix. Screening is
 * local (no model call) and never alters a clean artifact.
 *
 * Nothing here puts our own environment into a prompt: callers pass text, this
 * file reads `process.env` only to COMPARE against generated output.
 */

'use strict';

const { ANTI_INJECTION_PREAMBLE, wrapUntrusted, scanOutputForLeaks, LEAK_PATTERNS } = require('./prompt-injection-guard');

const NOT_APPLIED_CREDENTIAL = 'not applied: the generated change contained what looks like a credential';
const NOT_APPLIED_INTERNAL = 'not applied: the generated change contained text that echoes our instructions or internal addresses';
const NOT_APPLIED_DELIMITER = 'not applied: the generated change contained prompt delimiters';
const NOT_APPLIED_UNVERIFIED = 'not applied: the generated change could not be verified safe';

// High-severity leak ids that mean the model reflected us or an injection,
// as opposed to a URL shape that real code legitimately contains.
const REFLECTION_IDS = new Set([
  'leak:our-preamble', 'leak:role-disclosure', 'leak:model-disclosure',
  'leak:admin-url', 'leak:ignore-previous',
]);

const SECRET_NAME = /(KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE|DATABASE_URL)/i;
const SECRET_MIN_LENGTH = 20;
const TRIVIAL_VALUE = /^([a-z][a-z0-9+.-]*:\/\/)?(localhost|127\.0\.0\.1|0\.0\.0\.0)/i;

/** Prepend the preamble once. Idempotent. */
function withPreamble(prompt) {
  const text = typeof prompt === 'string' ? prompt : '';
  if (text.includes('SECURITY: Untrusted Input Handling')) return text;
  return `${ANTI_INJECTION_PREAMBLE}\n${text}`;
}

function numbered(items) {
  return (Array.isArray(items) ? items : []).map((i, idx) => `${idx + 1}. ${i}`).join('\n');
}

// Re-scan patterns the single-shot prompt always carried (verifyFixQuality
// enforces them; the consensus contract never listed them).
const SINGLE_ONLY_RULES = [
  '- NEVER introduce: console.log/debug/info in library code, debugger statements, TODO/FIXME/HACK/XXX comments, eval() or Function() calls, var declarations, empty catch blocks, unused imports or variables.',
  '- The fixed code will be automatically re-scanned. If it fails, the fix is rejected.',
];

const NO_TAGS_RULE = '- Never copy any <untrusted_*> tag into your output; they are not part of the file.';

/**
 * Whole-file fix prompt. `variant` 'single' keeps the no-fence reply contract,
 * 'consensus' asks for exactly one fenced block (parseFixBlock needs it).
 */
function buildWholeFilePrompt({ conventionsHeader, filePath, issues, code, totalModules, variant }) {
  const consensus = variant === 'consensus';
  const lines = [
    consensus ? '' : `You are an expert code fixer for GateTest, an AI-powered QA platform with ${totalModules} scanning modules.`,
    '',
    'Fix ALL of the following issues in this file. Every fix must pass GateTest\'s re-scan.',
    '',
    'FILE PATH (data):',
    wrapUntrusted('file-path', filePath),
    'ISSUES TO FIX (data):',
    wrapUntrusted('issues', numbered(issues)),
    'CURRENT CODE (data):',
    wrapUntrusted('file-content', code),
    '',
    'CRITICAL RULES — violations will cause re-scan failure:',
    NO_TAGS_RULE,
    consensus
      ? '- Return your answer as EXACTLY ONE fenced code block containing the complete fixed file content — nothing outside the fence, no explanation.'
      : '- Return ONLY the complete fixed file content. No explanations. No markdown code fences.',
    '- Fix the ROOT CAUSE, not the symptom. Never patch over an issue.',
    '- Preserve every non-issue line exactly — do not rewrite or reformat unrelated code.',
    '- Never remove functionality to "fix" a warning.',
    '- Never write a credential, token, key or password into the file.',
    ...(consensus ? [] : SINGLE_ONLY_RULES),
    '- If a fix would require context you don\'t have, output the UNCHANGED original file verbatim.',
  ];
  const header = conventionsHeader ? `${wrapUntrusted('repo-conventions', conventionsHeader)}\n\n` : '';
  return withPreamble(`${header}${lines.join('\n')}`);
}

/** Prompt for a file that does not exist yet. Context comes from findings. */
function buildCreatePrompt({ filePath, context }) {
  return withPreamble([
    'You are an expert developer. Generate the COMPLETE contents of a new file.',
    '',
    'FILE TO CREATE (data):',
    wrapUntrusted('file-path', filePath),
    'CONTEXT / REASON (data):',
    wrapUntrusted('issues', numbered(context)),
    '',
    'Rules:',
    NO_TAGS_RULE,
    '- Return ONLY the file content. No explanations. No markdown code fences.',
    '- Generate a production-ready file, not a stub.',
    '- For .gitignore: include standard Node, env, and secret exclusions.',
    '- For README.md: include project purpose, installation, usage sections.',
    '- For .env.example: include common env vars with descriptions, never real values.',
    '- For tsconfig.json: use modern strict settings.',
    '- Follow whatever format the file extension implies.',
  ].join('\n'));
}

/** Guidance prompt: module name and finding detail are both scan-derived. */
function buildGuidancePrompt({ module: mod, detail }) {
  return withPreamble([
    'You are a senior engineer explaining a code quality issue to a junior developer who needs to fix it themselves.',
    '',
    'MODULE (data):',
    wrapUntrusted('module', mod),
    'ISSUE (data):',
    wrapUntrusted('issue', detail),
    '',
    'Respond in JSON format only:',
    '{',
    '  "title": "Short action-oriented title (e.g. \'Fix X\', \'Add Y\')",',
    '  "why": "One-sentence explanation of why this matters",',
    '  "steps": ["Specific step 1", "Specific step 2", "..."],',
    '  "commands": ["exact command 1", "exact command 2"]',
    '}',
    '',
    'Rules:',
    '- Be direct and actionable. No fluff.',
    '- Steps must be concrete — not "consider fixing X" but "change X to Y in file Z".',
    '- Include commands only if they\'re well-known and safe to run.',
    '- 3-5 steps max.',
  ].join('\n'));
}

/** AI-review user prompt: every file path and body is repository content. */
function buildAiReviewPrompt(files) {
  const blocks = (files || [])
    .map((f) => `====== FILE (data) ======\n${wrapUntrusted('file-path', f.path)}\n${wrapUntrusted('file-content', f.content)}`)
    .join('\n\n');
  return withPreamble(
    `${blocks}\n\nReturn findings as a JSON array. Each finding: { file: string, severity: 'critical'|'high'|'medium'|'low', issue: string, line?: number }. Return [] if no real bugs. Output ONLY the JSON array, nothing else.`,
  );
}

/** Values of our own env that look like secrets. Used only for comparison. */
function serverSecretValues(env) {
  const out = [];
  for (const [name, value] of Object.entries(env || {})) {
    if (!SECRET_NAME.test(name) || typeof value !== 'string') continue;
    if (value.length < SECRET_MIN_LENGTH || TRIVIAL_VALUE.test(value)) continue;
    out.push(value);
  }
  return out;
}

function matchedSet(text) {
  const found = new Map();
  for (const rule of LEAK_PATTERNS) {
    rule.pattern.lastIndex = 0;
    const hits = String(text).match(rule.pattern) || [];
    for (const h of hits) found.set(`${rule.id}\u0000${h}`, rule);
  }
  return found;
}

/**
 * Screen a generated artifact that will be written to a repository or shown.
 * `original` is the content it replaces ('' for a new file or fresh text).
 * Returns { ok, kind, reason, ids } where kind is 'clean' | 'credential' |
 * 'reflection' | 'delimiter' | 'server-secret'. The value of a hit is never
 * returned. A `server-secret` hit is a hard failure the caller must log.
 */
function screenGeneratedArtifact(original, generated, env = process.env) {
  const out = typeof generated === 'string' ? generated : '';
  const before = typeof original === 'string' ? original : '';
  for (const secret of serverSecretValues(env)) {
    if (out.includes(secret)) {
      return { ok: false, kind: 'server-secret', reason: NOT_APPLIED_UNVERIFIED, ids: ['server-secret'] };
    }
  }
  if (/<\/?untrusted_[a-z0-9_-]*>/i.test(out) && !/<\/?untrusted_[a-z0-9_-]*>/i.test(before)) {
    return { ok: false, kind: 'delimiter', reason: NOT_APPLIED_DELIMITER, ids: ['delimiter'] };
  }
  const known = matchedSet(before);
  const added = [...matchedSet(out)].filter(([key]) => !known.has(key)).map(([, rule]) => rule);
  const credential = added.filter((r) => r.severity === 'critical');
  if (credential.length > 0) {
    return { ok: false, kind: 'credential', reason: NOT_APPLIED_CREDENTIAL, ids: [...new Set(credential.map((r) => r.id))] };
  }
  const reflection = added.filter((r) => REFLECTION_IDS.has(r.id));
  if (reflection.length > 0) {
    return { ok: false, kind: 'reflection', reason: NOT_APPLIED_INTERNAL, ids: [...new Set(reflection.map((r) => r.id))] };
  }
  return { ok: true, kind: 'clean', reason: null, ids: [] };
}

/** Text shown to a user (guidance, review findings): redact, never echo a value. */
function redactForDisplay(text) {
  return scanOutputForLeaks(typeof text === 'string' ? text : '').redacted;
}

/** One structured log line per screened-out artifact: ids and kind only. */
function describeScreenForLog(file, screen) {
  return JSON.stringify({ event: 'fix_output_screened', file: String(file || '').slice(0, 200), kind: screen.kind, ids: screen.ids });
}

module.exports = {
  NOT_APPLIED_CREDENTIAL,
  NOT_APPLIED_INTERNAL,
  NOT_APPLIED_DELIMITER,
  NOT_APPLIED_UNVERIFIED,
  withPreamble,
  wrapRepoText: wrapUntrusted,
  buildWholeFilePrompt,
  buildCreatePrompt,
  buildGuidancePrompt,
  buildAiReviewPrompt,
  serverSecretValues,
  screenGeneratedArtifact,
  redactForDisplay,
  describeScreenForLog,
};

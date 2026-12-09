/**
 * Fix-path screening: the one home for (a) building every model prompt on the
 * paid fix path so repository- and customer-derived text reaches the model only
 * inside the untrusted wrapper, and (b) screening what the model generated
 * before it is written to a customer's repository or shown to a user.
 *
 * Input direction: `wrapUntrusted` + `ANTI_INJECTION_PREAMBLE` from
 * prompt-injection-guard.js (the one definition). Every repository-derived
 * field (path, issue text, content, conventions header, release context) goes
 * inside a wrapper, and paths lose control characters and newlines first.
 *
 * Output direction: a fixed list of credential FORMATS (credential-formats.js:
 * the engine's own vendor-shaped secrets table, imported, plus the formats it
 * does not carry yet, all matched in linear time) and a comparison with our own
 * secret-named environment values (raw, URL-encoded and JSON-escaped). Anything
 * already present in the original file is kept: a fix is not refused because
 * the file already held a credential, or one of our values (a public URL of
 * our own site is never compared). Placeholders pass only in a recognised form
 * (see credential-formats.js).
 *
 * Public wording (use it verbatim on every page): "Repository content is placed
 * in prompts inside delimited untrusted blocks with instructions to treat it as
 * data, and generated fixes are checked for credential-shaped strings and our
 * own secret-named configuration values before they are committed. The check
 * covers a fixed list of credential formats, not every way a secret could be
 * disguised; it does not detect split or encoded secrets, or code that reads
 * the environment and sends it elsewhere. A credential already present in your
 * file is left as it is."
 *
 * LIMITS, stated so no page claims more: the screen checks a fixed list of
 * credential formats and our own values. It does NOT detect a disguised secret
 * (split, concatenated, encoded, reversed), nor code that reads the
 * environment and sends it somewhere. It is a net for the common accident and
 * the plain injection, not a proof that an artifact is safe. The chat-output
 * leak patterns (instruction echoes, model names, admin links) are not used
 * here: they refuse legitimate code comments and links.
 *
 * Every refusal shows the customer ONE message; which check fired is in the
 * server log only (ids, never a value). Screening is local (no model call) and
 * never alters an accepted artifact.
 *
 * Follow-up: the formats in credential-formats.js belong in src/modules/secrets.js's table
 * (the single home, with a corpus run); this file then imports them all.
 */

'use strict';

const { ANTI_INJECTION_PREAMBLE, wrapUntrusted, wrapUntrustedRoundTrip } = require('./prompt-injection-guard');
const { scanCredentials } = require('./credential-formats');
const { siteUrl } = require('./site-url');
const { redactText, redactForLog } = require('../../../src/core/redact');

// One customer-facing sentence for every refusal. The oracle rule: a customer
// must not learn WHICH check fired (our own values vs a credential format vs a
// delimiter), so the wording never varies.
const NOT_APPLIED = 'not applied: the generated change contained what looks like a credential';
const NOT_APPLIED_CREDENTIAL = NOT_APPLIED;

const SECRET_NAME = /(KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE|DATABASE_URL)/i;
const PUBLIC_NAME = /^NEXT_PUBLIC_/;
const SECRET_MIN_LENGTH = 16;
const TRIVIAL_VALUE = /^([a-z][a-z0-9+.-]*:\/\/)?(localhost|127\.0\.0\.1|0\.0\.0\.0)/i;
const SCREEN_BUDGET_MS = 1500;
const MAX_SCREEN_CHARS = 2000000;

/** Prepend the preamble once. Idempotent. */
function withPreamble(prompt) {
  const text = typeof prompt === 'string' ? prompt : '';
  if (text.includes('SECURITY: Untrusted Input Handling')) return text;
  return `${ANTI_INJECTION_PREAMBLE}\n${text}`;
}

/** Paths are data: no control characters or newlines (defence in depth; the wrapper still applies). */
function safePath(p) {
  return String(p == null ? '' : p).replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').slice(0, 500);
}

function numbered(items) {
  return (Array.isArray(items) ? items : []).map((i, idx) => `${idx + 1}. ${i}`).join('\n');
}

// Re-scan patterns the single-shot prompt always carried (verifyFixQuality
// enforces them; the consensus contract never listed them).
const UNFINISHED_MARKERS = ['TODO', 'FIXME', 'HACK', 'XXX'].join('/');
const SINGLE_ONLY_RULES = [
  `- NEVER introduce: console.log/debug/info in library code, debugger statements, ${UNFINISHED_MARKERS} comments, eval() or Function() calls, var declarations, empty catch blocks, unused imports or variables.`,
  '- The fixed code will be automatically re-scanned. If it fails, the fix is rejected.',
];

const NO_TAGS_RULE = '- Never copy any <untrusted_*> tag into your output; they are not part of the file.';

/**
 * Whole-file fix prompt. `variant` 'single' keeps the no-fence reply contract,
 * 'consensus' asks for exactly one fenced block (parseFixBlock needs it).
 */
function prepareWholeFile({ conventionsHeader, filePath, issues, code, totalModules, variant }) {
  const consensus = variant === 'consensus';
  // The file is handed back by the model: neutralised spans are placeholders it can echo and restore() undoes.
  const fileBlock = wrapUntrustedRoundTrip('file-content', code);
  const lines = [
    consensus ? '' : `You are an expert code fixer for GateTest, an AI-powered QA platform with ${totalModules} scanning modules.`,
    '',
    'Fix ALL of the following issues in this file. Every fix must pass GateTest\'s re-scan.',
    '',
    'FILE PATH (data):',
    wrapUntrusted('file-path', safePath(filePath)),
    'ISSUES TO FIX (data):',
    wrapUntrusted('issues', numbered(issues)),
    'CURRENT CODE (data):',
    fileBlock.text,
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
  return { prompt: withPreamble(`${header}${lines.join('\n')}`), restore: fileBlock.restore };
}

function buildWholeFilePrompt(args) {
  return prepareWholeFile(args).prompt;
}

// What a fix returns when the model dropped, duplicated, altered or invented a
// placeholder: the output screen refuses it (never written), same sentence.
const ROUND_TRIP_FAILED = '[REDACTED_DELIMITER] the model did not return the file intact';

/** Restore the placeholders in a model reply; fail closed to ROUND_TRIP_FAILED. */
function restoreOrFail(restore, output) {
  const r = restore(output);
  return r.ok ? r.text : ROUND_TRIP_FAILED;
}

/** Prompt for a file that does not exist yet. Context comes from findings. */
function buildCreatePrompt({ filePath, context }) {
  return withPreamble([
    'You are an expert developer. Generate the COMPLETE contents of a new file.',
    '',
    'FILE TO CREATE (data):',
    wrapUntrusted('file-path', safePath(filePath)),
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
    .map((file) => ({ path: safePath(file.path), content: file.content }))
    .map((f) => `====== FILE (data) ======\n${wrapUntrusted("file-path", f.path)}\n${wrapUntrusted("file-content", f.content)}`)
    .join('\n\n');
  return withPreamble(
    `${blocks}\n\nReturn findings as a JSON array. Each finding: { file: string, severity: 'critical'|'high'|'medium'|'low', issue: string, line?: number }. Return [] if no real bugs. Output ONLY the JSON array, nothing else.`,
  );
}

/** Values of our own env that look like secrets. Used only for comparison. */
function serverSecretValues(env) {
  const out = [];
  for (const [name, value] of Object.entries(env || {})) {
    if (!SECRET_NAME.test(name) || PUBLIC_NAME.test(name) || typeof value !== 'string') continue;
    if (value.length < SECRET_MIN_LENGTH || TRIVIAL_VALUE.test(value)) continue;
    out.push(value);
  }
  return out;
}

/** Raw, URL-encoded and JSON-escaped spellings of a value (the forms a model may emit). */
function spellings(value) {
  return [...new Set([value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)])];
}

function occurrences(text, needle) {
  let n = 0;
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) n += 1;
  return n;
}

/**
 * A plain public URL of our own site is not a secret whatever the variable is
 * called: own origin, no userinfo, no query, no fragment, and no path segment
 * shaped like a credential (20+ token characters mixing letters and digits). Anything else is compared.
 */
function isOwnSiteUrl(value) {
  try {
    const site = new URL(siteUrl());
    const url = new URL(value);
    if (url.origin !== site.origin || url.username || url.password || url.search || url.hash) return false;
    return url.pathname.split('/').every((seg) => !(/^[A-Za-z0-9_-]{20,}$/.test(seg) && /[A-Za-z]/.test(seg) && /\d/.test(seg)));
  } catch {
    return false;
  }
}

/** True when `out` holds MORE copies of one of our env values than `before` did. */
function introducesServerValue(before, out, env) {
  let hit = false;
  for (const value of serverSecretValues(env)) {
    if (isOwnSiteUrl(value)) continue;
    for (const form of spellings(value)) {
      if (occurrences(out, form) > occurrences(before, form)) hit = true;
    }
  }
  return hit;
}

const DELIMITER = /<\/?untrusted_[a-z0-9_-]*>/i;
const MARKER = '[REDACTED_DELIMITER]';
const PLACEHOLDER = '\u27e6gt:';
const OUR_PREAMBLE = 'SECURITY: Untrusted Input Handling';

function refused(kind, ids) {
  return { ok: false, kind, reason: NOT_APPLIED, ids };
}

/**
 * Screen a generated artifact that will be written to a repository or shown.
 * `original` is the content it replaces ('' for a new file or fresh text).
 * Returns { ok, kind, reason, ids }: `reason` is the ONE customer message;
 * `kind` and `ids` are for the server log. A credential or one of our values
 * that was already in the original and is not added to is kept (a fix must not
 * refuse every file with a pre-existing finding). Every check runs on every
 * call. If the screen cannot finish inside its budget, or the artifact is too
 * large to screen, the fix is NOT applied: it never fails open.
 */
function screenGeneratedArtifact(original, generated, env = process.env) {
  const out = typeof generated === 'string' ? generated : '';
  const before = typeof original === 'string' ? original : '';
  if (out.length > MAX_SCREEN_CHARS || before.length > MAX_SCREEN_CHARS) return refused('too-large', ['too-large']);
  const deadline = Date.now() + SCREEN_BUDGET_MS;
  const serverHit = introducesServerValue(before, out, env);
  const old = scanCredentials(before, { deadline });
  const now = scanCredentials(out, { deadline });
  if (old.timedOut || now.timedOut) return refused('timeout', ['timeout']);
  const known = new Set(old.found.map((f) => `${f.id}\u0000${f.match}`));
  const added = now.found.filter((f) => !known.has(`${f.id}\u0000${f.match}`)).map((f) => f.id);
  const delimiter = (DELIMITER.test(out) && !DELIMITER.test(before))
    || (out.includes(OUR_PREAMBLE) && !before.includes(OUR_PREAMBLE))
    || (out.includes(MARKER) && !before.includes(MARKER))
    || (out.includes(PLACEHOLDER) && !before.includes(PLACEHOLDER));
  if (serverHit) return refused('server-secret', ['server-secret']);
  if (added.length > 0) return refused('credential', [...new Set(added)]);
  if (delimiter) return refused('delimiter', ['delimiter']);
  return { ok: true, kind: 'clean', reason: null, ids: [] };
}

/** An error the callers can tell from a transport failure. */
function screenError(reason) {
  const err = new Error(reason || NOT_APPLIED);
  err.name = 'OUTPUT_SCREENED';
  return err;
}

/** Text shown to a user (guidance, review findings): redact, never echo a value. */
function redactForDisplay(text) {
  let out = typeof text === 'string' ? text : '';
  if (!out) return '';
  out = redactText(out);
  for (const f of scanCredentials(out, { deadline: Date.now() + SCREEN_BUDGET_MS }).found) out = out.split(f.match).join('[REDACTED]');
  return out;
}

/** One structured log line per screened-out artifact: ids and kind only. */
function describeScreenForLog(file, screen) {
  const safeFile = safePath(redactForLog(file == null ? '' : String(file), 200)).slice(0, 200);
  return JSON.stringify({ event: 'fix_output_screened', file: safeFile, kind: screen && screen.kind, ids: screen && screen.ids });
}

module.exports = {
  NOT_APPLIED,
  NOT_APPLIED_CREDENTIAL,
  safePath,
  screenError,
  withPreamble,
  wrapRepoText: wrapUntrusted,
  prepareWholeFile,
  buildWholeFilePrompt,
  restoreOrFail,
  ROUND_TRIP_FAILED,
  wrapRoundTrip: wrapUntrustedRoundTrip,
  buildCreatePrompt,
  buildGuidancePrompt,
  buildAiReviewPrompt,
  serverSecretValues,
  screenGeneratedArtifact,
  redactForDisplay,
  describeScreenForLog,
};

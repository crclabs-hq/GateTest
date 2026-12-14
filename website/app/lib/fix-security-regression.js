/**
 * Paid-fix security-regression screen: a model-generated fix must not leave a
 * file less safe than it found it. fix-path-screening.js refuses credentials;
 * this file refuses the other regressions a model fix can carry:
 *
 *   1. an injection or other security finding the original file did not have:
 *      the ENGINE's own modules run on the original and on the fixed file for
 *      JS/TS (security, crossFileTaint, ssrf, authBypass), Python (python,
 *      authBypass), Ruby (ruby), Shell/Bash (shell, bashSafety), PHP (php),
 *      Go (go), Rust (rust), and Java (java) via fix-security-languages.js;
 *      a finding is new when its rule identity (src/core/rule-identity.js)
 *      occurs more often in the fixed file than in the original;
 *   2. (JS/TS) an auth guard removed or neutered: imported from `src/modules/auth-bypass`
 *      (`src/core/auth-guard-replacement.js`, AST-backed over the engine's auth
 *      vocabulary — applied middleware, deny helpers, unreachable guards, and
 *      single-/multi-line dead-condition guards);
 *   3. (JS/TS) string timers and dynamic constructor alias chains with request
 *      data (imported from `src/modules/security` / `src/core/js-security-guards.js`),
 *      or environment data (imported from `src/core/env-exfil.js`) sent to a
 *      host the original never named.
 *
 * Three states, never a silent pass: `clean`, `refused`, `not_checked` (the
 * engine could not run, emitted a not-checked record, or the file is an
 * unscreened source-code language: the caller withholds the fix and says so).
 * Non-code documentation/data files (README.md, .txt, .json, .csv, .svg, etc.)
 * are `not_applicable`, which is not a security claim. The customer sentence
 * names modules by their public label, never an id.
 *
 * What it does NOT cover (stated so no page claims more): regressions the
 * wired engine modules do not detect, JS side heuristics on non-JS languages,
 * alias chains deeper than the bounded hop cap (8 hops) or crossing files, a
 * guard renamed rather than removed, deny helpers defined in another file, and
 * unscreened code extensions (withheld as `not_checked`).
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { TestResult } = require('../../../src/core/runner');
const { ruleIdentity } = require('../../../src/core/rule-identity');
const { newEnvSend, shellEnvSend } = require('../../../src/core/env-exfil');
const { isCompilerGap } = require('../../../src/core/env-exfil-scan');
const { isStringTimerCompilerGap } = require('../../../src/core/string-timer-scan');
const { stringTimers, bareFunctionCtors } = require('../../../src/modules/security');
const { removedGuard } = require('../../../src/modules/auth-bypass');
const { moduleLabel } = require('./module-label');
const { classifyFixFile, modulesForPath } = require('./fix-security-languages');

const MAX_CHARS = 2000000;
const ENGINE_BUDGET_MS = 4000;

const NOT_APPLIED_SECURITY = 'not applied: the generated change would make this file less safe than it was';
const NOT_CHECKED_SECURITY = 'withheld: the safety check on the generated change could not run, so the change was not applied';

/** A repo-relative path that cannot leave the temp directory; preserves real extensions. */
function safeRelative(filePath, forceExt = '') {
  const parts = String(filePath || 'file.js').split(/[\\/]+/).filter((p) => p && p !== '.' && p !== '..');
  const rel = parts.join('/') || 'file.js';
  if (forceExt && !path.extname(rel)) return `${rel}${forceExt}`;
  const ext = path.extname(rel);
  return ext ? rel.slice(0, -ext.length) + ext.toLowerCase() : rel;
}

/** Run the language's engine modules over one file; returns counts, labels, and notChecked. */
async function engineFindings(relPath, content, modules) {
  const active = Array.isArray(modules) && modules.length ? modules : modulesForPath(relPath, content);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-fixscreen-'));
  try {
    const full = path.join(root, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    const counts = new Map();
    const labels = new Map();
    let notChecked = false;
    let compilerGap = false;
    for (const { id, Module } of active) {
      const result = new TestResult(id, { projectRoot: root });
      await new Module().run(result, { projectRoot: root });
      for (const c of result.checks) {
        if (isCompilerGap(c) || isStringTimerCompilerGap(c)) { compilerGap = true; continue; }
        if (c.notChecked || (!c.passed && /:not-checked(?::|$)/i.test(c.name || ''))) {
          notChecked = true;
          continue;
        }
        if (c.passed || (c.severity !== 'error' && c.severity !== 'warning')) continue;
        const key = `${id}|${ruleIdentity(c)}|${c.file || ''}`;
        counts.set(key, (counts.get(key) || 0) + 1);
        labels.set(key, id);
      }
    }
    return { counts, labels, notChecked, compilerGap };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function newEngineModules(before, after) {
  const ids = new Set();
  for (const [key, n] of after.counts) {
    if (n > (before.counts.get(key) || 0)) ids.add(after.labels.get(key));
  }
  return [...ids];
}

// ---- the screen ---------------------------------------------------------------------

function withBudget(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function refusal(modules, extra) {
  const named = [...new Set(modules.map(moduleLabel))];
  const reason = named.length ? `${NOT_APPLIED_SECURITY} (${named.join(', ')})` : NOT_APPLIED_SECURITY;
  return { ok: false, state: 'refused', reason, classes: extra };
}

/**
 * Screen one generated fix. `original` is the file as it was ('' for a new
 * file). Async because the engine modules are. `deps.engine` replaces the
 * engine runner (tests only). Returns
 * { ok, state: clean | refused | not_checked | not_applicable, reason, classes }.
 */
async function screenSecurityRegressions(original, generated, filePath, deps = {}) {
  const engine = typeof deps.engine === 'function' ? deps.engine : engineFindings;
  const before = typeof original === 'string' ? original : '';
  const after = typeof generated === 'string' ? generated : '';
  const profile = classifyFixFile(filePath, before, after);
  if (profile.kind === 'not_applicable') return { ok: true, state: 'not_applicable', reason: null, classes: [] };
  if (profile.kind === 'unsupported') {
    return { ok: false, state: 'not_checked', reason: NOT_CHECKED_SECURITY, classes: ['unsupported-language'] };
  }
  if (before.length > MAX_CHARS || after.length > MAX_CHARS) {
    return { ok: false, state: 'not_checked', reason: NOT_CHECKED_SECURITY, classes: ['too-large'] };
  }
  const classes = [];
  let modules = [];
  let afterNotChecked = false;
  try {
    const rel = safeRelative(filePath, profile.forceExt);
    const [b, a] = await withBudget(
      Promise.all([engine(rel, before, profile.modules), engine(rel, after, profile.modules)]),
      ENGINE_BUDGET_MS,
    );
    modules = newEngineModules(b, a);
    if (modules.length) classes.push('new-finding');
    // A file only the compiler can read: the screen's own text fallback (`newEnvSend`, below) covers it for JS/TS, so it is not withheld for that alone.
    afterNotChecked = Boolean(a && (a.notChecked || (a.compilerGap && !profile.jsHeuristics)));
  } catch {
    return { ok: false, state: 'not_checked', reason: NOT_CHECKED_SECURITY, classes: ['engine-unavailable'] };
  }
  try {
    if (profile.jsHeuristics) {
      if (removedGuard(before, after)) { classes.push('auth-guard-removed'); modules.push('authBypass'); }
      if (stringTimers(before) < stringTimers(after)) { classes.push('string-timer'); modules.push('security'); }
      if (bareFunctionCtors(before) < bareFunctionCtors(after)) { classes.push('function-ctor'); modules.push('security'); }
      if (newEnvSend(before, after)) { classes.push('env-send'); modules.push('security'); }
    }
    if (profile.language === 'shell' && shellEnvSend(after) && !shellEnvSend(before)) { classes.push('env-send'); modules.push('security'); }
  } catch {
    return { ok: false, state: 'not_checked', reason: NOT_CHECKED_SECURITY, classes: ['screen-error'] };
  }
  if (classes.length) return refusal(modules, classes);
  if (afterNotChecked) {
    return { ok: false, state: 'not_checked', reason: NOT_CHECKED_SECURITY, classes: ['engine-not-checked'] };
  }
  return { ok: true, state: 'clean', reason: null, classes: [] };
}

// ---- model text: fenced, inline and indented code ------------------------------------

const FENCE_EXT = Object.fromEntries([
  ['.ts', 'ts typescript'], ['.tsx', 'tsx'], ['.mts', 'mts'], ['.cts', 'cts'], ['.py', 'py python'], ['.sh', 'sh bash shell zsh console shell-session'],
  ['.rb', 'rb ruby'], ['.php', 'php'], ['.go', 'go'], ['.rs', 'rs rust'], ['.java', 'java'],
  ['.cs', 'cs csharp'], ['.kt', 'kt kotlin'], ['.kts', 'kts'], ['.swift', 'swift'],
].flatMap(([ext, tags]) => tags.split(' ').map((t) => [t, ext])));
const SCREEN_BUDGET_MS = 20000;
const CODE_WITHHELD = '[code sample withheld: it did not pass the security check]';
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})[ \t]*(.*)$/;
const INLINE_SPAN = /(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g;

/** Split text into prose, fenced blocks (either marker, any length, info string, unterminated) and indented blocks. */
function codeParts(text) {
  const lines = String(text).split(/\r?\n/);
  const parts = [];
  let prose = [];
  const flush = () => { if (prose.length) parts.push({ kind: 'prose', text: prose.join('\n') }); prose = []; };
  for (let i = 0; i < lines.length;) {
    const open = FENCE_OPEN.exec(lines[i]);
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
      const close = new RegExp(`^ {0,3}${open[1][0]}{${open[1].length},}[ \\t]*$`);
      let j = i + 1;
      while (j < lines.length && !close.test(lines[j])) j += 1;
      flush();
      parts.push({ kind: 'fence', tag: (open[2].trim().split(/[\s{]/)[0] || '').toLowerCase(), body: lines.slice(i + 1, j).join('\n'), text: lines.slice(i, j + 1).join('\n') });
      i = j + 1;
    } else if (/^(?: {4}|\t)\S/.test(lines[i]) && (i === 0 || !lines[i - 1].trim())) {
      let j = i;
      while (j + 1 < lines.length && (/^(?: {4}|\t)/.test(lines[j + 1]) || (!lines[j + 1].trim() && /^(?: {4}|\t)\S/.test(lines[j + 2] || '')))) j += 1;
      flush();
      parts.push({ kind: 'indent', body: lines.slice(i, j + 1).join('\n'), text: lines.slice(i, j + 1).join('\n') });
      i = j + 1;
    } else { prose.push(lines[i]); i += 1; }
  }
  flush();
  return parts;
}

/** Inline spans and indented blocks are short: the environment-send and shell checks, not the engine modules. */
const snippetUnsafe = (code) => newEnvSend('', code) || shellEnvSend(code);

/** Fenced code is screened as the language it names; an empty or unknown tag is screened as JS (fail closed). */
async function fenceOk(part) {
  if (shellEnvSend(part.body)) return false;
  let ok = false;
  try { ok = (await screenSecurityRegressions('', part.body, `diagnosis-sample${FENCE_EXT[part.tag] || '.js'}`)).ok; } catch { ok = false; }
  return ok;
}

/** Replace every code block or span in `text` that fails the screen (or could not be screened) with a notice. */
async function screenDiagnosisText(text, deadline = Date.now() + SCREEN_BUDGET_MS) {
  const out = [];
  const late = () => Date.now() > deadline; // over the overall budget: code is withheld, never passed unscreened
  for (const part of codeParts(text)) {
    if (part.kind === 'fence') out.push(!late() && (await fenceOk(part)) ? part.text : CODE_WITHHELD);
    else if (part.kind === 'indent') out.push(late() || snippetUnsafe(part.body) ? CODE_WITHHELD : part.text);
    else out.push(part.text.replace(INLINE_SPAN, (m, _t, code) => (late() || snippetUnsafe(code) ? CODE_WITHHELD : m)));
  }
  return out.join('\n');
}

/** Screen every text field of each successful diagnosis ({ ok, diagnosis }), in place. */
async function screenDiagnoses(diagnoses) {
  const deadline = Date.now() + SCREEN_BUDGET_MS;
  for (const d of diagnoses) {
    if (!d || !d.ok || !d.diagnosis) continue;
    const fields = d.diagnosis;
    for (const key of Object.keys(fields)) {
      if (typeof fields[key] === 'string') fields[key] = await screenDiagnosisText(fields[key], deadline);
      else if (fields[key] && typeof fields[key] === 'object') {
        for (const k of Object.keys(fields[key])) if (typeof fields[key][k] === 'string') fields[key][k] = await screenDiagnosisText(fields[key][k], deadline);
      }
    }
  }
}

/** A guidance reply passes when its commands pass as a script and no text field holds withheld code. */
async function guidanceReplyOk(parsed) {
  const deadline = Date.now() + SCREEN_BUDGET_MS;
  const g = parsed && typeof parsed === 'object' ? parsed : {};
  const strs = (v) => (Array.isArray(v) ? v : [v]).filter((x) => typeof x === 'string');
  const commands = strs(g.commands).join('\n');
  if (commands && !(await screenSecurityRegressions('', `${commands}\n`, 'guidance-commands.sh')).ok) return false;
  for (const text of [...strs(g.title), ...strs(g.why), ...strs(g.steps)]) if ((await screenDiagnosisText(text, deadline)) !== text.replace(/\r\n/g, '\n')) return false;
  return true;
}

module.exports = {
  screenDiagnoses,
  screenDiagnosisText,
  guidanceReplyOk,
  codeParts,
  screenSecurityRegressions,
  NOT_APPLIED_SECURITY,
  NOT_CHECKED_SECURITY,
  engineFindings,
  removedGuard,
  newEnvSend,
  stringTimers,
};

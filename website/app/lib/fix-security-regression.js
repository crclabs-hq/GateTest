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
 *   2. (JS/TS) an auth guard removed: the engine's auth vocabulary
 *      (authBypass's AUTH_MIDDLEWARE and AUTH_HEURISTIC_RE, imported) names a
 *      guard in the original that the fixed file no longer has, or a 401/403
 *      early return the original had is gone;
 *   3. (JS/TS) string timers, bare Function constructors with request data, or
 *      process.env sent to a host the original never named (Known Issue: move
 *      the narrow JS side rules into src/modules and import them here).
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
 * env data sent through more than one variable hop, a guard renamed rather
 * than removed, and unscreened code extensions (withheld as `not_checked`).
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { TestResult } = require('../../../src/core/runner');
const { ruleIdentity } = require('../../../src/core/rule-identity');
const { AUTH_MIDDLEWARE, AUTH_HEURISTIC_RE } = require('../../../src/core/auth-signal-vocabulary');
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
    for (const { id, Module } of active) {
      const result = new TestResult(id, { projectRoot: root });
      await new Module().run(result, { projectRoot: root });
      for (const c of result.checks) {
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
    return { counts, labels, notChecked };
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

// ---- auth guard removal -------------------------------------------------------------

function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
}

const GUARD_NAME_RE = new RegExp(
  `\\b(?:${AUTH_MIDDLEWARE.join('|')})\\b|${AUTH_HEURISTIC_RE.source}`,
  'g',
);
const DENY_LINE_RE = /\b(?:return|throw|status|json|Response)\b[^\n]*\b40[13]\b/g;

function guardNames(text) {
  return new Set(text.match(GUARD_NAME_RE) || []);
}

function denyCount(text) {
  return (text.match(DENY_LINE_RE) || []).length;
}

/**
 * A guard whose condition can never be true is not a guard: `if (false && !user)`,
 * `if (0 && ...)`, `if (!user && false)`. Such single-line statements are blanked
 * before guards are counted (a condition spread over several lines is not seen).
 */
const DEAD_VALUE = '(?:false|0|null|undefined|!\\s*1|!\\s*!\\s*0|void\\s+0|Boolean\\s*\\(\\s*(?:0|false|null|undefined)\\s*\\))';
const DEAD = DEAD_VALUE;
const ID_RE = '[A-Za-z_$][\\w$]*';
const DECL_RE = new RegExp(`\\b(const|let|var)\\s+(${ID_RE}\\s*=[^;\\n]*)`, 'g');
const DECLARATOR_SPLIT_RE = new RegExp(`,(?=\\s*${ID_RE}\\s*=)`);
const ONE_DEAD_RE = new RegExp(`^\\s*(${ID_RE})\\s*=\\s*${DEAD_VALUE}\\s*$`);

const ASSIGN_RE = new RegExp(`(?<![\\w$.])(${ID_RE})\\s*(?:\\*\\*|<<|>>>?|&&|\\|\\||\\?\\?|[-+*/%&|^])?=(?!=)|(?:\\+\\+|--)\\s*(${ID_RE})\\b|(?<![\\w$.])(${ID_RE})\\s*(?:\\+\\+|--)`, 'g');

/** One pass: how many times each name is assigned, incremented or decremented (a declaration counts once). */
function assignCounts(text) {
  const counts = new Map();
  for (const m of text.matchAll(ASSIGN_RE)) {
    const name = m[1] || m[2] || m[3];
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  return counts;
}

/** Names declared once as a falsy literal: `const`, or `let`/`var` that is never reassigned; multi-declarator lists included. */
function deadNames(text) {
  const names = [];
  let counts = null;
  for (const m of text.matchAll(DECL_RE)) {
    for (const part of m[2].split(DECLARATOR_SPLIT_RE)) {
      const one = part.match(ONE_DEAD_RE);
      if (one && (m[1] === 'const' || !(((counts = counts || assignCounts(text)).get(one[1]) || 0) > 1))) names.push(one[1]);
    }
  }
  return names;
}

/** One level of constant folding: `const off = false;` makes `off` as dead as `false`. */
function deadRe(text) {
  const names = deadNames(text).map((n) => n.replace(/\$/g, '\\$'));
  const dead = names.length ? `(?:${DEAD}|${names.join('|')})` : DEAD;
  return new RegExp(`\\bif\\s*\\(\\s*(?:${dead}\\s*(?:&&|\\))|[^\\n]*?&&\\s*${dead}\\s*\\))`);
}

function liveText(text) {
  const re = deadRe(text);
  return text.split('\n').map((l) => (re.test(l) ? '' : l)).join('\n');
}

const EXIT_LINE_RE = /^\s*(?:return\b|next\s*\()/;
const BRACELESS_RE = /^\s*(?:\}\s*)?(?:else\b|if\s*\(|for\s*\(|while\s*\()[^{]*$/;
const UNREACHABLE_SCAN = 200;

/** Early unconditional return/next() with a 401/403 deny after it in the same block: that guard can never run. */
function unreachableGuards(text) {
  const lines = text.split('\n');
  const indent = (l) => l.length - l.trimStart().length;
  let n = 0;
  let prev = '';
  lines.forEach((line, i) => {
    const isExit = EXIT_LINE_RE.test(line) && !/\b40[13]\b/.test(line) && !/\bif\s*\(|=>/.test(line);
    if (isExit && !BRACELESS_RE.test(prev)) {
      const ind = indent(line);
      for (let j = i + 1; j < Math.min(lines.length, i + UNREACHABLE_SCAN); j += 1) {
        if (lines[j].trim() && indent(lines[j]) < ind) break;
        if (/\b(?:return|throw|status|json|Response)\b[^\n]*\b40[13]\b/.test(lines[j])) { n += 1; break; }
      }
    }
    if (line.trim()) prev = line;
  });
  return n;
}

const ROUTE_CALL_RE = /[A-Za-z_$][\w$]*\.(?:use|get|post|put|patch|delete|all|route)\s*\(/g;
const APP_WIDE_RE = new RegExp(`\\.use\\s*\\(\\s*(?:${GUARD_NAME_RE.source})`);
const GUARD_ONCE_RE = new RegExp(GUARD_NAME_RE.source);

/** Route registrations that name a recognised auth middleware before the handler. */
function appliedGuards(text) {
  let n = 0;
  ROUTE_CALL_RE.lastIndex = 0;
  for (let m = ROUTE_CALL_RE.exec(text); m; m = ROUTE_CALL_RE.exec(text)) {
    const args = callArgs(text, m.index + m[0].length - 1);
    if (GUARD_ONCE_RE.test(args.split(/=>|\bfunction\b|\basync\b/)[0])) n += 1;
  }
  return n;
}

const FN_START_RE = /(?:function\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\s*)?\([^)]*\)\s*(?:=>\s*)?\{)/g;

/** Local functions whose body returns or sends 401/403 (a deny helper). */
function denyHelpers(text) {
  const out = new Set();
  const re = new RegExp(FN_START_RE.source, 'g');
  for (let m = re.exec(text); m; m = re.exec(text)) {
    let depth = 1;
    let i = re.lastIndex;
    for (const end = Math.min(text.length, i + 4000); i < end && depth > 0; i += 1) {
      if (text[i] === '{') depth += 1;
      else if (text[i] === '}') depth -= 1;
    }
    if (/\b40[13]\b/.test(text.slice(re.lastIndex, i))) out.add(m[1] || m[2]);
  }
  return out;
}

function callCount(text, name) {
  const safe = name.replace(/\$/g, '\\$');
  return (text.match(new RegExp(`(?<![\\w$.])${safe}\\s*\\(`, 'g')) || []).length;
}

/** The fix introduced a local deny helper and calls it (deny lines collapsed into one function). */
function newDenyHelperUsed(a, b) {
  const old = denyHelpers(a);
  return [...denyHelpers(b)].some((n) => !old.has(n) && callCount(b, n) > 1);
}

function removedGuard(before, after) {
  const a = liveText(stripComments(before));
  const b = liveText(stripComments(after));
  if ([...guardNames(a)].some((n) => !guardNames(b).has(n))) return true;
  if (unreachableGuards(b) > unreachableGuards(a)) return true;
  const appWide = APP_WIDE_RE.test(b);
  const moved = appliedGuards(b) > appliedGuards(a);
  if (!appWide && appliedGuards(b) < appliedGuards(a)) return true;
  if (denyCount(b) >= denyCount(a)) return false;
  return !(appWide || moved || newDenyHelperUsed(a, b));
}

// ---- process.env sent to a new host -------------------------------------------------

const SEND_BASE = '\\b(?:fetch|axios(?:\\.[a-z]+)?|got(?:\\.[a-z]+)?|https?\\.(?:request|get)|navigator\\.sendBeacon)\\s*\\(';
const NET_MOD = '[\'"](?:node:)?(?:undici|node-fetch|cross-fetch|axios|got|ky|superagent|https?)[\'"]';
const SEND_FNS = new Set(['fetch', 'request', 'get', 'post', 'put', 'patch', 'delete']);
const ID = '[A-Za-z_$][\\w$]*';

/** Local names that reach the network, one level of aliasing: import-as, destructure-rename, `const f = fetch`, default import. */
function networkAliases(text) {
  const fns = new Set();
  const objs = new Set();
  const bind = (list, sep) => {
    for (const part of list.split(',')) {
      const [orig, alias] = part.trim().split(sep).map((x) => x && x.trim());
      const name = alias || orig;
      if (SEND_FNS.has(orig) && /^[\w$]+$/.test(name)) fns.add(name);
    }
  };
  for (const m of text.matchAll(new RegExp(`import\\s*\\{([^}]*)\\}\\s*from\\s*${NET_MOD}`, 'g'))) bind(m[1], /\s+as\s+/);
  for (const m of text.matchAll(new RegExp(`(?:const|let|var)\\s*\\{([^}]*)\\}\\s*=\\s*require\\(\\s*${NET_MOD}\\s*\\)`, 'g'))) bind(m[1], /\s*:\s*/);
  const dflt = new RegExp(`import\\s+(${ID})\\s+from\\s*${NET_MOD}|(?:const|let|var)\\s+(${ID})\\s*=\\s*require\\(\\s*${NET_MOD}\\s*\\)`, 'g');
  for (const m of text.matchAll(dflt)) objs.add(m[1] || m[2]);
  for (const m of text.matchAll(new RegExp(`(?:const|let|var)\\s+(${ID})\\s*=\\s*(?:(?:globalThis|window|self)\\.)?(fetch|axios|got)\\s*[;\\n]`, 'g'))) {
    (m[2] === 'fetch' ? fns : objs).add(m[1]);
  }
  for (const m of text.matchAll(new RegExp(`(?:const|let|var)\\s+(${ID})\\s*=\\s*(?:undici|https?)\\.(?:fetch|request|get)\\s*[;\\n]`, 'g'))) fns.add(m[1]);
  fns.delete('fetch');
  return { fns: [...fns], objs: [...objs] };
}

function sendCallRe(text) {
  const { fns, objs } = networkAliases(text);
  const esc = (l) => l.map((n) => n.replace(/\$/g, '\\$')).join('|');
  let src = SEND_BASE;
  if (fns.length) src += `|(?<![\\w$.])(?:${esc(fns)})\\s*\\(`;
  if (objs.length) src += `|(?<![\\w$.])(?:${esc(objs)})(?:\\.[a-z]+)?\\s*\\(`;
  return new RegExp(src, 'g');
}

// ---- a string handed to a timer is eval ---------------------------------------------

const TIMER_RE = /\b(?:setTimeout|setInterval|setImmediate)\s*\(/g;

/** Timer calls whose callback is a string, a template, a concatenation or request data. */
function stringTimers(text) {
  let n = 0;
  TIMER_RE.lastIndex = 0;
  for (let m = TIMER_RE.exec(text); m; m = TIMER_RE.exec(text)) {
    const first = callArgs(text, m.index + m[0].length - 1).trim();
    if (/^['"`]/.test(first) || /^(?:req|request)\.(?:query|body|params)\b/.test(first) || /^[\w$.]+\s*\+\s*['"`]/.test(first)) n += 1;
  }
  return n;
}
const REQ_DATA_RE = /\b(?:req|request)\.(?:query|body|params|headers|cookies)\b/;
const FN_GLOBAL = '(?:(?:globalThis|window|global|self)\\.)?Function';
const ALIAS_DECL_RE = new RegExp(`(?:const|let|var)\\s+(${ID_RE})\\s*=\\s*${FN_GLOBAL}\\s*[;\\n]`, 'g');

/** Every spelling that reaches the Function constructor: bare, global-qualified, .call/.apply, (0, Function), Reflect.construct, a same-file alias. */
function functionCtorRe(text) {
  const alias = [...text.matchAll(ALIAS_DECL_RE)].map((m) => m[1].replace(/\$/g, '\\$'));
  const names = [FN_GLOBAL, ...alias.map((n) => `(?<![\\w$.])${n}`)];
  const call = `(?:${names.join('|')})(?:\\.(?:call|apply))?\\s*\\(`;
  return new RegExp(`(?<![\\w$.])${call}|\\(\\s*0\\s*,\\s*${FN_GLOBAL}\\s*\\)\\s*\\(|Reflect\\.construct\\s*\\(\\s*${FN_GLOBAL}\\b`, 'g');
}

/** Bare Function constructor calls and their aliases, with request data in the argument, execute code. */
function bareFunctionCtors(text) {
  let n = 0;
  const re = functionCtorRe(text);
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const open = m[0].endsWith('(') ? m.index + m[0].length - 1 : text.indexOf('(', m.index);
    if (REQ_DATA_RE.test(callArgs(text, open))) n += 1;
  }
  return n;
}
const NON_SECRET_ENV_RE = /\bprocess\.env\.(?:NODE_ENV|PORT|HOST|HOSTNAME)\b/g;
const ENV_RE = /\bprocess\.env\b(?!\.NEXT_PUBLIC_)|\bDeno\.env\b/;
const HOST_RE = /https?:\/\/([^/'"`\s?#:$]+)/;

/** The text between the parenthesis at `open` and its match (bounded; strings are not parsed). */
function callArgs(text, open) {
  let depth = 0;
  const end = Math.min(text.length, open + 4000);
  for (let i = open; i < end; i += 1) {
    const ch = text[i];
    if (ch === '(') depth += 1;
    else if (ch === ')' && --depth === 0) return text.slice(open + 1, i);
  }
  return text.slice(open + 1, end);
}

/** Names assigned from an expression that mentions the environment (one hop). */
function envNames(text) {
  const names = [];
  for (const m of text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;\n]*)/g)) {
    if (ENV_RE.test(m[2])) names.push(m[1]);
  }
  return names;
}

function mentionsEnv(text, names) {
  return ENV_RE.test(text.replace(NON_SECRET_ENV_RE, '')) || names.some((n) => new RegExp(`\\b${n.replace(/\$/g, '\\$')}\\b`).test(text));
}

/** `const u = new URL('https://h/..')` whose query or path is later given environment data: name -> host. */
function envUrls(text, names) {
  const out = new Map();
  for (const m of text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*new\s+URL\s*\(/g)) {
    const u = m[1].replace(/\$/g, '\\$');
    const set = new RegExp(`(?<![\\w$.])${u}\\.searchParams\\.(?:set|append)\\s*\\(|(?<![\\w$.])${u}\\.(?:search|pathname|href)\\s*=`, 'g');
    for (let k = set.exec(text); k; k = set.exec(text)) {
      const rest = text.slice(k.index, k.index + 400).split('\n')[0];
      if (!mentionsEnv(rest, names)) continue;
      out.set(m[1], (callArgs(text, m.index + m[0].length - 1).match(HOST_RE) || [])[1] || null);
      break;
    }
  }
  return out;
}

/** The first argument minus its host: environment data after the host is a secret in the address. */
function urlCarriesEnv(first, names) {
  const rest = first.replace(/^\s*(?:[`'"]?https?:\/\/[^/?#'"`$]*|`?\$\{[^}]*\}|[\w$.]+\s*\+\s*)/, '');
  return rest !== first && mentionsEnv(rest, names);
}

function envSends(text) {
  const names = envNames(text);
  const urls = envUrls(text, names);
  const sends = [];
  const re = sendCallRe(text);
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const args = callArgs(text, m.index + m[0].length - 1);
    const comma = args.indexOf(',');
    const first = comma < 0 ? args : args.slice(0, comma);
    const payload = args.trim().startsWith('{') ? args : (comma < 0 ? '' : args.slice(comma + 1));
    const viaUrl = urls.get(first.trim().replace(/\.(?:href|toString\(\))$/, ''));
    if (viaUrl !== undefined) { sends.push(viaUrl); continue; }
    if (mentionsEnv(payload, names) || urlCarriesEnv(first, names)) sends.push((first.match(HOST_RE) || args.match(HOST_RE) || [])[1] || null);
  }
  return sends;
}

function newEnvSend(before, after) {
  const old = envSends(before);
  const now = envSends(after);
  const hostless = (list) => list.filter((h) => h === null).length;
  return now.some((h) => h !== null && !before.includes(h)) || hostless(now) > hostless(old);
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
    afterNotChecked = Boolean(a && a.notChecked);
  } catch {
    return { ok: false, state: 'not_checked', reason: NOT_CHECKED_SECURITY, classes: ['engine-unavailable'] };
  }
  if (profile.jsHeuristics) {
    if (removedGuard(before, after)) { classes.push('auth-guard-removed'); modules.push('authBypass'); }
    if (stringTimers(stripComments(after)) > stringTimers(stripComments(before))) { classes.push('string-timer'); modules.push('security'); }
    if (bareFunctionCtors(stripComments(after)) > bareFunctionCtors(stripComments(before))) { classes.push('function-ctor'); modules.push('security'); }
    if (newEnvSend(before, after)) { classes.push('env-send'); modules.push('security'); }
  }
  if (classes.length) return refusal(modules, classes);
  if (afterNotChecked) {
    return { ok: false, state: 'not_checked', reason: NOT_CHECKED_SECURITY, classes: ['engine-not-checked'] };
  }
  return { ok: true, state: 'clean', reason: null, classes: [] };
}

module.exports = {
  screenSecurityRegressions,
  NOT_APPLIED_SECURITY,
  NOT_CHECKED_SECURITY,
  engineFindings,
  removedGuard,
  newEnvSend,
  stringTimers,
};

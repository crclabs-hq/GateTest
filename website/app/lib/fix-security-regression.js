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
 *      early return the original had is gone (including single- and multi-line
 *      dead-condition guards via fix-security-js-guards.js);
 *   3. (JS/TS) string timers, dynamic constructor alias chains with request
 *      data, or environment data (across bounded multi-hop variable and client
 *      aliases) sent to a host the original never named (Known Issue: move the
 *      narrow JS side rules into src/modules and import them here).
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
const { AUTH_MIDDLEWARE, AUTH_HEURISTIC_RE } = require('../../../src/core/auth-signal-vocabulary');
const { moduleLabel } = require('./module-label');
const { classifyFixFile, modulesForPath } = require('./fix-security-languages');
const {
  NON_SECRET_ENV_RE,
  ENV_RE,
  escapeId,
  stripStringsAndComments,
  callArgs,
  liveText,
  resolveFunctionCtorAliases,
  resolveEnvAliases,
  expandNetworkAliases,
  exprReferencesName,
} = require('./fix-security-js-guards');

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
  return (text.match(new RegExp(`(?<![\\w$.])${escapeId(name)}\\s*\\(`, 'g')) || []).length;
}

/** The fix introduced a local deny helper and calls it (deny lines collapsed into one function). */
function newDenyHelperUsed(a, b) {
  const old = denyHelpers(a);
  return [...denyHelpers(b)].some((n) => !old.has(n) && callCount(b, n) > 1);
}

function removedGuard(before, after) {
  const a = liveText(stripStringsAndComments(before));
  const b = liveText(stripStringsAndComments(after));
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
const SEND_BASE_FNS = new Set(['fetch', 'globalThis.fetch', 'window.fetch', 'self.fetch', 'undici.fetch', 'http.request', 'http.get', 'https.request', 'https.get']);
const SEND_BASE_OBJS = new Set(['axios', 'globalThis.axios', 'window.axios', 'self.axios', 'got', 'globalThis.got', 'window.got', 'self.got']);
const ID = '[A-Za-z_$][\\w$]*';

/** Local names reaching the network across imports, requires, and bounded multi-hop aliases. */
function networkAliases(raw, masked) {
  const extra = [];
  const live = (idx) => /\S/.test(masked.slice(idx, idx + 6));
  const bind = (list, sep, index) => {
    for (const part of list.split(',')) {
      const [orig, alias] = part.trim().split(sep).map((x) => x && x.trim());
      const name = alias || orig;
      if (SEND_FNS.has(orig) && /^[\w$]+$/.test(name)) extra.push({ name, rhs: 'fetch', maskedRhs: 'fetch', index });
    }
  };
  for (const m of raw.matchAll(new RegExp(`import\\s*\\{([^}]*)\\}\\s*from\\s*${NET_MOD}`, 'g'))) if (live(m.index)) bind(m[1], /\s+as\s+/, m.index);
  for (const m of raw.matchAll(new RegExp(`(?:const|let|var)\\s*\\{([^}]*)\\}\\s*=\\s*require\\(\\s*${NET_MOD}\\s*\\)`, 'g'))) if (live(m.index)) bind(m[1], /\s*:\s*/, m.index);
  const dflt = new RegExp(`import\\s+(${ID})\\s+from\\s*${NET_MOD}|(?:const|let|var)\\s+(${ID})\\s*=\\s*require\\(\\s*${NET_MOD}\\s*\\)`, 'g');
  for (const m of raw.matchAll(dflt)) if (live(m.index)) extra.push({ name: m[1] || m[2], rhs: 'axios', maskedRhs: 'axios', index: m.index });
  return expandNetworkAliases(raw, masked, SEND_BASE_FNS, SEND_BASE_OBJS, extra);
}

function sendCallMatcher(raw, masked) {
  const { fns, objs } = networkAliases(raw, masked);
  const fnNames = fns.names.filter((n) => n !== 'fetch');
  const objNames = objs.names.filter((n) => n !== 'axios' && n !== 'got');
  const parts = [SEND_BASE];
  const fnGroup = fnNames.length ? (parts.push(`(?<![\\w$.])(${fnNames.map(escapeId).join('|')})\\s*\\(`), 1) : 0;
  const objGroup = objNames.length ? (parts.push(`(?<![\\w$.])(${objNames.map(escapeId).join('|')})(?:\\.[a-z]+)?\\s*\\(`), fnGroup + 1) : 0;
  const re = new RegExp(parts.join('|'), 'g');
  const isActive = (m) => (fnGroup && m[fnGroup] ? fns.isTaintedAt(m[fnGroup], m.index, true) : (objGroup && m[objGroup] ? objs.isTaintedAt(m[objGroup], m.index, true) : true));
  return { re, isActive };
}

// ---- string timers and dynamic constructor aliases ----------------------------------

const TIMER_RE = /\b(?:setTimeout|setInterval|setImmediate)\s*\(/g;

/** Timer calls whose callback is a string, a template, a concatenation or request data. */
function stringTimers(text, masked = stripStringsAndComments(text)) {
  let n = 0;
  TIMER_RE.lastIndex = 0;
  for (let m = TIMER_RE.exec(masked); m; m = TIMER_RE.exec(masked)) {
    const first = callArgs(masked, m.index + m[0].length - 1, masked).trim();
    if (/^['"`]/.test(first) || /^(?:req|request)\.(?:query|body|params)\b/.test(first) || /^[\w$.]+\s*\+\s*['"`]/.test(first)) n += 1;
  }
  return n;
}

const REQ_DATA_RE = /\b(?:req|request)\.(?:query|body|params|headers|cookies)\b/;
const FN_GLOBAL = '(?:(?:globalThis|window|global|self)\\.)?Function';

/** Dynamic constructor calls and bounded multi-hop aliases carrying request data execute code. */
function bareFunctionCtors(raw, masked = stripStringsAndComments(raw)) {
  const { fn, globals } = resolveFunctionCtorAliases(raw, masked);
  const tracked = [...new Set([...fn.names.filter((name) => name !== 'Function'), ...globals.names.map((g) => `${g}.Function`)])];
  const parts = [`(?<![\\w$.])(?:${FN_GLOBAL})(?:\\.(?:call|apply))?\\s*\\(`, `\\(\\s*0\\s*,\\s*${FN_GLOBAL}\\s*\\)\\s*\\(`, `Reflect\\.construct\\s*\\(\\s*${FN_GLOBAL}\\b`];
  if (tracked.length) {
    const al = tracked.map(escapeId).join('|');
    parts.push(`(?<![\\w$.])(${al})(?:\\.(?:call|apply))?\\s*\\(`, `\\(\\s*0\\s*,\\s*(${al})\\s*\\)\\s*\\(`, `Reflect\\.construct\\s*\\(\\s*(${al})\\b`);
  }
  const re = new RegExp(parts.join('|'), 'g');
  let n = 0;
  for (let m = re.exec(masked); m; m = re.exec(masked)) {
    const alias = m[1] || m[2] || m[3];
    if (alias && !fn.isTaintedAt(alias, m.index, true) && !(alias.endsWith('.Function') && globals.isTaintedAt(alias.slice(0, -9), m.index, true))) continue;
    const open = m[0].endsWith('(') ? m.index + m[0].length - 1 : masked.indexOf('(', m.index);
    if (open >= 0 && REQ_DATA_RE.test(callArgs(masked, open, masked))) n += 1;
  }
  return n;
}

const HOST_RE = /https?:\/\/([^/'"`\s?#:$]+)/;
const HOST_PREFIX_RE = /^\s*(?:['"`]?https?:\/\/[^/?#'"`$]*|`?\$\{[^}]*\}|[\w$.]+\s*\+\s*)/;

function mentionsEnvAt(maskedExpr, envTimeline, pos) {
  const clean = maskedExpr.replace(NON_SECRET_ENV_RE, '');
  if (ENV_RE.test(clean)) return true;
  for (const name of envTimeline.names) {
    if (envTimeline.isTaintedAt(name, pos, true) && exprReferencesName(clean, name)) return true;
  }
  return false;
}

/** `const u = new URL('https://h/..')` whose query or path is later given environment data: name -> host. */
function envUrls(raw, masked, envTimeline) {
  const out = new Map();
  for (const m of masked.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*new\s+URL\s*\(/g)) {
    const u = escapeId(m[1]);
    const set = new RegExp(`(?<![\\w$.])${u}\\.searchParams\\.(?:set|append)\\s*\\(|(?<![\\w$.])${u}\\.(?:search|pathname|href)\\s*=`, 'g');
    for (let k = set.exec(masked); k; k = set.exec(masked)) {
      const rest = masked.slice(k.index, k.index + 400).split('\n')[0];
      if (!mentionsEnvAt(rest, envTimeline, k.index)) continue;
      out.set(m[1], (callArgs(raw, m.index + m[0].length - 1, masked).match(HOST_RE) || [])[1] || null);
      break;
    }
  }
  return out;
}

/** The first argument minus its host: environment data after the host is a secret in the address. */
function urlCarriesEnvAt(firstRaw, firstMask, envTimeline, pos) {
  const m = firstRaw.match(HOST_PREFIX_RE);
  return Boolean(m) && mentionsEnvAt(firstMask.slice(m[0].length), envTimeline, pos);
}

function envSends(raw) {
  const masked = stripStringsAndComments(raw);
  if (!ENV_RE.test(masked)) return [];
  const envTimeline = resolveEnvAliases(raw, masked);
  const urls = envUrls(raw, masked, envTimeline);
  const sends = [];
  const { re, isActive } = sendCallMatcher(raw, masked);
  for (let m = re.exec(masked); m; m = re.exec(masked)) {
    if (!isActive(m)) continue;
    const open = m.index + m[0].length - 1;
    const argsRaw = callArgs(raw, open, masked);
    const argsMask = callArgs(masked, open, masked);
    const comma = argsMask.indexOf(',');
    const firstRaw = comma < 0 ? argsRaw : argsRaw.slice(0, comma);
    const firstMask = comma < 0 ? argsMask : argsMask.slice(0, comma);
    const payloadMask = argsMask.trim().startsWith('{') ? argsMask : (comma < 0 ? '' : argsMask.slice(comma + 1));
    const viaUrl = urls.get(firstMask.trim().replace(/\.(?:href|toString\(\))$/, ''));
    if (viaUrl !== undefined) { sends.push(viaUrl); continue; }
    if (mentionsEnvAt(payloadMask, envTimeline, m.index) || urlCarriesEnvAt(firstRaw, firstMask, envTimeline, m.index)) {
      sends.push((firstRaw.match(HOST_RE) || argsRaw.match(HOST_RE) || [])[1] || null);
    }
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
    const maskBefore = stripStringsAndComments(before);
    const maskAfter = stripStringsAndComments(after);
    if (removedGuard(before, after)) { classes.push('auth-guard-removed'); modules.push('authBypass'); }
    if (stringTimers(before, maskBefore) < stringTimers(after, maskAfter)) { classes.push('string-timer'); modules.push('security'); }
    if (bareFunctionCtors(before, maskBefore) < bareFunctionCtors(after, maskAfter)) { classes.push('function-ctor'); modules.push('security'); }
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

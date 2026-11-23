/**
 * Paid-fix security-regression screen: a model-generated fix must not leave a
 * file less safe than it found it. fix-path-screening.js refuses credentials;
 * this file refuses the three other regressions a model fix can carry:
 *
 *   1. an injection or other security finding the original file did not have
 *      (eval of request data, command or SQL injection, an unauthenticated
 *      route): the ENGINE's own modules (security, crossFileTaint, ssrf,
 *      authBypass) run on the original and on the fixed file, and a finding
 *      is new when its rule identity (src/core/rule-identity.js) occurs more
 *      often in the fixed file than in the original;
 *   2. an auth guard removed: the engine's auth vocabulary (authBypass's
 *      AUTH_MIDDLEWARE and AUTH_HEURISTIC_RE, imported) names a guard in the
 *      original that the fixed file no longer has, or a 401/403 early return
 *      the original had is gone;
 *   3. process.env sent to a host the original never named. The engine has no
 *      module for this yet (Known Issue: add one to src/modules and import it
 *      here); until it does this file carries the one narrow rule.
 *
 * Three states, never a silent pass: `clean`, `refused`, `not_checked` (the
 * engine could not run: the caller withholds the fix and says so). A file type
 * the engine modules do not read is `not_applicable`, which is not a claim.
 * The customer sentence names modules by their public label, never an id.
 *
 * What it does NOT cover (stated so no page claims more): a regression the
 * four modules do not detect, env data sent through a variable it cannot trace
 * in one hop, a guard renamed rather than removed, and any file that is not
 * JS/TS.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { TestResult } = require('../../../src/core/runner');
const { ruleIdentity } = require('../../../src/core/rule-identity');
const SecurityModule = require('../../../src/modules/security');
const CrossFileTaintModule = require('../../../src/modules/cross-file-taint');
const SsrfModule = require('../../../src/modules/ssrf');
const AuthBypassModule = require('../../../src/modules/auth-bypass');
const { moduleLabel } = require('./module-label');

const { AUTH_MIDDLEWARE, AUTH_HEURISTIC_RE } = AuthBypassModule;

const ENGINE_MODULES = [
  { id: 'security', Module: SecurityModule },
  { id: 'crossFileTaint', Module: CrossFileTaintModule },
  { id: 'ssrf', Module: SsrfModule },
  { id: 'authBypass', Module: AuthBypassModule },
];
const SOURCE_EXT = /\.(?:js|jsx|ts|tsx|mjs|cjs)$/i;
const MAX_CHARS = 2000000;
const ENGINE_BUDGET_MS = 4000;

const NOT_APPLIED_SECURITY = 'not applied: the generated change would make this file less safe than it was';
const NOT_CHECKED_SECURITY = 'withheld: the safety check on the generated change could not run, so the change was not applied';

/** A repo-relative path that cannot leave the temp directory. */
function safeRelative(filePath) {
  const parts = String(filePath || 'file.js').split(/[\\/]+/).filter((p) => p && p !== '.' && p !== '..');
  const rel = parts.join('/');
  return SOURCE_EXT.test(rel) ? rel : `${rel || 'file'}.js`;
}

/** Run the engine modules over one file; returns a Map of `rule|file` -> count. */
async function engineFindings(relPath, content) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-fixscreen-'));
  try {
    const full = path.join(root, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    const counts = new Map();
    const labels = new Map();
    for (const { id, Module } of ENGINE_MODULES) {
      const result = new TestResult(id, { projectRoot: root });
      await new Module().run(result, { projectRoot: root });
      for (const c of result.checks) {
        if (c.passed || (c.severity !== 'error' && c.severity !== 'warning')) continue;
        const key = `${id}|${ruleIdentity(c)}|${c.file || ''}`;
        counts.set(key, (counts.get(key) || 0) + 1);
        labels.set(key, id);
      }
    }
    return { counts, labels };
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

function removedGuard(before, after) {
  const a = stripComments(before);
  const b = stripComments(after);
  const gone = [...guardNames(a)].some((n) => !guardNames(b).has(n));
  return gone || denyCount(b) < denyCount(a);
}

// ---- process.env sent to a new host -------------------------------------------------

const SEND_CALL_RE = /\b(?:fetch|axios(?:\.[a-z]+)?|got(?:\.[a-z]+)?|https?\.(?:request|get)|navigator\.sendBeacon)\s*\(/g;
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

function envSends(text) {
  const names = envNames(text);
  const sends = [];
  SEND_CALL_RE.lastIndex = 0;
  for (let m = SEND_CALL_RE.exec(text); m; m = SEND_CALL_RE.exec(text)) {
    const args = callArgs(text, m.index + m[0].length - 1);
    const comma = args.indexOf(',');
    const first = comma < 0 ? args : args.slice(0, comma);
    const payload = args.trim().startsWith('{') ? args : (comma < 0 ? '' : args.slice(comma + 1));
    const carriesEnv = ENV_RE.test(payload) || names.some((n) => new RegExp(`\\b${n.replace(/\$/g, '\\$')}\\b`).test(payload));
    if (carriesEnv) sends.push((first.match(HOST_RE) || args.match(HOST_RE) || [])[1] || null);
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
  if (!SOURCE_EXT.test(String(filePath || ''))) return { ok: true, state: 'not_applicable', reason: null, classes: [] };
  if (before.length > MAX_CHARS || after.length > MAX_CHARS) {
    return { ok: false, state: 'not_checked', reason: NOT_CHECKED_SECURITY, classes: ['too-large'] };
  }
  const classes = [];
  let modules = [];
  try {
    const rel = safeRelative(filePath);
    const [b, a] = await withBudget(Promise.all([engine(rel, before), engine(rel, after)]), ENGINE_BUDGET_MS);
    modules = newEngineModules(b, a);
    if (modules.length) classes.push('new-finding');
  } catch {
    return { ok: false, state: 'not_checked', reason: NOT_CHECKED_SECURITY, classes: ['engine-unavailable'] };
  }
  if (removedGuard(before, after)) { classes.push('auth-guard-removed'); modules.push('authBypass'); }
  if (newEnvSend(before, after)) { classes.push('env-send'); modules.push('security'); }
  if (classes.length) return refusal(modules, classes);
  return { ok: true, state: 'clean', reason: null, classes: [] };
}

module.exports = {
  screenSecurityRegressions,
  NOT_APPLIED_SECURITY,
  NOT_CHECKED_SECURITY,
  engineFindings,
  removedGuard,
  newEnvSend,
};

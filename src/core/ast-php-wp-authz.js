'use strict';

/**
 * WordPress authorization evidence for the PHP provers (`ast-php-wp-authz.js`).
 *
 * `wp-php:unauth-state-mutation` asks "did anything authorize this request
 * before the mutation?". Three shapes answer yes, each read from the code that
 * guards the sink, never from a name or a directory:
 *
 *   1. A REST handler whose route is registered with a `permission_callback`
 *      that is not `__return_true` (WordPress runs it before the handler).
 *   2. A flag variable assigned from a verifier (`$ok = wp_verify_nonce(...)`,
 *      also a global set in another file and re-declared with `global $ok`) that
 *      an `if` condition then uses: the block under `if ( $ok && ... )`, or
 *      everything after `if ( ! $ok ) { return/die/exit/wp_die }`, is covered.
 *   3. An `in_array( $v, <literal list>, true )` allowlist condition covers the
 *      block under it for `$v` (path sinks only).
 *
 * A request path that never reaches a verifier stays uncovered, so the real
 * unauthenticated mutation still fires.
 */

const {
  findMatchingDelim,
  splitTopLevelArgs,
  scanExprEnd,
} = require('./ast-php-sources');
const { tokenizePhp } = require('./ast-php-lexer');
const { analyzePhpTaintInSlice } = require('./ast-php-taint');

const CAP_FNS = new Set(['current_user_can', 'user_can', 'is_super_admin', 'current_user_can_for_blog', 'current_user_can_for_site']);
const VERIFIER_FNS = new Set([
  'wp_verify_nonce', 'check_admin_referer', 'check_ajax_referer',
  'current_user_can', 'user_can', 'is_super_admin',
]);
const EXIT_WORDS = new Set(['return', 'die', 'exit', 'wp_die', 'throw']);
const GUARD_KEYWORDS = new Set(['if', 'elseif', 'while']);
const TEST_CASE_BASE_RE = /(?:^|\\)(?:[A-Za-z0-9_]*Test_?Case|WP_Unit_?Test[A-Za-z0-9_]*)$/i;

const lowerIdent = (t) => (t && t.type === 'ident' ? t.value.toLowerCase() : '');
const isCall = (tokens, i) => tokens[i] && tokens[i].type === 'ident' && tokens[i + 1] && tokens[i + 1].value === '(';

/** Variables assigned (anywhere in `tokens`) from a nonce / referer / capability verifier. */
function collectNonceFlagVars(tokens) {
  const flags = new Set();
  for (let i = 0; i < tokens.length - 2; i += 1) {
    const t = tokens[i];
    if (t.type !== 'var' || tokens[i + 1].value !== '=') continue;
    const end = scanExprEnd(tokens, i + 2);
    for (let j = i + 2; j < end; j += 1) {
      if (isCall(tokens, j) && VERIFIER_FNS.has(tokens[j].value.toLowerCase())) { flags.add(t.value); break; }
    }
  }
  return flags;
}

/** Flag variables from raw PHP sources (a plugin's whole file set); feeds `ctx.nonceFlagVars`. */
function collectNonceFlagVarsFromSources(sources) {
  return collectPluginAuthContext(sources).nonceFlagVars;
}

const hasCapCall = (toks) => toks.some((t, i) => isCall(toks, i) && CAP_FNS.has(t.value.toLowerCase()));

/**
 * Plugin-wide authorization facts from every PHP source: flag variables assigned from a verifier,
 * and the names of functions or methods whose body checks a capability (`current_user_can( <cap> )`).
 * A name counts only when EVERY definition of it in the plugin checks a capability.
 */
function collectPluginAuthContext(sources) {
  const nonceFlagVars = new Set();
  const byName = new Map();
  for (const src of sources) {
    if (typeof src !== 'string') continue;
    const toks = tokenizePhp(src);
    for (const v of collectNonceFlagVars(toks)) nonceFlagVars.add(v);
    for (let i = 0; i < toks.length - 2; i += 1) {
      if (lowerIdent(toks[i]) !== 'function' || toks[i + 1].type !== 'ident' || toks[i + 2].value !== '(') continue;
      let b = findMatchingDelim(toks, i + 2, '(', ')') + 1;
      while (toks[b] && toks[b].value !== '{' && toks[b].value !== ';') b += 1;
      if (!toks[b] || toks[b].value !== '{') continue;
      const cap = hasCapCall(toks.slice(b + 1, findMatchingDelim(toks, b, '{', '}')));
      const name = toks[i + 1].value.toLowerCase();
      byName.set(name, byName.has(name) ? byName.get(name) && cap : cap);
    }
  }
  const capabilityFns = new Set([...byName].filter(([, ok]) => ok).map(([n]) => n));
  return { nonceFlagVars, capabilityFns };
}

function globalsDeclared(tokens) {
  const names = new Set();
  for (let i = 0; i < tokens.length; i += 1) {
    if (lowerIdent(tokens[i]) !== 'global') continue;
    for (let j = i + 1; j < tokens.length && tokens[j].value !== ';'; j += 1) {
      if (tokens[j].type === 'var') names.add(tokens[j].value);
    }
  }
  return names;
}

/** A return / die / exit / wp_die / throw that runs whenever the block runs: statement start, brace depth 0. */
function hasUnconditionalExit(tokens, bs, be) {
  const braced = tokens[bs] && tokens[bs].value === '{';
  let depth = 0;
  for (let i = bs; i <= be && i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type !== 'string') {
      if (t.value === '{') { depth += 1; continue; }
      if (t.value === '}') { depth -= 1; continue; }
    }
    const prev = tokens[i - 1];
    const stmtStart = i === bs || (braced && i === bs + 1) || (prev && (prev.value === ';' || prev.value === '}' || prev.value === '{'));
    if (depth === (braced ? 1 : 0) && stmtStart && EXIT_WORDS.has(lowerIdent(t))) return true;
  }
  return false;
}

function bodyRange(tokens, closeCond) {
  if (tokens[closeCond + 1] && tokens[closeCond + 1].value === '{') {
    return [closeCond + 1, findMatchingDelim(tokens, closeCond + 1, '{', '}')];
  }
  return [closeCond + 1, scanExprEnd(tokens, closeCond + 1)];
}

function splitDepth0(cond, sep) {
  const parts = [];
  let cur = [];
  let depth = 0;
  for (const t of cond) {
    if (t.value === '(' || t.value === '[') depth += 1;
    else if (t.value === ')' || t.value === ']') depth -= 1;
    if (depth === 0 && ((sep === '&&' && (t.value === '&&' || lowerIdent(t) === 'and')) || (sep === '||' && (t.value === '||' || lowerIdent(t) === 'or')))) {
      parts.push(cur); cur = [];
    } else cur.push(t);
  }
  parts.push(cur);
  return parts;
}

const stripParens = (seg) => (seg.length >= 3 && seg[0].value === '(' && seg[seg.length - 1].value === ')' ? seg.slice(1, -1) : seg);
const isFalse = (t) => lowerIdent(t) === 'false';

function termIsFlag(seg, flags) {
  const s = stripParens(seg);
  return s.length === 1 && s[0].type === 'var' && flags.has(s[0].value);
}

function termIsNegatedFlag(seg, flags) {
  const s = stripParens(seg);
  if (s.length === 2 && s[0].value === '!' && s[1].type === 'var') return flags.has(s[1].value);
  if (s.length === 3 && s[0].type === 'var' && flags.has(s[0].value) && (s[1].value === '==' || s[1].value === '===') && isFalse(s[2])) return true;
  if (s.length === 3 && isFalse(s[0]) && (s[1].value === '==' || s[1].value === '===') && s[2].type === 'var') return flags.has(s[2].value);
  return false;
}

/**
 * Token ranges covered by a flag-variable guard inside one function body.
 * `flags` already holds only variables proven to carry a verifier result here.
 */
function flagGuardCover(tokens, flags) {
  const regions = [];
  let afterIdx = Infinity;
  if (flags.size === 0) return { covers: () => false };
  for (let i = 0; i < tokens.length - 2; i += 1) {
    if (!GUARD_KEYWORDS.has(lowerIdent(tokens[i])) || tokens[i + 1].value !== '(') continue;
    const close = findMatchingDelim(tokens, i + 1, '(', ')');
    const cond = tokens.slice(i + 2, close);
    const [bs, be] = bodyRange(tokens, close);
    const disjuncts = splitDepth0(cond, '||');
    if (disjuncts.length === 1 && splitDepth0(cond, '&&').some((seg) => termIsFlag(seg, flags))) {
      regions.push([bs, be]);
    } else if (disjuncts.some((seg) => termIsNegatedFlag(seg, flags))
      && hasUnconditionalExit(tokens, bs, be)) {
      afterIdx = Math.min(afterIdx, be + 1);
    }
  }
  return { covers: (idx) => idx >= afterIdx || regions.some(([s, e]) => idx >= s && idx <= e) };
}

/**
 * Flags valid inside `fnBody`: `global $ok;` where some file of the plugin assigns `$ok` from a verifier.
 * (A verifier called in the function itself already authorizes the rest of it; see `isAuthGuardCall`.)
 */
function flagsForFunction(fnBody, planFlags) {
  const flags = new Set();
  for (const g of globalsDeclared(fnBody)) if (planFlags.has(g)) flags.add(g);
  return flags;
}

/** Variables an enclosing strict `in_array( $v, <not request-derived list>, true )` condition validates. */
function allowlistCover(tokens, isRequestExpr) {
  const regions = [];
  for (let i = 0; i < tokens.length - 2; i += 1) {
    if (!GUARD_KEYWORDS.has(lowerIdent(tokens[i])) || tokens[i + 1].value !== '(') continue;
    const close = findMatchingDelim(tokens, i + 1, '(', ')');
    const vars = new Set();
    for (const seg of splitDepth0(tokens.slice(i + 2, close), '&&')) {
      const s = stripParens(seg);
      if (!(isCall(s, 0) && s[0].value.toLowerCase() === 'in_array' && findMatchingDelim(s, 1, '(', ')') === s.length - 1)) continue;
      const args = splitTopLevelArgs(s, 2, s.length - 1);
      const strict = args[2] && args[2].length === 1 && lowerIdent(args[2][0]) === 'true';
      if (args.length === 3 && strict && args[0].length === 1 && args[0][0].type === 'var' && !isRequestExpr(args[1])) vars.add(args[0][0].value);
    }
    if (vars.size > 0) {
      const [bs, be] = bodyRange(tokens, close);
      // The allowlist holds only until the variable is assigned again inside the block.
      const killAt = new Map();
      for (const v of vars) {
        const k = tokens.findIndex((x, j) => j >= bs && j <= be && x.type === 'var' && x.value === v && tokens[j + 1] && /^(?:[.+\-*/?]{0,2}=)$/.test(tokens[j + 1].value) && tokens[j + 1].value !== '==' && tokens[j + 1].value !== '===');
        killAt.set(v, k < 0 ? Infinity : k);
      }
      regions.push({ s: bs, e: be, vars, killAt });
    }
  }
  return {
    varsAt: (idx) => new Set(regions.filter((r) => idx >= r.s && idx <= r.e).flatMap((r) => [...r.vars].filter((v) => idx < r.killAt.get(v)))),
  };
}

function pairRouteKeys(cfg) {
  const open = [];
  const owner = new Array(cfg.length).fill(-1);
  for (let k = 0; k < cfg.length; k += 1) {
    const v = cfg[k].value;
    if (cfg[k].type !== 'string' && (v === '[' || v === '(')) open.push(k);
    else if (cfg[k].type !== 'string' && (v === ']' || v === ')')) open.pop();
    owner[k] = open.length ? open[open.length - 1] : -1;
  }
  const groups = new Map();
  for (let k = 0; k < cfg.length - 2; k += 1) {
    if (cfg[k].type !== 'string' || cfg[k + 1].value !== '=>') continue;
    const key = cfg[k].value.toLowerCase();
    if (key !== 'callback' && key !== 'permission_callback') continue;
    if (!groups.has(owner[k])) groups.set(owner[k], {});
    groups.get(owner[k])[key] = k + 2;
  }
  return [...groups.values()];
}

function valueEnd(cfg, from) {
  let d = 0;
  let e = from;
  while (e < cfg.length && !(d === 0 && cfg[e].value === ',')) {
    if (cfg[e].value === '(' || cfg[e].value === '[') d += 1;
    else if (cfg[e].value === ')' || cfg[e].value === ']') { if (d === 0) break; d -= 1; }
    e += 1;
  }
  return e;
}

/**
 * Handler method names registered through `register_rest_route` only ever with a real
 * `permission_callback` (present, and neither `__return_true`, `true`, nor an always-true body).
 */
function collectRestGuardedCallbacks(tokens, namedFns, capFns = new Set()) {
  const guarded = new Set();
  const open = new Set();
  for (let i = 0; i < tokens.length - 1; i += 1) {
    if (!isCall(tokens, i) || tokens[i].value.toLowerCase() !== 'register_rest_route') continue;
    const close = findMatchingDelim(tokens, i + 1, '(', ')');
    const cfg = (splitTopLevelArgs(tokens, i + 2, close)[2]) || [];
    for (const g of pairRouteKeys(cfg)) {
      if (g.callback === undefined) continue;
      const names = cfg.slice(g.callback, valueEnd(cfg, g.callback)).filter((x) => x.type === 'string' && namedFns.has(x.value)).map((x) => x.value);
      if (names.length === 0) continue;
      const isGuarded = g.permission_callback !== undefined && permissionIsReal(cfg, g.permission_callback, namedFns, capFns);
      for (const n of names) (isGuarded ? guarded : open).add(n);
    }
  }
  for (const n of open) guarded.delete(n);
  return guarded;
}

/**
 * Only a capability check authorizes an admin-state write: the callback is a closure / arrow function
 * that calls current_user_can(), or names a function whose body does (in this file, or in the plugin via
 * `capFns`). Logged-in-only checks, literal returns and callbacks that cannot be resolved do not count.
 */
function permissionIsReal(cfg, from, namedFns, capFns) {
  const slice = cfg.slice(from, valueEnd(cfg, from));
  if (hasCapCall(slice)) return true;
  return slice.some((x) => {
    if (x.type !== 'string') return false;
    if (namedFns.has(x.value)) return hasCapCall(namedFns.get(x.value).bodyTokens);
    return capFns.has(x.value.toLowerCase());
  });
}

/** Content of a PHPUnit / WP test-suite file: a class extending a `*TestCase`. Says nothing about whether it ships. */
function isPhpTestContent(tokens) {
  for (let i = 0; i < tokens.length - 3; i += 1) {
    if (lowerIdent(tokens[i]) !== 'class') continue;
    for (let j = i + 2; j < tokens.length && tokens[j].value !== '{' && j < i + 12; j += 1) {
      if (lowerIdent(tokens[j]) !== 'extends') continue;
      let name = '';
      for (let k = j + 1; k < tokens.length && (tokens[k].type === 'ident' || tokens[k].value === '\\'); k += 1) name += tokens[k].value;
      if (TEST_CASE_BASE_RE.test(name)) return true;
    }
  }
  return false;
}

/**
 * Taint that flows between functions through `global $x;`: a function that leaves a declared global
 * tainted seeds the SQL-sink analyses of every function that declares the same global (also from top-level
 * code). The unauth and echo provers stay function-local. Sets `fn.seedTaint`.
 */
function seedGlobalTaint(namedFns, taintReturningFns, topLevelTainted) {
  const globalTaint = new Map();
  for (const [name, src] of topLevelTainted || []) globalTaint.set(name, src);
  const declared = new Map([...namedFns.values()].map((fn) => [fn, globalsDeclared(fn.bodyTokens)]));
  for (let pass = 0; pass < 2; pass += 1) {
    for (const fn of namedFns.values()) {
      if (declared.get(fn).size === 0) continue;
      const seed = new Map([...globalTaint].filter(([n]) => declared.get(fn).has(n)));
      const end = analyzePhpTaintInSlice(fn.bodyTokens, null, taintReturningFns, null, seed);
      for (const g of declared.get(fn)) if (end.has(g)) globalTaint.set(g, end.get(g));
    }
  }
  for (const fn of namedFns.values()) fn.seedTaint = new Map([...globalTaint].filter(([n]) => declared.get(fn).has(n)));
}

module.exports = {
  collectNonceFlagVars,
  collectNonceFlagVarsFromSources,
  flagsForFunction,
  flagGuardCover,
  allowlistCover,
  collectRestGuardedCallbacks,
  collectPluginAuthContext,
  isPhpTestContent,
  seedGlobalTaint,
};

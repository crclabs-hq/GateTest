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
const { isTestPath } = require('./test-paths');

const VERIFIER_FNS = new Set([
  'wp_verify_nonce', 'check_admin_referer', 'check_ajax_referer',
  'current_user_can', 'user_can', 'is_super_admin',
]);
const EXIT_WORDS = new Set(['return', 'die', 'exit', 'wp_die', 'throw']);
const GUARD_KEYWORDS = new Set(['if', 'elseif', 'while']);
const TEST_CASE_BASE_RE = /(?:^|\\)(?:[A-Za-z0-9_]*TestCase|WP_UnitTestCase[A-Za-z0-9_]*|WP_Ajax_UnitTestCase|Yoast_TestCase)$/;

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
  const all = new Set();
  for (const src of sources) {
    if (typeof src !== 'string' || !src.includes('wp_verify_nonce') && !src.includes('referer') && !src.includes('current_user_can')) continue;
    for (const v of collectNonceFlagVars(tokenizePhp(src))) all.add(v);
  }
  return all;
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
      && tokens.slice(bs, be + 1).some((x) => EXIT_WORDS.has(lowerIdent(x)))) {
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
    if (vars.size > 0) { const [bs, be] = bodyRange(tokens, close); regions.push({ s: bs, e: be, vars }); }
  }
  return { varsAt: (idx) => new Set(regions.filter((r) => idx >= r.s && idx <= r.e).flatMap((r) => [...r.vars])) };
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
function collectRestGuardedCallbacks(tokens, namedFns, alwaysTrue) {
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
      const isGuarded = g.permission_callback !== undefined && permissionIsReal(cfg, g.permission_callback, namedFns, alwaysTrue);
      for (const n of names) (isGuarded ? guarded : open).add(n);
    }
  }
  for (const n of open) guarded.delete(n);
  return guarded;
}

function permissionIsReal(cfg, from, namedFns, alwaysTrue) {
  const v = cfg[from];
  if (!v) return false;
  if (v.type === 'string' && /^\\?__return_(?:true|false)$/.test(v.value)) return false;
  if (v.type === 'ident' && ['true', 'false', 'null'].includes(v.value.toLowerCase())) return false;
  const slice = cfg.slice(from, valueEnd(cfg, from));
  if (slice[0] && lowerIdent(slice[0]) === 'function') {
    const b = slice.findIndex((x) => x.value === '{');
    return b >= 0 && !alwaysTrue(slice.slice(b + 1, findMatchingDelim(slice, b, '{', '}')));
  }
  const named = slice.find((x) => x.type === 'string' && namedFns.has(x.value));
  return !(named && alwaysTrue(namedFns.get(named.value).bodyTokens));
}

/** PHPUnit / WP test-suite code: a test path, or a class extending a `*TestCase`. Never shipped, never served. */
function isPhpTestCode(filePath, tokens) {
  if (typeof filePath === 'string' && isTestPath(filePath.replace(/\\/g, '/'))) return true;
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

module.exports = {
  collectNonceFlagVars,
  collectNonceFlagVarsFromSources,
  flagsForFunction,
  flagGuardCover,
  allowlistCover,
  collectRestGuardedCallbacks,
  isPhpTestCode,
};

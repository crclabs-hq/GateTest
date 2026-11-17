'use strict';
/**
 * "Is this expression always a JavaScript NUMBER?" — the one definition the SQL
 * splice rule (security.js, through inert-binding.js) asks before it reports a
 * `${limit}` in `... LIMIT ${limit}`.
 *
 * A number's text is digits, `.`, `e`, `+`, `-`, `Infinity` or `NaN`: it cannot
 * carry SQL, whatever fed it. So a value made by `parseInt` / `parseFloat` /
 * `Number` / `Math.<fn>` is clear in a SQL string WITHOUT a range check. The
 * check (`Number.isFinite(n)`, a `Math.min` clamp) only decides which number
 * arrives, and an unchecked `parseInt` that gives NaN yields `LIMIT NaN`, a
 * syntax error and not an injection. What this does NOT clear: the raw input
 * (`req.query.limit`), a string method's result, `String(n)`, a concatenation
 * with anything that is not itself a number.
 *
 * A call to a helper is followed ONE hop, only when the helper's source is in
 * the scanned tree (same file, or a relative import via import-resolve.js) and
 * EVERY `return` of it is provably a number: `clampLimit(raw, dflt, max)`
 * returns `dflt` (a parameter: the caller's argument must itself be a number)
 * or `Math.min(n, max)`. An async function, a generator, a bare `return`, a
 * return of anything else, or a parameter reassigned in the body is "not
 * numeric", and the finding stands.
 */
const { splitTopLevel } = require('./source-strip');

const IDENT = '[A-Za-z_$][\\w$]*';
const NUMBER_RE = /^[+-]?\d+(?:\.\d+)?$/;
const NUMERIC_CALL_RE = /^(?:Number(?:\s*\.\s*parse(?:Int|Float))?|parseInt|parseFloat|Math\s*\.\s*(?:trunc|floor|ceil|round|abs|sign|min|max))\s*\(/;
const CALL_RE = new RegExp(`^(${IDENT})\\s*\\(`);
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Index of the `)` closing the `(` at `open` in `s` (strings skipped), or -1. */
function closeParen(s, open) {
  let depth = 0;
  for (let k = open; k < s.length; k += 1) {
    const ch = s[k];
    if (ch === '"' || ch === "'" || ch === '`') {
      for (k += 1; k < s.length && s[k] !== ch; k += 1) if (s[k] === '\\') k += 1;
    } else if (ch === '(') depth += 1;
    else if (ch === ')' && --depth === 0) return k;
  }
  return -1;
}

/** Index of the `}` closing the `{` at `open` in masked text, or -1. */
function closeBrace(masked, open) {
  let depth = 0;
  for (let k = open; k < masked.length; k += 1) {
    if (masked[k] === '{') depth += 1;
    else if (masked[k] === '}' && --depth === 0) return k;
  }
  return -1;
}

/** `parseInt(x, 10)` as the WHOLE expression (not `parseInt(x) + y`). */
function isNumericCall(e) {
  const m = NUMERIC_CALL_RE.exec(e);
  return Boolean(m) && closeParen(e, m[0].length - 1) === e.length - 1;
}

/** `{ params: [{name, dflt}], body: [start, end) }` of the named plain function, or null. */
function findFunction(raw, masked, name) {
  const n = esc(name);
  const fnRe = new RegExp(`(?<![\\w$.])function\\s+${n}\\s*\\(`);
  const arrowRe = new RegExp(`(?<![\\w$.])(?:const|let|var)\\s+${n}\\s*(?::[^=;]+)?=\\s*(?:function\\s*\\(|\\()`);
  const fn = fnRe.exec(masked);
  const arrow = fn ? null : arrowRe.exec(masked);
  const hit = fn || arrow;
  if (!hit || (fn && /\basync\s*$/.test(masked.slice(0, hit.index)))) return null;
  const open = hit.index + hit[0].length - 1;
  const close = closeParen(masked, open);
  if (close === -1) return null;
  const tail = /^\s*(?::\s*[\w$.<>[\] |]+)?\s*(=>\s*)?\{/.exec(masked.slice(close + 1));
  if (!tail || Boolean(tail[1]) !== Boolean(arrow)) return null;
  const start = close + tail[0].length;
  const end = closeBrace(masked, start - 1);
  if (end === -1) return null;
  const params = splitTopLevel(raw.slice(open + 1, close), ',').map((p) => {
    const m = new RegExp(`^\\s*(${IDENT})\\??\\s*(?::[^=]+)?(?:=\\s*([\\s\\S]+?))?\\s*$`).exec(p);
    return m ? { name: m[1], dflt: m[2] } : { name: null };
  });
  return { params, body: [start, end] };
}

/** Every `return <expr>` of the body as raw text; null when one is bare or none exists. */
function returnExprs(raw, masked, [start, end]) {
  const out = [];
  const re = /(?<![\w$.])return\b/g;
  const body = masked.slice(start, end);
  let m;
  while ((m = re.exec(body)) !== null) {
    const from = start + m.index + m[0].length;
    const stop = masked.slice(from, end).search(/[;\n}]/);
    const expr = raw.slice(from, stop === -1 ? end : from + stop).trim();
    if (!expr) return null;
    out.push(expr);
  }
  return out.length ? out : null;
}

/** A parameter is trustworthy only when the body never reassigns it. */
function paramReassigned(maskedBody, name) {
  return new RegExp(`(?<![\\w$.])${esc(name)}\\s*(?:\\*\\*|<<|>>>?|&&|\\|\\||\\?\\?|[-+*/%&|^])?=(?![=>])|(?:\\+\\+|--)\\s*${esc(name)}\\b|\\b${esc(name)}\\s*(?:\\+\\+|--)`).test(maskedBody);
}

/**
 * Is every return of `def`'s function `name`, called with `argsText`, a number?
 * `callerEnv` judges the caller's arguments. One hop: the helper's own calls to
 * other helpers are not followed.
 */
function helperReturnsNumber(def, name, argsText, callerEnv, depth) {
  const raw = def.lines.join('\n');
  const masked = def.masked.join('\n');
  if (raw.length !== masked.length) return false;
  const fn = findFunction(raw, masked, name);
  if (!fn) return false;
  const rets = returnExprs(raw, masked, fn.body);
  if (!rets) return false;
  const args = argsText.trim() ? splitTopLevel(argsText, ',').map((a) => a.trim()) : [];
  if (args.some((a) => a.startsWith('...'))) return false;
  const body = masked.slice(fn.body[0], fn.body[1]);
  const rawBody = raw.slice(fn.body[0], fn.body[1]);
  const env = {
    helper: () => null,
    ident: (id) => {
      const at = fn.params.findIndex((p) => p.name === id);
      if (at !== -1) {
        if (paramReassigned(body, id)) return false;
        const arg = at < args.length ? args[at] : fn.params[at].dflt;
        return Boolean(arg) && isNumericExpr(arg, at < args.length ? callerEnv : { helper: () => null, ident: () => false }, depth + 1);
      }
      const decls = [...body.matchAll(new RegExp(`\\b(?:const|let|var)\\s+${esc(id)}\\b`, 'g'))];
      const one = new RegExp(`\\bconst\\s+${esc(id)}\\b\\s*(?::[^=;]+)?=\\s*([^;\\n]+)`).exec(rawBody);
      return decls.length === 1 && Boolean(one) && isNumericExpr(one[1].trim(), env, depth + 1);
    },
  };
  return rets.every((r) => isNumericExpr(r, env, depth + 1));
}

/**
 * @param {string} expr
 * @param {{ident: (name: string) => boolean, helper: (name: string) => ({lines: string[], masked: string[], name: string}|null)}} env
 */
function isNumericExpr(expr, env, depth = 0) {
  const e = String(expr).trim();
  if (!e || depth > 3) return false;
  if (NUMBER_RE.test(e) || isNumericCall(e)) return true;
  if (/^[A-Za-z_$][\w$]*$/.test(e)) return Boolean(env.ident(e));
  const call = CALL_RE.exec(e);
  if (!call || closeParen(e, call[0].length - 1) !== e.length - 1 || depth > 0) return false;
  const def = env.helper(call[1]);
  return Boolean(def) && helperReturnsNumber(def, def.name || call[1], e.slice(call[0].length, -1), env, depth);
}

module.exports = { isNumericExpr, isNumericCall };

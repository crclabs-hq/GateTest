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
 * The built-ins count only while the file leaves them alone: a declaration, an
 * import, a parameter, a destructured name or an assignment to `Number`,
 * `parseInt`, `parseFloat` or `Math` anywhere in the file (binding-hygiene.js
 * `nameIsBound`) clears nothing through that name.
 *
 * A call to a helper is followed ONE hop, only when the helper's source is in
 * the scanned tree (same file, or a relative import via import-resolve.js), the
 * helper is defined exactly once and never overridden, and EVERY `return` of it,
 * read to its real end across lines, is provably a number: `clampLimit(raw,
 * dflt, max)` returns `dflt` (a parameter: the caller's argument must itself be a
 * number) or `Math.min(n, max)`. An async function, a generator, a bare `return`, a
 * return of anything else, a parameter reassigned or destructured over, any use
 * of `arguments`, or an end that cannot be read with certainty is "not numeric",
 * and the finding stands.
 */
const { splitTopLevel } = require('./source-strip');
const { nameIsBound, destructuredName, expressionEnd, functionDefinitions, laterOverride, word, esc } = require('./binding-hygiene');

const IDENT = '[A-Za-z_$][\\w$]*';
const NUMBER_RE = /^[+-]?\d+(?:\.\d+)?$/;
const NUMERIC_CALL_RE = /^(Number(?:\s*\.\s*parse(?:Int|Float))?|parseInt|parseFloat|Math\s*\.\s*(?:trunc|floor|ceil|round|abs|sign|min|max))\s*\(/;
const CALL_RE = new RegExp(`^(${IDENT})\\s*\\(`);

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

/** `parseInt(x, 10)` as the WHOLE expression, and the built-in is not shadowed in this file. */
function isNumericCall(e, shadowed) {
  const m = NUMERIC_CALL_RE.exec(e);
  if (!m || closeParen(e, m[0].length - 1) !== e.length - 1) return false;
  return !shadowed(m[1].split('.')[0].trim());
}

/** `{ params: [{name, dflt}], body: [start, end) }` of the ONE plain function called `name`, or null. */
function findFunction(raw, masked, name) {
  const n = esc(name);
  if (functionDefinitions(masked, name) !== 1 || laterOverride(masked, name)) return null;
  const fn = new RegExp(`(?<![\\w$.])function\\s+${n}\\s*\\(`).exec(masked);
  const arrow = fn ? null : new RegExp(`(?<![\\w$.])(?:const|let|var)\\s+${n}\\s*(?::[^=;]+)?=\\s*(?:function\\s*\\(|\\()`).exec(masked);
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

/** Every `return <expr>` of the body as raw text, each read to its end; null when one is bare, unreadable, or none exists. */
function returnExprs(raw, masked, [start, end]) {
  const out = [];
  const re = /(?<![\w$.])return\b/g;
  const body = masked.slice(start, end);
  let m;
  while ((m = re.exec(body)) !== null) {
    const from = start + m.index + m[0].length;
    const stop = expressionEnd(masked, from, end);
    if (stop === -1) return null;
    const expr = raw.slice(from, stop).trim();
    if (!expr) return null;
    out.push(expr);
  }
  return out.length ? out : null;
}

/** Is a parameter of the body rebound, assigned (also destructured), iterated into, or reached through `arguments`? */
function paramTainted(body, name) {
  const n = esc(name);
  return new RegExp(`(?<![\\w$.])${n}\\s*(?:\\*\\*|<<|>>>?|&&|\\|\\||\\?\\?|[-+*/%&|^])?=(?![=>])|(?:\\+\\+|--)\\s*${n}\\b|\\b${n}\\s*(?:\\+\\+|--)`).test(body)
    || new RegExp(`\\bfor\\s*\\(\\s*(?:(?:const|let|var)\\s+)?${n}\\s+(?:of|in)\\b`).test(body)
    || new RegExp(`\\b(?:const|let|var|function|class|catch)\\s*\\(?\\s*${n}\\b|${word(name)}\\s*=>|\\([^()]*${word(name)}[^()]*\\)\\s*=>`).test(body)
    || destructuredName(body, name);
}

/** The initialiser (raw text, read to its end) of the ONE `const id = ...` of the body, or null. */
function localConst(raw, masked, body, id) {
  const n = esc(id);
  const decls = [...masked.slice(body[0], body[1]).matchAll(new RegExp(`\\b(?:const|let|var)\\s+${n}\\b`, 'g'))];
  if (decls.length !== 1 || destructuredName(masked.slice(body[0], body[1]), id)) return null;
  const m = new RegExp(`\\bconst\\s+${n}\\b\\s*(?::[^=;\\n]+)?=(?!=)\\s*`).exec(masked.slice(body[0], body[1]));
  if (!m) return null;
  const from = body[0] + m.index + m[0].length;
  const stop = expressionEnd(masked, from, body[1]);
  return stop === -1 ? null : raw.slice(from, stop).trim();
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
  const body = masked.slice(fn.body[0], fn.body[1]);
  if (/(?<![\w$.])arguments\b/.test(body)) return false;
  const rets = returnExprs(raw, masked, fn.body);
  if (!rets) return false;
  const args = argsText.trim() ? splitTopLevel(argsText, ',').map((a) => a.trim()) : [];
  if (args.some((a) => a.startsWith('...'))) return false;
  const none = { helper: () => null, ident: () => false, shadowed: () => true };
  const env = {
    helper: () => null,
    shadowed: (id) => nameIsBound(masked, id, raw),
    ident: (id) => {
      const at = fn.params.findIndex((p) => p.name === id);
      if (at !== -1) {
        if (paramTainted(body, id)) return false;
        const arg = at < args.length ? args[at] : fn.params[at].dflt;
        return Boolean(arg) && isNumericExpr(arg, at < args.length ? callerEnv : { ...none, shadowed: env.shadowed }, depth + 1);
      }
      const init = localConst(raw, masked, fn.body, id);
      return init !== null && isNumericExpr(init, env, depth + 1);
    },
  };
  return rets.every((r) => isNumericExpr(r, env, depth + 1));
}

/**
 * @param {string} expr
 * @param {{ident: (name: string) => boolean, shadowed: (name: string) => boolean, helper: (name: string) => ({lines: string[], masked: string[], name: string}|null)}} env
 */
function isNumericExpr(expr, env, depth = 0) {
  const e = String(expr).trim();
  if (!e || depth > 3) return false;
  if (NUMBER_RE.test(e) || isNumericCall(e, env.shadowed)) return true;
  if (/^[A-Za-z_$][\w$]*$/.test(e)) return Boolean(env.ident(e));
  const call = CALL_RE.exec(e);
  if (!call || closeParen(e, call[0].length - 1) !== e.length - 1 || depth > 0) return false;
  const def = env.helper(call[1]);
  return Boolean(def) && helperReturnsNumber(def, def.name || call[1], e.slice(call[0].length, -1), env, depth);
}

module.exports = { isNumericExpr, isNumericCall };

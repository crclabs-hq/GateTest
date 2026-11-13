'use strict';
/**
 * Does a constant (non-request) prefix come BEFORE the request value inside the
 * expression that builds the path? Only then can an absolute value
 * (`/etc/passwd`, `C:\x`) not take over the whole path.
 *
 *   '/data/' + v      root + '/' + v      `${root}/${v}`      path.join(root, v)
 *   path.join(__dirname, 'public', v)                           -> prefixed
 *   v                  v + '/x'           `${v}/x`            path.join(v, 'x')
 *   path.join(dir, v)  with dir from the request                -> NOT prefixed
 *
 * The test is positional: a request-derived expression anywhere before the
 * value, or nothing at all before it, means the value is not prefixed.
 * (An alias of request data used as the prefix is not seen: a limitation.)
 */

const { REQUEST_DATA_RE, esc } = require('./guard-text');

/** Index of the value's first occurrence on the masked line, as a regex source tolerant of spaces around dots. */
function valueRegex(expr) {
  return new RegExp(esc(expr).replace(/\\\./g, '\\s*\\.\\s*'));
}

/**
 * Walk back from the value to the start of its own argument and to the
 * enclosing call's opening parenthesis.
 * @returns {{argStart: number, open: number, template: number}}
 */
function enclosing(code, at) {
  let depth = 0;
  let argStart = -1;
  let template = -1;
  for (let k = at - 1; k >= 0; k--) {
    const ch = code[k];
    if (ch === ')' || ch === ']' || ch === '}') depth++;
    else if (ch === '(' || ch === '[' || ch === '{') {
      if (depth === 0 && ch === '{' && code[k - 1] === '$') { continue; } // the value's own `${` hole
      if (depth === 0) return { argStart: argStart === -1 ? k + 1 : argStart, open: ch === '(' ? k : -1, template };
      depth--;
    } else if (ch === ',' && depth === 0 && argStart === -1) argStart = k + 1;
    else if (ch === '`' && depth === 0 && template === -1) template = k + 1;
  }
  return { argStart: argStart === -1 ? 0 : argStart, open: -1, template };
}

/**
 * @param {string} code masked sink line (strings blanked, offsets preserved)
 * @param {string} raw the same line, unmasked
 * @param {string} expr the request expression (normalised, e.g. `req.query.name`)
 */
function valueIsPrefixed(code, raw, expr) {
  const hit = valueRegex(expr).exec(code);
  if (!hit) return false;
  let at = hit.index;
  // A value passed straight through a wrapper (path.normalize(v), String(v)) is judged where the wrapper sits.
  for (let hops = 0; hops < 6; hops++) {
    const { argStart, open, template } = enclosing(code, at);
    const callee = open > 0 ? /([\w$.]+)\s*$/.exec(code.slice(0, open)) : null;
    const isJoin = !!callee && /(?:^|\.)join$/.test(callee[1]);
    // join: everything from its `(` to the value; otherwise the value's own argument (or template).
    const from = isJoin ? open + 1 : (template !== -1 && template > argStart ? template : argStart);
    const before = raw.slice(from, at).replace(/\$\{\s*$/, '');
    if (before.trim() !== '' || isJoin) return before.trim() !== '' && !REQUEST_DATA_RE.test(before);
    if (!callee) return false;
    at = open - callee[1].length;
  }
  return false;
}

module.exports = { valueIsPrefixed };

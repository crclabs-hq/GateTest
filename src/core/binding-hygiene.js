'use strict';
/**
 * Text questions the numeric proof (numeric-binding.js, inert-binding.js) asks
 * of MASKED source (strings and comments blanked, offsets shared with the raw
 * text). Every answer leans the same way: when the text cannot be read with
 * certainty, the caller treats the value as NOT a number and the finding stands.
 */
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const word = (n) => `(?<![\\w$.])${esc(n)}(?![\\w$])`;

/**
 * Is `name` bound by this file in ANY form: declared (`const/let/var/function/class/import`),
 * a parameter, a destructured name, an import specifier, an assignment target, a catch binding?
 * A built-in (`Number`, `parseInt`, `Math`) is only the built-in when the file never says
 * more about the bare name than calling it (`name(`) or reading a member (`name.`).
 */
function nameIsBound(masked, name, raw = masked) {
  const n = esc(name);
  if (!builtinsTrusted(masked, name, raw) || builtinWritten(masked, name)) return true;
  if (new RegExp(`\\b(?:function|class|const|let|var|import|catch)\\s*\\*?\\s*\\(?\\s*${n}\\b`).test(masked)) return true;
  return new RegExp(`${word(name)}(?!\\s*[(.])`).test(masked);
}

const GLOBALS = 'globalThis|window|global|self';
const ASSIGN = '(?:\\*\\*|<<|>>>?|&&|\\|\\||\\?\\?|[-+*/%&|^])?=(?![=>])';

/**
 * Any WRITE to `name` or to what hangs off it: `<global>.name =`, `<global>[..] =`, `name.member =`
 * (any assignment operator), `name[..] =`, `delete name...`, and `Object.defineProperty/-ies/assign/
 * setPrototypeOf` or `Reflect.set/defineProperty/setPrototypeOf/deleteProperty` aimed at `name`,
 * `name.prototype` or a global object. Strings are blanked in masked text, so a bracket key is read as
 * "some key". Over-reports (a member write on `Math` that changes nothing): the finding stands.
 */
function builtinWritten(masked, name) {
  const n = esc(name);
  const reach = `(?:(?:${GLOBALS})\\s*\\.\\s*)?${n}`;
  const writes = [
    `(?<![\\w$])(?:${GLOBALS})\\s*(?:\\.\\s*${n}\\b|\\[[^\\]]*\\])\\s*${ASSIGN}`,
    `(?<![\\w$.])${n}\\s*(?:\\.\\s*[\\w$]+|\\[[^\\]]*\\])+\\s*${ASSIGN}`,
    `(?<![\\w$])${reach}\\s*\\.\\s*[\\w$]+\\s*\\.\\s*[\\w$]+\\s*${ASSIGN}`,
    `\\bdelete\\s+${reach}\\b`,
    `\\bdelete\\s+(?:${GLOBALS})\\s*\\[`,
    `\\b(?:Object\\s*\\.\\s*(?:defineProperty|defineProperties|assign|setPrototypeOf)|Reflect\\s*\\.\\s*(?:set|defineProperty|setPrototypeOf|deleteProperty))\\s*\\(\\s*(?:(?:${GLOBALS})\\b|${n}\\b)`,
  ];
  return writes.some((w) => new RegExp(w).test(masked));
}

// What may follow `<global>.member` for it to be a plain READ: a call, a closer, a comparison, a logical operator.
const READ_AFTER = /^(?:\(|[),;}\]:?]|[=!]==?(?!>)|&&|\|\||\?\?|$)/;
// Anything that can reach or rewrite the global object, or run text as code, without naming a built-in.
const REACH = /(?<![\w$])(?:eval|Function)(?![\w$])|(?<![\w$.])(?:Proxy|with)\b(?!\s*:)|(?<![\w$])Reflect\s*\.|\bObject\s*\.\s*(?:defineProperty|defineProperties|assign|setPrototypeOf)\b|\brun(?:InThisContext|InContext|InNewContext)\b/;

/**
 * Text that becomes code or reaches the Function constructor without the word `eval` or `Function`
 * standing in a call position: ANY `constructor` token (a class member definition `constructor(` at the
 * start of a member is the one exception: it defines, never reads), a quoted key `['constructor']` /
 * `["eval"]` / `["Function"]` (strings are blanked in `masked`, so `raw` is read for these), and a
 * `setTimeout` / `setInterval` whose first argument is a string or template literal.
 */
function codeAsText(masked, raw) {
  for (const m of masked.matchAll(/(?<![\w$])constructor(?![\w$])/g)) {
    const before = masked.slice(0, m.index).trimEnd();
    const definition = (before === '' || /[{};]$/.test(before)) && /^\s*\(/.test(masked.slice(m.index + 11));
    if (!definition) return true;
  }
  return /\[\s*(['"`])\s*(?:eval|Function|constructor)\s*\1\s*\]/.test(raw)
    || /(?<![\w$])(?:setTimeout|setInterval)\s*\(\s*['"`]/.test(masked);
}

/**
 * The inverted rule (round 3 of the review): `Number`, `parseInt`, `parseFloat` and `Math` are the real
 * built-ins only in a file where nothing can plausibly rewrite them. NOT trusted when the file has
 *  - a global object (`globalThis`, `window`, `global`, `self`) as anything but a plain member READ
 *    (`window.fetch(`): an alias, an argument, `typeof window`, `g[..]`, a write target, a for-of or
 *    destructuring target; a bare `this` or `this[..]` (an alias or an argument; `this.x` stays fine, a
 *    write to `this.Number` is caught by the next rule);
 *  - the name as anything but a callee (`Number(`) or a `.member(` call: `.Number` on anything else,
 *    an argument, an alias, an array element, `Math.PI`;
 *  - `eval`, `Function(`, `new Function`, `with`, `Proxy`, `Reflect.`, `Object.defineProperty/-ies/assign/
 *    setPrototypeOf`, `.constructor(` or a vm `run...Context`.
 * Over-fires on unusual files, which is the safe side: the finding stands.
 */
function builtinsTrusted(masked, name, raw = masked) {
  if (REACH.test(masked) || codeAsText(masked, raw)) return false;
  for (const m of masked.matchAll(new RegExp(`(?<![\\w$.])(?:${GLOBALS})\\b`, 'g'))) {
    const rest = masked.slice(m.index + m[0].length);
    const member = /^\s*\.\s*[\w$]+/.exec(rest);
    if (!member || !READ_AFTER.test(rest.slice(member[0].length).trimStart())) return false;
  }
  for (const m of masked.matchAll(/(?<![\w$.])this\b/g)) {
    if (!/^\s*\.\s*[\w$]/.test(masked.slice(m.index + 4))) return false;
  }
  const n = esc(name);
  for (const m of masked.matchAll(new RegExp(`(?<![\\w$])${n}(?![\\w$])`, 'g'))) {
    const rest = masked.slice(m.index + m[0].length);
    const dotted = masked[m.index - 1] === '.' || /\.\s*$/.test(masked.slice(Math.max(0, m.index - 4), m.index));
    const ok = dotted ? /^\s*\(/.test(rest) : /^\s*\(|^\s*\.\s*[\w$]+\s*\(/.test(rest);
    if (!ok) return false;
  }
  return true;
}

/** Index of the bracket closing the `{`/`[` at `open`, or -1. */
function closeGroup(masked, open) {
  const pair = { '{': '}', '[': ']' }[masked[open]];
  let depth = 0;
  for (let k = open; k < masked.length; k += 1) {
    if (masked[k] === masked[open]) depth += 1;
    else if (masked[k] === pair && --depth === 0) return k;
  }
  return -1;
}

/**
 * Does `name` sit inside a `{...}` / `[...]` group that is bound or assigned to: after
 * `const/let/var`, before `=` (a destructuring assignment), before `of`/`in`, or in a parameter
 * list shape (`(` or `,` before, `)` or `,` after)? Over-reports object and array literals.
 */
function destructuredName(masked, name) {
  const w = new RegExp(word(name));
  for (let k = 0; k < masked.length; k += 1) {
    if (masked[k] !== '{' && masked[k] !== '[') continue;
    const end = closeGroup(masked, k);
    if (end === -1 || !w.test(masked.slice(k + 1, end))) continue;
    const before = masked.slice(Math.max(0, k - 12), k).trimEnd();
    const after = masked.slice(end + 1, end + 12).trimStart();
    if (/(?:const|let|var|for\s*\(|\(|,)$/.test(before) && /^(?:=(?![=>])|of\b|in\b|\)|,)/.test(after)) return true;
    if (/^=(?![=>])/.test(after)) return true;
  }
  return false;
}

const CONT_END = /[-+*/%&|^?:,=<>.([!~]$/;
const CONT_START = /^(?:[-+*/%&|^?:,=<>.)\]([`]|instanceof\b|in\b)/;

/**
 * End index (exclusive) of the expression that starts at `from` in masked text, read across lines:
 * a `;` or a closing bracket at depth 0, or a newline where neither side continues the expression.
 * -1 when the end is uncertain (empty, unbalanced, a bare `return`).
 */
function expressionEnd(masked, from, limit) {
  let depth = 0;
  for (let k = from; k < limit; k += 1) {
    const ch = masked[k];
    if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch)) { if (depth === 0) return k; depth -= 1; }
    else if (depth === 0 && ch === ';') return k;
    else if (depth === 0 && ch === '\n') {
      const before = masked.slice(from, k).trimEnd();
      if (!before) return -1;
      if (!CONT_END.test(before) && !CONT_START.test(masked.slice(k, limit).trimStart())) return k;
    }
  }
  return depth === 0 && masked.slice(from, limit).trim() ? limit : -1;
}

/** How many times `name` is defined as a function (`function name(` / `const name = (` / `= function`). */
function functionDefinitions(masked, name) {
  const n = esc(name);
  const re = new RegExp(`(?<![\\w$.])function\\s*\\*?\\s*${n}\\s*\\(|(?<![\\w$.])(?:const|let|var)\\s+${n}\\b\\s*(?::[^=;]+)?=`, 'g');
  return [...masked.matchAll(re)].length;
}

/** Any assignment to `name`, `exports.name` or `module.exports.name` OTHER than a `const/let/var` declaration. */
function laterOverride(masked, name) {
  const n = esc(name);
  const exp = new RegExp(`(?<![\\w$])(?:module\\s*\\.\\s*)?exports\\s*\\.\\s*${n}\\s*=(?![=>])|(?<![\\w$])(?:module\\s*\\.\\s*)?exports\\s*\\[\\s*['"\`]${n}['"\`]\\s*\\]\\s*=(?![=>])`);
  if (exp.test(masked) || /\bObject\s*\.\s*(?:assign|defineProperty)\s*\(\s*(?:module\s*\.\s*)?exports\b/.test(masked)) return true;
  const assign = new RegExp(`(?<![\\w$.])${n}\\s*(?:\\*\\*|<<|>>>?|&&|\\|\\||\\?\\?|[-+*/%&|^])?=(?![=>])`, 'g');
  for (const m of masked.matchAll(assign)) {
    if (!/\b(?:const|let|var)\s+$/.test(masked.slice(Math.max(0, m.index - 8), m.index))) return true;
  }
  return false;
}

module.exports = { nameIsBound, destructuredName, expressionEnd, functionDefinitions, laterOverride, word, esc };

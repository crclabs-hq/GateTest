'use strict';
/**
 * "Can this identifier hold anything but a number or a fixed string?" —
 * answered from the declaration visible above the use, never guessed.
 *
 * The SQL-splice rule (security.js) clears a `${name}` hole only when the name
 * is provably inert:
 *
 *   for (let i = 0; i < count; i++) {          // a numeric loop counter
 *     const dbName = `prisma_rec_${i}`;         // a const built from inert parts
 *     await client.query(`DROP DATABASE IF EXISTS ${dbName}`);
 *   }
 *
 * (prisma packages/1-framework/3-tooling/cli/scripts/record.ts:431-436, 448).
 * A parameter, a `let` that is reassigned, a destructured field, a function
 * result — anything this walk cannot read as inert — is NOT inert, so the
 * finding stands. The default answer is "not inert": a wrong "inert" is a
 * silenced injection, a wrong "not inert" is the finding the rule always gave.
 *
 * Scope is read from brace depth on the MASKED lines (strings and comments
 * blanked): a declaration inside a block that has already closed above the
 * use is invisible to it, and so is the same name in a sibling function.
 */
const { STATIC_LITERAL } = require('./static-literal');
const { sanitisedKind, holeIsSanitised } = require('./sql-sanitizers');
const { splitTopLevel } = require('./source-strip');
const { isNumericExpr } = require('./numeric-binding');
const { nameIsBound } = require('./binding-hygiene');

const LOOKBACK = 150;
const MAX_DEPTH = 4;
const IDENT_RE = /^[A-Za-z_$][\w$]*$/;
const NUMBER_RE = /^\d+(?:\.\d+)?$/;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** `for (let i = 0; …; i++)` — an integer counter stepped by ++/--/+=N. */
function counterRe(id) {
  const n = esc(id);
  return new RegExp(`\\bfor\\s*\\(\\s*(?:let|var)\\s+${n}\\s*=\\s*\\d+\\s*;[^;]*;\\s*(?:${n}\\s*(?:\\+\\+|--|[+-]=\\s*\\d+)|(?:\\+\\+|--)\\s*${n})\\s*\\)`);
}

function declRe(id) {
  return new RegExp(`(?:^|[;{}(\\s])(const|let|var)\\s+${esc(id)}\\b\\s*(?::[^=;]+)?=\\s*([^;]*?)\\s*;?\\s*$`);
}

/**
 * Does the USE line itself (re)bind `ident`? The walk reads declarations above
 * the use; a binding on the use's own line — `{ let i = req.query.x; db.query(…${i}) }`,
 * `(req, res) => { const i = req.query.id; … }`, `catch (i)`, `i += x` — is
 * invisible to it, and would let a counter two lines up vouch for a value that
 * is not the counter. Over-reports (any `let/const/var` declarator or destructuring naming it, any
 * parameter list, any assignment operator): an over-report only withholds the
 * exemption (review of #6803).
 */
function lineBindsName(code, ident) {
  const n = esc(ident);
  const w = `(?<![\\w$.])${n}(?![\\w$])`;
  return new RegExp(`\\b(?:const|let|var)\\s+(?:[^=;]*[,{\\[]\\s*)?${w}\\s*(?:[=,;:}\\]]|$)`).test(code)
    || new RegExp(`${w}\\s*(?:\\*\\*|<<|>>>?|&&|\\|\\||\\?\\?|[-+*/%&|^])?=(?!=)`).test(code)
    || new RegExp(`\\(\\s*[^()]*${w}[^()]*\\)\\s*=>`).test(code)
    || new RegExp(`${w}\\s*=>`).test(code)
    || new RegExp(`\\b(?:function|catch)\\b[^()]*\\([^()]*${w}[^()]*\\)`).test(code)
    || new RegExp(`\\bfor\\s*\\(\\s*(?:const|let|var)?\\s*[^;)]*${w}[^;)]*\\b(?:of|in)\\b`).test(code);
}

/**
 * A declaration line is a COMPLETE statement only when it ends in `;` or the
 * next statement-bearing line cannot continue it. `const name = "a"` followed
 * by `+ req.query.x;` declares `name` as input (review of #6803).
 */
const CONTINUATION_RE = /^[-+*/%.?:,&|=<>^([`]/;
function declIsComplete(rawLines, maskedLines, l) {
  const own = (maskedLines[l] || '').trimEnd();
  if (own.endsWith(';')) return true;
  if (/[-+*/%.?:,&|=<>^([`]$/.test(own)) return false;
  for (let k = l + 1; k < maskedLines.length && k < l + 8; k += 1) {
    const next = (maskedLines[k] || '').trim();
    if (!next) continue;
    return !CONTINUATION_RE.test(next);
  }
  return true;
}

/**
 * A line that mentions the name only inside `${…}` holes is a USE of it (the
 * next query in the same loop), not a place it was bound — walk past it. Any
 * other mention (a parameter list, a destructuring, a `let`) is a binding site
 * the walk must judge, and judging it as anything but an inert const is "no".
 */
function onlyInTemplateHoles(code, word) {
  const outside = code.replace(/\$\{[^{}]*\}/g, ' ');
  return !word.test(outside);
}

/**
 * Split `a ? b : c` at depth 0 (outside strings/templates). Null when `e` is
 * not a conditional. A `?.`, `??` or a `?` that is a TS optional marker never
 * splits: only a `?` followed later by a depth-0 `:` does.
 */
function splitTernary(e) {
  let depth = 0;
  let q = -1;
  let nested = 0;
  for (let k = 0; k < e.length; k += 1) {
    const ch = e[k];
    if (ch === '"' || ch === "'" || ch === '`') {
      for (k += 1; k < e.length && e[k] !== ch; k += 1) if (e[k] === '\\') k += 1;
    } else if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    else if (depth === 0 && ch === '?' && e[k + 1] !== '.' && e[k + 1] !== '?' && e[k - 1] !== '?') {
      if (q === -1) q = k; else nested += 1;
    } else if (depth === 0 && ch === ':' && q !== -1) {
      if (nested > 0) nested -= 1;
      else return [e.slice(0, q), e.slice(q + 1, k), e.slice(k + 1)];
    }
  }
  return null;
}

/**
 * Is the expression `expr` made only of fixed strings, numbers, inert
 * identifiers, sanitising calls, a conditional between such parts, or the
 * join of a clause array that only ever receives such parts (recursively)?
 * `at` is the line index it appears on.
 */
function exprIsInert(rawLines, maskedLines, at, expr, depth, self) {
  const e = expr.trim();
  if (!e) return false;
  if (NUMBER_RE.test(e) || STATIC_LITERAL.test(e)) return true;
  if (self && e === self) return true;
  if (IDENT_RE.test(e)) return depth < MAX_DEPTH && bindingIsInert(rawLines, maskedLines, at, e, depth + 1);
  if (e.startsWith('`') && e.endsWith('`')) {
    const holes = [...e.matchAll(/\$\{([^{}]*)\}/g)];
    if (/\$\{[^{}]*\{/.test(e)) return false; // nested braces: do not guess
    // A hole is clear when inert, or a sanitising call the slot it sits in allows.
    return holes.every((h) => exprIsInert(rawLines, maskedLines, at, h[1], depth, self)
      || holeIsSanitised(e, h.index, h.index + h[0].length, h[1]));
  }
  const t = splitTernary(e);
  if (t) return [t[1], t[2]].every((b) => exprIsInert(rawLines, maskedLines, at, b, depth, self));
  const join = /^([A-Za-z_$][\w$]*)\s*\.\s*join\s*\(\s*((?:'[^']*'|"[^"]*"))\s*\)$/.exec(e);
  if (join) return depth < MAX_DEPTH && clauseListIsFixed(rawLines, maskedLines, at, join[1]);
  return false;
}

/**
 * Lines where `ident` is mentioned as a whole word, from its declaration line
 * `from` to the end of the block that declaration sits in (so a same-named
 * variable in a sibling function is never read), at most 2*LOOKBACK lines.
 */
function mentions(maskedLines, from, ident) {
  const word = new RegExp(`(?<![\\w$.])${esc(ident)}(?![\\w$])`);
  const out = [];
  let depth = 0;
  const end = Math.min(maskedLines.length, from + 2 * LOOKBACK);
  for (let l = from; l < end; l += 1) {
    const code = maskedLines[l] || '';
    if (word.test(code)) out.push(l);
    for (const ch of code) { if (ch === '{') depth += 1; else if (ch === '}') depth -= 1; }
    if (depth < 0) break;
  }
  return out;
}

/** The nearest line at or above `at` that matches `re` on the raw text, or -1. */
function declLineAbove(rawLines, at, re) {
  for (let l = at; l >= Math.max(0, at - LOOKBACK); l -= 1) if (re.test(rawLines[l] || '')) return l;
  return -1;
}

/**
 * `const clauses: string[] = []` that only ever receives fixed fragments
 * (`clauses.push("ts >= ?")`) and is otherwise only read (`.length`, `.join`):
 * its join is a fixed-fragment string, the query-builder shape that keeps every
 * value in a bound parameter (prisma/bun sqlite stores, Tallrig 2026-10-31).
 */
function clauseListIsFixed(rawLines, maskedLines, at, ident) {
  const n = esc(ident);
  const decl = new RegExp(`\\bconst\\s+${n}\\b\\s*(?::[^=;]+)?=\\s*\\[(.*)\\]\\s*;?\\s*$`);
  const push = new RegExp(`(?<![\\w$.])${n}\\s*\\.\\s*push\\s*\\(`, 'g');
  const read = new RegExp(`(?<![\\w$.])${n}\\s*\\.\\s*(?:length|join)\\b`, 'g');
  const from = declLineAbove(rawLines, at, decl);
  if (from === -1) return false;
  const fixed = (l, e) => exprIsInert(rawLines, maskedLines, l, e, MAX_DEPTH - 1);
  let declared = false;
  for (const l of mentions(maskedLines, from, ident)) {
    const raw = rawLines[l] || '';
    const d = decl.exec(raw);
    if (d) {
      // The initial elements are judged like pushed ones: `['archived_at IS NULL']`.
      if (declared || splitTopLevel(d[1], ',').some((e) => e.trim() && !fixed(l, e))) return false;
      declared = true;
      continue;
    }
    // Every `name.push(<one fixed fragment>)` on the line (an `if (q) { name.push(..); }` too) is a write the
    // list may take; what is left after blanking them and the reads must not name the list at all.
    let rest = maskedLines[l];
    for (const p of [...rest.matchAll(push)].reverse()) {
      const open = p.index + p[0].length - 1;
      const close = rest.indexOf(')', open);
      const arg = raw.slice(open + 1, close);
      if (close === -1 || /[()]/.test(rest.slice(open + 1, close)) || splitTopLevel(arg, ',').length !== 1 || !fixed(l, arg)) return false;
      rest = rest.slice(0, p.index) + ' '.repeat(close + 1 - p.index) + rest.slice(close + 1);
    }
    rest = rest.replace(read, ' ');
    if (new RegExp(`(?<![\\w$.])${n}(?![\\w$])`).test(rest)) return false;
  }
  return declared;
}

/**
 * `let where = "1=1"` that is only ever re-assigned fixed fragments
 * (`where = \`${where} AND k > ?\``, `where += " AND x = ?"`): it can only hold
 * a concatenation of the author's own strings.
 */
function accumulatorIsFixed(rawLines, maskedLines, at, ident, from) {
  const n = esc(ident);
  const decl = new RegExp(`\\blet\\s+${n}\\b\\s*(?::[^=;]+)?=\\s*([^;]*?)\\s*;?\\s*$`);
  const assign = new RegExp(`^\\s*${n}\\s*(\\+?=)\\s*([^;]*?)\\s*;?\\s*$`);
  let declared = false;
  for (const l of mentions(maskedLines, from, ident)) {
    const raw = rawLines[l] || '';
    const d = decl.exec(raw);
    if (d) {
      if (declared || !declIsComplete(rawLines, maskedLines, l) || !exprIsInert(rawLines, maskedLines, l, d[1], MAX_DEPTH - 1, ident)) return false;
      declared = true;
      continue;
    }
    const a = assign.exec(raw);
    if (a && declIsComplete(rawLines, maskedLines, l) && exprIsInert(rawLines, maskedLines, l, a[2], MAX_DEPTH - 1, ident)) continue;
    // A bare read of the name (`${where}`, `query(where)`) is fine; a write is not.
    const code = maskedLines[l] || '';
    if (lineBindsName(code, ident) && l !== at) return false;
  }
  return declared;
}

/**
 * True when `ident`, as read on line index `at`, is provably a number or a
 * fixed string. See the module comment for what "provably" means.
 * @param {string[]} rawLines
 * @param {string[]} maskedLines  same length, strings/comments blanked
 * @param {number} at
 * @param {string} ident
 */
function bindingIsInert(rawLines, maskedLines, at, ident, depth = 0) {
  if (!IDENT_RE.test(ident)) return false;
  const word = new RegExp(`(?<![\\w$.])${esc(ident)}(?![\\w$])`);
  const counter = counterRe(ident);
  const decl = declRe(ident);

  if (lineBindsName(maskedLines[at] || '', ident)) return false;

  let level = 0; // unmatched `}` seen while walking up
  let min = 0;   // lowest level reached: the innermost enclosing block
  const stop = Math.max(0, at - LOOKBACK);
  for (let l = at - 1; l >= stop; l -= 1) {
    const code = maskedLines[l] || '';
    const visible = level === min;
    if (visible && word.test(code) && !onlyInTemplateHoles(code, word)) {
      if (counter.test(code)) return true;
      const m = decl.exec(rawLines[l] || '');
      // Only `const`: a `let`/`var` may be reassigned between here and the use.
      if (m && m[1] === 'const') return declIsComplete(rawLines, maskedLines, l) && exprIsInert(rawLines, maskedLines, l, m[2], depth);
      // A `let` that is only ever given fixed fragments is the same promise.
      return accumulatorIsFixed(rawLines, maskedLines, at, ident, l);
    }
    // Walk the line right to left: a `}` enters a closed block, a `{` leaves
    // one (the opener of the block the use sits in).
    for (let k = code.length - 1; k >= 0; k -= 1) {
      if (code[k] === '}') level += 1;
      else if (code[k] === '{') { level -= 1; if (level < min) min = level; }
    }
  }
  return false;
}

/** `{ expr, line }` of the nearest visible COMPLETE `const ident = expr` above `at`, else null. */
function visibleConstInit(rawLines, maskedLines, at, ident) {
  if (!IDENT_RE.test(ident) || lineBindsName(maskedLines[at] || '', ident)) return null;
  const word = new RegExp(`(?<![\\w$.])${esc(ident)}(?![\\w$])`);
  const decl = declRe(ident);
  let level = 0;
  let min = 0;
  for (let l = at - 1; l >= Math.max(0, at - LOOKBACK); l -= 1) {
    const code = maskedLines[l] || '';
    if (level === min && word.test(code) && !onlyInTemplateHoles(code, word)) {
      const m = decl.exec(rawLines[l] || '');
      if (!m || m[1] !== 'const' || !declIsComplete(rawLines, maskedLines, l)) return null;
      // Any other mention between the declaration and the use (a multi-line destructuring or a
      // parameter of a nested function that rebinds the name) and the declaration is not trusted.
      const between = maskedLines.slice(l + 1, at).join('\n').replace(new RegExp(`\\$\\{\\s*${esc(ident)}\\s*\\}`, 'g'), ' ');
      return word.test(between) ? null : { expr: m[2], line: l };
    }
    for (let k = code.length - 1; k >= 0; k -= 1) {
      if (code[k] === '}') level += 1;
      else if (code[k] === '{') { level -= 1; if (level < min) min = level; }
    }
  }
  return null;
}

/**
 * The quoting kind ('ident' | 'literal' | 'mixed') of `ident` when its nearest
 * visible declaration is `const ident = <one sanitising call>`, else null. The
 * caller decides whether the slot it interpolates into allows that kind.
 */
function bindingSanitisedKind(rawLines, maskedLines, at, ident) {
  const d = visibleConstInit(rawLines, maskedLines, at, ident);
  return d ? sanitisedKind(d.expr) : null;
}

/**
 * Is `expr` (as read on line `at`) always a number: `parseInt(..)`, a const bound to one, or a call to a
 * helper whose every return is one (src/core/numeric-binding.js)? `helper(name)` resolves a callee's source.
 */
const fileText = new WeakMap();
function exprIsNumeric(rawLines, maskedLines, at, expr, helper = () => null, depth = 0) {
  if (!fileText.has(maskedLines)) fileText.set(maskedLines, maskedLines.join('\n'));
  const env = {
    helper,
    shadowed: (id) => nameIsBound(fileText.get(maskedLines), id),
    ident: (id) => {
      const d = depth < MAX_DEPTH && visibleConstInit(rawLines, maskedLines, at, id);
      return Boolean(d) && exprIsNumeric(rawLines, maskedLines, d.line, d.expr, helper, depth + 1);
    },
  };
  return isNumericExpr(expr, env);
}

/** `exprIsInert` for a `${expr}` hole read on line `at` (a name, a ternary of fixed parts, a fixed clause list's join). */
function holeIsInert(rawLines, maskedLines, at, expr) {
  return exprIsInert(rawLines, maskedLines, at, expr, 0);
}

module.exports = { bindingIsInert, bindingSanitisedKind, exprIsNumeric, holeIsInert };

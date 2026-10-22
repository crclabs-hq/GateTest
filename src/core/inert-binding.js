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
 * Is the expression `expr` made only of fixed strings, numbers and inert
 * identifiers (recursively)? `at` is the line index it appears on.
 */
function exprIsInert(rawLines, maskedLines, at, expr, depth) {
  const e = expr.trim();
  if (!e) return false;
  if (NUMBER_RE.test(e) || STATIC_LITERAL.test(e)) return true;
  if (IDENT_RE.test(e)) return depth < MAX_DEPTH && bindingIsInert(rawLines, maskedLines, at, e, depth + 1);
  if (e.startsWith('`') && e.endsWith('`')) {
    const holes = [...e.matchAll(/\$\{([^{}]*)\}/g)].map((m) => m[1]);
    if (/\$\{[^{}]*\{/.test(e)) return false; // nested braces: do not guess
    return holes.every((h) => exprIsInert(rawLines, maskedLines, at, h, depth));
  }
  return false;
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
      return Boolean(m) && m[1] === 'const' && declIsComplete(rawLines, maskedLines, l) && exprIsInert(rawLines, maskedLines, l, m[2], depth);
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

module.exports = { bindingIsInert };

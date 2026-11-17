'use strict';
/**
 * Line-level readers the inert-binding walk shares (a declaration's shape, whether a use line
 * rebinds the name, whether a declaration is a complete statement, a ternary split). Pure text
 * functions over raw and masked lines; the judgement lives in inert-binding.js.
 */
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

module.exports = { counterRe, declRe, lineBindsName, declIsComplete, onlyInTemplateHoles, splitTernary };

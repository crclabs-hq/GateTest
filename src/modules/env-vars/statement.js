'use strict';
/**
 * Where the statement holding a read begins and what leaves a block. Both work
 * on the file's masked text and its bracket index (file-ctx.js). Where it is
 * unclear, the statement ends at the newline and a block does NOT exit: a guard
 * then covers less, never more.
 */
const STMT_LOOKBACK = 600;
const MAX_GUARD_BLOCK = 4000;
const MAX_NEST = 8;
const CONTINUES_AFTER = /[([{,.:?&|=+\-*/%<>!^~]/;
const CONTINUES_BEFORE = /^(?:[.?:,&|=+\-*%<>^]|\/(?![/*]))/;

// `{` that opens an object literal (an argument, a property value, a returned or
// assigned object), not a block: it does not end the statement.
function isObjectBrace(text, at) {
  let q = at - 1;
  while (q >= 0 && at - q < 50 && /\s/.test(text[q])) q -= 1;
  return q >= 0 && (/[(,:=?[&|!]/.test(text[q]) || /(?<![\w$.])return$/.test(text.slice(Math.max(0, q - 6), q + 1)));
}

// Does the newline at `nl` leave the statement running (an operator before it or
// after it, the body of an `if (...)` / `else` header)? Anything else ends it.
function runsOn(s, nl, lo) {
  const { text } = s;
  let q = nl - 1;
  while (q >= lo && /[ \t\r]/.test(text[q])) q -= 1;
  if (q < lo) return false;
  let n = nl + 1;
  while (n < text.length && /\s/.test(text[n])) n += 1;
  if (CONTINUES_BEFORE.test(text.slice(n, n + 2))) return true;
  const c = text[q];
  if ((c === '+' || c === '-') && text[q - 1] === c) return false;
  if (c === ')') {
    const open = s.parenOpenOf.get(q);
    return open !== undefined && /(?<![\w$.])(?:if|while|for|with)\s*$/.test(text.slice(Math.max(0, open - 12), open));
  }
  if (/[\w$]/.test(c)) return /(?<![\w$.])(?:else|do)$/.test(text.slice(Math.max(lo, q - 4), q + 1));
  return CONTINUES_AFTER.test(c);
}

// Index where the statement containing `p` starts, scanning back at most
// STMT_LOOKBACK characters (then the window start: less is covered, never more).
// A `;` or newline inside an unclosed group around the read cuts the statement
// there too: the prefix shrinks, so a guard is only ever missed, never invented.
function statementStart(s, p) {
  const { text } = s;
  const lo = Math.max(0, p - STMT_LOOKBACK);
  let inner = 0; // closed ( [ groups skipped on the way back
  for (let b = p - 1; b >= lo; b -= 1) {
    const c = text.charCodeAt(b);
    if (c === 41 || c === 93) inner += 1;
    else if (c === 40 || c === 91) { if (inner > 0) inner -= 1; }
    else if (c === 125) return b + 1;
    else if (c === 123) { if (!isObjectBrace(text, b)) return b + 1; }
    else if (c === 59 && inner === 0) return b + 1;
    else if (c === 10 && inner === 0 && !runsOn(s, b, lo)) return b + 1;
  }
  return lo;
}

// End of the single statement starting at `j` (`;` at depth 0, a line break at
// depth 0, or the closing brace of the enclosing block).
function statementEnd(text, j) {
  let depth = 0;
  const hi = Math.min(text.length, j + 400);
  for (let k = j; k < hi; k += 1) {
    const c = text.charCodeAt(k);
    if (c === 40 || c === 91 || c === 123) depth += 1;
    else if (c === 41 || c === 93) depth -= 1;
    else if (c === 125) { if (depth === 0) return k; depth -= 1; } else if (depth <= 0 && (c === 59 || c === 10)) return k + 1;
  }
  return -1;
}

// The block's body with every nested `(...)` collapsed to `()` and every nested
// `{...}` to `{<index>}`, so what is left is the block's own top level. null when
// a bracket is unbalanced.
function flatten(s, b) {
  const open = s.openPos[b];
  const end = s.closeAt[b];
  if (end === -1 || end - open > MAX_GUARD_BLOCK) return null;
  const out = [];
  for (let i = open + 1; i < end; i += 1) {
    const ch = s.text[i];
    if (ch === '{') {
      const idx = s.atOpen.get(i);
      if (idx === undefined || s.closeAt[idx] === -1) return null;
      out.push(`{${idx}}`);
      i = s.closeAt[idx];
    } else if (ch === '(') {
      const close = s.paren.get(i);
      if (close === undefined) return null;
      out.push('()');
      i = close;
    } else out.push(ch);
  }
  return out.join('');
}

// Does a statement of the flattened body start at `m`? After `;`, `}` or the
// block start; or on a new line after something that does not run on.
function startsStatement(flat, m) {
  let q = m - 1;
  let newline = false;
  while (q >= 0 && /\s/.test(flat[q])) { if (flat[q] === '\n') newline = true; q -= 1; }
  if (q < 0) return true;
  const c = flat[q];
  if (c === ';' || c === '}') return true;
  if (!newline) return false;
  if (c === ')') return !/(?<![\w$.])(?:if|while|for|with)\s*\(\)$/.test(flat.slice(0, q + 1));
  if (/[\w$]/.test(c)) return !/(?<![\w$.])(?:else|do)$/.test(flat.slice(Math.max(0, q - 4), q + 1));
  return !CONTINUES_AFTER.test(c);
}

const EXIT_RE = /(?<![\w$.])(?:return|throw|continue|break|process\s*\.\s*exit\s*\(\))(?![\w$])/g;
const EXIT_AT_RE = /^(?:return|throw|continue|break)(?![\w$])|^process\s*\.\s*exit\s*\(/;
const DEFAULT_EXIT_PATTERNS = Object.freeze({ blockRe: EXIT_RE, startRe: EXIT_AT_RE });

// Next.js App Router control-flow exits imported from `next/navigation`
// (`notFound`, `redirect`, `permanentRedirect` all throw and return `never`).
// Matched ONLY when imported from `next/navigation`: a local `redirect()` or
// an import from another package (e.g. Remix / React Router, which returns a
// Response) does not throw and must not silence an unguarded read.
const NEXT_NAV_IMPORT_RE = /\bimport\s*\{([^}]*)\}\s*from\s*(['"])next\/navigation(?:\.js)?\2/g;
const NEXT_NAV_NS_IMPORT_RE = /\bimport\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s+from\s*(['"])next\/navigation(?:\.js)?\2/g;
const NEXT_NAV_REQUIRE_RE = /\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\(\s*(['"])next\/navigation(?:\.js)?\2\s*\)/g;
const NEXT_NAV_NS_REQUIRE_RE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*(['"])next\/navigation(?:\.js)?\2\s*\)/g;
const NEXT_NAV_ESM_SPEC_RE = /^\s*(notFound|redirect|permanentRedirect)(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*$/;
const NEXT_NAV_CJS_SPEC_RE = /^\s*(notFound|redirect|permanentRedirect)(?:\s*:\s*([A-Za-z_$][\w$]*))?\s*$/;

function importedNextExits(raw, text) {
  const direct = new Set();
  const ns = new Set();
  if (!raw || !raw.includes('next/navigation')) return { direct: [], ns: [] };
  const addNamed = (re, specRe) => {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(raw)) !== null) {
      if (text[m.index] !== raw[m.index]) continue; // inside a comment or string: not an import
      const clean = m[1].replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
      for (const part of clean.split(',')) {
        const sm = specRe.exec(part);
        if (sm) direct.add(sm[2] || sm[1]);
      }
    }
  };
  const addNs = (re) => {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(raw)) !== null) {
      if (text[m.index] !== raw[m.index]) continue;
      ns.add(m[1]);
    }
  };
  addNamed(NEXT_NAV_IMPORT_RE, NEXT_NAV_ESM_SPEC_RE);
  addNamed(NEXT_NAV_REQUIRE_RE, NEXT_NAV_CJS_SPEC_RE);
  addNs(NEXT_NAV_NS_IMPORT_RE);
  addNs(NEXT_NAV_NS_REQUIRE_RE);
  return { direct: [...direct], ns: [...ns] };
}

function exitPatterns(s) {
  if (s._exitPatterns !== undefined) return s._exitPatterns;
  const { direct, ns } = importedNextExits(s.raw, s.text);
  if (direct.length === 0 && ns.length === 0) {
    s._exitPatterns = DEFAULT_EXIT_PATTERNS;
    return s._exitPatterns;
  }
  const esc = (n) => n.replace(/\$/g, '\\$');
  const extraFlat = [];
  const extraStart = [];
  if (direct.length > 0) {
    const d = `(?:${direct.map(esc).join('|')})`;
    extraFlat.push(`${d}\\s*\\(\\)`);
    extraStart.push(`^${d}\\s*\\(`);
  }
  if (ns.length > 0) {
    const n = `(?:${ns.map(esc).join('|')})`;
    const fn = '(?:notFound|redirect|permanentRedirect)';
    extraFlat.push(`${n}\\s*\\.\\s*${fn}\\s*\\(\\)`);
    extraStart.push(`^${n}\\s*\\.\\s*${fn}\\s*\\(`);
  }
  s._exitPatterns = {
    blockRe: new RegExp(`(?<![\\w$.])(?:return|throw|continue|break|process\\s*\\.\\s*exit\\s*\\(\\)|${extraFlat.join('|')})(?![\\w$])`, 'g'),
    startRe: new RegExp(`^(?:return|throw|continue|break)(?![\\w$])|^process\\s*\\.\\s*exit\\s*\\(|${extraStart.join('|')}`),
  };
  return s._exitPatterns;
}

function isExitStart(s, text) {
  return exitPatterns(s).startRe.test(text);
}

// Parse `if () <body> [else if () <body>]* [else <body>]` from `pos`; true when
// there is a final else and every body exits.
function chainExits(s, flat, pos, depth) {
  let at = pos;
  for (;;) {
    const body = /^\s*(?:\{(\d+)\}|([^;\n]*))/.exec(flat.slice(at));
    if (!body) return false;
    const exits = body[1] !== undefined ? blockExits(s, Number(body[1]), depth + 1) : isExitStart(s, body[2].trim());
    if (!exits) return false;
    at += body[0].length;
    if (flat[at] === ';') at += 1;
    const el = /^\s*else(?![\w$])\s*/.exec(flat.slice(at));
    if (!el) return false;
    at += el[0].length;
    const nextIf = /^if\s*\(\)/.exec(flat.slice(at));
    if (!nextIf) { const last = /^(?:\{(\d+)\}|([^;\n]*))/.exec(flat.slice(at)); return last[1] !== undefined ? blockExits(s, Number(last[1]), depth + 1) : isExitStart(s, last[2].trim()); }
    at += nextIf[0].length;
  }
}

// Does the block's OWN top level leave the scope: a top-level statement that is
// `return` / `throw` / `process.exit(...)` / `continue` / `break` (or an
// imported `next/navigation` `notFound()` / `redirect()` / `permanentRedirect()`),
// or an if/else chain with a final else whose every branch does. A nested
// statement (`if (dev) return`), a callback, a short-circuit (`dev &&
// process.exit(1)`) and a ternary do not count.
function blockExits(s, b, depth = 0) {
  if (depth > MAX_NEST) return false;
  const flat = flatten(s, b);
  if (flat === null) return false;
  const { blockRe } = exitPatterns(s);
  blockRe.lastIndex = 0;
  let m;
  while ((m = blockRe.exec(flat)) !== null) if (startsStatement(flat, m.index)) return true;
  const ifRe = /(?<![\w$.])if\s*\(\)/g;
  while ((m = ifRe.exec(flat)) !== null) {
    if (!startsStatement(flat, m.index)) continue;
    if (chainExits(s, flat, m.index + m[0].length, depth)) return true;
  }
  return false;
}

module.exports = { statementStart, statementEnd, blockExits, isExitStart, STMT_LOOKBACK };

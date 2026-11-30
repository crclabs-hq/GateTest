'use strict';

/**
 * JSX neutraliser: rewrites every JSX element in a source string into a plain
 * array literal holding only its `{expression}` parts, so a JSX-unaware parser
 * (acorn without a plugin, the Node type stripper) can read the file.
 *
 *   <div title={a}>{b} text <X y="s" /></div>   ->   [a, b]
 *
 * Expression lines are preserved (padding newlines keep each expression on its
 * original line) so findings point at the right line. Nothing here evaluates
 * or guesses: when the result still does not parse, the caller reports the
 * file NOT CHECKED. No dependency; one definition, used by `ai-app-ast.js`.
 */

const NAME_CH = /[\w$.:-]/;
const OPENS_EXPR = /(?:[=(,:[{!&|?;>]|\breturn|\bdefault|\byield|\bawait|\belse|\bcase)$/;

function countNl(s) { return (s.match(/\n/g) || []).length; }

function skipQuoted(src, i, q) {
  let j = i + 1;
  while (j < src.length && src[j] !== q) { if (src[j] === '\\') j += 1; j += 1; }
  return Math.min(src.length, j + 1);
}

function skipSpace(src, i) {
  let j = i;
  while (j < src.length && /\s/.test(src[j])) j += 1;
  return j;
}

/** Scan code from `i`. With `untilBrace`, stop after the `}` that closes depth 0. */
function scan(src, start, untilBrace) {
  let out = '';
  let depth = 0;
  let i = start;
  while (i < src.length) {
    const ch = src[i];
    const two = src.slice(i, i + 2);
    if (two === '//' || two === '/*') {
      const end = two === '//' ? src.indexOf('\n', i) : src.indexOf('*/', i + 2);
      const stop = end === -1 ? src.length : (two === '//' ? end : end + 2);
      out += src.slice(i, stop); i = stop; continue;
    }
    if (ch === "'" || ch === '"') { const e = skipQuoted(src, i, ch); out += src.slice(i, e); i = e; continue; }
    if (ch === '`') { const r = scanTemplate(src, i); out += r.out; i = r.next; continue; }
    if (ch === '{') depth += 1;
    if (ch === '}') {
      if (untilBrace && depth === 0) return { out, next: i + 1 };
      depth -= 1;
    }
    if (ch === '<' && isJsxStart(src, i, out)) {
      const el = parseElement(src, i);
      if (el) { out += render(el, src, i); i = el.next; continue; }
    }
    out += ch; i += 1;
  }
  return { out, next: i, unterminated: untilBrace };
}

function scanTemplate(src, i) {
  let out = '`';
  let j = i + 1;
  while (j < src.length) {
    if (src[j] === '\\') { out += src.slice(j, j + 2); j += 2; continue; }
    if (src[j] === '`') return { out: out + '`', next: j + 1 };
    if (src[j] === '$' && src[j + 1] === '{') {
      const r = scan(src, j + 2, true);
      out += '${' + r.out + '}'; j = r.next; continue;
    }
    out += src[j]; j += 1;
  }
  return { out, next: j };
}

function isJsxStart(src, i, out) {
  const nx = src[i + 1] || '';
  if (nx !== '>' && !/[A-Za-z_$]/.test(nx)) return false;
  const before = out.trimEnd();
  if (before !== '' && !OPENS_EXPR.test(before)) return false;
  // A TSX generic arrow `<T,>(x) => ...` or `<T extends U>(...)` is not an element.
  return !/^<[A-Za-z_$][\w$]*\s*(?:,|extends\b)/.test(src.slice(i, i + 80));
}

/** Parse one element at `i`; returns { parts: [{text, at}], next } or null. */
function parseElement(src, i) {
  const parts = [];
  let j = i + 1;
  if (src[j] !== '>') {
    while (j < src.length && NAME_CH.test(src[j])) j += 1;
    j = skipTypeArgs(src, j);
    j = parseAttributes(src, j, parts);
    if (j < 0) return null;
    if (src[j] === '/' && src[j + 1] === '>') return { parts, next: j + 2 };
  }
  if (src[j] !== '>') return null;
  return parseChildren(src, j + 1, parts);
}

function skipTypeArgs(src, i) {
  const k = skipSpace(src, i);
  if (src[k] !== '<') return i;
  let d = 0; let j = k;
  while (j < src.length) {
    if (src[j] === '<') d += 1;
    else if (src[j] === '>') { d -= 1; if (d === 0) return j + 1; }
    j += 1;
  }
  return i;
}

function parseAttributes(src, from, parts) {
  let j = from;
  for (;;) {
    j = skipSpace(src, j);
    if (j >= src.length) return -1;
    if (src[j] === '>' || (src[j] === '/' && src[j + 1] === '>')) return j;
    if (src[j] === '{') { j = takeExpr(src, j, parts); if (j < 0) return -1; continue; }
    if (!NAME_CH.test(src[j])) return -1;
    while (j < src.length && NAME_CH.test(src[j])) j += 1;
    const eq = skipSpace(src, j);
    if (src[eq] !== '=') continue;
    j = skipSpace(src, eq + 1);
    if (src[j] === '"' || src[j] === "'") { j = skipQuotedRaw(src, j); continue; }
    if (src[j] === '{') { j = takeExpr(src, j, parts); if (j < 0) return -1; continue; }
    if (src[j] === '<') { const el = parseElement(src, j); if (!el) return -1; parts.push(...el.parts); j = el.next; continue; }
    return -1;
  }
}

/** JSX attribute strings have no escapes: a backslash is literal. */
function skipQuotedRaw(src, i) {
  const e = src.indexOf(src[i], i + 1);
  return e === -1 ? src.length : e + 1;
}

function parseChildren(src, from, parts) {
  let j = from;
  while (j < src.length) {
    if (src[j] === '<' && src[j + 1] === '/') {
      const gt = src.indexOf('>', j + 2);
      return gt === -1 ? null : { parts, next: gt + 1 };
    }
    if (src[j] === '<') {
      const el = parseElement(src, j);
      if (!el) return null;
      parts.push(...el.parts); j = el.next; continue;
    }
    if (src[j] === '{') { j = takeExpr(src, j, parts); if (j < 0) return null; continue; }
    j += 1;
  }
  return null;
}

function takeExpr(src, braceAt, parts) {
  const r = scan(src, braceAt + 1, true);
  if (r.unterminated) return -1;
  let text = r.out.trim();
  // `{/* comment */}` and an empty container carry no expression.
  if (text.replace(/\/\*[\s\S]*?\*\//g, '').trim() === '') return r.next;
  if (text.startsWith('...')) text = `(${text.slice(3)})`;
  parts.push({ text, at: braceAt + 1 });
  return r.next;
}

function render(el, src, elStart) {
  const end = el.next;
  const total = countNl(src.slice(elStart, end));
  if (el.parts.length === 0) return 'null' + '\n'.repeat(total);
  let out = '[';
  let emitted = 0;
  for (const p of el.parts) {
    const want = countNl(src.slice(elStart, p.at));
    if (want > emitted) { out += '\n'.repeat(want - emitted); emitted = want; }
    out += `${p.text},`;
    emitted += countNl(p.text);
  }
  out += ']';
  return out + (total > emitted ? '\n'.repeat(total - emitted) : '');
}

function neutralizeJsx(source) { return scan(String(source), 0, false).out; }

module.exports = { neutralizeJsx };

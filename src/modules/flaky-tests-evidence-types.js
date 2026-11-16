'use strict';
/**
 * TypeScript type blanker for flaky-tests-evidence.js.
 *
 * acorn cannot parse TypeScript and the repo has no type stripper, so this
 * blanks the annotation shapes tests use (annotations, generics, `as T`, `!`,
 * interface/type declarations, `import type`, class fields and modifiers) with
 * spaces, keeping every offset and every newline: a line number from the
 * blanked text is the line number in the original.
 *
 * It is conservative by construction. A construct it does not recognise is
 * left in place, the parse then fails, and the file is reported NOT CHECKED:
 * never a pass. It is also bounded: every scan spends from one budget
 * proportional to the file, and a file that exhausts it throws (not checked)
 * instead of going quadratic. Parentheses are paired in a single pass.
 */

const { stripStringsAndComments } = require('../core/source-strip');

const ident = '[A-Za-z_$][\\w$]*';
const DECL_RE = new RegExp(`^[ \\t]*(?:export\\s+)?(?:declare\\s+)?(?:interface\\s+${ident}|type\\s+${ident}(?=\\s*[<=]))|^[ \\t]*(?:import|export)\\s+type\\s`, 'gm');
const VAR_ANNOT_RE = new RegExp(`\\b(?:const|let|var)\\s+(?:${ident}|\\{[^}]{0,500}\\}|\\[[^\\]]{0,500}\\])\\s*!?\\s*(:)`, 'g');
const CATCH_RE = new RegExp(`\\bcatch\\s*\\(\\s*${ident}\\s*(:\\s*[^)]{0,300})\\)`, 'g');
const GENERIC_CALL_RE = new RegExp(`(${ident})(<)`, 'g');
const CLASS_GENERIC_RE = new RegExp(`\\b(?:class\\s+${ident}|extends\\s+[\\w$.]+)(<[^{}]{0,300}>)(?=\\s*(?:extends|implements|\\{))`, 'g');
const FIELD_RE = new RegExp(`^[ \\t]*(?:(?:static|public|private|protected|readonly|override|abstract|declare)\\s+)*(?:${ident})([?!]?\\s*)(:)`);
const TYPE_PREFIX = /(?:^|[^\w$])(?:is|readonly|keyof|typeof|infer|extends|asserts)$/;
const isWord = (c) => /[\w$]/.test(c);
const STATE = { budget: 0, pairs: null };
const spend = (n) => { STATE.budget -= n; if (STATE.budget < 0) throw new Error('type blanking budget exhausted'); };
const each = (re, m, fn) => { let r; re.lastIndex = 0; while ((r = re.exec(m))) fn(r, re); };

/** Index of the `close` that matches the `open` at `i`, looking at most `limit` characters ahead; -1 if none. */
function matchClose(m, i, open, close, limit = 20000) {
  if (open === '(') { const c = STATE.pairs.get(i); return c === undefined ? -1 : c; }
  let d = 0;
  const end = Math.min(m.length, i + limit);
  for (let k = i; k < end; k += 1) {
    if (m[k] === open) d += 1;
    else if (m[k] === close && !(close === '>' && m[k - 1] === '=')) { d -= 1; if (d === 0) { spend(k - i); return k; } }
  }
  spend(end - i);
  return -1;
}

/** Pair every `(` with its `)` in one pass. */
function pairParens(m) {
  const pairs = new Map(); const stack = [];
  for (let k = 0; k < m.length; k += 1) {
    if (m[k] === '(') stack.push(k);
    else if (m[k] === ')' && stack.length) pairs.set(stack.pop(), k);
  }
  return pairs;
}

const nextSig = (m, k) => { let j = k + 1; const lim = Math.min(m.length, k + 600); while (j < lim && /\s/.test(m[j])) j += 1; return m[j] || ''; };

/**
 * End of a type starting at `i`: the first depth-0 char in `stops`, an unmatched closer, or a newline
 * that ends it. `#` in `stops` also stops at `=>` (return types), `~` at `||`, `&&`, `??` (after `as`).
 */
function typeEnd(m, i, stops) {
  let d = 0; let last = ''; let lastAt = -1;
  let fnType = false;
  const lead = /^\s*\(/.exec(m.slice(i, i + 20));
  if (lead) { const o = i + lead[0].length - 1; const c = matchClose(m, o, '(', ')'); fnType = c > 0 && /^\s*=>/.test(m.slice(c + 1, c + 5)) && !/^\s*\(/.test(m.slice(o + 1, c)); }
  for (let k = i; k < m.length; k += 1) {
    spend(1);
    const c = m[k];
    const arrow = c === '=' && m[k + 1] === '>';
    if (d === 0 && stops.includes('#') && arrow) { if (!fnType) return k; fnType = false; }
    if (d === 0 && stops.includes('~') && ((c === '|' && m[k + 1] === '|') || (c === '&' && m[k + 1] === '&') || (c === '?' && m[k + 1] === '?'))) return k;
    const typeStart = () => last === '' || '|&:<,('.includes(last) || (isWord(last) && TYPE_PREFIX.test(m.slice(Math.max(0, lastAt - 10), lastAt + 1)));
    if (d === 0 && c !== '\n' && stops.includes(c) && !arrow && !(c === '{' && typeStart())) return k;
    if ('([{<'.includes(c)) d += 1;
    else if (')]}>'.includes(c) && !(c === '>' && m[k - 1] === '=')) { if (d === 0) return k; d -= 1; }
    else if (d === 0 && c === '\n' && stops.includes('\n') && last !== '' && !'|&:<,(='.includes(last) && !'|&.?:'.includes(nextSig(m, k))) return k;
    if (!/\s/.test(c)) { last = c; lastAt = k; }
  }
  return m.length;
}

/** Collects blanked ranges (and the odd overwrite); `apply` builds the new text, newlines kept. */
class Blanks {
  constructor() { this.ranges = []; this.puts = []; }
  blank(a, b) { if (b > a) this.ranges.push([a, b]); }
  put(at, text) { this.puts.push([at, text]); }
  apply(raw) {
    const rs = this.ranges.sort((x, y) => x[0] - y[0]);
    let out = ''; let at = 0;
    for (const [a, b] of rs) {
      const from = Math.max(a, at);
      if (b <= from) continue;
      out += raw.slice(at, from) + raw.slice(from, b).replace(/[^\n]/g, ' ');
      at = b;
    }
    out += raw.slice(at);
    for (const [p, t] of this.puts) out = out.slice(0, p) + t + out.slice(p + t.length);
    return out;
  }
}

function blankParams(m, bl, open) {
  const close = matchClose(m, open, '(', ')');
  if (close < 0) return;
  let seg = open + 1;
  while (seg < close) {
    let d = 0; let colon = -1; let eq = -1; let end = close;
    for (let k = seg; k < close; k += 1) {
      spend(1);
      const c = m[k];
      if ('([{<'.includes(c)) d += 1;
      else if (')]}>'.includes(c) && !(c === '>' && m[k - 1] === '=')) d -= 1;
      else if (d === 0 && c === '=' && m[k + 1] !== '>' && colon < 0 && eq < 0) eq = k;
      else if (d === 0 && c === ':' && colon < 0 && eq < 0) colon = k;
      else if (d === 0 && c === ',') { end = k; break; }
    }
    if (/^\s*this\b/.test(m.slice(seg, seg + 10))) bl.blank(seg, Math.min(end + 1, close));
    else if (colon >= 0 && colon < end) {
      const stop = typeEnd(m, colon + 1, '=,');
      let from = colon; while (from > seg && /\s/.test(m[from - 1])) from -= 1;
      if (m[from - 1] === '?') from -= 1;
      bl.blank(from, Math.min(stop, end));
    }
    each(/\b(?:public|private|protected|readonly)\s+(?=[A-Za-z_$])/g, m.slice(seg, end), (r) => bl.blank(seg + r.index, seg + r.index + r[0].length));
    seg = end + 1;
  }
}

function isParamList(m, open, close) {
  const prev = m.slice(Math.max(0, open - 80), open);
  if (/\b(?:if|while|for|switch|catch|with|typeof|await|case)\s*$/.test(prev)) return false;
  const after = m.slice(close + 1, close + 200);
  const arrowCtx = /(?:=|\(|,|:|return|=>)\s*(?:async\s*)?(?:<[^()]*>\s*)?$/.test(prev);
  const fnCtx = /\bfunction\b[^()]*$/.test(prev) || /(?:^|\n)[ \t]*(?:(?:public|private|protected|static|async|override|get|set)\s+)*\*?[\w$]*(?:<[^()]*>)?\s*$/.test(prev);
  if (/^\s*=>/.test(after)) return true;
  if (/^\s*\{/.test(after)) return fnCtx || /\)\s*$|[\w$>]\s*$/.test(prev);
  const r = /^\s*:\s*/.exec(after);
  if (!r) return false;
  const tail = m.slice(typeEnd(m, close + 1 + r[0].length, '{=\n;#')).trimStart();
  return tail.startsWith('=>') ? arrowCtx || fnCtx : tail.startsWith('{') && fnCtx;
}

/** `interface`, `type` aliases, `import type`/`export type`, inline `type` specifiers. */
function blankDecls(m, bl) {
  const decl = DECL_RE;
  each(decl, m, (r) => {
    let e;
    if (/interface/.test(r[0])) { const o = m.slice(r.index, r.index + 2000).indexOf('{'); if (o < 0) return; e = matchClose(m, r.index + o, '{', '}'); e = e < 0 ? m.length : e + 1; }
    else if (/^\s*(?:import|export)\s+type\s*$/.test(r[0])) { const f = /\bfrom\s*["'`][^\n]*?["'`]/g; f.lastIndex = decl.lastIndex; const fm = f.exec(m); e = fm ? fm.index + fm[0].length : m.indexOf('\n', r.index); if (m[e] === ';') e += 1; }
    else { const q = m.slice(decl.lastIndex, decl.lastIndex + 2000).indexOf('='); e = typeEnd(m, Math.max((q < 0 ? 0 : decl.lastIndex + q) + 1, decl.lastIndex), ';\n'); if (m[e] === ';') e += 1; }
    bl.blank(r.index, e); decl.lastIndex = Math.max(e, decl.lastIndex);
  });
  each(/\b(?:import|export)\s*\{[^}]{0,2000}\}/g, m, (r) => { for (const t of r[0].matchAll(/(?<=[{,]\s*)type\s+(?=[A-Za-z_$])/g)) bl.blank(r.index + t.index, r.index + t.index + 4); });
}

/** Annotations on variables, catch clauses, parameters and return types. */
function blankBindings(m, bl) {
  each(VAR_ANNOT_RE, m, (r) => { const c = r.index + r[0].length - 1; bl.blank(c, typeEnd(m, c + 1, '=;\n,')); });
  each(CATCH_RE, m, (r) => bl.blank(r.index + r[0].length - r[1].length - 1, r.index + r[0].length - 1));
  for (const [open, close] of STATE.pairs) {
    if (!isParamList(m, open, close)) continue;
    blankParams(m, bl, open);
    const ret = /^\s*:/.exec(m.slice(close + 1, close + 40));
    if (!ret) continue;
    const from = close + ret[0].length; const e = typeEnd(m, from + 1, '{=\n;#');
    bl.blank(from, e);
    // acorn rejects a line break before `=>`: move the arrow up to where the return type began
    if (m.startsWith('=>', e) && m.slice(from, e).includes('\n') && m[from] !== '\n' && m[from + 1] !== '\n') { bl.put(from, '=>'); bl.blank(e, e + 2); }
  }
}

/** True when `inner` (a would-be type-argument list) holds a `?` or `;` outside braces: a comparison, not a generic. */
function looksLikeComparison(inner) {
  let d = 0;
  for (const c of inner) {
    if (c === '{') d += 1; else if (c === '}') d -= 1;
    else if (d === 0 && (c === '?' || c === ';')) return true;
  }
  return false;
}

/** `as T`, `satisfies T`, non-null `!`, generic call arguments, generic arrows. */
function blankExpressions(m, bl) {
  each(/\b(?:as|satisfies)\s+(?=[A-Za-z_${(["'`|])/g, m, (r, re) => {
    if (!/\s/.test(m[r.index - 1] || '')) return;
    const win = m.slice(Math.max(0, r.index - 600), r.index); const stmt = win.slice(win.lastIndexOf('\n') + 1);
    if ((/^\s*(?:import|export)\b/.test(stmt) && !/=/.test(stmt)) || /\b(?:import|export)\s*\{[^}]*$/.test(win)) return;
    const e = typeEnd(m, re.lastIndex, ',;)]}\n+*/%?=~'); bl.blank(r.index, e); re.lastIndex = Math.max(e, re.lastIndex);
  });
  each(/[\w$)\]]!(?=[\s.[),;\]}:?])/g, m, (r) => { if (!/^\s*=/.test(m.slice(r.index + 2, r.index + 4))) bl.blank(r.index + 1, r.index + 2); });
  each(GENERIC_CALL_RE, m, (r) => {
    const o = r.index + r[1].length; const c = matchClose(m, o, '<', '>', 2000); const inner = c > 0 ? m.slice(o + 1, c) : '';
    if (c > 0 && /^[\w$.,\s[\]|&{}:?;()=<>'"-]*$/.test(inner) && !/&&|\|\|/.test(inner) && !looksLikeComparison(inner) && (inner.match(/\(/g) || []).length === (inner.match(/\)/g) || []).length && /^\s*[(`]/.test(m.slice(c + 1, c + 4)) && !/^(?:if|while|for|return)$/.test(r[1])) bl.blank(o, c + 1);
  });
  each(/<[^<>()]*(?:<[^<>()]*>[^<>()]*)*>(?=\s*\()/g, m, (r) => { if (/[=:(,]\s*(?:async\s*)?$/.test(m.slice(Math.max(0, r.index - 30), r.index))) bl.blank(r.index, r.index + r[0].length); });
}

/** Class members: modifiers, field annotations, `implements`, class generics. */
function blankClasses(m, bl) {
  each(/\bimplements\s+[^{]{1,300}(?=\{)/g, m, (r) => bl.blank(r.index, r.index + r[0].length));
  each(CLASS_GENERIC_RE, m, (r) => bl.blank(r.index + r[0].length - r[1].length, r.index + r[0].length));
  each(/^([ \t]*(?:static\s+)?)((?:(?:public|private|protected|readonly|override|abstract|declare)\s+)+)(?=[\w$#[*])/gm, m, (r) => bl.blank(r.index + r[1].length, r.index + r[0].length));
  each(/\bclass\b[^{]{0,300}\{/g, m, (r) => {
    const open = r.index + r[0].length - 1; const close = matchClose(m, open, '{', '}', 50000); if (close < 0) return;
    let d = 0;
    for (let k = open; k < close; k += 1) {
      spend(1);
      if ('{(['.includes(m[k])) d += 1; else if ('})]'.includes(m[k])) d -= 1;
      if (d === 1 && (m[k] === '\n' || k === open)) {
        const f = FIELD_RE.exec(m.slice(k + 1, k + 120));
        if (f) { const c = k + 1 + f[0].length - 1; bl.blank(c - f[1].length, typeEnd(m, c + 1, '=;\n')); }
      }
    }
  });
}

/** Blank type syntax in `raw` (offsets and newlines preserved). Throws when the file exhausts its scan budget. */
function blankTypes(raw, masked) {
  const m = masked && masked.length === raw.length ? masked : stripStringsAndComments(raw);
  STATE.budget = 8 * raw.length + 500000;
  STATE.pairs = pairParens(m);
  const bl = new Blanks();
  try {
    blankDecls(m, bl); blankClasses(m, bl); blankBindings(m, bl); blankExpressions(m, bl);
  } finally { STATE.pairs = null; }
  return bl.apply(raw);
}

module.exports = { blankTypes };

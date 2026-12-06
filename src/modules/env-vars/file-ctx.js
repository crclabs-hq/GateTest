'use strict';
/**
 * One JS/TS file's lazily built indexes for the envVars module: the masked text
 * with bracketed keys put back (`process.env['KEY']` reads KEY, same offsets),
 * the line starts, the identifier mentions, and the brace / paren structure.
 * Each is built ONCE per file on first need, so a one-line minified bundle with
 * 40,000 reads costs the same per read as a small file.
 */

const { ENV_KEY_RE } = require('./platform-env');

const MAX_ANCESTORS = 64;
const UNKNOWN_BLOCK = -2;
const BRACKET_KEY_RE = /(?:\bprocess\.env|(?<![\w$.])env)\[\s*(['"`])( +)\1\s*\]/g;
const BRACKET_TOKEN_RE = /[{}()]/g;

function bracketKeyText(masked, lines, lineStart) {
  const parts = [];
  let last = 0;
  const joined = masked.join('\n');
  for (let k = 0; k < masked.length; k += 1) {
    if (!masked[k].includes('[')) continue;
    BRACKET_KEY_RE.lastIndex = 0;
    let m;
    while ((m = BRACKET_KEY_RE.exec(masked[k])) !== null) {
      const at = m.index + m[0].indexOf(m[1]) + 1;
      const key = lines[k].slice(at, at + m[2].length);
      if (!ENV_KEY_RE.test(key)) continue;
      parts.push(joined.slice(last, lineStart[k] + at), key);
      last = lineStart[k] + at + m[2].length;
    }
  }
  parts.push(joined.slice(last));
  return parts.join('');
}

function identifierMentions(text) {
  const mentions = new Map();
  const re = /(?<![\w$.])[A-Za-z_$][\w$]*/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const list = mentions.get(m[0]);
    if (list) list.push(m.index); else mentions.set(m[0], [m.index]);
  }
  return mentions;
}

function makeFileCtx(masked, lines) {
  const ctx = { masked, lines };
  ctx.consistent = masked.length === lines.length && masked.every((m, k) => m.length === lines[k].length);
  let text = null;
  let rawText = null;
  let lineStart = null;
  let mentions = null;
  let structure = null;
  ctx.lineStart = () => {
    if (lineStart === null) {
      lineStart = new Array(masked.length);
      let off = 0;
      for (let k = 0; k < masked.length; k += 1) { lineStart[k] = off; off += masked[k].length + 1; }
    }
    return lineStart;
  };
  ctx.lineOf = (pos) => {
    const ls = ctx.lineStart();
    let lo = 0;
    let hi = ls.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (ls[mid] <= pos) lo = mid; else hi = mid - 1;
    }
    return lo;
  };
  ctx.raw = () => { if (rawText === null) rawText = lines.join('\n'); return rawText; };
  ctx.text = () => { if (text === null) text = bracketKeyText(masked, lines, ctx.lineStart()); return text; };
  ctx.mentions = () => { if (mentions === null) mentions = identifierMentions(ctx.text()); return mentions; };
  ctx.structure = () => { if (structure === null) structure = buildStructure(ctx); return structure; };
  return ctx;
}

// `{` classification: what kind of block does this brace open?
function classifyOpenBrace(text, p, parenOpenOf) {
  let q = p - 1;
  let walked = 0;
  while (q >= 0 && walked < 200 && /\s/.test(text[q])) { q -= 1; walked += 1; }
  if (q < 0 || walked >= 200) return { kind: 'block' };
  if (text[q] === '>' && text[q - 1] === '=') return { kind: 'func' };
  let closeParen = -1;
  if (text[q] === ')') closeParen = q;
  else if (text[q] === 'e' && text.slice(q - 3, q + 1) === 'else' && !/[\w$.]/.test(text[q - 4] || ' ')) return { kind: 'else', at: q - 3 };
  else {
    // A TypeScript return type: `function f(): Promise<void> {`.
    const headStart = Math.max(0, q - 160);
    const m = /\)\s*:\s*[^;{}()]*$/.exec(text.slice(headStart, q + 1));
    if (m) closeParen = headStart + m.index;
  }
  if (closeParen < 0) return { kind: 'block' };
  const open = parenOpenOf.get(closeParen);
  if (open === undefined) return { kind: 'block' };
  const w = /([A-Za-z_$][\w$]*)\s*$/.exec(text.slice(Math.max(0, open - 40), open));
  const kw = w ? w[1] : '';
  if (kw === 'if' || kw === 'while' || kw === 'switch') return { kind: kw };
  if (kw === 'for' || kw === 'catch' || kw === 'with') return { kind: 'block' };
  return { kind: 'func' };
}

function buildStructure(ctx) {
  const text = ctx.text();
  const raw = ctx.raw();
  const s = {
    text, raw, openPos: [], closeAt: [], parent: [], kind: [], elseAt: [], funcOf: [],
    atOpen: new Map(), paren: new Map(), parenOpenOf: new Map(),
    condCache: new Map(), thenGuard: new Map(), exitGuard: new Map(), watch: new Set(),
  };
  const bstack = [];
  const pstack = [];
  BRACKET_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = BRACKET_TOKEN_RE.exec(text)) !== null) {
    const p = m.index;
    const c = m[0];
    if (c === '{') {
      const idx = s.openPos.length;
      const par = bstack.length ? bstack[bstack.length - 1] : -1;
      const k = classifyOpenBrace(text, p, s.parenOpenOf);
      s.openPos.push(p);
      s.closeAt.push(-1);
      s.parent.push(par);
      s.kind.push(k.kind);
      s.elseAt.push(k.at === undefined ? -1 : k.at);
      s.funcOf.push(k.kind === 'func' ? idx : (par >= 0 ? s.funcOf[par] : -1));
      s.atOpen.set(p, idx);
      bstack.push(idx);
    } else if (c === '}') {
      const idx = bstack.pop();
      if (idx !== undefined) s.closeAt[idx] = p;
    } else if (c === '(') {
      pstack.push(p);
    } else {
      const o = pstack.pop();
      if (o !== undefined) { s.paren.set(o, p); s.parenOpenOf.set(p, o); }
    }
  }
  return s;
}

// The innermost block containing `pos`, -1 at the top level, UNKNOWN_BLOCK when
// the nesting is too deep to walk (then nothing is judged guarded).
function blockAt(s, pos) {
  let lo = 0;
  let hi = s.openPos.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (s.openPos[mid] < pos) { idx = mid; lo = mid + 1; } else hi = mid - 1;
  }
  let steps = 0;
  while (idx >= 0 && s.closeAt[idx] !== -1 && s.closeAt[idx] < pos) {
    idx = s.parent[idx];
    steps += 1;
    if (steps > MAX_ANCESTORS) return UNKNOWN_BLOCK;
  }
  return idx;
}

module.exports = { makeFileCtx, blockAt, MAX_ANCESTORS, UNKNOWN_BLOCK };

'use strict';
/** Python token-stream helpers shared by python-sql-idioms (split out to stay under the per-file size ceiling). */
const { tokenizePython, splitLogicalLines } = require('./ast-python-lexer');
const { INPUT_RE, IDENT_RE } = require('./python-cross-def');
const TX_MODES = new Set(['DEFERRED', 'IMMEDIATE', 'EXCLUSIVE', 'READ UNCOMMITTED', 'READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE']);
const SEMI = { type: 'punct', value: ';' };
const isPlainStr = (t) => Boolean(t && t.type === 'string' && !t.prefix.includes('f')), isTxLit = (t) => isPlainStr(t) && TX_MODES.has(t.value.trim().toUpperCase());
const isOpen = (t) => t?.type === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{'), isClose = (t) => t?.type === 'punct' && (t.value === ')' || t.value === ']' || t.value === '}');
function scanFExpr(s, i, out, emitSelf, rec = 0) {
  if (rec > 16) return s.length;
  let depth = 0, q = '';
  const start = i, emit = (end) => { if (emitSelf) { const ex = s.slice(start, end).trim(); if (ex) out.push(ex); } };
  for (; i < s.length; i += 1) {
    const c = s[i];
    if (q) { if (c === '\\') i += 1; else if (q.length === 3 ? s.slice(i, i + 3) === q : c === q) { i += q.length - 1; q = ''; } continue; }
    if (c === "'" || c === '"') { q = s[i + 1] === c && s[i + 2] === c ? c + c + c : c; i += q.length - 1; continue; }
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']') { if (depth > 0) depth -= 1; }
    else if (c === '}') { if (depth === 0) { emit(i); return i; } depth -= 1; }
    else if (c === ':' && depth === 0) { emit(i); for (i += 1; i < s.length; i += 1) { if (s[i] === '{') i = scanFExpr(s, i + 1, out, true, rec + 1); else if (s[i] === '}') return i; } return s.length; }
  }
  emit(s.length);
  return s.length;
}
const extractFormatSpecExprs = (body) => { const out = []; for (let i = 0; i < body.length; i += 1) { if (body[i] === '{') { if (body[i + 1] === '{') i += 1; else i = scanFExpr(body, i + 1, out, true); } else if (body[i] === '}' && body[i + 1] === '}') i += 1; } return out; };
const expandTokens = (tk, d = 0) => {
  if (d >= 6 || !tk.some((t) => t.type === 'string' && t.prefix.includes('f') && t.value.includes('{'))) return tk;
  const out = [];
  for (const t of tk) { out.push(t); if (t.type === 'string' && t.prefix.includes('f') && t.value.includes('{')) for (const ex of [...(t.interpolations || []), ...extractFormatSpecExprs(t.value)]) out.push(SEMI, ...expandTokens(tokenizePython(ex), d + 1), SEMI); }
  return out;
};
const hasIdent = (tk, nm, bare = false) => tk.some((x, k) => x.type === 'ident' && x.value === nm && tk[k - 1]?.value !== '.' && (!bare || (tk[k + 1]?.value !== '.' && tk[k + 1]?.value !== '['))), mentionsIdent = (tk, nm) => hasIdent(expandTokens(tk), nm);
const isBoolGuard = (lt, nm) => (lt[0]?.value === 'if' || lt[0]?.value === 'elif') && ((lt.length === 3 && lt[1].value === nm && lt[2].value === ':') || (lt.length === 4 && lt[1].value === 'not' && lt[2].value === nm && lt[3].value === ':'));
let _tokCache = { src: null, stmts: null };
const logicalLinesOf = (text) => (_tokCache.src === text ? _tokCache.stmts : (_tokCache = { src: text, stmts: splitLogicalLines(tokenizePython(text)) }).stmts);
const matchClose = (toks, open) => { if (!isOpen(toks[open])) return -1; for (let i = open, d = 0; i < toks.length; i += 1) { if (isOpen(toks[i])) d += 1; else if (isClose(toks[i]) && --d === 0) return i; } return -1; };
const unwrapToks = (toks) => { let a = toks; while (a.length >= 2 && a[0].type === 'punct' && a[0].value === '(' && matchClose(a, 0) === a.length - 1) a = a.slice(1, -1); return a; };
const toksToText = (toks) => toks.map((t) => (t.type === 'string' ? '""' : t.value)).join(' '), toksHaveInput = (toks) => INPUT_RE.test(toksToText(expandTokens(toks)));
const blockEnd = (stmts, i) => { let e = i; for (let j = i + 1; j < stmts.length && stmts[j].indent > stmts[i].indent; j += 1) e = j; return e; };
const stmtIdxAt = (stmts, line1) => { let b = -1; for (let i = 0; i < stmts.length && stmts[i].line <= line1; i += 1) { if (stmts[i].line === line1) return i; b = i; } return b; };
const splitToks = (toks, sep) => { const out = []; let d = 0, cur = []; for (const t of toks) { if (isOpen(t)) d += 1; else if (isClose(t) && d > 0) d -= 1; if (d === 0 && t.type !== 'string' && t.value === sep) { out.push(cur); cur = []; } else cur.push(t); } return [...out, cur]; };
const splitTernary = (toks) => { const a = splitToks(toks, 'if'), b = a.length === 2 ? splitToks(a[1], 'else') : []; return b.length === 2 ? { thenT: a[0], condT: b[0], elseT: b[1] } : null; };
const parseBasesText = (raw) => (!raw || !raw.trim() ? [] : raw.split(',').map((p) => p.trim()).filter(Boolean).map((p) => (IDENT_RE.test(p) ? p : '*')));
const modPathOf = (rel) => rel.replace(/(?:\/__init__)?\.pyi?$/, ''), dirOf = (rel) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');
const mapSet = (m, k, init) => (m.has(k) ? m.get(k) : m.set(k, init()).get(k));
module.exports = { TX_MODES, SEMI, blockEnd, dirOf, expandTokens, extractFormatSpecExprs, hasIdent, isBoolGuard, isClose, isOpen, isPlainStr, isTxLit, logicalLinesOf, mapSet, matchClose, mentionsIdent, modPathOf, parseBasesText, scanFExpr, splitTernary, splitToks, stmtIdxAt, toksHaveInput, toksToText, unwrapToks };

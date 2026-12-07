'use strict';
/**
 * Fail-closed Python SQL proofs (`ast-python-lexer`) for SQLite `BEGIN <mode>`,
 * Oracle `'"%s".currval'` sequence helpers, and DDL `CREATE|ALTER|DROP DATABASE` suffix helpers.
 */
const { tokenizePython, splitLogicalLines } = require('./ast-python-lexer');
const { nameSites, computedNameCouldBe, dynamicLookups, dynamicallyReachable, enclosingClass, classAncestry, maskedOf, defParams, argumentFor, closingBracket, INPUT_RE, IDENT_RE } = require('./python-cross-def');
const TX_MODES = new Set(['DEFERRED', 'IMMEDIATE', 'EXCLUSIVE', 'READ UNCOMMITTED', 'READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE']);
const TX_ATTR = /^self\s*\.\s*(_?(?:transaction_mode|isolation_level))$/, SEQ_FN = /^_(?:get_)?(?:[a-z_]*_)?sequence_name$/, DDL_FN = /^_?(?:sql_table_creation_suffix|get_database_create_suffix|[a-z_]*creation_suffix|[a-z_]*create_suffix)$/;
const BEGIN_RE = { fstring: /^\s*BEGIN\s+\{([^{}]+)\}(?:\s+TRANSACTION)?\s*$/i, percent: /^\s*BEGIN\s+%s(?:\s+TRANSACTION)?\s*$/i, format: /^\s*BEGIN\s+\{\}(?:\s+TRANSACTION)?\s*$/i };
const SEQ_RE = { fstring: /^\s*(?:SELECT\s+)?"?\{([^{}]+)\}"?\.(?:currval|nextval)(?:\s+FROM\s+DUAL)?\s*$/i, percent: /^\s*(?:SELECT\s+)?"?%s"?\.(?:currval|nextval)(?:\s+FROM\s+DUAL)?\s*$/i, format: /^\s*(?:SELECT\s+)?"?\{\}"?\.(?:currval|nextval)(?:\s+FROM\s+DUAL)?\s*$/i };
const ESCAPERS = new Set(['quote_name', 'quote_ident', 'quote_identifier']), CTRL_KW = new Set(['if', 'for', 'while', 'try', 'with', 'match', 'async']);
const ASSIGN_OPS = new Set(['=', '+=', '-=', '*=', '/=', '//=', '%=', '**=', '&=', '|=', '^=', '<<=', '>>=']), PY_KW = new Set(['self', 'cls', 'None', 'True', 'False', 'if', 'else', 'and', 'or', 'not', 'in', 'is']);
const isPlainStr = (t) => Boolean(t && t.type === 'string' && !t.prefix.includes('f')), isTxLit = (t) => isPlainStr(t) && TX_MODES.has(t.value.trim().toUpperCase());
const isOpen = (t) => t?.type === 'punct' && (t.value === '(' || t.value === '[' || t.value === '{'), isClose = (t) => t?.type === 'punct' && (t.value === ')' || t.value === ']' || t.value === '}');
const SEMI = { type: 'punct', value: ';' }, DIRECT_CLS_RE = /^[^\S\n]*class\s+([A-Za-z_]\w*)\s*(?:\(([^)]*)\))?\s*:/gm;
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
function definedClassesOf(repo) {
  if (repo._pyDefinedCls) return repo._pyDefinedCls;
  const defined = new Set(), bases = new Map(), byFile = new Map(), filesOf = new Map(), fileClsBases = new Map();
  for (const src of repo.texts().sources) if (/\.pyi?$/.test(src.rel) && /\bclass\b/.test(src.text)) for (const m of maskedOf(repo, src).matchAll(DIRECT_CLS_RE)) {
    const nm = m[1], bs = parseBasesText(m[2]), bSet = mapSet(bases, nm, () => new Set());
    defined.add(nm); mapSet(byFile, src.rel, () => new Set()).add(nm); mapSet(filesOf, nm, () => new Set()).add(src.rel);
    mapSet(fileClsBases, src.rel, () => []).push({ name: nm, bases: bs });
    for (const b of bs) bSet.add(b);
  }
  return (repo._pyDefinedCls = { defined, bases, byFile, filesOf, fileClsBases });
}
function resolvedImportsOf(stmts, rel) {
  const segs = dirOf(rel) ? dirOf(rel).split('/') : [], out = [];
  for (const { tokens: tk } of stmts) {
    if (tk[0]?.value === 'import') { for (const p of splitToks(tk.slice(1), ',')) { const asI = p.findIndex((x) => x.value === 'as'), mod = p.slice(0, asI < 0 ? p.length : asI).map((x) => x.value).join(''); if (mod) out.push({ path: mod.replace(/\./g, '/'), name: null, alias: asI >= 0 ? p[asI + 1]?.value : mod.split('.')[0], rel: false }); } continue; }
    if (tk[0]?.value !== 'from') continue;
    const impI = tk.findIndex((x) => x.value === 'import');
    let dots = 0, p = 1;
    while (p < impI && (tk[p].value === '.' || tk[p].value === '...')) { dots += tk[p].value.length; p += 1; }
    if (impI < 2 || (dots > 0 && dots - 1 > segs.length)) continue;
    const mod = tk.slice(p, impI).map((x) => x.value).join('').replace(/\./g, '/'), base = dots > 0 ? [...segs.slice(0, segs.length - (dots - 1)), ...(mod ? mod.split('/') : [])].join('/') : mod;
    for (const it of splitToks(unwrapToks(tk.slice(impI + 1)), ',')) { const asI = it.findIndex((x) => x.value === 'as'); if (it[0]?.value) out.push({ path: base, name: it[0].value, alias: asI >= 0 ? it[asI + 1]?.value : it[0].value, rel: dots > 0 }); }
  }
  return out;
}
function impMatchesTarget(imp, sRel, targetRel) {
  const tMod = modPathOf(targetRel), tDir = dirOf(targetRel), sDir = dirOf(sRel);
  const match = (p) => Boolean(p) && (p === tMod || (p.includes('/') && tMod.endsWith(`/${p}`)) || (!imp.rel && sDir && `${sDir}/${p}` === tMod) || (/\/__init__\.pyi?$/.test(targetRel) && p.startsWith(`${tMod}/`)));
  return match(imp.path) || (imp.name === '*' ? (imp.path === tDir || (imp.path.includes('/') && tDir.endsWith(`/${imp.path}`))) : (Boolean(imp.name) && match(imp.path ? `${imp.path}/${imp.name}` : imp.name)));
}
const directBasesOfStmt = (tk) => { if (tk[2]?.value !== '(') return []; const cl = matchClose(tk, 2); return cl < 0 ? ['*'] : splitToks(tk.slice(3, cl), ',').filter((p) => p.length > 0).map((p) => (p.length === 1 && p[0].type === 'ident' ? p[0].value : '*')); };
function allAncestorsKnown(repo, stmts, cls) {
  const ownBases = cls ? directBasesOfStmt(stmts[cls.start].tokens) : null;
  if (!ownBases || ownBases.includes('*') || (ownBases.length > 0 && repo && repo.texts().blind)) return false;
  if (ownBases.length === 0) return true;
  const map = repo ? definedClassesOf(repo) : null, local = map ? null : new Map(stmts.filter((s) => s.tokens[0]?.value === 'class' && s.tokens[1]?.type === 'ident').map((s) => [s.tokens[1].value, directBasesOfStmt(s.tokens)])), q = [...ownBases], seen = new Set([cls.name]);
  while (q.length > 0) { const cur = q.pop(); if (cur === 'object' || seen.has(cur)) continue; seen.add(cur); if (map ? !map.defined.has(cur) : !local.has(cur)) return false; for (const b of (map ? map.bases.get(cur) : local.get(cur)) || []) { if (b === '*') return false; q.push(b); } }
  return true;
}
const sameHierarchy = (repo, c1, c2) => { if (!c1 || !c2 || c1 === c2) return true; const anc = classAncestry(repo); return Boolean(anc.get(c1)?.has(c2) || anc.get(c2)?.has(c1) || [...anc.values()].some((s) => s.has(c1) && s.has(c2))); };
const unmaskedStmtsOf = (repo, masked) => { const mText = masked.join('\n').replace(/\r/g, ''); if (repo && !repo._pyByMasked) { repo._pyByMasked = new Map(); for (const s of repo.texts().sources) if (/\.pyi?$/.test(s.rel)) repo._pyByMasked.set(maskedOf(repo, s).replace(/\r/g, ''), s.text); } return logicalLinesOf((repo && repo._pyByMasked.get(mText)) || mText); };
function classOrAncestorDefines(repo, masked, defLine, cls, fn, sites, helpers) {
  if (!cls || defLine < 0) return false;
  const mStmts = unmaskedStmtsOf(repo, masked), mIdx = stmtIdxAt(mStmts, defLine + 1), mCls = mIdx >= 0 ? enclosingBlock(mStmts, mIdx, 'class') : null;
  if (!mCls || mStmts[mIdx]?.line !== defLine + 1 || !isBoundInstanceSelf(mStmts, mCls, { start: mIdx, end: blockEnd(mStmts, mIdx) }, 'self') || !allAncestorsKnown(repo, mStmts, mCls)) return false;
  const myAnc = classAncestry(repo).get(cls);
  return helpers.classDefines(masked, defLine, fn) || Boolean(myAnc && sites.defs.some((d) => myAnc.has(enclosingClass(d.masked, d.at))));
}
const isLoopStmt = (tk) => tk[0]?.value === 'for' || tk[0]?.value === 'while' || (tk[0]?.value === 'async' && tk[1]?.value === 'for');
const loopEndOf = (stmts, sc, idx) => { let end = idx >= sc.bodyStart && isLoopStmt(stmts[idx].tokens) ? blockEnd(stmts, idx) : idx, lim = stmts[idx]?.indent ?? 0; for (let k = idx - 1; k >= sc.bodyStart; k -= 1) if (stmts[k].indent < lim) { lim = stmts[k].indent; if (isLoopStmt(stmts[k].tokens)) end = Math.max(end, blockEnd(stmts, k)); } return Math.min(end, sc.end); };
const isDefHead = (tk) => Boolean(tk && (tk[0]?.value === 'def' || (tk[0]?.value === 'async' && tk[1]?.value === 'def')));
function isBoundMethod(stmts, cls, def, receiver = 'self', expectDec = null) {
  if (!cls || !def || !receiver || def.start <= cls.start || def.start > cls.end) return false;
  const tk = stmts[def.start]?.tokens, defName = isDefHead(tk) && tk[tk.length - 1]?.value === ':' ? (tk[0].value === 'async' ? tk[2]?.value : tk[1]?.value) : null;
  const encCls = defName ? enclosingBlock(stmts, def.start, 'class') : null, encDef = defName ? enclosingBlock(stmts, def.start, 'def') : null;
  if (!defName || !encCls || encCls.start !== cls.start || (encDef && encDef.start > cls.start)) return false;
  const hasDec = def.start > 0 && stmts[def.start - 1].indent === stmts[def.start].indent && stmts[def.start - 1].tokens[0]?.value === '@';
  if (expectDec ? (!hasDec || stmts[def.start - 1].tokens[1]?.value !== expectDec || (def.start > 1 && stmts[def.start - 2].indent === stmts[def.start].indent && stmts[def.start - 2].tokens[0]?.value === '@')) : hasDec) return false;
  const open = tk.findIndex((x) => x.type === 'punct' && x.value === '('), cl = open >= 0 ? matchClose(tk, open) : -1, p0 = open >= 0 && cl > open ? splitToks(tk.slice(open + 1, cl), ',')[0] : null;
  if (!p0 || p0.length === 0 || p0[0].type !== 'ident' || p0[0].value !== receiver || (p0.length > 1 && p0[1].value !== ':' && p0[1].value !== '=')) return false;
  const end = def.end ?? blockEnd(stmts, def.start);
  for (let i = def.start + 1; i <= end; i += 1) if (stmtRebinds(stmts[i].tokens, receiver, true)) return false;
  for (let i = end + 1; i <= cls.end; i += 1) { const d = enclosingBlock(stmts, i, 'def'); if (enclosingBlock(stmts, i, 'class')?.start === cls.start && (!d || d.start < cls.start) && stmtRebinds(stmts[i].tokens, defName, true)) return false; }
  for (let i = cls.end + 1; i < stmts.length; i += 1) { const stk = expandTokens(stmts[i].tokens); if (cls.name && stk.some((t, k) => isBadSetattr(stk, k, defName, false) || (t.value === '.' && stk[k - 1]?.value === cls.name && stk[k + 1]?.value === defName && isAttrWrite(stk, k)))) return false; }
  return true;
}
const isBoundInstanceSelf = (stmts, cls, def, receiver = 'self') => isBoundMethod(stmts, cls, def, receiver, null);
const enclosingBlock = (stmts, idx, kind) => { for (let i = idx - 1, lim = stmts[idx].indent; i >= 0; i -= 1) { if (stmts[i].indent >= lim) continue; const tk = stmts[i].tokens; if ((kind === 'class' && tk[0]?.value === 'class') || (kind === 'def' && isDefHead(tk))) return { start: i, end: blockEnd(stmts, i), indent: stmts[i].indent, name: tk[0].value === 'async' ? tk[2]?.value : tk[1]?.value }; lim = stmts[i].indent; } return null; };
const defParamNames = (tk) => { const out = new Set(), open = tk.findIndex((x) => x.type === 'punct' && x.value === '('), cl = open >= 0 ? matchClose(tk, open) : -1; if (open >= 0 && cl > open) for (const p of splitToks(tk.slice(open + 1, cl), ',')) { const t = p[0]?.value === '*' || p[0]?.value === '**' ? p[1] : p[0]; if (t?.type === 'ident') out.add(t.value); } return out; };
const scopeRangeOf = (stmts, idx) => { const def = enclosingBlock(stmts, idx, 'def'), params = new Set(); if (!def) return { bodyStart: 0, end: stmts.length - 1, params, def: null }; for (let cur = def; cur; cur = enclosingBlock(stmts, cur.start, 'def')) for (const nm of defParamNames(stmts[cur.start].tokens)) params.add(nm); return { bodyStart: def.start + 1, end: def.end, params, def }; };
function stmtRebinds(toks, name, bare = false) {
  const tk = expandTokens(toks);
  for (let i = 0, d = 0; i < tk.length; i += 1) {
    const t = tk[i], v = t.value;
    if (isOpen(t)) { d += 1; continue; }
    if (isClose(t)) { d = Math.max(0, d - 1); continue; }
    if (d === 0 && t.type !== 'string' && ASSIGN_OPS.has(v) && hasIdent(tk.slice(0, i), name, bare)) return true;
    if (t.type !== 'ident') continue;
    if ((v === name && tk[i - 1]?.value !== '.' && tk[i + 1]?.value === ':=') || ((v === 'def' || v === 'class') && tk[i + 1]?.type === 'ident' && tk[i + 1].value === name)) return true;
    if (v === 'for') { const inI = tk.findIndex((x, k) => k > i && x.type === 'ident' && x.value === 'in'); if (hasIdent(tk.slice(i + 1, inI < 0 ? tk.length : inI), name, bare)) return true; }
    if (((v === 'case' && i === 0) || v === 'as' || v === 'import' || v === 'global' || v === 'nonlocal' || v === 'del') && hasIdent(tk.slice(i + 1), name, bare)) return true;
  }
  return false;
}
function isTxModesLit(toks, imm = false) {
  let t = toks, wrapped = false;
  if (t.length >= 3 && (t[0].value === 'frozenset' || t[0].value === 'tuple' || (!imm && t[0].value === 'set')) && t[1].type === 'punct' && t[1].value === '(' && matchClose(t, 1) === t.length - 1) { t = t.slice(2, -1); wrapped = true; }
  if (t.length < 2 || !isOpen(t[0]) || matchClose(t, 0) !== t.length - 1 || (imm && !wrapped && t[0].value !== '(')) return false;
  const parts = splitToks(t.slice(1, -1), ',');
  if (t[0].value === '(' && parts.length < 2) return false;
  if (parts.length > 0 && parts[parts.length - 1].length === 0) parts.pop();
  return parts.length > 0 && parts.every((p) => p.length === 1 && isTxLit(p[0]));
}
function isTxModesContainer(toks, stmts, cls, sc, repo, srcText) {
  if (isTxModesLit(toks, false)) return true;
  const t = unwrapToks(toks);
  if (t.length === 3 && t[0].value === 'self' && t[1].value === '.' && t[2].type === 'ident' && cls) {
    const attr = t[2].value;
    if (!isBoundInstanceSelf(stmts, cls, sc?.def, 'self') || !allAncestorsKnown(repo, stmts, cls) || hasExternalAttrWrite(repo, srcText, stmts, attr, cls, cls.name, true)) return false;
    let found = null, writes = 0, bInd = stmts[cls.start + 1]?.indent;
    for (let i = cls.start + 1; i <= cls.end; i += 1) { const st = stmts[i], tk = st.tokens, inDef = enclosingBlock(stmts, i, 'def'); if (enclosingBlock(stmts, i, 'class')?.start === cls.start && (!inDef || inDef.start < cls.start) && stmtRebinds(tk, attr)) { writes += 1; if (st.indent === bInd && tk[0]?.value === attr && tk[1]?.value === '=') found = tk.slice(2); } }
    return writes === 1 && found !== null && isTxModesLit(found, true);
  }
  const nm = t.length === 1 && t[0].type === 'ident' && !sc?.params?.has(t[0].value) ? t[0].value : null;
  if (!nm || hasExternalAttrWrite(repo, srcText, stmts, nm, null, null, true)) return false;
  let found = null, writes = 0;
  for (const st of stmts) if (stmtRebinds(st.tokens, nm)) { writes += 1; if (st.indent === 0 && st.tokens[0]?.value === nm && st.tokens[1]?.value === '=') found = st.tokens.slice(2); }
  return writes === 1 && found !== null && isTxModesLit(found, true);
}
const matchInCheck = (toks, v, neg) => { const t = unwrapToks(toks); if (t[0]?.value !== v) return null; const k = t[1]?.value === '.' && t[2]?.value === 'upper' && t[3]?.value === '(' && t[4]?.value === ')' ? 5 : 1; return neg ? (t[k]?.value === 'not' && t[k + 1]?.value === 'in' ? t.slice(k + 2) : null) : (t[k]?.value === 'in' ? t.slice(k + 1) : null); };
const isNotNone = (toks, v) => { const t = unwrapToks(toks); return t.length === 4 && t[0].value === v && t[1].value === 'is' && t[2].value === 'not' && t[3].value === 'None'; };
function isVarDominatedByTxGuard(varName, stmts, sc, targetIdx, cls, allowNull, repo, srcText, line1 = stmts[targetIdx].line) {
  if (!sc?.def) return false;
  const targetLine = stmts[targetIdx].line, scanEnd = loopEndOf(stmts, sc, targetIdx), isOwnParam = defParamNames(stmts[sc.def.start].tokens).has(varName), defCls = enclosingBlock(stmts, sc.def.start, 'class')?.start;
  if (stmts.some((s) => (s.line === targetLine || s.line === line1) && stmtRebinds(s.tokens, varName))) return false;
  for (let j = sc.bodyStart; j <= sc.end; j += 1) {
    const jtk = stmts[j].tokens;
    if (jtk.some((t, k) => t.type === 'ident' && (t.value === 'nonlocal' || t.value === 'global') && jtk.slice(k + 1).some((x, m) => x.type === 'ident' && x.value === varName && jtk[k + m]?.value !== '.')) || (enclosingBlock(stmts, j, 'def')?.start !== sc.def.start && stmtRebinds(jtk, varName))) return false;
  }
  for (let i = sc.bodyStart; i < targetIdx && stmts[i].line < targetLine && stmts[i].line < line1; i += 1) {
    const tk = stmts[i].tokens;
    if (tk[0]?.value !== 'if' || stmts.slice(i, scanEnd + 1).some((s) => stmtRebinds(s.tokens, varName))) continue;
    if (!isOwnParam && !stmts.slice(sc.bodyStart, i).some((s, off) => s.line < stmts[i].line && enclosingBlock(stmts, sc.bodyStart + off, 'def')?.start === sc.def.start && enclosingBlock(stmts, sc.bodyStart + off, 'class')?.start === defCls && stmtRebinds(s.tokens, varName, true))) continue;
    let colon = -1;
    for (let c = 1, d = 0; c < tk.length; c += 1) { if (isOpen(tk[c])) d += 1; else if (isClose(tk[c])) d = Math.max(0, d - 1); else if (tk[c].type === 'punct' && tk[c].value === ':' && d === 0) { colon = c; break; } }
    if (colon < 0) continue;
    const cond = unwrapToks(tk.slice(1, colon)), inline = tk.slice(colon + 1), bEnd = inline.length > 0 ? i : blockEnd(stmts, i);
    if (targetIdx > bEnd) {
      if (stmts.slice(bEnd + 1, targetIdx + 1).some((s) => s.indent < stmts[i].indent) || splitToks(cond, 'or').length > 1) continue;
      const bInd = inline.length === 0 && i + 1 <= bEnd ? stmts[i + 1].indent : -1;
      const exits = inline.length > 0 ? (inline[0].value === 'raise' || inline[0].value === 'return') : stmts.slice(i + 1, bEnd + 1).some((s) => s.indent === bInd && (s.tokens[0]?.value === 'raise' || s.tokens[0]?.value === 'return'));
      let cont = exits ? matchInCheck(cond, varName, true) : null;
      if (exits && !cont && allowNull) { const a = splitToks(cond, 'and'); if (a.length === 2) cont = isNotNone(a[0], varName) ? matchInCheck(a[1], varName, true) : (isNotNone(a[1], varName) ? matchInCheck(a[0], varName, true) : null); }
      if (cont && isTxModesContainer(cont, stmts, cls, sc, repo, srcText)) return true;
    } else if (inline.length === 0 && targetIdx > i && targetIdx <= bEnd && splitToks(cond, 'or').length === 1 && splitToks(cond, 'and').some((c) => { const cont = matchInCheck(c, varName, false); return Boolean(cont) && isTxModesContainer(cont, stmts, cls, sc, repo, srcText); })) return true;
  }
  return false;
}
const hasTopAssignAfter = (tk, pos) => { for (let j = 0, d = 0; j < tk.length; j += 1) { if (isOpen(tk[j])) d += 1; else if (isClose(tk[j])) d = Math.max(0, d - 1); else if (j >= pos && d === 0 && tk[j].type !== 'string' && ASSIGN_OPS.has(tk[j].value)) return true; } return false; };
function isAttrWrite(tk, dotIdx) {
  if (hasTopAssignAfter(tk, dotIdx + 2) || (tk[0]?.type === 'ident' && tk[0].value === 'del')) return true;
  for (let i = 0; i < dotIdx; i += 1) {
    if (tk[i].value === 'for') { const inI = tk.findIndex((x, k) => k > i && x.type === 'ident' && x.value === 'in'); if (inI < 0 || dotIdx < inI) return true; }
    if (tk[i].value === 'as') { let d = 0, ok = true; for (let j = i + 1; j < dotIdx; j += 1) { if (isOpen(tk[j])) d += 1; else if (isClose(tk[j])) d = Math.max(0, d - 1); else if (tk[j].value === ':' || tk[j].value === ';' || (d === 0 && tk[j].value === ',')) { ok = false; break; } } if (ok) return true; }
  }
  return false;
}
const isOwnRecv = (t, ownOk) => Boolean(ownOk && t?.type === 'ident' && ((t.value === 'self' && ownOk.self) || (t.value === 'cls' && ownOk.cls)));
const isOwnDot = (tk, k, ownOk) => Boolean(ownOk && tk[k - 1]?.value === '.' && ((isOwnRecv(tk[k - 2], ownOk) && tk[k - 3]?.value !== '.') || ((ownOk.self || ownOk.cls) && tk[k - 2]?.value === ')' && tk[k - 3]?.value === '(' && tk[k - 4]?.value === 'super' && tk[k - 5]?.value !== '.')));
const isBadSetattr = (tk, k, attr, allowDyn, ownOk = null) => {
  if (tk[k].type !== 'ident' || tk[k].value !== 'setattr' || tk[k + 1]?.type !== 'punct' || tk[k + 1]?.value !== '(') return false;
  const cl = matchClose(tk, k + 1), args = cl > k ? splitToks(tk.slice(k + 2, cl), ',') : [], a0 = args[0] ? unwrapToks(args[0]) : [], a1 = args[1] ? unwrapToks(args[1]) : [];
  if (cl <= k || args.some((a) => a.some((x) => isPlainStr(x) && x.value === attr))) return true;
  return Boolean(allowDyn && !(args.length >= 2 && !a0.some((x) => x.value === '*' || x.value === '**') && a1.length === 1 && isPlainStr(a1[0]) && a1[0].value !== attr) && !(a0.length === 1 && isOwnRecv(a0[0], ownOk)));
};
const isReadOnlyDictIn = (tk, k) => tk[k].value === '__dict__' && tk[k - 1]?.value === '.' && tk[k - 2]?.type === 'ident' && tk[k - 3]?.value === 'in' && (isPlainStr(tk[k - 4]) || (tk[k - 4]?.value === 'not' && isPlainStr(tk[k - 5]))) && (!tk[k + 1] || tk[k + 1].value === ':' || tk[k + 1].value === 'and' || tk[k + 1].value === 'or' || tk[k + 1].value === ')');
const hasDynAttrEscape = (tk, ownOk = null) => tk.some((x, k) => {
  if (x.type !== 'ident') return false;
  if (x.value === '__dict__') return !isReadOnlyDictIn(tk, k) && !isOwnDot(tk, k, ownOk);
  if (x.value === '__setattr__') {
    if (!ownOk) return true;
    if ((k === 1 && tk[0]?.value === 'def') || isOwnDot(tk, k, ownOk)) return false;
    const cl = tk[k - 1]?.value === '.' && tk[k - 2]?.value === 'object' && tk[k - 3]?.value !== '.' && tk[k + 1]?.value === '(' ? matchClose(tk, k + 1) : -1, a0 = cl > k + 1 ? unwrapToks(splitToks(tk.slice(k + 2, cl), ',')[0] || []) : [];
    return !(a0.length === 1 && isOwnRecv(a0[0], ownOk));
  }
  if (x.value !== 'vars' || tk[k - 1]?.value === '.' || tk[k + 1]?.type !== 'punct' || tk[k + 1]?.value !== '(') return false;
  if (!ownOk) return true;
  const cl = matchClose(tk, k + 1), args = cl > k + 1 ? splitToks(tk.slice(k + 2, cl), ',').filter((p) => p.length > 0) : [], a0 = args.length === 1 ? unwrapToks(args[0]) : [];
  return !(a0.length === 1 && isOwnRecv(a0[0], ownOk));
});
const isSiblingOnlyAncFile = (sStmts, ancNames) => { let hasSib = false; for (const { tokens: tk } of sStmts) { const t0 = tk[0]?.value; if (t0 === 'import' || t0 === 'from') continue; if (t0 === 'class') { if (directBasesOfStmt(tk).some((b) => ancNames.has(b))) hasSib = true; continue; } if (tk.some((t) => t.type === 'ident' && ancNames.has(t.value))) return false; } return hasSib; };
function hasExternalAttrWrite(repo, srcText, stmts, attr, cls, clsName, isConst = false) {
  const scan = (sList, isCur, fileRel = false) => sList.some((st, i) => {
    const tk = expandTokens(st.tokens), enc = enclosingBlock(sList, i, 'class'), inCur = Boolean(cls && isCur && enc?.start === cls.start);
    const sameCls = !enc || !clsName || !repo || sameHierarchy(repo, clsName, enc.name), inDef = enc && enclosingBlock(sList, i, 'def');
    const allowDyn = isCur || fileRel || Boolean(enc && sameCls), ownOk = enc && (!clsName || !sameCls) ? { self: isBoundMethod(sList, enc, inDef, 'self', null), cls: isBoundMethod(sList, enc, inDef, 'cls', 'classmethod') } : null;
    if (allowDyn ? hasDynAttrEscape(tk, ownOk) : (hasDynAttrEscape(tk, null) && tk.some((x) => isPlainStr(x) && x.value === attr))) return true;
    if (enc && sameCls && isDefHead(tk) && (tk[0].value === 'async' ? tk[2]?.value : tk[1]?.value) === attr) return true;
    if (enc && !inCur && sameCls && (!inDef || inDef.start < enc.start) && stmtRebinds(tk, attr) && !(st.tokens[0]?.value === attr && st.tokens[1]?.value === '=' && (isConst ? isTxModesLit(st.tokens.slice(2), true) : (st.tokens.length === 3 && (isTxLit(st.tokens[2]) || st.tokens[2].value === 'None'))))) return true;
    return tk.some((t, k) => isBadSetattr(tk, k, attr, allowDyn, ownOk) || (t.value === '.' && tk[k + 1]?.value === attr && isAttrWrite(tk, k) && (isConst || tk[k - 1]?.value !== 'self' || (!inCur && sameCls))));
  });
  if (scan(stmts, true, true)) return true;
  if (!repo) return false;
  const curNorm = srcText.replace(/\r/g, ''), sources = repo.texts().sources, srcByRel = new Map(sources.map((s) => [s.rel, s])), curSrc = sources.find((s) => /\.pyi?$/.test(s.rel) && s.text.replace(/\r/g, '') === curNorm) || null, defMap = definedClassesOf(repo);
  const tFiles = new Set(curSrc ? [curSrc.rel] : []), tNames = new Set(clsName ? [clsName] : []), ancNames = new Set(), ancFiles = new Set();
  if (clsName) {
    const q = cls ? directBasesOfStmt(stmts[cls.start].tokens) : [...(defMap.bases.get(clsName) || [])];
    while (q.length > 0) { const a = q.pop(); if (a === 'object' || a === '*' || ancNames.has(a)) continue; ancNames.add(a); for (const f of defMap.filesOf.get(a) || []) if (f !== curSrc?.rel) ancFiles.add(f); for (const b of defMap.bases.get(a) || []) q.push(b); }
    for (let ch = true; ch;) {
      ch = false;
      for (const [rel, list] of defMap.fileClsBases) {
        const src = srcByRel.get(rel);
        if (!src || !list.some((c) => !tNames.has(c.name) || !tFiles.has(rel)) || (!list.some((c) => c.bases.some((b) => tNames.has(b) || b === '*')) && ![...tFiles].some((f) => src.text.includes(modPathOf(f).split('/').pop())))) continue;
        const imps = rel === curSrc?.rel ? [] : resolvedImportsOf(logicalLinesOf(src.text), rel), hitImps = imps.filter((imp) => [...tFiles].some((tf) => impMatchesTarget(imp, rel, tf))), importsT = hitImps.length > 0, aliasHit = new Set(hitImps.map((imp) => imp.alias));
        for (const c of list) if (c.bases.some((b) => (tNames.has(b) && (rel === curSrc?.rel || importsT || (!imps.some((imp) => imp.alias === b) && (defMap.filesOf.get(b)?.size ?? 0) <= 1))) || aliasHit.has(b) || (b === '*' && importsT))) { if (!tNames.has(c.name)) { tNames.add(c.name); ch = true; } if (!tFiles.has(rel)) { tFiles.add(rel); ch = true; } }
      }
    }
  }
  const dynRel = (s, sList) => {
    const imps = resolvedImportsOf(sList, s.rel), sDefs = defMap.byFile.get(s.rel), hasTok = (nm) => sList.some((st) => st.tokens.some((t) => t.type === 'ident' && t.value === nm));
    return imps.some((imp) => [...tFiles].some((tf) => impMatchesTarget(imp, s.rel, tf))) || ancFiles.has(s.rel) || Boolean(clsName && [...tNames].some((tn) => !sDefs?.has(tn) && hasTok(tn))) || Boolean(clsName && ancNames.size > 0 && (imps.some((imp) => [...ancFiles].some((af) => impMatchesTarget(imp, s.rel, af))) || [...ancNames].some(hasTok)) && !isSiblingOnlyAncFile(sList, ancNames));
  };
  return repo.texts().blind || computedNameCouldBe(repo, attr, clsName) || sources.some((s) => {
    if (!/\.pyi?$/.test(s.rel) || s.text.replace(/\r/g, '') === curNorm) return false;
    const hasA = s.text.includes(attr), hasD = /setattr|__dict__|\bvars\s*\(/.test(s.text);
    if (!hasA && !hasD) return false;
    const sList = logicalLinesOf(s.text), fRel = hasD && dynRel(s, sList);
    return (hasA || fRel) && scan(sList, false, fRel);
  });
}
function singleDirectBind(v, stmts, sc, before) {
  const tDef = enclosingBlock(stmts, before, 'def'), tCls = enclosingBlock(stmts, before, 'class'), bInd = tDef ? stmts[tDef.start + 1]?.indent : (tCls ? stmts[tCls.start + 1]?.indent : 0);
  let bindIdx = -1, binds = 0;
  for (let i = sc.bodyStart; i <= sc.end; i += 1) { const st = stmts[i], tk = st.tokens; if (!stmtRebinds(tk, v)) continue; binds += 1; if (i < before && st.line < stmts[before].line && st.indent === bInd && enclosingBlock(stmts, i, 'def')?.start === tDef?.start && enclosingBlock(stmts, i, 'class')?.start === tCls?.start && tk[0]?.value === v && tk[1]?.value === '=') bindIdx = i; }
  return binds === 1 && bindIdx >= 0 ? { bindIdx, rhs: stmts[bindIdx].tokens.slice(2), tDef, tCls } : null;
}
const singleTxLitVar = (v, stmts, sc, before, allowNone, repo, srcText) => { const b = singleDirectBind(v, stmts, sc, before); return Boolean(b) && (Boolean(b.tDef) || !repo || !hasExternalAttrWrite(repo, srcText, stmts, v, b.tCls, b.tCls?.name, false)) && b.rhs.length === 1 && ((allowNone && b.rhs[0].value === 'None') || isTxLit(b.rhs[0])); };
const txRhsVar = (rhs) => { const t = unwrapToks(rhs), tern = splitTernary(t), base = tern ? unwrapToks(tern.thenT) : t; if (tern) { const e = unwrapToks(tern.elseT), c = unwrapToks(tern.condT), v = base[0]?.value; if (e.length !== 1 || e[0].value !== 'None' || !v || (c.length === 1 ? c[0].value !== v : !isNotNone(c, v))) return null; } return base.length === 1 && base[0].type === 'ident' ? base[0].value : (base.length === 5 && base[0].type === 'ident' && base.slice(1).map((x) => x.value).join('') === '.upper()' ? base[0].value : null); };
function isBeginModeSafe(lines, at, expr, repo) {
  const e = expr.trim(), srcText = lines.join('\n'), stmts = logicalLinesOf(srcText), idx = e && !INPUT_RE.test(e) ? stmtIdxAt(stmts, at + 1) : -1;
  if (idx < 0) return false;
  const attrM = TX_ATTR.exec(e);
  if (attrM) {
    const cls = enclosingBlock(stmts, idx, 'class'), def = enclosingBlock(stmts, idx, 'def'), attr = attrM[1];
    if (!isBoundInstanceSelf(stmts, cls, def, 'self') || !allAncestorsKnown(repo, stmts, cls) || hasExternalAttrWrite(repo, srcText, stmts, attr, cls, cls.name)) return false;
    let count = 0;
    const bInd = stmts[cls.start + 1]?.indent;
    for (let i = cls.start + 1; i <= cls.end; i += 1) {
      const tk = stmts[i].tokens, inDef = enclosingBlock(stmts, i, 'def');
      if (enclosingBlock(stmts, i, 'class')?.start !== cls.start) continue;
      if ((!inDef || inDef.start < cls.start) && stmtRebinds(tk, attr)) { if (stmts[i].indent !== bInd || tk[0]?.value !== attr || tk[1]?.value !== '=' || tk.length !== 3 || (!isTxLit(tk[2]) && tk[2].value !== 'None')) return false; if (isTxLit(tk[2])) count += 1; continue; }
      for (let k = 0; k < tk.length; k += 1) {
        if (tk[k].value !== 'self' || tk[k + 1]?.value !== '.' || tk[k + 2]?.value !== attr || !isAttrWrite(tk, k + 1)) continue;
        if (tk[k + 3]?.value !== '=' || !isBoundInstanceSelf(stmts, cls, inDef, 'self')) return false;
        const rhs = tk.slice(k + 4), isLit = rhs.length === 1 && (rhs[0].value === 'None' || isTxLit(rhs[0])), v = (count += 1, isLit) ? null : txRhsVar(rhs), sc = v && scopeRangeOf(stmts, i);
        if (!isLit && (!v || (!isVarDominatedByTxGuard(v, stmts, sc, i, cls, true, repo, srcText) && !(!sc.params.has(v) && singleTxLitVar(v, stmts, sc, i, true, repo, srcText))))) return false;
      }
    }
    return count > 0;
  }
  const sc = IDENT_RE.test(e) ? scopeRangeOf(stmts, idx) : null, cls = sc && enclosingBlock(stmts, idx, 'class');
  return Boolean(sc) && ((!sc.params.has(e) && singleTxLitVar(e, stmts, sc, idx, false, repo, srcText)) || isVarDominatedByTxGuard(e, stmts, sc, idx, cls, false, repo, srcText, at + 1));
}
const isDottedChain = (tk) => tk.length > 0 && tk.length % 2 === 1 && tk.every((x, i) => (i % 2 === 0 ? x.type === 'ident' : x.value === '.'));
const isEscaperToks = (toks) => { const t = unwrapToks(toks), o = t.findIndex((x) => x.type === 'punct' && x.value === '('); return o >= 1 && matchClose(t, o) === t.length - 1 && isDottedChain(t.slice(0, o)) && (ESCAPERS.has(t[o - 1].value) || (t[o - 1].value === 'Identifier' && t[o - 2]?.value === '.' && t[o - 3]?.value === 'sql')); };
const isQuoteWrapperToks = (t, repo, maskedAll, defLine, helpers) => t.length >= 5 && t[0].value === 'self' && t[1].value === '.' && t[2].type === 'ident' && t[3].type === 'punct' && t[3].value === '(' && matchClose(t, 3) === t.length - 1 && helpers.isQuoteWrapperCall(toksToText(t), repo, maskedAll, defLine);
const importsFromDjangoDbUtils = (stmts, name) => { let ok = false; for (const st of stmts) { const tk = st.tokens, impI = st.indent === 0 && tk[0]?.value === 'from' ? tk.findIndex((x) => x.value === 'import') : -1; if (impI > 1 && tk.slice(1, impI).map((x) => x.value).join('') === 'django.db.backends.utils' && splitToks(unwrapToks(tk.slice(impI + 1)), ',').some((p) => p.length === 1 && p[0].type === 'ident' && p[0].value === name)) { ok = true; continue; } if (stmtRebinds(tk, name)) return false; } return ok; };
function isTruncateToks(toks, stmts) {
  let t = unwrapToks(toks);
  if (t.length >= 5 && t[t.length - 4].value === '.' && (t[t.length - 3].value === 'upper' || t[t.length - 3].value === 'lower') && t[t.length - 2].value === '(' && t[t.length - 1].value === ')') t = t.slice(0, -4);
  if (t.length < 4 || t[0].value !== 'truncate_name' || t[1].value !== '(' || matchClose(t, 1) !== t.length - 1 || toksHaveInput(t) || !importsFromDjangoDbUtils(stmts, 'truncate_name')) return false;
  const args = splitToks(t.slice(2, -1), ',').filter((p) => p.length > 0), a0 = args.length >= 1 && args.length <= 3 ? unwrapToks(args[0]) : [];
  if (isEscaperToks(a0)) return true;
  const inner = a0.length >= 4 && a0[0].value === 'strip_quotes' && a0[1].value === '(' && matchClose(a0, 1) === a0.length - 1 && importsFromDjangoDbUtils(stmts, 'strip_quotes') ? unwrapToks(a0.slice(2, -1)) : [];
  return (inner.length === 1 && inner[0].type === 'ident' && !INPUT_RE.test(inner[0].value)) || isEscaperToks(inner);
}
function defStmtsAndReturns(d) {
  const stmts = logicalLinesOf(d.src.text), defLine1 = d.masked.slice(0, d.at).split('\n').length, start = stmtIdxAt(stmts, defLine1);
  const isDef = start >= 0 && isDefHead(stmts[start].tokens), end = isDef ? blockEnd(stmts, start) : -1, body = isDef ? stmts.slice(start + 1, end + 1) : [];
  if (!isDef || body.some((s) => toksHaveInput(s.tokens) || s.tokens.some((t, i) => i > 0 && t.type !== 'string' && t.value === 'return'))) return null;
  const returns = body.map((s, idx) => (s.tokens[0]?.value === 'return' ? { idx, toks: s.tokens.slice(1) } : null)).filter(Boolean);
  return returns.length > 0 ? { stmts, start, end, body, returns, defLine: defLine1 - 1, maskedAll: d.masked.split('\n') } : null;
}
function isSafeSeqRet(toks, retIdx, info, execCur, rowVars, repo, helpers, depth) {
  const t = unwrapToks(toks), tern = t.length && !toksHaveInput(t) ? splitTernary(t) : null;
  if (!t.length || toksHaveInput(t)) return false;
  if (tern) return !toksHaveInput(tern.condT) && isSafeSeqRet(tern.thenT, retIdx, info, execCur, rowVars, repo, helpers, depth) && isSafeSeqRet(tern.elseT, retIdx, info, execCur, rowVars, repo, helpers, depth);
  if ((t.length === 1 && (t[0].value === 'None' || isPlainStr(t[0]))) || isEscaperToks(t) || isTruncateToks(t, info.stmts) || isQuoteWrapperToks(t, repo, info.maskedAll, info.defLine, helpers)) return true;
  if (t.length >= 3 && isPlainStr(t[0]) && /^[A-Za-z0-9_%]+$/.test(t[0].value) && t[1].value === '%' && (isTruncateToks(t.slice(2), info.stmts) || isEscaperToks(t.slice(2)))) return true;
  if ((t.length === 8 && execCur.has(t[0].value) && retIdx > execCur.get(t[0].value) && t.slice(1).map((x) => x.value).join('') === '.fetchone()[0]') || (t.length === 4 && rowVars.has(t[0].value) && retIdx > rowVars.get(t[0].value) && t.slice(1).map((x) => x.value).join('') === '[0]')) return true;
  return depth < 1 && t.length >= 5 && t[0].value === 'self' && t[1].value === '.' && t[2].type === 'ident' && t[3].value === '(' && matchClose(t, 3) === t.length - 1 && verifySeqHelper(t[2].value, true, info.maskedAll, info.defLine, repo, helpers, depth + 1);
}
function verifySeqHelper(fn, isSelf, masked, defLine, repo, helpers, depth) {
  if (!/^_[A-Za-z]/.test(fn) || /^__.*__$/.test(fn)) return false;
  const cls = helpers.classOf(masked, defLine), sites = nameSites(repo, fn);
  if (!sites || sites.defs.length === 0 || computedNameCouldBe(repo, fn, cls) || (isSelf && !classOrAncestorDefines(repo, masked, defLine, cls, fn, sites, helpers))) return false;
  const defs = sites.defs.filter((d) => (isSelf ? sameHierarchy(repo, cls, enclosingClass(d.masked, d.at)) : enclosingClass(d.masked, d.at) === null));
  return defs.length > 0 && defs.every((d) => {
    const info = defStmtsAndReturns(d), params = defParams(d.masked, d.open);
    if (!info || !params || (isSelf && !isBoundInstanceSelf(info.stmts, enclosingBlock(info.stmts, info.start, 'class'), { start: info.start, end: info.end }, 'self'))) return false;
    const pNames = new Set(params.map((p) => p.name)), bInd = info.body[0]?.indent, execCur = new Map(), rowVars = new Map();
    for (let si = 0; si < info.body.length; si += 1) {
      const s = info.body[si], tk = s.tokens;
      if (s.indent !== bInd) continue;
      if (tk[0]?.type === 'ident' && tk[1]?.value === '.' && tk[2]?.value === 'execute' && tk[3]?.value === '(' && !execCur.has(tk[0].value)) execCur.set(tk[0].value, si);
      if (tk.length === 7 && tk[0].type === 'ident' && !pNames.has(tk[0].value) && tk[1].value === '=' && execCur.has(tk[2].value) && si > execCur.get(tk[2].value) && tk.slice(3).map((x) => x.value).join('') === '.fetchone()' && info.body.filter((x) => stmtRebinds(x.tokens, tk[0].value)).length === 1) rowVars.set(tk[0].value, si);
    }
    return info.returns.every((r) => isSafeSeqRet(r.toks, r.idx, info, execCur, rowVars, repo, helpers, depth));
  });
}
function anyIdentTainted(toks, stmts, sc, targetIdx, seen = new Map()) {
  const etk = expandTokens(toks);
  if (toksHaveInput(etk)) return true;
  const maxLine = stmts[loopEndOf(stmts, sc, targetIdx)]?.line ?? 0;
  for (let k = 0; k < etk.length; k += 1) {
    const t = etk[k];
    if (t.type !== 'ident' || etk[k - 1]?.value === '.' || PY_KW.has(t.value) || (seen.get(t.value) ?? -1) >= maxLine) continue;
    seen.set(t.value, maxLine);
    for (let i = sc.bodyStart; i <= sc.end && stmts[i].line <= maxLine; i += 1) {
      const st = stmts[i];
      if (!stmtRebinds(st.tokens, t.value)) continue;
      const stToks = expandTokens(st.tokens);
      if (toksHaveInput(stToks)) return true;
      if (st.tokens[0]?.value === 'case') { let m = i - 1; while (m >= sc.bodyStart && !(stmts[m].indent < st.indent && stmts[m].tokens[0]?.value === 'match')) m -= 1; if (m < sc.bodyStart || anyIdentTainted(stmts[m].tokens.slice(1), stmts, sc, m, seen)) return true; continue; }
      if (anyIdentTainted(st.tokens[0]?.value === t.value && ASSIGN_OPS.has(st.tokens[1]?.value) ? st.tokens.slice(2) : stToks, stmts, sc, i, seen)) return true;
    }
  }
  return false;
}
const isSeqHelperCall = (rawToks, stmts, tokSc, targetIdx, masked, sc, repo, helpers) => {
  if (!repo || repo.texts().blind) return false;
  const tk = unwrapToks(rawToks), isSelf = tk[0]?.value === 'self' && tk[1]?.value === '.', fnI = isSelf ? 2 : 0, op = fnI + 1;
  return tk[fnI]?.type === 'ident' && SEQ_FN.test(tk[fnI].value) && tk[op]?.type === 'punct' && tk[op]?.value === '(' && matchClose(tk, op) === tk.length - 1 && !toksHaveInput(tk) && !anyIdentTainted(tk.slice(op + 1, -1), stmts, tokSc, targetIdx) && verifySeqHelper(tk[fnI].value, isSelf, masked, sc.defLine, repo, helpers, 0);
};
function isSequenceNameSafe(lines, masked, at, expr, repo, helpers) {
  const e = expr.trim(), eToks = e ? tokenizePython(e) : [], srcText = lines.join('\n'), stmts = logicalLinesOf(srcText), idx = e && !toksHaveInput(eToks) ? stmtIdxAt(stmts, at + 1) : -1;
  if (idx < 0) return false;
  const sc = helpers.scopeOf(masked, at), tokSc = scopeRangeOf(stmts, idx);
  if (isEscaperToks(eToks) || isSeqHelperCall(eToks, stmts, tokSc, idx, masked, sc, repo, helpers)) return true;
  if (!IDENT_RE.test(e) || tokSc.params.has(e)) return false;
  const b = singleDirectBind(e, stmts, tokSc, idx);
  return Boolean(b) && !toksHaveInput(b.rhs) && (Boolean(b.tDef) || !repo || !hasExternalAttrWrite(repo, srcText, stmts, e, b.tCls, b.tCls?.name, false)) && (isEscaperToks(b.rhs) || isSeqHelperCall(b.rhs, stmts, tokSc, b.bindIdx, masked, sc, repo, helpers));
}
function isBeginOrSequenceSqlCallSafe({ style, inner, args, lines, masked, at, repo, helpers }) {
  if (style === 'fstring') { if (inner.includes('{{') || inner.includes('}}')) return false; const txM = BEGIN_RE.fstring.exec(inner), seqM = !txM && SEQ_RE.fstring.exec(inner); return txM ? isBeginModeSafe(lines, at, txM[1], repo) : Boolean(seqM) && isSequenceNameSafe(lines, masked, at, seqM[1], repo, helpers); }
  return Boolean(args && args.length === 1) && (BEGIN_RE[style].test(inner) ? isBeginModeSafe(lines, at, args[0], repo) : SEQ_RE[style].test(inner) && isSequenceNameSafe(lines, masked, at, args[0], repo, helpers));
}
const readStep = (tk, i, key) => {
  if (tk[i]?.type === 'punct' && tk[i].value === '[' && isPlainStr(tk[i + 1]) && (!key || tk[i + 1].value === key) && tk[i + 2]?.type === 'punct' && tk[i + 2].value === ']') return i + 3;
  if (tk[i]?.value === '.' && tk[i + 1]?.value === 'get' && tk[i + 2]?.type === 'punct' && tk[i + 2].value === '(' && isPlainStr(tk[i + 3]) && (!key || tk[i + 3].value === key)) { const cl = matchClose(tk, i + 2); if (cl === i + 4 || (!key && cl === i + 6 && tk[i + 4]?.value === ',' && (tk[i + 5]?.value === 'None' || isPlainStr(tk[i + 5])))) return cl + 1; }
  return -1;
};
const isNonTestKeyStep = (tk, i) => (tk[i]?.type === 'punct' && tk[i].value === '[' && isPlainStr(tk[i + 1]) && tk[i + 1].value !== 'TEST' && tk[i + 2]?.type === 'punct' && tk[i + 2].value === ']' ? i + 3 : (tk[i]?.value === '.' && tk[i + 1]?.value === 'get' && tk[i + 2]?.type === 'punct' && tk[i + 2].value === '(' && isPlainStr(tk[i + 3]) && tk[i + 3].value !== 'TEST' && matchClose(tk, i + 2) > i + 3 ? matchClose(tk, i + 2) + 1 : -1));
const settingsPre = (tk) => (tk[0]?.value === 'self' && tk[1]?.value === '.' ? (tk[2]?.value === 'connection' && tk[3]?.value === '.' && tk[4]?.value === 'settings_dict' ? 5 : (tk[2]?.value === 'settings_dict' ? 3 : -1)) : -1);
const isSettingsRhs = (tk) => { const p = settingsPre(tk); return p > 0 && readStep(tk, p, 'TEST') === tk.length; };
const isSafeSettingsUse = (tk, k) => { const e = readStep(tk, k + 1, null); return e > 0 && !ASSIGN_OPS.has(tk[e]?.value) && tk[e]?.value !== '.' && tk[e]?.value !== '['; };
function isSafeSettingsCallArg(etk, k, stmts, repo, curRel) {
  if (!stmts || !repo || repo.texts().blind || !curRel || etk[k - 1]?.value !== '.') return false;
  let cs = k, open = -1, d = 0, argIdx = 0;
  while (cs >= 2 && etk[cs - 1]?.value === '.' && etk[cs - 2]?.type === 'ident') cs -= 2;
  for (let i = cs - 1; i >= 0; i -= 1) { if (isClose(etk[i])) d += 1; else if (isOpen(etk[i])) { if (d === 0) { if (etk[i].value === '(') open = i; break; } d -= 1; } else if (d === 0 && etk[i].value === ',') argIdx += 1; }
  if ((open < 3 ? -1 : matchClose(etk, open)) <= k || (etk[cs - 1]?.value !== '(' && etk[cs - 1]?.value !== ',') || (etk[k + 1]?.value !== ',' && etk[k + 1]?.value !== ')') || etk[open - 1]?.type !== 'ident' || etk[open - 2]?.value !== '.' || etk[open - 3]?.type !== 'ident' || etk[open - 4]?.value === '.') return false;
  const clsAlias = etk[open - 3].value, fnName = etk[open - 1].value;
  if (splitToks(etk.slice(open + 1, cs), ',').some((a) => a.some((x) => x.value === '*' || x.value === '**' || x.value === '=')) || stmts.some((s) => (isDefHead(s.tokens) && defParamNames(s.tokens).has(clsAlias)) || (s.tokens[0]?.value !== 'from' && s.tokens[0]?.value !== 'import' && stmtRebinds(s.tokens, clsAlias, true)))) return false;
  const imp = resolvedImportsOf(stmts, curRel).find((x) => x.alias === clsAlias && x.name && x.name !== '*'), targets = imp ? repo.texts().sources.filter((s) => /\.pyi?$/.test(s.rel) && (modPathOf(s.rel) === imp.path || (imp.path.includes('/') && modPathOf(s.rel).endsWith(`/${imp.path}`)))) : [];
  if (targets.length !== 1) return false;
  const tStmts = logicalLinesOf(targets[0].text), cIdxs = tStmts.map((s, i) => (s.indent === 0 && s.tokens[0]?.value === 'class' && s.tokens[1]?.value === imp.name ? i : -1)).filter((i) => i >= 0);
  if (cIdxs.length !== 1) return false;
  const cEnd = blockEnd(tStmts, cIdxs[0]), fIdxs = [];
  for (let i = cIdxs[0] + 1; i <= cEnd; i += 1) if (enclosingBlock(tStmts, i, 'class')?.start === cIdxs[0] && !enclosingBlock(tStmts, i, 'def') && tStmts[i].tokens[0]?.value === 'def' && tStmts[i].tokens[1]?.value === fnName) fIdxs.push(i);
  const fI = fIdxs.length === 1 ? fIdxs[0] : -1, fEnd = fI >= 0 ? blockEnd(tStmts, fI) : -1, dec = fI > 0 && tStmts[fI - 1].indent === tStmts[fI].indent && tStmts[fI - 1].tokens[0]?.value === '@' ? tStmts[fI - 1].tokens[1]?.value : null;
  if (fI < 0 || (dec !== 'classmethod' && dec !== 'staticmethod') || (fI > 1 && tStmts[fI - 2].indent === tStmts[fI].indent && tStmts[fI - 2].tokens[0]?.value === '@')) return false;
  for (let i = fEnd + 1; i <= cEnd; i += 1) if (enclosingBlock(tStmts, i, 'class')?.start === cIdxs[0] && !enclosingBlock(tStmts, i, 'def') && stmtRebinds(tStmts[i].tokens, fnName, true)) return false;
  const ftk = tStmts[fI].tokens, fo = ftk.findIndex((x) => x.type === 'punct' && x.value === '('), fc = fo >= 0 ? matchClose(ftk, fo) : -1, pToks = fo >= 0 && fc > fo ? splitToks(ftk.slice(fo + 1, fc), ',')[dec === 'classmethod' ? argIdx + 1 : argIdx] : null, pName = pToks?.[0]?.type === 'ident' ? pToks[0].value : null;
  return Boolean(pName) && tStmts.slice(fI + 1, fEnd + 1).every((st) => { const btk = expandTokens(st.tokens); return !stmtRebinds(btk, pName, true) && !(btk.some((t) => t.type === 'ident' && t.value === 'del') && hasIdent(btk, pName)) && btk.every((t, j) => !(t.type === 'ident' && t.value === pName && btk[j - 1]?.value !== '.') || isNonTestKeyStep(btk, j + 1) > 0); });
}
const settingsDictIsPure = (body, bInd, vars, testOnly = false, stmts = null, repo = null, curRel = null) => body.every((st) => {
  const etk = expandTokens(st.tokens);
  if (!etk.some((t) => t.type === 'ident' && t.value === 'settings_dict')) return true;
  const hasDel = etk.some((t) => t.type === 'ident' && t.value === 'del'), safeBind = st.indent === bInd && st.tokens[0]?.type === 'ident' && vars.has(st.tokens[0].value) && st.tokens[1]?.value === '=' && isSettingsRhs(st.tokens.slice(2));
  return etk.every((t, k) => {
    if (t.type !== 'ident' || t.value !== 'settings_dict' || (safeBind && k < st.tokens.length) || (testOnly && isNonTestKeyStep(etk, k + 1) > 0)) return true;
    if (hasDel) return false;
    const e1 = readStep(etk, k + 1, 'TEST'), e2 = e1 > 0 ? readStep(etk, e1, null) : -1;
    return (e2 > 0 && etk[k - 1]?.value === '.' && !ASSIGN_OPS.has(etk[e2]?.value) && etk[e2]?.value !== '.' && etk[e2]?.value !== '[' && !isAttrWrite(etk, k - 1)) || (testOnly && isSafeSettingsCallArg(etk, k, stmts, repo, curRel));
  });
});
const isSettingsLookup = (toks, sInfo) => { if (!sInfo?.pure) return false; const t = unwrapToks(toks), p = settingsPre(t), e1 = p > 0 ? readStep(t, p, 'TEST') : -1; return (sInfo.vars.has(t[0]?.value) && readStep(t, 1, null) === t.length) || (e1 > 0 && readStep(t, e1, null) === t.length); };
const classSettingsTestPure = (stmts, cls, repo, curRel) => { for (let i = cls.start + 1; i <= cls.end; i += 1) { if (!isDefHead(stmts[i].tokens)) continue; const end = blockEnd(stmts, i); if (stmts.slice(i + 1, end + 1).some((s) => expandTokens(s.tokens).some((t) => t.type === 'ident' && t.value === 'settings_dict')) && !settingsVarsIn(stmts, i + 1, end, false, true, repo, curRel).pure) return false; i = end; } return true; };
function settingsVarsIn(stmts, start, end, checkClass = true, testOnly = false, repo = null, curRel = null) {
  const body = start <= end ? stmts.slice(start, end + 1) : [], bInd = body[0]?.indent, vars = new Set();
  for (let i = 0; i < body.length; i += 1) {
    const tk = body[i].tokens, nm = tk[0]?.value;
    if (body[i].indent === bInd && tk[0]?.type === 'ident' && tk[1]?.value === '=' && isSettingsRhs(tk.slice(2)) && body.every((x, j) => { if (j === i || !mentionsIdent(x.tokens, nm)) return true; const etk = expandTokens(x.tokens); return j > i && !stmtRebinds(x.tokens, nm) && !etk.some((t) => t.type === 'ident' && t.value === 'del') && etk.every((t, k) => !(t.type === 'ident' && t.value === nm && etk[k - 1]?.value !== '.') || isSafeSettingsUse(etk, k)); })) vars.add(nm);
  }
  const cls = checkClass && start > 0 && start <= end ? enclosingBlock(stmts, start, 'class') : null, def = checkClass && start > 0 && start <= end ? enclosingBlock(stmts, start, 'def') : null;
  return { vars, pure: (!checkClass || isBoundInstanceSelf(stmts, cls, def, 'self')) && settingsDictIsPure(body, bInd, vars, testOnly, stmts, repo, curRel) && (!cls || classSettingsTestPure(stmts, cls, repo, curRel)) };
}
function paramAlwaysSettingsOrLit(repo, fn, sites, d, pName) {
  if (!/^_[A-Za-z]/.test(fn) || /^__.*__$/.test(fn) || !sites || sites.calls.length === 0 || sites.defs.some((df) => dynamicallyReachable(repo, fn, df.src, enclosingClass(df.masked, df.at))) || dynamicLookups(repo).some((x) => x.fromInput && x.called)) return false;
  const params = defParams(d.masked, d.open), idx = params ? params.findIndex((p) => p.name === pName) : -1;
  if (idx <= 0 || params[idx].kind !== 'positional') return false;
  const defSafe = splitToks(tokenizePython(d.src.text.slice(d.open + 1, closingBracket(d.masked, d.open))), ',').some((p) => p.length === 3 && p[0]?.value === pName && p[1]?.value === '=' && (p[2]?.value === 'None' || (isPlainStr(p[2]) && p[2].value === '')));
  return sites.calls.every((c) => {
    const args = argumentFor(c, pName, idx, true);
    if (!args) return defSafe && !c.args.some((a) => a.masked.startsWith('*') || a.masked.startsWith(`${pName}=`) || a.masked.startsWith(`${pName} =`)) && c.args.filter((a) => !/^[A-Za-z_]\w*\s*=(?!=)/.test(a.masked)).length < idx;
    const cStmts = logicalLinesOf(c.src.text), cIdx = stmtIdxAt(cStmts, c.src.text.slice(0, c.at).split('\n').length), cSc = cIdx >= 0 ? scopeRangeOf(cStmts, cIdx) : { bodyStart: 0, end: -1 }, cSet = settingsVarsIn(cStmts, cSc.bodyStart, cSc.end, true, false, repo, c.src.rel);
    return args.every((a) => { const tk = tokenizePython(a); return (tk.length === 1 && (tk[0].value === 'None' || isPlainStr(tk[0]))) || isSettingsLookup(tk, cSet); });
  });
}
function isSafeDdlOp(toks, ctx) {
  const t = unwrapToks(toks);
  if (!t.length || toksHaveInput(t)) return false;
  if ((t.length === 1 && isPlainStr(t[0])) || isEscaperToks(t) || isQuoteWrapperToks(t, ctx.repo, ctx.info.maskedAll, ctx.info.defLine, ctx.helpers) || isSettingsLookup(t, ctx.sVars)) return true;
  return t.length === 1 && t[0].type === 'ident' && ctx.pNames.has(t[0].value) && ctx.info.body.every((s) => !stmtRebinds(s.tokens, t[0].value)) && paramAlwaysSettingsOrLit(ctx.repo, ctx.fn, ctx.sites, ctx.d, t[0].value);
}
function isSafeDdlToks(toks, ctx) {
  const t = unwrapToks(toks), tern = t.length && !toksHaveInput(t) ? splitTernary(t) : null;
  if (!t.length || toksHaveInput(t)) return false;
  if (tern) return !toksHaveInput(tern.condT) && isSafeDdlToks(tern.thenT, ctx) && isSafeDdlToks(tern.elseT, ctx);
  for (const sep of ['and', 'or', '+']) { const ps = splitToks(t, sep); if (ps.length > 1) return ps.every((p) => isSafeDdlToks(p, ctx)); }
  if ((t.length === 1 && (isPlainStr(t[0]) || ctx.strVars.has(t[0].value))) || isEscaperToks(t) || isQuoteWrapperToks(t, ctx.repo, ctx.info.maskedAll, ctx.info.defLine, ctx.helpers)) return true;
  if (t.length === 6 && isPlainStr(t[0]) && t[1].value === '.' && t[2].value === 'join' && t[3].value === '(' && ctx.listVars.has(t[4].value) && t[5].value === ')') return true;
  if (t.length >= 5 && isPlainStr(t[0]) && t[1].value === '.' && t[2].value === 'format' && t[3].value === '(' && matchClose(t, 3) === t.length - 1) { const fa = splitToks(t.slice(4, -1), ',').filter((p) => p.length > 0); return fa.length > 0 && fa.every((a) => isSafeDdlOp(a, ctx)); }
  if (t.length >= 3 && isPlainStr(t[0]) && t[1].value === '%') { const pa = splitToks(unwrapToks(t.slice(2)), ',').filter((p) => p.length > 0); return pa.length > 0 && pa.every((a) => isSafeDdlOp(a, ctx)); }
  return ctx.depth < 1 && t.length >= 5 && t[0].value === 'self' && t[1].value === '.' && t[2].type === 'ident' && t[3].value === '(' && matchClose(t, 3) === t.length - 1 && verifyDdlSuffixHelper(t[2].value, ctx.repo, ctx.info.maskedAll, ctx.info.defLine, ctx.helpers, ctx.depth + 1);
}
function verifyDdlSuffixHelper(fn, repo, masked, defLine, helpers, depth) {
  const cls = helpers.classOf(masked, defLine), sites = nameSites(repo, fn);
  if (!sites || sites.defs.length === 0 || computedNameCouldBe(repo, fn, cls) || !classOrAncestorDefines(repo, masked, defLine, cls, fn, sites, helpers)) return false;
  const defs = sites.defs.filter((d) => sameHierarchy(repo, cls, enclosingClass(d.masked, d.at)));
  return defs.length > 0 && defs.every((d) => {
    const info = defStmtsAndReturns(d);
    if (!info || !isBoundInstanceSelf(info.stmts, enclosingBlock(info.stmts, info.start, 'class'), { start: info.start, end: info.end }, 'self')) return false;
    const params = defParams(d.masked, d.open) || [], ctx = { repo, fn, sites, d, info, helpers, depth, pNames: new Set(params.slice(1).map((p) => p.name)), sVars: settingsVarsIn(info.stmts, info.start + 1, info.end, true, false, repo, d.src.rel), strVars: new Set(), listVars: new Set() }, bInd = info.body[0]?.indent;
    let seenCtrl = false;
    for (let si = 0; si < info.body.length; si += 1) {
      const s = info.body[si], tk = s.tokens, nm = tk[0]?.value;
      if (s.indent === bInd && CTRL_KW.has(nm)) { seenCtrl = true; continue; }
      const isStr = tk.length === 3 && tk[0].type === 'ident' && tk[1].value === '=' && isPlainStr(tk[2]) && tk[2].value === '', isList = tk.length === 4 && tk[0].type === 'ident' && tk[1].value === '=' && tk[2].value === '[' && tk[3].value === ']';
      if (seenCtrl || s.indent !== bInd || (!isStr && !isList) || ctx.pNames.has(nm) || ctx.strVars.has(nm) || ctx.listVars.has(nm)) continue;
      let ok = true, inits = 0;
      for (let li = 0; li < info.body.length; li += 1) {
        const l = info.body[li], lt = l.tokens, elt = expandTokens(lt);
        if (!hasIdent(elt, nm)) continue;
        if (l === s) { inits += 1; continue; }
        if (li < si || !(isBoolGuard(lt, nm) || (isList && lt.length >= 6 && lt[0].value === nm && lt[1].value === '.' && lt[2].value === 'append' && lt[3].value === '(' && matchClose(lt, 3) === lt.length - 1 && !mentionsIdent(lt.slice(4, -1), nm) && isSafeDdlToks(lt.slice(4, -1), ctx)) || (isList && lt[0]?.value === 'return' && !stmtRebinds(lt, nm) && elt.every((x, k) => !(x.type === 'ident' && x.value === nm && elt[k - 1]?.value !== '.') || (k >= 4 && isPlainStr(elt[k - 4]) && elt[k - 3].value === '.' && elt[k - 2].value === 'join' && elt[k - 1].value === '(' && elt[k + 1]?.value === ')'))) || (isStr && lt.length >= 3 && lt[0].value === nm && lt[1].value === '+=' && !mentionsIdent(lt.slice(2), nm) && isSafeDdlToks(lt.slice(2), ctx)) || (isStr && lt[0]?.value === 'return' && !stmtRebinds(lt, nm)))) { ok = false; break; }
      }
      if (ok && inits === 1) (isList ? ctx.listVars : ctx.strVars).add(nm);
    }
    return info.returns.every((r) => isSafeDdlToks(r.toks, ctx));
  });
}
const isDdlSuffixHelperCall = (expr, repo, masked, defLine, helpers) => { const tk = unwrapToks(tokenizePython(expr.trim())); return (tk.length === 1 && isPlainStr(tk[0]) && tk[0].value === '') || (Boolean(repo && !repo.texts().blind && !toksHaveInput(tk)) && tk[0]?.value === 'self' && tk[1]?.value === '.' && tk[2]?.type === 'ident' && DDL_FN.test(tk[2].value) && tk[3]?.type === 'punct' && tk[3]?.value === '(' && matchClose(tk, 3) === tk.length - 1 && verifyDdlSuffixHelper(tk[2].value, repo, masked, defLine, helpers, 0)); };

module.exports = { isBeginOrSequenceSqlCallSafe, isDdlSuffixHelperCall };

'use strict';
/**
 * Fail-closed Python SQL proofs (via `ast-python-lexer`) for SQLite `BEGIN <mode>`,
 * Oracle `'"%s".currval'` sequence helpers, and DDL `CREATE|ALTER|DROP DATABASE` suffix helpers.
 */
const { tokenizePython, splitLogicalLines } = require('./ast-python-lexer');
const { nameSites, computedNameCouldBe, dynamicLookups, dynamicallyReachable, enclosingClass, classAncestry, defParams, argumentFor, closingBracket, INPUT_RE, IDENT_RE } = require('./python-cross-def');
const TX_MODES = new Set(['DEFERRED', 'IMMEDIATE', 'EXCLUSIVE', 'READ UNCOMMITTED', 'READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE']);
const TX_ATTR = /^self\s*\.\s*(_?(?:transaction_mode|isolation_level))$/;
const BEGIN_RE = { fstring: /^\s*BEGIN\s+\{([^{}]+)\}(?:\s+TRANSACTION)?\s*$/i, percent: /^\s*BEGIN\s+%s(?:\s+TRANSACTION)?\s*$/i, format: /^\s*BEGIN\s+\{\}(?:\s+TRANSACTION)?\s*$/i };
const SEQ_RE = { fstring: /^\s*(?:SELECT\s+)?"?\{([^{}]+)\}"?\.(?:currval|nextval)(?:\s+FROM\s+DUAL)?\s*$/i, percent: /^\s*(?:SELECT\s+)?"?%s"?\.(?:currval|nextval)(?:\s+FROM\s+DUAL)?\s*$/i, format: /^\s*(?:SELECT\s+)?"?\{\}"?\.(?:currval|nextval)(?:\s+FROM\s+DUAL)?\s*$/i };
const SEQ_HELPER = /^(?:(self)\s*\.\s*)?(_(?:get_)?(?:[a-z_]*_)?sequence_name)\s*\(/;
const DDL_SUFFIX = /^self\s*\.\s*(_?(?:sql_table_creation_suffix|get_database_create_suffix|[a-z_]*creation_suffix|[a-z_]*create_suffix))\s*\(/;
const ESCAPERS = new Set(['quote_name', 'quote_ident', 'quote_identifier']);
const ASSIGN_OPS = new Set(['=', '+=', '-=', '*=', '/=', '//=', '%=', '**=', '&=', '|=', '^=', '<<=', '>>=']);
const CTRL_KW = new Set(['if', 'for', 'while', 'try', 'with', 'match', 'async']);
const PY_KW = new Set(['self', 'cls', 'None', 'True', 'False', 'if', 'else', 'and', 'or', 'not', 'in', 'is']);
const isPlainStr = (t) => Boolean(t && t.type === 'string' && !t.prefix.includes('f'));
const isTxLit = (t) => isPlainStr(t) && TX_MODES.has(t.value.trim().toUpperCase());
const mentionsIdent = (tk, nm) => tk.some((x, k) => x.type === 'ident' && x.value === nm && tk[k - 1]?.value !== '.');
const isBoolGuard = (lt, nm) => (lt[0]?.value === 'if' || lt[0]?.value === 'elif') && ((lt.length === 3 && lt[1].value === nm && lt[2].value === ':') || (lt.length === 4 && lt[1].value === 'not' && lt[2].value === nm && lt[3].value === ':'));
let _tokCache = { src: null, stmts: null };
const logicalLinesOf = (text) => (_tokCache.src === text ? _tokCache.stmts : (_tokCache = { src: text, stmts: splitLogicalLines(tokenizePython(text)) }).stmts);
const matchClose = (toks, open) => { for (let i = open, d = 0; i < toks.length; i += 1) { if ('([{'.includes(toks[i].value)) d += 1; else if (')]}'.includes(toks[i].value) && --d === 0) return i; } return -1; };
const unwrapToks = (toks) => { let a = toks; while (a.length >= 2 && a[0].value === '(' && matchClose(a, 0) === a.length - 1) a = a.slice(1, -1); return a; };
const toksToText = (toks) => toks.map((t) => (t.type === 'string' ? (t.prefix.includes('f') ? `f"${t.value}"` : '""') : t.value)).join(' ');
const toksHaveInput = (toks) => toks.some((t) => t.type === 'string' && t.prefix.includes('f') && t.interpolations.some((x) => INPUT_RE.test(x))) || INPUT_RE.test(toksToText(toks));
const blockEnd = (stmts, i) => { let e = i; for (let j = i + 1; j < stmts.length && stmts[j].indent > stmts[i].indent; j += 1) e = j; return e; };
const stmtIdxAt = (stmts, line1) => { let b = -1; for (let i = 0; i < stmts.length; i += 1) { if (stmts[i].line <= line1) b = i; if (stmts[i].line === line1) return i; } return b; };
const splitToks = (toks, sep) => { const out = []; let d = 0, cur = []; for (const t of toks) { if ('([{'.includes(t.value)) d += 1; else if (')]}'.includes(t.value) && d > 0) d -= 1; if (d === 0 && t.value === sep) { out.push(cur); cur = []; } else cur.push(t); } return [...out, cur]; };
const splitTernary = (toks) => { const a = splitToks(toks, 'if'), b = a.length === 2 ? splitToks(a[1], 'else') : []; return b.length === 2 ? { thenT: a[0], condT: b[0], elseT: b[1] } : null; };
const sameHierarchy = (repo, c1, c2) => { if (!c1 || !c2 || c1 === c2) return true; const anc = classAncestry(repo); return Boolean(anc.get(c1)?.has(c2) || anc.get(c2)?.has(c1) || [...anc.values()].some((s) => s.has(c1) && s.has(c2))); };
const classOrAncestorDefines = (repo, masked, defLine, cls, fn, sites, helpers) => {
  if (helpers.classDefines(masked, defLine, fn)) return true;
  const anc = cls ? classAncestry(repo) : null, myAnc = anc?.get(cls);
  return Boolean(myAnc && [...myAnc].every((a) => a === 'object' || anc.has(a)) && sites.defs.some((d) => myAnc.has(enclosingClass(d.masked, d.at))));
};
function enclosingBlock(stmts, idx, kind) {
  for (let i = idx - 1, lim = stmts[idx].indent; i >= 0; i -= 1) {
    if (stmts[i].indent >= lim) continue;
    const t0 = stmts[i].tokens[0]?.value, t1 = stmts[i].tokens[1]?.value;
    if ((kind === 'class' && t0 === 'class') || (kind === 'def' && (t0 === 'def' || (t0 === 'async' && t1 === 'def')))) return { start: i, end: blockEnd(stmts, i), indent: stmts[i].indent, name: t0 === 'async' ? stmts[i].tokens[2]?.value : t1 };
    lim = stmts[i].indent;
  }
  return null;
}
function scopeRangeOf(stmts, idx) {
  const def = enclosingBlock(stmts, idx, 'def');
  if (!def) return { bodyStart: 0, end: stmts.length - 1, params: new Set() };
  const tk = stmts[def.start].tokens, open = tk.findIndex((x) => x.value === '('), cl = open >= 0 ? matchClose(tk, open) : -1, params = new Set();
  if (open >= 0 && cl > open) for (const p of splitToks(tk.slice(open + 1, cl), ',')) if (p[0]?.type === 'ident') params.add(p[0].value);
  return { bodyStart: def.start + 1, end: def.end, params };
}
function stmtRebinds(toks, name) {
  for (let i = 0, d = 0; i < toks.length; i += 1) {
    const v = toks[i].value;
    if ('([{'.includes(v)) { d += 1; continue; }
    if (')]}'.includes(v)) { d = Math.max(0, d - 1); continue; }
    if (d === 0 && ASSIGN_OPS.has(v) && mentionsIdent(toks.slice(0, i), name)) return true;
    if (toks[i].type === 'ident' && v === name && toks[i - 1]?.value !== '.' && toks[i + 1]?.value === ':=') return true;
    if ((v === 'def' || v === 'class') && toks[i + 1]?.type === 'ident' && toks[i + 1].value === name) return true;
    if (v === 'for') { const inI = toks.findIndex((x, k) => k > i && x.value === 'in'); if (toks.slice(i + 1, inI < 0 ? toks.length : inI).some((x) => x.type === 'ident' && x.value === name)) return true; }
    if (((v === 'case' && i === 0) || v === 'as' || v === 'import' || v === 'global' || v === 'nonlocal' || v === 'del') && toks.slice(i + 1).some((x, k) => x.type === 'ident' && x.value === name && toks[i + k]?.value !== '.')) return true;
  }
  return false;
}
function isTxModesLit(toks, imm = false) {
  let t = toks, wrapped = false;
  if (t.length >= 3 && (t[0].value === 'frozenset' || t[0].value === 'tuple' || (!imm && t[0].value === 'set')) && t[1].value === '(' && matchClose(t, 1) === t.length - 1) { t = t.slice(2, -1); wrapped = true; }
  if (t.length < 2 || !'([{'.includes(t[0].value) || matchClose(t, 0) !== t.length - 1 || (imm && !wrapped && t[0].value !== '(')) return false;
  const parts = splitToks(t.slice(1, -1), ',');
  if (t[0].value === '(' && parts.length < 2) return false;
  if (parts.length > 0 && parts[parts.length - 1].length === 0) parts.pop();
  return parts.length > 0 && parts.every((p) => p.length === 1 && isTxLit(p[0]));
}
function isTxModesContainer(toks, stmts, cls, sc, repo, srcText) {
  if (isTxModesLit(toks, false)) return true;
  const t = unwrapToks(toks);
  if (t.length === 3 && (t[0].value === 'self' || t[0].value === 'cls') && t[1].value === '.' && t[2].type === 'ident' && cls) {
    const attr = t[2].value;
    if (hasExternalAttrWrite(repo, srcText, stmts, attr, cls, cls.name, true)) return false;
    let found = null, writes = 0, bInd = -1;
    for (let i = cls.start + 1; i <= cls.end; i += 1) {
      const st = stmts[i], tk = st.tokens, inDef = enclosingBlock(stmts, i, 'def');
      if (bInd < 0) bInd = st.indent;
      if ((!inDef || inDef.start < cls.start) && tk[0]?.value === attr && ASSIGN_OPS.has(tk[1]?.value)) { writes += 1; if (st.indent === bInd && tk[1].value === '=') found = tk.slice(2); }
    }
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
function isVarDominatedByTxGuard(varName, stmts, sc, targetIdx, cls, allowNull, repo, srcText) {
  for (let i = sc.bodyStart; i < targetIdx; i += 1) {
    const tk = stmts[i].tokens;
    if (tk[0]?.value !== 'if' || stmts.slice(i, targetIdx + 1).some((s) => stmtRebinds(s.tokens, varName))) continue;
    let colon = -1;
    for (let c = 1, d = 0; c < tk.length; c += 1) { if ('([{'.includes(tk[c].value)) d += 1; else if (')]}'.includes(tk[c].value)) d = Math.max(0, d - 1); else if (tk[c].value === ':' && d === 0) { colon = c; break; } }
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
const hasTopAssignAfter = (tk, from) => { for (let j = from, d = 0; j < tk.length; j += 1) { if ('([{'.includes(tk[j].value)) d += 1; else if (')]}'.includes(tk[j].value)) d = Math.max(0, d - 1); else if (d === 0 && ASSIGN_OPS.has(tk[j].value)) return true; } return false; };
function hasExternalAttrWrite(repo, srcText, stmts, attr, cls, clsName, isConst = false) {
  const scan = (sList, isCur) => sList.some((st, i) => {
    const tk = st.tokens, enc = enclosingBlock(sList, i, 'class'), inCur = Boolean(cls && isCur && i >= cls.start && i <= cls.end);
    const sameCls = !enc || !clsName || !repo || sameHierarchy(repo, clsName, enc.name), inDef = enc && enclosingBlock(sList, i, 'def');
    if (sameCls && tk.some((x) => x.value === '__dict__')) return true;
    if (enc && sameCls && ((tk[0]?.value === 'def' && tk[1]?.value === attr) || (tk[0]?.value === 'async' && tk[1]?.value === 'def' && tk[2]?.value === attr))) return true;
    if (enc && !inCur && sameCls && (!inDef || inDef.start < enc.start) && tk[0]?.value === attr && ASSIGN_OPS.has(tk[1]?.value) && (tk[1].value !== '=' || (isConst ? !isTxModesLit(tk.slice(2), true) : (tk.length !== 3 || (!isTxLit(tk[2]) && tk[2].value !== 'None'))))) return true;
    return tk.some((t, k) => (t.value === 'setattr' && tk[k + 1]?.value === '(' && (() => { const cl = matchClose(tk, k + 1); return cl > k && tk.slice(k + 2, cl).some((x) => isPlainStr(x) && x.value === attr); })()) || (t.value === '.' && tk[k + 1]?.value === attr && hasTopAssignAfter(tk, k + 2) && (isConst || tk[k - 1]?.value !== 'self' || (!inCur && sameCls))));
  });
  const curHit = scan(stmts, true);
  if (curHit || !repo) return curHit;
  const curNorm = srcText.replace(/\r/g, '');
  return repo.texts().blind || computedNameCouldBe(repo, attr, clsName) || repo.texts().sources.some((s) => /\.pyi?$/.test(s.rel) && s.text.includes(attr) && s.text.replace(/\r/g, '') !== curNorm && scan(logicalLinesOf(s.text), false));
}
const singleTxLitVar = (v, stmts, sc, before, allowNone) => {
  let found = null, binds = 0;
  for (let i = sc.bodyStart; i <= sc.end; i += 1) if (stmtRebinds(stmts[i].tokens, v)) { binds += 1; if (i < before && stmts[i].tokens[0]?.value === v && stmts[i].tokens[1]?.value === '=') found = stmts[i].tokens.slice(2); }
  return binds === 1 && found?.length === 1 && ((allowNone && found[0].value === 'None') || isTxLit(found[0]));
};
const txRhsVar = (rhs) => {
  const t = unwrapToks(rhs), tern = splitTernary(t), base = tern ? unwrapToks(tern.thenT) : t;
  if (tern) { const e = unwrapToks(tern.elseT), c = unwrapToks(tern.condT), v = base[0]?.value; if (e.length !== 1 || e[0].value !== 'None' || !v || (c.length === 1 ? c[0].value !== v : !isNotNone(c, v))) return null; }
  return base.length === 1 && base[0].type === 'ident' ? base[0].value : (base.length === 5 && base[0].type === 'ident' && base.slice(1).map((x) => x.value).join('') === '.upper()' ? base[0].value : null);
};
function isBeginModeSafe(lines, at, expr, repo) {
  const e = expr.trim(), srcText = lines.join('\n'), stmts = logicalLinesOf(srcText), idx = e && !INPUT_RE.test(e) ? stmtIdxAt(stmts, at + 1) : -1;
  if (idx < 0) return false;
  const attrM = TX_ATTR.exec(e);
  if (attrM) {
    const cls = enclosingBlock(stmts, idx, 'class'), attr = attrM[1];
    if (!cls || hasExternalAttrWrite(repo, srcText, stmts, attr, cls, cls.name)) return false;
    let count = 0;
    for (let i = cls.start + 1; i <= cls.end; i += 1) {
      const tk = stmts[i].tokens, inDef = enclosingBlock(stmts, i, 'def');
      if ((!inDef || inDef.start < cls.start) && tk[0]?.value === attr && ASSIGN_OPS.has(tk[1]?.value)) {
        if (tk[1].value !== '=' || tk.length !== 3 || (!isTxLit(tk[2]) && tk[2].value !== 'None')) return false;
        if (isTxLit(tk[2])) count += 1;
        continue;
      }
      for (let k = 0; k < tk.length; k += 1) {
        if (tk[k].value !== 'self' || tk[k + 1]?.value !== '.' || tk[k + 2]?.value !== attr || !hasTopAssignAfter(tk, k + 3)) continue;
        if (tk[k + 3]?.value !== '=') return false;
        const rhs = tk.slice(k + 4), v = (count += 1, rhs.length === 1 && (rhs[0].value === 'None' || isTxLit(rhs[0]))) ? null : txRhsVar(rhs), sc = v && scopeRangeOf(stmts, i);
        if (!(rhs.length === 1 && (rhs[0].value === 'None' || isTxLit(rhs[0]))) && (!v || (!isVarDominatedByTxGuard(v, stmts, sc, i, cls, true, repo, srcText) && !(!sc.params.has(v) && singleTxLitVar(v, stmts, sc, i, true))))) return false;
      }
    }
    return count > 0;
  }
  const sc = IDENT_RE.test(e) ? scopeRangeOf(stmts, idx) : null, cls = sc && enclosingBlock(stmts, idx, 'class');
  return Boolean(sc) && ((!sc.params.has(e) && singleTxLitVar(e, stmts, sc, idx, false)) || isVarDominatedByTxGuard(e, stmts, sc, idx, cls, false, repo, srcText));
}
const isDottedChain = (tk) => tk.length > 0 && tk.length % 2 === 1 && tk.every((x, i) => (i % 2 === 0 ? x.type === 'ident' : x.value === '.'));
const isEscaperToks = (toks) => { const t = unwrapToks(toks), o = t.findIndex((x) => x.value === '('); return o >= 1 && matchClose(t, o) === t.length - 1 && isDottedChain(t.slice(0, o)) && (ESCAPERS.has(t[o - 1].value) || (t[o - 1].value === 'Identifier' && t[o - 2]?.value === '.' && t[o - 3]?.value === 'sql')); };
function importsFromDjangoDbUtils(stmts, name) {
  let imported = false;
  for (const st of stmts) {
    const tk = st.tokens, impI = st.indent === 0 && tk[0]?.value === 'from' ? tk.findIndex((x) => x.value === 'import') : -1;
    if (impI > 1 && tk.slice(1, impI).map((x) => x.value).join('') === 'django.db.backends.utils' && splitToks(unwrapToks(tk.slice(impI + 1)), ',').some((p) => p.length === 1 && p[0].type === 'ident' && p[0].value === name)) { imported = true; continue; }
    if (stmtRebinds(tk, name)) return false;
  }
  return imported;
}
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
  const end = start >= 0 ? blockEnd(stmts, start) : -1, body = start >= 0 ? stmts.slice(start + 1, end + 1) : [];
  if (start < 0 || body.some((s) => toksHaveInput(s.tokens) || s.tokens.some((t, i) => i > 0 && t.type !== 'string' && t.value === 'return'))) return null;
  const returns = body.filter((s) => s.tokens[0]?.value === 'return').map((s) => s.tokens.slice(1));
  return returns.length > 0 ? { stmts, start, end, body, returns, defLine: defLine1 - 1, maskedAll: d.masked.split('\n') } : null;
}
function isSafeSeqRet(toks, info, execCur, rowVars, repo, helpers, depth) {
  const t = unwrapToks(toks);
  if (t.length === 0 || toksHaveInput(t)) return false;
  const tern = splitTernary(t);
  if (tern) return !toksHaveInput(tern.condT) && isSafeSeqRet(tern.thenT, info, execCur, rowVars, repo, helpers, depth) && isSafeSeqRet(tern.elseT, info, execCur, rowVars, repo, helpers, depth);
  if ((t.length === 1 && (t[0].value === 'None' || isPlainStr(t[0]))) || isEscaperToks(t) || isTruncateToks(t, info.stmts) || helpers.isQuoteWrapperCall(toksToText(t), repo, info.maskedAll, info.defLine)) return true;
  if (t.length >= 3 && isPlainStr(t[0]) && /^[A-Za-z0-9_%]+$/.test(t[0].value) && t[1].value === '%' && (isTruncateToks(t.slice(2), info.stmts) || isEscaperToks(t.slice(2)))) return true;
  if (t.length === 8 && execCur.has(t[0].value) && t.slice(1).map((x) => x.value).join('') === '.fetchone()[0]') return true;
  if (t.length === 4 && rowVars.has(t[0].value) && t.slice(1).map((x) => x.value).join('') === '[0]') return true;
  return depth < 1 && t.length >= 5 && t[0].value === 'self' && t[1].value === '.' && t[2].type === 'ident' && t[3].value === '(' && matchClose(t, 3) === t.length - 1 && verifySeqHelper(t[2].value, true, info.maskedAll, info.defLine, repo, helpers, depth + 1);
}
function verifySeqHelper(fn, isSelf, masked, defLine, repo, helpers, depth) {
  if (!/^_[A-Za-z]/.test(fn) || /^__.*__$/.test(fn)) return false;
  const cls = helpers.classOf(masked, defLine), sites = nameSites(repo, fn);
  if (!sites || sites.defs.length === 0 || computedNameCouldBe(repo, fn, cls) || (isSelf && !classOrAncestorDefines(repo, masked, defLine, cls, fn, sites, helpers))) return false;
  const defs = sites.defs.filter((d) => (isSelf ? sameHierarchy(repo, cls, enclosingClass(d.masked, d.at)) : enclosingClass(d.masked, d.at) === null));
  return defs.length > 0 && defs.every((d) => {
    const info = defStmtsAndReturns(d), execCur = new Set(), rowVars = new Set();
    if (!info) return false;
    for (const { tokens: tk } of info.body) {
      for (let k = 0; k < tk.length; k += 1) if (tk[k].value === '.' && tk[k + 1]?.value === 'execute' && tk[k + 2]?.value === '(' && tk[k - 1]?.type === 'ident') execCur.add(tk[k - 1].value);
      if (tk.length === 7 && tk[0].type === 'ident' && tk[1].value === '=' && execCur.has(tk[2].value) && tk.slice(3).map((x) => x.value).join('') === '.fetchone()' && info.body.filter((x) => stmtRebinds(x.tokens, tk[0].value)).length === 1) rowVars.add(tk[0].value);
    }
    return info.returns.every((r) => isSafeSeqRet(r, info, execCur, rowVars, repo, helpers, depth));
  });
}
function anyIdentTainted(expr, lines, masked, scope, limit, helpers, seen = new Set()) {
  if (INPUT_RE.test(expr)) return true;
  for (const m of expr.matchAll(/(?<![.\w])([A-Za-z_]\w*)\b/g)) {
    if (PY_KW.has(m[1]) || seen.has(m[1])) continue;
    seen.add(m[1]);
    for (const s of helpers.bindingSites(masked, scope, m[1])) {
      if (s > limit || s === scope.defLine) continue;
      const code = lines[s].replace(/\r$/, '').slice(0, masked[s].trimEnd().length), eq = code.indexOf('=');
      if (INPUT_RE.test(code) || (eq >= 0 && anyIdentTainted(code.slice(eq + 1), lines, masked, scope, s - 1, helpers, seen))) return true;
    }
  }
  return false;
}
const isSeqHelperCall = (expr, lines, masked, sc, at, repo, helpers) => { const e = expr.trim(), m = repo && !repo.texts().blind && SEQ_HELPER.exec(e); return Boolean(m && helpers.closingParen(e, m[0].length - 1) === e.length - 1 && !INPUT_RE.test(e) && !anyIdentTainted(e.slice(m[0].length, -1), lines, masked, sc, at, helpers)) && verifySeqHelper(m[2], Boolean(m[1]), masked, sc.defLine, repo, helpers, 0); };
function isSequenceNameSafe(lines, masked, at, expr, repo, helpers) {
  const e = expr.trim(), sc = e && !INPUT_RE.test(e) ? helpers.scopeOf(masked, at) : null;
  if (!sc) return false;
  if (helpers.isEscaperCall(e) || isSeqHelperCall(e, lines, masked, sc, at, repo, helpers)) return true;
  if (!IDENT_RE.test(e)) return false;
  if (helpers.assignedFromEscaper(lines, at, e)) return true;
  const sites = helpers.bindingSites(masked, sc, e), code = sites.length === 1 && sites[0] < at && sites[0] !== sc.defLine ? lines[sites[0]].replace(/\r$/, '').slice(0, masked[sites[0]].trimEnd().length) : '';
  const am = code && new RegExp(`^\\s*${e}\\s*=(?!=)\\s*(.+?)\\s*$`).exec(code);
  return Boolean(am) && isSeqHelperCall(am[1], lines, masked, sc, sites[0], repo, helpers);
}
function isBeginOrSequenceSqlCallSafe({ style, inner, args, lines, masked, at, repo, helpers }) {
  if (style === 'fstring') {
    if (inner.includes('{{') || inner.includes('}}')) return false;
    const txM = BEGIN_RE.fstring.exec(inner), seqM = !txM && SEQ_RE.fstring.exec(inner);
    return txM ? isBeginModeSafe(lines, at, txM[1], repo) : Boolean(seqM) && isSequenceNameSafe(lines, masked, at, seqM[1], repo, helpers);
  }
  return Boolean(args && args.length === 1) && (BEGIN_RE[style].test(inner) ? isBeginModeSafe(lines, at, args[0], repo) : SEQ_RE[style].test(inner) && isSequenceNameSafe(lines, masked, at, args[0], repo, helpers));
}
const isSettingsRhs = (tk) => { const s = tk.map((t) => (isPlainStr(t) ? `"${t.value}"` : t.value)).join(''); return s === 'self.connection.settings_dict["TEST"]' || s === 'self.settings_dict["TEST"]'; };
const isSafeSettingsUse = (tk, k) => (tk[k + 1]?.value === '[' && isPlainStr(tk[k + 2]) && tk[k + 3]?.value === ']' && !ASSIGN_OPS.has(tk[k + 4]?.value) && tk[k + 4]?.value !== '[') || (tk[k + 1]?.value === '.' && tk[k + 2]?.value === 'get' && tk[k + 3]?.value === '(' && isPlainStr(tk[k + 4]) && (() => { const cl = matchClose(tk, k + 3); return cl === k + 5 || (cl === k + 7 && tk[k + 5]?.value === ',' && (tk[k + 6]?.value === 'None' || isPlainStr(tk[k + 6]))); })());
const isSettingsLookup = (toks, sVars) => { const t = unwrapToks(toks); return (sVars.has(t[0]?.value) && isSafeSettingsUse(t, 0) && (t.length === 4 || matchClose(t, 3) === t.length - 1)) || (t.length >= 4 && t[t.length - 3].value === '[' && isPlainStr(t[t.length - 2]) && t[t.length - 1].value === ']' && isSettingsRhs(t.slice(0, -3))); };
function settingsVarsIn(stmts, start, end) {
  const body = stmts.slice(start, end + 1), bInd = body[0]?.indent, out = new Set();
  if (body.some((x) => x.tokens.some((t, k, tk) => t.value === 'settings_dict' && (hasTopAssignAfter(tk, k + 1) || (tk[k + 4]?.value === '.' && tk[k + 5]?.value !== 'get'))))) return out;
  for (let i = 0; i < body.length; i += 1) {
    const tk = body[i].tokens, nm = tk[0]?.value;
    if (body[i].indent === bInd && tk[0]?.type === 'ident' && tk[1]?.value === '=' && isSettingsRhs(tk.slice(2)) && body.every((x, j) => j === i || !mentionsIdent(x.tokens, nm) || (j > i && x.tokens[0]?.value !== 'del' && !stmtRebinds(x.tokens, nm) && x.tokens.every((t, k) => !(t.type === 'ident' && t.value === nm && x.tokens[k - 1]?.value !== '.') || isSafeSettingsUse(x.tokens, k))))) out.add(nm);
  }
  return out;
}
function paramAlwaysSettingsOrLit(repo, fn, sites, d, pName) {
  if (!/^_[A-Za-z]/.test(fn) || /^__.*__$/.test(fn) || !sites || sites.calls.length === 0 || sites.defs.some((df) => dynamicallyReachable(repo, fn, df.src, enclosingClass(df.masked, df.at))) || dynamicLookups(repo).some((x) => x.fromInput && x.called)) return false;
  const params = defParams(d.masked, d.open), idx = params ? params.findIndex((p) => p.name === pName) : -1;
  if (idx <= 0 || params[idx].kind !== 'positional') return false;
  const defSafe = splitToks(tokenizePython(d.src.text.slice(d.open + 1, closingBracket(d.masked, d.open))), ',').some((p) => p.length === 3 && p[0]?.value === pName && p[1]?.value === '=' && (p[2]?.value === 'None' || (isPlainStr(p[2]) && p[2].value === '')));
  return sites.calls.every((c) => {
    const args = argumentFor(c, pName, idx, true);
    if (!args) return defSafe && !c.args.some((a) => a.masked.startsWith('*') || a.masked.startsWith(`${pName}=`) || a.masked.startsWith(`${pName} =`)) && c.args.filter((a) => !/^[A-Za-z_]\w*\s*=(?!=)/.test(a.masked)).length < idx;
    const cStmts = logicalLinesOf(c.src.text), cIdx = stmtIdxAt(cStmts, c.src.text.slice(0, c.at).split('\n').length), cSc = cIdx >= 0 ? scopeRangeOf(cStmts, cIdx) : { bodyStart: 0, end: -1 };
    const cSet = settingsVarsIn(cStmts, cSc.bodyStart, cSc.end);
    return args.every((a) => { const tk = tokenizePython(a); return (tk.length === 1 && (tk[0].value === 'None' || isPlainStr(tk[0]))) || isSettingsLookup(tk, cSet); });
  });
}
function isSafeDdlOp(toks, ctx) {
  const t = unwrapToks(toks);
  if (t.length === 0 || toksHaveInput(t)) return false;
  if ((t.length === 1 && isPlainStr(t[0])) || isEscaperToks(t) || ctx.helpers.isQuoteWrapperCall(toksToText(t), ctx.repo, ctx.info.maskedAll, ctx.info.defLine) || isSettingsLookup(t, ctx.sVars)) return true;
  return t.length === 1 && t[0].type === 'ident' && ctx.pNames.has(t[0].value) && ctx.info.body.every((s) => !stmtRebinds(s.tokens, t[0].value)) && paramAlwaysSettingsOrLit(ctx.repo, ctx.fn, ctx.sites, ctx.d, t[0].value);
}
function isSafeDdlToks(toks, ctx) {
  const t = unwrapToks(toks);
  if (t.length === 0 || toksHaveInput(t)) return false;
  const tern = splitTernary(t);
  if (tern) return !toksHaveInput(tern.condT) && isSafeDdlToks(tern.thenT, ctx) && isSafeDdlToks(tern.elseT, ctx);
  for (const sep of ['and', 'or', '+']) { const ps = splitToks(t, sep); if (ps.length > 1) return ps.every((p) => isSafeDdlToks(p, ctx)); }
  if ((t.length === 1 && (isPlainStr(t[0]) || ctx.strVars.has(t[0].value))) || isEscaperToks(t) || ctx.helpers.isQuoteWrapperCall(toksToText(t), ctx.repo, ctx.info.maskedAll, ctx.info.defLine)) return true;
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
    if (!info) return false;
    const params = defParams(d.masked, d.open) || [], ctx = { repo, fn, sites, d, info, helpers, depth, pNames: new Set(params.slice(1).map((p) => p.name)), sVars: settingsVarsIn(info.stmts, info.start + 1, info.end), strVars: new Set(), listVars: new Set() }, bInd = info.body[0]?.indent;
    let seenCtrl = false;
    for (let si = 0; si < info.body.length; si += 1) {
      const s = info.body[si], tk = s.tokens, nm = tk[0]?.value;
      if (s.indent === bInd && CTRL_KW.has(nm)) { seenCtrl = true; continue; }
      const isStr = tk.length === 3 && tk[0].type === 'ident' && tk[1].value === '=' && isPlainStr(tk[2]) && tk[2].value === '', isList = tk.length === 4 && tk[0].type === 'ident' && tk[1].value === '=' && tk[2].value === '[' && tk[3].value === ']';
      if (seenCtrl || s.indent !== bInd || (!isStr && !isList) || ctx.pNames.has(nm) || ctx.strVars.has(nm) || ctx.listVars.has(nm)) continue;
      let ok = true, inits = 0;
      for (let li = 0; li < info.body.length; li += 1) {
        const l = info.body[li], lt = l.tokens;
        if (!mentionsIdent(lt, nm)) continue;
        if (l === s) { inits += 1; continue; }
        if (li < si) { ok = false; break; }
        if (isBoolGuard(lt, nm)
          || (isList && lt.length >= 6 && lt[0].value === nm && lt[1].value === '.' && lt[2].value === 'append' && lt[3].value === '(' && matchClose(lt, 3) === lt.length - 1 && !mentionsIdent(lt.slice(4, -1), nm) && isSafeDdlToks(lt.slice(4, -1), ctx))
          || (isList && lt[0]?.value === 'return' && !stmtRebinds(lt, nm) && lt.every((x, k) => !(x.type === 'ident' && x.value === nm && lt[k - 1]?.value !== '.') || (k >= 4 && isPlainStr(lt[k - 4]) && lt[k - 3].value === '.' && lt[k - 2].value === 'join' && lt[k - 1].value === '(' && lt[k + 1]?.value === ')')))
          || (isStr && lt.length >= 3 && lt[0].value === nm && lt[1].value === '+=' && !mentionsIdent(lt.slice(2), nm) && isSafeDdlToks(lt.slice(2), ctx))
          || (isStr && lt[0]?.value === 'return' && !stmtRebinds(lt, nm))) continue;
        ok = false; break;
      }
      if (ok && inits === 1) (isList ? ctx.listVars : ctx.strVars).add(nm);
    }
    return info.returns.every((r) => isSafeDdlToks(r, ctx));
  });
}
const isDdlSuffixHelperCall = (expr, repo, masked, defLine, helpers) => { const e = expr.trim(); if (e === '""' || e === "''") return true; const m = repo && !repo.texts().blind && !INPUT_RE.test(e) && DDL_SUFFIX.exec(e); return Boolean(m && closingBracket(e, m[0].length - 1) === e.length - 1) && verifyDdlSuffixHelper(m[1], repo, masked, defLine, helpers, 0); };

module.exports = { isBeginOrSequenceSqlCallSafe, isDdlSuffixHelperCall };

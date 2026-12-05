'use strict';

const { isSpaceCh, isIdentCh } = require('./auth-bypass-text');
/** Pure statement/body/verdict helpers for authBypass (#30980): TS body offsets, ASI splitting, binding & sync checks. */
const skipWs = (s, i, end = s.length) => { while (i < end && isSpaceCh(s[i])) i += 1; return i; };
const skipWsBack = (s, i) => { while (i >= 0 && isSpaceCh(s[i])) i -= 1; return i; };
const findClose = (s, open, o, c, limit = s.length) => { for (let i = open, d = 0; i < limit; i += 1) { if (s[i] === o) d += 1; else if (s[i] === c && (d -= 1) === 0) return i; } return -1; };
const findOpen = (s, close, o, c) => { for (let i = close, d = 0; i >= 0; i -= 1) { if (s[i] === c) d += 1; else if (s[i] === o && (d -= 1) === 0) return i; } return -1; };
const unwrapParens = (s) => { let t = s.trim(); while (t.startsWith('(') && t.endsWith(')') && findClose(t, 0, '(', ')') === t.length - 1) t = t.slice(1, -1).trim(); return t; };

function scanTsReturnType(code, from, onDepth0) {
  let i = skipWs(code, from);
  if (code[i] !== ':') return { typed: false, idx: i };
  for (let depth = 0, prev = ':'; (i += 1) < code.length;) {
    const ch = code[i];
    if (isSpaceCh(ch) && ch !== '\n') continue;
    if (depth === 0) { const hit = onDepth0(ch, i, prev); if (hit !== undefined) return { typed: true, idx: hit }; }
    if (ch === '\n') continue;
    if ('<([{'.includes(ch)) depth += 1; else if ('>)]}'.includes(ch) && !(ch === '>' && prev === '=')) depth -= 1;
    prev = ch;
  }
  return { typed: true, idx: -1 };
}
const bodyBraceAfterParams = (code, from) => { const r = scanTsReturnType(code, from, (ch, i, prev) => (ch === '{' && /[\w$>\])}]/.test(prev) ? i : ch === ';' ? -1 : undefined)); return r.typed ? r.idx : code.indexOf('{', from); };
const arrowBodyStart = (code, afterParams) => { const r = scanTsReturnType(code, afterParams, (ch, i) => (ch === '=' && code[i + 1] === '>' ? i + 2 : (ch === ';' || ch === '\n') ? -1 : undefined)); return r.typed ? r.idx : (code[r.idx] === '=' && code[r.idx + 1] === '>' ? r.idx + 2 : -1); };

const NO_ASI_PREV = new Set('=,.?:+-*/%&|!<>^~{([');
const NO_ASI_TAIL_KW = new Set(['else', 'do', 'try', 'finally', 'const', 'let', 'var', 'throw', 'await', 'typeof', 'new', 'void', 'delete', 'in', 'of', 'instanceof', 'as', 'satisfies', 'case']);
const EXPR_CONT_KW = new Set(['instanceof', 'in', 'as', 'satisfies']);
const STMT_CONT_KW = new Set(['else', 'catch', 'finally', 'instanceof', 'in', 'as', 'satisfies']);
function nextTokenIsContinuation(code, pos, exprOnly = false) {
  if (pos >= code.length) return false;
  if ('.,?:=+-*/%&|^'.includes(code[pos])) return true;
  if (!/[A-Za-z_$]/.test(code[pos])) return false;
  let j = pos; while (j < code.length && isIdentCh(code[j])) j += 1;
  return (exprOnly ? EXPR_CONT_KW : STMT_CONT_KW).has(code.slice(pos, j));
}
function canAsiSplit(code, first, last, headClose, nextIdx, exprOnly = false) {
  if (last === -1 || NO_ASI_PREV.has(code[last])) return false;
  if (code[last] === ')' && last === headClose && /^(?:else\s+)?(?:if|for|while|catch|with)\s*\(/.test(code.slice(first, first + 20))) return false;
  if (isIdentCh(code[last])) { let k = last; while (k > 0 && isIdentCh(code[k - 1])) k -= 1; if (NO_ASI_TAIL_KW.has(code.slice(k, last + 1))) return false; }
  return !nextTokenIsContinuation(code, nextIdx, exprOnly);
}

/** Top-level statements of a masked body as [start, end) offsets (linear time; supports `;` and ASI newlines). */
function topStatements(code) {
  const out = [];
  let depth = 0; let start = 0; let first = -1; let last = -1; let sawHead = false; let headClose = -1;
  const push = (end, next) => { if (first !== -1) out.push([start, end]); start = next; first = -1; last = -1; sawHead = false; headClose = -1; };
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i];
    if (ch === '(') { if (depth === 0 && !sawHead) sawHead = true; depth += 1; }
    else if (ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') { depth -= 1; if (ch === ')' && depth === 0 && sawHead && headClose === -1) headClose = i; }
    if (!isSpaceCh(ch)) { if (first === -1) first = i; last = i; }
    if (depth !== 0) continue;
    if (ch === ';') { push(i + 1, i + 1); continue; }
    if (ch === '}') { const j = skipWs(code, i + 1); if (!/^(?:else|catch|finally)\b/.test(code.slice(j, j + 10))) push(i + 1, i + 1); continue; }
    if (ch === '\n') { const j = skipWs(code, i + 1); if (canAsiSplit(code, first, last, headClose, j)) push(i + 1, j); i = j - 1; }
  }
  if (first !== -1) out.push([start, code.length]);
  return out;
}

const TYPED_DECL_HEAD_RE = /^\s*(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*:/;
/** Statement prefix before a verdict guard call on masked text: unbound, bound (`const x[: T] =`), or null. */
function boundVarPrefix(pre, callIdx) {
  let lineStart = pre.lastIndexOf('\n', callIdx - 1) + 1; let end = callIdx;
  const linePre = pre.slice(lineStart, callIdx);
  if (/^\s*(?:await\s+)?$/.test(linePre)) {
    const awaitIdx = linePre.indexOf('await'); if (awaitIdx !== -1) end = lineStart + awaitIdx;
    const p = skipWsBack(pre, lineStart - 1); if (p >= 0 && pre[p] === '=') lineStart = pre.lastIndexOf('\n', p) + 1;
  }
  const openBraces = [];
  for (let i = lineStart; i < end; i += 1) { if (pre[i] === '{') openBraces.push(i); else if (pre[i] === '}' && openBraces.length > 0) openBraces.pop(); }
  let start = openBraces.length > 0 ? openBraces[openBraces.length - 1] + 1 : lineStart;
  for (let i = start, depth = 0; i < end; i += 1) {
    const ch = pre[i];
    if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch)) { depth = Math.max(0, depth - 1); if (ch === '}' && depth === 0 && !TYPED_DECL_HEAD_RE.test(pre.slice(start, i))) start = i + 1; }
    else if (ch === ';' && depth === 0) start = i + 1;
  }
  const prefix = pre.slice(start, end);
  if (!/\S/.test(prefix)) return { kind: 'unbound', start: callIdx };
  const decl = /^\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(prefix);
  if (!decl) return null;
  const rest = prefix.slice(decl[0].length).trim();
  const declStart = start + (prefix.length - prefix.trimStart().length);
  if (rest === '=') return { kind: 'bound', name: decl[1], start: declStart };
  if (!rest.startsWith(':') || !rest.endsWith('=')) return null;
  for (let i = rest.indexOf('='); i !== -1 && i < rest.length - 1; i = rest.indexOf('=', i + 1)) if (rest[i + 1] !== '>') return null;
  return { kind: 'bound', name: decl[1], start: declStart };
}

function isStatementEndAfterCall(pre, endIdx, hasSemi) {
  if (hasSemi) return true;
  let i = endIdx; while (i < pre.length && (pre[i] === ' ' || pre[i] === '\t')) i += 1;
  return i >= pre.length || pre[i] === '}' || ((pre[i] === '\n' || pre[i] === '\r') && !nextTokenIsContinuation(pre, skipWs(pre, i + 1), true));
}
function exprEnd(s, from, stopComma = false) {
  for (let i = from, d = 0, last = -1; i < s.length; i += 1) {
    const ch = s[i];
    if ('([{'.includes(ch)) d += 1;
    else if (')]}'.includes(ch)) { if (d === 0) return i; d -= 1; }
    else if (d === 0 && (ch === ';' || (stopComma && ch === ','))) return i;
    else if (d === 0 && ch === '\n') { const j = skipWs(s, i + 1); if (canAsiSplit(s, from, last, -1, j, true)) return i; i = j - 1; continue; }
    if (!isSpaceCh(ch)) last = i;
  }
  return s.length;
}
function splitTopTernary(expr) {
  let bDepth = 0; let qPos = -1; let cPos = -1; let tDepth = 0;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if ('([{'.includes(ch)) bDepth += 1;
    else if (')]}'.includes(ch)) bDepth = Math.max(0, bDepth - 1);
    else if (bDepth === 0 && ch === ',') return null;
    else if (cPos === -1 && bDepth === 0 && ch === '?' && expr[i + 1] !== '.' && expr[i + 1] !== '?' && expr[i - 1] !== '?') { if (qPos === -1) qPos = i; tDepth += 1; }
    else if (cPos === -1 && bDepth === 0 && ch === ':' && qPos !== -1 && (tDepth -= 1) === 0) cPos = i;
  }
  return cPos === -1 ? null : { cond: expr.slice(0, qPos).trim(), whenTrue: expr.slice(qPos + 1, cPos).trim(), whenFalse: expr.slice(cPos + 1).trim() };
}

const INST_RESP_COND_RE = /^([A-Za-z_$][\w$]*)\s+instanceof\s+(?:Next)?Response(?:\s*\|\|\s*([A-Za-z_$][\w$]*)\s+instanceof\s+(?:Next)?Response)?$/;
const matchesInstResp = (cond, v) => { const m = INST_RESP_COND_RE.exec(cond); return Boolean(m && m[1] === v && (!m[2] || m[2] === v)); };
/** Early top-level ternary return of a Response/NextResponse verdict: `return v instanceof Response ? v : ...`. */
function returnsInstanceofTernary(stmt, v) {
  const head = v ? /^\s*return(?:[ \t]+|(?=\())/.exec(stmt) : null;
  const parts = head ? splitTopTernary(unwrapParens(stmt.slice(head[0].length, exprEnd(stmt, head[0].length)))) : null;
  if (!parts) return false;
  const cond = unwrapParens(parts.cond);
  if (matchesInstResp(cond, v)) return unwrapParens(parts.whenTrue) === v;
  const inner = cond.startsWith('!') ? cond.slice(1).trim() : '';
  return inner.startsWith('(') && matchesInstResp(unwrapParens(inner), v) && unwrapParens(parts.whenFalse) === v;
}

const FN_DEF_RE = /(?:^|[\s;])(?:export\s+)?(async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/g;
const ARROW_DEF_RE = /(?:^|[\s;])(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(async\s+)?(?:\(|[A-Za-z_$][\w$]*\s*=>)/g;
const RESP_CALL_RE = /^(?:new\s+(?:Next)?Response|(?:Next)?Response\s*\.\s*[A-Za-z_$][\w$]*)\s*\(/;
const BARE_CALL_RE = /^([A-Za-z_$][\w$]*)\s*\(/;
const ANY_CALL_RE = /[A-Za-z_$][\w$]*\s*\(|\bnew\s+[A-Za-z_$]/;
const FOR_OF_RE = /^(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*|\{[^}]*\}|\[[^\]]*\])\s+of\s+/;
const SKIP_EXPR_KW = new Set(['true', 'false', 'null', 'undefined', 'this', 'typeof', 'void', 'in', 'instanceof', 'as', 'satisfies', 'new', 'delete', 'NaN', 'Infinity']);
const hasIdent = (s, name) => (s.match(/[A-Za-z_$][\w$]*/g) || []).includes(name);
function findNamedDef(text, name) {
  for (const m of text.matchAll(FN_DEF_RE)) if (m[2] === name) return { kind: 'fn', isAsync: Boolean(m[1]), end: m.index + m[0].length };
  for (const m of text.matchAll(ARROW_DEF_RE)) if (m[1] === name) return { kind: 'arrow', isAsync: Boolean(m[2]), end: m.index + m[0].length };
  return null;
}
function stripLeadingLabel(s) {
  let t = s.trimStart();
  for (;;) {
    const em = /^(?:else(?![\w$])|default\s*:|[A-Za-z_$][\w$]*\s*:)/.exec(t);
    if (em) { t = t.slice(em[0].length).trimStart(); continue; }
    const cm = /^case(?![\w$])/.exec(t);
    if (!cm) return t;
    let colon = -1;
    for (let i = cm[0].length, b = 0, td = 0; i < t.length; i += 1) {
      const ch = t[i];
      if ('([{'.includes(ch)) b += 1; else if (')]}'.includes(ch)) b = Math.max(0, b - 1);
      else if (b === 0 && ch === '?' && t[i + 1] !== '.' && t[i + 1] !== '?' && t[i - 1] !== '?') td += 1;
      else if (b === 0 && ch === ':') { if (td > 0) td -= 1; else { colon = i; break; } }
    }
    if (colon === -1) return t;
    t = t.slice(colon + 1).trimStart();
  }
}
function findTopElse(s) {
  for (let i = 0, b = 0, ifs = 0; i < s.length; i += 1) {
    const ch = s[i];
    if ('([{'.includes(ch)) b += 1;
    else if (')]}'.includes(ch)) b = Math.max(0, b - 1);
    else if (b === 0 && /[A-Za-z_$]/.test(ch)) {
      let j = i; while (j < s.length && isIdentCh(s[j])) j += 1;
      const p = skipWsBack(s, i - 1);
      const w = p >= 0 && s[p] === '.' ? '' : s.slice(i, j);
      if (w === 'if' && s[skipWs(s, j)] === '(') ifs += 1;
      else if (w === 'else') { if (ifs === 0) return i; ifs -= 1; }
      i = j - 1;
    }
  }
  return -1;
}
function splitBlockOrStmt(s, forIf = false) {
  if (s.startsWith('{')) { const c = findClose(s, 0, '{', '}'); return c === -1 ? [s.slice(1), ''] : [s.slice(1, c), s.slice(c + 1)]; }
  if (forIf) { const e = findTopElse(s); if (e !== -1) return [s.slice(0, e), s.slice(e)]; }
  const first = topStatements(s)[0];
  return first ? [s.slice(first[0], first[1]), s.slice(first[1])] : ['', ''];
}
function ownStatements(code, out = []) {
  for (const [a, b] of topStatements(code)) {
    const t = stripLeadingLabel(code.slice(a, b));
    if (!t) continue;
    const im = /^if\s*\(/.exec(t);
    if (im) {
      const c = findClose(t, im[0].length - 1, '(', ')'); if (c === -1) continue;
      ownStatements(t.slice(im[0].length, c), out);
      const [cons, rest] = splitBlockOrStmt(t.slice(c + 1).trim(), true);
      ownStatements(cons, out);
      if (/^\s*else(?![\w$])/.test(rest)) ownStatements(rest.replace(/^\s*else(?![\w$])/, ''), out);
      continue;
    }
    const lm = /^(?:for(?:\s+await)?|while|with)\s*\(/.exec(t);
    if (lm) { const c = findClose(t, lm[0].length - 1, '(', ')'); if (c !== -1) { ownStatements(t.slice(lm[0].length, c), out); ownStatements(splitBlockOrStmt(t.slice(c + 1).trim())[0], out); } continue; }
    const dm = /^do(?![\w$])/.exec(t);
    if (dm) {
      const [body, rest] = splitBlockOrStmt(t.slice(dm[0].length).trim()); ownStatements(body, out);
      const wm = /^\s*while\s*\(/.exec(rest); if (wm) { const c = findClose(rest, wm[0].length - 1, '(', ')'); if (c !== -1) ownStatements(rest.slice(wm[0].length, c), out); }
      continue;
    }
    if (/^(?:try|catch|finally|switch)(?![\w$])/.test(t) || t.startsWith('{')) {
      for (let i = 0; i < t.length; i += 1) { if (t[i] === '(' || t[i] === '{') { const c = findClose(t, i, t[i], t[i] === '(' ? ')' : '}'); if (c !== -1) { ownStatements(t.slice(i + 1, c), out); i = c; } } }
      continue;
    }
    out.push(t);
  }
  return out;
}
const ownReturnExprs = (code) => ownStatements(code).reduce((acc, t) => { const rm = /^\s*return\b/.exec(t); if (rm) acc.push(t.slice(rm[0].length).replace(/;\s*$/, '').trim()); return acc; }, []);

function scanDeclSeg(stmt, from, end, withAngles, stopAtEq) {
  for (let i = from, d = 0; i < end; i += 1) {
    const ch = stmt[i];
    if (d === 0 && (ch === ',' || (stopAtEq && ch === '=' && stmt[i + 1] !== '>' && stmt[i + 1] !== '='))) return i;
    if ((withAngles ? '<([{' : '([{').includes(ch)) d += 1;
    else if ((withAngles ? '>)]}' : ')]}').includes(ch) && !(withAngles && ch === '>' && stmt[i - 1] === '=')) d = Math.max(0, d - 1);
  }
  return end;
}
function declRhsFor(stmt, name) {
  const head = /^\s*(?:const|let|var)\s+/.exec(stmt);
  if (!head || !stmt.includes(':')) return [];
  const out = []; let i = head[0].length; const end = stmt.replace(/;\s*$/, '').length;
  while (i < end) {
    i = skipWs(stmt, i, end);
    let matched = false;
    if (stmt[i] === '{' || stmt[i] === '[') { const c = findClose(stmt, i, stmt[i], stmt[i] === '{' ? '}' : ']', end); if (c === -1) break; matched = hasIdent(stmt.slice(i, c + 1), name); i = c + 1; }
    else { const id = /^[A-Za-z_$][\w$]*/.exec(stmt.slice(i, end)); if (!id) break; matched = id[0] === name; i += id[0].length; }
    i = skipWs(stmt, i, end);
    if (stmt[i] === '!' || stmt[i] === '?') i = skipWs(stmt, i + 1, end);
    if (stmt[i] === ':') { const n = scanDeclSeg(stmt, i + 1, end, true, true); if (matched && /\bPromise\b/.test(stmt.slice(i + 1, n))) out.push('Promise'); i = n; }
    if (stmt[i] === '=' && stmt[i + 1] !== '=' && stmt[i + 1] !== '>') { const n = scanDeclSeg(stmt, i + 1, end, false, false); if (matched) out.push(stmt.slice(i + 1, n).trim()); i = n; }
    if (stmt[i] === ',') i += 1; else break;
  }
  return out;
}
function varBindingIsSync(maskedBody, name, isCalleeSync, visited) {
  if (visited.has(name)) return false;
  const nextVisited = new Set(visited); nextVisited.add(name);
  for (const raw of ownStatements(maskedBody)) {
    for (const rhs of declRhsFor(raw, name)) if (!returnExprIsSync(rhs, maskedBody, isCalleeSync, nextVisited)) return false;
    const ofm = FOR_OF_RE.exec(raw);
    if (ofm && hasIdent(ofm[1], name) && !returnExprIsSync(raw.slice(ofm[0].length).trim(), maskedBody, isCalleeSync, nextVisited)) return false;
  }
  for (let i = 0; i < maskedBody.length; i += 1) {
    if (maskedBody[i] !== '=' || maskedBody[i + 1] === '=' || maskedBody[i + 1] === '>' || '=!<>'.includes(maskedBody[i - 1] || '')) continue;
    let k = i - 1; while (k >= 0 && '?|&+-*/%^'.includes(maskedBody[k])) k -= 1; k = skipWsBack(maskedBody, k);
    if (k < 0) continue;
    let matches = false;
    if (isIdentCh(maskedBody[k])) {
      let a = k; while (a > 0 && isIdentCh(maskedBody[a - 1])) a -= 1;
      matches = (skipWsBack(maskedBody, a - 1) < 0 || maskedBody[skipWsBack(maskedBody, a - 1)] !== '.') && maskedBody.slice(a, k + 1) === name;
    } else if (maskedBody[k] === '}' || maskedBody[k] === ']') {
      const open = findOpen(maskedBody, k, maskedBody[k] === '}' ? '{' : '[', maskedBody[k]);
      matches = open !== -1 && hasIdent(maskedBody.slice(open, k + 1), name);
    }
    if (matches && !returnExprIsSync(maskedBody.slice(i + 1, exprEnd(maskedBody, i + 1, true)).trim(), maskedBody, isCalleeSync, nextVisited)) return false;
  }
  return true;
}
function returnExprIsSync(rawExpr, maskedBody, isCalleeSync, visited = new Set()) {
  const expr = unwrapParens(rawExpr);
  if (!expr) return true;
  if (/\bPromise\b/.test(expr)) return false;
  const resp = RESP_CALL_RE.exec(expr);
  if (resp && findClose(expr, resp[0].length - 1, '(', ')') === expr.length - 1) return true;
  const bare = BARE_CALL_RE.exec(expr);
  if (bare && findClose(expr, bare[0].length - 1, '(', ')') === expr.length - 1) return typeof isCalleeSync === 'function' && isCalleeSync(bare[1]);
  if (ANY_CALL_RE.test(expr)) return false;
  if (!maskedBody) return true;
  for (const m of expr.matchAll(/[A-Za-z_$][\w$]*/g)) {
    if (SKIP_EXPR_KW.has(m[0])) continue;
    const p = skipWsBack(expr, m.index - 1);
    if (p >= 0 && expr[p] === '.') continue;
    if (p >= 0 && (expr[p] === '{' || expr[p] === ',') && expr[skipWs(expr, m.index + m[0].length)] === ':') continue;
    if (!varBindingIsSync(maskedBody, m[0], isCalleeSync, visited)) return false;
  }
  return true;
}

/** Expression body of a non-block arrow (first top-level statement after `=>`), or null. */
function arrowExprBody(code, name) {
  const def = name ? findNamedDef(code, name) : null;
  let exprStart = -1;
  if (def && def.kind === 'arrow') {
    const c = code[def.end - 1] === '(' ? findClose(code, def.end - 1, '(', ')') : -1;
    exprStart = code[def.end - 1] === '(' ? (c === -1 ? -1 : arrowBodyStart(code, c + 1)) : def.end;
  } else if (/^\s*\(/.test(code)) { const c = findClose(code, code.indexOf('('), '(', ')'); if (c !== -1) exprStart = arrowBodyStart(code, c + 1); }
  else { const m = /^\s*[A-Za-z_$][\w$]*\s*=>/.exec(code); if (m) exprStart = m[0].length; }
  const tail = exprStart === -1 ? '' : code.slice(exprStart);
  if (!tail || /^\s*\{/.test(tail)) return null;
  const first = topStatements(tail)[0];
  return first ? tail.slice(first[0], first[1]).replace(/;\s*$/, '').trim() : null;
}
/** Is a located masked function/arrow definition synchronous (not `async`, no `Promise` or non-sync returned call)? */
function isSyncDefinition(text, name, body = '', isCalleeSync = null) {
  const def = findNamedDef(text, name);
  if (!def || def.isAsync) return false;
  let i = def.end;
  if (text[i - 1] === '(') { const c = findClose(text, i - 1, '(', ')'); if (c === -1) return false; i = c + 1; }
  if (def.kind === 'arrow') {
    if (text[i - 1] !== '>') { const a = arrowBodyStart(text, i); if (a === -1 || /\bPromise\b/.test(text.slice(i, a - 2))) return false; }
  } else { const b = bodyBraceAfterParams(text, i); if (b === -1 || /\bPromise\b/.test(text.slice(i, b))) return false; }
  if (!body) return true;
  if (/^\s*\{/.test(body)) {
    const open = body.indexOf('{'); const close = findClose(body, open, '{', '}');
    const inner = close === -1 ? body.slice(open + 1) : body.slice(open + 1, close);
    return ownReturnExprs(inner).every((e) => returnExprIsSync(e, inner, isCalleeSync));
  }
  const expr = arrowExprBody(body, name);
  return expr !== null && returnExprIsSync(expr, '', isCalleeSync);
}

module.exports = {
  bodyBraceAfterParams, arrowBodyStart, arrowExprBody, topStatements, boundVarPrefix,
  isStatementEndAfterCall, returnsInstanceofTernary, isSyncDefinition,
};

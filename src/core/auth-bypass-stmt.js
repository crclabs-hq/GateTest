'use strict';

const { isSpaceCh, isIdentCh } = require('./auth-bypass-text');

/** Pure statement/body/verdict helpers for authBypass (#30980): TS body offsets, ASI splitting, binding & sync checks. */

function scanTsReturnType(code, from, onDepth0) {
  let i = from;
  while (i < code.length && isSpaceCh(code[i])) i += 1;
  if (code[i] !== ':') return { typed: false, idx: i };
  let depth = 0; let prev = ':';
  for (i += 1; i < code.length; i += 1) {
    const ch = code[i];
    if (isSpaceCh(ch) && ch !== '\n') continue;
    if (depth === 0) { const hit = onDepth0(ch, i, prev); if (hit !== undefined) return { typed: true, idx: hit }; }
    if (ch === '\n') continue;
    if ('<([{'.includes(ch)) depth += 1;
    else if ('>)]}'.includes(ch) && !(ch === '>' && prev === '=')) depth -= 1;
    prev = ch;
  }
  return { typed: true, idx: -1 };
}

const bodyBraceAfterParams = (code, from) => {
  const r = scanTsReturnType(code, from, (ch, i, prev) => (ch === '{' && /[\w$>\])}]/.test(prev) ? i : ch === ';' ? -1 : undefined));
  return r.typed ? r.idx : code.indexOf('{', from);
};
const arrowBodyStart = (code, afterParams) => {
  const r = scanTsReturnType(code, afterParams, (ch, i) => (ch === '=' && code[i + 1] === '>' ? i + 2 : (ch === ';' || ch === '\n') ? -1 : undefined));
  return r.typed ? r.idx : (code[r.idx] === '=' && code[r.idx + 1] === '>' ? r.idx + 2 : -1);
};

const NO_ASI_PREV = new Set('=,.?:+-*/%&|!<>^~{([');
const NO_ASI_TAIL_KW = new Set(['else', 'do', 'try', 'finally', 'const', 'let', 'var', 'throw', 'await', 'typeof', 'new', 'void', 'delete', 'in', 'of', 'instanceof', 'as', 'satisfies', 'case']);
const CONT_NEXT_KW = new Set(['else', 'catch', 'finally', 'instanceof', 'in', 'as', 'satisfies']);

function nextTokenIsContinuation(code, pos) {
  if (pos >= code.length) return false;
  if ('.,?:=+-*/%&|^'.includes(code[pos])) return true;
  if (!/[A-Za-z_$]/.test(code[pos])) return false;
  let j = pos; while (j < code.length && isIdentCh(code[j])) j += 1;
  return CONT_NEXT_KW.has(code.slice(pos, j));
}

function canAsiSplit(code, first, last, headClose, nextIdx) {
  if (last === -1 || NO_ASI_PREV.has(code[last])) return false;
  if (code[last] === ')' && last === headClose && /^(?:else\s+)?(?:if|for|while|catch|with)\s*\(/.test(code.slice(first, first + 20))) return false;
  if (isIdentCh(code[last])) {
    let k = last; while (k > 0 && isIdentCh(code[k - 1])) k -= 1;
    if (NO_ASI_TAIL_KW.has(code.slice(k, last + 1))) return false;
  }
  return !nextTokenIsContinuation(code, nextIdx);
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
    if (ch === '}') { let j = i + 1; while (j < code.length && isSpaceCh(code[j])) j += 1; if (!/^(?:else|catch|finally)\b/.test(code.slice(j, j + 10))) push(i + 1, i + 1); continue; }
    if (ch === '\n') { let j = i + 1; while (j < code.length && isSpaceCh(code[j])) j += 1; if (canAsiSplit(code, first, last, headClose, j)) push(i + 1, j); i = j - 1; }
  }
  if (first !== -1) out.push([start, code.length]);
  return out;
}

function skipString(s, i, limit) {
  const q = s[i];
  if (q !== "'" && q !== '"' && q !== '`') return -1;
  for (let j = i + 1; j < limit; j += 1) {
    if (s[j] === '\\') j += 1;
    else if (s[j] === q) return j;
    else if (q !== '`' && s[j] === '\n') return -1;
  }
  return -1;
}

function findClose(s, open, openCh, closeCh, limit = s.length) {
  let depth = 0;
  for (let i = open; i < limit; i += 1) {
    const e = skipString(s, i, limit); if (e !== -1) { i = e; continue; }
    if (s[i] === openCh) depth += 1; else if (s[i] === closeCh && (depth -= 1) === 0) return i;
  }
  return -1;
}
function unwrapParens(s) {
  let t = s.trim();
  while (t.startsWith('(') && t.endsWith(')') && findClose(t, 0, '(', ')') === t.length - 1) t = t.slice(1, -1).trim();
  return t;
}

const TYPED_DECL_HEAD_RE = /^\s*(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*:/;

/** Statement prefix before a verdict guard call: unbound, bound (`const x[: T] =`), or null. */
function boundVarPrefix(pre, callIdx) {
  let lineStart = pre.lastIndexOf('\n', callIdx - 1) + 1; let end = callIdx;
  const linePre = pre.slice(lineStart, callIdx);
  if (/^\s*(?:await\s+)?$/.test(linePre)) {
    const awaitIdx = linePre.indexOf('await');
    if (awaitIdx !== -1) end = lineStart + awaitIdx;
    let p = lineStart - 1; while (p >= 0 && isSpaceCh(pre[p])) p -= 1;
    if (p >= 0 && pre[p] === '=') lineStart = pre.lastIndexOf('\n', p) + 1;
  }
  const openBraces = [];
  for (let i = lineStart; i < end; i += 1) {
    const c = skipString(pre, i, end); if (c !== -1) { i = c; continue; }
    if (pre[i] === '{') openBraces.push(i); else if (pre[i] === '}' && openBraces.length > 0) openBraces.pop();
  }
  let start = openBraces.length > 0 ? openBraces[openBraces.length - 1] + 1 : lineStart; let depth = 0;
  for (let i = start; i < end; i += 1) {
    const c = skipString(pre, i, end); if (c !== -1) { i = c; continue; }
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
  if (i >= pre.length || pre[i] === '}') return true;
  if (pre[i] !== '\n' && pre[i] !== '\r') return false;
  let j = i + 1; while (j < pre.length && isSpaceCh(pre[j])) j += 1;
  return !nextTokenIsContinuation(pre, j);
}

function extractReturnExpr(stmt) {
  const head = /^\s*return(?:[ \t]+|(?=\())/.exec(stmt);
  if (!head) return null;
  let depth = 0; let last = -1; let end = stmt.length;
  for (let i = head[0].length; i < stmt.length; i += 1) {
    const c = skipString(stmt, i, stmt.length); if (c !== -1) { last = c; i = c; continue; }
    const ch = stmt[i];
    if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch)) { if (depth === 0) { end = i; break; } depth -= 1; }
    else if (depth === 0 && ch === ';') { end = i; break; }
    else if (depth === 0 && ch === '\n') {
      let j = i + 1; while (j < stmt.length && isSpaceCh(stmt[j])) j += 1;
      if (canAsiSplit(stmt, head[0].length, last, -1, j)) { end = i; break; }
      i = j - 1; continue;
    }
    if (!isSpaceCh(ch)) last = i;
  }
  return unwrapParens(stmt.slice(head[0].length, end));
}

function splitTopTernary(expr) {
  let bDepth = 0; let qPos = -1; let cPos = -1; let tDepth = 0;
  for (let i = 0; i < expr.length; i += 1) {
    const c = skipString(expr, i, expr.length); if (c !== -1) { i = c; continue; }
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
  const expr = v ? extractReturnExpr(stmt) : null;
  const parts = expr ? splitTopTernary(expr) : null;
  if (!parts) return false;
  const cond = unwrapParens(parts.cond);
  if (matchesInstResp(cond, v)) return unwrapParens(parts.whenTrue) === v;
  const inner = cond.startsWith('!') ? cond.slice(1).trim() : '';
  return inner.startsWith('(') && matchesInstResp(unwrapParens(inner), v) && unwrapParens(parts.whenFalse) === v;
}

const FN_DEF_RE = /(?:^|[\s;])(?:export\s+)?(async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/g;
const ARROW_DEF_RE = /(?:^|[\s;])(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(async\s+)?(?:\(|[A-Za-z_$][\w$]*\s*=>)/g;
const LEAD_LABEL_RE = /^\s*(?:(?:case\s+[^:]+|default)\s*:|else(?![\w$]))/;
const ASSIGN_RE = /^\s*([A-Za-z_$][\w$]*)\s*(?:\?\?|\|\||&&)?=(?![=>])/;
const RESP_CALL_RE = /^(?:new\s+(?:Next)?Response|(?:Next)?Response\s*\.\s*[A-Za-z_$][\w$]*)\s*\(/;
const BARE_CALL_RE = /^([A-Za-z_$][\w$]*)\s*\(/;
const ANY_CALL_RE = /[A-Za-z_$][\w$]*\s*\(|\bnew\s+[A-Za-z_$]/;

function findNamedDef(text, name) {
  for (const m of text.matchAll(FN_DEF_RE)) if (m[2] === name) return { kind: 'fn', isAsync: Boolean(m[1]), end: m.index + m[0].length };
  for (const m of text.matchAll(ARROW_DEF_RE)) if (m[1] === name) return { kind: 'arrow', isAsync: Boolean(m[2]), end: m.index + m[0].length };
  return null;
}

function splitBlockOrStmt(s) {
  if (s.startsWith('{')) { const c = findClose(s, 0, '{', '}'); return c === -1 ? [s.slice(1), ''] : [s.slice(1, c), s.slice(c + 1)]; }
  const first = topStatements(s)[0];
  return first ? [s.slice(first[0], first[1]), s.slice(first[1])] : ['', ''];
}
function ownStatements(code, out = []) {
  for (const [a, b] of topStatements(code)) {
    let t = code.slice(a, b);
    for (let next = t.replace(LEAD_LABEL_RE, ''); next !== t; next = t.replace(LEAD_LABEL_RE, '')) t = next;
    if (!/\S/.test(t)) continue;
    const im = /^\s*if\s*\(/.exec(t);
    if (im) {
      const c = findClose(t, im[0].length - 1, '(', ')'); if (c === -1) continue;
      const [cons, rest] = splitBlockOrStmt(t.slice(c + 1).trim());
      ownStatements(cons, out);
      if (/^\s*else(?![\w$])/.test(rest)) ownStatements(rest.replace(/^\s*else(?![\w$])/, ''), out);
      continue;
    }
    const lm = /^\s*(?:for(?:\s+await)?|while|with)\s*\(/.exec(t);
    if (lm) { const c = findClose(t, lm[0].length - 1, '(', ')'); if (c !== -1) ownStatements(splitBlockOrStmt(t.slice(c + 1).trim())[0], out); continue; }
    const dm = /^\s*do(?![\w$])/.exec(t);
    if (dm) { ownStatements(splitBlockOrStmt(t.slice(dm[0].length).trim())[0], out); continue; }
    if (/^\s*(?:try|catch|finally|switch)(?![\w$])/.test(t) || /^\s*\{/.test(t)) {
      for (let i = 0; i < t.length; i += 1) {
        if (t[i] === '(') { const c = findClose(t, i, '(', ')'); if (c !== -1) i = c; }
        else if (t[i] === '{') { const c = findClose(t, i, '{', '}'); if (c !== -1) { ownStatements(t.slice(i + 1, c), out); i = c; } }
      }
      continue;
    }
    out.push(t);
  }
  return out;
}
const ownReturnExprs = (code) => ownStatements(code).reduce((acc, t) => { const rm = /^\s*return\b/.exec(t); if (rm) acc.push(t.slice(rm[0].length).replace(/;\s*$/, '').trim()); return acc; }, []);

function scanDeclSeg(stmt, from, end, withAngles, stopAtEq) {
  let d = 0;
  for (let i = from; i < end; i += 1) {
    const ch = stmt[i];
    if (d === 0 && (ch === ',' || (stopAtEq && ch === '=' && stmt[i + 1] !== '>' && stmt[i + 1] !== '='))) return i;
    if ((withAngles ? '<([{' : '([{').includes(ch)) d += 1;
    else if ((withAngles ? '>)]}' : ')]}').includes(ch) && !(withAngles && ch === '>' && stmt[i - 1] === '=')) d = Math.max(0, d - 1);
  }
  return end;
}

function declRhsFor(stmt, name) {
  const head = /^\s*(?:const|let|var)\s+/.exec(stmt);
  if (!head) return [];
  const out = []; let i = head[0].length; const end = stmt.replace(/;\s*$/, '').length;
  while (i < end) {
    while (i < end && isSpaceCh(stmt[i])) i += 1;
    let matched = false;
    if (stmt[i] === '{' || stmt[i] === '[') {
      const c = findClose(stmt, i, stmt[i], stmt[i] === '{' ? '}' : ']', end); if (c === -1) break;
      matched = (stmt.slice(i, c + 1).match(/[A-Za-z_$][\w$]*/g) || []).includes(name); i = c + 1;
    } else {
      const id = /^[A-Za-z_$][\w$]*/.exec(stmt.slice(i, end)); if (!id) break;
      matched = id[0] === name; i += id[0].length;
    }
    while (i < end && isSpaceCh(stmt[i])) i += 1;
    if (stmt[i] === ':') { const n = scanDeclSeg(stmt, i + 1, end, true, true); if (matched && /\bPromise\b/.test(stmt.slice(i + 1, n))) out.push('Promise'); i = n; }
    if (stmt[i] === '=' && stmt[i + 1] !== '=' && stmt[i + 1] !== '>') { const n = scanDeclSeg(stmt, i + 1, end, false, false); if (matched) out.push(stmt.slice(i + 1, n).trim()); i = n; }
    if (stmt[i] === ',') i += 1; else break;
  }
  return out;
}

function varBindingIsSync(maskedBody, name, isCalleeSync) {
  for (const raw of ownStatements(maskedBody)) {
    for (const rhs of declRhsFor(raw, name)) if (!returnExprIsSync(rhs, '', isCalleeSync)) return false;
    const unwrapped = unwrapParens(raw.replace(/;\s*$/, ''));
    const am = ASSIGN_RE.exec(unwrapped);
    if (am && am[1] === name && !returnExprIsSync(unwrapped.slice(am[0].length).trim(), '', isCalleeSync)) return false;
  }
  return true;
}

function returnExprIsSync(rawExpr, maskedBody, isCalleeSync) {
  const expr = unwrapParens(rawExpr);
  if (!expr) return true;
  if (/\bPromise\b/.test(expr)) return false;
  const resp = RESP_CALL_RE.exec(expr);
  if (resp && findClose(expr, resp[0].length - 1, '(', ')') === expr.length - 1) return true;
  const bare = BARE_CALL_RE.exec(expr);
  if (bare && findClose(expr, bare[0].length - 1, '(', ')') === expr.length - 1) return typeof isCalleeSync === 'function' && isCalleeSync(bare[1]);
  if (ANY_CALL_RE.test(expr)) return false;
  return /^[A-Za-z_$][\w$]*$/.test(expr) && maskedBody ? varBindingIsSync(maskedBody, expr, isCalleeSync) : true;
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

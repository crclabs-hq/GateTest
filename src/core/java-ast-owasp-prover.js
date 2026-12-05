'use strict';
/** Deterministic Offline Java OWASP AST Prover (O(n) token-stream taint & constant propagation). */
const { tokenizeJava, findMatchingToken, splitCallArgs, evalConstantString, isPureConstantExpr, enclosingMethodName, buildBraceScopes, getMethodScope, getHeaderParamTokens } = require('./java-ast-lexer');

const JAVA_OWASP_PROVER_RULES = Object.freeze([
  ['java-xss', 'CWE-79', 'Tainted request input written to HTTP response without HTML encoding'],
  ['java-ldap-injection', 'CWE-90', 'Dynamic or tainted filter passed to LDAP DirContext.search()'],
  ['java-xpath-injection', 'CWE-643', 'Dynamic or tainted expression passed to XPath.evaluate/compile()'],
  ['java-weak-cipher', 'CWE-327', 'Weak or ECB-mode symmetric cipher algorithm passed to Cipher.getInstance()'],
  ['java-weak-hash', 'CWE-328', 'Weak cryptographic hash (MD5/SHA-1) passed to MessageDigest.getInstance()'],
  ['java-weak-random', 'CWE-330', 'Non-cryptographic PRNG (java.util.Random / Math.random) used in security context'],
  ['java-insecure-cookie', 'CWE-614', 'HTTP Cookie added to response without setSecure(true)'],
  ['java-trust-boundary', 'CWE-501', 'Untrusted request input stored directly into HttpSession attribute'],
  ['java-path-traversal', 'CWE-22', 'Tainted file path passed to Java file I/O without canonical containment check'],
].map(([ruleId, cwe, title]) => Object.freeze({ ruleId, cwe, status: 'ADVISORY', severity: 'warning', title })));
const RULE_MAP = Object.freeze(Object.fromEntries(JAVA_OWASP_PROVER_RULES.map((r) => [r.ruleId, r])));
const REQ_METHODS = new Set(['getParameter', 'getParameterValues', 'getParameterMap', 'getParameterNames', 'getHeader', 'getHeaders', 'getHeaderNames', 'getCookies', 'getQueryString', 'getPathInfo', 'getRequestURI', 'getRequestURL', 'getInputStream', 'getReader', 'getParts', 'getPart']);
const XSS_METHODS = new Set(['write', 'print', 'println', 'format', 'printf', 'append']);
const HTML_SAN = new Set(['encodeForHTML', 'encodeForHTMLAttribute', 'escapeHtml', 'escapeHtml4', 'escapeHtml3', 'htmlEscape', 'encodeForXML', 'sanitize']);
const LDAP_SAN = new Set(['encodeForLDAP', 'encodeForDN', 'escapeLDAPSearchFilter']);
const WEAK_HASH = new Set(['MD2', 'MD4', 'MD5', 'SHA', 'SHA1', 'SHA-1']);
const WEAK_CIPHER = new Set(['DES', 'DESEDE', 'TRIPLEDES', 'RC2', 'RC4', 'ARCFOUR', 'BLOWFISH']);
const FILE_IO_CTORS = new Set(['File', 'FileInputStream', 'FileOutputStream', 'FileReader', 'FileWriter']);
const RAND_HINTS = ['cookie', 'session', 'token', 'secret', 'remember', 'nonce', 'salt', 'key', 'auth', 'password', 'csrf', 'otp', 'ticket'];
const MODS = new Set(['public', 'private', 'protected', 'static', 'final', 'volatile', 'transient', 'synchronized', 'var']);

function emit(findings, seen, ruleId, file, line, message, suggestion) {
  if (seen.has(`${ruleId}:${line}`)) return; seen.add(`${ruleId}:${line}`);
  const m = RULE_MAP[ruleId]; findings.push({ ruleId, rule: ruleId, cwe: m.cwe, status: m.status, severity: m.severity, file, line, message, suggestion });
}
function stripCast(expr) {
  let e = expr;
  while (e.length > 2 && e[0].value === '(') {
    const c = findMatchingToken(e, 0, '(', ')');
    if (c === e.length - 1) e = e.slice(1, c);
    else if (c > 1 && e.slice(1, c).every((t) => t.type === 'ident' || t.value === '.' || t.value === '[' || t.value === ']')) e = e.slice(c + 1);
    else break;
  }
  return e;
}
function splitTernary(expr) {
  for (let i = 0, d = 0, q = -1, qd = 0; i < expr.length; i += 1) {
    const v = expr[i].value;
    if (v === '(' || v === '[' || v === '{') d += 1; else if ((v === ')' || v === ']' || v === '}') && d > 0) d -= 1;
    else if (d === 0 && v === '?') { if (q < 0) q = i; else qd += 1; }
    else if (d === 0 && v === ':' && q >= 0) { if (qd === 0) return { cond: expr.slice(0, q), yes: expr.slice(q + 1, i), no: expr.slice(i + 1) }; qd -= 1; }
  }
  return null;
}
function evalInt(expr, ints) {
  const a = stripCast(expr); if (!a || !a.length) return null;
  let p = 0;
  const atom = () => {
    if (p >= a.length) return null; const t = a[p];
    if (t.value === '-') { p += 1; const v = atom(); return v === null ? null : -v; }
    if (t.value === '(') { p += 1; const v = add(); if (p >= a.length || a[p].value !== ')') return null; p += 1; return v; }
    if (t.type === 'number') { p += 1; const n = Number(t.value.replace(/[_lLfFdD]/g, '')); return Number.isFinite(n) ? n : null; }
    if (t.type === 'char' && t.value.length === 1) { p += 1; return t.value.charCodeAt(0); }
    return t.type === 'ident' && ints.has(t.value) ? (p += 1, ints.get(t.value)) : null;
  };
  const bin = (next, ops) => {
    let l = next(); if (l === null) return null;
    while (p < a.length && ops.includes(a[p].value)) {
      const op = a[p].value; p += 1; const r = next(); if (r === null || ((op === '/' || op === '%') && r === 0)) return null;
      l = op === '+' ? l + r : op === '-' ? l - r : op === '*' ? l * r : op === '/' ? Math.trunc(l / r) : l % r;
    }
    return l;
  };
  const add = () => bin(() => bin(atom, ['*', '/', '%']), ['+', '-']);
  const val = add(); return p === a.length ? val : null;
}
function evalBool(expr, st) {
  const e = stripCast(expr); if (!e || !e.length) return null;
  if (e.length === 1 && (e[0].value === 'true' || e[0].value === 'false')) return e[0].value === 'true';
  if (e[0].value === '!') { const inner = evalBool(e.slice(1), st); return inner === null ? null : !inner; }
  for (let i = 0, d = 0; i < e.length; i += 1) {
    const v = e[i].value;
    if (v === '(' || v === '[') d += 1; else if ((v === ')' || v === ']') && d > 0) d -= 1;
    else if (d === 0 && (v === '<' || v === '<=' || v === '>' || v === '>=' || v === '==' || v === '!=')) {
      const l = evalInt(e.slice(0, i), st.constInts); const r = evalInt(e.slice(i + 1), st.constInts);
      if (l !== null && r !== null) return v === '<' ? l < r : v === '<=' ? l <= r : v === '>' ? l > r : v === '>=' ? l >= r : v === '==' ? l === r : l !== r;
      const ls = evalStr(e.slice(0, i), st); const rs = evalStr(e.slice(i + 1), st);
      return ls !== null && rs !== null && (v === '==' || v === '!=') ? (v === '==' ? ls === rs : ls !== rs) : null;
    }
  }
  return null;
}
function evalColGet(e, st) {
  if (e.length < 5 || e[0].type !== 'ident' || e[1].value !== '.' || e[2].value !== 'get' || e[3].value !== '(' || findMatchingToken(e, 3, '(', ')') !== e.length - 1) return null;
  const args = splitCallArgs(e, 3, e.length - 1); const recv = e[0].value;
  if (args.length !== 1) return null;
  if (st.maps.has(recv)) { const k = evalStr(args[0], st); return k !== null && st.maps.get(recv).has(k) ? st.maps.get(recv).get(k) : null; }
  if (st.lists.has(recv)) { const idx = evalInt(args[0], st.constInts); const l = st.lists.get(recv); return idx !== null && idx >= 0 && idx < l.length ? l[idx] : null; }
  return null;
}
function evalStr(expr, st) {
  const e = stripCast(expr); if (!e || !e.length) return null;
  const tern = splitTernary(e);
  if (tern) { const b = evalBool(tern.cond, st); return b === true ? evalStr(tern.yes, st) : (b === false ? evalStr(tern.no, st) : null); }
  const col = evalColGet(e, st); if (col) return col.tainted ? null : col.val;
  if (e.length >= 5 && e[1].value === '.' && (e[2].value === 'charAt' || e[2].value === 'substring') && e[3].value === '(' && findMatchingToken(e, 3, '(', ')') === e.length - 1) {
    const base = evalStr([e[0]], st); const args = splitCallArgs(e, 3, e.length - 1);
    if (base !== null && e[2].value === 'charAt' && args.length === 1) { const idx = evalInt(args[0], st.constInts); return idx !== null && idx >= 0 && idx < base.length ? base[idx] : null; }
    if (base !== null && e[2].value === 'substring' && args.length >= 1) { const s = evalInt(args[0], st.constInts); const en = args.length >= 2 ? evalInt(args[1], st.constInts) : base.length; return s !== null && en !== null && s >= 0 && en <= base.length ? base.slice(s, en) : null; }
  }
  return evalConstantString(e, st.constStrings);
}
function isTaintedExpr(expr, st, san = null) {
  const e = stripCast(expr); if (!e || !e.length) return false;
  const tern = splitTernary(e);
  if (tern) { const b = evalBool(tern.cond, st); return b !== null ? isTaintedExpr(b ? tern.yes : tern.no, st, san) : (isTaintedExpr(tern.yes, st, san) || isTaintedExpr(tern.no, st, san)); }
  const col = evalColGet(e, st); if (col) return col.tainted;
  if (evalStr(e, st) !== null) return false;
  for (let i = 0; i < e.length; i += 1) {
    const t = e[i];
    if (t.type === 'ident' && e[i + 1] && e[i + 1].value === '(' && ((san && san.has(t.value)) || st.safeReturns.has(t.value))) { i = findMatchingToken(e, i + 1, '(', ')'); continue; }
    if (t.type === 'ident' && e[i + 1] && e[i + 1].value === '.' && e[i + 2] && e[i + 2].type === 'ident' && (((st.reqVars.has(t.value) || t.value === 'request') && REQ_METHODS.has(e[i + 2].value)) || st.reqWrappers.has(t.value))) return true;
    if (t.type === 'ident' && st.tainted.has(t.value) && (i === 0 || e[i - 1].value !== '.')) return true;
  }
  return false;
}
const isDynamicExpr = (expr, st, san = null) => !isPureConstantExpr(expr, st.constStrings) && evalStr(expr, st) === null
  && !(san && expr.some((t) => t.type === 'ident' && san.has(t.value))) && expr.some((t) => t.value === '+' || (t.type === 'ident' && t.value === 'format'));

function stmtEnd(tokens, from, scopeEnd) {
  for (let i = from, p = 0, b = 0; i <= scopeEnd; i += 1) {
    const v = tokens[i].value;
    if (v === '(') p += 1; else if (v === ')' && p > 0) p -= 1; else if (v === '{') b += 1; else if (v === '}' && b > 0) b -= 1;
    else if ((v === ';' || (v === ')' && p === 0)) && b === 0) return i;
  }
  return scopeEnd;
}
function lastTypeIdent(tokens, idx, scopeStart) {
  let k = idx - 1;
  while (k >= scopeStart && (tokens[k].value === ']' || tokens[k].value === '[' || tokens[k].value === '>')) {
    if (tokens[k].value === '>') { for (let d = 0; k >= scopeStart; k -= 1) { if (tokens[k].value === '>') d += 1; else if (tokens[k].value === '<' && (d -= 1) === 0) break; } }
    k -= 1;
  }
  return k >= scopeStart && tokens[k].type === 'ident' && !MODS.has(tokens[k].value) ? tokens[k].value : '';
}
const branchEnd = (tokens, s, end) => (s > end ? s - 1 : (tokens[s].value === '{' ? findMatchingToken(tokens, s, '{', '}') : stmtEnd(tokens, s, end)));

function analyzeRange(tokens, start, end, st, fp, findings, seen, cond) {
  for (let i = start; i <= end; i += 1) {
    const t = tokens[i];
    if (t.type === 'ident' && t.value === 'if' && i + 1 <= end && tokens[i + 1].value === '(') {
      const cl = findMatchingToken(tokens, i + 1, '(', ')'); const bVal = evalBool(tokens.slice(i + 2, cl), st);
      const tEnd = branchEnd(tokens, cl + 1, end); const hasElse = tEnd + 1 <= end && tokens[tEnd + 1].value === 'else';
      const eEnd = hasElse ? branchEnd(tokens, tEnd + 2, end) : tEnd;
      if (bVal !== false) analyzeRange(tokens, cl + 1, tEnd, st, fp, findings, seen, bVal === true ? cond : true);
      if (bVal !== true && hasElse) analyzeRange(tokens, tEnd + 2, eEnd, st, fp, findings, seen, bVal === false ? cond : true);
      i = eEnd; continue;
    }
    if (t.type === 'ident' && t.value === 'switch' && i + 1 <= end && tokens[i + 1].value === '(') {
      const cl = findMatchingToken(tokens, i + 1, '(', ')');
      if (cl + 1 <= end && tokens[cl + 1].value === '{') {
        const swEnd = findMatchingToken(tokens, cl + 1, '{', '}'); const swExpr = tokens.slice(i + 2, cl);
        const swStr = evalStr(swExpr, st); const swNum = swStr !== null && swStr.length === 1 ? swStr.charCodeAt(0) : evalInt(swExpr, st.constInts);
        if (swStr !== null || swNum !== null) {
          let mStart = -1; let defStart = -1;
          for (let k = cl + 2; k < swEnd; k += 1) {
            if (tokens[k].value === 'case' && k + 2 < swEnd && tokens[k + 2].value === ':') {
              const cv = tokens[k + 1];
              if ((swStr !== null && (cv.type === 'string' || cv.type === 'char') && cv.value === swStr) || (swNum !== null && ((cv.type === 'char' && cv.value.charCodeAt(0) === swNum) || (cv.type === 'number' && Number(cv.value) === swNum)))) { mStart = k + 3; break; }
            } else if (tokens[k].value === 'default' && tokens[k + 1] && tokens[k + 1].value === ':') defStart = k + 2;
          }
          const bStart = mStart >= 0 ? mStart : defStart;
          if (bStart >= 0) { let bEnd = swEnd - 1; for (let k = bStart; k < swEnd; k += 1) if (tokens[k].value === 'break') { bEnd = k; break; } analyzeRange(tokens, bStart, bEnd, st, fp, findings, seen, cond); }
        } else analyzeRange(tokens, cl + 2, swEnd - 1, st, fp, findings, seen, true);
        i = swEnd; continue;
      }
    }
    if (t.type === 'ident' && t.value === 'for' && i + 1 <= end && tokens[i + 1].value === '(') {
      const cl = findMatchingToken(tokens, i + 1, '(', ')');
      for (let k = i + 2; k < cl; k += 1) if (tokens[k].value === ':' && k > i + 2 && tokens[k - 1].type === 'ident') { if (isTaintedExpr(tokens.slice(k + 1, cl), st)) st.tainted.add(tokens[k - 1].value); break; }
      continue;
    }
    if ((t.value === '=' || t.value === '+=') && i > start && tokens[i - 1].type === 'ident') {
      const lhs = tokens[i - 1].value; const decl = lastTypeIdent(tokens, i - 1, start);
      const rhsEnd = stmtEnd(tokens, i + 1, end); const rhs = tokens.slice(i + 1, rhsEnd);
      if (decl === 'PrintWriter' || rhs.some((x) => x.value === 'getWriter')) st.writerVars.add(lhs);
      if (decl === 'HttpSession' || rhs.some((x) => x.value === 'getSession')) st.sessionVars.add(lhs);
      if (decl === 'DirContext' || decl === 'InitialDirContext' || rhs.some((x) => x.value === 'DirContext' || x.value === 'InitialDirContext' || x.value === 'getDirContext')) st.ldapVars.add(lhs);
      if (decl === 'XPath' || rhs.some((x) => x.value === 'newXPath')) st.xpathVars.add(lhs);
      if (decl === 'Cookie' || rhs.some((x, idx) => x.value === 'Cookie' && rhs[idx + 1] && rhs[idx + 1].value === '(')) {
        const ci = rhs.findIndex((x, idx) => x.value === 'Cookie' && rhs[idx + 1] && rhs[idx + 1].value === '(');
        const cArgs = ci >= 0 ? splitCallArgs(rhs, ci + 1, findMatchingToken(rhs, ci + 1, '(', ')')) : [];
        const emptyVal = cArgs.length >= 2 && (evalStr(cArgs[1], st) === '' || (cArgs[1].length === 1 && cArgs[1][0].value === 'null'));
        st.cookies.set(lhs, { secure: false, deleted: emptyVal, line: t.line });
      }
      if (decl === 'HttpServletResponse' || decl === 'ServletResponse') st.respVars.add(lhs);
      if (rhs.some((x) => x.value === 'HashMap' || x.value === 'Hashtable' || x.value === 'LinkedHashMap')) st.maps.set(lhs, new Map());
      if (rhs.some((x) => x.value === 'ArrayList' || x.value === 'LinkedList')) st.lists.set(lhs, []);
      if (rhs[0] && rhs[0].value === 'new' && rhs.some((x) => x.type === 'ident' && (st.reqVars.has(x.value) || x.value === 'request'))) st.reqWrappers.add(lhs);
      const rhsTainted = isTaintedExpr(rhs, st); const htmlClean = !isTaintedExpr(rhs, st, HTML_SAN) && rhs.some((x) => HTML_SAN.has(x.value));
      if (t.value === '+=') { if (rhsTainted) { st.tainted.add(lhs); st.constStrings.delete(lhs); } }
      else if (rhsTainted && !htmlClean) { st.tainted.add(lhs); st.constStrings.delete(lhs); st.constInts.delete(lhs); }
      else if (!cond) {
        st.tainted.delete(lhs); const iv = evalInt(rhs, st.constInts); const sv = evalStr(rhs, st);
        if (iv !== null) st.constInts.set(lhs, iv); else st.constInts.delete(lhs);
        if (sv !== null) st.constStrings.set(lhs, sv); else st.constStrings.delete(lhs);
      }
      if (rhs.some((x) => x.value === 'new' || x.value === '.')) checkCalls(tokens, i + 1, rhsEnd, st, fp, findings, seen);
      i = rhsEnd; continue;
    }
    checkCalls(tokens, i, i, st, fp, findings, seen);
  }
}

function checkCalls(tokens, from, to, st, fp, findings, seen) {
  for (let i = from; i <= to; i += 1) {
    const t = tokens[i];
    if (t.type === 'ident' && t.value === 'new') {
      let j = i + 1; while (j + 1 < tokens.length && tokens[j].type === 'ident' && tokens[j + 1].value === '.') j += 2;
      const ctor = tokens[j] && tokens[j].type === 'ident' ? tokens[j].value : '';
      if (ctor && tokens[j + 1] && tokens[j + 1].value === '(') {
        const args = splitCallArgs(tokens, j + 1, findMatchingToken(tokens, j + 1, '(', ')'));
        if (ctor === 'Random' && !st.hasSecureRandom && st.hasRandSecCtx) emit(findings, seen, 'java-weak-random', fp, t.line, 'Non-cryptographic java.util.Random used in security-sensitive context', 'Use java.security.SecureRandom.');
        else if (FILE_IO_CTORS.has(ctor) && st.hasReqSource && args.some((a) => isTaintedExpr(a, st)) && !st.hasPathGuard) emit(findings, seen, 'java-path-traversal', fp, t.line, `Tainted path passed to new ${ctor}(...) without canonical containment check`, 'Normalize/canonicalize path and verify startsWith(baseDir).');
      }
      continue;
    }
    if (t.type !== 'ident' || i === 0 || tokens[i - 1].value !== '.' || !tokens[i + 1] || tokens[i + 1].value !== '(') continue;
    const m = t.value; const recv = i >= 2 && tokens[i - 2].type === 'ident' ? tokens[i - 2].value : '';
    const args = splitCallArgs(tokens, i + 1, findMatchingToken(tokens, i + 1, '(', ')'));
    if (m === 'put' && st.maps.has(recv) && args.length >= 2) { const k = evalStr(args[0], st); if (k !== null) st.maps.get(recv).set(k, { tainted: isTaintedExpr(args[1], st), val: evalStr(args[1], st) }); }
    else if (m === 'add' && st.lists.has(recv) && args.length === 1) st.lists.get(recv).push({ tainted: isTaintedExpr(args[0], st), val: evalStr(args[0], st) });
    else if (m === 'remove' && st.lists.has(recv) && args.length === 1) { const idx = evalInt(args[0], st.constInts); if (idx !== null && idx >= 0 && idx < st.lists.get(recv).length) st.lists.get(recv).splice(idx, 1); }
    else if (m === 'append' && recv && args.length === 1 && isTaintedExpr(args[0], st)) { st.tainted.add(recv); st.constStrings.delete(recv); }
    else if (m === 'setSecure' && st.cookies.has(recv) && args.length === 1) st.cookies.get(recv).secure = evalBool(args[0], st) !== false;
    else if (m === 'setMaxAge' && st.cookies.has(recv) && args.length === 1 && evalInt(args[0], st.constInts) === 0) st.cookies.get(recv).deleted = true;
    else if (m === 'addCookie' && args.length >= 1) {
      const isResp = st.respVars.has(recv) || /^(?:http(?:servlet)?)?resp(?:onse)?$|^res$/i.test(recv)
        || (i >= 4 && tokens[i - 2].value === ')' && /response/i.test(tokens[i - 4].value));
      const cn = args[0].length === 1 && args[0][0].type === 'ident' ? args[0][0].value : '';
      const info = cn ? st.cookies.get(cn) : null;
      const ni = args[0].findIndex((x, idx) => x.value === 'Cookie' && args[0][idx + 1] && args[0][idx + 1].value === '(');
      const nArgs = ni >= 0 ? splitCallArgs(args[0], ni + 1, findMatchingToken(args[0], ni + 1, '(', ')')) : [];
      const inlineEmpty = nArgs.length >= 2 && (evalStr(nArgs[1], st) === '' || (nArgs[1].length === 1 && nArgs[1][0].value === 'null'));
      if (isResp && ((info && !info.secure && !info.deleted) || (args[0].some((x) => x.value === 'new') && !inlineEmpty))) emit(findings, seen, 'java-insecure-cookie', fp, t.line, 'Cookie added to HTTP response without setSecure(true)', 'Call cookie.setSecure(true) before response.addCookie().');
    }
    else if (m === 'getInstance' && recv === 'MessageDigest' && args.length >= 1) { const alg = evalStr(args[0], st); if (alg && WEAK_HASH.has(alg.trim().toUpperCase())) emit(findings, seen, 'java-weak-hash', fp, t.line, `Weak hash algorithm "${alg}" passed to MessageDigest.getInstance()`, 'Use SHA-256, SHA-384, or SHA-512.'); }
    else if (m === 'getInstance' && recv === 'Cipher' && args.length >= 1) { const tr = evalStr(args[0], st); if (tr) { const p = tr.trim().toUpperCase().split('/'); if (WEAK_CIPHER.has(p[0]) || (p[1] === 'ECB' && p[0] !== 'RSA')) emit(findings, seen, 'java-weak-cipher', fp, t.line, `Weak or ECB cipher "${tr}" passed to Cipher.getInstance()`, 'Use AES/GCM/NoPadding.'); } }
    else if (m === 'random' && recv === 'Math' && !st.hasSecureRandom && st.hasRandSecCtx) emit(findings, seen, 'java-weak-random', fp, t.line, 'Math.random() used in security-sensitive context', 'Use java.security.SecureRandom.');
    else if (XSS_METHODS.has(m) && (st.writerVars.has(recv) || (i >= 4 && tokens[i - 2].value === ')' && tokens[i - 4].value === 'getWriter')) && args.some((a) => isTaintedExpr(a, st, HTML_SAN))) emit(findings, seen, 'java-xss', fp, t.line, `Tainted request input written via .${m}() without HTML encoding`, 'HTML-encode untrusted input before writing to the response.');
    else if ((m === 'setAttribute' || m === 'putValue') && args.length >= 2 && (st.sessionVars.has(recv) || (i >= 4 && tokens[i - 2].value === ')' && tokens[i - 4].value === 'getSession')) && (isTaintedExpr(args[0], st) || isTaintedExpr(args[1], st))) emit(findings, seen, 'java-trust-boundary', fp, t.line, `Untrusted input stored in HttpSession via .${m}()`, 'Validate untrusted input before storing in HttpSession.');
    else if (m === 'search' && st.ldapVars.has(recv) && args.length >= 2 && (st.hasReqSource ? isTaintedExpr(args[1], st, LDAP_SAN) : isDynamicExpr(args[1], st, LDAP_SAN))) emit(findings, seen, 'java-ldap-injection', fp, t.line, 'Unsanitized dynamic filter passed to LDAP DirContext.search()', 'Use parameterized LDAP filter placeholders ({0}) or encodeForLDAP().');
    else if ((m === 'evaluate' || m === 'compile') && st.xpathVars.has(recv) && args.length >= 1 && !st.hasXPathResolver && (st.hasReqSource ? isTaintedExpr(args[0], st) : isDynamicExpr(args[0], st))) emit(findings, seen, 'java-xpath-injection', fp, t.line, `Unsanitized dynamic XPath expression passed to XPath.${m}()`, 'Use a constant XPath expression with XPathVariableResolver.');
  }
}

function makeState(tokens, r, safeReturns) {
  const sl = tokens.slice(r.start, r.end + 1); const params = getHeaderParamTokens(tokens, r.start);
  const st = {
    constStrings: new Map(), constInts: new Map(), tainted: new Set(), safeReturns, reqVars: new Set(), respVars: new Set(), reqWrappers: new Set(),
    writerVars: new Set(), sessionVars: new Set(), ldapVars: new Set(), xpathVars: new Set(), cookies: new Map(), maps: new Map(), lists: new Map(),
    hasSecureRandom: sl.some((x) => x.value === 'SecureRandom'), hasXPathResolver: sl.some((x) => x.value === 'setXPathVariableResolver'),
    hasPathGuard: sl.some((x) => x.value === 'normalize' || x.value === 'getCanonicalPath') && sl.some((x) => x.value === 'startsWith'), hasReqSource: false,
    hasRandSecCtx: params.some((x) => x.value === 'HttpServletResponse' || x.value === 'HttpServletRequest') || sl.some((x) => x.type === 'ident' && (x.value === 'Cookie' || x.value === 'getSession' || RAND_HINTS.some((h) => x.value.toLowerCase().includes(h)))),
  };
  for (let p = 0; p < params.length - 1; p += 1) {
    const ty = params[p].value; const nm = params[p + 1].value;
    if (ty === 'HttpServletRequest') { st.reqVars.add(nm); st.hasReqSource = true; }
    else if (ty === 'HttpServletResponse' || ty === 'ServletResponse') st.respVars.add(nm);
    else if (ty === 'HttpSession') st.sessionVars.add(nm); else if (ty === 'PrintWriter') st.writerVars.add(nm);
    else if (ty === 'DirContext' || ty === 'InitialDirContext') st.ldapVars.add(nm); else if (ty === 'XPath') st.xpathVars.add(nm);
  }
  if (!st.hasReqSource && sl.some((x) => x.type === 'ident' && REQ_METHODS.has(x.value))) st.hasReqSource = true;
  return { state: st, params };
}
function scanJavaOwaspSource(source, filePath = 'Main.java') {
  const tokens = tokenizeJava(source); const { scopes, enclosing } = buildBraceScopes(tokens);
  const findings = []; const seen = new Set(); const ranges = []; const done = new Set();
  if (tokens.length === 0) return { status: 'PASSED', ok: true, file: filePath, findings, stats: { tokens: 0, scopes: 0 } };
  if (scopes.length === 0) ranges.push({ start: 0, end: tokens.length - 1 });
  else for (let i = 0; i < tokens.length; i += 1) {
    if (enclosing[i] < 0 || scopes[enclosing[i]].kind === 'type') continue;
    const m = getMethodScope(scopes, enclosing, i, tokens.length);
    if (!done.has(`${m.start}:${m.end}`)) { done.add(`${m.start}:${m.end}`); ranges.push(m); }
    i = m.end;
  }
  const safeReturns = new Set();
  for (const r of ranges) {
    const name = enclosingMethodName(tokens, r.start); if (!name || name === 'doGet' || name === 'doPost') continue;
    const { state, params } = makeState(tokens, r, safeReturns);
    for (let p = 1; p < params.length; p += 1) if (params[p].type === 'ident' && (p + 1 === params.length || params[p + 1].value === ',')) state.tainted.add(params[p].value);
    analyzeRange(tokens, r.start, r.end, state, filePath, [], new Set(), false);
    let sawRet = false; let anyTainted = false;
    for (let i = r.start; i <= r.end; i += 1) if (tokens[i].type === 'ident' && tokens[i].value === 'return') { sawRet = true; if (isTaintedExpr(tokens.slice(i + 1, stmtEnd(tokens, i + 1, r.end)), state, HTML_SAN)) anyTainted = true; }
    if (sawRet && !anyTainted) safeReturns.add(name);
  }
  for (const r of ranges) { const { state } = makeState(tokens, r, safeReturns); analyzeRange(tokens, r.start, r.end, state, filePath, findings, seen, false); }
  return { status: findings.length > 0 ? 'ADVISORY' : 'PASSED', ok: findings.length === 0, file: filePath, findings, stats: { tokens: tokens.length, scopes: ranges.length } };
}
module.exports = { scanJavaOwaspSource, JAVA_OWASP_PROVER_RULES };

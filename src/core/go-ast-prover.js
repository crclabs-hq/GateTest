'use strict';

/**
 * Deterministic Offline Go Security Lexer & Prover (`src/core/go-ast-prover.js`).
 * Zero external dependencies, zero network calls, linear-time O(n) Go tokenizer
 * and balanced token-tree intraprocedural taint/struct analysis.
 */

const fs = require('node:fs');
const path = require('node:path');
const { isExcludedDir } = require('./walk-excludes');
const { isTestPath } = require('./test-paths');
const { sprintfNumericOnly } = require('./go-sprintf-numeric');
const { sprintfNamesOnly, queryNamesOnly } = require('./go-sql-name-position');
const { BLOCK_KW, MAX_DEPTH, findAssign, splitStatements, nestedBodies, varNames, declareName, snapshot, walkNested, enterCase, isCaseLabel } = require('./go-block-walker');
const { buildInterproc, shadowedNames, callTaint, wrapperSinks, seedCallbackParams, packageSummaries, uncheckedLines } = require('./go-interproc');

const THREE_OPS = new Set(['...', '<<=', '>>=', '&^=']);
const TWO_OPS = new Set([':=', '==', '!=', '<=', '>=', '&&', '||', '<-', '++', '--', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<', '>>', '&^']);
const ASI_PREV = new Set([')', ']', '}', '++', '--']);
const REQ_METHODS = new Set(['FormValue', 'PostFormValue', 'PathValue', 'Cookie', 'Param', 'Query', 'DefaultQuery', 'PostForm', 'GetHeader']);
const SQL_METHODS = new Set(['Query', 'QueryContext', 'Exec', 'ExecContext', 'QueryRow', 'QueryRowContext']);
const SQL_CTX = new Set(['QueryContext', 'ExecContext', 'QueryRowContext']);
const EXEC_FNS = new Set(['Command', 'CommandContext']); const FILE_FNS = new Set(['ReadFile', 'Open', 'OpenFile']);
const SHELL_BINS = new Set(['sh', '/bin/sh', 'bash', '/bin/bash', 'zsh', '/bin/zsh', 'dash', '/bin/dash', 'ash', '/bin/ash', 'cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh']);
const SHELL_FLAGS = new Set(['-c', '-lc', '/c', '/C', '-Command', '-command']);
const NUM_CASTS = new Set(['int', 'int8', 'int16', 'int32', 'int64', 'uint', 'uint8', 'uint16', 'uint32', 'uint64', 'float32', 'float64', 'bool', 'uintptr']);
const STRCONV_SAN = new Set(['Atoi', 'ParseInt', 'ParseUint', 'ParseFloat', 'ParseBool']);
const CRYPTO_WORDS = ['password', 'passwd', 'pwd', 'token', 'auth', 'sign', 'secret', 'hmac', 'session', 'jwt', 'credential', 'apikey', 'bearer', 'csrf', 'otp', 'pin'];

const isIdentStart = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c >= 0x80;
const isDigit = (c) => c >= 48 && c <= 57;
const isIdentPart = (c) => isIdentStart(c) || isDigit(c);
const isNumPart = (c) => isDigit(c) || c === 95 || c === 46 || (c >= 65 && c <= 70) || (c >= 97 && c <= 102) || c === 120 || c === 88 || c === 111 || c === 79 || c === 98 || c === 66 || c === 112 || c === 80 || c === 105;
const pkgOf = (id, imp) => (imp.aliases.has(id) ? imp.aliases.get(id) : id);
const isPkg = (id, imp, full, short) => { const p = pkgOf(id, imp); return p === full || id === short; };
const isSensitiveName = (name) => { const l = String(name || '').toLowerCase(); return CRYPTO_WORDS.some((w) => l.includes(w)); };

function tokenizeGo(source) {
  const src = typeof source === 'string' ? source : '';
  const len = src.length;
  const tokens = [];
  let i = 0;
  let line = 1;
  while (i < len) {
    const code = src.charCodeAt(i);
    if (code === 32 || code === 9 || code === 13) { i += 1; continue; }
    if (code === 10) {
      const prev = tokens[tokens.length - 1];
      if (prev && (prev.type === 'ident' || prev.type === 'number' || prev.type === 'string' || prev.type === 'rune' || ASI_PREV.has(prev.value))) tokens.push({ type: 'newline', value: '\n', line });
      line += 1; i += 1; continue;
    }
    if (code === 47 && i + 1 < len && src.charCodeAt(i + 1) === 47) {
      const nl = src.indexOf('\n', i + 2);
      if (nl < 0) break;
      i = nl; continue;
    }
    if (code === 47 && i + 1 < len && src.charCodeAt(i + 1) === 42) {
      i += 2;
      while (i < len) {
        if (src.charCodeAt(i) === 10) line += 1;
        if (src.charCodeAt(i) === 42 && i + 1 < len && src.charCodeAt(i + 1) === 47) { i += 2; break; }
        i += 1;
      }
      continue;
    }
    if (code === 96) {
      const startLine = line; const bodyStart = (i += 1);
      while (i < len && src.charCodeAt(i) !== 96) { if (src.charCodeAt(i) === 10) line += 1; i += 1; }
      tokens.push({ type: 'string', raw: true, value: src.slice(bodyStart, i), line: startLine });
      if (i < len) i += 1;
      continue;
    }
    if (code === 34 || code === 39) {
      const startLine = line; const bodyStart = (i += 1);
      while (i < len) {
        const c = src.charCodeAt(i);
        if (c === 92 && i + 1 < len) { if (src.charCodeAt(i + 1) === 10) line += 1; i += 2; continue; }
        if (c === code || c === 10) break;
        i += 1;
      }
      tokens.push(code === 34 ? { type: 'string', raw: false, value: src.slice(bodyStart, i), line: startLine } : { type: 'rune', value: src.slice(bodyStart, i), line: startLine });
      if (i < len && src.charCodeAt(i) === code) i += 1;
      continue;
    }
    if (isDigit(code)) {
      const start = i; i += 1;
      while (i < len) {
        const c = src.charCodeAt(i);
        if ((c === 101 || c === 69) && i + 1 < len && (src.charCodeAt(i + 1) === 43 || src.charCodeAt(i + 1) === 45)) { i += 2; continue; }
        if (!isNumPart(c)) break;
        i += 1;
      }
      tokens.push({ type: 'number', value: src.slice(start, i), line }); continue;
    }
    if (isIdentStart(code)) {
      const start = i; i += 1;
      while (i < len && isIdentPart(src.charCodeAt(i))) i += 1;
      tokens.push({ type: 'ident', value: src.slice(start, i), line }); continue;
    }
    const three = i + 2 < len ? src.slice(i, i + 3) : '';
    if (THREE_OPS.has(three)) { tokens.push({ type: 'op', value: three, line }); i += 3; continue; }
    const two = i + 1 < len ? src.slice(i, i + 2) : '';
    if (TWO_OPS.has(two)) { tokens.push({ type: 'op', value: two, line }); i += 2; continue; }
    tokens.push({ type: 'punct', value: src[i], line }); i += 1;
  }
  return tokens;
}

function buildPairMap(tokens) {
  const pairs = new Int32Array(tokens.length).fill(-1);
  const stack = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const v = tokens[i].value;
    if (v === '(' || v === '[' || v === '{') stack.push(i);
    else if (v === ')' || v === ']' || v === '}') {
      const open = v === ')' ? '(' : v === ']' ? '[' : '{';
      for (let s = stack.length - 1; s >= 0; s -= 1) {
        if (tokens[stack[s]].value === open) { pairs[stack[s]] = i; pairs[i] = stack[s]; stack.length = s; break; }
      }
    }
  }
  return pairs;
}

function trimRange(tokens, s, e) {
  let a = s; let b = e;
  while (a < b && tokens[a].type === 'newline') a += 1;
  while (b > a && tokens[b - 1].type === 'newline') b -= 1;
  return [a, b];
}

function splitTopLevel(tokens, start, end, pairs, sep) {
  const out = []; let cur = start;
  for (let i = start; i < end; i += 1) {
    const v = tokens[i].value;
    if ((v === '(' || v === '[' || v === '{') && pairs[i] > i && pairs[i] < end) { i = pairs[i]; continue; }
    if (v === sep) { out.push([cur, i]); cur = i + 1; }
  }
  if (cur < end) out.push([cur, end]);
  return out;
}

const isPureStr = (tokens, s, e) => { const [a, b] = trimRange(tokens, s, e); return b - a === 1 && tokens[a].type === 'string'; };
const rangeSensitive = (tokens, s, e) => { for (let i = s; i < e; i += 1) if (tokens[i].type === 'ident' && isSensitiveName(tokens[i].value)) return true; return false; };

function parseGoImports(tokens, pairs) {
  const paths = new Map(); const aliases = new Map();
  const add = (alias, p, line) => { paths.set(p, line); const segs = p.split('/'); aliases.set(alias && alias !== '_' && alias !== '.' ? alias : segs[segs.length - 1], p); };
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].type !== 'ident' || tokens[i].value !== 'import' || !tokens[i + 1]) continue;
    const n = tokens[i + 1];
    if (n.type === 'string') { add(null, n.value, n.line); i += 1; }
    else if ((n.type === 'ident' || n.value === '.') && tokens[i + 2] && tokens[i + 2].type === 'string') { add(n.value, tokens[i + 2].value, tokens[i + 2].line); i += 2; }
    else if (n.value === '(' && pairs[i + 1] > i + 1) {
      for (let k = i + 2; k < pairs[i + 1]; k += 1) {
        if (tokens[k].type === 'string') add(null, tokens[k].value, tokens[k].line);
        else if ((tokens[k].type === 'ident' || tokens[k].value === '.') && tokens[k + 1] && tokens[k + 1].type === 'string') { add(tokens[k].value, tokens[k + 1].value, tokens[k + 1].line); k += 1; }
      }
      i = pairs[i + 1];
    }
  }
  return { paths, aliases };
}

function isSanitizerCall(tokens, i, end, imp) {
  const t = tokens[i];
  if (t.type !== 'ident' || (i > 0 && tokens[i - 1].value === '.')) return -1;
  if (NUM_CASTS.has(t.value) && i + 1 < end && tokens[i + 1].value === '(') return i + 1;
  if (i + 3 < end && tokens[i + 1].value === '.' && tokens[i + 2].type === 'ident' && tokens[i + 3].value === '(') {
    if (isPkg(t.value, imp, 'strconv', 'strconv') && STRCONV_SAN.has(tokens[i + 2].value)) return i + 3;
    if ((pkgOf(t.value, imp).endsWith('/uuid') || t.value === 'uuid') && tokens[i + 2].value === 'Parse') return i + 3;
  }
  return -1;
}

// `string` params of the enclosing func: not proof of a request source, so they seed only the advisory SQL rule.
function goStringParams(tokens, pairs, open) {
  const names = [];
  if (!tokens[open] || tokens[open].value !== '(' || pairs[open] <= open) return names;
  let pending = [];
  for (const [a, b] of splitTopLevel(tokens, open + 1, pairs[open], pairs, ',')) {
    const [ta, tb] = trimRange(tokens, a, b);
    if (tb - ta >= 1 && tokens[ta].type === 'ident') pending.push(tokens[ta].value);
    if (tb - ta === 1) continue;
    const openTyped = (tb - ta === 2 && (tokens[ta + 1].value === 'string' || tokens[ta + 1].value === 'any')) || (tb - ta === 4 && tokens[ta + 1].value === 'interface' && tokens[ta + 3].value === '}');
    if (openTyped) names.push(...pending.filter((n) => n !== '_'));
    pending = [];
  }
  return names;
}

function exprTaintSource(tokens, start, end, pairs, scope, imp, withParams = false) {
  for (let i = start; i < end; i += 1) {
    const t = tokens[i];
    if (t.type === 'newline') continue;
    const ct = callTaint(tokens, i, end, pairs, scope, imp, HELPERS, withParams);
    if (ct) { if (ct.src) return ct.src; i = pairs[i + 1]; continue; }
    const san = isSanitizerCall(tokens, i, end, imp);
    if (san >= 0 && pairs[san] > san) { i = pairs[san]; continue; }
    const prev = i > start ? tokens[i - 1] : null;
    const next = i + 1 < end ? tokens[i + 1] : null;
    if (t.type === 'ident' && next && next.value === '.' && i + 5 < end && tokens[i + 3].value === '.' && tokens[i + 5].value === '(') {
      if (tokens[i + 2].value === 'URL' && tokens[i + 4].value === 'Query') return `${t.value}.URL.Query().Get`;
      if (tokens[i + 2].value === 'Header' && tokens[i + 4].value === 'Get') return `${t.value}.Header.Get`;
    }
    if (t.type === 'ident' && next && next.value === '.' && i + 3 < end && tokens[i + 2].type === 'ident' && tokens[i + 3].value === '(') {
      const m = tokens[i + 2].value;
      if (REQ_METHODS.has(m) || (t.value === 'mux' && m === 'Vars') || (t.value === 'chi' && m === 'URLParam')) return `${t.value}.${m}`;
    }
    if (t.type === 'ident' && (!prev || prev.value !== '.') && (!next || next.value !== ':') && scope.tainted.has(t.value)) return scope.tainted.get(t.value);
    if (withParams && t.type === 'ident' && (!prev || prev.value !== '.') && (!next || next.value !== ':') && scope.ptainted.has(t.value)) return t.value;
  }
  return null;
}

function hasDynamicConcat(tokens, start, end, pairs, imp) {
  let plus = false; let ident = false;
  for (let i = start; i < end; i += 1) {
    const t = tokens[i];
    if (t.value === '+') plus = true;
    if (t.type === 'ident') {
      if (isPkg(t.value, imp, 'fmt', 'fmt') && i + 3 < end && tokens[i + 1].value === '.' && tokens[i + 2].value === 'Sprintf' && tokens[i + 3].value === '(' && pairs[i + 3] > i + 3 && splitTopLevel(tokens, i + 4, pairs[i + 3], pairs, ',').length >= 2 && !sprintfNumericOnly(tokens, pairs, i + 3, (a, b) => splitTopLevel(tokens, a, b, pairs, ',')) && !sprintfNamesOnly(tokens, pairs, i + 3, (a, b) => splitTopLevel(tokens, a, b, pairs, ','))) return true;
      ident = true;
    }
  }
  return plus && ident;
}

function hasGuardBefore(tokens, fnStart, sinkIdx, imp) {
  for (let i = fnStart; i < sinkIdx; i += 1) {
    const t = tokens[i];
    if (t.type !== 'ident' || i + 3 >= sinkIdx || tokens[i + 1].value !== '.' || tokens[i + 3].value !== '(') continue;
    if ((isPkg(t.value, imp, 'strings', 'strings') && tokens[i + 2].value === 'HasPrefix') || (isPkg(t.value, imp, 'path/filepath', 'filepath') && tokens[i + 2].value === 'Rel')) return true;
  }
  return false;
}

function emitFinding(ctx, findings, rule, line, source, sink, message, suggestion, standing) {
  const key = `${rule}|${line}|${sink}`;
  if (ctx.seen.has(key)) return;
  ctx.seen.add(key);
  findings.push({ rule, severity: standing === 'ADVISORY' ? 'warning' : 'error', ...(standing ? { standing } : {}), file: ctx.filePath, line, source, sink, message, suggestion });
}

function scanStatement(tokens, start, end, pairs, imp, ctx, findings, lhsSens, lhsTargets, isBlockStmt, bodies) {
  const walked = new Set(bodies.map(([o]) => o));
  for (let i = start; i < end; i += 1) {
    const t = tokens[i];
    if ((isBlockStmt || walked.has(i)) && t.value === '{' && pairs[i] > i && pairs[i] < end) { i = pairs[i]; continue; }
    if (!ctx.isTestFile && t.type === 'ident' && i + 3 < end && tokens[i + 1].value === '.' && tokens[i + 2].value === 'Config' && tokens[i + 3].value === '{'
      && isPkg(t.value, imp, 'crypto/tls', 'tls') && pairs[i + 3] > i + 3) {
      for (const [fa, fb] of splitTopLevel(tokens, i + 4, pairs[i + 3], pairs, ',')) {
        const [ta, tb] = trimRange(tokens, fa, fb);
        if (tb - ta >= 3 && tokens[ta].value === 'InsecureSkipVerify' && tokens[ta + 1].value === ':'
          && (tokens[ta + 2].value === 'true' || ctx.scope.bools.get(tokens[ta + 2].value) === true)) {
          emitFinding(ctx, findings, 'tls-security:go-tls-insecure-skip-verify', tokens[ta].line, 'tls.Config', 'tls.Config.InsecureSkipVerify',
            'tls.Config sets InsecureSkipVerify: true, disabling TLS certificate validation', 'Remove InsecureSkipVerify: true or configure trusted RootCAs.');
        }
      }
    }
    for (const w of wrapperSinks(tokens, i, end, pairs, imp, ctx, HELPERS)) emitFinding(ctx, findings, w.rule, w.line, w.src, w.sink, `Untrusted input (${w.src}) reaches ${w.sink} through a package helper`, 'Validate against an allow-list before the call, or pass constant executable names and separate arguments.');
    if (t.type !== 'ident' || i + 3 >= end || tokens[i + 1].value !== '.' || tokens[i + 2].type !== 'ident' || tokens[i + 3].value !== '(') continue;
    const close = pairs[i + 3];
    if (close <= i + 3) continue;
    const recv = t.value;
    const fn = tokens[i + 2].value;
    const args = splitTopLevel(tokens, i + 4, close, pairs, ',');
    const sink = `${recv}.${fn}`;

    if (SQL_METHODS.has(fn) && args.length > 0 && !(fn === 'Query' && recv === 'URL')) {
      const q = args[SQL_CTX.has(fn) ? 1 : 0];
      if (q && !isPureStr(tokens, q[0], q[1])) {
        const src = exprTaintSource(tokens, q[0], q[1], pairs, ctx.scope, imp);
        if (src) emitFinding(ctx, findings, 'security:go-sql-concat', tokens[i + 2].line, src, sink, `Untrusted input (${src}) reaches ${sink}() via dynamic SQL construction`, 'Use parameterized placeholders ($1 / ?) and pass values as separate arguments.');
        else if (!ctx.isTestFile) {
          const pname = exprTaintSource(tokens, q[0], q[1], pairs, ctx.scope, imp, true);
          const entry = pname && ctx.scope.ptainted.get(pname);
          if (entry && (entry.built || hasDynamicConcat(tokens, q[0], q[1], pairs, imp)) && !queryNamesOnly(tokens, pairs, q[0], q[1], (x, y) => splitTopLevel(tokens, x, y, pairs, ','))) emitFinding(ctx, findings, 'security:go-sql-param-format', tokens[i + 2].line, `param:${entry.param}`, sink, `String parameter "${entry.param}" is formatted into the SQL passed to ${sink}() (source not proven: advisory)`, 'Use parameterized placeholders ($1 / ?) and pass the parameter as a separate argument.', 'ADVISORY');
        }
      }
    }
    if (isPkg(recv, imp, 'os/exec', 'exec') && EXEC_FNS.has(fn)) {
      const ci = fn === 'CommandContext' ? 1 : 0;
      if (args[ci]) {
        const [ca, cb] = trimRange(tokens, args[ci][0], args[ci][1]);
        const cTaint = exprTaintSource(tokens, ca, cb, pairs, ctx.scope, imp);
        if (cTaint || (!isPureStr(tokens, ca, cb) && hasDynamicConcat(tokens, ca, cb, pairs, imp))) {
          emitFinding(ctx, findings, 'security:go-exec-command', tokens[i + 2].line, cTaint || 'dynamic-command', sink, `Dynamic or untrusted binary reaches ${sink}()`, 'Pass a constant executable name and separate arguments.');
        } else if (isPureStr(tokens, ca, cb) && SHELL_BINS.has(tokens[ca].value)) {
          for (let a = ci + 1; a + 1 < args.length; a += 1) {
            const [fa, fb] = trimRange(tokens, args[a][0], args[a][1]);
            if (!isPureStr(tokens, fa, fb) || !SHELL_FLAGS.has(tokens[fa].value)) continue;
            const [pa, pb] = trimRange(tokens, args[a + 1][0], args[a + 1][1]);
            const pTaint = exprTaintSource(tokens, pa, pb, pairs, ctx.scope, imp);
            if (pTaint || (!isPureStr(tokens, pa, pb) && hasDynamicConcat(tokens, pa, pb, pairs, imp))) {
              emitFinding(ctx, findings, 'security:go-exec-command', tokens[i + 2].line, pTaint || 'shell-concat', sink, `Shell ${sink}("${tokens[ca].value}", "${tokens[fa].value}", ...) receives tainted or concatenated payload`, 'Invoke the constant binary directly without a shell wrapper.');
            }
          }
        }
      }
    }
    const isServe = isPkg(recv, imp, 'net/http', 'http') && fn === 'ServeFile';
    if (isServe || (isPkg(recv, imp, 'os', 'os') && FILE_FNS.has(fn)) || (isPkg(recv, imp, 'io/ioutil', 'ioutil') && fn === 'ReadFile')) {
      const pa = args[isServe ? 2 : 0];
      if (pa) {
        const src = exprTaintSource(tokens, pa[0], pa[1], pairs, ctx.scope, imp);
        if (src && !hasGuardBefore(tokens, ctx.fnStart, i, imp)) {
          emitFinding(ctx, findings, 'security:go-path-traversal', tokens[i + 2].line, src, sink, `Untrusted path (${src}) reaches ${sink}() without strings.HasPrefix or filepath.Rel containment`, 'Clean with filepath.Clean() and enforce strings.HasPrefix(clean, baseDir).');
        }
      }
    }
    if (!ctx.isTestFile) {
      if ((isPkg(recv, imp, 'crypto/des', 'des') && (fn === 'NewCipher' || fn === 'NewTripleDESCipher')) || (isPkg(recv, imp, 'crypto/rc4', 'rc4') && fn === 'NewCipher')) {
        const p = pkgOf(recv, imp);
        ctx.reportedWeakPkgs.add(p.startsWith('crypto/') ? p : `crypto/${recv}`);
        emitFinding(ctx, findings, 'security:go-weak-crypto', tokens[i + 2].line, p, sink, `Broken cipher ${sink}() used in non-test Go code`, 'Use crypto/aes (AES-GCM) or chacha20poly1305.');
      } else if ((isPkg(recv, imp, 'crypto/md5', 'md5') || isPkg(recv, imp, 'crypto/sha1', 'sha1')) && (fn === 'New' || fn === 'Sum')) {
        if (ctx.fnSensitive || lhsSens || rangeSensitive(tokens, i + 4, close)) {
          emitFinding(ctx, findings, 'security:go-weak-crypto', tokens[i + 2].line, pkgOf(recv, imp), sink, `Weak hash ${sink}() used in sensitive password/token/auth/signing context`, 'Use crypto/sha256, crypto/hmac, or bcrypt/argon2.');
          for (const tgt of lhsTargets) { const wh = ctx.scope.weakHashes.get(tgt); if (wh) wh.reported = true; }
        }
      } else if (fn === 'Write' && ctx.scope.weakHashes.has(recv)) {
        const wh = ctx.scope.weakHashes.get(recv);
        if (!wh.reported && rangeSensitive(tokens, i + 4, close)) {
          wh.reported = true;
          emitFinding(ctx, findings, 'security:go-weak-crypto', wh.line, `crypto/${wh.algo}`, `${wh.algo}.New`, `Weak hash ${wh.algo}.New() fed sensitive data via ${recv}.Write()`, 'Use crypto/sha256 or bcrypt/argon2 for sensitive material.');
        }
      }
    }
  }
}

function analyzeBlock(tokens, start, end, pairs, imp, ctx, findings) {
  ctx.work.blocks += 1;
  const entry = ctx.mayRun ? snapshot(ctx.scope) : null; const deep = ctx.depth >= MAX_DEPTH;
  for (const [sStart, sEnd, header] of splitStatements(tokens, start, end, pairs)) {
    if (isCaseLabel(tokens, sStart, sEnd)) enterCase(ctx.scope, entry);
    for (const n of varNames(tokens, sStart, sEnd)) declareName(ctx.scope, n);
    const assign = findAssign(tokens, sStart, sEnd, pairs);
    let lhsSens = ctx.lhsSens;
    let lhsTargets = [];
    if (assign) {
      lhsSens = lhsSens || rangeSensitive(tokens, sStart, assign.idx);
      const lhsParts = splitTopLevel(tokens, sStart, assign.idx, pairs, ',');
      const rhsStart = assign.idx + 1;
      const rhsParts = lhsParts.length > 1 ? splitTopLevel(tokens, rhsStart, sEnd, pairs, ',') : [[rhsStart, sEnd]];
      if (lhsParts.every(([a, b]) => { const [ta, tb] = trimRange(tokens, a, b); return tb - ta === 1 && tokens[ta].type === 'ident'; })) {
        lhsTargets = lhsParts.map(([a, b]) => tokens[trimRange(tokens, a, b)[0]].value);
        const first = lhsTargets.length > 1 && rhsParts.length === lhsTargets.length ? rhsParts.map(([a, b]) => [false, true].map((p) => exprTaintSource(tokens, a, b, pairs, ctx.scope, imp, p))) : []; // `q, s = "d", q` reads q before it is replaced
        for (let k = 0; k < lhsTargets.length; k += 1) {
          const name = lhsTargets[k];
          if (name === '_') continue;
          if (assign.op === ':=') declareName(ctx.scope, name);
          const [ra, rb] = rhsParts.length === lhsTargets.length ? rhsParts[k] : [rhsStart, sEnd];
          const [tra, trb] = trimRange(tokens, ra, rb);
          const src = exprTaintSource(tokens, tra, trb, pairs, ctx.scope, imp) || (first[k] && first[k][0]);
          if (src) ctx.scope.tainted.set(name, src);
          else if (assign.op !== '+=') ctx.scope.tainted.delete(name);
          const pSrc = exprTaintSource(tokens, tra, trb, pairs, ctx.scope, imp, true) || (first[k] && first[k][1]);
          const pPrev = pSrc && ctx.scope.ptainted.get(pSrc);
          if (pSrc && !src) ctx.scope.ptainted.set(name, { param: pPrev ? pPrev.param : pSrc, built: Boolean(pPrev && pPrev.built) || hasDynamicConcat(tokens, tra, trb, pairs, imp) });
          else if (assign.op !== '+=') ctx.scope.ptainted.delete(name);
          if (trb - tra === 1 && (tokens[tra].value === 'true' || tokens[tra].value === 'false')) ctx.scope.bools.set(name, tokens[tra].value === 'true');
          else ctx.scope.bools.delete(name);
          if (trb - tra >= 4 && tokens[tra].type === 'ident' && tokens[tra + 1].value === '.' && tokens[tra + 2].value === 'New' && tokens[tra + 3].value === '(') {
            if (isPkg(tokens[tra].value, imp, 'crypto/md5', 'md5') || isPkg(tokens[tra].value, imp, 'crypto/sha1', 'sha1')) {
              ctx.scope.weakHashes.set(name, { algo: pkgOf(tokens[tra].value, imp).endsWith('sha1') ? 'sha1' : 'md5', line: tokens[tra].line, reported: false });
            }
          }
        }
      } else if (!ctx.isTestFile) {
        const [la, lb] = trimRange(tokens, sStart, assign.idx);
        const [ra, rb] = trimRange(tokens, rhsStart, sEnd);
        if (lb - la >= 3 && tokens[lb - 2].value === '.' && tokens[lb - 1].value === 'InsecureSkipVerify'
          && rb - ra === 1 && (tokens[ra].value === 'true' || ctx.scope.bools.get(tokens[ra].value) === true)) {
          emitFinding(ctx, findings, 'tls-security:go-tls-insecure-skip-verify', tokens[lb - 1].line, 'tls.Config', 'InsecureSkipVerify',
            'TLS certificate verification disabled via InsecureSkipVerify = true', 'Remove InsecureSkipVerify = true and configure trusted RootCAs.');
        }
      }
    }
    const kw = tokens[sStart].type === 'ident' && BLOCK_KW.has(tokens[sStart].value);
    const bodies = nestedBodies(tokens, sStart, sEnd, pairs, header);
    if (deep && (kw || bodies.length)) { ctx.unchecked.push({ line: tokens[sStart].line, reason: `blocks nested deeper than ${MAX_DEPTH} were read without their own scope` }); scanStatement(tokens, sStart, sEnd, pairs, imp, ctx, findings, lhsSens, lhsTargets, false, []); continue; }
    const sens = ctx.lhsSens; ctx.lhsSens = lhsSens; // a literal inside `tokenHash := ...` is still that value
    for (const [o, c, names, init] of bodies) {
      const src = init && exprTaintSource(tokens, init[0], init[1], pairs, ctx.scope, imp); // `if q := r.FormValue("x"); ok {`
      walkNested(ctx, names, true, () => { for (const n of src ? names : []) ctx.scope.tainted.set(n, src); analyzeBlock(tokens, o + 1, c, pairs, imp, ctx, findings); });
    }
    ctx.lhsSens = sens;
    scanStatement(tokens, sStart, sEnd, pairs, imp, ctx, findings, lhsSens, lhsTargets, kw, bodies);
    for (let i = sStart; kw && i < sEnd; i += 1) {
      if (tokens[i].value === '{' && pairs[i] > i && pairs[i] < sEnd) { const o = i; walkNested(ctx, [], false, () => analyzeBlock(tokens, o + 1, pairs[o], pairs, imp, ctx, findings)); i = pairs[o]; }
    }
  }
}

const makeCtx = (filePath, fnStart, fnSensitive, extra) => ({ filePath, isTestFile: isTestPath(String(filePath || 'main.go')), fnStart, fnSensitive, reportedWeakPkgs: new Set(), seen: new Set(), work: { blocks: 0 }, unchecked: [], depth: 0, mayRun: false, lhsSens: false, scope: { tainted: new Map(), ptainted: new Map(), bools: new Map(), weakHashes: new Map(), ip: null }, ...extra });
const HELPERS = { sinkNames: new Set([...SQL_METHODS, ...EXEC_FNS, ...FILE_FNS, 'ServeFile']), splitTopLevel, trimRange, isPureStr, exprTaintSource, analyzeBlock, isSensitiveName, tokenizeGo, buildPairMap, parseGoImports, mkCtx: (fnStart, sens) => makeCtx('package.go', fnStart, sens) };

function analyzeGoSource(source, filePath = 'main.go', _opts = {}) {
  const t0 = Date.now();
  if (typeof source !== 'string' || source.trim().length === 0) {
    return { ok: true, status: 'NOT CHECKED', reason: 'Empty Go source', file: filePath, findings: [], stats: { tokens: 0, functions: 0, parseMs: 0 } };
  }
  const tokens = _opts.tokens || tokenizeGo(source); // analyzeGoDirectory tokenizes each file once and passes it here
  const parseMs = Date.now() - t0;
  const pairs = buildPairMap(tokens);
  const imp = parseGoImports(tokens, pairs);
  const isTestFile = isTestPath(String(filePath || 'main.go'));
  const findings = [];
  const reportedWeakPkgs = new Set(); const seen = new Set();
  const work = { blocks: 0 };; const unchecked = []; // blocks: statement lists walked, each body once, so linear in the source
  const ip = _opts.ip || buildInterproc(tokens, pairs, imp, { ...HELPERS, mkCtx: (fnStart, sens) => makeCtx(filePath, fnStart, sens) }, _opts.foreign);
  const mkCtx = (fnStart, fnSensitive, params = []) => { const c = makeCtx(filePath, fnStart, fnSensitive, { reportedWeakPkgs, seen, work, unchecked }); c.scope.ip = ip; c.scope.shadow = shadow; c.scope.noProofs = isTestFile; for (const n of params) c.scope.ptainted.set(n, { built: false, param: n }); return c; };
  const shadow = shadowedNames(tokens, pairs, ip);
  const pkgCtx = mkCtx(0, false); let fnCount = 0;
  for (let i = 0; i < tokens.length;) {
    if (tokens[i].type === 'ident' && tokens[i].value === 'func') {
      let j = i + 1;
      if (j < tokens.length && tokens[j].value === '(' && pairs[j] > j) j = pairs[j] + 1;
      const paramOpen = j;
      const fnName = j < tokens.length && tokens[j].type === 'ident' ? tokens[j].value : '';
      while (j < tokens.length && tokens[j].value !== '{' && tokens[j].type !== 'newline' && tokens[j].value !== ';') { if (tokens[j].value === '(' && pairs[j] > j) j = pairs[j]; j += 1; }
      if (j < tokens.length && tokens[j].value === '{' && pairs[j] > j) { fnCount += 1; const fc = mkCtx(j + 1, isSensitiveName(fnName), goStringParams(tokens, pairs, fnName ? paramOpen + 1 : paramOpen)); seedCallbackParams(ip, fnName, fc.scope); analyzeBlock(tokens, j + 1, pairs[j], pairs, imp, fc, findings); i = pairs[j] + 1; continue; }
    }
    let stmtEnd = i;
    while (stmtEnd < tokens.length) {
      const tk = tokens[stmtEnd];
      if ((tk.value === '(' || tk.value === '[' || tk.value === '{') && pairs[stmtEnd] > stmtEnd) { stmtEnd = pairs[stmtEnd] + 1; continue; }
      stmtEnd += 1;
      if (tk.type === 'newline' || tk.value === ';') break;
    }
    analyzeBlock(tokens, i, stmtEnd, pairs, imp, pkgCtx, findings);
    i = stmtEnd;
  }
  if (!isTestFile) {
    for (const broken of ['crypto/des', 'crypto/rc4']) {
      if (imp.paths.has(broken) && !reportedWeakPkgs.has(broken)) {
        emitFinding(pkgCtx, findings, 'security:go-weak-crypto', imp.paths.get(broken), broken, `import "${broken}"`, `Direct import of broken cryptographic package "${broken}"`, 'Replace crypto/des and crypto/rc4 with crypto/aes (AES-GCM) or chacha20poly1305.');
      }
    }
  }
  const notChecked = uncheckedLines(unchecked);
  return { ok: findings.length === 0 && notChecked.length === 0, status: findings.length > 0 ? 'BLOCKED' : notChecked.length > 0 ? 'NOT CHECKED' : 'PASSED', ...(notChecked.length > 0 ? { reason: notChecked.join('; ') } : {}), file: filePath, findings, notChecked, stats: { tokens: tokens.length, functions: fnCount, parseMs, blocks: work.blocks }, interprocedural: { summarised: ip.fns.size, proven: ip.clean.size, analyses: ip.analyses, notChecked: unchecked, notes: ip.notes } };
}

function analyzeGoDirectory(targetDir, opts = {}) {
  const maxFileBytes = typeof opts.maxFileBytes === 'number' ? opts.maxFileBytes : 2 * 1024 * 1024;
  const emptyRes = (reason) => ({ status: 'NOT CHECKED', reason, targetDir, filesScanned: 0, findings: [], files: [], skippedFiles: [] });
  let rootEntries;
  try { rootEntries = fs.readdirSync(targetDir, { withFileTypes: true }); }
  catch (err) { return emptyRes(`Unable to read directory: ${err.code || err.message}`); }

  const goFiles = [];
  const walk = (dir, entries) => {
    for (const e of entries) {
      if (e.isDirectory()) {
        if (isExcludedDir(e.name)) continue;
        const sub = path.join(dir, e.name);
        try { walk(sub, fs.readdirSync(sub, { withFileTypes: true })); } catch { /* error-ok: unreadable subdir */ }
      } else if (e.isFile() && e.name.endsWith('.go')) goFiles.push(path.join(dir, e.name));
    }
  };
  walk(targetDir, rootEntries);
  goFiles.sort();
  if (goFiles.length === 0) return emptyRes('No .go files found in target directory');

  const findings = [];
  const files = []; const notChecked = [];
  const skippedFiles = []; const texts = [];
  for (const absPath of goFiles) {
    const rel = path.relative(targetDir, absPath).split(path.sep).join('/');
    try {
      if (fs.statSync(absPath).size > maxFileBytes) { skippedFiles.push({ file: rel, reason: 'exceeds maxFileBytes' }); continue; }
      { const buf = fs.readFileSync(absPath, 'utf8'); texts.push({ rel, buf, tokens: tokenizeGo(buf) }); }
    } catch (err) { skippedFiles.push({ file: rel, reason: err.code || err.message }); }
  }
  const pkgIps = packageSummaries(texts, HELPERS);
  for (const { rel, buf, tokens } of texts) {
    const res = analyzeGoSource(buf, rel, { ...opts, tokens, ...pkgIps.get(path.posix.dirname(rel)) });
    for (const reason of res.notChecked || []) notChecked.push({ file: rel, reason });
    files.push(res);
    findings.push(...res.findings);
  }
  const clear = findings.length > 0 ? 'BLOCKED' : (notChecked.length > 0 ? 'NOT CHECKED' : 'PASSED');
  return { status: files.length === 0 ? 'NOT CHECKED' : clear, ...(clear === 'NOT CHECKED' ? { reason: `${notChecked.length} place(s) not checked, first: ${notChecked[0].file} ${notChecked[0].reason}` } : {}), targetDir, filesScanned: files.length, findings, files, skippedFiles, notChecked };
}

module.exports = { tokenizeGo, analyzeGoSource, analyzeGoDirectory };

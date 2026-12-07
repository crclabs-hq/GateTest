'use strict';

/**
 * Deterministic Offline Rust Security AST/CFG Prover (`rust-ast-prover.js`).
 * 5 provers (CWE-78/89/295/22 BLOCKED, CWE-119 ADVISORY) backed by `rust-ast-lexer.js`.
 */

const fs = require('node:fs');
const path = require('node:path');
const { isExcludedDirAt } = require('./walk-excludes');
const { tokenizeRust, findMatchingDelim, skipTurbofish, splitTopLevelArgs, stripRefWrapper } = require('./rust-ast-lexer');

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const DEFAULT_MAX_BYTES = 1024 * 1024;
const DEFAULT_MAX_FILES = 5000;
const DEFAULT_MAX_DEPTH = 25;
const mkRule = (id, title, cwe, owasp, severity, standing) => Object.freeze({ id, title, cwe, owasp, severity, standing });
const RUST_PROVER_RULES = Object.freeze({
  'rust-command-injection': mkRule('rust-command-injection', 'Rust shell command injection via Command::new', 'CWE-78', 'A03:2021', 'critical', 'BLOCKED'),
  'rust-sql-injection': mkRule('rust-sql-injection', 'Rust SQL injection via format! into query/execute sink', 'CWE-89', 'A03:2021', 'critical', 'BLOCKED'),
  'rust-tls-danger-accept-invalid': mkRule('rust-tls-danger-accept-invalid', 'Rust TLS certificate or hostname validation disabled', 'CWE-295', 'A07:2021', 'high', 'BLOCKED'),
  'rust-path-traversal': mkRule('rust-path-traversal', 'Rust unvalidated filesystem path without canonicalize + starts_with guard', 'CWE-22', 'A01:2021', 'high', 'BLOCKED'),
  'rust-unsafe-missing-safety-comment': mkRule('rust-unsafe-missing-safety-comment', 'Rust unsafe block with hazardous operation missing adjacent // SAFETY: comment', 'CWE-119', 'A06:2021', 'medium', 'ADVISORY'),
});

const SHELL_BINARIES = new Set(['sh', 'bash', 'zsh', 'cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh']);
const SHELL_FLAGS = new Set(['-c', '/c', '-command', '-lc', '-ec']);
const SQL_SINKS = new Set(['query', 'query_as', 'execute', 'fetch_one', 'fetch_all', 'batch_execute']);
const FS_PATH_FUNCS = new Set(['read', 'read_to_string', 'read_dir', 'read_link', 'write']);
const FILE_PATH_FUNCS = new Set(['open', 'create']);
const TLS_DANGER_METHODS = new Set(['danger_accept_invalid_certs', 'danger_accept_invalid_hostnames']);
const UNSAFE_HAZARD_OPS = new Set(['transmute', 'transmute_copy', 'from_raw_parts', 'from_raw_parts_mut', 'get_unchecked', 'get_unchecked_mut']);
const EXPR_PREFIX_KEYWORDS = new Set(['return', 'let', 'if', 'else', 'while', 'match', 'in', 'as', 'unsafe', 'move', 'ref', 'mut']);
const SQL_KEYWORD_RE = /\b(?:SELECT|INSERT|UPDATE|DELETE)\b/i;
const SAFETY_COMMENT_RE = /\bSAFETY\s*:/i;

// Every rule and `unsafeBlocks` count requires at least one of these identifiers
// in source (including raw `r#ident`). Absent => 0 findings and 0 unsafe blocks.
const PROVER_CANDIDATE_RE = /Command|query|execute|fetch_one|fetch_all|danger_accept_invalid_|unsafe|\b(?:fs|File|Path|PathBuf)\b/;

const TWO_PUNCT = new Set(['::', '->', '=>', '..', '==', '!=', '<=', '>=', '&&', '||', '<<', '>>', '+=', '-=', '*=', '/=', '%='].map((p) => (p.charCodeAt(0) << 8) | p.charCodeAt(1)));
const CHAR_CLASS = new Uint8Array(128); // 1=identStart, 2=identPart, 8=whitespace
for (let c = 65; c <= 90; c += 1) CHAR_CLASS[c] = CHAR_CLASS[c + 32] = 3;
for (let c = 48; c <= 57; c += 1) CHAR_CLASS[c] = 2;
CHAR_CLASS[95] = 3; CHAR_CLASS[32] = CHAR_CLASS[9] = CHAR_CLASS[13] = CHAR_CLASS[10] = 8;
const isIdentStartCode = (c) => (c < 128 ? (CHAR_CLASS[c] & 1) !== 0 : true);
const isIdentPartCode = (c) => (c < 128 ? (CHAR_CLASS[c] & 2) !== 0 : true);

/** Zero-allocation `charCodeAt` Rust token & comment counter (matches `tokenizeRust`). */
function countRustTokensFast(src) {
  const len = src.length;
  let tokenCount = 0; let commentCount = 0; let i = 0;
  while (i < len) {
    const c = src.charCodeAt(i);
    if (c < 128 && (CHAR_CLASS[c] & 8) !== 0) { i += 1; continue; }
    if (c === 47 && i + 1 < len) {
      const c1 = src.charCodeAt(i + 1);
      if (c1 === 47) {
        const nl = src.indexOf('\n', i + 2);
        i = nl === -1 ? len : nl; commentCount += 1; continue;
      }
      if (c1 === 42) {
        let depth = 1;
        for (i += 2; i < len && depth > 0; ) {
          const ch = src.charCodeAt(i);
          if (ch === 47 && i + 1 < len && src.charCodeAt(i + 1) === 42) { depth += 1; i += 2; }
          else if (ch === 42 && i + 1 < len && src.charCodeAt(i + 1) === 47) { depth -= 1; i += 2; }
          else i += 1;
        }
        commentCount += 1; continue;
      }
    }
    if (c === 114 || c === 98 || c === 99) {
      let pos = c === 114 ? i + 1 : (i + 1 < len && src.charCodeAt(i + 1) === 114 ? i + 2 : -1);
      if (pos !== -1) {
        let hashes = 0;
        while (pos < len && src.charCodeAt(pos) === 35) { hashes += 1; pos += 1; }
        if (pos < len && src.charCodeAt(pos) === 34) {
          for (i = pos + 1; i < len; ) {
            const q = src.indexOf('"', i);
            if (q === -1) { i = len; break; }
            let m = 0;
            while (m < hashes && q + 1 + m < len && src.charCodeAt(q + 1 + m) === 35) m += 1;
            if (m === hashes) { i = q + 1 + hashes; break; }
            i = q + 1 + m;
          }
          tokenCount += 1; continue;
        }
      }
    }
    if (c === 34 || ((c === 98 || c === 99) && i + 1 < len && src.charCodeAt(i + 1) === 34)) {
      for (i += c === 34 ? 1 : 2; i < len; ) {
        const ch = src.charCodeAt(i);
        if (ch === 34) { i += 1; break; }
        i += (ch === 92 && i + 1 < len) ? 2 : 1;
      }
      tokenCount += 1; continue;
    }
    if (c === 98 && i + 1 < len && src.charCodeAt(i + 1) === 39) {
      let end = i + (i + 2 < len && src.charCodeAt(i + 2) === 92 ? 4 : 3);
      for (const lim = Math.min(len, i + 12); end < lim && src.charCodeAt(end) !== 39 && src.charCodeAt(end) !== 10; ) end += 1;
      if (end < len && src.charCodeAt(end) === 39) { tokenCount += 1; i = end + 1; continue; }
    }
    if (c === 39) {
      if (i + 1 < len && src.charCodeAt(i + 1) === 92) {
        let end = i + 3;
        for (const lim = Math.min(len, i + 16); end < lim && src.charCodeAt(end) !== 39 && src.charCodeAt(end) !== 10; ) end += 1;
        if (end < len && src.charCodeAt(end) === 39) { tokenCount += 1; i = end + 1; continue; }
      } else if (i + 2 < len && src.charCodeAt(i + 1) !== 39 && src.charCodeAt(i + 1) !== 10) {
        const c1 = src.charCodeAt(i + 1);
        const step = (c1 >= 0xD800 && c1 <= 0xDBFF && src.codePointAt(i + 1) > 0xFFFF) ? 2 : 1;
        if (i + 1 + step < len && src.charCodeAt(i + 1 + step) === 39) { tokenCount += 1; i += 2 + step; continue; }
      }
      if (i + 1 < len && isIdentStartCode(src.charCodeAt(i + 1))) { for (i += 2; i < len && isIdentPartCode(src.charCodeAt(i)); ) i += 1; }
      else i += 1;
      tokenCount += 1; continue;
    }
    if (c === 114 && i + 2 < len && src.charCodeAt(i + 1) === 35 && isIdentStartCode(src.charCodeAt(i + 2))) {
      for (i += 3; i < len && isIdentPartCode(src.charCodeAt(i)); ) i += 1;
      tokenCount += 1; continue;
    }
    if (isIdentStartCode(c)) {
      for (i += 1; i < len && isIdentPartCode(src.charCodeAt(i)); ) i += 1;
      tokenCount += 1; continue;
    }
    if (c >= 48 && c <= 57) {
      for (i += 1; i < len; ) {
        const nc = src.charCodeAt(i);
        if (isIdentPartCode(nc) || (nc === 46 && i + 1 < len && src.charCodeAt(i + 1) >= 48 && src.charCodeAt(i + 1) <= 57)) i += 1;
        else break;
      }
      tokenCount += 1; continue;
    }
    let step = 1;
    if (c !== 123 && c !== 125 && c !== 40 && c !== 41 && i + 1 < len) {
      const c1 = src.charCodeAt(i + 1);
      const c2 = i + 2 < len ? src.charCodeAt(i + 2) : -1;
      if (c2 === 61 && ((c === 46 && c1 === 46) || (c === 60 && c1 === 60) || (c === 62 && c1 === 62))) step = 3;
      else if (c1 < 128 && TWO_PUNCT.has((c << 8) | c1)) step = 2;
    }
    tokenCount += 1; i += step;
  }
  return { tokenCount, commentCount };
}

function hasFormatPlaceholder(str) {
  for (let i = 0; i < str.length; i += 1) {
    if (str.charCodeAt(i) === 123) { if (str.charCodeAt(i + 1) === 123) i += 1; else return true; }
  }
  return false;
}

function inspectFormatMacro(tokens, startIdx, endIdx) {
  for (let i = startIdx; i < endIdx; i += 1) {
    if (tokens[i].type === 'ident' && tokens[i].value === 'format' && tokens[i + 1] && tokens[i + 1].value === '!'
      && tokens[i + 2] && (tokens[i + 2].value === '(' || tokens[i + 2].value === '[')) {
      const ov = tokens[i + 2].value;
      const closeIdx = Math.min(endIdx - 1, findMatchingDelim(tokens, i + 2, ov, ov === '(' ? ')' : ']'));
      const args = splitTopLevelArgs(tokens, i + 3, closeIdx);
      const first = args[0] && args[0][0];
      if (first && first.type === 'string') {
        const interpolated = args.length > 1 || hasFormatPlaceholder(first.value);
        return { interpolated, isSql: interpolated && SQL_KEYWORD_RE.test(first.value) };
      }
      return { interpolated: true, isSql: false };
    }
  }
  return null;
}

const isShellBinary = (str) => SHELL_BINARIES.has(String(str || '').replace(/\\/g, '/').split('/').pop().toLowerCase());
const isShellExecFlag = (argTokens) => {
  const core = stripRefWrapper(argTokens);
  return core.length === 1 && core[0].type === 'string' && SHELL_FLAGS.has(core[0].value.toLowerCase());
};

function buildScopeTree(tokens) {
  const scopes = [{ id: 0, parent: -1, isFn: false, hasCanon: false, hasStartsWith: false }];
  const tokenScope = new Int32Array(tokens.length);
  const stack = [0];
  let pendingFn = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type === 'ident' && t.value === 'fn') pendingFn = true;
    else if (t.value === ';') pendingFn = false;
    if (t.value === '{') {
      scopes.push({ id: scopes.length, parent: stack[stack.length - 1], isFn: pendingFn, hasCanon: false, hasStartsWith: false });
      pendingFn = false; stack.push(scopes.length - 1);
    }
    tokenScope[i] = stack[stack.length - 1];
    if (t.value === '}' && stack.length > 1) stack.pop();
  }
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type !== 'ident' || !tokens[i + 1] || tokens[i + 1].value !== '(') continue;
    const isCanon = t.value === 'canonicalize';
    const isStarts = !isCanon && t.value === 'starts_with' && tokens[i - 1] && tokens[i - 1].value === '.';
    if (!isCanon && !isStarts) continue;
    for (let sid = tokenScope[i]; sid >= 0; sid = scopes[sid].parent) {
      if (isCanon) scopes[sid].hasCanon = true;
      if (isStarts) scopes[sid].hasStartsWith = true;
      if (scopes[sid].isFn) break;
    }
  }
  return { scopes, tokenScope };
}

function hasAdjacentSafetyComment(unsafeLine, commentByEndLine, codeLines) {
  const same = commentByEndLine.get(unsafeLine);
  if (same && same.some((c) => SAFETY_COMMENT_RE.test(c.value))) return true;
  for (let cur = unsafeLine - 1; cur >= 1; ) {
    const list = commentByEndLine.get(cur);
    if (!list) break;
    if (list.some((c) => SAFETY_COMMENT_RE.test(c.value))) return true;
    if (codeLines[cur]) break;
    let minLine = list[0].line;
    for (let k = 1; k < list.length; k += 1) if (list[k].line < minLine) minLine = list[k].line;
    cur = minLine - 1;
  }
  return false;
}

function isUnaryDeref(tokens, i) {
  if (tokens[i].value !== '*') return false;
  const next = tokens[i + 1];
  if (!next || next.value === 'const' || next.value === 'mut'
    || next.value === ';' || next.value === ',' || next.value === ')' || next.value === '}') return false;
  const prev = i > 0 ? tokens[i - 1] : null;
  if (!prev) return true;
  if (prev.type === 'number' || prev.type === 'string' || prev.type === 'char'
    || prev.value === ')' || prev.value === ']' || prev.value === '}') return false;
  return !(prev.type === 'ident' && !EXPR_PREFIX_KEYWORDS.has(prev.value));
}

function scanRustSource(source, filePath = '<memory>') {
  const src = String(source || '');
  if (!PROVER_CANDIDATE_RE.test(src)) {
    const { tokenCount, commentCount } = countRustTokensFast(src);
    return { file: filePath, findings: [], status: 'PASSED', stats: { tokenCount, commentCount, unsafeBlocks: 0 } };
  }

  const { tokens, comments } = tokenizeRust(src);
  const findings = [];
  const seen = new Set();
  const emit = (ruleId, line, message, evidence) => {
    const key = `${ruleId}:${line}`;
    if (seen.has(key)) return;
    seen.add(key);
    const m = RUST_PROVER_RULES[ruleId];
    findings.push({ ruleId: m.id, title: m.title, cwe: m.cwe, owasp: m.owasp, severity: m.severity, standing: m.standing, file: filePath, line, message, evidence });
  };

  // Reusable depth-indexed scope pools avoid per-block Set/Map allocations.
  const sqlTainted = []; const literalVars = []; const shellBuilders = [];
  let curDepth = 0; let activeSql = 0; let activeLit = 0; let activeBuilders = 0;
  let scopeData = null; let commentByEndLine = null; let codeLines = null; let unsafeBlocks = 0;

  const addSet = (st, d, name) => {
    if (!st[d]) st[d] = new Set();
    if (st[d].has(name)) return 0;
    st[d].add(name); return 1;
  };
  const clearSlot = (st, d) => { const n = st[d] ? st[d].size : 0; if (n) st[d].clear(); return n; };
  const inStack = (st, name) => { for (let d = 0; d <= curDepth; d += 1) if (st[d] && st[d].has(name)) return true; return false; };
  const isLiteral = (arg) => {
    const c = stripRefWrapper(arg);
    return c.length === 1 && (c[0].type === 'string' || (activeLit > 0 && c[0].type === 'ident' && inStack(literalVars, c[0].value)));
  };
  const getBuilder = (name) => { for (let d = curDepth; d >= 0; d -= 1) if (shellBuilders[d] && shellBuilders[d].has(name)) return shellBuilders[d].get(name); return null; };
  const hasPathContainmentGuard = (idx) => {
    if (!scopeData) scopeData = buildScopeTree(tokens);
    for (let sid = scopeData.tokenScope[idx]; sid >= 0; sid = scopeData.scopes[sid].parent) {
      if (scopeData.scopes[sid].hasCanon && scopeData.scopes[sid].hasStartsWith) return true;
      if (scopeData.scopes[sid].isFn) return false;
    }
    return false;
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    const d = t.braceDepth;
    if (d < curDepth) {
      for (let k = d + 1; k <= curDepth; k += 1) {
        activeSql -= clearSlot(sqlTainted, k); activeLit -= clearSlot(literalVars, k); activeBuilders -= clearSlot(shellBuilders, k);
      }
    }
    curDepth = d;

    if (t.opensUnsafe) {
      unsafeBlocks += 1;
      const closeBlock = findMatchingDelim(tokens, i, '{', '}');
      let hazard = null;
      for (let k = i + 1; k < closeBlock; k += 1) {
        if (tokens[k].type === 'ident' && UNSAFE_HAZARD_OPS.has(tokens[k].value)) { hazard = tokens[k].value; break; }
        if (isUnaryDeref(tokens, k)) { hazard = 'raw pointer dereference'; break; }
      }
      if (hazard) {
        if (!commentByEndLine) {
          commentByEndLine = new Map();
          for (const c of comments) {
            let arr = commentByEndLine.get(c.endLine);
            if (!arr) { arr = []; commentByEndLine.set(c.endLine, arr); }
            arr.push(c);
          }
          let maxLine = t.unsafeLine;
          for (let k = 0; k < tokens.length; k += 1) if (tokens[k].line > maxLine) maxLine = tokens[k].line;
          codeLines = new Uint8Array(maxLine + 1);
          for (let k = 0; k < tokens.length; k += 1) codeLines[tokens[k].line] = 1;
        }
        if (!hasAdjacentSafetyComment(t.unsafeLine, commentByEndLine, codeLines)) {
          emit('rust-unsafe-missing-safety-comment', t.unsafeLine, `unsafe block using ${hazard} lacks an adjacent // SAFETY: comment`, `unsafe { ... ${hazard} ... }`);
        }
      }
      continue;
    }

    if (t.value === '.') {
      if (tokens[i + 1] && TLS_DANGER_METHODS.has(tokens[i + 1].value) && tokens[i + 2] && tokens[i + 2].value === '(') {
        let s = i + 3; let e = findMatchingDelim(tokens, i + 2, '(', ')');
        while (s < e && (tokens[s].value === '&' || tokens[s].value === '*' || tokens[s].value === 'mut')) s += 1;
        while (e - s >= 2 && tokens[s].value === '(' && tokens[e - 1].value === ')') { s += 1; e -= 1; }
        if (e - s === 1 && tokens[s].value === 'true') emit('rust-tls-danger-accept-invalid', tokens[i + 1].line, `TLS validation disabled via .${tokens[i + 1].value}(true)`, `.${tokens[i + 1].value}(true)`);
      }
      continue;
    }
    if (t.type !== 'ident') continue;

    if (activeBuilders > 0 && tokens[i + 1] && tokens[i + 1].value === '.' && tokens[i + 2] && tokens[i + 2].value === 'arg' && tokens[i + 3] && tokens[i + 3].value === '(') {
      const builder = getBuilder(t.value);
      const callArgs = builder ? splitTopLevelArgs(tokens, i + 4, findMatchingDelim(tokens, i + 3, '(', ')')) : null;
      if (builder && callArgs && callArgs[0]) {
        if (!builder.hasShellFlag && isShellExecFlag(callArgs[0])) builder.hasShellFlag = true;
        else if (builder.hasShellFlag && !isLiteral(callArgs[0])) emit('rust-command-injection', tokens[i + 2].line, 'Non-literal command passed to shell Command builder', `${t.value}.arg(...)`);
      }
    }

    if (t.value === 'let' || t.value === 'const') {
      const vi = (tokens[i + 1] && tokens[i + 1].value === 'mut') ? i + 2 : i + 1;
      if (tokens[vi] && tokens[vi].type === 'ident') {
        let eq = vi + 1;
        while (eq < tokens.length && tokens[eq].value !== '=' && tokens[eq].value !== ';' && tokens[eq].value !== '{') eq += 1;
        if (tokens[eq] && tokens[eq].value === '=') {
          let semi = eq + 1;
          for (let depth = 0; semi < tokens.length && !(tokens[semi].value === ';' && depth === 0); semi += 1) {
            const v = tokens[semi].value;
            if (v === '(' || v === '[' || v === '{') depth += 1;
            else if ((v === ')' || v === ']' || v === '}') && depth > 0) depth -= 1;
          }
          if (semi === eq + 2 && tokens[eq + 1].type === 'string') activeLit += addSet(literalVars, d, tokens[vi].value);
          else if (semi > eq + 1) {
            const fmt = inspectFormatMacro(tokens, eq + 1, semi);
            if (fmt && fmt.isSql) activeSql += addSet(sqlTainted, d, tokens[vi].value);
            for (let ci = eq + 1; ci + 3 < semi; ci += 1) {
              if (tokens[ci].value === 'Command' && tokens[ci + 1].value === '::' && tokens[ci + 2].value === 'new' && tokens[ci + 3].value === '(') {
                const na = splitTopLevelArgs(tokens, ci + 4, findMatchingDelim(tokens, ci + 3, '(', ')'));
                if (na[0] && na[0][0] && na[0][0].type === 'string' && isShellBinary(na[0][0].value)) {
                  if (!shellBuilders[d]) shellBuilders[d] = new Map();
                  if (!shellBuilders[d].has(tokens[vi].value)) activeBuilders += 1;
                  shellBuilders[d].set(tokens[vi].value, { hasShellFlag: false });
                }
                break;
              }
            }
          }
        }
      }
      continue;
    }

    if (t.value === 'Command' && tokens[i + 1] && tokens[i + 1].value === '::' && tokens[i + 2] && tokens[i + 2].value === 'new' && tokens[i + 3] && tokens[i + 3].value === '(') {
      const closeNew = findMatchingDelim(tokens, i + 3, '(', ')');
      const newArgs = splitTopLevelArgs(tokens, i + 4, closeNew);
      if (newArgs[0] && newArgs[0][0] && newArgs[0][0].type === 'string' && isShellBinary(newArgs[0][0].value)) {
        let sawFlag = false;
        for (let cur = closeNew + 1; cur < tokens.length && tokens[cur].value === '.'; ) {
          const method = tokens[cur + 1];
          const openCall = method && method.type === 'ident' ? skipTurbofish(tokens, cur + 2) : -1;
          if (openCall < 0 || !tokens[openCall] || tokens[openCall].value !== '(') break;
          const closeCall = findMatchingDelim(tokens, openCall, '(', ')');
          const callArgs = splitTopLevelArgs(tokens, openCall + 1, closeCall);
          if (method.value === 'arg' && callArgs[0]) {
            if (!sawFlag && isShellExecFlag(callArgs[0])) sawFlag = true;
            else if (sawFlag && !isLiteral(callArgs[0])) emit('rust-command-injection', method.line, 'Non-literal command passed to shell interpreter via Command::new', `Command::new("${newArgs[0][0].value}")...arg(...)`);
          } else if (method.value === 'args' && callArgs[0]) {
            const io = callArgs[0].findIndex((at) => at.value === '[');
            if (io !== -1) {
              const elems = splitTopLevelArgs(callArgs[0], io + 1, findMatchingDelim(callArgs[0], io, '[', ']'));
              if (elems.length >= 2 && isShellExecFlag(elems[0]) && !isLiteral(elems[1])) emit('rust-command-injection', method.line, 'Non-literal command passed to shell interpreter via Command::args', `Command::new("${newArgs[0][0].value}").args([...])`);
            }
          }
          cur = closeCall + 1;
        }
      }
      continue;
    }

    if (SQL_SINKS.has(t.value)) {
      const openCall = skipTurbofish(tokens, i + 1);
      if (tokens[openCall] && tokens[openCall].value === '(') {
        const closeCall = findMatchingDelim(tokens, openCall, '(', ')');
        const fmt = inspectFormatMacro(tokens, openCall + 1, closeCall);
        if (fmt && fmt.isSql) emit('rust-sql-injection', t.line, `Interpolated SQL format! passed into ${t.value}()`, `${t.value}(format!(...))`);
        else if (activeSql > 0) {
          for (let k = openCall + 1; k < closeCall; k += 1) {
            if (tokens[k].type === 'ident' && inStack(sqlTainted, tokens[k].value)) {
              emit('rust-sql-injection', t.line, `Tainted SQL variable '${tokens[k].value}' passed into ${t.value}()`, `${t.value}(${tokens[k].value})`); break;
            }
          }
        }
      }
      continue;
    }

    if ((t.value === 'fs' || t.value === 'File') && tokens[i + 1] && tokens[i + 1].value === '::'
      && tokens[i + 2] && tokens[i + 3] && tokens[i + 3].value === '('
      && (t.value === 'fs' ? FS_PATH_FUNCS : FILE_PATH_FUNCS).has(tokens[i + 2].value)) {
      const ca = splitTopLevelArgs(tokens, i + 4, findMatchingDelim(tokens, i + 3, '(', ')'));
      if (ca[0] && ca[0].length > 0 && !isLiteral(ca[0]) && !hasPathContainmentGuard(i)) {
        emit('rust-path-traversal', t.line, `Dynamic path in ${t.value}::${tokens[i + 2].value}() without canonicalize + starts_with check`, `${t.value}::${tokens[i + 2].value}(...)`);
      }
      continue;
    }
    if ((t.value === 'Path' || t.value === 'PathBuf') && tokens[i + 1] && tokens[i + 1].value === '::' && tokens[i + 2] && tokens[i + 3] && tokens[i + 3].value === '(') {
      const cn = findMatchingDelim(tokens, i + 3, '(', ')');
      if (tokens[cn + 1] && tokens[cn + 1].value === '.' && tokens[cn + 2] && tokens[cn + 2].value === 'join' && tokens[cn + 3] && tokens[cn + 3].value === '(') {
        const ja = splitTopLevelArgs(tokens, cn + 4, findMatchingDelim(tokens, cn + 3, '(', ')'));
        if (ja[0] && ja[0].length > 0 && !isLiteral(ja[0]) && !hasPathContainmentGuard(i)) {
          emit('rust-path-traversal', tokens[cn + 2].line, 'Dynamic Path::new(...).join(...) without canonicalize + starts_with check', `${t.value}::${tokens[i + 2].value}(...).join(...)`);
        }
      }
    }
  }

  findings.sort((a, b) => (a.line - b.line) || a.ruleId.localeCompare(b.ruleId));
  const status = findings.some((f) => f.standing === 'BLOCKED') ? 'BLOCKED' : findings.some((f) => f.standing === 'ADVISORY') ? 'ADVISORY' : 'PASSED';
  return { file: filePath, findings, status, stats: { tokenCount: tokens.length, commentCount: comments.length, unsafeBlocks } };
}

function readRustFileAtomic(absPath, rel, maxBytes, rootReal) {
  try {
    const parentReal = fs.realpathSync(path.dirname(absPath));
    const prefix = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
    if (parentReal !== rootReal && !parentReal.startsWith(prefix)) return { ok: false, notChecked: { path: rel, reason: 'path escapes root directory' } };
  } catch (err) { return { ok: false, notChecked: { path: rel, reason: `parent resolution failed: ${err.code || err.message}` } }; }
  let fd;
  try { fd = fs.openSync(absPath, fs.constants.O_RDONLY | O_NOFOLLOW); } catch (err) {
    const code = (err && err.code) || 'ERR_OPEN';
    return { ok: false, notChecked: { path: rel, reason: code === 'ELOOP' ? 'symlink rejected (O_NOFOLLOW)' : `open failed: ${code}` } };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { ok: false, notChecked: { path: rel, reason: 'not a regular file' } };
    if (stat.size > maxBytes) return { ok: false, notChecked: { path: rel, reason: `exceeds ${maxBytes} byte cap (${stat.size} bytes)` } };
    return { ok: true, content: fs.readFileSync(fd, 'utf8') };
  } catch (err) { return { ok: false, notChecked: { path: rel, reason: `read failed: ${err.code || err.message}` } }; }
  finally { try { fs.closeSync(fd); } catch (closeErr) { void closeErr; } }
}

function scanRustDirectory(rootDir, opts = {}) {
  const maxBytes = typeof opts.maxBytes === 'number' ? opts.maxBytes : DEFAULT_MAX_BYTES;
  const maxFiles = typeof opts.maxFiles === 'number' ? opts.maxFiles : DEFAULT_MAX_FILES;
  const maxDepth = typeof opts.maxDepth === 'number' ? opts.maxDepth : DEFAULT_MAX_DEPTH;
  const rootReal = fs.realpathSync(rootDir);
  const findings = []; const notChecked = []; let filesScanned = 0; let skippedDirs = 0;
  const walk = (dir, ancestors, depth) => {
    if (depth > maxDepth || filesScanned >= maxFiles) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (err) {
      notChecked.push({ path: ancestors.join('/') || '.', reason: `readdir failed: ${err.code || err.message}` }); return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (filesScanned >= maxFiles) break;
      const full = path.join(dir, entry.name); const rel = [...ancestors, entry.name].join('/');
      if (entry.isSymbolicLink()) {
        const res = entry.name.endsWith('.rs') ? readRustFileAtomic(full, rel, maxBytes, rootReal) : { ok: false, notChecked: { path: rel, reason: 'symlink rejected (O_NOFOLLOW)' } };
        if (!res.ok) notChecked.push(res.notChecked); continue;
      }
      if (entry.isDirectory()) {
        if (isExcludedDirAt(ancestors, entry.name)) skippedDirs += 1; else walk(full, [...ancestors, entry.name], depth + 1); continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.rs')) continue;
      const res = readRustFileAtomic(full, rel, maxBytes, rootReal);
      if (!res.ok) { notChecked.push(res.notChecked); continue; }
      filesScanned += 1;
      for (const f of scanRustSource(res.content, rel).findings) findings.push(f);
    }
  };
  walk(rootReal, [], 0);
  findings.sort((a, b) => a.file.localeCompare(b.file) || (a.line - b.line) || a.ruleId.localeCompare(b.ruleId));
  const status = findings.some((f) => f.standing === 'BLOCKED') ? 'BLOCKED' : findings.some((f) => f.standing === 'ADVISORY') ? 'ADVISORY' : (filesScanned === 0 && notChecked.length > 0) ? 'NOT CHECKED' : 'PASSED';
  return { root: rootReal, status, filesScanned, findings, notChecked, skippedDirs };
}

module.exports = { tokenizeRust, scanRustSource, scanRustDirectory, RUST_PROVER_RULES };

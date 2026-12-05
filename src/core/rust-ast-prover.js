'use strict';

/**
 * Deterministic Offline Rust Security AST/CFG Prover (`rust-ast-prover.js`).
 *
 * 5 deterministic Rust security provers backed by `rust-ast-lexer.js`:
 *   1. `rust-command-injection` (CWE-78, BLOCKED)
 *   2. `rust-sql-injection` (CWE-89, BLOCKED)
 *   3. `rust-tls-danger-accept-invalid` (CWE-295, BLOCKED)
 *   4. `rust-path-traversal` (CWE-22, BLOCKED)
 *   5. `rust-unsafe-missing-safety-comment` (CWE-119, ADVISORY)
 */

const fs = require('node:fs');
const path = require('node:path');
const { isExcludedDirAt } = require('./walk-excludes');
const {
  tokenizeRust,
  findMatchingDelim,
  skipTurbofish,
  splitTopLevelArgs,
  stripRefWrapper,
} = require('./rust-ast-lexer');

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const DEFAULT_MAX_BYTES = 1024 * 1024;
const DEFAULT_MAX_FILES = 5000;
const DEFAULT_MAX_DEPTH = 25;

const mkRule = (id, title, cwe, owasp, severity, standing) => Object.freeze({
  id, title, cwe, owasp, severity, standing,
});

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
const UNSAFE_HAZARD_OPS = new Set([
  'transmute', 'transmute_copy', 'from_raw_parts', 'from_raw_parts_mut',
  'get_unchecked', 'get_unchecked_mut',
]);
const EXPR_PREFIX_KEYWORDS = new Set(['return', 'let', 'if', 'else', 'while', 'match', 'in', 'as', 'unsafe', 'move', 'ref', 'mut']);
const SQL_KEYWORD_RE = /\b(?:SELECT|INSERT|UPDATE|DELETE)\b/i;

function hasFormatPlaceholder(str) {
  for (let i = 0; i < str.length; i += 1) {
    if (str[i] === '{') { if (str[i + 1] === '{') i += 1; else return true; }
  }
  return false;
}

function inspectFormatMacro(tokens, startIdx, endIdx) {
  for (let i = startIdx; i < endIdx; i += 1) {
    if (tokens[i].type === 'ident' && tokens[i].value === 'format'
      && tokens[i + 1] && tokens[i + 1].value === '!'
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

function isShellBinary(str) {
  return SHELL_BINARIES.has(String(str || '').replace(/\\/g, '/').split('/').pop().toLowerCase());
}

function isShellExecFlag(argTokens) {
  const core = stripRefWrapper(argTokens);
  return core.length === 1 && core[0].type === 'string' && SHELL_FLAGS.has(core[0].value.toLowerCase());
}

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
      pendingFn = false;
      stack.push(scopes.length - 1);
    }
    tokenScope[i] = stack[stack.length - 1];
    if (t.value === '}' && stack.length > 1) stack.pop();
  }

  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type !== 'ident' || !tokens[i + 1] || tokens[i + 1].value !== '(') continue;
    const isCanon = t.value === 'canonicalize';
    const isStarts = t.value === 'starts_with' && tokens[i - 1] && tokens[i - 1].value === '.';
    if (!isCanon && !isStarts) continue;
    for (let sid = tokenScope[i]; sid >= 0; sid = scopes[sid].parent) {
      if (isCanon) scopes[sid].hasCanon = true;
      if (isStarts) scopes[sid].hasStartsWith = true;
      if (scopes[sid].isFn) break;
    }
  }

  return { scopes, tokenScope };
}

function hasPathContainmentGuard(idx, scopes, tokenScope) {
  for (let sid = tokenScope[idx]; sid >= 0; sid = scopes[sid].parent) {
    if (scopes[sid].hasCanon && scopes[sid].hasStartsWith) return true;
    if (scopes[sid].isFn) return false;
  }
  return false;
}

function hasAdjacentSafetyComment(unsafeLine, commentByEndLine, codeLines) {
  const same = commentByEndLine.get(unsafeLine);
  if (same && same.some((c) => /\bSAFETY\s*:/i.test(c.value))) return true;
  for (let cur = unsafeLine - 1; cur >= 1; ) {
    const list = commentByEndLine.get(cur);
    if (!list) break;
    if (list.some((c) => /\bSAFETY\s*:/i.test(c.value))) return true;
    if (codeLines.has(cur)) break;
    cur = Math.min(...list.map((c) => c.line)) - 1;
  }
  return false;
}

function isUnaryDeref(tokens, i) {
  if (tokens[i].value !== '*') return false;
  const next = tokens[i + 1];
  if (!next || next.value === 'const' || next.value === 'mut'
    || next.value === ';' || next.value === ',' || next.value === ')' || next.value === '}') {
    return false;
  }
  const prev = i > 0 ? tokens[i - 1] : null;
  if (!prev) return true;
  if (prev.type === 'number' || prev.type === 'string' || prev.type === 'char'
    || prev.value === ')' || prev.value === ']' || prev.value === '}') {
    return false;
  }
  return !(prev.type === 'ident' && !EXPR_PREFIX_KEYWORDS.has(prev.value));
}

function scanRustSource(source, filePath = '<memory>') {
  const { tokens, comments } = tokenizeRust(source);
  const { scopes, tokenScope } = buildScopeTree(tokens);
  const findings = [];
  const seen = new Set();
  const emit = (ruleId, line, message, evidence) => {
    const key = `${ruleId}:${line}`;
    if (seen.has(key)) return;
    seen.add(key);
    const m = RUST_PROVER_RULES[ruleId];
    findings.push({
      ruleId: m.id, title: m.title, cwe: m.cwe, owasp: m.owasp,
      severity: m.severity, standing: m.standing, file: filePath, line, message, evidence,
    });
  };

  const sqlTainted = [new Set()];
  const literalVars = [new Set()];
  const shellBuilders = [new Map()];
  const inStack = (st, name) => st.some((s) => s.has(name));
  const isLiteral = (arg) => {
    const c = stripRefWrapper(arg);
    return c.length === 1 && (c[0].type === 'string' || (c[0].type === 'ident' && inStack(literalVars, c[0].value)));
  };
  const getBuilder = (name) => {
    for (let d = shellBuilders.length - 1; d >= 0; d -= 1) {
      if (shellBuilders[d].has(name)) return shellBuilders[d].get(name);
    }
    return null;
  };

  const commentByEndLine = new Map();
  for (const c of comments) {
    if (!commentByEndLine.has(c.endLine)) commentByEndLine.set(c.endLine, []);
    commentByEndLine.get(c.endLine).push(c);
  }
  const codeLines = new Set(tokens.map((t) => t.line));
  let unsafeBlocks = 0;

  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    while (sqlTainted.length <= t.braceDepth) {
      sqlTainted.push(new Set());
      literalVars.push(new Set());
      shellBuilders.push(new Map());
    }
    while (sqlTainted.length > t.braceDepth + 1) {
      sqlTainted.pop();
      literalVars.pop();
      shellBuilders.pop();
    }

    // Track `let [mut] name [: Type] = expr;` and `const NAME: Type = "lit";`
    if (t.type === 'ident' && (t.value === 'let' || t.value === 'const')) {
      const vi = (tokens[i + 1] && tokens[i + 1].value === 'mut') ? i + 2 : i + 1;
      if (tokens[vi] && tokens[vi].type === 'ident') {
        let eq = vi + 1;
        while (eq < tokens.length && tokens[eq].value !== '=' && tokens[eq].value !== ';' && tokens[eq].value !== '{') eq += 1;
        if (tokens[eq] && tokens[eq].value === '=') {
          let semi = eq + 1;
          let depth = 0;
          while (semi < tokens.length && !(tokens[semi].value === ';' && depth === 0)) {
            const v = tokens[semi].value;
            if (v === '(' || v === '[' || v === '{') depth += 1;
            else if ((v === ')' || v === ']' || v === '}') && depth > 0) depth -= 1;
            semi += 1;
          }
          const rhs = tokens.slice(eq + 1, semi);
          const fmt = inspectFormatMacro(tokens, eq + 1, semi);
          if (fmt && fmt.isSql) sqlTainted[t.braceDepth].add(tokens[vi].value);
          if (rhs.length === 1 && rhs[0].type === 'string') literalVars[t.braceDepth].add(tokens[vi].value);
          const cRel = rhs.findIndex((rt, ri) => rt.value === 'Command'
            && rhs[ri + 1] && rhs[ri + 1].value === '::'
            && rhs[ri + 2] && rhs[ri + 2].value === 'new'
            && rhs[ri + 3] && rhs[ri + 3].value === '(');
          if (cRel !== -1) {
            const cIdx = eq + 1 + cRel;
            const na = splitTopLevelArgs(tokens, cIdx + 4, findMatchingDelim(tokens, cIdx + 3, '(', ')'));
            if (na[0] && na[0][0] && na[0][0].type === 'string' && isShellBinary(na[0][0].value)) {
              shellBuilders[t.braceDepth].set(tokens[vi].value, { hasShellFlag: false });
            }
          }
        }
      }
    }

    // Rule 1: `Command::new("sh"|"bash"|"zsh"|"cmd"|"powershell")` chained with `.arg("-c"|"/C")` + non-literal
    if (t.type === 'ident' && t.value === 'Command'
      && tokens[i + 1] && tokens[i + 1].value === '::'
      && tokens[i + 2] && tokens[i + 2].value === 'new'
      && tokens[i + 3] && tokens[i + 3].value === '(') {
      const closeNew = findMatchingDelim(tokens, i + 3, '(', ')');
      const newArgs = splitTopLevelArgs(tokens, i + 4, closeNew);
      if (newArgs[0] && newArgs[0][0] && newArgs[0][0].type === 'string' && isShellBinary(newArgs[0][0].value)) {
        let cur = closeNew + 1;
        let sawFlag = false;
        while (cur < tokens.length && tokens[cur].value === '.') {
          const method = tokens[cur + 1];
          const openCall = method && method.type === 'ident' ? skipTurbofish(tokens, cur + 2) : -1;
          if (openCall < 0 || !tokens[openCall] || tokens[openCall].value !== '(') break;
          const closeCall = findMatchingDelim(tokens, openCall, '(', ')');
          const callArgs = splitTopLevelArgs(tokens, openCall + 1, closeCall);
          if (method.value === 'arg' && callArgs[0]) {
            if (!sawFlag && isShellExecFlag(callArgs[0])) sawFlag = true;
            else if (sawFlag && !isLiteral(callArgs[0])) {
              emit('rust-command-injection', method.line, 'Non-literal command passed to shell interpreter via Command::new', `Command::new("${newArgs[0][0].value}")...arg(...)`);
            }
          } else if (method.value === 'args' && callArgs[0]) {
            const io = callArgs[0].findIndex((at) => at.value === '[');
            if (io !== -1) {
              const elems = splitTopLevelArgs(callArgs[0], io + 1, findMatchingDelim(callArgs[0], io, '[', ']'));
              if (elems.length >= 2 && isShellExecFlag(elems[0]) && !isLiteral(elems[1])) {
                emit('rust-command-injection', method.line, 'Non-literal command passed to shell interpreter via Command::args', `Command::new("${newArgs[0][0].value}").args([...])`);
              }
            }
          }
          cur = closeCall + 1;
        }
      }
    }

    // Rule 1 (variable-held builder): `cmd.arg("-c"); cmd.arg(user_input);`
    if (t.type === 'ident' && tokens[i + 1] && tokens[i + 1].value === '.'
      && tokens[i + 2] && tokens[i + 2].value === 'arg' && tokens[i + 3] && tokens[i + 3].value === '(') {
      const builder = getBuilder(t.value);
      const callArgs = builder ? splitTopLevelArgs(tokens, i + 4, findMatchingDelim(tokens, i + 3, '(', ')')) : null;
      if (builder && callArgs && callArgs[0]) {
        if (!builder.hasShellFlag && isShellExecFlag(callArgs[0])) builder.hasShellFlag = true;
        else if (builder.hasShellFlag && !isLiteral(callArgs[0])) {
          emit('rust-command-injection', tokens[i + 2].line, 'Non-literal command passed to shell Command builder', `${t.value}.arg(...)`);
        }
      }
    }

    // Rule 2: `format!(...)` with SQL keywords passed into query/execute sinks
    if (t.type === 'ident' && SQL_SINKS.has(t.value)) {
      const openCall = skipTurbofish(tokens, i + 1);
      if (tokens[openCall] && tokens[openCall].value === '(') {
        const closeCall = findMatchingDelim(tokens, openCall, '(', ')');
        const fmt = inspectFormatMacro(tokens, openCall + 1, closeCall);
        if (fmt && fmt.isSql) {
          emit('rust-sql-injection', t.line, `Interpolated SQL format! passed into ${t.value}()`, `${t.value}(format!(...))`);
        } else {
          for (const arg of splitTopLevelArgs(tokens, openCall + 1, closeCall)) {
            const hit = arg.find((at) => at.type === 'ident' && inStack(sqlTainted, at.value));
            if (hit) { emit('rust-sql-injection', t.line, `Tainted SQL variable '${hit.value}' passed into ${t.value}()`, `${t.value}(${hit.value})`); break; }
          }
        }
      }
    }

    // Rule 3: `.danger_accept_invalid_certs(true)` / `.danger_accept_invalid_hostnames(true)`
    if (t.value === '.' && tokens[i + 1] && TLS_DANGER_METHODS.has(tokens[i + 1].value)
      && tokens[i + 2] && tokens[i + 2].value === '(') {
      const arg = stripRefWrapper(tokens.slice(i + 3, findMatchingDelim(tokens, i + 2, '(', ')')));
      if (arg.length === 1 && arg[0].value === 'true') {
        emit('rust-tls-danger-accept-invalid', tokens[i + 1].line, `TLS validation disabled via .${tokens[i + 1].value}(true)`, `.${tokens[i + 1].value}(true)`);
      }
    }

    // Rule 4: `fs::read*` / `fs::write` / `File::open` / `Path::new(...).join(var)`
    const isPathSink = t.type === 'ident' && tokens[i + 1] && tokens[i + 1].value === '::'
      && tokens[i + 2] && tokens[i + 3] && tokens[i + 3].value === '('
      && ((t.value === 'fs' && FS_PATH_FUNCS.has(tokens[i + 2].value))
        || (t.value === 'File' && FILE_PATH_FUNCS.has(tokens[i + 2].value)));
    if (isPathSink) {
      const ca = splitTopLevelArgs(tokens, i + 4, findMatchingDelim(tokens, i + 3, '(', ')'));
      if (ca[0] && ca[0].length > 0 && !isLiteral(ca[0]) && !hasPathContainmentGuard(i, scopes, tokenScope)) {
        emit('rust-path-traversal', t.line, `Dynamic path in ${t.value}::${tokens[i + 2].value}() without canonicalize + starts_with check`, `${t.value}::${tokens[i + 2].value}(...)`);
      }
    }
    if (t.type === 'ident' && (t.value === 'Path' || t.value === 'PathBuf')
      && tokens[i + 1] && tokens[i + 1].value === '::' && tokens[i + 2]
      && tokens[i + 3] && tokens[i + 3].value === '(') {
      const cn = findMatchingDelim(tokens, i + 3, '(', ')');
      if (tokens[cn + 1] && tokens[cn + 1].value === '.' && tokens[cn + 2] && tokens[cn + 2].value === 'join'
        && tokens[cn + 3] && tokens[cn + 3].value === '(') {
        const ja = splitTopLevelArgs(tokens, cn + 4, findMatchingDelim(tokens, cn + 3, '(', ')'));
        if (ja[0] && ja[0].length > 0 && !isLiteral(ja[0]) && !hasPathContainmentGuard(i, scopes, tokenScope)) {
          emit('rust-path-traversal', tokens[cn + 2].line, 'Dynamic Path::new(...).join(...) without canonicalize + starts_with check', `${t.value}::${tokens[i + 2].value}(...).join(...)`);
        }
      }
    }

    // Rule 5: `unsafe { ... }` hazardous operations without adjacent `// SAFETY:` comment
    if (t.opensUnsafe) {
      unsafeBlocks += 1;
      const closeBlock = findMatchingDelim(tokens, i, '{', '}');
      let hazard = null;
      for (let k = i + 1; k < closeBlock; k += 1) {
        if (tokens[k].type === 'ident' && UNSAFE_HAZARD_OPS.has(tokens[k].value)) { hazard = tokens[k].value; break; }
        if (isUnaryDeref(tokens, k)) { hazard = 'raw pointer dereference'; break; }
      }
      if (hazard && !hasAdjacentSafetyComment(t.unsafeLine, commentByEndLine, codeLines)) {
        emit('rust-unsafe-missing-safety-comment', t.unsafeLine, `unsafe block using ${hazard} lacks an adjacent // SAFETY: comment`, `unsafe { ... ${hazard} ... }`);
      }
    }
  }

  findings.sort((a, b) => (a.line - b.line) || a.ruleId.localeCompare(b.ruleId));
  const status = findings.some((f) => f.standing === 'BLOCKED') ? 'BLOCKED'
    : findings.some((f) => f.standing === 'ADVISORY') ? 'ADVISORY' : 'PASSED';
  return { file: filePath, findings, status, stats: { tokenCount: tokens.length, commentCount: comments.length, unsafeBlocks } };
}

function readRustFileAtomic(absPath, rel, maxBytes, rootReal) {
  try {
    const parentReal = fs.realpathSync(path.dirname(absPath));
    const prefix = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
    if (parentReal !== rootReal && !parentReal.startsWith(prefix)) {
      return { ok: false, notChecked: { path: rel, reason: 'path escapes root directory' } };
    }
  } catch (err) {
    return { ok: false, notChecked: { path: rel, reason: `parent resolution failed: ${err.code || err.message}` } };
  }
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
  } catch (err) {
    return { ok: false, notChecked: { path: rel, reason: `read failed: ${err.code || err.message}` } };
  } finally {
    try { fs.closeSync(fd); } catch (closeErr) { void closeErr; }
  }
}

function scanRustDirectory(rootDir, opts = {}) {
  const maxBytes = typeof opts.maxBytes === 'number' ? opts.maxBytes : DEFAULT_MAX_BYTES;
  const maxFiles = typeof opts.maxFiles === 'number' ? opts.maxFiles : DEFAULT_MAX_FILES;
  const maxDepth = typeof opts.maxDepth === 'number' ? opts.maxDepth : DEFAULT_MAX_DEPTH;
  const rootReal = fs.realpathSync(rootDir);
  const findings = [];
  const notChecked = [];
  let filesScanned = 0;
  let skippedDirs = 0;

  const walk = (dir, ancestors, depth) => {
    if (depth > maxDepth || filesScanned >= maxFiles) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (err) {
      notChecked.push({ path: ancestors.join('/') || '.', reason: `readdir failed: ${err.code || err.message}` });
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (filesScanned >= maxFiles) break;
      const full = path.join(dir, entry.name);
      const rel = [...ancestors, entry.name].join('/');
      if (entry.isSymbolicLink()) {
        const res = entry.name.endsWith('.rs')
          ? readRustFileAtomic(full, rel, maxBytes, rootReal)
          : { ok: false, notChecked: { path: rel, reason: 'symlink rejected (O_NOFOLLOW)' } };
        if (!res.ok) notChecked.push(res.notChecked);
        continue;
      }
      if (entry.isDirectory()) {
        if (isExcludedDirAt(ancestors, entry.name)) skippedDirs += 1;
        else walk(full, [...ancestors, entry.name], depth + 1);
        continue;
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
  const status = findings.some((f) => f.standing === 'BLOCKED') ? 'BLOCKED'
    : findings.some((f) => f.standing === 'ADVISORY') ? 'ADVISORY'
      : (filesScanned === 0 && notChecked.length > 0) ? 'NOT CHECKED' : 'PASSED';
  return { root: rootReal, status, filesScanned, findings, notChecked, skippedDirs };
}

module.exports = { tokenizeRust, scanRustSource, scanRustDirectory, RUST_PROVER_RULES };

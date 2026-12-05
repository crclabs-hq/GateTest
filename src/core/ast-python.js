'use strict';

/**
 * Zero-Dependency Python AST/CFG Taint Security Prover (`ast-python.js`).
 * Intraprocedural taint tracking per `def` / `async def` / module scope:
 * `python:taint-sqli`, `python:taint-cmdi`, `python:taint-eval-exec`,
 * `python:unsafe-pickle`, and `python:unsafe-yaml`.
 */

const { tokenizePython, splitLogicalLines } = require('./ast-python-lexer');

const REQUEST_ATTRS = new Set([
  'args', 'form', 'json', 'values', 'data', 'headers', 'cookies',
  'GET', 'POST', 'query_params', 'body', 'get_json', 'get_data',
  'META', 'FILES', 'files', 'view_args', 'query_string', 'full_path', 'path_info',
]);
// http.server handler attributes that carry the raw request. Counted as a source only in a file that
// imports http.server (evidence the class is a request handler), never on a bare `self.path`.
const HANDLER_ATTRS = new Set(['path', 'rfile', 'headers']);
const SQL_SINKS = new Set(['execute', 'executemany', 'raw']);
const SUBPROCESS_SINKS = new Set(['run', 'Popen', 'call', 'check_output', 'check_call']);
const PICKLE_FUNCS = new Set(['loads', 'load']);
const YAML_FUNCS = new Set(['load', 'load_all']);
const SAFE_YAML_LOADERS = new Set(['SafeLoader', 'CSafeLoader', 'BaseLoader']);
const BARE_SANITIZERS = new Set(['int', 'float', 'bool']);
const EXIT_KEYWORDS = new Set(['return', 'raise', 'abort', 'continue', 'break', 'exit']);

function findMatchingParen(tokens, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    if (tokens[i].value === '(') depth += 1;
    else if (tokens[i].value === ')' && (depth -= 1) === 0) return i;
  }
  return tokens.length - 1;
}

function splitCallArgs(tokens, startIdx, endIdx) {
  const args = [];
  let cur = [];
  let depth = 0;
  for (let i = startIdx; i < endIdx; i += 1) {
    const t = tokens[i];
    if (t.value === '(' || t.value === '[' || t.value === '{') depth += 1;
    else if ((t.value === ')' || t.value === ']' || t.value === '}') && depth > 0) depth -= 1;
    if (t.value === ',' && depth === 0) { args.push(cur); cur = []; continue; }
    cur.push(t);
  }
  if (cur.length > 0) args.push(cur);
  return args;
}

function splitKwArg(arg) {
  return arg.length >= 3 && arg[0].type === 'ident' && arg[1].value === '='
    ? { key: arg[0].value, value: arg.slice(2) } : null;
}

function getArg(args, index, kwName) {
  for (const arg of args) {
    const kw = splitKwArg(arg);
    if (kw && kw.key === kwName) return kw.value;
  }
  let pos = 0;
  for (const arg of args) {
    if (splitKwArg(arg)) continue;
    if (pos === index) return arg;
    pos += 1;
  }
  return [];
}

function isSanitizerCallAt(tokens, i, imp) {
  const t = tokens[i];
  if (i > 0 && tokens[i - 1].value === '.') return -1;
  if (t.type !== 'ident') return -1;
  if (tokens[i + 1] && tokens[i + 1].value === '(' && (BARE_SANITIZERS.has(t.value) || imp.directSan.has(t.value))) {
    return i + 1;
  }
  if (tokens[i + 1] && tokens[i + 1].value === '.' && tokens[i + 2] && tokens[i + 3] && tokens[i + 3].value === '(') {
    if ((imp.shlex.has(t.value) && tokens[i + 2].value === 'quote') || (imp.html.has(t.value) && tokens[i + 2].value === 'escape')) {
      return i + 3;
    }
  }
  if (
    t.value === 'urllib' && tokens[i + 1] && tokens[i + 1].value === '.'
    && tokens[i + 2] && tokens[i + 2].value === 'parse' && tokens[i + 3] && tokens[i + 3].value === '.'
    && tokens[i + 4] && (tokens[i + 4].value === 'quote' || tokens[i + 4].value === 'quote_plus')
    && tokens[i + 5] && tokens[i + 5].value === '('
  ) return i + 5;
  return -1;
}

function exprTaintSource(exprTokens, scope, imp, depth = 0) {
  if (!exprTokens || exprTokens.length === 0 || depth > 4) return null;
  for (let i = 0; i < exprTokens.length; i += 1) {
    const t = exprTokens[i];
    const sanParen = isSanitizerCallAt(exprTokens, i, imp);
    if (sanParen >= 0) { i = findMatchingParen(exprTokens, sanParen); continue; }

    const prev = i > 0 ? exprTokens[i - 1] : null;
    const next = exprTokens[i + 1] || null;
    const after = exprTokens[i + 2] || null;

    if (imp.httpServer && t.type === 'ident' && t.value === 'self' && (!prev || prev.value !== '.')
      && next && next.value === '.' && after && HANDLER_ATTRS.has(after.value)) {
      return `self.${after.value}`;
    }
    if (t.type === 'ident' && t.value === 'request' && next && next.value === '.' && after && REQUEST_ATTRS.has(after.value)) {
      return `request.${after.value}`;
    }
    if (t.type === 'ident' && imp.sys.has(t.value) && next && next.value === '.' && after && after.value === 'argv') {
      return 'sys.argv';
    }
    if (t.type === 'ident' && t.value === 'input' && (!prev || prev.value !== '.') && next && next.value === '(') {
      return 'input()';
    }
    if (t.type === 'ident' && (!prev || prev.value !== '.') && (!next || next.value !== '=')) {
      if (scope.tainted.has(t.value) && !scope.blockGuards.some((g) => g.varName === t.value)) {
        return scope.tainted.get(t.value);
      }
    }
    if (t.type === 'string' && t.interpolations && t.interpolations.length > 0) {
      for (const exprStr of t.interpolations) {
        const hit = exprTaintSource(tokenizePython(exprStr), scope, imp, depth + 1);
        if (hit) return hit;
      }
    }
  }
  return null;
}

function createImports() {
  return {
    os: new Set(['os']), subprocess: new Set(['subprocess']),
    pickle: new Set(['pickle', 'cPickle', '_pickle']), yaml: new Set(['yaml']),
    sys: new Set(['sys']), shlex: new Set(['shlex']), html: new Set(['html']),
    directCmd: new Set(), directSubproc: new Set(), directPickle: new Set(),
    directYaml: new Set(), directSan: new Set(), httpServer: false,
  };
}

function trackImports(tokens, imp) {
  if (tokens.length < 2 || tokens[0].type !== 'ident') return;
  if (tokens[0].value === 'import') {
    for (let i = 1; i + 2 < tokens.length; i += 1) {
      if (tokens[i].value === 'http' && tokens[i + 1].value === '.' && tokens[i + 2].value === 'server') imp.httpServer = true;
    }
    for (let i = 1; i < tokens.length; i += 1) {
      if (tokens[i].type !== 'ident') continue;
      const mod = tokens[i].value;
      const alias = (tokens[i + 1] && tokens[i + 1].value === 'as' && tokens[i + 2]) ? tokens[i + 2].value : mod;
      if (mod === 'cPickle' || mod === '_pickle') imp.pickle.add(alias);
      else if (imp[mod] instanceof Set) imp[mod].add(alias);
      if (tokens[i + 1] && tokens[i + 1].value === 'as') i += 2;
    }
    return;
  }
  if (tokens[0].value === 'from') {
    const impIdx = tokens.findIndex((t) => t.type === 'ident' && t.value === 'import');
    if (impIdx < 2) return;
    const modPath = tokens.slice(1, impIdx).map((t) => t.value).join('');
    if (modPath === 'http.server' || modPath === 'socketserver') imp.httpServer = true;
    for (let i = impIdx + 1; i < tokens.length; i += 1) {
      if (tokens[i].type !== 'ident') continue;
      const sym = tokens[i].value;
      const alias = (tokens[i + 1] && tokens[i + 1].value === 'as' && tokens[i + 2]) ? tokens[i + 2].value : sym;
      if (modPath === 'os' && (sym === 'system' || sym === 'popen')) imp.directCmd.add(alias);
      else if (modPath === 'subprocess' && SUBPROCESS_SINKS.has(sym)) imp.directSubproc.add(alias);
      else if ((modPath === 'pickle' || modPath === 'cPickle' || modPath === '_pickle') && PICKLE_FUNCS.has(sym)) imp.directPickle.add(alias);
      else if (modPath === 'yaml' && YAML_FUNCS.has(sym)) imp.directYaml.add(alias);
      else if ((modPath === 'shlex' && sym === 'quote') || (modPath === 'html' && sym === 'escape')
        || (modPath === 'urllib.parse' && (sym === 'quote' || sym === 'quote_plus'))) imp.directSan.add(alias);
      if (tokens[i + 1] && tokens[i + 1].value === 'as') i += 2;
    }
  }
}

function handleAllowlistGuard(lines, lineIdx, scope, stats) {
  const { tokens, indent } = lines[lineIdx];
  if (!tokens[0] || tokens[0].value !== 'if') return;
  let colonIdx = -1;
  let depth = 0;
  for (let i = 1; i < tokens.length; i += 1) {
    const v = tokens[i].value;
    if (v === '(' || v === '[' || v === '{') depth += 1;
    else if ((v === ')' || v === ']' || v === '}') && depth > 0) depth -= 1;
    else if (v === ':' && depth === 0) { colonIdx = i; break; }
  }
  if (colonIdx < 0) return;
  let cond = tokens.slice(1, colonIdx);
  if (cond.length >= 2 && cond[0].value === '(' && cond[cond.length - 1].value === ')') cond = cond.slice(1, -1);
  if (cond.length < 3 || cond[0].type !== 'ident') return;
  const varName = cond[0].value;

  if (cond[1].value === 'not' && cond[2].value === 'in') {
    const hasExit = (toks) => toks.some((t) => t.type === 'ident' && EXIT_KEYWORDS.has(t.value));
    const inline = tokens.slice(colonIdx + 1);
    let exits = inline.length > 0 ? hasExit(inline) : false;
    if (inline.length === 0) {
      for (let k = lineIdx + 1; k < lines.length && lines[k].indent > indent; k += 1) {
        if (hasExit(lines[k].tokens)) { exits = true; break; }
      }
    }
    if (exits && scope.tainted.delete(varName)) stats.sanitizedCount += 1;
  } else if (cond[1].value === 'in' && !cond.some((t) => t.value === 'or') && scope.tainted.has(varName)) {
    scope.blockGuards.push({ indent, varName });
    stats.sanitizedCount += 1;
  }
}

function handleAssignment(tokens, scope, imp, stats) {
  for (let i = 1; i < tokens.length - 1; i += 1) {
    if (tokens[i].value === ':=' && tokens[i - 1].type === 'ident') {
      const src = exprTaintSource(tokens.slice(i + 1), scope, imp);
      if (src) { scope.tainted.set(tokens[i - 1].value, src); stats.sourcesFound += 1; }
    }
  }
  let eqIdx = -1;
  let op = '';
  let depth = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const v = tokens[i].value;
    if (v === '(' || v === '[' || v === '{') depth += 1;
    else if ((v === ')' || v === ']' || v === '}') && depth > 0) depth -= 1;
    else if (depth === 0 && (v === '=' || v === '+=')) { eqIdx = i; op = v; break; }
  }
  if (eqIdx <= 0 || tokens[0].type !== 'ident') return;

  const lhs = tokens.slice(0, eqIdx);
  const rhs = tokens.slice(eqIdx + 1);
  const targets = [];
  if (lhs.length >= 2 && lhs[1].value === ':') targets.push(lhs[0].value);
  else {
    for (const tok of lhs) {
      if (tok.type === 'ident') targets.push(tok.value);
      else if (tok.value !== ',' && tok.value !== '(' && tok.value !== ')') return;
    }
  }
  const rhsParts = targets.length > 1 ? splitCallArgs(rhs, 0, rhs.length) : [rhs];
  for (let idx = 0; idx < targets.length; idx += 1) {
    const part = rhsParts.length === targets.length ? rhsParts[idx] : rhs;
    const src = exprTaintSource(part, scope, imp);
    if (src) { scope.tainted.set(targets[idx], src); stats.sourcesFound += 1; }
    else if (op === '=' && scope.tainted.delete(targets[idx])) stats.sanitizedCount += 1;
  }
}

function hasShellTrue(args) {
  return args.some((a) => {
    const kw = splitKwArg(a);
    return kw && kw.key === 'shell' && kw.value.length === 1 && (kw.value[0].value === 'True' || kw.value[0].value === '1');
  });
}

function hasSafeYamlLoader(args) {
  for (const a of args) {
    const kw = splitKwArg(a);
    if (kw && kw.key === 'Loader' && kw.value.length > 0) {
      return SAFE_YAML_LOADERS.has(kw.value[kw.value.length - 1].value);
    }
  }
  const second = getArg(args, 1, '__none__');
  return second.length > 0 && SAFE_YAML_LOADERS.has(second[second.length - 1].value);
}

function scanSinksOnLine(tokens, scope, imp, findings) {
  const emit = (rule, line, source, sink, message, suggestion) => findings.push({
    rule, severity: 'error', line, source, sink, message, suggestion,
  });

  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type !== 'ident' || !tokens[i + 1] || tokens[i + 1].value !== '(') continue;
    const isMethod = i > 0 && tokens[i - 1].value === '.';
    const recv = isMethod && i >= 2 && tokens[i - 2].type === 'ident' ? tokens[i - 2].value : '';
    const args = splitCallArgs(tokens, i + 2, findMatchingParen(tokens, i + 1));
    const sinkLabel = isMethod ? `${recv || 'obj'}.${t.value}` : t.value;

    if (isMethod && SQL_SINKS.has(t.value)) {
      const src = exprTaintSource(getArg(args, 0, t.value === 'raw' ? 'raw_query' : 'sql'), scope, imp);
      if (src) emit('python:taint-sqli', t.line, src, sinkLabel, `Untrusted input (${src}) reaches .${t.value}() without query parameterization`, 'Pass untrusted values as bound parameters, e.g. cursor.execute("SELECT ... WHERE id = %s", (uid,)).');
    } else if (
      (isMethod && imp.os.has(recv) && (t.value === 'system' || t.value === 'popen'))
      || (!isMethod && imp.directCmd.has(t.value))
      || (((isMethod && imp.subprocess.has(recv) && SUBPROCESS_SINKS.has(t.value)) || (!isMethod && imp.directSubproc.has(t.value))) && hasShellTrue(args))
    ) {
      const src = exprTaintSource(getArg(args, 0, 'args'), scope, imp);
      if (src) emit('python:taint-cmdi', t.line, src, sinkLabel, `Untrusted input (${src}) reaches shell sink ${sinkLabel}() without shlex.quote() or list-arg isolation`, 'Use subprocess.run([cmd, arg], shell=False) or sanitize with shlex.quote().');
    } else if (!isMethod && (t.value === 'eval' || t.value === 'exec')) {
      const src = exprTaintSource(getArg(args, 0, 'source'), scope, imp);
      if (src) emit('python:taint-eval-exec', t.line, src, t.value, `Untrusted input (${src}) reaches Python ${t.value}() dynamic code execution`, 'Replace dynamic execution with ast.literal_eval() or an explicit dispatch map.');
    } else if ((isMethod && imp.pickle.has(recv) && PICKLE_FUNCS.has(t.value)) || (!isMethod && imp.directPickle.has(t.value))) {
      const src = exprTaintSource(getArg(args, 0, 'data'), scope, imp);
      if (src) emit('python:unsafe-pickle', t.line, src, sinkLabel, `Untrusted input (${src}) reaches insecure deserialization sink ${sinkLabel}()`, 'Use json.loads() instead of pickle for untrusted payloads.');
    } else if (((isMethod && imp.yaml.has(recv) && YAML_FUNCS.has(t.value)) || (!isMethod && imp.directYaml.has(t.value))) && !hasSafeYamlLoader(args)) {
      const src = exprTaintSource(getArg(args, 0, 'stream'), scope, imp) || 'yaml-stream';
      emit('python:unsafe-yaml', t.line, src, sinkLabel, `${sinkLabel}() called without Loader=yaml.SafeLoader or yaml.CSafeLoader`, 'Use yaml.safe_load(data) or pass Loader=yaml.SafeLoader explicitly.');
    }
  }
}

function analyzePythonSecurity(source, filePath = 'module.py') {
  const tokens = tokenizePython(source);
  const lines = splitLogicalLines(tokens);
  const imp = createImports();
  const findings = [];
  const stats = { lines: lines.length, tokens: tokens.length, scopes: 1, sourcesFound: 0, sanitizedCount: 0 };
  const scopes = [{ kind: 'module', defIndent: -1, tainted: new Map(), blockGuards: [] }];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const stmt = lines[idx];
    const toks = stmt.tokens;
    if (toks.length === 0) continue;
    while (scopes.length > 1 && stmt.indent <= scopes[scopes.length - 1].defIndent) scopes.pop();
    const scope = scopes[scopes.length - 1];
    scope.blockGuards = scope.blockGuards.filter((g) => stmt.indent > g.indent);

    if (toks[0].value === 'def' || (toks[0].value === 'async' && toks[1] && toks[1].value === 'def')) {
      scopes.push({ kind: 'def', defIndent: stmt.indent, tainted: new Map(), blockGuards: [] });
      stats.scopes += 1;
      continue;
    }
    trackImports(toks, imp);
    handleAllowlistGuard(lines, idx, scope, stats);
    handleAssignment(toks, scope, imp, stats);
    scanSinksOnLine(toks, scope, imp, findings);
  }

  return { ok: findings.length === 0, file: filePath, findings, stats };
}

module.exports = { analyzePythonSecurity };

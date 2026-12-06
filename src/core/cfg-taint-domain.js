'use strict';

/**
 * Taint lattice domain, guard narrowing, and sink classification helpers
 * for `src/core/cfg-taint.js`.
 */

const path = require('path');
const { neutralizeJsx } = require('./jsx-neutralize');
const { TYPESCRIPT_MISSING_REASON } = require('./typescript-parser');

const ALL_SINKS = new Set([
  'sql-query', 'shell-exec', 'code-eval', 'path-traversal', 'xss', 'open-redirect',
  'prototype-pollution', 'redos',
]);
const JS_EXTS = new Set(['.js', '.mjs', '.cjs']);
const TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.jsx']);

let _acornCached;
function loadAcorn() {
  if (_acornCached !== undefined) return _acornCached;
  try { _acornCached = require('acorn'); } catch { _acornCached = null; }
  return _acornCached;
}

let _tsCached;
function loadTypeScript() {
  if (_tsCached !== undefined) return _tsCached;
  try { _tsCached = require('typescript'); } catch { _tsCached = null; }
  return _tsCached;
}

function parseJsAst(code, filePath, parseIndex, tsOverride = null) {
  if (parseIndex && typeof parseIndex.parse === 'function') {
    const entry = parseIndex.parse(filePath, code);
    if (!entry.ok) return { status: entry.reason || 'parse_error', ast: null, dialect: null, error: entry.error };
    return { status: 'ok', ast: entry.ast, dialect: entry.dialect };
  }

  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (JS_EXTS.has(ext) || !ext) {
    const acorn = loadAcorn();
    if (!acorn) return { status: 'parser_unavailable', ast: null, dialect: null };
    const opts = {
      ecmaVersion: 'latest', locations: true, ranges: true,
      allowHashBang: true, allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true, allowImportExportEverywhere: true,
    };
    const goals = ext === '.cjs' ? ['script'] : ['module', 'script'];
    const attempt = (src) => {
      let lastErr = null;
      for (const sourceType of goals) {
        try { return { ast: acorn.parse(src, { ...opts, sourceType }) }; } catch (err) { lastErr = err; }
      }
      return { err: lastErr };
    };
    const plain = attempt(code);
    if (plain.ast) return { status: 'ok', ast: plain.ast, dialect: 'estree' };
    // JSX is legal in plain .js (CRA, Next.js, Vite). Read it with each JSX element
    // reduced to its expressions; a file that still fails stays a parse_error (NOT CHECKED).
    const jsx = attempt(neutralizeJsx(code));
    if (jsx.ast) return { status: 'ok', ast: jsx.ast, dialect: 'estree' };
    return { status: 'parse_error', ast: null, dialect: null, error: plain.err.message };
  }

  if (TS_EXTS.has(ext)) {
    const ts = tsOverride || loadTypeScript();
    if (!ts) return { status: 'parser_unavailable', ast: null, dialect: null, error: TYPESCRIPT_MISSING_REASON };
    const kind = ext === '.tsx' ? ts.ScriptKind.TSX : ext === '.jsx' ? ts.ScriptKind.JSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(filePath, code, ts.ScriptTarget.Latest, true, kind);
    if (sf.parseDiagnostics && sf.parseDiagnostics.length > 0) {
      return { status: 'parse_error', ast: null, dialect: null, error: String(sf.parseDiagnostics[0].messageText || 'syntax error') };
    }
    return { status: 'ok', ast: sf, dialect: 'typescript' };
  }

  return { status: 'unsupported_language', ast: null, dialect: null };
}

const REQUEST_SOURCE_RE = /^(?:this\.)?(?:req|request)\.(?:body|query|params|headers)(?:\.|\[|$)|^ctx\.request\.(?:body|query|params)(?:\.|\[|$)|^(?:event|evt|e)\.body(?:\.|\[|$)|^c\.req\.(?:body|query|param)(?:\(\)|\.|\[|$)|^context\.request\.body(?:\.|\[|$)/;

/**
 * Broad request/untrusted origin pattern for structural provenance (`cfg-taint-request-origin.js`
 * and `js-alias-facts.js`). Excludes bare `req.url` (to avoid false-blocking base-prefixed path
 * rewrites like Vite's `base.ts`) and Koa's response `ctx.body`.
 */
const ORIGIN_REQUEST_SOURCE_RE = new RegExp([
  REQUEST_SOURCE_RE.source,
  String.raw`^(?:this\.)?(?:req|request)\.(?:header|cookies|signedCookies|rawBody|rawHeaders|files|file|fields|payload|hostname|host|originalUrl|path|pathname|nextUrl|searchParams|param)(?:\.|\[|$)`,
  String.raw`^(?:this\.)?(?:ctx|context)\.(?:req|request)\.(?:body|query|querystring|params|headers|header|cookies|signedCookies|rawBody|rawHeaders|files|file|fields|payload|hostname|host|url|originalUrl|path|pathname|nextUrl|searchParams)(?:\.|\[|$)`,
  String.raw`^(?:this\.)?(?:ctx|context)\.(?:query|querystring|params|headers|header|cookies|url|originalUrl|path|pathname|href|host|hostname|searchParams|URL)(?:\.|\[|$)`,
  String.raw`^(?:event|evt)\.(?:queryStringParameters|multiValueQueryStringParameters|pathParameters|headers|multiValueHeaders|rawQueryString|rawPath|cookies|query|params|requestContext|url|request)(?:\.|\[|$)`,
  String.raw`^e\.(?:queryStringParameters|multiValueQueryStringParameters|pathParameters)(?:\.|\[|$)`,
  String.raw`^c\.req\.(?:queries|params|header|headers|raw|url|path|cookie|cookies|valid|parseBody)(?:\(\)|\.|\[|$)`,
  String.raw`(?:^|\.)searchParams(?:\.|\[|$)`,
  String.raw`^(?:window|globalThis|self|document)\.location(?:\.|\[|$)`,
  String.raw`^location\.(?:search|hash|href|pathname|origin|host|hostname)(?:\.|\[|$)`,
  String.raw`^document\.(?:cookie|URL|documentURI|referrer|baseURI)(?:\.|\[|$)`,
  String.raw`^window\.name$`,
].join('|'));

const NUMERIC_SANITIZERS = new Set(['Number', 'parseInt', 'parseFloat', 'Boolean', 'BigInt']);
const SQL_IDENT_SANITIZERS = new Set([
  'escapeIdentifier', 'escapeLiteral', 'escapeId', 'quoteIdent', 'quoteIdentifier',
  'quoteLiteral', 'pgEscapeIdentifier', 'pgEscapeLiteral',
]);
const XSS_SANITIZERS = new Set(['sanitize', 'sanitizeHtml', 'sanitiseHtml', 'escapeHtml', 'escapeHTML', 'xss']);
const REDIRECT_SANITIZERS = new Set([
  'safeRedirect', 'safeReturnTo', 'safeNext', 'safeUrl', 'safePath',
  'stripLeadingSlashes', 'normalizeRedirectUrl', 'sanitizeRedirectUrl',
]);

const DB_RECEIVER_RE = /(?:^|\.)(?:[\w$]*(?:db|Db|DB|[Dd]atabase|[Cc]lient|[Pp]ool|[Cc]onn|[Cc]onnection|knex|[Ss]ql|SQL|prisma|tx|trx|[Ss]tmt|[Ss]tatement|sqlite|[Cc]ursor))$/;
const HTTP_REQ_RECEIVER_RE = /(?:^|\.)(?:req|request|ctx|c)(?:\.req)?$/;

function makeTaint(source, line, hopPath = [], sanitizedFor = new Set()) {
  return { source, line, path: hopPath.length ? hopPath : [source], sanitizedFor: new Set(sanitizedFor) };
}

function cloneTaintWithSanitizers(taint, extraSanitizers) {
  const next = new Set(taint.sanitizedFor);
  for (const s of extraSanitizers) next.add(s);
  return { source: taint.source, line: taint.line, path: [...taint.path], sanitizedFor: next };
}

function extendTaint(taint, hop) {
  const out = {
    source: taint.source,
    line: taint.line,
    path: taint.path[taint.path.length - 1] === hop ? [...taint.path] : [...taint.path, hop],
    sanitizedFor: new Set(taint.sanitizedFor),
  };
  if (taint.isReferer) out.isReferer = true;
  if (taint.encodedUrl) out.encodedUrl = true;
  return out;
}

function mergeTaints(a, b) {
  if (!a) return b;
  if (!b) return a;
  const bothSanitized = new Set();
  for (const s of a.sanitizedFor) {
    if (b.sanitizedFor.has(s)) bothSanitized.add(s);
  }
  const out = { source: a.source, line: a.line, path: [...a.path], sanitizedFor: bothSanitized };
  if (a.isReferer && b.isReferer) out.isReferer = true;
  if (a.encodedUrl && b.encodedUrl) out.encodedUrl = true;
  return out;
}

function cloneEnv(env) {
  const out = new Map();
  for (const [k, v] of env) {
    if (!v) { out.set(k, null); continue; }
    const copy = { source: v.source, line: v.line, path: [...v.path], sanitizedFor: new Set(v.sanitizedFor) };
    if (v.isReferer) copy.isReferer = true;
    if (v.encodedUrl) copy.encodedUrl = true;
    out.set(k, copy);
  }
  return out;
}

function joinEnvs(envA, envB) {
  const out = new Map();
  const keys = new Set([...envA.keys(), ...envB.keys()]);
  for (const k of keys) {
    const a = envA.get(k) || null;
    const b = envB.get(k) || null;
    if (a && b) out.set(k, mergeTaints(a, b));
    else if (a) out.set(k, a);
    else if (b) out.set(k, b);
  }
  return out;
}

function nodeLine(node) {
  return (node && node.loc && node.loc.start && node.loc.start.line) || 1;
}

const MAX_MEMBER_DEPTH = 256;
function memberPath(node) {
  const parts = [];
  let cur = node;
  let depth = 0;
  while (cur) {
    if (++depth > MAX_MEMBER_DEPTH) return null;
    if (cur.type === 'ChainExpression') { cur = cur.expression; continue; }
    if (cur.type === 'Identifier') { parts.push(cur.name); break; }
    if (cur.type === 'ThisExpression') { parts.push('this'); break; }
    if (cur.type === 'MemberExpression') {
      if (cur.computed) {
        parts.push(cur.property && cur.property.type === 'Literal' ? `[${JSON.stringify(cur.property.value)}]` : '[*]');
      } else {
        const prop = cur.property && cur.property.name;
        if (!prop) return null;
        parts.push(`.${prop}`);
      }
      cur = cur.object;
      continue;
    }
    if (cur.type === 'CallExpression' && cur.callee && cur.callee.type === 'MemberExpression') {
      parts.push('()');
      cur = cur.callee;
      continue;
    }
    return null;
  }
  return parts.length ? parts.reverse().join('') : null;
}

function isSafeSqlTag(tagNode) {
  const name = memberPath(tagNode);
  if (!name) return false;
  return name === 'sql' || name === 'Prisma.sql' || name === 'db.sql' || name.endsWith('.sql');
}

function isCryptoDigestChain(node) {
  if (!node || node.type !== 'CallExpression') return false;
  const p = memberPath(node.callee);
  if (!p || !p.endsWith('.digest')) return false;
  let cur = node.callee.object;
  let steps = 0;
  while (cur && steps < 6) {
    steps += 1;
    if (cur.type === 'CallExpression') {
      const cp = memberPath(cur.callee) || '';
      if (/(?:^|\.)create(?:Hash|Hmac)$/.test(cp)) return true;
      cur = cur.callee.type === 'MemberExpression' ? cur.callee.object : null;
    } else if (cur.type === 'MemberExpression') {
      cur = cur.object;
    } else {
      break;
    }
  }
  return false;
}

function isConstantTableLookup(node) {
  if (!node) return false;
  if (node.type === 'MemberExpression' && node.computed && node.object && node.object.type === 'Identifier') {
    return /^[A-Z][A-Z0-9_]{2,}$/.test(node.object.name);
  }
  if (node.type === 'CallExpression' && node.callee && node.callee.type === 'MemberExpression') {
    const obj = node.callee.object;
    const prop = node.callee.property && node.callee.property.name;
    if (obj && obj.type === 'Identifier' && /^[A-Z][A-Z0-9_]{2,}$/.test(obj.name) && (prop === 'find' || prop === 'get')) {
      return true;
    }
  }
  return false;
}

function extractBindingNames(pattern, out = []) {
  if (!pattern) return out;
  if (pattern.type === 'Identifier') out.push(pattern.name);
  else if (pattern.type === 'AssignmentPattern') extractBindingNames(pattern.left, out);
  else if (pattern.type === 'RestElement') extractBindingNames(pattern.argument, out);
  else if (pattern.type === 'ObjectPattern') {
    for (const prop of pattern.properties || []) {
      if (prop.type === 'RestElement') extractBindingNames(prop.argument, out);
      else extractBindingNames(prop.value, out);
    }
  } else if (pattern.type === 'ArrayPattern') {
    for (const el of pattern.elements || []) extractBindingNames(el, out);
  }
  return out;
}

function stmtAlwaysExits(stmt) {
  if (!stmt) return false;
  if (stmt.type === 'ReturnStatement' || stmt.type === 'ThrowStatement') return true;
  if (stmt.type === 'BlockStatement') return (stmt.body || []).some((s) => stmtAlwaysExits(s));
  if (stmt.type === 'IfStatement' && stmt.alternate) return stmtAlwaysExits(stmt.consequent) && stmtAlwaysExits(stmt.alternate);
  return false;
}

function extractExitGuardSanitization(test) {
  if (!test) return null;
  if (test.type === 'UnaryExpression' && test.operator === '!') {
    const arg = test.argument;
    if (arg && arg.type === 'CallExpression' && arg.callee && arg.callee.type === 'MemberExpression') {
      const prop = arg.callee.property && arg.callee.property.name;
      if (prop === 'test' && arg.arguments[0] && arg.arguments[0].type === 'Identifier') {
        return { name: arg.arguments[0].name, sinks: new Set(ALL_SINKS) };
      }
      if ((prop === 'includes' || prop === 'has') && arg.arguments[0] && arg.arguments[0].type === 'Identifier') {
        return { name: arg.arguments[0].name, sinks: new Set(ALL_SINKS) };
      }
      if (prop === 'startsWith' && arg.callee.object && arg.callee.object.type === 'Identifier') {
        return { name: arg.callee.object.name, sinks: new Set(['path-traversal']) };
      }
      if ((prop === 'isInteger' || prop === 'isFinite') && arg.callee.object && arg.callee.object.name === 'Number'
          && arg.arguments[0] && arg.arguments[0].type === 'Identifier') {
        return { name: arg.arguments[0].name, sinks: new Set(ALL_SINKS) };
      }
    }
    if (arg && arg.type === 'CallExpression') {
      const fnName = (memberPath(arg.callee) || '').split('.').pop() || '';
      if (/^(?:isValid|isSafe|isAllowed|isTrusted|verify|validate|assertSafe|checkSafe)/i.test(fnName)) {
        const firstId = (arg.arguments || []).find((a) => a && a.type === 'Identifier');
        if (firstId) return { name: firstId.name, sinks: new Set(ALL_SINKS) };
      }
    }
  }
  if (test.type === 'BinaryExpression' && (test.operator === '!==' || test.operator === '!=')) {
    const checkTypeof = (u, lit) => {
      if (u && u.type === 'UnaryExpression' && u.operator === 'typeof' && u.argument && u.argument.type === 'Identifier'
          && lit && lit.type === 'Literal' && (lit.value === 'number' || lit.value === 'boolean')) {
        return { name: u.argument.name, sinks: new Set(ALL_SINKS) };
      }
      return null;
    };
    return checkTypeof(test.left, test.right) || checkTypeof(test.right, test.left);
  }
  if (test.type === 'CallExpression') {
    const cp = memberPath(test.callee) || '';
    if ((cp === 'isNaN' || cp === 'Number.isNaN') && test.arguments[0] && test.arguments[0].type === 'Identifier') {
      return { name: test.arguments[0].name, sinks: new Set(ALL_SINKS) };
    }
  }
  return null;
}

function classifyCallSink(callNode) {
  if (!callNode) return null;
  if (callNode.type === 'NewExpression') {
    return memberPath(callNode.callee) === 'Function' ? { sink: 'code-eval', argIndices: null } : null;
  }
  if (callNode.type !== 'CallExpression') return null;
  const cp = memberPath(callNode.callee);
  if (!cp) return null;

  if (cp === 'eval' || cp === 'vm.runInNewContext' || cp === 'vm.runInContext' || cp === 'vm.runInThisContext') {
    return { sink: 'code-eval', argIndices: [0] };
  }
  if (/^(?:(?:child_process|childProcess|cp)\.)?(?:exec|execSync|spawn|spawnSync)$/.test(cp)) {
    return { sink: 'shell-exec', argIndices: [0] };
  }
  if (cp === 'document.write' || cp === 'document.writeln') return { sink: 'xss', argIndices: [0] };
  if (cp.endsWith('.insertAdjacentHTML')) return { sink: 'xss', argIndices: [1] };
  if (/^(?:res|ctx|c)\.redirect$/.test(cp)) return { sink: 'open-redirect', argIndices: [0] };
  if (/^(?:res|response|ctx|c|reply|this)\.(?:setHeader|set|header)$/.test(cp)) {
    const first = callNode.arguments && callNode.arguments[0];
    if (first && first.type === 'Literal' && typeof first.value === 'string' && first.value.toLowerCase() === 'location') {
      return { sink: 'open-redirect', argIndices: [1] };
    }
  }
  if (/^(?:fs\.|fs\.promises\.|fsp\.)?(?:readFile|readFileSync|createReadStream|writeFile|writeFileSync|appendFile|appendFileSync|unlink|unlinkSync|rm|rmSync)$/.test(cp)) {
    return { sink: 'path-traversal', argIndices: [0] };
  }
  if (callNode.callee.type === 'MemberExpression' && !callNode.callee.computed) {
    const prop = callNode.callee.property && callNode.callee.property.name;
    const recv = memberPath(callNode.callee.object) || '';
    if (prop === 'query' || prop === 'raw') {
      if (HTTP_REQ_RECEIVER_RE.test(recv)) return null;
      return { sink: 'sql-query', argIndices: [0] };
    }
    if ((prop === 'execute' || prop === 'run' || prop === 'all') && recv !== 'Promise' && DB_RECEIVER_RE.test(recv)) {
      return { sink: 'sql-query', argIndices: [0] };
    }
  }
  return null;
}

function isSafeRedirectPrefix(head) {
  return /^https?:\/\/[A-Za-z0-9.-]+(?::\d+)?(?:\/|$)/.test(head)
    || /^\/[A-Za-z0-9_~.-]+/.test(head)
    || head.includes('?');
}

function leftmostStringPrefix(arg) {
  let cur = arg;
  while (cur && cur.type === 'BinaryExpression' && cur.operator === '+') cur = cur.left;
  if (cur && cur.type === 'Literal' && typeof cur.value === 'string') return cur.value;
  if (cur && cur.type === 'TemplateLiteral' && cur.quasis && cur.quasis.length > 0) {
    return (cur.quasis[0].value && (cur.quasis[0].value.cooked ?? cur.quasis[0].value.raw)) || '';
  }
  return null;
}

function redirectArgIsSafeLiteralShape(arg) {
  if (!arg) return false;
  if (arg.type === 'Literal' && typeof arg.value === 'string') return true;
  if (arg.type === 'TemplateLiteral' || (arg.type === 'BinaryExpression' && arg.operator === '+')) {
    const head = leftmostStringPrefix(arg);
    return head !== null && isSafeRedirectPrefix(head);
  }
  return false;
}

function isRefererHeaderCall(callNode) {
  if (!callNode || callNode.type !== 'CallExpression') return false;
  const cp = memberPath(callNode.callee) || '';
  if (!/^(?:this\.)?(?:req|request)\.(?:get|header)$/.test(cp) && cp !== 'ctx.get' && cp !== 'c.req.header') return false;
  const a0 = callNode.arguments && callNode.arguments[0];
  return Boolean(a0 && a0.type === 'Literal' && typeof a0.value === 'string' && /^referr?er$/i.test(a0.value));
}

function isRequestSourceCall(callNode) {
  if (!callNode || callNode.type !== 'CallExpression') return false;
  const cp = memberPath(callNode.callee) || '';
  if (cp === 'parseurl' || cp === 'parseurl.original') {
    const arg0 = callNode.arguments && callNode.arguments[0];
    const argPath = memberPath(arg0) || '';
    if (/^(?:this\.)?(?:req|request)$/.test(argPath)) return true;
  }
  if (/^(?:this\.)?(?:req|request)\.(?:get|header)$/.test(cp) || cp === 'ctx.get' || cp === 'c.req.header') {
    return true;
  }
  return false;
}

function paramNamesOf(fnNode) {
  return (fnNode.params || []).map((p) => {
    if (!p) return null;
    if (p.type === 'Identifier') return p.name;
    if (p.type === 'AssignmentPattern' && p.left && p.left.type === 'Identifier') return p.left.name;
    if (p.type === 'RestElement' && p.argument && p.argument.type === 'Identifier') return p.argument.name;
    return null;
  });
}

function collectNamedFunctions(program) {
  const fns = new Map();
  if (!program || typeof program !== 'object') return fns;
  const stack = [program];
  let visited = 0;
  while (stack.length > 0 && visited < 100000) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    visited += 1;
    if (node.type === 'FunctionDeclaration' && node.id && node.id.name) {
      fns.set(node.id.name, { name: node.id.name, node, params: paramNamesOf(node) });
    } else if (node.type === 'VariableDeclaration') {
      for (const decl of node.declarations || []) {
        if (decl.id && decl.id.type === 'Identifier' && decl.init
            && (decl.init.type === 'FunctionExpression' || decl.init.type === 'ArrowFunctionExpression')) {
          fns.set(decl.id.name, { name: decl.id.name, node: decl.init, params: paramNamesOf(decl.init) });
        }
      }
    } else if (node.type === 'ExportNamedDeclaration' && node.declaration) {
      stack.push(node.declaration);
      continue;
    }
    const keys = Object.keys(node);
    for (let i = keys.length - 1; i >= 0; i -= 1) {
      const key = keys[i];
      if (key === 'loc' || key === 'range') continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (let j = val.length - 1; j >= 0; j -= 1) if (val[j] && typeof val[j] === 'object') stack.push(val[j]);
      } else if (val && typeof val === 'object' && val.type) stack.push(val);
    }
  }
  return fns;
}

function isQuoteDoublingCall(expr) {
  if (!expr || expr.type !== 'CallExpression' || !expr.callee || expr.callee.type !== 'MemberExpression') return false;
  const prop = expr.callee.property && expr.callee.property.name;
  if (prop !== 'replace' && prop !== 'replaceAll') return false;
  const args = expr.arguments || [];
  if (args.length < 2) return false;
  const a0 = args[0];
  const a1 = args[1];
  const targetsQuote = (a0 && a0.type === 'Literal' && a0.value === '"')
    || (a0 && a0.type === 'Literal' && a0.regex && (a0.regex.pattern === '"' || a0.regex.pattern === '/"/g'));
  const doublesQuote = a1 && a1.type === 'Literal' && a1.value === '""';
  return Boolean(targetsQuote && doublesQuote);
}

module.exports = {
  ALL_SINKS, REQUEST_SOURCE_RE, ORIGIN_REQUEST_SOURCE_RE, NUMERIC_SANITIZERS,
  SQL_IDENT_SANITIZERS, XSS_SANITIZERS, REDIRECT_SANITIZERS,
  makeTaint, cloneTaintWithSanitizers, extendTaint, mergeTaints, cloneEnv, joinEnvs,
  nodeLine, memberPath, isSafeSqlTag, isCryptoDigestChain, isConstantTableLookup,
  extractBindingNames, stmtAlwaysExits, extractExitGuardSanitization, classifyCallSink,
  redirectArgIsSafeLiteralShape, isRefererHeaderCall, isRequestSourceCall,
  collectNamedFunctions, isQuoteDoublingCall, loadTypeScript, parseJsAst,
};

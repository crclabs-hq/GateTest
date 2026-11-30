'use strict';

/**
 * Structural AST Security Provers for JS/TS (`cfg-taint-structural.js`).
 *
 * Pure ESTree AST analyses with zero raw-source regex scanning:
 *   1. Incomplete POSIX shell metacharacter denylist sanitizer (`shell-exec`):
 *      character-filter loops or full-class `.replace(/[...]/g, '')` sanitizers
 *      stripping POSIX shell metacharacters (`$`, `;`, `|`, `&`, redirections)
 *      while omitting backtick command substitution or single-quote breakout.
 *   2. Prototype-bearing plain-object context in dynamic `.apply()` wrappers
 *      (`prototype-pollution`): functions copying a data parameter into `{}` and
 *      passing `param || {}` into `.apply(...)` instead of a null-prototype object.
 *   3. Legacy `url.parse` in HTTP response/redirect modules (`open-redirect`):
 *      Node.js DEP0169 parser-differential risk when `require('url').parse` /
 *      `url.parse()` is used in HTTP response modules without WHATWG `new URL`
 *      or strict scheme+host validation.
 *   4. Composed `new RegExp(...)` ReDoS prover (`redos`): constant-folds local
 *      string expressions passed to `new RegExp()` and verifies with `regex-ambiguity`.
 */

const { nodeLine, memberPath } = require('./cfg-taint-domain');
const { analyzeRegex } = require('./regex-ambiguity');

const FN_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const LOOP_TYPES = new Set(['ForStatement', 'WhileStatement', 'DoWhileStatement', 'ForOfStatement']);
const POSIX_SHELL_META = new Set([';', '|', '&', '$', '>', '<', '(', ')', '\\', '\n']);
const COPY_CALLEE_RE = /(?:shallowCopy|deepCopy|copy|merge|assign|extend|clone)$/i;
const HTTP_RESPONSE_MODULES = new Set(['http', 'https', 'http2', 'node:http', 'node:https', 'node:http2', 'encodeurl']);
const IGNORED_HANDLER_PARAMS = new Set(['req', 'request', 'res', 'response', 'next', 'err', 'error', 'ctx', 'c']);

function walkAst(node, visitor, skipNestedFns = false, isRoot = true) {
  if (!node || typeof node !== 'object') return;
  if (!isRoot && skipNestedFns && FN_TYPES.has(node.type)) return;
  if (visitor(node) === false) return;
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'range') continue;
    const val = node[key];
    if (Array.isArray(val)) {
      for (const item of val) walkAst(item, visitor, skipNestedFns, false);
    } else if (val && typeof val === 'object' && val.type) {
      walkAst(val, visitor, skipNestedFns, false);
    }
  }
}

const isEmptyObjectLiteral = (node) => Boolean(
  node && node.type === 'ObjectExpression' && Array.isArray(node.properties) && node.properties.length === 0,
);

function isIncompletePosixDenylist(chars) {
  if (!chars || !chars.has('$') || !chars.has(';') || !chars.has('|') || !chars.has('&')) return false;
  let metaCount = 0;
  for (const m of POSIX_SHELL_META) if (chars.has(m)) metaCount += 1;
  return metaCount >= 5 && !chars.has('`');
}

function collectCharComparisons(expr, out) {
  if (!expr) return;
  if (expr.type === 'UnaryExpression' && expr.operator === '!') { collectCharComparisons(expr.argument, out); return; }
  if (expr.type === 'LogicalExpression' && (expr.operator === '||' || expr.operator === '&&')) {
    collectCharComparisons(expr.left, out);
    collectCharComparisons(expr.right, out);
    return;
  }
  if (expr.type === 'BinaryExpression' && (expr.operator === '===' || expr.operator === '==' || expr.operator === '!==' || expr.operator === '!=')) {
    const lit = expr.left && expr.left.type === 'Literal' ? expr.left
      : (expr.right && expr.right.type === 'Literal' ? expr.right : null);
    if (lit && typeof lit.value === 'string' && lit.value.length === 1) out.add(lit.value);
  }
}

function extractStandaloneCharClass(pattern) {
  if (!pattern || !pattern.startsWith('[') || pattern.startsWith('[^') || !pattern.endsWith(']')) return new Set();
  const out = new Set();
  for (let i = 1; i < pattern.length - 1; i += 1) {
    if (pattern[i] === '\\' && i + 1 < pattern.length - 1) {
      const esc = pattern[i + 1];
      if (esc === 'w' || esc === 'd' || esc === 'W' || esc === 'D') return new Set();
      out.add(esc === 'n' ? '\n' : esc === 't' ? '\t' : esc === 'r' ? '\r' : esc);
      i += 1;
    } else if (pattern[i] === ']') {
      return new Set();
    } else {
      if (pattern[i + 1] === '-' && i + 2 < pattern.length - 1 && /[a-zA-Z0-9]/.test(pattern[i])) return new Set();
      out.add(pattern[i]);
    }
  }
  return out;
}

function analyzeIncompleteShellDenylist(program, findings) {
  const reportedLines = new Set();
  const emit = (line, detail) => {
    if (reportedLines.has(line)) return;
    reportedLines.add(line);
    findings.push({
      sink: 'shell-exec', line, source: 'incomplete-shell-denylist', sourceLine: line, path: ['char-denylist', detail],
    });
  };

  walkAst(program, (n) => {
    if (LOOP_TYPES.has(n.type) && n.body) {
      walkAst(n.body, (inner) => {
        if (inner.type === 'IfStatement' && inner.test) {
          const chars = new Set();
          collectCharComparisons(inner.test, chars);
          if (isIncompletePosixDenylist(chars)) emit(nodeLine(inner), 'missing-posix-metachar');
        }
        return true;
      }, true);
    } else if (n.type === 'CallExpression' && n.callee && n.callee.type === 'MemberExpression' && !n.callee.computed) {
      const prop = n.callee.property && n.callee.property.name;
      const args = n.arguments || [];
      if ((prop === 'replace' || prop === 'replaceAll') && args.length >= 2
          && args[0] && args[0].type === 'Literal' && args[0].regex && typeof args[0].regex.pattern === 'string'
          && args[1] && args[1].type === 'Literal' && args[1].value === '') {
        if (isIncompletePosixDenylist(extractStandaloneCharClass(args[0].regex.pattern))) {
          emit(nodeLine(n), 'incomplete-replace-class');
        }
      }
    }
    return true;
  }, false);
}

function paramIdentifierNames(fnNode) {
  const names = [];
  for (const p of fnNode.params || []) {
    const id = p && p.type === 'Identifier' ? p : (p && p.type === 'AssignmentPattern' && p.left && p.left.type === 'Identifier' ? p.left : null);
    if (id && !IGNORED_HANDLER_PARAMS.has(id.name)) names.push(id.name);
  }
  return names;
}

function analyzePrototypeBearingApplyContext(program, findings) {
  walkAst(program, (fnNode) => {
    if (!FN_TYPES.has(fnNode.type) || !fnNode.body) return true;
    const params = new Set(paramIdentifierNames(fnNode));
    if (params.size === 0) return true;
    const applyPlainFallback = new Map();
    const copyIntoPlainObj = new Map();

    walkAst(fnNode.body, (n) => {
      if (n.type !== 'CallExpression') return true;
      const args = n.arguments || [];
      const leaf = (memberPath(n.callee) || '').split('.').pop() || '';
      if (leaf === 'apply' && args.length >= 2 && args[1] && args[1].type === 'ArrayExpression') {
        for (const el of args[1].elements || []) {
          if (el && el.type === 'LogicalExpression' && (el.operator === '||' || el.operator === '??')
              && el.left && el.left.type === 'Identifier' && params.has(el.left.name) && isEmptyObjectLiteral(el.right)
              && !applyPlainFallback.has(el.left.name)) {
            applyPlainFallback.set(el.left.name, nodeLine(n));
          }
        }
      }
      if (COPY_CALLEE_RE.test(leaf) && args.length >= 2 && isEmptyObjectLiteral(args[0])
          && args[1] && args[1].type === 'Identifier' && params.has(args[1].name) && !copyIntoPlainObj.has(args[1].name)) {
        copyIntoPlainObj.set(args[1].name, nodeLine(n));
      }
      return true;
    }, false);

    for (const [paramName, copyLine] of copyIntoPlainObj) {
      if (applyPlainFallback.has(paramName)) {
        findings.push({
          sink: 'prototype-pollution',
          line: copyLine,
          source: 'prototype-bearing-context',
          sourceLine: applyPlainFallback.get(paramName),
          path: [paramName, 'plain-object-copy-and-apply'],
        });
      }
    }
    return true;
  }, false);
}

function requireModuleName(callNode) {
  if (!callNode || callNode.type !== 'CallExpression') return null;
  if (!callNode.callee || callNode.callee.type !== 'Identifier' || callNode.callee.name !== 'require') return null;
  const a0 = callNode.arguments && callNode.arguments[0];
  return a0 && a0.type === 'Literal' && typeof a0.value === 'string' ? a0.value : null;
}

const isUrlModuleName = (name) => name === 'url' || name === 'node:url';

function analyzeLegacyUrlParseInHttpResponse(program, findings) {
  const urlModuleVars = new Set();
  let legacyUrlParseLine = null;
  let hasHttpImport = false;
  let hasHttpResponseContext = false;
  let hasSafeUrlGuard = false;

  walkAst(program, (n) => {
    if (n.type === 'ImportDeclaration' && n.source && typeof n.source.value === 'string') {
      const mod = n.source.value;
      if (HTTP_RESPONSE_MODULES.has(mod)) hasHttpImport = true;
      if (isUrlModuleName(mod)) {
        for (const spec of n.specifiers || []) {
          if (spec.type === 'ImportSpecifier' && spec.imported && spec.imported.name === 'parse') {
            legacyUrlParseLine = legacyUrlParseLine || nodeLine(n);
          } else if ((spec.type === 'ImportDefaultSpecifier' || spec.type === 'ImportNamespaceSpecifier') && spec.local) {
            urlModuleVars.add(spec.local.name);
          }
        }
      }
    } else if (n.type === 'VariableDeclarator' && n.init) {
      const reqMod = requireModuleName(n.init);
      if (reqMod) {
        if (HTTP_RESPONSE_MODULES.has(reqMod)) hasHttpImport = true;
        if (isUrlModuleName(reqMod)) {
          if (n.id && n.id.type === 'Identifier') urlModuleVars.add(n.id.name);
          else if (n.id && n.id.type === 'ObjectPattern') {
            for (const p of n.id.properties || []) {
              if (p.key && p.key.type === 'Identifier' && p.key.name === 'parse') legacyUrlParseLine = legacyUrlParseLine || nodeLine(n);
            }
          }
        }
      } else if (n.init.type === 'MemberExpression' && !n.init.computed && n.init.property && n.init.property.name === 'parse'
          && isUrlModuleName(requireModuleName(n.init.object))) {
        legacyUrlParseLine = legacyUrlParseLine || nodeLine(n);
      }
    } else if (n.type === 'CallExpression') {
      const reqMod = requireModuleName(n);
      if (reqMod && HTTP_RESPONSE_MODULES.has(reqMod)) hasHttpImport = true;
      const cp = memberPath(n.callee) || '';
      if (n.callee && n.callee.type === 'MemberExpression' && !n.callee.computed && n.callee.object && n.callee.object.type === 'Identifier'
          && urlModuleVars.has(n.callee.object.name) && n.callee.property && n.callee.property.name === 'parse') {
        legacyUrlParseLine = legacyUrlParseLine || nodeLine(n);
      }
      if (/^(?:this|res|response)\.(?:set|setHeader|redirect|header|location)$/.test(cp)) hasHttpResponseContext = true;
    } else if (n.type === 'NewExpression' && memberPath(n.callee) === 'URL') {
      hasSafeUrlGuard = true;
    } else if (n.type === 'MemberExpression' && !n.computed && n.property && n.property.name === 'ServerResponse') {
      hasHttpResponseContext = true;
    } else if (n.type === 'Literal' && n.regex && typeof n.regex.pattern === 'string' && /\\\/\\\/\[\^[^\]]*\\\\/.test(n.regex.pattern)) {
      hasSafeUrlGuard = true;
    }
    return true;
  }, false);

  if (legacyUrlParseLine && hasHttpImport && hasHttpResponseContext && !hasSafeUrlGuard) {
    findings.push({
      sink: 'open-redirect', line: legacyUrlParseLine, source: 'legacy-url-parse', sourceLine: legacyUrlParseLine, path: ['url.parse', 'http-response-context'],
    });
  }
}

function evalConstString(node, constStrings, depth = 0) {
  if (!node || depth > 8) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'Identifier' && constStrings.has(node.name)) return constStrings.get(node.name);
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const l = evalConstString(node.left, constStrings, depth + 1);
    const r = evalConstString(node.right, constStrings, depth + 1);
    return l !== null && r !== null && l.length + r.length <= 1500 ? l + r : null;
  }
  if (node.type === 'TemplateLiteral') {
    const quasis = node.quasis || [];
    const exprs = node.expressions || [];
    let acc = '';
    for (let i = 0; i < quasis.length; i += 1) {
      acc += (quasis[i].value && (quasis[i].value.cooked ?? quasis[i].value.raw)) || '';
      if (i < exprs.length) {
        const sub = evalConstString(exprs[i], constStrings, depth + 1);
        if (sub === null) return null;
        acc += sub;
      }
      if (acc.length > 1500) return null;
    }
    return acc;
  }
  return null;
}

function analyzeComposedRegexReDoS(program, findings) {
  const constStrings = new Map();
  walkAst(program, (n) => {
    if (n.type === 'VariableDeclarator' && n.id && n.id.type === 'Identifier' && n.init) {
      const val = evalConstString(n.init, constStrings);
      if (val !== null) constStrings.set(n.id.name, val);
    }
    if (n.type === 'NewExpression' && memberPath(n.callee) === 'RegExp' && n.arguments && n.arguments[0] && n.arguments[0].type !== 'Literal') {
      const pat = evalConstString(n.arguments[0], constStrings);
      if (pat && pat.length >= 4 && pat.length <= 1500) {
        const flags = (n.arguments[1] && n.arguments[1].type === 'Literal' && typeof n.arguments[1].value === 'string') ? n.arguments[1].value : '';
        const verdict = analyzeRegex(pat, flags);
        if (verdict && verdict.kind === 'exponential' && !verdict.uncertain && !verdict.unknown) {
          findings.push({
            sink: 'redos', line: nodeLine(n), source: 'composed-regex-ast', sourceLine: nodeLine(n), path: ['RegExp', verdict.shape || 'exponential'],
          });
        }
      }
    }
    return true;
  }, false);
}

function analyzeJsStructuralProvers(program) {
  const findings = [];
  analyzeIncompleteShellDenylist(program, findings);
  analyzePrototypeBearingApplyContext(program, findings);
  analyzeLegacyUrlParseInHttpResponse(program, findings);
  analyzeComposedRegexReDoS(program, findings);
  return findings;
}

module.exports = { analyzeJsStructuralProvers };

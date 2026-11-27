'use strict';

/**
 * Extended JS/TS AST Security Provers (`cfg-taint-extra.js`):
 *   1. Static-file path-traversal containment prover (`path-traversal`):
 *      - sibling-directory prefix bypass (`indexOf(root)` / `startsWith(root)` /
 *        `substr(0, root.length)` / `slice(0, root.length)` without trailing sep),
 *      - `..` traversal check gated behind `!root` while joining `root` without
 *        root-pinned normalization (`normalize(join(sep, path))`) or `root + sep`.
 *   2. Deterministic ReDoS & broken regex-replacement backreference prover (`redos`):
 *      - exponential backtracking via `src/core/regex-ambiguity.js`,
 *      - `str.replace(/regex/, '$N...')` referencing capture group `$N` exceeding
 *        the regex literal's capture group count (e.g., uncaptured lookahead).
 */

const { nodeLine, memberPath } = require('./cfg-taint-domain');
const { analyzeRegex } = require('./regex-ambiguity');
const { countCaptures } = require('./regex-ast');

const FN_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const ROOT_NAME_RE = /(?:^|\.)_?(?:root|rootPath|rootDir|base|baseDir|basePath|dir|from)$/i;
const FS_SINK_RE = /^(?:stat|lstat|open|readFile|readFileSync|createReadStream|sendFile|sendfile|stream|send)$/;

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

function exprMentionsRoot(expr, rootNames) {
  let hit = false;
  walkAst(expr, (n) => {
    const mp = memberPath(n) || '';
    if (mp && (rootNames.has(mp) || ROOT_NAME_RE.test(mp))) { hit = true; return false; }
    return true;
  }, true);
  return hit;
}

function exprHasTrailingSepConcat(expr, rootNames) {
  let hit = false;
  walkAst(expr, (n) => {
    if (n.type === 'BinaryExpression' && n.operator === '+' && exprMentionsRoot(n.left, rootNames)) {
      const rmp = memberPath(n.right) || '';
      if (rmp === 'sep' || rmp === 'path.sep'
          || (n.right && n.right.type === 'Literal' && (n.right.value === '/' || n.right.value === '\\'))) {
        hit = true;
        return false;
      }
    }
    if (n.type === 'CallExpression' && n.callee && n.callee.type === 'MemberExpression'
        && n.callee.property && n.callee.property.name === 'join') {
      const args = n.arguments || [];
      const last = args[args.length - 1];
      if (args.length >= 2 && exprMentionsRoot(args[0], rootNames)
          && last && (last.name === 'sep' || (last.type === 'Literal' && (last.value === '/' || last.value === '\\')))) {
        hit = true;
        return false;
      }
    }
    return true;
  }, true);
  return hit;
}

function inspectPathContainmentBody(bodyNode, fnLine, findings) {
  const rootNames = new Set();
  let hasJoinWithRoot = false;
  let joinedVarName = null;
  let hasUnsafeRootPrefixCheck = false;
  let hasSafeRootSepCheck = false;
  let hasRootConditionalDotDotOnly = false;
  let hasUnconditionalDotDotCheck = false;
  let hasNormalizeWithSep = false;
  let hasRelativeCheck = false;
  let hasBasenameSanitizer = false;
  let checkLine = null;
  let hasFsSinkOrSend = false;

  // Pass 1: discover root variables, joins, normalizers, and sinks
  walkAst(bodyNode, (n) => {
    if (n.type === 'VariableDeclarator' && n.id && n.id.type === 'Identifier' && n.init) {
      const initPath = memberPath(n.init) || '';
      if (ROOT_NAME_RE.test(n.id.name) || ROOT_NAME_RE.test(initPath)) rootNames.add(n.id.name);
    }
    if (n.type === 'CallExpression') {
      const cp = memberPath(n.callee) || '';
      const short = cp.split('.').pop() || '';
      if (short === 'join' || short === 'resolve') {
        const args = n.arguments || [];
        const a0Path = args[0] ? (memberPath(args[0]) || '') : '';
        if (args.length >= 2 && a0Path && (rootNames.has(a0Path) || ROOT_NAME_RE.test(a0Path))) {
          hasJoinWithRoot = true;
          rootNames.add(a0Path);
          checkLine = checkLine || nodeLine(n);
        }
        if (short === 'join' && args.length >= 2 && args[0]
            && (args[0].name === 'sep' || memberPath(args[0]) === 'path.sep'
                || (args[0].type === 'Literal' && args[0].value === '/'))) {
          hasNormalizeWithSep = true;
        }
      }
      if (short === 'relative') hasRelativeCheck = true;
      if (short === 'basename') hasBasenameSanitizer = true;
      if (FS_SINK_RE.test(short)) hasFsSinkOrSend = true;
    }
    if (n.type === 'AssignmentExpression' && n.left && n.left.type === 'Identifier'
        && n.right && n.right.type === 'CallExpression') {
      const short = (memberPath(n.right.callee) || '').split('.').pop() || '';
      if (short === 'join' || short === 'resolve') joinedVarName = n.left.name;
    }
    return true;
  }, true);

  if (!hasJoinWithRoot || !hasFsSinkOrSend || hasRelativeCheck || hasBasenameSanitizer) return;

  // Pass 2: inspect containment checks (root prefix vs root + sep, and '..' checks)
  const negRootDotDotNodes = new WeakSet();
  walkAst(bodyNode, (n) => {
    if (exprHasTrailingSepConcat(n, rootNames)) hasSafeRootSepCheck = true;
    if (n.type === 'IfStatement') {
      let hasNegRoot = false;
      walkAst(n.test, (inner) => {
        if (inner.type === 'UnaryExpression' && inner.operator === '!' && exprMentionsRoot(inner.argument, rootNames)) {
          hasNegRoot = true;
        }
        return true;
      }, true);
      if (hasNegRoot) {
        let dotDotInside = false;
        walkAst(n, (inner) => {
          if (inner.type === 'Literal' && inner.value === '..') {
            dotDotInside = true;
            negRootDotDotNodes.add(inner);
          }
          return true;
        }, true);
        if (dotDotInside) {
          hasRootConditionalDotDotOnly = true;
          checkLine = nodeLine(n);
        }
      }
    }
    if (n.type === 'CallExpression' && n.callee && n.callee.type === 'MemberExpression' && !n.callee.computed) {
      const prop = n.callee.property && n.callee.property.name;
      const args = n.arguments || [];
      if ((prop === 'indexOf' || prop === 'startsWith') && args[0]) {
        const a0Path = memberPath(args[0]) || '';
        if (rootNames.has(a0Path) || ROOT_NAME_RE.test(a0Path)) {
          hasUnsafeRootPrefixCheck = true;
          checkLine = nodeLine(n);
        }
      }
      if ((prop === 'substr' || prop === 'slice' || prop === 'substring') && args[1]) {
        const lenPath = memberPath(args[1]) || '';
        if (lenPath.endsWith('.length') && rootNames.has(lenPath.slice(0, -7))) {
          hasUnsafeRootPrefixCheck = true;
          checkLine = nodeLine(n);
        }
      }
    }
    return true;
  }, true);

  walkAst(bodyNode, (n) => {
    if (n.type === 'Literal' && n.value === '..' && !negRootDotDotNodes.has(n)) {
      hasUnconditionalDotDotCheck = true;
    }
    if (n.type === 'Literal' && n.regex && /\\\.\./.test(n.regex.pattern)) {
      hasUnconditionalDotDotCheck = true;
    }
    return true;
  }, true);

  if (hasSafeRootSepCheck) return;
  if (hasUnsafeRootPrefixCheck && !hasUnconditionalDotDotCheck) {
    findings.push({
      sink: 'path-traversal',
      line: checkLine || fnLine,
      source: joinedVarName || 'path',
      sourceLine: fnLine,
      path: ['root', 'prefix-without-sep'],
    });
  } else if (hasRootConditionalDotDotOnly && !hasNormalizeWithSep && !hasUnconditionalDotDotCheck) {
    findings.push({
      sink: 'path-traversal',
      line: checkLine || fnLine,
      source: joinedVarName || 'path',
      sourceLine: fnLine,
      path: ['root', 'dotdot-skipped-with-root'],
    });
  }
}

function maxReplacementBackref(str) {
  let max = 0;
  for (let i = 0; i < str.length - 1; i += 1) {
    if (str[i] === '$') {
      const next = str[i + 1];
      if (next === '$') { i += 1; continue; }
      if (next >= '1' && next <= '9') {
        const d2 = str[i + 2];
        const num = (d2 >= '0' && d2 <= '9') ? Number(next + d2) : Number(next);
        if (num > max) max = num;
      }
    }
  }
  return max;
}

function analyzeRegexAndBackrefPatterns(program, findings) {
  walkAst(program, (n) => {
    let pattern = null;
    let flags = '';
    if (n.type === 'Literal' && n.regex && typeof n.regex.pattern === 'string') {
      pattern = n.regex.pattern;
      flags = n.regex.flags || '';
    } else if (n.type === 'NewExpression' && memberPath(n.callee) === 'RegExp' && n.arguments && n.arguments[0]
        && n.arguments[0].type === 'Literal' && typeof n.arguments[0].value === 'string') {
      pattern = n.arguments[0].value;
      flags = (n.arguments[1] && n.arguments[1].type === 'Literal' && typeof n.arguments[1].value === 'string')
        ? n.arguments[1].value : '';
    }
    if (pattern && pattern.length >= 4 && pattern.length <= 1500) {
      const verdict = analyzeRegex(pattern, flags);
      if (verdict && verdict.kind === 'exponential' && !verdict.uncertain && !verdict.unknown) {
        findings.push({
          sink: 'redos',
          line: nodeLine(n),
          source: 'regex-ast',
          sourceLine: nodeLine(n),
          path: ['RegExp', verdict.shape || 'exponential'],
        });
      }
    }

    // Broken replacement backreference: str.replace(/regex/, '$1') where capture count < N
    if (n.type === 'CallExpression' && n.callee && n.callee.type === 'MemberExpression' && !n.callee.computed) {
      const prop = n.callee.property && n.callee.property.name;
      if ((prop === 'replace' || prop === 'replaceAll') && n.arguments && n.arguments.length >= 2) {
        const a0 = n.arguments[0];
        const a1 = n.arguments[1];
        if (a0 && a0.type === 'Literal' && a0.regex && typeof a0.regex.pattern === 'string'
            && a1 && a1.type === 'Literal' && typeof a1.value === 'string') {
          const maxRef = maxReplacementBackref(a1.value);
          if (maxRef > 0 && countCaptures(a0.regex.pattern) < maxRef) {
            findings.push({
              sink: 'redos',
              line: nodeLine(n),
              source: 'regex-backref-mismatch',
              sourceLine: nodeLine(n),
              path: ['replace', `$${maxRef}`],
            });
          }
        }
      }
    }
    return true;
  }, false);
}

function analyzeJsExtraPatterns(program) {
  const findings = [];
  inspectPathContainmentBody(program, 1, findings);
  walkAst(program, (fnNode) => {
    if (FN_TYPES.has(fnNode.type) && fnNode.body && fnNode.body.type === 'BlockStatement') {
      inspectPathContainmentBody(fnNode.body, nodeLine(fnNode), findings);
    }
    return true;
  }, false);
  analyzeRegexAndBackrefPatterns(program, findings);
  return findings;
}

module.exports = { analyzeJsExtraPatterns };

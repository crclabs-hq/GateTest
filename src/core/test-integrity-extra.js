'use strict';
/**
 * Extra test-integrity rules (GT-F.263): `assertion-swallowed` (KI #130) and `empty-test-table` (KI #137).
 * Walks ESTree AST via shared `acorn` + `ast-walk`; partial hunks/TS fall back to masked balanced scanning.
 */
const { maskSource } = require('./source-strip');
const { loadAcorn } = require('./js-parser-loader');
const { walkAst, walkAstSome } = require('./ast-walk');
const { prepareHunk, groupByFile, removedLineBag, consumeFromBag } = require('./test-integrity-lang');

const EXTRA_TEST_INTEGRITY_RULES = Object.freeze([
  Object.freeze({ id: 'assertion-swallowed', severity: 'error', title: 'Assertion swallowed inside try/catch' }),
  Object.freeze({ id: 'empty-test-table', severity: 'error', title: 'Empty test table runs zero test cases' }),
]);
const TITLE_BY_ID = Object.freeze(Object.fromEntries(EXTRA_TEST_INTEGRITY_RULES.map((r) => [r.id, r.title])));

const ASSERTION_RE = /(?<![\w$])expect(?:\s*\.\s*(?:soft|poll|assertions|hasAssertions))?\s*\(|(?<![\w$])assert(?:\s*\.\s*\w+)*\s*\(|\.\s*should\s*[.(]|(?<![\w$.])should(?:\s*\.\s*\w+)*\s*\(|\bt\.(?:is|not|true|false|truthy|falsy|deepEqual|notDeepEqual|throws|throwsAsync|regex|snapshot|equal|ok)\s*\(/;
const ASSERT_DECL_RE = /\b(?:function\s*\*?|class)\s+(?:expect|assert|should)\b|^\s*(?:async\s+|static\s+)*(?:expect|assert|should)\s*\([^()]*\)\s*\{\s*$/gm;
const TRY_OPEN_RE = /(?<![\w$.])try(?![\w$])\s*\{/g;
const EMPTY_EACH_RE = /(?<![\w$.])(?:it|test|describe|suite|context|specify)(?:\s*\.\s*(?:describe|concurrent|sequential|serial|parallel|only|fails|failing))*\s*\.\s*(?:each|for)\s*\(\s*\[\s*\]\s*\)/g;

const TEST_ROOTS = new Set(['it', 'test', 'describe', 'suite', 'context', 'specify']);
const TEST_CHAIN_MODS = new Set(['describe', 'concurrent', 'sequential', 'serial', 'parallel', 'only', 'fails', 'failing']);
const AVA_METHODS = new Set(['is', 'not', 'true', 'false', 'truthy', 'falsy', 'deepEqual', 'notDeepEqual', 'throws', 'throwsAsync', 'regex', 'snapshot', 'equal', 'ok']);
const LOG_OBJS = new Set(['console', 'logger', 'log', 'winston', 'pino', 'bunyan']);
const LOG_METHODS = new Set(['log', 'warn', 'error', 'info', 'debug', 'trace', 'dir', 'write', 'fatal']);
const LOG_FNS = new Set(['log', 'warn', 'error', 'info', 'debug', 'trace', 'print', 'noop']);
const FAIL_FNS = new Set(['fail', 'reject', 'done']);

const hasAssertionText = (masked) => ASSERTION_RE.test(masked.replace(ASSERT_DECL_RE, ' '));
const propName = (n) => (n && !n.computed && n.property && n.property.type === 'Identifier' ? n.property.name : null);

function memberChain(node) {
  const parts = [];
  let cur = node;
  while (cur && cur.type === 'MemberExpression') {
    const p = propName(cur);
    if (!p) return null;
    parts.unshift(p);
    cur = cur.object;
  }
  return cur && cur.type === 'Identifier' ? [cur.name, ...parts] : null;
}

function isAssertionAst(node, parent) {
  if (!node) return false;
  if (node.type === 'MemberExpression' && propName(node) === 'should') {
    return Boolean(parent && ((parent.type === 'CallExpression' && parent.callee === node)
      || (parent.type === 'MemberExpression' && parent.object === node)));
  }
  if (node.type !== 'CallExpression') return false;
  if (node.callee.type === 'Identifier') return ['expect', 'assert', 'should'].includes(node.callee.name);
  const c = memberChain(node.callee);
  if (!c) return false;
  return c[0] === 'assert' || c[0] === 'should'
    || (c[0] === 'expect' && c.length === 2 && ['soft', 'poll', 'assertions', 'hasAssertions'].includes(c[1]))
    || (c[0] === 't' && c.length === 2 && AVA_METHODS.has(c[1]));
}

function isPropagateAst(node, parent) {
  if (!node) return false;
  if (node.type === 'ThrowStatement' || isAssertionAst(node, parent)) return true;
  if (node.type !== 'CallExpression') return false;
  if (node.callee.type === 'Identifier') return FAIL_FNS.has(node.callee.name);
  const c = memberChain(node.callee);
  return Boolean(c && ((c[0] === 't' && c[1] === 'fail') || (c[0] === 'process' && c[1] === 'exit')));
}

function isLogCallAst(expr) {
  const t = expr && expr.type === 'UnaryExpression' && expr.operator === 'void' ? expr.argument : expr;
  if (!t || t.type !== 'CallExpression') return false;
  if (t.callee.type === 'Identifier') return LOG_FNS.has(t.callee.name);
  const c = memberChain(t.callee);
  return Boolean(c && ((c.length === 2 && LOG_OBJS.has(c[0]) && LOG_METHODS.has(c[1]))
    || (c.length === 3 && c[0] === 'process' && (c[1] === 'stdout' || c[1] === 'stderr') && c[2] === 'write')));
}

function swallowKindAst(block) {
  const stmts = (block && block.body) || [];
  if (stmts.length === 0) return 'empty';
  if (walkAstSome(block, isPropagateAst)) return null;
  let sawLog = false;
  for (const s of stmts) {
    if (s.type === 'EmptyStatement') continue;
    if (s.type === 'ReturnStatement') {
      const a = s.argument;
      if (!a || (a.type === 'Identifier' && a.name === 'undefined')
        || (a.type === 'Literal' && [null, true, false, 0, ''].includes(a.value))) continue;
      return null;
    }
    if (s.type === 'ExpressionStatement') {
      if (isLogCallAst(s.expression)) { sawLog = true; continue; }
      if (s.expression.type === 'UnaryExpression' && s.expression.operator === 'void' && s.expression.argument.type === 'Identifier') continue;
    }
    return null;
  }
  return sawLog ? 'log-only' : 'no-op';
}

function parseJsAst(source) {
  const acorn = loadAcorn();
  if (!acorn) return null;
  let lastErr = null;
  for (const sourceType of ['module', 'script']) {
    try {
      return acorn.parse(source, { ecmaVersion: 'latest', sourceType, allowReturnOutsideFunction: true, locations: true });
    } catch (err) {
      lastErr = err;
    }
  }
  return lastErr ? null : null;
}

function findMatching(text, openIdx, openCh, closeCh) {
  let depth = 0;
  for (let i = openIdx; i < text.length; i += 1) {
    if (text[i] === openCh) depth += 1;
    else if (text[i] === closeCh && (depth -= 1) === 0) return i;
  }
  return -1;
}

function swallowKindFromSource(catchBody) {
  const trimmed = catchBody.trim();
  if (/^[\s;]*$/.test(trimmed)) return 'empty';
  const ast = parseJsAst(`function _(){${trimmed}}`);
  const fn = ast && ast.body[0];
  return fn && fn.body ? swallowKindAst(fn.body) : null;
}

function buildTextView(maskedLines, rawLines, lineNumbers) {
  const text = maskedLines.join('\n');
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) if (text[i] === '\n') starts.push(i + 1);
  const lineIndex = (offset) => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= offset) lo = mid; else hi = mid - 1; }
    return lo;
  };
  return { text, rawText: rawLines.join('\n'), rawLines, lineNumbers, lineIndex, lineNo: (o) => lineNumbers[lineIndex(o)] || 1 };
}

function fileViews(file, group, readHead) {
  const bag = removedLineBag(group);
  const addedLines = new Set();
  const removedAtLines = new Set();
  for (const p of group) {
    for (let i = 0; i < p.size; i += 1) {
      if (p.sign[i] === '+' && !consumeFromBag(bag, p.raw[i])) addedLines.add(p.line(i));
      else if (p.sign[i] === '-') removedAtLines.add(p.line(i));
    }
  }
  if (typeof readHead === 'function') {
    try {
      const head = readHead(file);
      if (typeof head === 'string') {
        const raw = head.split(/\r?\n/);
        const masked = maskSource(head, file).split(/\r?\n/);
        const first = group[0];
        const probe = first.sign.findIndex((s) => s !== '-');
        const ln = probe >= 0 ? first.line(probe) - 1 : -1;
        if (masked.length === raw.length && (ln < 0 || (raw[ln] !== undefined && raw[ln].replace(/\r$/, '') === first.raw[probe].replace(/\r$/, '')))) {
          return { views: [buildTextView(masked, raw, raw.map((_, k) => k + 1))], addedLines, removedAtLines };
        }
      }
    } catch { /* fall back to hunk views */ } // error-ok
  }
  const views = group.map((p) => {
    const masked = [], raw = [], nums = [];
    for (let i = 0; i < p.size; i += 1) if (p.sign[i] !== '-') { masked.push(p.code[i]); raw.push(p.raw[i]); nums.push(p.line(i)); }
    return buildTextView(masked, raw, nums);
  });
  return { views, addedLines, removedAtLines };
}

function spanTouched(startLine, endLine, addedLines, removedAtLines) {
  for (let ln = startLine; ln <= endLine; ln += 1) if (addedLines.has(ln)) return true;
  if (removedAtLines && endLine > startLine) {
    for (let ln = startLine + 1; ln <= endLine; ln += 1) if (removedAtLines.has(ln)) return true;
  }
  return false;
}

function pushOnce(seen, findings, key, ruleId, file, line, snippet, detail, explanation) {
  if (seen.has(key)) return;
  seen.add(key);
  findings.push({
    ruleId, file, line, severity: 'error',
    title: `${TITLE_BY_ID[ruleId]} (${detail})`,
    explanation: `${file}:${line} — ${explanation}`,
    snippet: String(snippet || '').trim().slice(0, 160),
  });
}

const SWALLOW_MSG = (kind) => `assertion inside try is swallowed by a ${kind} catch block, so it can never fail the test. Remove the catch, rethrow the error, or use try/finally.`;
const EMPTY_TABLE_MSG = (callee) => `${callee} supplies an empty array table, so zero test cases run. Restore real test cases or remove the dead test.`;
const swallowTouched = (tryStart, catchStart, catchEnd, added, removed) => spanTouched(tryStart, catchEnd, added, null) || spanTouched(catchStart, catchEnd, added, removed);

function scanAst(file, view, ast, addedLines, removedAtLines, seen, findings) {
  const mapLine = (l) => view.lineNumbers[l - 1] || l;
  walkAst(ast, (node) => {
    if (node.type === 'TryStatement' && node.handler && walkAstSome(node.block, isAssertionAst)) {
      const kind = swallowKindAst(node.handler.body);
      const catchStart = mapLine(node.handler.loc.start.line);
      if (!kind || !swallowTouched(mapLine(node.loc.start.line), catchStart, mapLine(node.handler.loc.end.line), addedLines, removedAtLines)) return;
      pushOnce(seen, findings, `swallow:${file}:${catchStart}`, 'assertion-swallowed', file, catchStart, view.rawLines[node.handler.loc.start.line - 1], `${kind} catch`, SWALLOW_MSG(kind));
    } else if (node.type === 'CallExpression' && node.arguments[0]?.type === 'ArrayExpression' && node.arguments[0].elements.length === 0) {
      const chain = memberChain(node.callee);
      const tail = chain && chain[chain.length - 1];
      if (!chain || chain.length < 2 || (tail !== 'each' && tail !== 'for') || !TEST_ROOTS.has(chain[0]) || !chain.slice(1, -1).every((m) => TEST_CHAIN_MODS.has(m))) return;
      const sLine = mapLine(node.loc.start.line);
      if (!spanTouched(sLine, mapLine(node.loc.end.line), addedLines, removedAtLines)) return;
      const callee = `${chain.join('.')}([])`;
      pushOnce(seen, findings, `each:${file}:${sLine}`, 'empty-test-table', file, sLine, view.rawLines[node.loc.start.line - 1], callee, EMPTY_TABLE_MSG(callee));
    }
  });
}

function scanMaskedFallback(file, view, addedLines, removedAtLines, seen, findings) {
  for (const m of view.text.matchAll(TRY_OPEN_RE)) {
    const closeTry = findMatching(view.text, m.index + m[0].length - 1, '{', '}');
    if (closeTry < 0 || !hasAssertionText(view.text.slice(m.index + m[0].length, closeTry))) continue;
    let pos = closeTry + 1;
    while (pos < view.text.length && /\s/.test(view.text[pos])) pos += 1;
    if (!/^catch(?![\w$])/.test(view.text.slice(pos))) continue;
    const catchOffset = pos;
    pos += 5;
    while (pos < view.text.length && /\s/.test(view.text[pos])) pos += 1;
    if (view.text[pos] === '(') {
      pos = findMatching(view.text, pos, '(', ')');
      if (pos < 0) continue;
      pos += 1;
      while (pos < view.text.length && /\s/.test(view.text[pos])) pos += 1;
    }
    if (view.text[pos] !== '{') continue;
    const closeCatch = findMatching(view.text, pos, '{', '}');
    if (closeCatch < 0) continue;
    const kind = swallowKindFromSource(view.text.slice(pos + 1, closeCatch));
    const catchStart = view.lineNo(catchOffset);
    if (!kind || !swallowTouched(view.lineNo(m.index), catchStart, view.lineNo(closeCatch), addedLines, removedAtLines)) continue;
    pushOnce(seen, findings, `swallow:${file}:${catchStart}`, 'assertion-swallowed', file, catchStart, view.rawLines[view.lineIndex(catchOffset)], `${kind} catch`, SWALLOW_MSG(kind));
  }
  for (const m of view.text.matchAll(EMPTY_EACH_RE)) {
    const startLine = view.lineNo(m.index);
    if (!spanTouched(startLine, view.lineNo(m.index + m[0].length - 1), addedLines, removedAtLines)) continue;
    const callee = m[0].replace(/\s+/g, '');
    pushOnce(seen, findings, `each:${file}:${startLine}`, 'empty-test-table', file, startLine, view.rawLines[view.lineIndex(m.index)], callee, EMPTY_TABLE_MSG(callee));
  }
}

function judgeExtraTestIntegrity(hunks, ctx) {
  const prepared = hunks.map((h) => prepareHunk(h, ctx.isTestPath));
  const findings = [];
  const seen = new Set();
  for (const [file, group] of groupByFile(prepared)) {
    const first = group[0];
    if (!first || first.lang !== 'js' || !first.testLike || first.deletedFile) continue;
    const { views, addedLines, removedAtLines } = fileViews(file, group, ctx.readHead);
    for (const view of views) {
      const ast = parseJsAst(view.rawText);
      if (ast) scanAst(file, view, ast, addedLines, removedAtLines, seen, findings);
      else scanMaskedFallback(file, view, addedLines, removedAtLines, seen, findings);
    }
  }
  return { findings };
}

module.exports = { EXTRA_TEST_INTEGRITY_RULES, judgeExtraTestIntegrity };

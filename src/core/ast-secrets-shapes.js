'use strict';

/**
 * KI-213 identifier-keyed quiet-shape secret candidate extractor (array-join,
 * parenthesised concatenation, template literals, and ternary expressions).
 * Uses shared AST helpers from ./ast-secrets (pure static analysis, zero execution).
 */

const path = require('path');
const { isCredentialShaped } = require('./secret-value-shape');

const IDENT_SLOT_HINT_RE = /(?:api[_-]?key|apikey|secret|password|passwd|pwd|token|bearer)/i;
const IDENT_SHAPE_HINT_RE = /(?:\.join\s*\(|\(|`|\?|\bif\b[^\n]+\belse\b|\+)/;
const WRAP_NODE_TYPES = new Set(['ParenthesizedExpression', 'TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression']);
const ASSIGN_RE = /(?:^|[\s,{])([A-Za-z_$][\w$]*)\s*(?::\s*[A-Za-z_][\w.[\]|,\s]*=(?!=)|[:=](?!=))\s*(.+)$/;

function classifyIdentSlot(name) {
  if (typeof name !== 'string' || !name) return null;
  if (/(?:api[_-]?key|apikey)$/i.test(name)) return 'API Key';
  if (/(?:secret|password|passwd|pwd)(?:[_-]?key)?$/i.test(name)) return 'Password/Secret';
  return /(?:token|bearer)$/i.test(name) ? 'Token' : null;
}

const looksSecretToken = (tok) => tok.length >= 8 && (isCredentialShaped(tok) || (/[A-Za-z]/.test(tok) && /[0-9]/.test(tok)) || (/_/.test(tok) && /[A-Z]/.test(tok)));

function templateSecretTokens(cooked, hasBefore, hasAfter) {
  const parts = String(cooked || '').trim().split(/\s+/).filter(Boolean);
  const out = [];
  for (let idx = 0; idx < parts.length; idx += 1) {
    const glued = (idx === 0 && hasBefore && !/^\s/.test(cooked)) || (idx === parts.length - 1 && hasAfter && !/\s$/.test(cooked));
    const tok = parts[idx].replace(/^[[({<"']+|[.,;:)\]}"'>]+$/g, '');
    if (tok.length >= 8 && (!glued || isCredentialShaped(tok)) && looksSecretToken(tok)) out.push(tok);
  }
  return out;
}

function hasOpenParenAfterSlot(content, slotEnd, nodeStart) {
  if (typeof slotEnd !== 'number' || typeof nodeStart !== 'number' || nodeStart <= slotEnd) return false;
  const between = content.slice(slotEnd, nodeStart);
  const eq = between.lastIndexOf('=');
  return (eq >= 0 ? between.slice(eq + 1) : between).includes('(');
}

function parseBracketedQuotedList(str, openIdx) {
  if (str[openIdx] !== '[') return null;
  const items = []; let pos = openIdx + 1;
  const strRe = /\s*(['"])((?:\\.|(?!\1)[^\\])*)\1\s*/y;
  while (pos < str.length) {
    strRe.lastIndex = pos;
    const m = strRe.exec(str);
    if (!m) break;
    items.push(m[2]); pos = strRe.lastIndex;
    if (str[pos] !== ',') break;
    pos += 1;
    while (pos < str.length && /\s/.test(str[pos])) pos += 1;
    if (str[pos] === ']') break;
  }
  return (str[pos] === ']' && items.length) ? { items, end: pos + 1 } : null;
}

function scanOutsideQuotes(str, onChar) {
  const s = String(str || ''); let q = null; let depth = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (q) { if (ch === '\\') i += 1; else if (ch === q) q = null; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { q = ch; continue; }
    const hit = onChar(ch, i, depth, s);
    if (hit !== undefined) return hit;
    if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch) && depth > 0) depth -= 1;
  }
  return undefined;
}

const stripTrailingComment = (s) => { const c = scanOutsideQuotes(s, (ch, i, _, src) => (ch === '#' || (ch === '/' && src[i + 1] === '/') ? i : undefined)); return (c === undefined ? String(s || '') : String(s || '').slice(0, c)).trim(); };
const takeTopLevelExpr = (s) => { const c = scanOutsideQuotes(s, (ch, i, d, src) => (d === 0 && (',;#)]}'.includes(ch) || (ch === '/' && src[i + 1] === '/')) ? i : undefined)); return (c === undefined ? String(s || '') : String(s || '').slice(0, c)).trim(); };

const TS_TYPE_ASSERT_RE = /^(?:as|satisfies)\s+(?:const\b|[A-Za-z_$][\w$.]*(?:\s*<[^<>]*>)?(?:\[\])*(?:\s*(?:\|(?!\|)|&(?!&))\s*[A-Za-z_$][\w$.]*(?:\s*<[^<>]*>)?(?:\[\])*)*)/;
const INERT_ALT_LITERAL_RE = /^(?:None|null|undefined|False|True|false|true)$/;
const CONTINUATION_RE = /^(?:\+|\.\s*concat\b|%|['"`]|[rfbuRFBU]{1,2}['"]|\|\||&&|\?\?|[?:\\])/;

/** True when a quoted literal is continued by `[`/unmatched `(` or a trailing value-continuation operator. */
function quotedLiteralContinues(before, after, isInertAlt) {
  const pre = String(before || '');
  if (/\[/.test(pre)) return true;
  let openParens = (pre.match(/\(/g) || []).length - (pre.match(/\)/g) || []).length;
  let rest = String(after || '').replace(/\r/g, '');
  for (;;) {
    rest = rest.trimStart();
    if (rest.startsWith('/*')) { const close = rest.indexOf('*/'); if (close < 0) return true; rest = rest.slice(close + 2); continue; }
    const asM = TS_TYPE_ASSERT_RE.exec(rest);
    if (asM) { rest = rest.slice(asM[0].length); continue; }
    if (openParens > 0 && rest.startsWith(')')) { openParens -= 1; rest = rest.slice(1); continue; }
    break;
  }
  if (openParens > 0) return true;
  if (!rest || rest.startsWith('//') || rest.startsWith('#') || /^[})\],;>]/.test(rest) || rest.startsWith('/>')) return false;
  if (CONTINUATION_RE.test(rest)) return true;
  const pyTernary = /^if\b[\s\S]+?\belse\b([\s\S]*)$/.exec(rest);
  if (!pyTernary) return false;
  const alt = takeTopLevelExpr(pyTernary[1]);
  if (!alt || INERT_ALT_LITERAL_RE.test(alt)) return false;
  const qm = /^(['"])((?:\\.|(?!\1)[^\\])*)\1$/.exec(alt);
  return qm ? !(qm[2] === '' || (typeof isInertAlt === 'function' && isInertAlt(qm[2]))) : true;
}

function splitTopLevelPyTernary(s) {
  let ifPos = -1; let ifCount = 0;
  const isW = (c) => /\w|\$/.test(c || '');
  const res = scanOutsideQuotes(s, (ch, i, d, src) => {
    if (d !== 0) return undefined;
    if (ch === 'i' && src.startsWith('if', i) && !isW(src[i - 1]) && !isW(src[i + 2])) { if (ifPos < 0) ifPos = i; ifCount += 1; }
    else if (ifPos >= 0 && ch === 'e' && src.startsWith('else', i) && !isW(src[i - 1]) && !isW(src[i + 4]) && --ifCount === 0) return [src.slice(0, ifPos).trim(), src.slice(i + 4).trim()];
    return undefined;
  });
  return (res && res[0] && res[1]) ? res : null;
}

function parseLeadingArrayJoin(s) {
  if (s.startsWith('[')) {
    const list = parseBracketedQuotedList(s, 0);
    const jm = list && /^\.join\(\s*(?:(['"])([^'"]*)\1)?\s*\)/.exec(s.slice(list.end));
    if (jm) return { value: list.items.join(jm[2] ?? ','), rest: s.slice(list.end + jm[0].length) };
  }
  const m = /^(['"])([^'"]*)\1\.join\(\s*\[/.exec(s);
  const list = m && parseBracketedQuotedList(s, m[0].length - 1);
  const cm = list && /^\s*\)/.exec(s.slice(list.end));
  return cm ? { value: list.items.join(m[2]), rest: s.slice(list.end + cm[0].length) } : null;
}

function parseConcatAtom(str) {
  const s = str.trimStart();
  const openM = /^(\(*)\s*/.exec(s);
  const opens = openM[1].length;
  const inner = s.slice(openM[0].length);
  const aj = parseLeadingArrayJoin(inner);
  const qm = !aj && /^(['"])((?:\\.|(?!\1)[^\\])*)\1([\s\S]*)$/.exec(inner);
  if (!aj && !qm) return null;
  let rest = (aj ? aj.rest : qm[3]).trimStart(); let closed = 0;
  while (closed < opens && rest.startsWith(')')) { closed += 1; rest = rest.slice(1).trimStart(); }
  return closed < opens ? null : { value: aj ? aj.value : qm[2], rest };
}

function evalPlusChain(firstVal, initialRest, isParen, unclosed = 0) {
  const parts = [firstVal];
  let parens = unclosed; let rest = stripTrailingComment(initialRest); let allStatic = true;
  while (rest.startsWith('+')) {
    const atom = parseConcatAtom(rest.slice(1));
    if (!atom) { allStatic = false; break; }
    parts.push(atom.value); rest = stripTrailingComment(atom.rest);
    while (parens > 0 && rest.startsWith(')')) { parens -= 1; rest = stripTrailingComment(rest.slice(1)); }
  }
  if (allStatic && !rest && parens === 0) return [{ value: parts.join(''), via: 'concat', isWholeLiteral: true }];
  const out = isParen ? [{ value: parts.join(''), via: 'concat', isWholeLiteral: false }] : [];
  for (const p of parts) if (looksSecretToken(p.trim()) && !/\s/.test(p.trim())) out.push({ value: p, via: 'concat', isWholeLiteral: false });
  return out;
}

function evalSimpleLineExpr(raw, depth = 0) {
  const s = stripTrailingComment(raw).replace(/[;,}\]]+$/, '').trim();
  if (!s || depth > 4) return [];
  const pyTernary = splitTopLevelPyTernary(s);
  if (pyTernary) return [...evalSimpleLineExpr(pyTernary[0], depth + 1), ...evalSimpleLineExpr(pyTernary[1], depth + 1)].map((x) => ({ ...x, via: 'ternary' }));
  const aj = parseLeadingArrayJoin(s);
  if (aj) {
    const rest = stripTrailingComment(aj.rest);
    if (!rest) return [{ value: aj.value, via: 'array-join', isWholeLiteral: true }];
    if (rest.startsWith('+')) return evalPlusChain(aj.value, rest, false);
    return (looksSecretToken(aj.value.trim()) && !/\s/.test(aj.value.trim())) ? [{ value: aj.value, via: 'array-join', isWholeLiteral: false }] : [];
  }
  let m = /^(\(*)\s*(['"])((?:\\.|(?!\2)[^\\])*)\2\s*(\)*)([\s\S]*)$/.exec(s);
  if (m) {
    const isParen = m[1].length > 0 && m[4].length > 0;
    const unclosed = Math.max(0, m[1].length - m[4].length);
    const rest = stripTrailingComment(m[5]);
    if (isParen && !rest && unclosed === 0) return [{ value: m[3], via: 'paren', isWholeLiteral: true }];
    if (rest.startsWith('+')) return evalPlusChain(m[3], rest, isParen, unclosed);
  }
  m = /^`([^`]*)`/.exec(s);
  if (m) {
    const folded = m[1].replace(/\$\{\s*(['"])([^'"]*)\1\s*\}/g, '$2');
    if (!/\$\{/.test(folded)) return [{ value: folded, via: 'template', isWholeLiteral: true }];
    const out = [];
    for (const im of m[1].matchAll(/\$\{\s*(['"])([^'"]*)\1\s*\}/g)) if (im[2].length >= 8) out.push({ value: im[2], via: 'template', isWholeLiteral: false });
    for (const tok of templateSecretTokens(folded.replace(/\$\{[^}]*\}/g, ' '), false, false)) out.push({ value: tok, via: 'template', isWholeLiteral: false });
    return out;
  }
  const qIdx = !/^['"]/.test(s) ? s.indexOf('?') : -1;
  const cIdx = qIdx > 0 ? s.indexOf(':', qIdx + 1) : -1;
  if (qIdx > 0 && cIdx > qIdx) return [...evalSimpleLineExpr(s.slice(qIdx + 1, cIdx), depth + 1), ...evalSimpleLineExpr(s.slice(cIdx + 1), depth + 1)].map((x) => ({ ...x, via: 'ternary' }));
  m = /^(['"])((?:\\.|(?!\1)[^\\])*)\1$/.exec(s);
  return (m && depth > 0) ? [{ value: m[2], via: 'ternary', isWholeLiteral: true }] : [];
}

function buildIdentifierShapeFinder({ JS_TS_EXTS, lineOf, evalStaticString, parseToEstree, collectBindings, walkAst }) {
  const isSecretTok = (r) => r && looksSecretToken(r.value.trim()) && !/\s/.test(r.value.trim());

  function collectSlotCandidates(node, bindings, content, slotEnd, lineOffset, allowPlain = false, viaOverride = null, depth = 0) {
    if (!node || depth > 8) return [];
    if (WRAP_NODE_TYPES.has(node.type)) return collectSlotCandidates(node.expression, bindings, content, slotEnd, lineOffset, allowPlain, viaOverride, depth + 1);
    if (node.type === 'SequenceExpression' && node.expressions && node.expressions.length) return collectSlotCandidates(node.expressions[node.expressions.length - 1], bindings, content, slotEnd, lineOffset, true, viaOverride || 'paren', depth + 1);
    if (node.type === 'BinaryExpression' && node.operator === ',') return collectSlotCandidates(node.right, bindings, content, slotEnd, lineOffset, true, viaOverride || 'paren', depth + 1);
    const ln = lineOf(node) + lineOffset;
    if (node.type === 'ConditionalExpression') {
      return [...collectSlotCandidates(node.consequent, bindings, content, node.test && node.test.end, lineOffset, true, 'ternary', depth + 1), ...collectSlotCandidates(node.alternate, bindings, content, node.consequent && node.consequent.end, lineOffset, true, 'ternary', depth + 1)];
    }
    if (node.type === 'TemplateLiteral') {
      const via = viaOverride || 'template';
      if (!node.expressions || !node.expressions.length) {
        const q = node.quasis && node.quasis[0];
        const v = (q && q.value && (q.value.cooked ?? q.value.raw)) || '';
        return v.length >= 8 ? [{ value: v, via, isWholeLiteral: true, line: ln }] : [];
      }
      const full = evalStaticString(node, bindings);
      if (full) return full.value.length >= 8 ? [{ value: full.value, via, isWholeLiteral: true, line: ln }] : [];
      const out = [];
      for (const expr of node.expressions) out.push(...collectSlotCandidates(expr, bindings, content, expr.start, lineOffset, true, via, depth + 1));
      for (let qi = 0; qi < node.quasis.length; qi += 1) {
        const cooked = (node.quasis[qi] && node.quasis[qi].value && (node.quasis[qi].value.cooked ?? node.quasis[qi].value.raw)) || '';
        for (const tok of templateSecretTokens(cooked, qi > 0, qi < node.expressions.length)) out.push({ value: tok, via, isWholeLiteral: false, line: lineOf(node.quasis[qi]) + lineOffset });
      }
      return out;
    }
    if (node.type === 'BinaryExpression' && node.operator === '+') {
      const via = viaOverride || 'concat';
      const full = evalStaticString(node, bindings);
      if (full) return full.value.length >= 8 ? [{ value: full.value, via, isWholeLiteral: true, line: ln }] : [];
      const out = []; let leftMost = node;
      while (leftMost.type === 'BinaryExpression' && leftMost.operator === '+') leftMost = leftMost.left;
      const lRes = hasOpenParenAfterSlot(content, slotEnd, leftMost.start) && evalStaticString(leftMost, bindings);
      if (lRes && lRes.value.length >= 8) out.push({ value: lRes.value, via, isWholeLiteral: false, line: ln });
      const stack = [node];
      while (stack.length) {
        const cur = stack.pop();
        if (cur && cur.type === 'BinaryExpression' && cur.operator === '+') { stack.push(cur.right, cur.left); continue; }
        const r = evalStaticString(cur, bindings);
        if (isSecretTok(r)) out.push({ value: r.value, via, isWholeLiteral: false, line: lineOf(cur) + lineOffset });
      }
      return out;
    }
    if (node.type === 'CallExpression') {
      const full = evalStaticString(node, bindings);
      if (full) return full.value.length >= 8 ? [{ value: full.value, via: viaOverride || full.via, isWholeLiteral: true, line: ln }] : [];
      if (node.callee && node.callee.type === 'MemberExpression' && node.callee.object && node.callee.object.type === 'ArrayExpression') {
        const out = [];
        for (const el of node.callee.object.elements || []) {
          const r = evalStaticString(el, bindings);
          if (isSecretTok(r)) out.push({ value: r.value, via: viaOverride || 'array-join', isWholeLiteral: false, line: lineOf(el) + lineOffset });
        }
        return out;
      }
      return [];
    }
    if (node.type === 'Literal' && typeof node.value === 'string' && !node.regex) {
      const isParen = hasOpenParenAfterSlot(content, slotEnd, node.start);
      if ((allowPlain || isParen) && node.value.length >= 8) return [{ value: node.value, via: viaOverride || (isParen ? 'paren' : 'literal'), isWholeLiteral: true, line: ln }];
    }
    return [];
  }

  function slotAssignmentOf(node, lineOffset) {
    const colOf = (n) => (n && n.loc && n.loc.start.column) || 0;
    const keyName = (k, computed) => (!computed && k && k.type === 'Identifier' ? k.name : (k && k.type === 'Literal' && typeof k.value === 'string' ? k.value : null));
    if (node.type === 'VariableDeclarator' && node.id && node.id.type === 'Identifier' && node.init) return { name: node.id.name, rhs: node.init, slotEnd: node.id.end, assignLine: lineOf(node) + lineOffset, col: colOf(node.id) };
    if (node.type === 'AssignmentExpression' && node.operator === '=' && node.left && node.right) {
      const name = node.left.type === 'Identifier' ? node.left.name : (node.left.type === 'MemberExpression' ? keyName(node.left.property, node.left.computed) : null);
      return name ? { name, rhs: node.right, slotEnd: node.left.end, assignLine: lineOf(node) + lineOffset, col: colOf(node.left.type === 'MemberExpression' ? node.left.property : node.left) } : null;
    }
    if ((node.type === 'Property' || node.type === 'PropertyDefinition') && node.key && node.value) {
      const name = keyName(node.key, node.computed);
      return name ? { name, rhs: node.value, slotEnd: node.key.end, assignLine: lineOf(node) + lineOffset, col: colOf(node.key) } : null;
    }
    return null;
  }

  return function findIdentifierShapeCandidates(filePath, content, options = {}) {
    if (!content || !IDENT_SLOT_HINT_RE.test(content) || !IDENT_SHAPE_HINT_RE.test(content)) return [];
    const ext = path.extname(String(filePath || '')).toLowerCase();
    const lines = content.split(/\r?\n/);
    const out = [];
    if (JS_TS_EXTS.has(ext)) {
      let ast = parseToEstree(filePath, content, options.parseIndex); let src = content; let lineOffset = 0;
      if (!ast) { src = `const __gt_obj = {\n${content}\n};`; ast = parseToEstree(filePath, src, null); lineOffset = -1; }
      if (ast) {
        const bindings = collectBindings(ast, src.split(/\r?\n/));
        walkAst(ast, (node) => {
          const slot = slotAssignmentOf(node, lineOffset);
          const type = slot && classifyIdentSlot(slot.name);
          if (!type) return;
          const beforeSlot = (lines[slot.assignLine - 1] || '').slice(0, slot.col);
          for (const c of collectSlotCandidates(slot.rhs, bindings, src, slot.slotEnd, lineOffset)) {
            if (c.line >= 1 && c.line <= lines.length) out.push({ ...c, identifier: slot.name, type, assignLine: slot.assignLine, col: slot.col, beforeSlot });
          }
        });
        return out;
      }
    }
    for (let i = 0; i < lines.length; i += 1) {
      const m = ASSIGN_RE.exec(lines[i]);
      const type = m && classifyIdentSlot(m[1]);
      if (!type) continue;
      const col = lines[i].indexOf(m[1], m.index);
      const beforeSlot = lines[i].slice(0, Math.max(0, col));
      for (const c of evalSimpleLineExpr(m[2])) {
        if (c.value && c.value.length >= 8) out.push({ ...c, identifier: m[1], type, line: i + 1, assignLine: i + 1, col, beforeSlot });
      }
    }
    return out;
  };
}

function extractQuotedSlot(scanLine, m) {
  const quote = (m[0].match(/(['"])[^'"]*$/) || [])[1];
  if (!quote) return null;
  const rest = scanLine.slice(m.index + m[0].length);
  const end = rest.indexOf(quote);
  if (end < 0) return null;
  const openInMatch = m[0].lastIndexOf(quote);
  const assignAt = Math.max(m[0].lastIndexOf(':', openInMatch), m[0].lastIndexOf('=', openInMatch));
  const before = (scanLine.slice(0, m.index).match(/[\w$]*$/) || [''])[0];
  return { identifier: before + m[0].match(/^[\w$]*/)[0], value: m[0].slice(openInMatch + 1) + rest.slice(0, end), beforeQuote: assignAt >= 0 ? m[0].slice(assignAt + 1, openInMatch) : '', afterQuote: rest.slice(end + 1) };
}

module.exports = { buildIdentifierShapeFinder, extractQuotedSlot, quotedLiteralContinues };

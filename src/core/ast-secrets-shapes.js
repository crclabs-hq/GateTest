'use strict';

/**
 * KI-213 identifier-keyed quiet-shape secret candidate extractor (array-join,
 * parenthesised concatenation, template literals, and ternary expressions).
 * Uses shared AST helpers from ./ast-secrets (pure static analysis, zero execution).
 */

const path = require('path');
const { isCredentialShaped } = require('./secret-value-shape');

const IDENT_SLOT_HINT_RE = /(?:api[_-]?key|apikey|secret|password|passwd|pwd|token|bearer)/i;
const IDENT_SHAPE_HINT_RE = /(?:\.join\s*\(|\(|`|\?|\bif\b[^\n]+\belse\b)/;
const WRAP_NODE_TYPES = new Set(['ParenthesizedExpression', 'TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression']);
const ASSIGN_RE = /(?:^|[\s,{])([A-Za-z_$][\w$]*)\s*(?::\s*[A-Za-z_][\w.[\]|,\s]*=(?!=)|[:=](?!=))\s*(.+)$/;

function classifyIdentSlot(name) {
  if (typeof name !== 'string' || !name) return null;
  if (/(?:api[_-]?key|apikey)$/i.test(name)) return 'API Key';
  if (/(?:secret|password|passwd|pwd)(?:[_-]?key)?$/i.test(name)) return 'Password/Secret';
  if (/(?:token|bearer)$/i.test(name)) return 'Token';
  return null;
}

const looksSecretToken = (tok) => tok.length >= 8
  && (isCredentialShaped(tok) || (/[A-Za-z]/.test(tok) && /[0-9]/.test(tok)) || (/_/.test(tok) && /[A-Z]/.test(tok)));

function templateSecretTokens(cooked, hasBefore, hasAfter) {
  const parts = String(cooked || '').trim().split(/\s+/).filter(Boolean);
  const out = [];
  for (let idx = 0; idx < parts.length; idx += 1) {
    const glued = (idx === 0 && hasBefore && !/^\s/.test(cooked)) || (idx === parts.length - 1 && hasAfter && !/\s$/.test(cooked));
    const tok = parts[idx].replace(/^[[({<"']+|[.,;:)\]}"'>]+$/g, '');
    if (tok.length < 8 || (glued && !isCredentialShaped(tok))) continue;
    if (looksSecretToken(tok)) out.push(tok);
  }
  return out;
}

function parseQuotedList(str) {
  const items = [];
  const re = /\s*(['"])((?:\\.|(?!\1)[^\\])*)\1\s*(?:,|$)/g;
  let pos = 0;
  while (pos < str.length) {
    re.lastIndex = pos;
    const m = re.exec(str);
    if (!m || m.index !== pos) return null;
    items.push(m[2]);
    pos = re.lastIndex;
  }
  return items.length ? items : null;
}

function evalSimpleLineExpr(raw, depth = 0) {
  const s = String(raw || '').trim().replace(/[;,}\]]+$/, '').trim();
  if (!s || depth > 4) return [];
  let m = /^\[\s*([^\]]+)\s*\]\.join\(\s*(?:(['"])([^'"]*)\2)?\s*\)/.exec(s);
  if (m) { const p = parseQuotedList(m[1]); if (p) return [{ value: p.join(m[3] ?? ','), via: 'array-join', isWholeLiteral: true }]; }
  m = /^(['"])([^'"]*)\1\.join\(\s*\[\s*([^\]]+)\s*\]\s*\)/.exec(s);
  if (m) { const p = parseQuotedList(m[3]); if (p) return [{ value: p.join(m[2]), via: 'array-join', isWholeLiteral: true }]; }
  m = /^\(+\s*(['"])([^'"]*)\1\s*\)+([\s\S]*)$/.exec(s);
  if (m) {
    let val = m[2]; let rest = m[3].trim();
    if (!rest) return [{ value: val, via: 'paren', isWholeLiteral: true }];
    let allStatic = true;
    while (rest.startsWith('+')) {
      const next = /^\+\s*\(*(['"])([^'"]*)\1\)*([\s\S]*)$/.exec(rest);
      if (!next) { allStatic = false; break; }
      val += next[2]; rest = next[3].trim();
    }
    return [{ value: val, via: 'concat', isWholeLiteral: allStatic && !rest }];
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
  m = /^(.+?)\s+\bif\b\s+.+?\s+\belse\b\s+(.+)$/.exec(s);
  if (m) return [...evalSimpleLineExpr(m[1], depth + 1), ...evalSimpleLineExpr(m[2], depth + 1)].map((x) => ({ ...x, via: 'ternary' }));
  const qIdx = !/^['"]/.test(s) ? s.indexOf('?') : -1;
  const cIdx = qIdx > 0 ? s.indexOf(':', qIdx + 1) : -1;
  if (qIdx > 0 && cIdx > qIdx) {
    return [...evalSimpleLineExpr(s.slice(qIdx + 1, cIdx), depth + 1), ...evalSimpleLineExpr(s.slice(cIdx + 1), depth + 1)].map((x) => ({ ...x, via: 'ternary' }));
  }
  m = /^(['"])([^'"]*)\1$/.exec(s);
  return (m && depth > 0) ? [{ value: m[2], via: 'ternary', isWholeLiteral: true }] : [];
}

function buildIdentifierShapeFinder({ JS_TS_EXTS, lineOf, evalStaticString, parseToEstree, collectBindings, walkAst }) {
  function collectSlotCandidates(node, bindings, content, slotEnd, lineOffset, allowPlain = false, viaOverride = null, depth = 0) {
    if (!node || depth > 8) return [];
    if (WRAP_NODE_TYPES.has(node.type)) {
      return collectSlotCandidates(node.expression, bindings, content, slotEnd, lineOffset, allowPlain, viaOverride, depth + 1);
    }
    if (node.type === 'SequenceExpression' && node.expressions && node.expressions.length) {
      return collectSlotCandidates(node.expressions[node.expressions.length - 1], bindings, content, slotEnd, lineOffset, true, viaOverride || 'paren', depth + 1);
    }
    const ln = lineOf(node) + lineOffset;
    if (node.type === 'ConditionalExpression') {
      return [
        ...collectSlotCandidates(node.consequent, bindings, content, node.test && node.test.end, lineOffset, true, 'ternary', depth + 1),
        ...collectSlotCandidates(node.alternate, bindings, content, node.consequent && node.consequent.end, lineOffset, true, 'ternary', depth + 1),
      ];
    }
    if (node.type === 'TemplateLiteral') {
      if (!node.expressions || node.expressions.length === 0) {
        const q = node.quasis && node.quasis[0];
        const v = (q && q.value && (q.value.cooked ?? q.value.raw)) || '';
        return v.length >= 8 ? [{ value: v, via: viaOverride || 'template', isWholeLiteral: true, line: ln }] : [];
      }
      const full = evalStaticString(node, bindings);
      if (full) return full.value.length >= 8 ? [{ value: full.value, via: viaOverride || 'template', isWholeLiteral: true, line: ln }] : [];
      const out = [];
      for (const expr of node.expressions) {
        for (const sub of collectSlotCandidates(expr, bindings, content, expr.start, lineOffset, true, viaOverride || 'template', depth + 1)) out.push(sub);
      }
      for (let qi = 0; qi < node.quasis.length; qi += 1) {
        const cooked = (node.quasis[qi] && node.quasis[qi].value && (node.quasis[qi].value.cooked ?? node.quasis[qi].value.raw)) || '';
        for (const tok of templateSecretTokens(cooked, qi > 0, qi < node.expressions.length)) {
          out.push({ value: tok, via: viaOverride || 'template', isWholeLiteral: false, line: lineOf(node.quasis[qi]) + lineOffset });
        }
      }
      return out;
    }
    if (node.type === 'BinaryExpression' && node.operator === '+') {
      const full = evalStaticString(node, bindings);
      if (full) return full.value.length >= 8 ? [{ value: full.value, via: viaOverride || 'concat', isWholeLiteral: true, line: ln }] : [];
      const out = [];
      let leftMost = node;
      while (leftMost.type === 'BinaryExpression' && leftMost.operator === '+') leftMost = leftMost.left;
      const isLeftParen = typeof slotEnd === 'number' && typeof leftMost.start === 'number' && content.slice(slotEnd, leftMost.start).includes('(');
      const lRes = evalStaticString(leftMost, bindings);
      if (isLeftParen && lRes && lRes.value.length >= 8) out.push({ value: lRes.value, via: viaOverride || 'concat', isWholeLiteral: false, line: ln });
      const stack = [node];
      while (stack.length) {
        const cur = stack.pop();
        if (cur && cur.type === 'BinaryExpression' && cur.operator === '+') { stack.push(cur.right, cur.left); continue; }
        const r = evalStaticString(cur, bindings);
        if (r && looksSecretToken(r.value.trim()) && !/\s/.test(r.value.trim())) {
          out.push({ value: r.value, via: viaOverride || 'concat', isWholeLiteral: false, line: lineOf(cur) + lineOffset });
        }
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
          if (r && looksSecretToken(r.value.trim()) && !/\s/.test(r.value.trim())) {
            out.push({ value: r.value, via: viaOverride || 'array-join', isWholeLiteral: false, line: lineOf(el) + lineOffset });
          }
        }
        return out;
      }
      return [];
    }
    if (node.type === 'Literal' && typeof node.value === 'string' && !node.regex) {
      const isParen = typeof slotEnd === 'number' && typeof node.start === 'number' && content.slice(slotEnd, node.start).includes('(');
      if ((allowPlain || isParen) && node.value.length >= 8) {
        return [{ value: node.value, via: viaOverride || (isParen ? 'paren' : 'literal'), isWholeLiteral: true, line: ln }];
      }
    }
    return [];
  }

  function slotAssignmentOf(node, lineOffset) {
    if (node.type === 'VariableDeclarator' && node.id && node.id.type === 'Identifier' && node.init) {
      return { name: node.id.name, rhs: node.init, slotEnd: node.id.end, assignLine: lineOf(node) + lineOffset, col: (node.id.loc && node.id.loc.start.column) || 0 };
    }
    if (node.type === 'AssignmentExpression' && node.operator === '=' && node.left && node.right) {
      let name = null; let col = 0;
      if (node.left.type === 'Identifier') { name = node.left.name; col = (node.left.loc && node.left.loc.start.column) || 0; }
      else if (node.left.type === 'MemberExpression') {
        if (!node.left.computed && node.left.property && node.left.property.type === 'Identifier') name = node.left.property.name;
        else if (node.left.computed && node.left.property && node.left.property.type === 'Literal' && typeof node.left.property.value === 'string') name = node.left.property.value;
        col = (node.left.property && node.left.property.loc && node.left.property.loc.start.column) || 0;
      }
      return name ? { name, rhs: node.right, slotEnd: node.left.end, assignLine: lineOf(node) + lineOffset, col } : null;
    }
    if ((node.type === 'Property' || node.type === 'PropertyDefinition') && node.key && node.value) {
      const name = (!node.computed && node.key.type === 'Identifier') ? node.key.name
        : (node.key.type === 'Literal' && typeof node.key.value === 'string' ? node.key.value : null);
      return name ? { name, rhs: node.value, slotEnd: node.key.end, assignLine: lineOf(node) + lineOffset, col: (node.key.loc && node.key.loc.start.column) || 0 } : null;
    }
    return null;
  }

  return function findIdentifierShapeCandidates(filePath, content, options = {}) {
    if (!content || !IDENT_SLOT_HINT_RE.test(content) || !IDENT_SHAPE_HINT_RE.test(content)) return [];
    const ext = path.extname(String(filePath || '')).toLowerCase();
    const lines = content.split(/\r?\n/);
    const out = [];
    if (JS_TS_EXTS.has(ext)) {
      let ast = parseToEstree(filePath, content, options.parseIndex);
      let src = content;
      let lineOffset = 0;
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

module.exports = { buildIdentifierShapeFinder };

'use strict';

/** Shared real-world SSRF FP-guard helpers (Wave 24 / P2.1x) for ssrf.js & ast-ssrf.js. */
const FIXED_ORIGIN_PREFIX_RE = /^[\s(]*['"`]https?:\/\/[^/'"`$\s\\]+[/?#]/;
const FIXED_ORIGIN_DECL_INIT_RE = /^['"`]https?:\/\/[^/'"`$\s\\]+[/?#][^'"`$]*['"`]\s*;?$/;
const POST_PATH_TEMPLATE_RE = /^[\s(]*`\$\{(?:(?!\b(?:req|request|ctx|event)\.(?:body|query|params|headers|rawBody)\b)[^}])+\}\/[^`]*\$\{/;
const URL_PASSTHROUGH_CALL_RE = /^[\s(]*(?:await\s+)?(?:new\s+URL|String|encodeURI|decodeURI|decodeURIComponent)\s*\(/;
const HELPER_WRAP_RE = /^[\s(]*(?:await\s+)?[A-Za-z_$][\w$.]*\s*\(/;
const HOST_PIN_REGEX_TEST_RE = /^\/(\^https\?:\\\/\\\/[A-Za-z0-9_.\-\\w[\]+]+\\\/[^/]*)\/[a-z]*\s*\.\s*test\s*\(/;
const HOST_PIN_REGEX_PATTERN_RE = /^\^https\?:\\\/\\\/[A-Za-z0-9_.\-\\w[\]+]+\\\//;

function trackFixedOriginVar(codeLine, rawLine, fixedOriginVars) {
  const fixedDecl = codeLine.match(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/);
  if (fixedDecl) {
    const eqIdx = rawLine.indexOf('=');
    const rawInit = eqIdx >= 0 ? rawLine.slice(eqIdx + 1).trim() : '';
    if (FIXED_ORIGIN_DECL_INIT_RE.test(rawInit)) fixedOriginVars.add(fixedDecl[1]);
    else fixedOriginVars.delete(fixedDecl[1]);
    return;
  }
  const reassign = codeLine.match(/\b([A-Za-z_$][\w$]*)\s*(?<![=!<>])=(?!=)/);
  if (reassign) fixedOriginVars.delete(reassign[1]);
}

function hasFixedOriginPrefix(rawText, fixedOriginVars = null, codeText = '') {
  const unwrapped = String(rawText || '').replace(/^[\s(]*\{\s*(?:url|uri|href)\s*:\s*/, '');
  if (FIXED_ORIGIN_PREFIX_RE.test(unwrapped) || POST_PATH_TEMPLATE_RE.test(unwrapped)) return true;
  if (fixedOriginVars && fixedOriginVars.size > 0) {
    const m = String(codeText || '').replace(/^[\s(]*\{\s*(?:url|uri|href)\s*:\s*/, '').match(/^[\s(]*([A-Za-z_$][\w$]*)\s*\+/);
    if (m && fixedOriginVars.has(m[1])) return true;
  }
  return false;
}

const isHelperWrappedExpr = (codeExpr) => HELPER_WRAP_RE.test(codeExpr) && !URL_PASSTHROUGH_CALL_RE.test(codeExpr);
const isHostPinRegexTest = (rawCore, core, mentionRe) => HOST_PIN_REGEX_TEST_RE.test(rawCore) && mentionRe.test(core);

function matchInlineArrayAllowlist(core, matchClose, maxSpanLines, mentionRe) {
  const arrCall = core.match(/^\[([^\]]*)\]\s*\.\s*(has|includes|some)\s*\(/);
  if (!arrCall) return null;
  const open = core.indexOf('(', arrCall[0].length - 1);
  const close = matchClose(core, open, maxSpanLines);
  return !mentionRe.test(arrCall[1]) && mentionRe.test(core.slice(open + 1, close < 0 ? core.length : close));
}

function allOrDisjunctsAllowed(cond, atoms) {
  if (!cond.includes('||') || cond.includes('&&')) return false;
  const parts = cond.split('||');
  return parts.length >= 2 && atoms.length === parts.length && atoms.every((a) => a.allowed);
}

function leadingStaticPrefix(node, staticStrings = null) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'Identifier' && staticStrings && staticStrings.has(node.name)) return staticStrings.get(node.name);
  if (node.type === 'TemplateLiteral' && !(node.expressions || []).length && node.quasis && node.quasis[0]) return node.quasis[0].value.cooked ?? node.quasis[0].value.raw ?? '';
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const lp = leadingStaticPrefix(node.left, staticStrings);
    if (lp === null) return null;
    const rp = leadingStaticPrefix(node.right, staticStrings);
    return rp !== null ? lp + rp : lp;
  }
  return null;
}

function collectStaticStrings(program) {
  const map = new Map();
  for (const s of (program && program.body) || []) {
    if (s && s.type === 'VariableDeclaration') {
      for (const d of s.declarations || []) {
        if (d && d.id && d.id.type === 'Identifier' && d.init && d.init.type === 'Literal' && typeof d.init.value === 'string') map.set(d.id.name, d.init.value);
      }
    }
  }
  return map;
}

function isAstInlineArrayAllowlist(node) {
  const cal = node && node.callee;
  if (!cal || cal.type !== 'MemberExpression' || !cal.object || cal.object.type !== 'ArrayExpression' || cal.computed) return false;
  if (!cal.property || !/^(?:includes|some)$/.test(cal.property.name || '')) return false;
  const els = cal.object.elements || [];
  return els.length > 0 && els.every((el) => el && el.type === 'Literal' && typeof el.value === 'string');
}

function isAstHostPinRegexTest(node, last) {
  const obj = node && node.callee && node.callee.type === 'MemberExpression' && node.callee.object;
  return Boolean(last === 'test' && obj && obj.type === 'Literal' && obj.regex && HOST_PIN_REGEX_PATTERN_RE.test(obj.regex.pattern || ''));
}

module.exports = {
  trackFixedOriginVar, hasFixedOriginPrefix, isHelperWrappedExpr, isHostPinRegexTest,
  matchInlineArrayAllowlist, allOrDisjunctsAllowed, leadingStaticPrefix, collectStaticStrings,
  isAstInlineArrayAllowlist, isAstHostPinRegexTest,
};

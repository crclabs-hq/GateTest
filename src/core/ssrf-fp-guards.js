'use strict';

/** Shared real-world SSRF FP-guard helpers (Wave 24 / P2.1x) for ssrf.js & ast-ssrf.js. */
const FIXED_ORIGIN_PREFIX_RE = /^[\s(]*['"`]https?:\/\/[^/'"`$\s\\]+[/?#]/;
const FIXED_ORIGIN_DECL_INIT_RE = /^['"`]https?:\/\/[^/'"`$\s\\]+[/?#][^'"`$]*['"`]\s*;?$/;
const POST_PATH_TEMPLATE_RE = /^[\s(]*`\$\{([^}]+)\}\/[^`]*\$\{/;
const REQ_HOLE_RE = /\b(?:req|request|ctx|event)\.(?:body|query|params|headers|rawBody)\b/;
const HELPER_WRAP_RE = /^[\s(]*(?:await\s+)?([A-Za-z_$][\w$.]*)\s*\(/;
const URL_PASSTHROUGH_CALLEE_RE = /^(?:(?:url|URL)\.(?:format|parse|resolve)|String|encodeURI|decodeURI|decodeURIComponent)$/;
const REQ_RECEIVER_RE = /^(?:req|request|ctx|event)\.(?:body|query|params|headers|rawBody)(?:\.|$)/;
const STRING_PASSTHROUGH_METHOD_RE = /\.(?:trim|trimStart|trimEnd|toString|valueOf|toLowerCase|toUpperCase)$/;
const HOST_PIN_REGEX_LITERAL_RE = /^\/((?:\\.|[^/\\\n])+)\/([a-z]*)\s*\.\s*test\s*\(/;
const HOST_PIN_SCHEME_RE = /^\^https\??:\\\/\\\//;
const HOST_PIN_SUB_BARE_RE = /^(?:\\w|\[(?:[A-Za-z0-9_-]|\\[wd])+\])(?:\+|\{\d+(?:,\d*)?\})\\\./;
const HOST_PIN_SUB_GROUP_RE = /^\((?:\?:)?(?:\\w|\[(?:[A-Za-z0-9_-]|\\[wd])+\])(?:\+|\{\d+(?:,\d*)?\})\\\.\)[?*]?/;
const HOST_PIN_LITERAL_DOMAIN_RE = /^(?:[A-Za-z0-9][A-Za-z0-9-]*\\\.)+[A-Za-z]{2,}$/;
const SCHEME_ONLY_EL_RE = /^(?:https?|ftp|wss?|file|data)(?::(?:\/\/)?)?$/i;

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

function hasFixedOriginPrefix(rawText, fixedOriginVars = null, codeText = '', isTainted = null) {
  const unwrapped = String(rawText || '').replace(/^[\s(]*\{\s*(?:url|uri|href)\s*:\s*/, '');
  if (FIXED_ORIGIN_PREFIX_RE.test(unwrapped)) return true;
  const tm = POST_PATH_TEMPLATE_RE.exec(unwrapped);
  if (tm) {
    const hole = tm[1];
    const holeTainted = REQ_HOLE_RE.test(hole)
      || (typeof isTainted === 'function' && (hole.match(/[A-Za-z_$][\w$]*/g) || []).some((id) => isTainted(id)));
    if (!holeTainted) return true;
  }
  if (fixedOriginVars && fixedOriginVars.size > 0) {
    const m = String(codeText || '').replace(/^[\s(]*\{\s*(?:url|uri|href)\s*:\s*/, '').match(/^[\s(]*([A-Za-z_$][\w$]*)\s*\+/);
    if (m && fixedOriginVars.has(m[1])) return true;
  }
  return false;
}

function isHelperWrappedExpr(codeExpr) {
  const raw = String(codeExpr || '');
  if (/^[\s(]*(?:await\s+)?new\s+URL\s*\(/.test(raw)) return false;
  const m = HELPER_WRAP_RE.exec(raw);
  if (!m) return false;
  const callee = m[1];
  return !URL_PASSTHROUGH_CALLEE_RE.test(callee) && !REQ_RECEIVER_RE.test(callee) && !STRING_PASSTHROUGH_METHOD_RE.test(callee);
}

function hasTopLevelAlternation(pattern) {
  let depth = 0, inClass = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '\\') { i += 1; continue; }
    if (ch === '[') { inClass = true; continue; }
    if (ch === ']') { inClass = false; continue; }
    if (inClass) continue;
    if (ch === '(') depth += 1;
    else if (ch === ')' && depth > 0) depth -= 1;
    else if (ch === '|' && depth === 0) return true;
  }
  return false;
}

function isPinnedHostRegexPattern(pattern) {
  if (typeof pattern !== 'string' || hasTopLevelAlternation(pattern)) return false;
  const sm = HOST_PIN_SCHEME_RE.exec(pattern);
  if (!sm) return false;
  const afterScheme = pattern.slice(sm[0].length);
  const slashIdx = afterScheme.indexOf('\\/');
  if (slashIdx <= 0) return false;
  const afterSlash = afterScheme.slice(slashIdx + 2);
  if (/^[?*]|^\{0+\b/.test(afterSlash)) return false;
  let host = afterScheme.slice(0, slashIdx);
  for (let i = 0; i < host.length; i += 1) {
    if (host[i] === '\\') { i += 1; continue; }
    if (host[i] === '.') return false;
  }
  for (let k = 0; k < 2; k += 1) {
    const sub = HOST_PIN_SUB_GROUP_RE.exec(host) || HOST_PIN_SUB_BARE_RE.exec(host);
    if (!sub) break;
    host = host.slice(sub[0].length);
  }
  return HOST_PIN_LITERAL_DOMAIN_RE.test(host);
}

function isHostPinRegexTest(rawCore, core, mentionRe) {
  const m = HOST_PIN_REGEX_LITERAL_RE.exec(String(rawCore || ''));
  if (!m || m[2].includes('m') || !isPinnedHostRegexPattern(m[1])) return false;
  const c = String(core || '');
  const open = m[0].length - 1;
  if (open >= c.length) return false;
  let depth = 1, end = c.length;
  for (let i = open + 1; i < c.length; i += 1) {
    if (c[i] === '(') depth += 1;
    else if (c[i] === ')' && --depth === 0) { end = i; break; }
  }
  if (end < c.length && c.slice(end + 1).trim() !== '') return false;
  return mentionRe.test(c.slice(open + 1, end));
}

function isSchemeOnlyRawArray(rawItemsText) {
  const rawItems = String(rawItemsText || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (rawItems.length === 0) return false;
  const strings = [];
  for (const item of rawItems) {
    const m = /^(['"`])([^'"`]*)\1$/.exec(item);
    if (!m) return false;
    strings.push(m[2].trim());
  }
  return strings.length > 0 && strings.every((s) => SCHEME_ONLY_EL_RE.test(s));
}

function matchInlineArrayAllowlist(core, matchClose, maxSpanLines, mentionRe, rawCore = core, schemes = null) {
  const arrCall = core.match(/^\[([^\]]*)\]\s*\.\s*(has|includes|some)\s*\(/);
  if (!arrCall) return null;
  const open = core.indexOf('(', arrCall[0].length - 1);
  const close = matchClose(core, open, maxSpanLines);
  const arg = core.slice(open + 1, close < 0 ? core.length : close);
  if (mentionRe.test(arrCall[1]) || !mentionRe.test(arg)) return false;
  if (/\.protocol\b/.test(arg)) return false;
  if (schemes && schemes.size > 0 && (arg.match(/[A-Za-z_$][\w$]*/g) || []).some((tok) => schemes.has(tok))) return false;
  const rawArr = String(rawCore || '').match(/^\[([^\]]*)\]\s*\.\s*(?:has|includes|some)\s*\(/);
  if (rawArr && isSchemeOnlyRawArray(rawArr[1])) return false;
  return true;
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
    if (s && s.type === 'VariableDeclaration' && s.kind === 'const') {
      for (const d of s.declarations || []) {
        if (d && d.id && d.id.type === 'Identifier' && d.init && d.init.type === 'Literal' && typeof d.init.value === 'string') map.set(d.id.name, d.init.value);
      }
    }
  }
  return map;
}

function unshadowedStaticStrings(fnNode, baseStatics, bindPatternNames) {
  if (!baseStatics || baseStatics.size === 0 || !fnNode) return baseStatics;
  const shadowed = new Set();
  for (const p of fnNode.params || []) for (const n of bindPatternNames(p)) shadowed.add(n);
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node !== fnNode && (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression')) {
      if (node.type === 'FunctionDeclaration' && node.id && node.id.name) shadowed.add(node.id.name);
      return;
    }
    if (node.type === 'VariableDeclarator' && node.id) { for (const n of bindPatternNames(node.id)) shadowed.add(n); }
    else if (node.type === 'CatchClause' && node.param) { for (const n of bindPatternNames(node.param)) shadowed.add(n); }
    for (const k of Object.keys(node)) {
      if (k === 'loc' || k === 'range') continue;
      const v = node[k];
      if (Array.isArray(v)) { for (const c of v) walk(c); }
      else if (v && typeof v === 'object' && v.type) walk(v);
    }
  };
  walk(fnNode.body);
  if (shadowed.size === 0) return baseStatics;
  const out = new Map();
  for (const [k, v] of baseStatics) if (!shadowed.has(k)) out.set(k, v);
  return out;
}

function isAstInlineArrayAllowlist(node) {
  const cal = node && node.callee;
  if (!cal || cal.type !== 'MemberExpression' || !cal.object || cal.object.type !== 'ArrayExpression' || cal.computed) return false;
  if (!cal.property || !/^(?:includes|some)$/.test(cal.property.name || '')) return false;
  const els = cal.object.elements || [];
  if (els.length === 0 || !els.every((el) => el && el.type === 'Literal' && typeof el.value === 'string')) return false;
  return !els.every((el) => SCHEME_ONLY_EL_RE.test(el.value.trim()));
}

function isAstHostPinRegexTest(node) {
  const cal = node && node.callee;
  if (!cal || cal.type !== 'MemberExpression' || cal.computed || !cal.property || cal.property.name !== 'test') return false;
  const obj = cal.object;
  if (!obj || obj.type !== 'Literal' || !obj.regex) return false;
  if (String(obj.regex.flags || '').includes('m')) return false;
  return isPinnedHostRegexPattern(obj.regex.pattern || '');
}

module.exports = {
  trackFixedOriginVar, hasFixedOriginPrefix, isHelperWrappedExpr, isHostPinRegexTest,
  matchInlineArrayAllowlist, allOrDisjunctsAllowed, leadingStaticPrefix, collectStaticStrings,
  unshadowedStaticStrings, isAstInlineArrayAllowlist, isAstHostPinRegexTest, isPinnedHostRegexPattern,
};

'use strict';

/**
 * Pure Rust attribute, `unimplemented!(...)` message, and mock-`impl` target
 * classifiers operating on token slices from `rust-ast-lexer.js`.
 *
 * Strictly O(N) / O(1)-bounded lookahead, zero backtracking regexes.
 */

const TEST_ATTR_NAMES = new Set(['test', 'bench', 'rstest', 'wasm_bindgen_test', 'test_case']);
const PLATFORM_CFG_ATOMS = new Set(['unix', 'windows', 'wasm']);
const ALLOW_ATTR_NAMES = new Set(['allow', 'expect']);
const IMPL_PREV_PUNCT = new Set(['{', '}', ';', ']']);
const IMPL_PREV_KW = new Set(['unsafe', 'default']);
const MOCK_TYPE_RE = /^(?:Mock|Fake|Dummy)(?:[A-Z0-9_]|$)|[a-z0-9](?:Mock|Fake|Dummy)$/;

// Linear-time (disjoint character classes, zero nested backtracking) message classifiers.
const UNFINISHED_MSG_RE = /\b(?:yet|later|for\s+now|implement|unimplemented|not\s+implemented|todo|fixme|temporar(?:y|ily)|wip|coming\s+soon)\b/i;
const UNSUPPORTED_MSG_RE = /\bunsupported\b|\bnot\s+supported\b|\bno\s+longer\s+supported\b|\b(?:does|do|did)(?:n't|\s+not)\s+support\b|\bnot\s+available\b|\bunavailable\b|\bonly\s+(?:supported|available)\s+(?:on|for|in|with)\b|\bonly\s+\S+(?:\s+\S+){0,6}\s+(?:is|are)\s+supported\b/i;

const MAX_CALL_LOOKAHEAD = 128;
const MAX_IMPL_LOOKAHEAD = 128;

function findMatchingToken(tokens, openIdx, openVal, closeVal, limit = tokens.length) {
  let depth = 0;
  const end = Math.min(tokens.length, openIdx + limit);
  for (let i = openIdx; i < end; i += 1) {
    const v = tokens[i].value;
    if (v === openVal) depth += 1;
    else if (v === closeVal && (depth -= 1) === 0) return i;
  }
  return -1;
}

function decodeRustString(tok) {
  if (!tok || tok.type !== 'string') return '';
  if (tok.raw) return tok.value;
  const raw = tok.value;
  let out = '';
  let i = 0;
  while (i < raw.length) {
    if (raw[i] === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === '\n' || (next === '\r' && raw[i + 2] === '\n')) {
        i += next === '\r' ? 3 : 2;
        while (i < raw.length && (raw[i] === ' ' || raw[i] === '\t')) i += 1;
        continue;
      }
      if (next === 'n' || next === 'r' || next === 't') { out += ' '; i += 2; continue; }
      out += next;
      i += 2;
      continue;
    }
    out += raw[i];
    i += 1;
  }
  return out;
}

function isUnsupportedFeatureMessage(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  const norm = text.replace(/\s+/g, ' ').trim();
  if (UNFINISHED_MSG_RE.test(norm)) return false;
  return UNSUPPORTED_MSG_RE.test(norm);
}

function extractUnimplementedMessage(tokens, openParenIdx) {
  const closeIdx = findMatchingToken(tokens, openParenIdx, '(', ')', MAX_CALL_LOOKAHEAD);
  if (closeIdx < 0 || closeIdx <= openParenIdx + 1) return null;
  const first = tokens[openParenIdx + 1];
  if (first.type === 'string') return decodeRustString(first);
  if (first.type === 'ident' && first.value === 'concat'
    && tokens[openParenIdx + 2]?.value === '!' && tokens[openParenIdx + 3]?.value === '(') {
    const concatClose = findMatchingToken(tokens, openParenIdx + 3, '(', ')', MAX_CALL_LOOKAHEAD);
    if (concatClose < 0 || concatClose > closeIdx) return null;
    const parts = [];
    for (let k = openParenIdx + 4; k < concatClose; k += 1) {
      if (tokens[k].type === 'string') parts.push(decodeRustString(tokens[k]));
      else if (tokens[k].value !== ',') return null;
    }
    return parts.length > 0 ? parts.join('') : null;
  }
  return null;
}

function splitCommaRanges(tokens, start, end) {
  const ranges = [];
  let segStart = start;
  let depth = 0;
  for (let i = start; i < end; i += 1) {
    const v = tokens[i].value;
    if (v === '(' || v === '[' || v === '{') depth += 1;
    else if ((v === ')' || v === ']' || v === '}') && depth > 0) depth -= 1;
    else if (v === ',' && depth === 0) {
      if (i > segStart) ranges.push([segStart, i]);
      segStart = i + 1;
    }
  }
  if (end > segStart) ranges.push([segStart, end]);
  return ranges;
}

function parseCfgNode(tokens, start, end) {
  if (start >= end) return { kind: 'unknown' };
  const head = tokens[start];
  if (head.type !== 'ident') return { kind: 'unknown' };
  if (start + 1 === end) return { kind: 'ident', name: head.value };
  const next = tokens[start + 1];
  if (next.value === '=' && start + 2 < end && tokens[start + 2].type === 'string') {
    return { kind: 'kv', key: head.value, value: tokens[start + 2].value };
  }
  if (next.value === '(' && tokens[end - 1].value === ')') {
    const childRanges = splitCommaRanges(tokens, start + 2, end - 1);
    return { kind: head.value, args: childRanges.map(([s, e]) => parseCfgNode(tokens, s, e)) };
  }
  return { kind: 'unknown' };
}

function cfgIsTest(node) {
  if (!node) return false;
  if (node.kind === 'ident') return node.name === 'test';
  if (node.kind === 'all') return node.args.some(cfgIsTest);
  if (node.kind === 'any') return node.args.length > 0 && node.args.every(cfgIsTest);
  return false;
}

function cfgIsFeatureOrPlatform(node) {
  if (!node) return false;
  if (node.kind === 'kv') return node.key === 'feature' || node.key.startsWith('target_');
  if (node.kind === 'ident') return PLATFORM_CFG_ATOMS.has(node.name);
  if (node.kind === 'all' || node.kind === 'any') {
    return node.args.length > 0 && node.args.every(cfgIsFeatureOrPlatform);
  }
  return false;
}

function cfgIsNotFallback(node) {
  if (!node) return false;
  if (node.kind === 'not') return node.args.length === 1 && cfgIsFeatureOrPlatform(node.args[0]);
  if (node.kind === 'all') return node.args.some(cfgIsNotFallback);
  return false;
}

function classifyAttribute(tokens, start, end) {
  const out = { isTest: false, isCfgNotFallback: false, isAllowUnreachablePatterns: false };
  if (start >= end) return out;
  const segs = [];
  let pos = start;
  while (pos < end && tokens[pos].value === '::') pos += 1;
  while (pos < end && tokens[pos].type === 'ident') {
    segs.push(tokens[pos].value);
    pos += 1;
    if (pos < end && tokens[pos].value === '::') pos += 1;
    else break;
  }
  if (segs.length === 0) return out;
  const last = segs[segs.length - 1];
  if (TEST_ATTR_NAMES.has(last)) { out.isTest = true; return out; }
  if (segs.length === 1 && last === 'cfg' && pos < end && tokens[pos].value === '(' && tokens[end - 1].value === ')') {
    const innerRanges = splitCommaRanges(tokens, pos + 1, end - 1);
    if (innerRanges.length === 1) {
      const node = parseCfgNode(tokens, innerRanges[0][0], innerRanges[0][1]);
      if (cfgIsTest(node)) out.isTest = true;
      if (cfgIsNotFallback(node)) out.isCfgNotFallback = true;
    }
    return out;
  }
  if (segs.length === 1 && ALLOW_ATTR_NAMES.has(last) && pos < end && tokens[pos].value === '(' && tokens[end - 1].value === ')') {
    for (const [s, e] of splitCommaRanges(tokens, pos + 1, end - 1)) {
      let lastIdent = null;
      for (let k = s; k < e; k += 1) if (tokens[k].type === 'ident') lastIdent = tokens[k].value;
      if (lastIdent === 'unreachable_patterns') { out.isAllowUnreachablePatterns = true; break; }
    }
  }
  return out;
}

function implTargetIsMock(tokens, implIdx) {
  const prev = implIdx > 0 ? tokens[implIdx - 1] : null;
  if (prev && !(prev.type === 'punct' && IMPL_PREV_PUNCT.has(prev.value))
    && !(prev.type === 'ident' && IMPL_PREV_KW.has(prev.value))) return false;
  const lim = Math.min(tokens.length, implIdx + MAX_IMPL_LOOKAHEAD);
  let i = implIdx + 1;
  if (i < lim && tokens[i].type === 'ident' && tokens[i].value === 'const') i += 1;
  if (i < lim && tokens[i].value === '<') {
    let angle = 0;
    for (; i < lim; i += 1) {
      if (tokens[i].value === '<') angle += 1;
      else if (tokens[i].value === '>' && (angle -= 1) === 0) { i += 1; break; }
      else if (tokens[i].value === ';' || tokens[i].value === '{') return false;
    }
  }
  const headerStart = i;
  let forIdx = -1;
  let headerEnd = -1;
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  for (; i < lim; i += 1) {
    const v = tokens[i].value;
    if (v === '(') paren += 1;
    else if (v === ')' && paren > 0) paren -= 1;
    else if (v === '[') bracket += 1;
    else if (v === ']' && bracket > 0) bracket -= 1;
    else if (paren === 0 && bracket === 0) {
      if (v === '<') angle += 1;
      else if (v === '>' && angle > 0) angle -= 1;
      else if (angle === 0) {
        if (v === ';') return false;
        if (v === '{' || (tokens[i].type === 'ident' && v === 'where')) { headerEnd = i; break; }
        if (tokens[i].type === 'ident' && v === 'for' && forIdx < 0) forIdx = i;
      }
    }
  }
  if (headerEnd < 0) return false;
  let p = forIdx >= 0 ? forIdx + 1 : headerStart;
  while (p < headerEnd && (
    tokens[p].value === '&' || tokens[p].value === '*' || tokens[p].value === '('
    || tokens[p].type === 'lifetime'
    || (tokens[p].type === 'ident' && (tokens[p].value === 'mut' || tokens[p].value === 'const' || tokens[p].value === 'dyn'))
  )) p += 1;
  let targetName = null;
  while (p < headerEnd) {
    if (tokens[p].value === '::') { p += 1; continue; }
    if (tokens[p].type === 'ident') {
      targetName = tokens[p].value;
      p += 1;
      if (p < headerEnd && tokens[p].value === '::') continue;
    }
    break;
  }
  return Boolean(targetName && MOCK_TYPE_RE.test(targetName));
}

module.exports = {
  findMatchingToken,
  isUnsupportedFeatureMessage,
  extractUnimplementedMessage,
  classifyAttribute,
  implTargetIsMock,
};

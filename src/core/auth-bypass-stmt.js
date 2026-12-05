'use strict';

const { isSpaceCh, isIdentCh } = require('./auth-bypass-text');

/**
 * Pure statement/body/verdict helpers for authBypass (#30980): TS return-type-aware body offsets,
 * linear-time ASI statement splitting, verdict call binding checks, and sync definition checks.
 * No state, no I/O: strings in, answers out.
 */

/** Offset of a function's body `{` after its parameter list, skipping braced TS return types. */
function bodyBraceAfterParams(code, from) {
  let i = from;
  while (/\s/.test(code[i] || '')) i += 1;
  if (code[i] !== ':') return code.indexOf('{', from);
  let depth = 0;
  let prev = ':';
  for (i += 1; i < code.length; i += 1) {
    const ch = code[i];
    if (/\s/.test(ch)) continue;
    if (ch === '{' && depth === 0 && /[\w$>\])}]/.test(prev)) return i;
    if ('<([{'.includes(ch)) depth += 1;
    else if ('>)]}'.includes(ch) && !(ch === '>' && prev === '=')) depth -= 1;
    else if (ch === ';' && depth === 0) return -1;
    prev = ch;
  }
  return -1;
}

/** Offset right after `=>` following an arrow parameter list (skipping braced TS return types), or -1. */
function arrowBodyStart(code, afterParams) {
  let i = afterParams;
  while (i < code.length && isSpaceCh(code[i])) i += 1;
  if (code[i] !== ':') return code[i] === '=' && code[i + 1] === '>' ? i + 2 : -1;
  let depth = 0;
  for (i += 1; i < code.length; i += 1) {
    const ch = code[i];
    if (depth === 0 && ch === '=' && code[i + 1] === '>') return i + 2;
    if ('<([{'.includes(ch)) depth += 1;
    else if ('>)]}'.includes(ch) && !(ch === '>' && code[i - 1] === '=')) depth -= 1;
    else if ((ch === ';' || ch === '\n') && depth === 0) return -1;
  }
  return -1;
}

const NO_ASI_PREV = new Set('=,.?:+-*/%&|!<>^~{([');
const NO_ASI_TAIL_KW = new Set(['else', 'do', 'try', 'finally', 'const', 'let', 'var', 'throw', 'await', 'typeof', 'new', 'void', 'delete', 'in', 'of', 'instanceof', 'as', 'satisfies', 'case']);
const CONT_NEXT_KW = new Set(['else', 'catch', 'finally', 'instanceof', 'in', 'as', 'satisfies']);

function nextTokenIsContinuation(code, pos) {
  if (pos >= code.length) return false;
  if ('.,?:=+-*/%&|^'.includes(code[pos])) return true;
  if (!/[A-Za-z_$]/.test(code[pos])) return false;
  let j = pos;
  while (j < code.length && isIdentCh(code[j])) j += 1;
  return CONT_NEXT_KW.has(code.slice(pos, j));
}

function canAsiSplit(code, first, last, headClose, nextIdx) {
  if (last === -1 || NO_ASI_PREV.has(code[last])) return false;
  if (code[last] === ')' && last === headClose && /^(?:else\s+)?(?:if|for|while|catch|with)\s*\(/.test(code.slice(first, first + 20))) return false;
  if (isIdentCh(code[last])) {
    let k = last;
    while (k > 0 && isIdentCh(code[k - 1])) k -= 1;
    if (NO_ASI_TAIL_KW.has(code.slice(k, last + 1))) return false;
  }
  return !nextTokenIsContinuation(code, nextIdx);
}

/** Top-level statements of a masked body as [start, end) offsets (linear time; supports `;` and ASI newlines). */
function topStatements(code) {
  const out = [];
  let depth = 0; let start = 0; let first = -1; let last = -1; let sawHead = false; let headClose = -1;
  const push = (end, next) => { if (first !== -1) out.push([start, end]); start = next; first = -1; last = -1; sawHead = false; headClose = -1; };
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i];
    if (ch === '(') { if (depth === 0 && !sawHead) sawHead = true; depth += 1; }
    else if (ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') { depth -= 1; if (ch === ')' && depth === 0 && sawHead && headClose === -1) headClose = i; }
    if (!isSpaceCh(ch)) { if (first === -1) first = i; last = i; }
    if (depth !== 0) continue;
    if (ch === ';') { push(i + 1, i + 1); continue; }
    if (ch === '}') {
      let j = i + 1; while (j < code.length && isSpaceCh(code[j])) j += 1;
      if (!/^(?:else|catch|finally)\b/.test(code.slice(j, j + 10))) push(i + 1, i + 1);
      continue;
    }
    if (ch === '\n') {
      let j = i + 1; while (j < code.length && isSpaceCh(code[j])) j += 1;
      if (canAsiSplit(code, first, last, headClose, j)) push(i + 1, j);
      i = j - 1;
    }
  }
  if (first !== -1) out.push([start, code.length]);
  return out;
}

/** Statement prefix before a verdict guard call: unbound, bound (`const x[: T] =`), or null. */
function boundVarPrefix(pre, callIdx) {
  let start = pre.lastIndexOf('\n', callIdx - 1) + 1;
  let depth = 0;
  for (let i = start; i < callIdx; i += 1) {
    if ('([{'.includes(pre[i])) depth += 1;
    else if (')]}'.includes(pre[i])) depth = Math.max(0, depth - 1);
    else if (pre[i] === ';' && depth === 0) start = i + 1;
  }
  const prefix = pre.slice(start, callIdx);
  if (!/\S/.test(prefix)) return { kind: 'unbound', start: callIdx };
  const decl = /^\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(prefix);
  if (!decl) return null;
  const rest = prefix.slice(decl[0].length).trim();
  const declStart = start + (prefix.length - prefix.trimStart().length);
  if (rest === '=') return { kind: 'bound', name: decl[1], start: declStart };
  if (!rest.startsWith(':') || !rest.endsWith('=')) return null;
  for (let i = rest.indexOf('='); i !== -1 && i < rest.length - 1; i = rest.indexOf('=', i + 1)) {
    if (rest[i + 1] !== '>') return null;
  }
  return { kind: 'bound', name: decl[1], start: declStart };
}

/** Does a verdict guard call end its statement (`;` or ASI newline not followed by a continuation)? */
function isStatementEndAfterCall(pre, endIdx, hasSemi) {
  if (hasSemi) return true;
  let i = endIdx;
  while (i < pre.length && (pre[i] === ' ' || pre[i] === '\t')) i += 1;
  if (i >= pre.length || pre[i] === '}') return true;
  if (pre[i] !== '\n' && pre[i] !== '\r') return false;
  let j = i + 1;
  while (j < pre.length && isSpaceCh(pre[j])) j += 1;
  return !nextTokenIsContinuation(pre, j);
}

const TERNARY_POS_RE = /\breturn\s+(?:\(\s*)?([A-Za-z_$][\w$]*)\s+instanceof\s+(?:Next)?Response(?:\s*\|\|\s*([A-Za-z_$][\w$]*)\s+instanceof\s+(?:Next)?Response)?(?:\s*\))?\s*\?\s*([A-Za-z_$][\w$]*)(?![\w$.])\s*:/g;
const TERNARY_NEG_RE = /\breturn\s+!\s*\(\s*([A-Za-z_$][\w$]*)\s+instanceof\s+(?:Next)?Response\s*\)\s*\?[^;\n]*:\s*([A-Za-z_$][\w$]*)(?![\w$.])/g;

/** Early ternary return of a Response/NextResponse verdict: `return v instanceof Response ? v : ...`. */
function returnsInstanceofTernary(tail, v) {
  for (const m of tail.matchAll(TERNARY_POS_RE)) {
    if (m[1] === v && (!m[2] || m[2] === v) && m[3] === v) return true;
  }
  for (const m of tail.matchAll(TERNARY_NEG_RE)) {
    if (m[1] === v && m[2] === v) return true;
  }
  return false;
}

const FN_DEF_RE = /(?:^|[\s;])(?:export\s+)?(async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/g;
const ARROW_DEF_RE = /(?:^|[\s;])(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(async\s+)?(?:\(|[A-Za-z_$][\w$]*\s*=>)/g;

function findNamedDef(text, name) {
  for (const m of text.matchAll(FN_DEF_RE)) {
    if (m[2] === name) return { isAsync: Boolean(m[1]), end: m.index + m[0].length };
  }
  for (const m of text.matchAll(ARROW_DEF_RE)) {
    if (m[1] === name) return { isAsync: Boolean(m[2]), end: m.index + m[0].length };
  }
  return null;
}

/** Is a located function/arrow definition synchronous (not `async`, no `Promise` return type or return)? */
function isSyncDefinition(text, name, body = '') {
  const def = findNamedDef(text, name);
  if (!def || def.isAsync) return false;
  let i = def.end;
  if (text[i - 1] === '(') {
    for (let depth = 1; i < text.length && depth > 0; i += 1) {
      if (text[i] === '(') depth += 1; else if (text[i] === ')') depth -= 1;
    }
  }
  const bodyIdx = bodyBraceAfterParams(text, i);
  const sigTail = bodyIdx === -1 ? text.slice(i, i + 120) : text.slice(i, bodyIdx);
  return !/\bPromise\b/.test(sigTail) && !/\breturn\s+(?:new\s+)?Promise\b/.test(body);
}

module.exports = {
  bodyBraceAfterParams, arrowBodyStart, topStatements, boundVarPrefix,
  isStatementEndAfterCall, returnsInstanceofTernary, isSyncDefinition,
};

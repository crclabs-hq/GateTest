'use strict';

/**
 * Pure JS/TS lexical helpers for the paid-fix security-regression screen
 * (`website/app/lib/fix-security-regression.js`):
 *   - string-aware comment stripping and string masking (preserving offsets),
 *   - balanced-delimiter scanning for calls and multi-line conditions,
 *   - dead-condition auth-guard blanking over single- and multi-line `if` headers,
 *   - bounded fixed-point multi-hop alias resolution (cycle-safe, position-aware)
 *     for dynamic constructor references, environment objects, and network clients.
 */

const MAX_ALIAS_HOPS = 8;
const SCAN_LIMIT = 8000;
const ID_RE = '[A-Za-z_$][\\w$]*';
const TS_TYPE_RE = '(?:\\s*:\\s*[^=;,{\\n]+)?';
const DEAD_VALUE = '(?:false|0|null|undefined|!\\s*1|!\\s*!\\s*0|void\\s+0|Boolean\\s*\\(\\s*(?:0|false|null|undefined)\\s*\\))';
const DEAD_ATOM_RE = new RegExp(`^${DEAD_VALUE}$`);
const DECL_RE = new RegExp(`\\b(const|let|var)\\s+(${ID_RE}${TS_TYPE_RE}\\s*=[^;\\n]*)`, 'g');
const DECLARATOR_SPLIT_RE = new RegExp(`,(?=\\s*${ID_RE}${TS_TYPE_RE}\\s*=)`);
const ONE_DEAD_RE = new RegExp(`^\\s*(${ID_RE})${TS_TYPE_RE}\\s*=\\s*${DEAD_VALUE}\\s*$`);
const ONE_ID_ALIAS_RE = new RegExp(`^\\s*(${ID_RE})${TS_TYPE_RE}\\s*=\\s*(${ID_RE})\\s*$`);
const ASSIGN_RE = new RegExp(`(?<![\\w$.])(${ID_RE})\\s*(?:\\*\\*|<<|>>>?|&&|\\|\\||\\?\\?|[-+*/%&|^])?=(?!=)|(?:\\+\\+|--)\\s*(${ID_RE})\\b|(?<![\\w$.])(${ID_RE})\\s*(?:\\+\\+|--)`, 'g');
const NON_SECRET_ENV_RE = /\bprocess\.env\.(?:NODE_ENV|PORT|HOST|HOSTNAME)\b/g;
const ENV_RE = /\bprocess\.env\b(?!\.NEXT_PUBLIC_)|\bDeno\.env\b/;
const GLOBAL_OBJ_RE = /^(?:globalThis|window|global|self)$/;
const BARE_ID_RE = new RegExp(`^${ID_RE}$`);
const PROP_REF_RE = new RegExp(`^${ID_RE}\\.${ID_RE}$`);
const GLOBAL_FN_SEED_RE = /^(?:(?:globalThis|window|global|self)\.)?Function$|^(?:globalThis|window|global|self)\[\s*['"]Function['"]\s*\]$/;
const OBJ_FN_ACCESS_RE = new RegExp(`^(${ID_RE})(?:\\.Function|\\[\\s*['"]Function['"]\\s*\\])$`);
const BOOLEAN_WRAP_RE = /^Boolean\s*\(([\s\S]*)\)$/;
const TS_AS_RE = /\s+as\s+[A-Za-z_$][\w$.<>|[\]\s]*$/;

const escapeId = (name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const blankKeepLines = (slice) => slice.replace(/[^\n]/g, ' ');
const isQuote = (ch) => ch === '\'' || ch === '"' || ch === '`';

function skipTemplateBlock(text, start, end) {
  let depth = 1;
  let i = start;
  for (; i < end && depth > 0; i += 1) {
    if (isQuote(text[i])) i = skipString(text, i, end);
    else if (text[i] === '{') depth += 1;
    else if (text[i] === '}') depth -= 1;
  }
  return i;
}

/** Advance past a quoted string starting at `start`; returns closing quote index or `end`. */
function skipString(text, start, end) {
  const q = text[start];
  for (let i = start + 1; i < end; i += 1) {
    if (text[i] === '\\') { i += 1; continue; }
    if (q === '`' && text[i] === '$' && text[i + 1] === '{') { i = skipTemplateBlock(text, i + 2, end) - 1; continue; }
    if (text[i] === q) return i;
  }
  return end;
}

/** Strip JS/TS block and line comments outside quoted strings, preserving newlines and offsets. */
function stripJsComments(text) {
  const n = text.length;
  const out = [];
  let seg = 0;
  for (let i = 0; i < n; i += 1) {
    if (isQuote(text[i])) { i = skipString(text, i, n); continue; }
    if (text[i] !== '/' || text[i - 1] === '\\' || (text[i + 1] !== '*' && text[i + 1] !== '/')) continue;
    out.push(text.slice(seg, i));
    let j = i + 2;
    if (text[i + 1] === '*') {
      while (j < n && !(text[j] === '*' && text[j + 1] === '/')) j += 1;
      j = j < n ? j + 2 : n;
    } else {
      while (j < n && text[j] !== '\n') j += 1;
    }
    out.push(blankKeepLines(text.slice(i, j)));
    seg = j;
    i = j - 1;
  }
  return seg === 0 ? text : `${out.join('')}${text.slice(seg)}`;
}

/** Replace quoted string contents with spaces (preserving template `${...}` expressions and offsets). */
function maskQuotedStrings(text) {
  const n = text.length;
  const out = [];
  let seg = 0;
  for (let i = 0; i < n; i += 1) {
    const ch = text[i];
    if (ch === '\'' || ch === '"') {
      const close = skipString(text, i, n);
      out.push(text.slice(seg, i + 1), close > i + 1 ? blankKeepLines(text.slice(i + 1, close)) : '');
      seg = close;
      i = close;
    } else if (ch === '`') {
      out.push(text.slice(seg, i + 1));
      let lit = ++i;
      while (i < n && text[i] !== '`') {
        if (text[i] === '\\') { i += 2; continue; }
        if (text[i] === '$' && text[i + 1] === '{') {
          if (i > lit) out.push(blankKeepLines(text.slice(lit, i)));
          const exprEnd = skipTemplateBlock(text, i + 2, n);
          out.push(maskQuotedStrings(text.slice(i, exprEnd)));
          i = exprEnd;
          lit = exprEnd;
          continue;
        }
        i += 1;
      }
      if (i > lit) out.push(blankKeepLines(text.slice(lit, i)));
      seg = i;
    }
  }
  return seg === 0 ? text : `${out.join('')}${text.slice(seg)}`;
}

/** Find matching closing delimiter for `openCh` at `openIdx`, skipping strings. Returns -1 if unmatched. */
function findMatchingDelim(text, openIdx, openCh, closeCh, limit = SCAN_LIMIT) {
  let depth = 0;
  const end = Math.min(text.length, openIdx + limit);
  for (let i = openIdx; i < end; i += 1) {
    if (isQuote(text[i])) { i = skipString(text, i, end); continue; }
    if (text[i] === openCh) depth += 1;
    else if (text[i] === closeCh && --depth === 0) return i;
  }
  return -1;
}

/** Text between `(` at `open` and its matching `)` (string-aware, bounded). */
function callArgs(text, open) {
  const close = findMatchingDelim(text, open, '(', ')', 4000);
  return close >= 0 ? text.slice(open + 1, close) : text.slice(open + 1, Math.min(text.length, open + 4000));
}

/** Scan top-level characters from `start` until `stopAt(i, ch)` returns a stop index (or delimiter underflow). */
function scanTopLevel(text, start, limit, stopAt) {
  let p = 0; let b = 0; let c = 0;
  for (let i = start; i < limit; i += 1) {
    const ch = text[i];
    if (isQuote(ch)) { i = skipString(text, i, limit); continue; }
    if (ch === '(') p += 1; else if (ch === ')') { if (p === 0) return i; p -= 1; }
    else if (ch === '[') b += 1; else if (ch === ']') { if (b === 0) return i; b -= 1; }
    else if (ch === '{') c += 1; else if (ch === '}') { if (c === 0) return i; c -= 1; }
    else if (p === 0 && b === 0 && c === 0) {
      const stop = stopAt(i, ch);
      if (stop !== null) return stop;
    }
  }
  return limit;
}

// ---- dead-condition auth guard blanking (single-line and multi-line) ----------------

function assignCounts(text) {
  const counts = new Map();
  for (const m of text.matchAll(ASSIGN_RE)) {
    const name = m[1] || m[2] || m[3];
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  return counts;
}

/** Names bound once to a falsy literal (or bounded constant-alias chain) and never reassigned. */
function deadNames(text) {
  const dead = new Set();
  const edges = [];
  let counts = null;
  const once = (kw, name) => kw === 'const' || !(((counts = counts || assignCounts(text)).get(name) || 0) > 1);
  for (const m of text.matchAll(DECL_RE)) {
    for (const part of m[2].split(DECLARATOR_SPLIT_RE)) {
      const one = part.match(ONE_DEAD_RE);
      if (one && once(m[1], one[1])) { dead.add(one[1]); continue; }
      const alias = part.match(ONE_ID_ALIAS_RE);
      if (alias && once(m[1], alias[1])) edges.push([alias[1], alias[2]]);
    }
  }
  for (let hop = 0; hop < MAX_ALIAS_HOPS && edges.length; hop += 1) {
    let changed = false;
    for (const [lhs, rhs] of edges) {
      if (!dead.has(lhs) && dead.has(rhs)) { dead.add(lhs); changed = true; }
    }
    if (!changed) break;
  }
  return dead;
}

function unwrapParens(raw) {
  let s = raw.trim();
  while (s.startsWith('(') && s.endsWith(')') && findMatchingDelim(s, 0, '(', ')', s.length) === s.length - 1) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function splitTopLevel(expr, sep) {
  const parts = [];
  let seg = 0;
  let skipUntil = -1;
  scanTopLevel(expr, 0, expr.length, (i) => {
    if (i < skipUntil) return null;
    if (expr.startsWith(sep, i) && (sep.length === 1 || expr[i + sep.length] !== '=')) {
      parts.push(expr.slice(seg, i));
      seg = i + sep.length;
      skipUntil = seg;
    }
    return null;
  });
  return seg === 0 ? null : [...parts, expr.slice(seg)];
}

/** True iff a JS/TS condition expression is statically dead (always falsy). */
function isDeadCondition(raw, deadSet, depth = 0) {
  if (depth > MAX_ALIAS_HOPS) return false;
  const expr = unwrapParens(raw);
  if (!expr) return false;
  const orParts = splitTopLevel(expr, '||');
  if (orParts) return orParts.every((part) => isDeadCondition(part, deadSet, depth + 1));
  const andParts = splitTopLevel(expr, '&&');
  if (andParts) return andParts.some((part) => isDeadCondition(part, deadSet, depth + 1));
  const compact = expr.replace(/\s+/g, ' ');
  if (DEAD_ATOM_RE.test(compact) || deadSet.has(compact)) return true;
  const boolWrap = compact.match(BOOLEAN_WRAP_RE);
  return boolWrap ? isDeadCondition(boolWrap[1], deadSet, depth + 1) : false;
}

function deadIfEnd(text, closeParen) {
  let i = closeParen + 1;
  while (i < text.length && /\s/.test(text[i])) i += 1;
  if (i >= text.length) return closeParen + 1;
  if (text[i] === '{') {
    const closeBrace = findMatchingDelim(text, i, '{', '}', SCAN_LIMIT);
    return closeBrace >= 0 ? closeBrace + 1 : i + 1;
  }
  const limit = Math.min(text.length, i + SCAN_LIMIT);
  return scanTopLevel(text, i, limit, (pos, ch) => {
    if (ch === ';') return pos + 1;
    if (ch === '\n') {
      let next = pos + 1;
      while (next < limit && (text[next] === ' ' || text[next] === '\t')) next += 1;
      if (text[next] !== '.') return pos;
    }
    return null;
  });
}

/** Blank every dead `if (...) <consequent>` statement (single- or multi-line), preserving newlines. */
function liveText(text) {
  const deadSet = deadNames(text);
  const masked = maskQuotedStrings(text);
  const ifRe = /(?<![\w$.])if\s*\(/g;
  const out = [];
  let seg = 0;
  for (let m = ifRe.exec(masked); m; m = ifRe.exec(masked)) {
    const close = findMatchingDelim(text, m.index + m[0].length - 1, '(', ')', SCAN_LIMIT);
    if (close < 0 || !isDeadCondition(text.slice(m.index + m[0].length, close), deadSet)) continue;
    const end = deadIfEnd(text, close);
    out.push(text.slice(seg, m.index), blankKeepLines(text.slice(m.index, end)));
    seg = end;
    ifRe.lastIndex = end;
  }
  return seg === 0 ? text : `${out.join('')}${text.slice(seg)}`;
}

// ---- bounded fixed-point multi-hop alias resolution ---------------------------------

function readRhsExpr(text, start, stopAtComma) {
  const end = scanTopLevel(text, start, Math.min(text.length, start + 2000), (pos, ch) => {
    if (ch === ';' || (stopAtComma && ch === ',')) return pos;
    if (ch === '\n') {
      const soFar = text.slice(start, pos).trim();
      if (soFar && !/(?:&&|\|\||\?\?|[+\-*/%&|^=?:.,])$/.test(soFar)) return pos;
    }
    return null;
  });
  return { rhs: text.slice(start, end).trim(), end };
}

function extractObjectProps(objName, rhs, index, out) {
  if (!rhs.startsWith('{') || !rhs.endsWith('}')) return;
  const inner = rhs.slice(1, -1);
  for (const part of (splitTopLevel(inner, ',') || [inner]).map((s) => s.trim()).filter((s) => s && !s.startsWith('...'))) {
    const colon = part.indexOf(':');
    if (colon < 0) { if (BARE_ID_RE.test(part)) out.push({ name: `${objName}.${part}`, rhs: part, index }); continue; }
    const key = part.slice(0, colon).trim().replace(/^['"]|['"]$/g, '');
    const val = part.slice(colon + 1).trim();
    if (BARE_ID_RE.test(key) && val) out.push({ name: `${objName}.${key}`, rhs: val, index });
  }
}

/** Extract declarations, destructurings, object-literal props, and reassignments in source order. */
function extractBindings(code) {
  const bindings = [];
  const declPositions = new Set();
  const masked = maskQuotedStrings(code);
  const destructRe = /\b(?:const|let|var)\s*\{([^}]*)\}\s*(?::\s*[^=;\n]+)?=\s*/g;
  for (let m = destructRe.exec(masked); m; m = destructRe.exec(masked)) {
    const { rhs } = readRhsExpr(code, m.index + m[0].length, false);
    if (!rhs) continue;
    const inside = code.slice(m.index + m[0].indexOf('{') + 1, m.index + m[0].indexOf('}'));
    for (const part of inside.split(',').map((s) => s.trim()).filter(Boolean)) {
      if (part.startsWith('...')) {
        const rest = part.slice(3).trim();
        if (BARE_ID_RE.test(rest)) bindings.push({ name: rest, rhs, index: m.index });
        continue;
      }
      const [orig, alias] = part.split('=')[0].trim().split(':').map((s) => s && s.trim());
      const local = alias || orig;
      if (BARE_ID_RE.test(orig) && BARE_ID_RE.test(local)) bindings.push({ name: local, rhs: `${rhs}.${orig}`, index: m.index });
    }
  }
  const declStartRe = /\b(?:const|let|var)\s+(?=[A-Za-z_$])/g;
  for (let m = declStartRe.exec(masked); m; m = declStartRe.exec(masked)) {
    for (let pos = m.index + m[0].length; pos < code.length;) {
      while (pos < code.length && /\s/.test(code[pos])) pos += 1;
      const idMatch = code.slice(pos, pos + 128).match(new RegExp(`^(${ID_RE})`));
      if (!idMatch) break;
      const name = idMatch[1];
      const nameIdx = pos;
      pos += name.length;
      while (pos < code.length && (code[pos] === ' ' || code[pos] === '\t')) pos += 1;
      if (code[pos] === ':') {
        let angle = 0;
        pos = scanTopLevel(code, pos + 1, code.length, (i, ch) => {
          if (ch === '<') { angle += 1; return null; }
          if (ch === '>' && angle > 0) { angle -= 1; return null; }
          return angle === 0 && /[=,;\n]/.test(ch) ? i : null;
        });
      }
      if (code[pos] === '=' && code[pos + 1] !== '=' && code[pos + 1] !== '>') {
        declPositions.add(nameIdx);
        const { rhs, end } = readRhsExpr(code, pos + 1, true);
        if (rhs) { bindings.push({ name, rhs, index: nameIdx }); extractObjectProps(name, rhs, nameIdx, bindings); }
        pos = end;
      }
      if (code[pos] === ',') { pos += 1; continue; }
      break;
    }
  }
  const reassignRe = new RegExp(`(?:^|[\\n;{})]|(?<![=!<>])=)\\s*(${ID_RE}(?:\\.${ID_RE})?)\\s*=(?![=>])`, 'g');
  for (let m = reassignRe.exec(masked); m; m = reassignRe.exec(masked)) {
    const name = m[1];
    const nameIdx = m.index + m[0].indexOf(name);
    if (declPositions.has(nameIdx)) continue;
    const { rhs } = readRhsExpr(code, m.index + m[0].length, false);
    if (rhs) bindings.push({ name, rhs, index: nameIdx });
  }
  return bindings.sort((a, b) => a.index - b.index);
}

/** Bounded fixed-point alias timeline (max 8 hops, cycle-safe, reassignment/shadowing-aware). */
function resolveAliasTimeline(bindings, classifyRhs, maxHops = MAX_ALIAS_HOPS) {
  const states = new Array(bindings.length).fill(false);
  const byName = new Map();
  for (let i = 0; i < bindings.length; i += 1) {
    const list = byName.get(bindings[i].name);
    if (list) list.push(i); else byName.set(bindings[i].name, [i]);
  }
  const isTaintedAt = (name, pos, allowForward = true) => {
    const list = byName.get(name);
    if (!list) return false;
    let lo = 0; let hi = list.length - 1; let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (bindings[list[mid]].index < pos) { found = list[mid]; lo = mid + 1; } else hi = mid - 1;
    }
    return found >= 0 ? states[found] : (allowForward ? states[list[0]] : false);
  };
  for (let hop = 0; hop < maxHops; hop += 1) {
    let changed = false;
    for (let i = 0; i < bindings.length; i += 1) {
      const next = Boolean(classifyRhs(bindings[i], (id) => isTaintedAt(id, bindings[i].index, true)));
      if (next !== states[i]) { states[i] = next; changed = true; }
    }
    if (!changed) break;
  }
  const names = [...byName.entries()].filter(([, list]) => list.some((idx) => states[idx])).map(([name]) => name);
  return { names, isTaintedAt };
}

function normalizeAliasRhs(raw) {
  let s = unwrapParens(raw).replace(TS_AS_RE, '').trim();
  const indirect = s.match(/^0\s*,\s*([\s\S]+)$/);
  if (indirect) s = unwrapParens(indirect[1]).replace(TS_AS_RE, '').trim();
  const bindIdx = s.indexOf('.bind');
  if (bindIdx > 0 && /^\.bind\s*\(/.test(s.slice(bindIdx))) s = unwrapParens(s.slice(0, bindIdx)).trim();
  return s;
}

/** Resolve multi-hop aliases to the dynamic constructor and global-object aliases. */
function resolveFunctionCtorAliases(code) {
  const empty = { names: [], isTaintedAt: () => false };
  if (!/\bFunction\b/.test(code)) return { fn: empty, globals: empty };
  const bindings = extractBindings(code);
  const globals = resolveAliasTimeline(bindings, (b, isGlobal) => {
    const rhs = normalizeAliasRhs(b.rhs);
    return GLOBAL_OBJ_RE.test(rhs) || (BARE_ID_RE.test(rhs) && isGlobal(rhs));
  });
  const fn = resolveAliasTimeline(bindings, (b, isFn) => {
    const rhs = normalizeAliasRhs(b.rhs);
    if (GLOBAL_FN_SEED_RE.test(rhs)) return true;
    const acc = rhs.match(OBJ_FN_ACCESS_RE);
    if (acc && globals.isTaintedAt(acc[1], b.index, true)) return true;
    return (BARE_ID_RE.test(rhs) || PROP_REF_RE.test(rhs)) && isFn(rhs);
  });
  return { fn, globals };
}

/** True iff `cleanExpr` (string-masked) references `name` as a value, not an object key or property. */
function exprReferencesName(cleanExpr, name) {
  const re = new RegExp(`(?<![\\w$.])${escapeId(name)}(?![\\w$])`, 'g');
  for (let m = re.exec(cleanExpr); m; m = re.exec(cleanExpr)) {
    if (/^\s*:/.test(cleanExpr.slice(m.index + m[0].length)) && /(?:^|[{,])\s*$/.test(cleanExpr.slice(0, m.index))) continue;
    return true;
  }
  return false;
}

/** Resolve multi-hop aliases carrying environment data (`process.env` / `Deno.env`). */
function resolveEnvAliases(code) {
  if (!ENV_RE.test(code)) return { names: [], isTaintedAt: () => false };
  const bindings = extractBindings(code);
  const refRe = new RegExp(`(?<![\\w$.])(?:${ID_RE}(?:\\.${ID_RE})?)`, 'g');
  return resolveAliasTimeline(bindings, (b, isEnv) => {
    const clean = maskQuotedStrings(b.rhs).replace(NON_SECRET_ENV_RE, '');
    if (ENV_RE.test(clean)) return true;
    for (const ref of clean.match(refRe) || []) {
      if (isEnv(ref) && exprReferencesName(clean, ref)) return true;
      const dot = ref.indexOf('.');
      if (dot > 0 && isEnv(ref.slice(0, dot)) && exprReferencesName(clean, ref.slice(0, dot))) return true;
    }
    return false;
  });
}

/** Resolve multi-hop aliases to seed network functions or client objects. */
function expandNetworkAliases(code, seedFns, seedObjs, extraBindings = []) {
  const bindings = [...extractBindings(code), ...extraBindings].sort((a, b) => a.index - b.index);
  const match = (seeds) => resolveAliasTimeline(bindings, (b, isSeen) => {
    const rhs = normalizeAliasRhs(b.rhs);
    return seeds.has(rhs) || ((BARE_ID_RE.test(rhs) || PROP_REF_RE.test(rhs)) && isSeen(rhs));
  });
  return { fns: match(seedFns), objs: match(seedObjs) };
}

module.exports = {
  MAX_ALIAS_HOPS, NON_SECRET_ENV_RE, ENV_RE, escapeId, stripJsComments, maskQuotedStrings, callArgs,
  deadNames, isDeadCondition, liveText, extractBindings,
  resolveFunctionCtorAliases, resolveEnvAliases, expandNetworkAliases, exprReferencesName,
};

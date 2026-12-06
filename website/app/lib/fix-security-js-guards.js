'use strict';

/**
 * Pure JS/TS lexical helpers for the paid-fix security-regression screen
 * (`website/app/lib/fix-security-regression.js`):
 *   - delegates string/comment/regex/JSX masking to `src/core/source-strip.js`
 *     (offset-preserving, single source of truth),
 *   - balanced-delimiter scanning for calls and multi-line conditions,
 *   - dead-condition auth-guard blanking over single-, multi-line, and nested
 *     braceless `if` statements,
 *   - bounded fixed-point multi-hop alias resolution (max 8 hops, cycle-safe,
 *     lexical-scope & reassignment/shadowing-aware) for dynamic constructor
 *     references, environment objects, and network clients.
 */

const { stripStringsAndComments } = require('../../../src/core/source-strip');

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
const NESTED_CTRL_RE = /^(?:if|for(?:\s+await)?|while)\s*\(/;

const escapeId = (name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const blankKeepLines = (slice) => slice.replace(/[^\n\r]/g, ' ');

/** Find matching closing delimiter on `masked` (already stripped of comments/strings/regexes). */
function findMatchingDelim(masked, openIdx, openCh, closeCh, limit = SCAN_LIMIT) {
  let depth = 0;
  const end = Math.min(masked.length, openIdx + limit);
  for (let i = openIdx; i < end; i += 1) {
    if (masked[i] === openCh) depth += 1;
    else if (masked[i] === closeCh && --depth === 0) return i;
  }
  return -1;
}

/** Text between `(` at `open` and its matching `)` (scanned on `masked`, sliced from `raw`). */
function callArgs(raw, open, masked = stripStringsAndComments(raw)) {
  const close = findMatchingDelim(masked, open, '(', ')', 4000);
  return close >= 0 ? raw.slice(open + 1, close) : raw.slice(open + 1, Math.min(raw.length, open + 4000));
}

/** Scan top-level characters on `masked` from `start` until `stopAt(i, ch)` returns a stop index. */
function scanTopLevel(masked, start, limit, stopAt) {
  let p = 0; let b = 0; let c = 0;
  for (let i = start; i < limit; i += 1) {
    const ch = masked[i];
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

// ---- dead-condition auth guard blanking (single-, multi-line, and nested) -----------

function assignCounts(masked) {
  const counts = new Map();
  for (const m of masked.matchAll(ASSIGN_RE)) {
    const name = m[1] || m[2] || m[3];
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  return counts;
}

/** Names bound once to a falsy literal (or bounded constant-alias chain) and never reassigned. */
function deadNames(masked) {
  const dead = new Set();
  const edges = [];
  let counts = null;
  const once = (kw, name) => kw === 'const' || !(((counts = counts || assignCounts(masked)).get(name) || 0) > 1);
  for (const m of masked.matchAll(DECL_RE)) {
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

function unwrapParens(raw, masked = stripStringsAndComments(raw)) {
  let s = raw.trim();
  let m = masked.trim();
  while (m.startsWith('(') && m.endsWith(')') && findMatchingDelim(m, 0, '(', ')', m.length) === m.length - 1) {
    s = s.slice(1, -1).trim();
    m = m.slice(1, -1).trim();
  }
  return s;
}

function splitTopLevel(expr, sep, masked = stripStringsAndComments(expr)) {
  const parts = [];
  let seg = 0;
  let skipUntil = -1;
  scanTopLevel(masked, 0, masked.length, (i) => {
    if (i < skipUntil) return null;
    if (masked.startsWith(sep, i) && (sep.length === 1 || masked[i + sep.length] !== '=')) {
      parts.push(expr.slice(seg, i));
      seg = i + sep.length;
      skipUntil = seg;
    }
    return null;
  });
  return seg === 0 ? null : [...parts, expr.slice(seg)];
}

/** True iff a JS/TS condition expression (already masked) is statically dead (always falsy). */
function isDeadCondition(raw, deadSet, depth = 0) {
  if (depth > MAX_ALIAS_HOPS) return false;
  const expr = unwrapParens(raw, raw);
  if (!expr) return false;
  const orParts = splitTopLevel(expr, '||', expr);
  if (orParts) return orParts.every((part) => isDeadCondition(part, deadSet, depth + 1));
  const andParts = splitTopLevel(expr, '&&', expr);
  if (andParts) return andParts.some((part) => isDeadCondition(part, deadSet, depth + 1));
  const compact = expr.replace(/\s+/g, ' ');
  if (DEAD_ATOM_RE.test(compact) || deadSet.has(compact)) return true;
  const boolWrap = compact.match(BOOLEAN_WRAP_RE);
  return boolWrap ? isDeadCondition(boolWrap[1], deadSet, depth + 1) : false;
}

/** End index of a dead `if (...)` consequent: braced block, nested braceless control, or single statement. */
function deadIfEnd(masked, closeParen, depth = 0) {
  if (depth > MAX_ALIAS_HOPS) return closeParen + 1;
  let i = closeParen + 1;
  while (i < masked.length && /\s/.test(masked[i])) i += 1;
  if (i >= masked.length) return closeParen + 1;
  if (masked[i] === '{') {
    const closeBrace = findMatchingDelim(masked, i, '{', '}', SCAN_LIMIT);
    return closeBrace >= 0 ? closeBrace + 1 : i + 1;
  }
  const nested = masked.slice(i, i + 32).match(NESTED_CTRL_RE);
  if (nested) {
    const innerClose = findMatchingDelim(masked, i + nested[0].length - 1, '(', ')', SCAN_LIMIT);
    if (innerClose >= 0) {
      let end = deadIfEnd(masked, innerClose, depth + 1);
      if (depth > 0) {
        const elseMatch = masked.slice(end, end + 32).match(/^\s*else\b/);
        if (elseMatch) end = deadIfEnd(masked, end + elseMatch[0].length - 1, depth + 1);
      }
      return end;
    }
  }
  const limit = Math.min(masked.length, i + SCAN_LIMIT);
  return scanTopLevel(masked, i, limit, (pos, ch) => {
    if (ch === ';') return pos + 1;
    if (ch === '\n') {
      let next = pos + 1;
      while (next < limit && (masked[next] === ' ' || masked[next] === '\t')) next += 1;
      if (masked[next] !== '.') return pos;
    }
    return null;
  });
}

/** Blank every dead `if (...) <consequent>` on already-masked JS/TS code, preserving newlines. */
function liveText(masked) {
  const deadSet = deadNames(masked);
  const ifRe = /(?<![\w$.])if\s*\(/g;
  const out = [];
  let seg = 0;
  for (let m = ifRe.exec(masked); m; m = ifRe.exec(masked)) {
    const close = findMatchingDelim(masked, m.index + m[0].length - 1, '(', ')', SCAN_LIMIT);
    if (close < 0 || !isDeadCondition(masked.slice(m.index + m[0].length, close), deadSet)) continue;
    const end = deadIfEnd(masked, close, 0);
    out.push(masked.slice(seg, m.index), blankKeepLines(masked.slice(m.index, end)));
    seg = end;
    ifRe.lastIndex = end;
  }
  return seg === 0 ? masked : `${out.join('')}${masked.slice(seg)}`;
}

// ---- bounded fixed-point multi-hop alias resolution ---------------------------------

function readRhsExpr(raw, masked, start, stopAtComma) {
  const end = scanTopLevel(masked, start, Math.min(masked.length, start + 2000), (pos, ch) => {
    if (ch === ';' || (stopAtComma && ch === ',')) return pos;
    if (ch === '\n') {
      const soFar = masked.slice(start, pos).trim();
      if (soFar && !/(?:&&|\|\||\?\?|[+\-*/%&|^=?:.,])$/.test(soFar)) return pos;
    }
    return null;
  });
  return { rhs: raw.slice(start, end).trim(), maskedRhs: masked.slice(start, end).trim(), end };
}

function extractObjectProps(objName, rhs, maskedRhs, index, out) {
  if (!maskedRhs.startsWith('{') || !maskedRhs.endsWith('}')) return;
  const innerRaw = rhs.slice(1, -1);
  const innerMask = maskedRhs.slice(1, -1);
  const partsRaw = splitTopLevel(innerRaw, ',', innerMask) || [innerRaw];
  const partsMask = splitTopLevel(innerMask, ',', innerMask) || [innerMask];
  for (let i = 0; i < partsRaw.length; i += 1) {
    const part = partsRaw[i].trim();
    const mPart = (partsMask[i] || '').trim();
    if (!part || part.startsWith('...')) continue;
    const colon = mPart.indexOf(':');
    if (colon < 0) { if (BARE_ID_RE.test(part)) out.push({ name: `${objName}.${part}`, rhs: part, maskedRhs: mPart, index }); continue; }
    const key = part.slice(0, part.indexOf(':')).trim().replace(/^['"]|['"]$/g, '');
    const val = part.slice(part.indexOf(':') + 1).trim();
    const mVal = mPart.slice(colon + 1).trim();
    if (BARE_ID_RE.test(key) && val) out.push({ name: `${objName}.${key}`, rhs: val, maskedRhs: mVal, index });
  }
}

/** Attach enclosing `{ ... }` lexical scope `{ start, end, depth }` to every sorted binding in O(N). */
function attachScopes(masked, bindings) {
  const stack = [{ start: 0, end: masked.length, depth: 0 }];
  let bi = 0;
  for (let i = 0; i < masked.length; i += 1) {
    while (bi < bindings.length && bindings[bi].index <= i) { bindings[bi].scope = stack[stack.length - 1]; bi += 1; }
    if (masked[i] === '{') stack.push({ start: i, end: masked.length, depth: stack.length });
    else if (masked[i] === '}' && stack.length > 1) stack.pop().end = i;
  }
  while (bi < bindings.length) { bindings[bi].scope = stack[0]; bi += 1; }
}

/** Extract declarations, destructurings, object-literal props, function params, and reassignments. */
function extractBindings(raw, masked = stripStringsAndComments(raw)) {
  const bindings = [];
  const declPositions = new Set();
  const destructRe = /\b(?:const|let|var)\s*\{([^}]*)\}\s*(?::\s*[^=;\n]+)?=\s*/g;
  for (let m = destructRe.exec(masked); m; m = destructRe.exec(masked)) {
    const { rhs, maskedRhs } = readRhsExpr(raw, masked, m.index + m[0].length, false);
    if (!rhs) continue;
    for (const part of m[1].split(',').map((s) => s.trim()).filter(Boolean)) {
      if (part.startsWith('...')) {
        const rest = part.slice(3).trim();
        if (BARE_ID_RE.test(rest)) bindings.push({ name: rest, rhs, maskedRhs, index: m.index });
        continue;
      }
      const [orig, alias] = part.split('=')[0].trim().split(':').map((s) => s && s.trim());
      const local = alias || orig;
      if (BARE_ID_RE.test(orig) && BARE_ID_RE.test(local)) {
        bindings.push({ name: local, rhs: `${rhs}.${orig}`, maskedRhs: `${maskedRhs}.${orig}`, index: m.index });
      }
    }
  }
  const declStartRe = /\b(?:const|let|var)\s+(?=[A-Za-z_$])/g;
  for (let m = declStartRe.exec(masked); m; m = declStartRe.exec(masked)) {
    for (let pos = m.index + m[0].length; pos < masked.length;) {
      while (pos < masked.length && /\s/.test(masked[pos])) pos += 1;
      const idMatch = masked.slice(pos, pos + 128).match(new RegExp(`^(${ID_RE})`));
      if (!idMatch) break;
      const name = idMatch[1];
      const nameIdx = pos;
      pos += name.length;
      while (pos < masked.length && (masked[pos] === ' ' || masked[pos] === '\t')) pos += 1;
      if (masked[pos] === ':') {
        let angle = 0;
        pos = scanTopLevel(masked, pos + 1, masked.length, (i, ch) => {
          if (ch === '<') { angle += 1; return null; }
          if (ch === '>' && angle > 0) { angle -= 1; return null; }
          return angle === 0 && /[=,;\n]/.test(ch) ? i : null;
        });
      }
      if (masked[pos] === '=' && masked[pos + 1] !== '=' && masked[pos + 1] !== '>') {
        declPositions.add(nameIdx);
        const { rhs, maskedRhs, end } = readRhsExpr(raw, masked, pos + 1, true);
        if (rhs) {
          bindings.push({ name, rhs, maskedRhs, index: nameIdx });
          extractObjectProps(name, rhs, maskedRhs, nameIdx, bindings);
        }
        pos = end;
      }
      if (masked[pos] === ',') { pos += 1; continue; }
      break;
    }
  }
  const reassignRe = new RegExp(`(?:^|[\\n;{})]|(?<![=!<>])=)\\s*(${ID_RE}(?:\\.${ID_RE})?)\\s*=(?![=>])`, 'g');
  for (let m = reassignRe.exec(masked); m; m = reassignRe.exec(masked)) {
    const name = m[1];
    const nameIdx = m.index + m[0].indexOf(name);
    if (declPositions.has(nameIdx)) continue;
    const { rhs, maskedRhs } = readRhsExpr(raw, masked, m.index + m[0].length, false);
    if (rhs) bindings.push({ name, rhs, maskedRhs, index: nameIdx });
  }
  const paramRe = new RegExp(`(?:\\bfunction(?:\\s+${ID_RE})?\\s*\\(([^)]*)\\)\\s*\\{|\\(([^)]*)\\)\\s*=>\\s*\\{)`, 'g');
  for (let m = paramRe.exec(masked); m; m = paramRe.exec(masked)) {
    const bodyIdx = m.index + m[0].length;
    for (const part of (m[1] || m[2] || '').split(',')) {
      const pName = part.replace(/^\s*\.\.\./, '').split(/[=:]/)[0].trim();
      if (BARE_ID_RE.test(pName)) bindings.push({ name: pName, rhs: '', maskedRhs: '', index: bodyIdx });
    }
  }
  bindings.sort((a, b) => a.index - b.index);
  attachScopes(masked, bindings);
  return bindings;
}

/** Bounded fixed-point alias timeline (max 8 hops, cycle-safe, lexical-scope & reassignment-aware). */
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
    let bestPrior = -1;
    let firstTop = -1;
    for (let i = 0; i < list.length; i += 1) {
      const idx = list[i];
      const b = bindings[idx];
      if (!b.scope || pos < b.scope.start || pos > b.scope.end) continue;
      if (b.index < pos) bestPrior = idx;
      else if (firstTop < 0 && b.scope.depth === 0) firstTop = idx;
    }
    if (bestPrior >= 0) return states[bestPrior];
    return allowForward && firstTop >= 0 ? states[firstTop] : false;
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
function resolveFunctionCtorAliases(raw, masked = stripStringsAndComments(raw)) {
  const empty = { names: [], isTaintedAt: () => false };
  if (!/\bFunction\b/.test(raw)) return { fn: empty, globals: empty };
  const bindings = extractBindings(raw, masked);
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

/** True iff `cleanExpr` (string/comment/regex-masked) references `name` as a value, not an object key. */
function exprReferencesName(cleanExpr, name) {
  const re = new RegExp(`(?<![\\w$.])${escapeId(name)}(?![\\w$])`, 'g');
  for (let m = re.exec(cleanExpr); m; m = re.exec(cleanExpr)) {
    if (/^\s*:/.test(cleanExpr.slice(m.index + m[0].length)) && /(?:^|[{,])\s*$/.test(cleanExpr.slice(0, m.index))) continue;
    return true;
  }
  return false;
}

/** Resolve multi-hop aliases carrying environment data (`process.env` / `Deno.env`). */
function resolveEnvAliases(raw, masked = stripStringsAndComments(raw)) {
  if (!ENV_RE.test(masked)) return { names: [], isTaintedAt: () => false };
  const bindings = extractBindings(raw, masked);
  const refRe = new RegExp(`(?<![\\w$.])(?:${ID_RE}(?:\\.${ID_RE})?)`, 'g');
  return resolveAliasTimeline(bindings, (b, isEnv) => {
    const clean = b.maskedRhs.replace(NON_SECRET_ENV_RE, '');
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
function expandNetworkAliases(raw, masked, seedFns, seedObjs, extraBindings = []) {
  const bindings = [...extractBindings(raw, masked), ...extraBindings].sort((a, b) => a.index - b.index);
  attachScopes(masked, bindings);
  const match = (seeds) => resolveAliasTimeline(bindings, (b, isSeen) => {
    const rhs = normalizeAliasRhs(b.rhs);
    return seeds.has(rhs) || ((BARE_ID_RE.test(rhs) || PROP_REF_RE.test(rhs)) && isSeen(rhs));
  });
  return { fns: match(seedFns), objs: match(seedObjs) };
}

module.exports = {
  MAX_ALIAS_HOPS, NON_SECRET_ENV_RE, ENV_RE, escapeId, stripStringsAndComments, callArgs,
  deadNames, isDeadCondition, liveText, extractBindings,
  resolveFunctionCtorAliases, resolveEnvAliases, expandNetworkAliases, exprReferencesName,
};

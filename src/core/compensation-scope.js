'use strict';

/**
 * compensationScope (#17804 rule 3) — a catch that undoes a resource its try
 * does not own.
 *
 *   const role = await createRole(name);      // (A) create BEFORE the try
 *   try { await createDatabase(name, role); }
 *   catch (e) { await dropRole(role); throw e; }   // undo of A, reachable only
 *                                                  // if the create SUCCEEDED
 *
 * If the create throws part-way (the server made the role, the client timed
 * out), or any statement between the create and the `try` throws, the catch
 * never runs and the resource is orphaned. Tallrig's managed-database
 * provisioner left 93 orphan login roles this way. The mirror fault is a catch
 * that compensates only SOME of what the try created (two creates, one undo).
 *
 * Structure comes from the masked-line brace helpers in guarded-catch.js (the
 * same ones error-swallow reads): `tryBlockBefore`, `findBlockEnd`,
 * `enclosingBlocks`. Pairing is by resource noun (the last word of the callee,
 * or the SQL object kind) plus, when both sides name values, a shared
 * identifier. A bare `rollback()` has no noun and is a transaction rollback,
 * which is correct, so it never pairs.
 */

const { tryBlockBefore, findBlockEnd, enclosingBlocks } = require('./guarded-catch');

const CREATE_VERBS = new Set(['create', 'provision', 'allocate', 'register', 'spawn', 'mint', 'issue']);
const COMP_VERBS = new Set(['delete', 'remove', 'destroy', 'drop', 'rollback', 'undo', 'revoke', 'deprovision', 'teardown', 'release', 'cleanup', 'deallocate', 'unregister', 'terminate']);
const SQL_KINDS = 'ROLE|USER|DATABASE|SCHEMA|EXTENSION|BUCKET|TABLE|VIEW|INDEX|SEQUENCE|SERVER|SUBSCRIPTION';
const SQL_RE = new RegExp(`\\b(CREATE|DROP)\\s+(${SQL_KINDS})\\b([^;]*)`, 'i');
const CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{/;
const CALL_RE = /(?:^|[^\w$.])(?:[\w$]+\??\.)*([A-Za-z_$][\w$]*)\s*\(/g;
const LOOKBEHIND = 60;
const STOP = new Set(['await', 'new', 'this', 'const', 'let', 'var', 'return', 'true', 'false', 'null', 'undefined', 'async', 'function']);

const normNoun = (w) => (w === 'user' ? 'role' : w.replace(/ies$/, 'y').replace(/s$/, ''));
const words = (name) => name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split('_').filter(Boolean);
const idents = (text) => (text.match(/[A-Za-z_$][\w$]*/g) || []).filter((w) => !STOP.has(w));

/** Creates / compensations on one line: [{ op, noun, keys, line }]. */
function opsOnLine(masked, raw, line) {
  const out = [];
  const assigned = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=|^\s*([A-Za-z_$][\w$]*)\s*=(?!=)/.exec(masked);
  CALL_RE.lastIndex = 0;
  let m;
  while ((m = CALL_RE.exec(masked)) !== null) {
    const w = words(m[1]);
    if (w.length < 2) continue;
    const op = CREATE_VERBS.has(w[0]) ? 'create' : COMP_VERBS.has(w[0]) ? 'comp' : null;
    if (!op) continue;
    const args = masked.slice(m.index + m[0].length);
    const keys = new Set(idents(args));
    if (op === 'create' && assigned) keys.add(assigned[1] || assigned[2]);
    out.push({ op, noun: normNoun(w[w.length - 1]), keys, line, callee: m[1] });
  }
  const sql = SQL_RE.exec(raw);
  if (sql && /[`'"]/.test(masked)) {
    const keys = new Set();
    for (const t of sql[3].matchAll(/\$\{([^}]*)\}/g)) idents(t[1]).forEach((k) => keys.add(k));
    out.push({ op: sql[1].toUpperCase() === 'CREATE' ? 'create' : 'comp', noun: normNoun(sql[2].toLowerCase()), keys, line, callee: `${sql[1].toUpperCase()} ${sql[2].toUpperCase()}` });
  }
  return out;
}

const sameResource = (a, b) => a.noun === b.noun && (a.keys.size === 0 || b.keys.size === 0 || [...a.keys].some((k) => b.keys.has(k)));

function opsInRange(masked, raw, from, to, op) {
  const out = [];
  for (let ln = Math.max(0, from); ln <= to && ln < masked.length; ln += 1) {
    if (masked[ln] && masked[ln].trim()) out.push(...opsOnLine(masked[ln], raw[ln] || '', ln).filter((o) => o.op === op));
  }
  return out;
}

const sameBlock = (a, b) => (!a && !b) || Boolean(a && b && a.line === b.line && a.col === b.col);

/** Creates in the try's own block, above it, that the catch undoes. */
function createsBeforeTry(masked, raw, t, comps) {
  const own = enclosingBlocks(masked, t.tryLine, t.tryCol)[0];
  const start = own ? own.line + 1 : Math.max(0, t.tryLine - LOOKBEHIND);
  const found = [];
  for (const c of opsInRange(masked, raw, Math.max(start, t.tryLine - LOOKBEHIND), t.tryLine - 1, 'create')) {
    const col = Math.max(0, masked[c.line].search(/\S/));
    if (!sameBlock(enclosingBlocks(masked, c.line, col + 1)[0], own)) continue;
    if (comps.some((u) => sameResource(c, u))) found.push(c);
  }
  return found;
}

/** Creates inside the try for which the catch has no undo, while it undoes a sibling of the same kind. */
function createsInTryWithoutUndo(masked, raw, t, catchLine, comps) {
  const inside = opsInRange(masked, raw, t.openLine, catchLine, 'create');
  const missed = [];
  for (const noun of new Set(inside.map((c) => c.noun))) {
    const group = inside.filter((c) => c.noun === noun);
    const undo = comps.filter((u) => u.noun === noun);
    if (group.length < 2 || undo.length === 0) continue;
    const uncovered = group.filter((c) => !undo.some((u) => sameResource(c, u)));
    if (uncovered.length > 0 && uncovered.length < group.length) missed.push(...uncovered);
  }
  return missed;
}

/**
 * @param {string[]} masked lines with strings/comments blanked (BaseModule._maskedLines)
 * @param {string[]} raw    the same lines, raw (SQL text lives inside the strings)
 * @returns {Array<{kind:'before'|'partial', line:number, catchLine:number, tryLine:number, callee:string, undo:string}>} 1-based lines
 */
function compensationScopeFindings(masked, raw) {
  const out = [];
  for (let i = 0; i < masked.length; i += 1) {
    const cm = CATCH_RE.exec(masked[i] || '');
    if (!cm) continue;
    const t = tryBlockBefore(masked, i, cm.index);
    const end = t && findBlockEnd(masked, i, cm.index);
    if (!end) continue;
    const comps = opsInRange(masked, raw, i, end.line, 'comp');
    if (comps.length === 0) continue;
    const base = { catchLine: i + 1, tryLine: t.tryLine + 1 };
    for (const c of createsBeforeTry(masked, raw, t, comps)) {
      out.push({ ...base, kind: 'before', line: c.line + 1, callee: c.callee, undo: comps.find((u) => sameResource(c, u)).callee });
    }
    for (const c of createsInTryWithoutUndo(masked, raw, t, i, comps)) {
      out.push({ ...base, kind: 'partial', line: c.line + 1, callee: c.callee, undo: comps[0].callee });
    }
  }
  return out;
}

module.exports = { compensationScopeFindings };

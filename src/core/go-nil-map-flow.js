'use strict';

/**
 * Go nil-map write flow checker (CWE-476).
 *
 * Writing to a nil Go map panics at runtime (`assignment to entry in nil map`).
 * Only fires when the file positively proves the written target is a `map[...]`
 * and has no visible allocation or nil guard:
 *   1. Local nil map: `var m map[K]V` followed by `m[k] = v` / `m[k]++` without
 *      `m = make(...)`, `m = map[...]{}`, or an `if m == nil` / `if m != nil` guard.
 *   2. Struct field map: `type T struct { f map[K]V }` with a method
 *      `func (r *T) M(...)` writing `r.f[k] = v` / `r.f[k]++`, when neither the
 *      method guards/allocates `r.f` nor any constructor in the file initializes `T{f: ...}`.
 */

const MAP_WRITE_RE = /\b([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?)\s*\[[^\]\n]+\]\s*(?:=(?!=)|[+\-*/%&|^]=|\+\+|--)/;
const METHOD_HEAD_RE = /^func\s*\(\s*([A-Za-z_]\w*)\s+\*?([A-Za-z_]\w*)\s*\)\s*([A-Za-z_]\w*)\s*\(/;
const FUNC_HEAD_RE = /^func\b/;
const TYPE_STRUCT_RE = /^type\s+([A-Za-z_]\w*)\s+struct\s*\{/;
const STRUCT_MAP_FIELD_RE = /^\s*([A-Za-z_]\w*)\s+map\s*\[/;

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findEnclosingGoFunc(maskedLines, index) {
  const minLine = Math.max(0, index - 300);
  for (let k = index; k >= minLine; k -= 1) {
    if (FUNC_HEAD_RE.test(maskedLines[k])) return k;
  }
  return -1;
}

/** Collect `structName -> Set(mapFieldName)` declared in this Go file. */
function collectStructMapFields(maskedLines) {
  const structs = new Map();
  let curStruct = null;
  let depth = 0;
  for (let i = 0; i < maskedLines.length; i += 1) {
    const line = maskedLines[i] || '';
    if (!curStruct) {
      const m = TYPE_STRUCT_RE.exec(line);
      if (m) {
        curStruct = m[1];
        if (!structs.has(curStruct)) structs.set(curStruct, new Set());
        depth = (line.match(/\{/g) || []).length - (line.match(/\}/g) || []).length;
        if (depth <= 0) curStruct = null;
      }
      continue;
    }
    if (depth === 1) {
      const fm = STRUCT_MAP_FIELD_RE.exec(line);
      if (fm) structs.get(curStruct).add(fm[1]);
    }
    depth += (line.match(/\{/g) || []).length - (line.match(/\}/g) || []).length;
    if (depth <= 0) curStruct = null;
  }
  return structs;
}

/**
 * Does any constructor/factory literal in the file construct `structName` with
 * an explicit initializer for `fieldName` (e.g. `&Counter{hits: make(...)}`)?
 */
function fileInitializesStructField(maskedLines, structName, fieldName) {
  const ctorRe = new RegExp(`\\b${escapeRe(structName)}\\s*\\{`);
  const fieldInitRe = new RegExp(`\\b${escapeRe(fieldName)}\\s*:`);
  for (let i = 0; i < maskedLines.length; i += 1) {
    if (!ctorRe.test(maskedLines[i])) continue;
    let depth = 0;
    for (let k = i; k < Math.min(maskedLines.length, i + 40); k += 1) {
      const ln = maskedLines[k];
      if (fieldInitRe.test(ln)) return true;
      depth += (ln.match(/\{/g) || []).length - (ln.match(/\}/g) || []).length;
      if (depth <= 0) break;
    }
  }
  return false;
}

/** Has `target` (e.g. `c.hits` or `m`) been guarded against nil or assigned before `index`? */
function guardedOrAllocatedBefore(maskedLines, fnStart, index, target) {
  const esc = escapeRe(target);
  const nilCheckRe = new RegExp(`\\b${esc}\\s*(?:==|!=)\\s*nil\\b|\\bnil\\s*(?:==|!=)\\s*${esc}\\b`);
  const assignRe = new RegExp(`\\b${esc}\\s*(?::?=)\\s*(?:make\\s*\\(|map\\s*\\[|[A-Za-z_])`);
  // Also allow a method helper call like `c.init()` / `c.ensureInit()` on the same receiver
  const recv = target.includes('.') ? target.split('.')[0] : null;
  const initHelperRe = recv
    ? new RegExp(`\\b${escapeRe(recv)}\\s*\\.\\s*(?:init|ensure|setup|reset)[A-Za-z0-9_]*\\s*\\(`)
    : null;

  for (let k = fnStart + 1; k < index; k += 1) {
    const ln = maskedLines[k] || '';
    if (nilCheckRe.test(ln) || assignRe.test(ln)) return true;
    if (initHelperRe && initHelperRe.test(ln)) return true;
  }
  return false;
}

/**
 * Returns true when `ctx.index` writes to a map proven to be nil or an
 * uninitialized struct map field with no nil guard and no constructor initializer.
 *
 * @param {{ masked: string, maskedLines: string[], index: number }} ctx
 * @returns {boolean}
 */
function nilMapWrite(ctx) {
  if (!ctx || !ctx.masked) return false;
  const wm = MAP_WRITE_RE.exec(ctx.masked);
  if (!wm) return false;
  const target = wm[1];
  const lines = ctx.maskedLines || [];
  const fnStart = findEnclosingGoFunc(lines, ctx.index);
  if (fnStart < 0) return false;

  // Case 1: Struct method field write `c.hits[k] = v` / `c.hits[k]++`
  if (target.includes('.')) {
    const [recv, field] = target.split('.');
    const mh = METHOD_HEAD_RE.exec(lines[fnStart] || '');
    if (!mh || mh[1] !== recv) return false;
    const structName = mh[2];
    const structs = ctx._goStructMapFields || (ctx._goStructMapFields = collectStructMapFields(lines));
    const fields = structs.get(structName);
    if (!fields || !fields.has(field)) return false;
    if (guardedOrAllocatedBefore(lines, fnStart, ctx.index, target)) return false;
    if (fileInitializesStructField(lines, structName, field)) return false;
    return true;
  }

  // Case 2: Local nil map declaration `var m map[K]V` (without initializer)
  const varDeclRe = new RegExp(`^\\s*var\\s+${escapeRe(target)}\\s+map\\s*\\[[^\\n=]+$`);
  let declaredNilAt = -1;
  for (let k = fnStart + 1; k < ctx.index; k += 1) {
    if (varDeclRe.test(lines[k] || '')) {
      declaredNilAt = k;
      break;
    }
  }
  if (declaredNilAt < 0) return false;
  if (guardedOrAllocatedBefore(lines, declaredNilAt, ctx.index, target)) return false;
  return true;
}

module.exports = { nilMapWrite, collectStructMapFields };

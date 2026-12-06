'use strict';
/**
 * A scan result is UNTRUSTED INPUT (ADR-010). The child that produced it ran
 * customer code, so every byte of it is attacker-controlled. This validator is
 * the one gate between the child's output and storage (the worker calls it before
 * `finish`; the web side's finalize pass calls the same function before it renders
 * or forwards anything). It enforces:
 *   - a closed set of top-level keys (the ScanResult shape, scan-executor.ts)
 *   - scalar types, finite numbers, bounded strings and arrays
 *   - a depth cap and a serialized size cap on the free-form parts
 *   - no `__proto__` / `constructor` / `prototype` keys anywhere
 * It never "fixes" a value: a result that fails is rejected whole. Validation is
 * not escaping: every place that renders a field (PR comment, status page, API
 * JSON consumers, emails) still escapes it for its own context.
 */

const LIMITS = Object.freeze({ maxBytes: 8 * 1024 * 1024, maxDepth: 10, maxString: 8000, maxArray: 5000, maxKeys: 64, maxModules: 300 });
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const TOP = Object.freeze({
  status: 'enum:complete|failed', modules: 'modules', totalModules: 'num', completedModules: 'num', totalIssues: 'num',
  totalFixed: 'num', duration: 'num', authSource: 'str?', error: 'str', notChecked: 'bool', notCheckedReason: 'str',
  filesAnalysed: 'num', filesInRepo: 'num', coverageTruncated: 'bool', coverageReason: 'str?', coverageReasonKind: 'str?', readCoverage: 'free', engine: 'enum:cli|runTier', findings: 'free',
  findingSummary: 'free', rootCause: 'free', engineMeta: 'free', changedFiles: 'num?', baseRef: 'str?',
});
const MODULE_KEYS = Object.freeze({
  name: 'str', status: 'str', checks: 'num', issues: 'num', duration: 'num', details: 'strs', skipped: 'str', skipReason: 'str', crashed: 'str',
  costUsd: 'num', tokensIn: 'num', tokensOut: 'num', budgetSeconds: 'num',
});

function checkFree(v, depth, where, problems) {
  if (problems.length) return;
  if (v === null || typeof v === 'boolean') return;
  if (typeof v === 'number') { if (!Number.isFinite(v)) problems.push(`${where}: non-finite number`); return; }
  if (typeof v === 'string') { if (v.length > LIMITS.maxString) problems.push(`${where}: string over ${LIMITS.maxString}`); return; }
  if (depth >= LIMITS.maxDepth) { problems.push(`${where}: deeper than ${LIMITS.maxDepth}`); return; }
  if (Array.isArray(v)) {
    if (v.length > LIMITS.maxArray) { problems.push(`${where}: array over ${LIMITS.maxArray}`); return; }
    v.forEach((x, i) => checkFree(x, depth + 1, `${where}[${i}]`, problems));
    return;
  }
  if (typeof v === 'object') {
    const keys = Object.keys(v);
    if (keys.length > LIMITS.maxKeys) { problems.push(`${where}: more than ${LIMITS.maxKeys} keys`); return; }
    for (const k of keys) {
      if (FORBIDDEN_KEYS.has(k)) { problems.push(`${where}: forbidden key ${k}`); return; }
      checkFree(v[k], depth + 1, `${where}.${k}`, problems);
    }
    return;
  }
  problems.push(`${where}: unsupported type ${typeof v}`);
}

function checkTyped(v, spec, where, problems) {
  const optional = spec.endsWith('?');
  const base = optional ? spec.slice(0, -1) : spec;
  if (optional && v === null) return;
  if (base === 'num') { if (typeof v !== 'number' || !Number.isFinite(v)) problems.push(`${where}: not a finite number`); } else if (base === 'str') { if (typeof v !== 'string' || v.length > LIMITS.maxString) problems.push(`${where}: not a bounded string`); } else if (base === 'bool') { if (typeof v !== 'boolean') problems.push(`${where}: not a boolean`); } else if (base === 'strs') {
    if (!Array.isArray(v) || v.length > LIMITS.maxArray || v.some((x) => typeof x !== 'string' || x.length > LIMITS.maxString)) problems.push(`${where}: not a bounded string array`);
  } else if (base.startsWith('enum:')) { if (!base.slice(5).split('|').includes(v)) problems.push(`${where}: not one of ${base.slice(5)}`); } else if (base === 'free') { checkFree(v, 0, where, problems); } else if (base === 'modules') { checkModules(v, where, problems); }
}

function checkModules(v, where, problems) {
  if (!Array.isArray(v) || v.length > LIMITS.maxModules) { problems.push(`${where}: not a bounded array`); return; }
  v.forEach((m, i) => {
    if (!m || typeof m !== 'object' || Array.isArray(m)) { problems.push(`${where}[${i}]: not an object`); return; }
    for (const k of Object.keys(m)) {
      if (!Object.prototype.hasOwnProperty.call(MODULE_KEYS, k)) problems.push(`${where}[${i}]: unknown key ${k}`);
      else checkTyped(m[k], MODULE_KEYS[k], `${where}[${i}].${k}`, problems);
    }
  });
}

/** @returns {{ok:true, value:object} | {ok:false, problems:string[]}} */
function validateScanResult(raw) {
  const problems = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, problems: ['result is not an object'] };
  let bytes;
  try { bytes = Buffer.byteLength(JSON.stringify(raw)); } catch { return { ok: false, problems: ['result is not serializable'] }; }
  if (bytes > LIMITS.maxBytes) return { ok: false, problems: [`result is ${bytes} bytes, over ${LIMITS.maxBytes}`] };
  if (typeof raw.status !== 'string') problems.push('status is required');
  for (const k of Object.keys(raw)) {
    if (FORBIDDEN_KEYS.has(k)) problems.push(`forbidden key ${k}`);
    else if (!Object.prototype.hasOwnProperty.call(TOP, k)) problems.push(`unknown key ${k}`);
    else checkTyped(raw[k], TOP[k], k, problems);
    if (problems.length >= 20) break;
  }
  return problems.length ? { ok: false, problems } : { ok: true, value: raw };
}

module.exports = { validateScanResult, LIMITS };

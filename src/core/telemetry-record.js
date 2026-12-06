'use strict';
/**
 * What one telemetry record may hold: the field allow-list and the value sets. The recorder and
 * the uploader (scan-telemetry.js) and the server (scan-telemetry-sanitize.js) read this one file.
 * A field that is not named here is never copied, whatever an older buffer or client carries.
 */
const { isBuiltInModuleName, isBuiltInSuiteName, classRuleCounts } = require('./rule-identity');
const { GATE_STATUSES } = require('./report-schema');

const MAX_MODULES_PER_RECORD = 200; // sanity cap: the engine has 125
const MAX_RULES_PER_RECORD = 400;

// Where a scan ran, for the usage view (the Fifty, move 51).
const SURFACES = Object.freeze(['cli', 'mcp', 'action', 'vscode']);
// `website`: the hosted scan route; `estate`: our own repositories (estate-flywheel.js).
const RECORD_SOURCES = Object.freeze([...SURFACES, 'website', 'estate']);
// Hosted scans that are not an engine suite: the paid tier, and the scan worker's engine run.
const HOSTED_SUITES = new Set(['scan_fix', 'deterministic']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const word = (v) => (typeof v === 'string' ? v.trim() : '');
const count = (n) => (typeof n === 'number' && Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0);
const eventIdOf = (v) => (UUID_RE.test(word(v)) ? word(v).toLowerCase() : null);
const surfaceOf = (v) => (SURFACES.includes(word(v).toLowerCase()) ? word(v).toLowerCase() : null);
const sourceOf = (v) => (RECORD_SOURCES.includes(word(v)) ? word(v) : 'unknown');
const gateStatusOf = (v) => (GATE_STATUSES.includes(v) ? v : 'BLOCKED'); // never a fake pass

/** A suite may be named in the customer's `.gatetest.json`: that one is `custom`. */
function suiteOf(v) {
  const s = word(v);
  if (!s || s === 'unknown') return 'unknown';
  return isBuiltInSuiteName(s) || HOSTED_SUITES.has(s) ? s : 'custom';
}

/** A custom module carries the customer's file name: null. */
function moduleOf(m) {
  if (!m || !isBuiltInModuleName(m.name)) return null;
  return {
    name: m.name,
    errors: count(m.errors),
    warnings: count(m.warnings),
    soft: count(m.soft),
    suppressed: count(m.suppressed),
    status: m.status === 'failed' || m.status === 'skipped' ? m.status : 'ok',
  };
}

/** Per-rule allow-list: class id + clamped non-negative ints (optional fixed/dismissed). */
function ruleOf(r) {
  if (!r || typeof r !== 'object') return null;
  const fixed = count(r.fixed);
  const dismissed = count(r.dismissed);
  return {
    id: r.id,
    fired: count(r.fired),
    silenced: count(r.silenced),
    ...(fixed > 0 ? { fixed } : {}),
    ...(dismissed > 0 ? { dismissed } : {}),
  };
}

/** The record that may leave the machine, rebuilt field by field from any record-shaped object. */
function narrowRecord(raw) {
  const modules = Array.isArray(raw.modules) ? raw.modules : [];
  const eventId = eventIdOf(raw.eventId);
  const ts = new Date(word(raw.ts));
  return {
    ...(eventId ? { eventId } : {}),
    ...(Number.isNaN(ts.getTime()) ? {} : { ts: ts.toISOString() }),
    source: sourceOf(raw.source),
    surface: surfaceOf(raw.surface) || surfaceOf(raw.source) || 'cli',
    suite: suiteOf(raw.suite),
    gateStatus: gateStatusOf(raw.gateStatus),
    durationMs: count(raw.durationMs),
    totalErrors: count(raw.totalErrors),
    totalWarnings: count(raw.totalWarnings),
    modules: modules.slice(0, MAX_MODULES_PER_RECORD).map(moduleOf).filter(Boolean),
    rules: classRuleCounts(raw.rules).slice(0, MAX_RULES_PER_RECORD).map(ruleOf).filter(Boolean),
  };
}

module.exports = {
  narrowRecord, moduleOf, ruleOf, suiteOf, sourceOf, surfaceOf, eventIdOf, gateStatusOf, count, SURFACES, MAX_MODULES_PER_RECORD, MAX_RULES_PER_RECORD,
};

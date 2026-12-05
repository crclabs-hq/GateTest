'use strict';
/**
 * Pure sanitizer for incoming scan-telemetry records — the defense-in-depth
 * PII guard for POST /api/telemetry/scan. Kept as plain JS (no db import) so it
 * is unit-testable directly from node --test AND importable by the TS store
 * (scan-telemetry-store.ts).
 *
 * The recorder (src/core/scan-telemetry.js) already strips PII at source; this
 * is the second wall: any record carrying a path/content/message-shaped key is
 * REJECTED outright rather than trusted.
 */

// The one list of what a rule id, a module name and each field's value may be: the engine's own.
const { isClassRuleId, classListAvailable, CLASS_LIST_NOT_CHECKED } = require('../../../src/core/rule-identity');
const {
  moduleOf, suiteOf, sourceOf, surfaceOf, eventIdOf, gateStatusOf, count: nonNegInt, SURFACES, MAX_MODULES_PER_RECORD, MAX_RULES_PER_RECORD,
} = require('../../../src/core/telemetry-record');

const MAX_RULE_LEN = 120;
// A rule id is `module:rule[:qualifier]` — identifier characters only. A slash,
// a backslash or whitespace means a path or text leaked past the recorder.
const RULE_ID_RE = /^[A-Za-z0-9_.:@*-]{1,120}$/;

// The local surfaces a record may name: the engine's one list.
const LOCAL_SURFACES = SURFACES;

// The sources a PUBLIC figure (the /noise page and /api/noise) may count: the
// real surfaces plus the hosted scan route's own 'website' record. Any source
// outside the engine's fixed set (a test, fixture or probe row) is stored as
// 'unknown' and never published (GT-F.27).
const PUBLIC_FIGURE_SOURCES = Object.freeze([...LOCAL_SURFACES, 'website']);

function isPublicFigureSource(v) {
  return typeof v === 'string' && PUBLIC_FIGURE_SOURCES.includes(v);
}

// Keys that must NEVER appear on an anonymized record. Their presence means a
// malformed or hostile client, so the whole record is rejected.
const FORBIDDEN_KEYS = new Set([
  'file', 'path', 'filepath', 'filePath', 'content', 'code', 'snippet',
  'repo', 'repoUrl', 'repository', 'url', 'message', 'detail', 'line',
]);

function hasForbiddenKey(obj) {
  return Object.keys(obj).some((k) => FORBIDDEN_KEYS.has(k));
}

/**
 * Validate + sanitize one incoming record.
 * `rulesRefused` counts rule ids that are not class ids: dropped, never stored.
 * @returns {{ok: true, record: object, rulesRefused: number} | {ok: false, reason: string}}
 */
function sanitizeRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'not-an-object' };
  }
  if (!classListAvailable()) return { ok: false, reason: CLASS_LIST_NOT_CHECKED };
  if (hasForbiddenKey(raw)) return { ok: false, reason: 'forbidden-key-present' };

  const modulesRaw = Array.isArray(raw.modules) ? raw.modules : [];
  if (modulesRaw.length > MAX_MODULES_PER_RECORD) return { ok: false, reason: 'too-many-modules' };

  const modules = [];
  for (const m of modulesRaw) {
    if (!m || typeof m !== 'object' || Array.isArray(m)) continue;
    if (hasForbiddenKey(m)) return { ok: false, reason: 'forbidden-key-in-module' };
    const row = moduleOf(m); // null: a custom module carries the customer's file name
    if (!row) continue;
    delete row.suppressed; // local memory only
    modules.push(row);
  }

  const rulesRaw = Array.isArray(raw.rules) ? raw.rules : [];
  if (rulesRaw.length > MAX_RULES_PER_RECORD) return { ok: false, reason: 'too-many-rules' };
  const rules = [];
  let rulesRefused = 0;
  for (const r of rulesRaw) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
    if (hasForbiddenKey(r)) return { ok: false, reason: 'forbidden-key-in-rule' };
    const id = typeof r.id === 'string' && r.id.length <= MAX_RULE_LEN && RULE_ID_RE.test(r.id) ? r.id : null;
    if (!id) return { ok: false, reason: 'rule-id-not-an-identifier' };
    if (!isClassRuleId(id)) { rulesRefused++; continue; }
    const fixed = nonNegInt(r.fixed);
    const dismissed = nonNegInt(r.dismissed);
    rules.push({
      id,
      fired: nonNegInt(r.fired),
      silenced: nonNegInt(r.silenced),
      ...(fixed > 0 ? { fixed } : {}),
      ...(dismissed > 0 ? { dismissed } : {}),
    });
  }
  // Optional usage counts: carried only when the client sent a real number, so
  // a deterministic local scan (which sends none) books zero tokens, not a guess.
  const usage = {};
  if (typeof raw.tokensIn === 'number' && Number.isFinite(raw.tokensIn)) usage.tokensIn = nonNegInt(raw.tokensIn);
  if (typeof raw.tokensOut === 'number' && Number.isFinite(raw.tokensOut)) usage.tokensOut = nonNegInt(raw.tokensOut);
  const eventId = eventIdOf(raw.eventId);
  return {
    ok: true,
    record: {
      ...usage,
      ...(eventId ? { eventId } : {}),
      source: sourceOf(raw.source),
      // Older clients send no surface; their `source` ('cli' | 'mcp' | ...) is the best answer.
      surface: surfaceOf(raw.surface) || surfaceOf(raw.source) || 'cli',
      suite: suiteOf(raw.suite),
      gateStatus: gateStatusOf(raw.gateStatus),
      durationMs: nonNegInt(raw.durationMs),
      moduleCount: modules.length,
      totalErrors: nonNegInt(raw.totalErrors),
      totalWarnings: nonNegInt(raw.totalWarnings),
      modules,
      rules,
    },
    rulesRefused,
  };
}

module.exports = { sanitizeRecord, LOCAL_SURFACES, PUBLIC_FIGURE_SOURCES, isPublicFigureSource };

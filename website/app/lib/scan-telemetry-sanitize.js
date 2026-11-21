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

// The verdicts an engine may report — the engine's one enum, imported (a
// private copy here dropped PARTIAL / NOT_CHECKED to BLOCKED, 2026-10-15).
const { GATE_STATUSES } = require('../../../src/core/report-schema');
// The one definition of a rule CLASS id (engine: src/core/rule-class-id.js).
const { classRuleId } = require('../../../src/core/rule-class-id');

const MAX_MODULE_LEN = 100;
const MAX_SOURCE_LEN = 20;
const MAX_SUITE_LEN = 30;
const MAX_MODULES_PER_RECORD = 200;
const MAX_RULES_PER_RECORD = 400;
const MAX_RULE_LEN = 120;
// A rule id is `module:rule[:qualifier]` — identifier characters only. A slash,
// a backslash or whitespace means a path or text leaked past the recorder.
const RULE_ID_RE = /^[A-Za-z0-9_.:@*-]{1,120}$/;

// The local surfaces a record may name (engine: src/core/scan-telemetry.js
// SURFACES; ledger: usage-ledger.js SURFACES). Anything else is not trusted.
const LOCAL_SURFACES = Object.freeze(['cli', 'mcp', 'action', 'vscode']);

// The sources a PUBLIC figure (the /noise page and /api/noise) may count: the
// real surfaces plus the hosted scan route's own 'website' record. The
// sanitizer keeps any other `source` string as sent, so a test, fixture or
// probe row ('test', 'unknown', ...) is stored but never published (GT-F.27).
const PUBLIC_FIGURE_SOURCES = Object.freeze([...LOCAL_SURFACES, 'website']);

function isPublicFigureSource(v) {
  return typeof v === 'string' && PUBLIC_FIGURE_SOURCES.includes(v);
}

// The client-minted per-scan id (engine: scan-telemetry.js eventId). Accepted only
// as a UUID, so it cannot be used to smuggle text; anything else is dropped and
// the record is simply not de-duplicable (an older client).
const EVENT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function eventIdOf(v) {
  return typeof v === 'string' && EVENT_ID_RE.test(v.trim()) ? v.trim().toLowerCase() : null;
}

function surfaceOf(v) {
  const t = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return LOCAL_SURFACES.includes(t) ? t : null;
}

// Keys that must NEVER appear on an anonymized record. Their presence means a
// malformed or hostile client, so the whole record is rejected.
const FORBIDDEN_KEYS = new Set([
  'file', 'path', 'filepath', 'filePath', 'content', 'code', 'snippet',
  'repo', 'repoUrl', 'repository', 'url', 'message', 'detail', 'line',
]);

function clampStr(s, max) {
  if (typeof s !== 'string') return null;
  const t = s.trim();
  if (!t) return null;
  return t.replace(/[/\\]/g, '-').slice(0, max);
}

function nonNegInt(n) {
  return typeof n === 'number' && Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
}

function hasForbiddenKey(obj) {
  return Object.keys(obj).some((k) => FORBIDDEN_KEYS.has(k));
}

/**
 * Validate + sanitize one incoming record.
 * @returns {{ok: true, record: object, rulesRefused: number, rulesDropped: number} | {ok: false, reason: string}}
 */
function sanitizeRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'not-an-object' };
  }
  if (hasForbiddenKey(raw)) return { ok: false, reason: 'forbidden-key-present' };

  const modulesRaw = Array.isArray(raw.modules) ? raw.modules : [];
  if (modulesRaw.length > MAX_MODULES_PER_RECORD) return { ok: false, reason: 'too-many-modules' };

  const modules = [];
  for (const m of modulesRaw) {
    if (!m || typeof m !== 'object' || Array.isArray(m)) continue;
    if (hasForbiddenKey(m)) return { ok: false, reason: 'forbidden-key-in-module' };
    const name = clampStr(m.name, MAX_MODULE_LEN);
    if (!name) continue;
    const status = m.status === 'failed' || m.status === 'skipped' ? m.status : 'ok';
    modules.push({
      name,
      errors: nonNegInt(m.errors),
      warnings: nonNegInt(m.warnings),
      soft: nonNegInt(m.soft),
      status,
    });
  }

  const rulesRaw = Array.isArray(raw.rules) ? raw.rules : [];
  if (rulesRaw.length > MAX_RULES_PER_RECORD) return { ok: false, reason: 'too-many-rules' };
  const rules = [];
  let rulesRefused = 0;
  let rulesDropped = 0;
  for (const r of rulesRaw) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
    if (hasForbiddenKey(r)) return { ok: false, reason: 'forbidden-key-in-rule' };
    const id = typeof r.id === 'string' && r.id.length <= MAX_RULE_LEN && RULE_ID_RE.test(r.id) ? r.id : null;
    if (!id) return { ok: false, reason: 'rule-id-not-an-identifier' };
    // Defence in depth: only a CLASS id is stored. A full id such as
    // `dependencies:wildcard:bundler:solid_queue` embeds the scanned repo's
    // dependency name; it is refused (not stored, not collapsed), the rest of
    // the record is kept, and the count is reported.
    // Same function and table as the engine. An id whose root is no module's id
    // prefix is dropped whole (rulesDropped); one with an unknown segment is refused.
    const cls = classRuleId(id);
    if (cls === null) { rulesDropped++; continue; }
    if (cls !== id) { rulesRefused++; continue; }
    rules.push({ id, fired: nonNegInt(r.fired), silenced: nonNegInt(r.silenced) });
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
      source: clampStr(raw.source, MAX_SOURCE_LEN) || 'unknown',
      // Older clients send no surface; their `source` ('cli' | 'mcp' | ...) is the best answer.
      surface: surfaceOf(raw.surface) || surfaceOf(raw.source) || 'cli',
      suite: clampStr(raw.suite, MAX_SUITE_LEN) || 'unknown',
      // A value of the engine's GATE_STATUSES (src/core/report-schema.js); anything else is BLOCKED.
      gateStatus: GATE_STATUSES.includes(raw.gateStatus) ? raw.gateStatus : 'BLOCKED',
      durationMs: nonNegInt(raw.durationMs),
      moduleCount: modules.length,
      totalErrors: nonNegInt(raw.totalErrors),
      totalWarnings: nonNegInt(raw.totalWarnings),
      modules,
      rules,
    },
    rulesRefused,
    rulesDropped,
  };
}

module.exports = { sanitizeRecord, LOCAL_SURFACES, PUBLIC_FIGURE_SOURCES, isPublicFigureSource };

'use strict';
/**
 * Unified single-read standing and telemetry demotion evaluator (GT-S.12).
 *
 * Reads and indexes the standing ledger and field demotion map ONCE at scan
 * startup (readsCount === 1, stats().ledgerReads === 1), enforcing Doctrine 16:
 *   - lowerBound >= 0.95 (proven) and not demoted -> blocking ('error')
 *   - 0.80 <= lowerBound < 0.95 (or unproven / demoted) -> advisory ('warning')
 *   - lowerBound < 0.80 -> not_checked (printed with reason, never passed;
 *     protected families secrets / supply-chain / injection floor at 'warning')
 */

const fs = require('fs');
const {
  MIN_JUDGED, PROVEN_BOUND, WARNING_BOUND, DEFAULT_LEDGER_PATH,
  PROTECTED_FAMILIES, protectedFamily, protectedFamilyFor,
} = require('./rule-standing');
const { DEFAULT_PATH: DEFAULT_DEMOTION_PATH } = require('./rule-demotion');
const { ruleIdentity, classRuleId, isPooledClass } = require('./rule-identity');

function fmtBound(value) {
  const fixed2 = value.toFixed(2);
  return Math.abs(value - Number(fixed2)) < 1e-9 ? fixed2 : String(Math.round(value * 10000) / 10000);
}

function readSourceOnce(source, fallbackPath, readFile) {
  if (typeof source === 'function') {
    try { return { ok: true, data: source(), error: null, reads: 1 }; } catch (err) {
      return { ok: false, data: null, error: (err && err.message) || 'loader error', reads: 1 };
    }
  }
  if (typeof source === 'string' || (source === undefined && fallbackPath)) {
    const filePath = typeof source === 'string' ? source : fallbackPath;
    try { return { ok: true, data: JSON.parse(readFile(filePath, 'utf8')), error: null, reads: 1 }; } catch (err) {
      return { ok: false, data: null, error: String((err && (err.code || err.message)) || 'read error'), reads: 1 };
    }
  }
  if (source && typeof source === 'object') return { ok: true, data: source, error: null, reads: 1 };
  return { ok: false, data: null, error: 'missing standing ledger', reads: 1 };
}

function indexStandingLedger(raw) {
  if (!raw || typeof raw !== 'object') {
    return { status: 'unavailable', byRule: new Map(), error: 'invalid standing ledger payload' };
  }
  const byRule = new Map();
  if (raw instanceof Map) {
    for (const [k, v] of raw.entries()) if (typeof k === 'string' && v && typeof v === 'object') byRule.set(k, v);
    return { status: 'ok', byRule, error: null };
  }
  if (!Array.isArray(raw.rules)) return { status: 'unavailable', byRule, error: 'standing ledger missing rules array' };
  for (const row of raw.rules) if (row && typeof row.ruleId === 'string' && row.ruleId) byRule.set(row.ruleId, row);
  return { status: 'ok', byRule, error: null };
}

function normalizeDemotionEntry(val) {
  if (val === true) return { from: 'error', to: 'warning', reason: 'telemetry demoted' };
  if (!val || typeof val !== 'object' || val.demoted === false || (val.to && val.to !== 'warning')) return null;
  return {
    from: val.from || 'error', to: 'warning', reason: val.reason || 'telemetry demotion',
    ...(typeof val.silencedRate === 'number' ? { silencedRate: val.silencedRate } : {}),
    ...(typeof val.sampleSize === 'number' ? { sampleSize: val.sampleSize } : {}),
  };
}

function indexDemotionMap(raw) {
  const byDemotion = new Map();
  if (!raw || typeof raw !== 'object') return { status: 'unavailable', byDemotion };
  const table = (raw.demotions && typeof raw.demotions === 'object' && !(raw instanceof Map)) ? raw.demotions : raw;
  const entries = table instanceof Map ? [...table.entries()] : Object.entries(table);
  for (const [ruleId, val] of entries) {
    const norm = normalizeDemotionEntry(val);
    if (ruleId && norm) byDemotion.set(ruleId, norm);
  }
  return { status: 'ok', byDemotion };
}

function resolveFamily(ruleId, entry, meta) {
  const mod = (meta && meta.module) || (entry && entry.module) || null;
  const cls = (meta && (meta.cls || meta.class)) || null;
  const direct = protectedFamilyFor({ module: mod, rule: ruleId, cls });
  if (direct) return direct;
  const lead = String(ruleId || '').split(':')[0];
  return Object.prototype.hasOwnProperty.call(PROTECTED_FAMILIES, lead) ? lead : protectedFamily(lead);
}

function lookupDemotion(ruleId, byDemotion) {
  if (!ruleId || !byDemotion.size) return null;
  for (const id of [ruleId, classRuleId(ruleId)]) {
    if (id && !isPooledClass(id) && byDemotion.has(id)) return byDemotion.get(id);
  }
  return null;
}

function makeDecision(f) {
  return Object.freeze({
    ruleId: f.ruleId, band: f.band, state: f.state, severity: f.severity,
    blocking: f.blocking, passed: false, lowerBound: f.lowerBound,
    demoted: Boolean(f.demoted), demotedBy: f.demotedBy || null,
    protectedFamily: f.family || null, standingReason: f.reason,
    reason: f.reason, printedReason: f.printedReason || null,
  });
}

function evaluateBelowBar(ctx, lowerBound, isDemoted, demotedBy) {
  const { ruleId, family, notCheckedBar } = ctx;
  const cmp = `${fmtBound(lowerBound)} < ${fmtBound(notCheckedBar)}`;
  if (family) {
    const reason = `advisory: precision lower bound ${cmp}; protected family "${family}" floored at warning`;
    return makeDecision({ ruleId, lowerBound, family, demoted: isDemoted, demotedBy, band: 'advisory', state: 'advisory', severity: 'warning', blocking: false, reason });
  }
  const reason = `not checked: precision lower bound ${cmp} bar${isDemoted ? '; telemetry demoted' : ''}`;
  return makeDecision({
    ruleId, lowerBound, family: null, demoted: isDemoted, demotedBy,
    band: 'not_checked', state: 'not_checked', severity: 'info', blocking: false,
    reason, printedReason: `[NOT CHECKED] ${ruleId}: precision lower bound ${cmp} bar`,
  });
}

function evaluateAboveBar(ctx, lowerBound, isDemoted, demotedBy) {
  const { ruleId, sev, entry, family, blockingBar } = ctx;
  const disqualified = entry.controlPair === false || entry.standing === 'unproven'
    || entry.standing === 'warning' || (typeof entry.n === 'number' && entry.n < MIN_JUDGED);
  if (isDemoted) {
    return makeDecision({ ruleId, lowerBound, family, demoted: true, demotedBy, band: 'advisory', state: 'advisory', severity: 'warning', blocking: false, reason: `advisory: demoted from blocking (${demotedBy.reason})` });
  }
  if (!disqualified && sev === 'error') {
    return makeDecision({ ruleId, lowerBound, family, demoted: false, band: 'blocking', state: 'blocking', severity: 'error', blocking: true, reason: `proven: precision lower bound ${fmtBound(lowerBound)} >= ${fmtBound(blockingBar)}` });
  }
  const reason = disqualified
    ? `advisory: precision lower bound ${fmtBound(lowerBound)} not yet proven (${entry.reason || 'preconditions unmet'})`
    : `proven rule retaining declared severity ${sev} (precision lower bound ${fmtBound(lowerBound)} >= ${fmtBound(blockingBar)})`;
  return makeDecision({ ruleId, lowerBound, family, demoted: false, band: 'advisory', state: 'advisory', severity: disqualified ? 'warning' : sev, blocking: false, reason });
}

function evaluateDecision(ctx) {
  const { ruleId, sev, entry, demotion, family, ledgerStatus, ledgerError, blockingBar, notCheckedBar } = ctx;
  if (ledgerStatus !== 'ok') {
    const reason = family
      ? `standing ledger unavailable (${ledgerError}); protected family "${family}" floored at warning`
      : `not checked: standing ledger unavailable (${ledgerError})`;
    return makeDecision({
      ruleId, lowerBound: null, family, demoted: false,
      band: family ? 'advisory' : 'not_checked', state: family ? 'advisory' : 'not_checked',
      severity: family ? 'warning' : 'info', blocking: false, reason,
      printedReason: family ? null : `[NOT CHECKED] ${ruleId}: ${reason}`,
    });
  }
  const lowerBound = (entry && typeof entry.lowerBound === 'number' && Number.isFinite(entry.lowerBound)) ? entry.lowerBound : null;
  const isDemoted = Boolean(demotion || (entry && entry.demoted === true));
  const demotedBy = demotion || (isDemoted ? { from: sev, to: 'warning', reason: 'ledger demotion flag' } : null);
  if (lowerBound !== null && lowerBound < notCheckedBar) return evaluateBelowBar(ctx, lowerBound, isDemoted, demotedBy);
  if (lowerBound !== null && lowerBound >= blockingBar) return evaluateAboveBar(ctx, lowerBound, isDemoted, demotedBy);
  const rangeNote = lowerBound !== null
    ? `precision lower bound ${fmtBound(lowerBound)} in [${fmtBound(notCheckedBar)}, ${fmtBound(blockingBar)})`
    : 'unproven rule (no measured precision lower bound in standing ledger)';
  const reason = `advisory: ${rangeNote}${isDemoted ? `; demoted (${demotedBy.reason})` : ''}${family ? `; protected family "${family}" floored at warning` : ''}`;
  return makeDecision({ ruleId, lowerBound, family, demoted: isDemoted, demotedBy, band: 'advisory', state: 'advisory', severity: sev === 'info' ? 'info' : 'warning', blocking: false, reason });
}

function formatNotCheckedLine(decision) {
  if (!decision || decision.state !== 'not_checked') return null;
  return decision.printedReason || `[NOT CHECKED] ${decision.ruleId}: ${decision.reason}`;
}

function clampBars(blockingBar, notCheckedBar) {
  const b = (typeof blockingBar === 'number' && Number.isFinite(blockingBar) && blockingBar <= 1)
    ? Math.max(PROVEN_BOUND, blockingBar) : PROVEN_BOUND;
  const nc = (typeof notCheckedBar === 'number' && Number.isFinite(notCheckedBar) && notCheckedBar >= 0)
    ? Math.min(b, Math.max(WARNING_BOUND, notCheckedBar)) : WARNING_BOUND;
  return { blockingBar: b, notCheckedBar: nc };
}

function loadStartupState(options) {
  const readFile = typeof options.readFile === 'function' ? options.readFile : fs.readFileSync;
  const ledgerFallback = options.ledgerPath || (options.standingLedger === undefined ? DEFAULT_LEDGER_PATH : null);
  const ledgerRaw = readSourceOnce(options.standingLedger, ledgerFallback, readFile);
  const ledger = ledgerRaw.ok ? indexStandingLedger(ledgerRaw.data) : { status: 'unavailable', byRule: new Map(), error: ledgerRaw.error };
  const demotionFallback = options.demotionsPath
    || (options.demotionMap === undefined && options.standingLedger === undefined && !options.ledgerPath ? DEFAULT_DEMOTION_PATH : null);
  const demotionRaw = (options.demotionMap !== undefined || demotionFallback)
    ? readSourceOnce(options.demotionMap, demotionFallback, readFile) : { ok: true, data: {}, error: null, reads: 0 };
  const demotions = demotionRaw.ok ? indexDemotionMap(demotionRaw.data) : { status: 'unavailable', byDemotion: new Map() };
  return { ledger, ledgerRaw, demotions, demotionRaw };
}

function enrichFindingList(findings, resolveRuleDecision) {
  const list = Array.isArray(findings) ? findings : [];
  const evaluated = [], notChecked = [], printedReasons = [];
  const counts = { blocking: 0, advisory: 0, notChecked: 0, passed: 0, total: list.length };
  for (const f of list) {
    if (f && f.passed === true) { counts.passed += 1; evaluated.push({ ...f, blocking: false, passed: true, state: 'passed' }); continue; }
    const id = (f && (f.ruleId || f.rule)) || ruleIdentity(f);
    const d = resolveRuleDecision(id, (f && f.severity) || 'error', { module: f && f.module, cls: f && (f.cls || f.class) });
    const enriched = {
      ...f, ruleId: id, severity: d.severity, blocking: d.blocking, passed: false,
      state: d.state, band: d.band, standingReason: d.standingReason, reason: d.reason, printedReason: d.printedReason,
      ...(d.demotedBy ? { demotedBy: d.demotedBy } : {}), ...(d.protectedFamily ? { protectedFamily: d.protectedFamily } : {}),
    };
    evaluated.push(enriched);
    if (d.state === 'blocking') counts.blocking += 1;
    else if (d.state === 'not_checked') { counts.notChecked += 1; notChecked.push(enriched); printedReasons.push(formatNotCheckedLine(d)); }
    else counts.advisory += 1;
  }
  return { findings: evaluated, notChecked, printedReasons, counts, readsCount: 1 };
}

function createStandingEvaluator(options = {}) {
  const { blockingBar, notCheckedBar } = clampBars(options.blockingBar, options.notCheckedBar);
  const { ledger, ledgerRaw, demotions, demotionRaw } = loadStartupState(options);
  const memo = new Map();
  let evaluations = 0;
  function resolveRuleDecision(ruleId, declaredSeverity = 'error', meta = {}) {
    evaluations += 1;
    const id = String(ruleId || ''), sev = declaredSeverity || 'error';
    const key = `${id}\u0000${sev}\u0000${meta.module || ''}\u0000${meta.cls || meta.class || ''}`;
    if (memo.has(key)) return memo.get(key);
    const clsId = classRuleId(id);
    const entry = ledger.byRule.get(id) || (clsId && !isPooledClass(clsId) ? ledger.byRule.get(clsId) : null) || null;
    const decision = evaluateDecision({
      ruleId: id, sev, entry, demotion: lookupDemotion(id, demotions.byDemotion),
      family: resolveFamily(id, entry, meta), ledgerStatus: ledger.status, ledgerError: ledger.error,
      blockingBar, notCheckedBar,
    });
    memo.set(key, decision);
    return decision;
  }
  return Object.freeze({
    readsCount: 1, blockingBar, notCheckedBar,
    ledgerStatus: ledger.status, ledgerError: ledger.error, demotionStatus: demotions.status,
    resolveRuleDecision, applyStandingToFindings: (findings) => enrichFindingList(findings, resolveRuleDecision),
    formatNotCheckedLine,
    stats: () => ({
      readsCount: 1, ledgerReads: ledgerRaw.reads, demotionReads: demotionRaw.reads, evaluations,
      indexedRules: ledger.byRule.size, indexedDemotions: demotions.byDemotion.size,
      ledgerStatus: ledger.status, demotionStatus: demotions.status,
    }),
  });
}

module.exports = { createStandingEvaluator, formatNotCheckedLine };

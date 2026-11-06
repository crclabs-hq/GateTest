'use strict';
/**
 * First-party flywheel feed (ADR-012 stage A). A hosted scan of a repository in
 * the estate registry records its per-rule fired / silenced counts into the same
 * store POST /api/telemetry/scan writes (scan-telemetry-store recordScanBatch,
 * whose sanitizer is the single PII wall). Rule ids and integer counts only:
 * never code, paths, finding text or the repository name.
 *
 * Customer scans are NOT fed (the worker child sets GATETEST_NO_TELEMETRY=1 and
 * that stays): extending this to customers touches customer data and is Craig's
 * decision (ADR-012 open decision, Boss Rule 9). A repository that is not in the
 * registry returns `not_estate` and writes nothing; unknown is not estate.
 *
 * Source is `estate`, which is outside PUBLIC_FIGURE_SOURCES, so these rows
 * teach the flywheel but never move the published /noise figures.
 */
const { ruleIdentity } = require('../../../src/core/rule-identity');
const { sanitizeRecord } = require('./scan-telemetry-sanitize');
const { findEstateRepo } = require('./estate-repos');

const ESTATE_SOURCE = 'estate';

/** Per-rule counts from a hosted result's ranked findings (suppressed ones are not in it). */
function rulesOf(base, findings) {
  const byRule = new Map();
  for (const f of Array.isArray(findings) ? findings : []) {
    if (!f || typeof f.id !== 'string') continue;
    const mod = typeof f.module === 'string' ? f.module : '';
    const name = mod && f.id.startsWith(`${mod}:`) ? f.id.slice(mod.length + 1) : f.id;
    const id = ruleIdentity({ name, file: f.file || '' });
    // One definition of "an identifier": the sanitizer's own verdict on this single rule.
    if (!id || !sanitizeRecord({ ...base, rules: [{ id, fired: 1, silenced: 0 }] }).ok) continue;
    const entry = byRule.get(id) || { id, fired: 0, silenced: 0 };
    entry.fired += 1;
    byRule.set(id, entry);
  }
  return [...byRule.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** The telemetry record for one finished hosted scan. */
function buildEstateRecord({ scanResult, suite }) {
  const modules = (Array.isArray(scanResult && scanResult.modules) ? scanResult.modules : []).map((m) => ({
    name: m.name,
    errors: Number(m.issues) || 0,
    warnings: 0,
    soft: 0,
    status: m.status === 'failed' || m.status === 'skipped' ? m.status : 'ok',
  }));
  const base = {
    source: ESTATE_SOURCE,
    suite: String(suite || 'unknown'),
    gateStatus: (scanResult && scanResult.engineMeta && scanResult.engineMeta.gateStatus) || 'NOT_CHECKED',
    durationMs: Number(scanResult && scanResult.duration) || 0,
    totalErrors: Number(scanResult && scanResult.totalIssues) || 0,
    totalWarnings: 0,
    modules,
  };
  return { ...base, rules: rulesOf(base, scanResult && scanResult.findings) };
}

/**
 * @param {{recordBatch: (records: object[]) => Promise<{ok: boolean, reason?: string}>, registry?: object}} deps
 * @returns {(job: {repository: string, host?: string, scanResult: object, suite?: string}) => Promise<{state: string, reason?: string}>}
 */
function makeEstateFeed({ recordBatch, registry }) {
  return async function feed({ repository, host, scanResult, suite }) {
    if (!findEstateRepo(host || 'gluecron', repository, registry)) return { state: 'not_estate' };
    if (!scanResult || scanResult.status !== 'complete') return { state: 'not_checked', reason: 'scan did not complete' };
    try {
      const out = await recordBatch([buildEstateRecord({ scanResult, suite })]);
      return out && out.ok ? { state: 'recorded' } : { state: 'not_checked', reason: (out && out.reason) || 'telemetry store refused the record' };
    } catch (err) { // error-ok — the flywheel is observability; the scan is already done
      return { state: 'not_checked', reason: err && err.message ? err.message : 'telemetry write threw' };
    }
  };
}

module.exports = { makeEstateFeed, buildEstateRecord, ESTATE_SOURCE };

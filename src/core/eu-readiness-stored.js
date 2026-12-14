'use strict';
/**
 * GT-C.19: judge a stored hosted scan's module envelopes with the one EU readiness builder (src/core/eu-readiness.js).
 * A stored module that did not run, crashed, was cut, or whose findings were not stored is handed over as SKIPPED, so
 * its items read NOT CHECKED with a reason, never PASSED. A hosted scan stores no SBOM, VEX, AI bill of materials or
 * signature, so those items are NOT CHECKED.
 */
const { buildEuReadiness } = require('./eu-readiness');

const NO_STANDING = 'stored findings carry no confidence or standing, so none is reported as blocking';
const NO_ARTIFACT = 'a hosted scan stores no release artifact (SBOM, VEX, AI bill of materials, signature): run gatetest eu-readiness in the repository';

/** Stored hosted module envelopes (cli-engine-runner translateResult) -> the engine summary buildEuReadiness reads.
 * Allow-list: a module ran only when translateResult wrote status 'passed', or 'failed' with at least one stored finding,
 * and nothing says it was cut, crashed or partial-blind. Anything else (no status, unknown word, null) is not-run.
 * A stored finding carries no confidence, standing or suppression, so an error is handed over as a warning: never BLOCKED. */
function summaryFromStoredModules(modules) {
  const results = (Array.isArray(modules) ? modules : []).filter((m) => m && typeof m.name === 'string').map((m) => {
    const found = (Array.isArray(m.findings) ? m.findings : []).filter((f) => f && f.severity !== 'info');
    const unfindable = Number(m.issues) > 0 && found.length === 0; // issues counted but their records are not stored
    const cut = m.skipped || m.crashed || (m.notChecked && found.length === 0);
    const ran = !cut && !unfindable && (m.status === 'passed' || (m.status === 'failed' && found.length > 0));
    return {
      module: m.name,
      status: ran ? 'passed' : 'skipped',
      checks: ran ? found.map((f) => ({ name: f.rule, passed: false, severity: 'warning', file: f.file, line: f.line })) : [],
    };
  });
  return { results };
}

/** @param {any} modules stored module envelopes @returns {any} the buildEuReadiness report, with hosted-scan reasons */
function euReadinessFromStoredModules(modules) {
  const report = buildEuReadiness(summaryFromStoredModules(modules), {});
  for (const sc of Object.values(report.scorecards)) {
    for (const item of sc.items) {
      item.reasons = item.reasons.map((r) => (r === 'no project root supplied' ? NO_ARTIFACT : r));
      if (item.evidence.findings.length > 0) item.reasons.push(NO_STANDING);
    }
  }
  return report;
}

module.exports = { euReadinessFromStoredModules, summaryFromStoredModules };

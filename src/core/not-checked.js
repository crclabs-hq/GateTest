'use strict';

/**
 * Did this module check anything? (Doctrine 1 and 6: never report success for
 * doing nothing.)
 *
 * A module that has nothing to look at (no workflows, no manifests, not a
 * monorepo) or cannot look (no AI key, dependencies not installed, no build
 * output) used to add one passing info check saying so and let the runner
 * stamp the module `passed`, so a scan printed a green tick in 0 ms for work
 * it never did. That was nine modules on one large TypeScript repo scan:
 * aiReview, agentic, unitTests, e2e, dependencies, bundleSize,
 * ciParamValidator, monorepoConstraints and zodSchemaPresence.
 *
 * The ONE definition lives here. A module marks the passing check that says it
 * did not look with `notApplicable: true` (nothing of this kind in the repo)
 * or `notChecked: true` (it could not look here). The runner then files the
 * module `skipped`, with the reason, instead of `passed` when:
 *   - at least one check is so marked,
 *   - no check failed, and
 *   - every other check is a passing info note that is not `evidence: true`
 *     (a coverage figure, a clean verdict) of something actually checked.
 *
 * @param {Array<object>} checks a TestResult's checks
 * @returns {{ kind: 'not_applicable'|'not_checked', reason: string } | null}
 */
function notCheckedVerdict(checks) {
  if (!Array.isArray(checks) || checks.length === 0) return null;
  const marked = [];
  for (const c of checks) {
    if (!c) continue;
    if (c.notApplicable === true || c.notChecked === true) {
      if (c.passed === false) return null;
      marked.push(c);
      continue;
    }
    if (c.passed === false || c.severity !== 'info' || c.evidence === true) return null;
  }
  if (marked.length === 0) return null;
  // Not checked outranks not applicable: if any part could not be checked, say so.
  const pick = marked.find((c) => c.notChecked === true) || marked[0];
  const kind = pick.notChecked === true ? 'not_checked' : 'not_applicable';
  const message = String(pick.message || pick.name || 'nothing was checked');
  return { kind, reason: `${kind === 'not_checked' ? 'NOT CHECKED' : 'not applicable'}: ${message}` };
}

module.exports = { notCheckedVerdict };

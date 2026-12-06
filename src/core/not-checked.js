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
function isNotCheckedMarker(c) {
  return Boolean(c && (c.notApplicable === true || c.notChecked === true) && (c.passed !== false || c.severity === 'info'));
}

function isRealFailure(c) {
  return Boolean(c && c.passed === false && !isNotCheckedMarker(c));
}

/** Every check saying part of the module's job could not run, whatever else the module found: the one definition. */
function partialMarkers(checks) {
  return (Array.isArray(checks) ? checks : []).filter((c) => isNotCheckedMarker(c) && c.notChecked === true && c.partial === true);
}

function notCheckedVerdict(checks) {
  if (!Array.isArray(checks) || checks.length === 0) return null;
  // `partial: true` beside `notChecked: true`: part of the module's job could not run (the tree
  // was read, the history was not). It outranks the `evidence` of the part that did run, so the
  // module is not filed passed. A finding anywhere still wins: never hide a failure.
  const [partial] = partialMarkers(checks);
  if (partial && !checks.some(isRealFailure)) {
    return { kind: 'not_checked', reason: `NOT CHECKED: ${String(partial.message || partial.name || 'part of the module was not checked')}` };
  }
  const marked = [];
  for (const c of checks) {
    if (!c) continue;
    if (isNotCheckedMarker(c)) {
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

/** The reason a module that recorded no check at all is filed `skipped` (AUDIT-1 B). */
const NO_CHECKS_REASON = 'NOT CHECKED: produced no checks';

/**
 * A module whose run recorded no check at all, and did not say it had nothing
 * to look at (`notApplicable`) or could not look (`notChecked`), proved
 * nothing: "no failures" over zero checks is not a pass (Doctrine 1). The
 * runner files it `skipped` with `NO_CHECKS_REASON`, counted as not checked in
 * every report, instead of `passed`. A module that has nothing to inspect says
 * so itself with a marked passing info check, and `notCheckedVerdict` reads it.
 *
 * @param {Array<object>} checks a TestResult's checks
 * @returns {{ kind: 'not_checked', reason: string } | null} null when at least one check exists
 */
function noChecksVerdict(checks) {
  return Array.isArray(checks) && checks.length === 0 ? { kind: 'not_checked', reason: NO_CHECKS_REASON } : null;
}

/**
 * The not-checked facts of ONE module result, for every report that lists
 * modules (`modules.list` in the JSON output). Two sources feed it and this is
 * their one reading: a module that SKIPPED saying it could not look
 * (`r.skipKind`, from `notCheckedVerdict`), and a module that crashed or whose
 * file would not load (`crashedEntry`, one element of the runner's
 * `notCheckedModules`). Both read `kind: 'not_checked'`-style, so a consumer
 * never finds the same module NOT CHECKED in one array and absent in another.
 *
 * @param {object} r a module result (status, error, skipKind)
 * @param {{module:string,error:string,loadFailed?:boolean}|undefined} crashedEntry
 * @returns {{ notChecked: boolean, kind?: string|null, reason?: string|null, loadFailed?: boolean }}
 */
function moduleNotCheckedFacts(r, crashedEntry) {
  if (crashedEntry) {
    return {
      notChecked: true,
      kind: 'not_checked',
      reason: crashedEntry.error || null,
      ...(crashedEntry.loadFailed === true ? { loadFailed: true } : {}),
    };
  }
  if (r && r.status === 'skipped') return { notChecked: true, reason: r.error || null, kind: r.skipKind || null };
  return { notChecked: false };
}

/** The distinct reasons of those markers, in the order the module recorded them. */
function partialReasons(checks) {
  return [...new Set(partialMarkers(checks).map((c) => String(c.message || c.name || 'part of the module was not checked').replace(/^NOT CHECKED:\s*/, '')))];
}

module.exports = { partialMarkers, partialReasons, notCheckedVerdict, noChecksVerdict, moduleNotCheckedFacts, NO_CHECKS_REASON };

'use strict';

const REASON_KINDS = require('../../lib/not-checked-kinds.json');
const { BUDGET_SKIP_REASON } = require('./gate-status');

/** `kind` when it is on the closed list, else null. */
function knownKind(kind) {
  return typeof kind === 'string' && Object.prototype.hasOwnProperty.call(REASON_KINDS, kind) ? kind : null;
}

/** A module's not-checked reason: an authored sentence, or `{ kind, reason }` with its structured kind. */
function reasonParts(r) {
  return r && typeof r === 'object' ? { kind: knownKind(r.kind), reason: String(r.reason) } : { kind: null, reason: String(r) };
}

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
 * WHY it did not look is a second, closed answer: `reasonKind`, set by the producing module on the marked check and
 * one of the keys of lib/not-checked-kinds.json (the customer sentence of each kind lives there, the one home). The
 * `message` is for the person at the CLI; a hosted page prints the kind's sentence and never reads the words. A check
 * with no kind, or one that is not on the list, has `reasonKind: null`: the page then says only that it was not
 * checked.
 *
 * @param {Array<object>} checks a TestResult's checks
 * @returns {{ kind: 'not_applicable'|'not_checked', reason: string, reasonKind: string|null } | null}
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
    return { kind: 'not_checked', reasonKind: knownKind(partial.reasonKind), reason: `NOT CHECKED: ${String(partial.message || partial.name || 'part of the module was not checked')}` };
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
  return { kind, reasonKind: knownKind(pick.reasonKind), reason: `${kind === 'not_checked' ? 'NOT CHECKED' : 'not applicable'}: ${message}` };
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
 * @returns {{ kind: 'not_checked', reasonKind: string, reason: string } | null} null when at least one check exists
 */
function noChecksVerdict(checks) {
  return Array.isArray(checks) && checks.length === 0 ? { kind: 'not_checked', reasonKind: 'no-checks', reason: NO_CHECKS_REASON } : null;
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

/**
 * Why a module result was skipped, as a code a consumer can count: the kind its module set. Nothing reads the words for a
 * cause, except equality with the two constants the runner itself writes. With no known kind it is `not-applicable` (the
 * runner's own flag), `unavailable` (words and no kind) or `unspecified` (no words at all).
 * @param {{status?:string, skipped?:string, error?:string|null, skipKind?:string, reasonKind?:string}} r a TestResult.toJSON() or a hosted envelope
 * @param {boolean} [zeroChecks] the module recorded no check, so the envelope files it skipped
 * @returns {{code:string, text:string}|null} null for a module that ran
 */
function skipReasonOf(r, zeroChecks) {
  if (!r || (r.status !== 'skipped' && !r.skipped && !zeroChecks)) return null;
  const text = String(r.skipped || r.error || (zeroChecks ? NO_CHECKS_REASON : '')).trim();
  return { code: skipCodeOf(text, r), text: text || 'skipped with no reason given' };
}

function skipCodeOf(text, r) {
  if (text === BUDGET_SKIP_REASON) return 'budget';
  if (text === NO_CHECKS_REASON) return 'no-checks';
  return knownKind(r.reasonKind) || (r.skipKind === 'not_applicable' ? 'not-applicable' : text ? 'unavailable' : 'unspecified');
}

/** Distinct partial markers in recorded order, each with its trimmed text and known `reasonKind` (or null). */
function partialEntries(checks) {
  const seen = new Set();
  const out = [];
  for (const c of partialMarkers(checks)) {
    const text = String(c.message || c.name || 'part of the module was not checked').replace(/^NOT CHECKED:\s*/, '');
    const kind = knownKind(c.reasonKind);
    const key = `${kind || ''}\0${text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ text, kind });
  }
  return out;
}

/** The distinct reasons of those markers, in the order the module recorded them. */
function partialReasons(checks) {
  return [...new Set(partialMarkers(checks).map((c) => String(c.message || c.name || 'part of the module was not checked').replace(/^NOT CHECKED:\s*/, '')))];
}

module.exports = { REASON_KINDS, partialMarkers, partialEntries, partialReasons, skipReasonOf, knownKind, reasonParts, notCheckedVerdict, noChecksVerdict, moduleNotCheckedFacts, NO_CHECKS_REASON };

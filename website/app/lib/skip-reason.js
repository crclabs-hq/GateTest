'use strict';

/**
 * WHY A MODULE DID NOT RUN: the one definition of a hosted module's machine-readable skip reason
 * (Doctrine 4 and 6; audit 2026-11-30, A5).
 *
 * The engine already files a skipped module with a reason (`error`, plus `skipKind`: src/core/not-checked.js).
 * The hosted envelope (cli-engine-runner.js `translateResult`) read a field the engine never sets (`skipped`),
 * so hundreds of module skips a week reached result_json with no reason at all. `skipReasonOf` reads what the
 * engine really writes and names the cause with a stable code a consumer can count:
 *
 *   budget                      the scan time budget cut it (BUDGET_SKIP_REASON)
 *   licensed                    a licensed module without its entitlement (ADR-011)
 *   incremental                 skipped by incremental mode (needs the full graph)
 *   no-target                   the repo has nothing of the kind this module checks
 *   not-applicable:<why>        the module said it does not apply here (slug of its own words)
 *   not-checked:<why>           the module could not look here (slug of its own words)
 *   no-checks                   it ran and recorded no check at all (never a pass)
 *   unspecified                 skipped with no words at all: a defect in the module, still never empty
 */

const { BUDGET_SKIP_REASON } = require('../../../src/core/gate-status.js');

const SLUG_MAX = 48;

function slugOf(text) {
  const body = String(text).replace(/^(not applicable|not checked)\s*:\s*/i, '').toLowerCase();
  return body.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, SLUG_MAX).replace(/-+$/, '');
}

function codeOf(text, kind) {
  if (text === BUDGET_SKIP_REASON || /time budget/i.test(text)) return 'budget';
  if (/needs a gatetest key|entitlement|licen[sc]e/i.test(text)) return 'licensed';
  if (/incremental mode/i.test(text)) return 'incremental';
  if (/produced no checks/i.test(text)) return 'no-checks';
  const why = slugOf(text);
  if (kind === 'not_applicable') return /^no-/.test(why) ? 'no-target' : `not-applicable:${why || 'unspecified'}`;
  if (kind === 'not_checked') return `not-checked:${why || 'unspecified'}`;
  return why ? `not-checked:${why}` : 'unspecified';
}

/**
 * @param {{status?:string, skipped?:string, error?:string|null, skipKind?:string, checks?:*}} r an engine module
 *   result (`TestResult.toJSON()`) or a hosted envelope
 * @param {boolean} [zeroChecks] the module recorded no check, so the envelope files it skipped
 * @returns {{code:string, text:string}|null} null for a module that ran
 */
function skipReasonOf(r, zeroChecks) {
  if (!r || (r.status !== 'skipped' && !r.skipped && !zeroChecks)) return null;
  const text = String(r.skipped || r.error || (zeroChecks ? 'NOT CHECKED: produced no checks' : '')).trim();
  return { code: codeOf(text, r.skipKind), text: text || 'skipped with no reason given' };
}

/** The envelope fields for a module: `skipReason` on every skip, `skipped` (the words) only where the envelope's status is skipped. */
function skipFieldsOf(r, zeroChecks, status) {
  const skip = skipReasonOf(r, zeroChecks);
  return skip ? { skipReason: skip.code, ...(status === 'skipped' ? { skipped: skip.text } : {}) } : {};
}

const FIXED_SENTENCES = Object.freeze({
  budget: 'the scan ran out of time before it started',
  licensed: 'needs a licence key',
  incremental: 'skipped in incremental mode',
  'no-target': 'nothing of this kind in the repository',
  'no-checks': 'ran, produced no checks',
  unspecified: 'skipped, no reason was recorded',
});

/** A skip code in words: the sentence a report prints beside a module (never the code itself). */
function skipSentenceOf(code) {
  const c = String(code || '');
  if (FIXED_SENTENCES[c]) return FIXED_SENTENCES[c];
  const m = /^(not-applicable|not-checked):(.+)$/.exec(c);
  return m ? `${m[1] === 'not-applicable' ? 'not applicable' : 'could not check'}: ${m[2].replace(/-/g, ' ')}` : FIXED_SENTENCES.unspecified;
}

/**
 * The reason a report prints for a module that could not look: the customer reason when it said something
 * specific, the skip code's sentence when it only fell to the class fallback ("not available on this scan"),
 * and the fallback itself only when the module recorded no reason at all.
 */
function reasonLabelOf(rendered, skipReason) {
  // eslint-disable-next-line global-require
  const { UNAVAILABLE_PHRASE } = require('./not-checked-copy');
  return skipReason && rendered === UNAVAILABLE_PHRASE ? skipSentenceOf(skipReason) : rendered;
}

/** One skipped module as a report names it: its id and, in brackets, why. */
function skipLabelOf(m) {
  return m ? `\`${m.name}\`${m.skipReason ? ` (${skipSentenceOf(m.skipReason)})` : ''}` : '';
}

/** `[{code, count, modules}]`, most common first: the summary line a report prints. */
function skipSummaryOf(modules) {
  const by = new Map();
  for (const m of Array.isArray(modules) ? modules : []) {
    if (!m || !m.skipReason) continue;
    const entry = by.get(m.skipReason) || { code: m.skipReason, count: 0, modules: [] };
    entry.count += 1;
    entry.modules.push(m.name);
    by.set(m.skipReason, entry);
  }
  return [...by.values()].sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
}

module.exports = { reasonLabelOf, skipSentenceOf, skipFieldsOf, skipLabelOf, skipReasonOf, skipSummaryOf };

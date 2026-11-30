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
 *   budget                      the scan time budget ran out before it started (equal to BUDGET_SKIP_REASON)
 *   stopped-at-budget           it started and was stopped mid-run at its own time budget
 *   licensed                    the runner's `licenseNotChecked` flag: a licensed module without its entitlement (ADR-011)
 *   incremental                 skipped by incremental mode (needs the full graph)
 *   no-target                   the repo has nothing of the kind this module checks
 *   not-applicable:<why>        the module said it does not apply here (slug of its own words)
 *   not-checked:<why>           the module could not look here (slug of its own words)
 *   no-checks                   it ran and recorded no check at all (equal to NO_CHECKS_REASON)
 *   unspecified                 skipped with no words at all: a defect in the module, still never empty
 *
 * A cause is matched on a flag, on equality, or on the whole authored shape, never on a loose word. The `<why>` slug
 * is the module's own words (a key variable, a path, a vendor): it is for counting and never reaches a customer. What
 * a customer reads is authored in not-checked-copy.js (SKIP_SENTENCES, customerReason), the one definition.
 */

const { BUDGET_SKIP_REASON } = require('../../../src/core/gate-status.js');
const { NO_CHECKS_REASON } = require('../../../src/core/not-checked.js');
const { SKIP_SENTENCES, STOPPED_AT_BUDGET, customerReason } = require('./not-checked-copy');

const SLUG_MAX = 48;
/** The longest stored `skipped` text: the cap `notChecked` has (cli-engine-runner.js). */
const SKIPPED_TEXT_MAX = 300;
/** The longest commit-status description a git host accepts. */
const STATUS_MAX = 140;

/** At most `max` characters, cut back to the last whole word (`sep` between words); a single longer word is cut hard. */
function cutAtWord(text, max, sep = ' ') {
  if (text.length <= max) return text;
  const head = text.slice(0, Math.max(max, 0));
  if (text[head.length] === sep) return head;
  const at = head.lastIndexOf(sep);
  return at > 0 ? head.slice(0, at) : head;
}

function slugOf(body) {
  return cutAtWord(body.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''), SLUG_MAX, '-');
}

function codeOf(text, r) {
  const body = text.replace(/^(?:not applicable|not checked)\s*:\s*/i, '');
  if (r.licenseNotChecked) return 'licensed';
  if (text === BUDGET_SKIP_REASON) return 'budget';
  if (text === NO_CHECKS_REASON) return 'no-checks';
  if (STOPPED_AT_BUDGET.test(body)) return 'stopped-at-budget';
  if (/^Module "[\w-]+" skipped in incremental mode \(/.test(body)) return 'incremental';
  const why = slugOf(body);
  if (r.skipKind === 'not_applicable') return /^no [^.:;,]{1,80} found\b/i.test(body) ? 'no-target' : `not-applicable:${why || 'unspecified'}`;
  return why ? `not-checked:${why}` : 'unspecified';
}

/**
 * @param {{status?:string, skipped?:string, error?:string|null, skipKind?:string, licenseNotChecked?:*, checks?:*}} r an
 *   engine module result (`TestResult.toJSON()`) or a hosted envelope
 * @param {boolean} [zeroChecks] the module recorded no check, so the envelope files it skipped
 * @returns {{code:string, text:string}|null} null for a module that ran
 */
function skipReasonOf(r, zeroChecks) {
  if (!r || (r.status !== 'skipped' && !r.skipped && !zeroChecks)) return null;
  const text = String(r.skipped || r.error || (zeroChecks ? NO_CHECKS_REASON : '')).trim();
  return { code: codeOf(text, r), text: text || 'skipped with no reason given' };
}

/**
 * The envelope fields for a module: `skipReason` on every skip, `skipped` (the words, cut by the envelope's own
 * `capText`) only where the envelope's status is skipped.
 */
function skipFieldsOf(r, zeroChecks, status, capText) {
  const skip = skipReasonOf(r, zeroChecks);
  return skip ? { skipReason: skip.code, ...(status === 'skipped' ? { skipped: capText(skip.text, SKIPPED_TEXT_MAX) } : {}) } : {};
}

/**
 * What a customer reads for a module that did not run, whatever the surface (PR comment, commit status, verdict
 * sentence): the code's authored sentence, else the allowlisted sentence or the class phrase for its words. The raw
 * words and the code's slug are never returned.
 */
function skipTextOf(rawReason, moduleName, code) {
  const key = typeof code === 'string' && code.startsWith('not-applicable:') ? 'not-applicable' : code;
  return Object.prototype.hasOwnProperty.call(SKIP_SENTENCES, key) ? SKIP_SENTENCES[key] : customerReason(rawReason, moduleName);
}

/** One skipped module as a report names it: its id and, in brackets, why. A row with no recorded reason is its id alone. */
function skipLabelOf(m) {
  if (!m) return '';
  return `\`${m.name}\`${m.skipReason || m.skipped ? ` (${skipTextOf(m.skipped, m.name, m.skipReason)})` : ''}`;
}

/** The first of `candidates` (longest wording first) that fits a commit status; the last one is the one that must survive. */
function fitStatus(candidates) {
  return candidates.find((c) => c.length <= STATUS_MAX) || candidates[candidates.length - 1].slice(0, STATUS_MAX);
}

/**
 * The not-checked commit status: `head (why it was not checked)tail suffix`. The reasons shorten first (names with
 * reasons, names, fewer names, none), then the suffix goes; `head` and `tail` (the issue count) always survive.
 * @param {string} head @param {Array<{name:string, reason:string, skipReason?:string}>} list @param {string} tail @param {string} suffix
 */
function notCheckedStatus(head, list, tail, suffix) {
  const names = list.map((m) => m.name);
  const whys = list.map((m) => `${m.name}: ${skipTextOf(m.reason, m.name, m.skipReason)}`);
  const inner = [whys.join(', '), names.join(', ')];
  for (let n = names.length - 1; n > 0; n -= 1) inner.push(`${names.slice(0, n).join(', ')}, +${names.length - n} more`);
  return fitStatus([...inner.map((i) => `${head} (${i})${tail}${suffix}`), `${head}${tail}${suffix}`, `${head}${tail}`]);
}

/**
 * The partial-read commit status. The issue count always survives; what goes first is the reason, then the clause
 * about the changed files, then the suffix.
 * @param {{head:string, found:string, changedRead:string|null, short:string|null, suffix:string}} p
 */
function partialReadStatus({ head, found, changedRead, short, suffix }) {
  const rest = (clause) => `${clause ? `, ${clause};` : ','} rest not checked${found}`;
  const room = STATUS_MAX - `${head} ()${rest(changedRead)}${suffix}`.length;
  const why = short && room > 12 ? cutAtWord(short, room) : '';
  return fitStatus([
    ...(why ? [`${head} (${why})${rest(changedRead)}${suffix}`] : []),
    `${head}${rest(changedRead)}${suffix}`, `${head}${rest(changedRead)}`, `${head}${rest(null)}${suffix}`, `${head}${rest(null)}`,
  ]);
}

module.exports = { cutAtWord, notCheckedStatus, partialReadStatus, skipFieldsOf, skipLabelOf, skipReasonOf, skipTextOf };

'use strict';

/**
 * How a module that did not run is reported: the hosted envelope's `skipReason`, the report label and the commit status.
 * The code is the kind the producing module set (src/core/not-checked.js `skipReasonOf`); the sentence of a kind is
 * authored in not-checked-kinds.json and read through customerReason. The module's own words reach no customer.
 */
const { skipReasonOf } = require('../../../src/core/not-checked.js');
const { customerReason } = require('./not-checked-copy');

/** The longest stored `skipped` text (the cap `notChecked` has) and the longest commit status a git host accepts. */
const SKIPPED_TEXT_MAX = 300;
const STATUS_MAX = 140;

/** At most `max` characters, cut back to the last whole word; a single longer word is cut hard. */
function cutAtWord(text, max) {
  if (text.length <= max) return text;
  const head = text.slice(0, Math.max(max, 0));
  if (text[head.length] === ' ') return head;
  const at = head.lastIndexOf(' ');
  return at > 0 ? head.slice(0, at) : head;
}

/** The envelope fields: `skipReason` on every skip, `skipped` (the words, capped) only where the envelope is skipped. */
function skipFieldsOf(r, zeroChecks, status, capText) {
  const skip = skipReasonOf(r, zeroChecks);
  return skip ? { skipReason: skip.code, ...(status === 'skipped' ? { skipped: capText(skip.text, SKIPPED_TEXT_MAX) } : {}) } : {};
}

/** One skipped module as a report names it: its id and, in brackets, why. A row with no recorded reason is its id alone. */
function skipLabelOf(m) {
  if (!m) return '';
  return `\`${m.name}\`${m.skipReason || m.skipped ? ` (${customerReason(m.skipped, m.name, undefined, m.skipReason)})` : ''}`;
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
  const whys = list.map((m) => `${m.name}: ${customerReason(m.reason, m.name, undefined, m.skipReason)}`);
  const inner = names.length > 0 ? [whys.join(', '), names.join(', ')] : [];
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

module.exports = { cutAtWord, notCheckedStatus, partialReadStatus, skipFieldsOf, skipLabelOf };

'use strict';
/**
 * The free public-repo PR comment: ONE definition of when it is allowed, what
 * it may list, when it stays silent and what it says underneath (GT-D.7,
 * decision D-AL, Craig 2026-10-27: "Yes, free for public repos").
 *
 * The promise to a public repository, on every pull request, through the App
 * and the Action alike:
 *   - ONE comment, updated in place (the shared marker, lib/pr-comment.js);
 *   - only NEW findings, the ones in lines this change touched;
 *   - SILENT when clean: no comment is created for a clean PR. If an earlier
 *     run left a comment that is now stale, it is rewritten to one line saying
 *     so, never left showing findings that are gone;
 *   - a footer that invites an install, its link carrying `?ref=pr-comment`
 *     (src/core/attribution.js, GT-D.1).
 *
 * Visibility is decided from the host's own signed payload and nowhere else
 * (`repository.private === false`). A missing or non-boolean value is NOT
 * public (fail closed) and is reported as "not checked", never guessed.
 *
 * Private repositories do not come through here: they keep today's comment.
 *
 * Plain CommonJS. The engine (scripts/post-scan-summary-comment.js, the Action)
 * and the website (website/app/lib/github-callback.js, by relative require) both
 * import it, as they do lib/pr-comment.js.
 */

const { withRef } = require('../src/core/attribution');
const { siteUrl, SUPPORT_EMAIL } = require('../src/core/site-url');
const { STATE_MARKS } = require('./pr-comment');
const { TRUST, TRUST_ENV, disclosureSentence } = require('../src/core/trust-context');

/**
 * The trust the free public comment scans under, whatever the run itself was
 * (GT-F.93). A public comment is read by people who did not write the
 * repository, so a `.gatetestignore`, baseline, accepted-risk list or
 * `memory.json` the repository committed is not evidence to them. Pinned in
 * tests/untrusted-softening.test.js.
 */
const PUBLIC_COMMENT_TRUST = TRUST.UNTRUSTED;

/** Said on a hosted comment whose scan did not report a count: the hosted engine never believes committed softening. */
const HOSTED_STANDING_NOTE = 'Repository-committed ignore and noise settings are not applied to this comment.';

/** What a repository's visibility is known to be. Three states, never two. */
const VISIBILITY = Object.freeze({ PUBLIC: 'public', PRIVATE: 'private', NOT_CHECKED: 'not checked' });

/** The page a footer invites a reader to, on GateTest's own site. */
const INSTALL_PATH = '/github/setup';

/**
 * The visibility a host's `repository` object states. Only a real boolean
 * counts: `private: false` is public, `private: true` is private, anything
 * else (absent, null, the string "false", a number) is not checked.
 * @param {unknown} repository  the `repository` object of a signed webhook / event payload
 * @returns {'public'|'private'|'not checked'}
 */
function visibilityOf(repository) {
  if (!repository || typeof repository !== 'object') return VISIBILITY.NOT_CHECKED;
  const flag = /** @type {{private?: unknown}} */ (repository).private;
  if (flag === false) return VISIBILITY.PUBLIC;
  if (flag === true) return VISIBILITY.PRIVATE;
  return VISIBILITY.NOT_CHECKED;
}

/** @param {unknown} repository @returns {boolean} true only for `private: false` */
function isPublicRepository(repository) {
  return visibilityOf(repository) === VISIBILITY.PUBLIC;
}

/**
 * A finding the free comment may list: an error or a warning, duplicates
 * folded. Info-level notes never make a PR comment, so they never break the
 * silence of a clean one.
 * @param {object} f
 */
function isReportable(f) {
  return Boolean(f) && !f.duplicateOf && (f.severity === 'error' || f.severity === 'warning');
}

/** @param {Array<object>} findings */
function reportable(findings) {
  return (Array.isArray(findings) ? findings : []).filter(isReportable);
}

/**
 * The findings that are NEW in this change: reportable and on a line the
 * change inserted or modified (`inDiff`, website/app/lib/changed-lines.js).
 * Findings the scan could not place (`inDiff` absent) are not new: they are
 * unattributed, and the caller says so rather than listing them as new.
 * @param {Array<object>} findings
 */
function newFindings(findings) {
  return reportable(findings).filter((f) => f.inDiff === true);
}

/**
 * What the comment does for these findings.
 *   post  — there is something to say: create or update the comment.
 *   quiet — nothing to say: create nothing; correct a stale comment if one stands.
 * `scopeKnown: false` means the run could not tell which findings are new, so
 * the caller lists what it has with a "not checked" line (never a silent pass).
 * @param {{findings: Array<object>, scopeKnown: boolean}} p
 * @returns {{action: 'post'|'quiet', findings: Array<object>, scopeKnown: boolean}}
 */
function planPublicComment({ findings, scopeKnown }) {
  const list = Array.isArray(findings) ? findings : [];
  return { action: list.length > 0 ? 'post' : 'quiet', findings: list, scopeKnown: scopeKnown === true };
}

/**
 * What a public comment says about committed softening, from the run's
 * `summary.trust` (src/core/trust-context.js). Three states, never silent:
 *   - the run was untrusted: say how much was not applied (nothing when nothing was there);
 *   - the run was trusted and softening hid findings: `loud`, because the
 *     comment cannot honestly read "clean" (it is never quiet, and it says
 *     "Not checked" instead of listing what it cannot see);
 *   - the run did not say: the hosted engine is untrusted by construction
 *     (`hostedDefault`), anything else is "not checked".
 * @param {object|null|undefined} trust  a report's `summary.trust`
 * @param {{hostedDefault?: boolean}} [opts]
 * @returns {{line: string|null, loud: boolean}}
 */
function softeningNote(trust, opts = {}) {
  const known = trust && typeof trust === 'object' && (trust.mode === TRUST.TRUSTED || trust.mode === TRUST.UNTRUSTED);
  if (!known) {
    if (opts && opts.hostedDefault === true) return { line: HOSTED_STANDING_NOTE, loud: false };
    return { line: 'Not checked: this report does not say whether repository-committed softening was applied.', loud: false };
  }
  if (trust.mode === PUBLIC_COMMENT_TRUST) return { line: disclosureSentence(trust), loud: false };
  const total = Number.isInteger(trust.total) && trust.total > 0 ? trust.total : 0;
  if (total === 0) return { line: null, loud: false };
  return {
    line: `Not checked: repository-committed softening was applied to ${total} finding${total === 1 ? '' : 's'} in this run, and a public comment does not take it on trust, so findings it hid are not listed. Re-run the scan with ${TRUST_ENV}=untrusted for the unsoftened result.`,
    loud: true,
  };
}

/** The blockquote lines a note adds to a comment body (none when there is nothing to say). */
function softeningLines(note) {
  return note && note.line ? ['', `> ${note.line}`] : [];
}

/**
 * The comment for a run with no findings to list whose softening makes "clean"
 * untrue: not the green line, not silence.
 * @param {{note: {line: string|null}, marker: string, base?: string}} p
 */
function softenedCleanBody({ note, marker, base }) {
  return [
    `## ${STATE_MARKS.advisory} GateTest: no new findings listed, and not checked against the unsoftened code`,
    ...softeningLines(note),
    ...publicFooterLines({ base }),
    '',
    marker,
  ].join('\n');
}

/** Said when the run could not separate new findings from old ones. */
const UNSCOPED_NOTE = 'Not checked: this run could not tell which findings are new in this change, so every finding it holds is listed.';

/**
 * The heading of a comment that has findings to list. Blocking findings get
 * the failed mark, anything else the half mark (shown, not enforced): shape,
 * never hue.
 * @param {{count: number, scopeKnown: boolean, blocking: boolean}} p
 */
function publicHeadline({ count, scopeKnown, blocking }) {
  const mark = blocking ? STATE_MARKS.failed : STATE_MARKS.advisory;
  const plural = count === 1 ? '' : 's';
  return scopeKnown
    ? `## ${mark} GateTest — ${count} new finding${plural} in this change`
    : `## ${mark} GateTest — ${count} finding${plural}, not separated into new and old`;
}

/** The one line a stale comment is rewritten to once the PR is clean. */
function cleanBody(marker) {
  return `## ${STATE_MARKS.passed} GateTest: no new findings in this change\n\n${marker}`;
}

/**
 * The footer: free for public repos, an install invite, the feedback address.
 * @param {{base?: string}} [opts]  site origin; the caller's own `siteUrl()` when it has one
 * @returns {string[]}
 */
function publicFooterLines(opts = {}) {
  const base = (opts && opts.base) || siteUrl();
  const link = withRef(`${String(base).replace(/\/+$/, '')}${INSTALL_PATH}`, 'pr-comment');
  return [
    '',
    '---',
    `*GateTest is free on public repositories. [Install it on your own repositories](${link}) · wrong or unhelpful result? tell us: ${SUPPORT_EMAIL}*`,
  ];
}

module.exports = {
  VISIBILITY,
  INSTALL_PATH,
  UNSCOPED_NOTE,
  visibilityOf,
  isPublicRepository,
  isReportable,
  reportable,
  newFindings,
  planPublicComment,
  PUBLIC_COMMENT_TRUST,
  HOSTED_STANDING_NOTE,
  softeningNote,
  softeningLines,
  softenedCleanBody,
  cleanBody,
  publicHeadline,
  publicFooterLines,
};

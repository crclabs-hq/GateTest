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
const {
  DEFAULT_MAX_COMMENT_ITEMS,
  MAX_COMMENT_ITEMS_CEILING,
  isStyleNit,
  applyCommentBudget,
  decideCommentAction,
} = require('./pr-comment-budget');
const { TRUST, TRUST_ENV, disclosureSentence } = require('../src/core/trust-context');

/**
 * The trust the free public comment scans under, whatever the run itself was
 * (GT-F.93). A public comment is read by people who did not write the
 * repository, so a `.gatetestignore`, baseline, accepted-risk list or
 * `memory.json` the repository committed is not evidence to them. Pinned in
 * tests/untrusted-softening.test.js.
 */
const PUBLIC_COMMENT_TRUST = TRUST.UNTRUSTED;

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
  return Boolean(f) && !f.duplicateOf && !isStyleNit(f) && (f.severity === 'error' || f.severity === 'warning');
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
function planPublicComment({ findings, scopeKnown, limit, hasExistingStickyComment = false, forcePost = false }) {
  const budget = applyCommentBudget(findings, { limit, newOnly: scopeKnown === true });
  const decision = decideCommentAction({
    actionableCount: budget.totalActionable,
    hasExistingStickyComment,
    forcePost,
  });
  return {
    action: decision.action === 'upsert' ? 'post' : 'quiet',
    decision,
    findings: budget.listed,
    totalFindings: budget.totalActionable,
    omittedCount: budget.omittedCount,
    omittedSummary: budget.omittedSummary,
    styleNitsFiltered: budget.styleNitsFiltered,
    preExistingFiltered: budget.preExistingFiltered,
    cap: budget.cap,
    editsPrDescription: decision.editsPrDescription,
    scopeKnown: scopeKnown === true,
  };
}

/** How many findings a number of them is, in words ("1 finding", "3 findings"). */
function findingsWord(n) {
  return `${n} finding${n === 1 ? '' : 's'}`;
}

/** @param {unknown} n */
function countOf(n) {
  return Number.isInteger(n) && n > 0 ? n : 0;
}

/**
 * The picture a public comment is built from, and what it says about the
 * repository's committed softening (GT-F.93). One engine run carries both
 * views: the owner's commit status and verdict use the findings as the scan
 * ranked them (softening applied), and this adds back what that softening hid
 * (`summary.trust.suppressed`, recorded by the same run), so the people reading
 * the comment see the unsoftened picture and the owner's gate does not move.
 *
 * `placement` says how the run can tell what this change touched:
 *   'diff'      the findings are attributed to the change (hosted `inDiff`) or
 *               the engine narrowed the scan to it (the Action's diff-only run):
 *               hidden findings are listed on the same terms as the others;
 *   'baseline'  the only scope is a baseline, which is itself softening and is
 *               not trusted here: hidden findings cannot be placed in this
 *               change, so they are counted, not listed;
 *   'none'      nothing scopes the run: every finding is listed, hidden ones too.
 *
 * Three states, never silent:
 *   - the run was untrusted: it hid nothing; say how much it did not apply;
 *   - the run was trusted: list what it hid, and say so. `loud` (the comment may
 *     not read as clean) only when the list is capped or the run predates the
 *     record, so what was hidden cannot be evaluated;
 *   - the run did not say: "not checked".
 *
 * @param {Array<object>} findings  the scan's ranked findings, as the gate saw them
 * @param {object|null|undefined} trust  a run's `summary.trust`
 * @param {{placement?: 'diff'|'baseline'|'none'}} [opts]
 * @returns {{findings: Array<object>, note: {line: string|null, loud: boolean}}}
 */
function publicView(findings, trust, opts = {}) {
  const base = Array.isArray(findings) ? findings : [];
  const known = trust && typeof trust === 'object' && (trust.mode === TRUST.TRUSTED || trust.mode === TRUST.UNTRUSTED);
  if (!known) {
    return { findings: base, note: { line: 'Not checked: this report does not say whether repository-committed softening was applied.', loud: false } };
  }
  if (trust.mode === PUBLIC_COMMENT_TRUST) return { findings: base, note: { line: disclosureSentence(trust), loud: false } };

  // Committed CONFIG softened this trusted run and no unsoftened result came with it: say so, never "clean".
  const configKeys = Array.isArray(trust.configPresent) ? trust.configPresent.map((w) => w.key) : [];
  const honouredMarkers = trust.inlineMarkers && Array.isArray(trust.inlineMarkers.honoured)
    ? trust.inlineMarkers.honoured.map((m) => `${m.marker} (${m.count})`) : [];
  if (configKeys.length > 0 || honouredMarkers.length > 0) {
    const what = [configKeys.length ? `config ${configKeys.join(', ')}` : '', honouredMarkers.length ? `inline suppressions ${honouredMarkers.join(', ')}` : ''].filter(Boolean).join('; ');
    return { findings: base, note: { line: `Not checked: repository-committed softening was applied to this scan (${what}) and this report does not carry an unsoftened result, so findings it lowered or hid may be missing. Re-run the scan with ${TRUST_ENV}=untrusted for the unsoftened result.`, loud: true } };
  }

  const counts = trust.counts && typeof trust.counts === 'object' ? trust.counts : {};
  const hidden = countOf(counts.ignore) + countOf(counts.baseline) + countOf(trust.foreignMarkers && trust.foreignMarkers.honoured);
  const lowered = countOf(counts.noise) + countOf(counts.acceptedRisks) + countOf(counts.flaky);
  if (hidden + lowered === 0) return { findings: base, note: { line: null, loud: false } };

  const parts = [];
  if (hidden > 0) parts.push(`it hid ${findingsWord(hidden)} from the scan`);
  if (lowered > 0) parts.push(`it lowered ${findingsWord(lowered)} more (those are listed, not hidden)`);
  const lead = `Repository-committed softening was not applied to this comment: ${parts.join(' and ')}.`;
  if (hidden === 0) return { findings: base, note: { line: lead, loud: false } };

  if (!Array.isArray(trust.suppressed)) {
    return { findings: base, note: { line: `Not checked: ${lead} This report does not list them, so findings it hid are not shown. Re-run the scan with ${TRUST_ENV}=untrusted for the unsoftened result.`, loud: true } };
  }
  if (opts.placement === 'baseline') {
    return { findings: base, note: { line: `${lead} This run cannot place them in this change, so they are not listed.`, loud: false } };
  }
  const listed = trust.suppressed.filter((f) => isReportable(f)).map((f) => ({ ...f, hiddenBySoftening: true }));
  const truncated = trust.suppressedTruncated === true;
  const tail = truncated
    ? ` Not checked: only the first ${trust.suppressed.length} of ${countOf(trust.suppressedTotal) || hidden} are considered, so a hidden finding in this change may be missing.`
    : ' The ones in this change are listed above.';
  return { findings: [...base, ...listed], note: { line: `${lead}${tail}`, loud: truncated } };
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

/** The pricing page a held-back line points at. */
const PRICING_PATH = '/#pricing';

/**
 * The one line that says licensed findings were held back (ADR-011). Only when
 * N > 0: a comment with nothing held back says nothing about it. The price is
 * the caller's (website/app/lib/no-slop-gate-product.js is its one home; this
 * file also ships to the Action, which cannot import the website).
 * @param {{count: number, usd: number, base?: string}} p
 * @returns {string[]}
 */
function heldBackLines({ count, usd, base }) {
  if (!Number.isInteger(count) || count <= 0) return [];
  const link = withRef(`${String(base || siteUrl()).replace(/\/+$/, '')}${PRICING_PATH}`, 'pr-comment');
  return ['', `*${count} No-Slop Gate finding${count === 1 ? '' : 's'} held back — $${usd}/mo per org, included in Full and above: ${link}*`];
}

/**
 * The footer: free for public repos, an install invite, the feedback address.
 * @param {{base?: string, heldBack?: number, usd?: number}} [opts]  site origin; the caller's own `siteUrl()` when it has one
 * @returns {string[]}
 */
function publicFooterLines(opts = {}) {
  const base = (opts && opts.base) || siteUrl();
  const link = withRef(`${String(base).replace(/\/+$/, '')}${INSTALL_PATH}`, 'pr-comment');
  return [
    ...(opts && opts.heldBack ? heldBackLines({ count: opts.heldBack, usd: opts.usd, base }) : []),
    '',
    '---',
    `*GateTest is free on public repositories. [Install it on your own repositories](${link}) · wrong or unhelpful result? tell us: ${SUPPORT_EMAIL}*`,
  ];
}

/**
 * Markdown lines for the ranked attack chains (GT-C.16), meant to sit above the
 * finding list. Reads `rootCause.attackChains` (src/core/attack-chain.js); empty
 * when the scan found no chain, so a comment without one is unchanged.
 */
function attackChainCommentLines(rootCause) {
  const chains = rootCause && Array.isArray(rootCause.attackChains) ? rootCause.attackChains : [];
  if (chains.length === 0) return [];
  const lines = ['', '**Attack chains** (ranked first)'];
  for (const ch of chains) {
    lines.push(`- ${ch.title}`);
    for (const st of ch.steps) lines.push(`  - ${st.kind}: \`${st.file}${st.line ? `:${st.line}` : ''}\``);
  }
  return lines;
}

module.exports = {
  attackChainCommentLines,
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
  publicView,
  softeningLines,
  softenedCleanBody,
  cleanBody,
  publicHeadline,
  publicFooterLines,
  heldBackLines,
  PRICING_PATH,
  DEFAULT_MAX_COMMENT_ITEMS,
  MAX_COMMENT_ITEMS_CEILING,
  isStyleNit,
  applyCommentBudget,
  decideCommentAction,
};

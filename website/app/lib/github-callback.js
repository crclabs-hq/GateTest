/**
 * GitHub scan-result callback helper — dual-host Phase 2.
 *
 * After a scan triggered by a GitHub App webhook completes, this module
 * posts the result back to GitHub as:
 *   1. A commit status check (visible in the PR checks tab and branch
 *      protection rules).
 *   2. A PR comment with a formatted summary (only when the job came from
 *      a pull_request event, i.e. pull_request_number is set).
 *
 * Equivalent of gluecron-callback.js for the GitHub host path.
 *
 * Auth: GATETEST_GITHUB_TOKEN (preferred PAT) → GITHUB_TOKEN (fallback).
 * Requires `repo` scope to post statuses and PR comments on private repos;
 * public repos only need `public_repo`.
 *
 * Design rules (serverless):
 *   - Never throws. All errors are caught, logged, and returned as
 *     { sent: false, reason } so callers can log-and-move-on.
 *   - Uses global `fetch` (available in Next.js 13+ server routes).
 *   - `fetchImpl` override allows unit testing without real HTTP calls.
 */

const { siteUrl, resolveSiteUrl, SUPPORT_EMAIL } = require('./site-url');
const { customerReason, customerRootCause, customerRuleId } = require('./not-checked-copy');
const { moduleLabel } = require('./module-label');
const { isLicensedFinding, licensedNotCheckedLines } = require('./licensed-entitlement');
const { NO_SLOP_GATE_USD_PER_MONTH } = require('./no-slop-gate-product');
const { isTierExclusionDeferral } = require('./tier-exclusions');
// Every link the comment carries names its channel (?ref=, GT-D.1).
const { withRef } = require('./attribution');
const { GATE_SHAPES } = require('../../../src/core/gate-status.js');
const { skipLabelOf, notCheckedStatus, partialReadStatus } = require('./skip-reason');
const { computeGateVerdict, commitStateOf, partialSentence, readVerdictSentence, budgetCutOf, crashedModulesOf, notCheckedModulesOf, isEngineFallback, fallbackSentence, treeCoverageOf, diffScopeOf, unreadFilesOf, baseUnreadOf, unreadChangedLines, unreadChangedStatusText, namedBlockers, BLOCKERS_LISTED_MAX } = require('./gate-verdict');
// The ONE PR-comment definition (marker, find-and-update, marks, root
// cause) — shared with the Action, the App server, the HostBridge and the
// Gluecron path. Relative require: this file also runs under plain node in
// tests, where the `@lib/*` alias does not resolve.
const {
  PR_COMMENT_MARKER,
  STATE_MARKS,
  findingMark,
  modelJudgedTag,
  renderRootCauseLines,
  renderStandingLines,
  upsertPrComment,
  githubCommentPort,
  commentAuthor,
  COMMENTS_PER_PAGE,
  MAX_COMMENT_PAGES,
} = require('../../../lib/pr-comment');

// The gate-summary marker — the ONE definition lives in lib/pr-comment.js
// (Action, App, App server, HostBridge and the Gluecron path all write it).
// Until 2026-10-15 this file held a private copy "kept in sync" by comment,
// and the Action wrote a different marker altogether.
const GATETEST_PR_COMMENT_MARKER = PR_COMMENT_MARKER;

// The free public-repo comment policy (GT-D.7, D-AL): when it applies, what
// it may list, when it stays silent, its footer. ONE definition, shared with
// the Action (scripts/post-scan-summary-comment.js).
const {
  VISIBILITY,
  UNSCOPED_NOTE,
  newFindings,
  reportable,
  planPublicComment,
  cleanBody,
  publicHeadline,
  publicFooterLines,
  publicView,
  softeningLines,
  softenedCleanBody,
} = require('../../../lib/public-pr-comment');

const GITHUB_API = 'https://api.github.com';
const STATUS_CONTEXT = 'gatetest / scan';
const USER_AGENT = 'GateTest/1.0';

// Per-fetch timeout (2026-08-18 audit advancement #11). A GitHub API call
// that hangs holds the worker tick hostage — 10s is generous for a status
// POST. Guarded so injected test fetchImpls without AbortSignal still work.
const FETCH_TIMEOUT_MS = 10_000;
function fetchTimeoutSignal() {
  try {
    return typeof AbortSignal !== 'undefined' && AbortSignal.timeout
      ? AbortSignal.timeout(FETCH_TIMEOUT_MS)
      : undefined;
  } catch { return undefined; }
}

/**
 * Pick the best available GitHub token from env.
 * @param {Record<string, string|undefined>} env
 * @returns {string|null}
 */
function resolveGitHubToken(env) {
  return env.GATETEST_GITHUB_TOKEN || env.GITHUB_TOKEN || null;
}

/**
 * Map a scan result to a GitHub commit-status state.
 *
 * Mode handling (Option A — advisory by default, opt-in to strict):
 *   - 'advisory' (default): findings DO NOT turn the check red. Customer
 *     sees the count + advisory note. Their gate stays green so a mature
 *     codebase can install GateTest without spamming every PR red on
 *     install day. This matches the workflow's `--report-only` default.
 *     Customer flips `.gatetest.json` `mode` to `strict` when ready.
 *   - 'strict': any error-severity finding → failure check, branch
 *     protection rules block the merge. The traditional gate behaviour.
 *
 * Scan-execution failures (scan errored, never completed, etc.) always
 * return 'error' regardless of mode — that's a GateTest problem, not a
 * customer-code finding, and the customer needs to know about it.
 *
 * The decision itself lives in gate-verdict.js (shared with the Gluecron
 * callback): only CONFIDENT errors fail, and only ones IN THIS CHANGE when
 * the base commit was known. The previous body of this function read
 * `module.checks` as an array; the engine emits a number, so strict mode
 * could never go red (measured 2026-09-02).
 *
 * @param {object} scanResult
 * @param {'advisory'|'strict'|'admin'} [mode='advisory']
 * A partial scan with no blocking finding is 'error' (KI 169), never 'success'.
 *
 * @returns {'success'|'failure'|'error'|'pending'}
 */
function toCommitState(scanResult, mode = 'advisory', opts = {}) {
  const verdict = computeGateVerdict(scanResult, mode, opts);
  // The one definition of the commit state is gate-verdict.js's (KI 169, Doctrine 6).
  return commitStateOf(scanResult, verdict);
}

/**
 * The status description of a budget-cut scan (the caller truncates to 140).
 * Leads with the verdict, then the counts, then why — the part a GitHub
 * status line cuts off first is the least important one.
 */
function partialDescription(cut, totalIssues, mode) {
  const advisory = (mode === 'strict' || mode === 'admin') ? '' : ' · advisory mode';
  // A module that did not complete (GT-F.94): the same state, in its own words,
  // and the same convention: success state, never a red check for our own crash.
  if (!cut.byBudget) {
    if (cut.status === 'NOT_CHECKED') return `Not checked — no module completed (${cut.crashed.length} did not complete)${advisory}`;
    const found = totalIssues > 0 ? `${totalIssues} issue${totalIssues === 1 ? '' : 's'}, none blocking; ` : '';
    return `Partial — ${cut.ran} of ${cut.intended} modules completed, ${found}${cut.crashed.length} did not complete${advisory}`;
  }
  if (cut.status === 'NOT_CHECKED') {
    return `Not checked — the time budget ran out before any of ${cut.intended} modules started${advisory}`;
  }
  const found = totalIssues > 0 ? `${totalIssues} issue${totalIssues === 1 ? '' : 's'}, ` : '';
  return `Partial — ${cut.ran} of ${cut.intended} modules ran, ${found}none blocking; ${cut.deferred} not checked (budget)${advisory}`;
}

/**
 * The headline of a cut scan: the time budget's words, or, for a run cut only
 * by modules that did not complete (GT-F.94), the crash's. Never "Passed".
 */
function cutHeadline(cut) {
  if (!cut.byBudget) {
    return cut.status === 'NOT_CHECKED'
      ? 'Not checked — no module completed'
      : `Partial scan, not a pass — ${cut.crashed.length} of ${cut.intended} modules did not complete`;
  }
  return cut.status === 'NOT_CHECKED'
    ? 'Not checked — time budget ran out before any module started'
    : `Partial scan, not a pass — ${cut.ran} of ${cut.intended} modules ran, ${cut.deferred} not checked (time budget)`;
}

/**
 * Build the short status description (max 140 chars).
 * @param {object} scanResult
 * @param {'advisory'|'strict'} [mode='advisory']
 * @returns {string}
 */
function buildDescription(scanResult, mode = 'advisory', opts = {}) {
  if (!scanResult || scanResult.error) {
    return String(scanResult && scanResult.error ? customerReason(scanResult.error, undefined, 'failed') : 'Scan failed').slice(0, 140);
  }
  const totalIssues = typeof scanResult.totalIssues === 'number' ? scanResult.totalIssues : 0;
  const modules = Array.isArray(scanResult.modules) ? scanResult.modules : [];
  const moduleCount = modules.length;
  const suffix = (mode === 'strict' || mode === 'admin') ? '' : ' · advisory mode';
  // A scan its time budget cut short is never "All N modules passed": the
  // state stays success (we never block a customer for our own time-out),
  // the words say it was not a full pass. A red check still names what
  // made it red, so a failure never takes this branch.
  const verdict = computeGateVerdict(scanResult, mode, opts);
  // Files the git host refused: the state is `error` (or `pending` while the one
  // read-retry is queued), the words say why. The pending text is the short form
  // so the 140-character limit never drops the retry clause.
  if (verdict.state === 'pending' && verdict.readPartial) {
    const rp = verdict.readPartial;
    return `${GATE_SHAPES.PARTIAL} Partial: ${rp.unread} of ${rp.attempted} files could not be read from the git host · retrying the unread files`.slice(0, 140);
  }
  if (verdict.state === 'error' && readVerdictSentence(scanResult)) return readVerdictSentence(scanResult).slice(0, 140);
  // A changed file that was not read: the status says how many and which (the PR comment lists them all).
  if (verdict.state === 'error' && unreadChangedStatusText(scanResult)) return unreadChangedStatusText(scanResult);
  if (verdict.cut && verdict.state !== 'failure') {
    const cutText = partialDescription(verdict.cut, totalIssues, mode);
    return (diffScopeOf(scanResult) ? `Diff-scoped · ${cutText}` : cutText).slice(0, 140);
  }
  // The in-memory fallback ran a subset: never "All N modules passed".
  if (isEngineFallback(scanResult) && verdict.state !== 'failure') {
    const found = totalIssues > 0 ? `${totalIssues} issue${totalIssues === 1 ? '' : 's'}, none blocking; ` : '';
    return `Partial — fallback ran ${moduleCount} module${moduleCount === 1 ? '' : 's'}, ${found}rest not checked${suffix}`.slice(0, 140);
  }
  // ADR-020: a diff-scoped result names its scope on every green line below; "All N modules passed" would
  // read as the whole repository, and a partial read or a time cut must not drop the words either.
  const diffScope = diffScopeOf(scanResult);
  // A read the host or the file cap cut short is never "All N modules passed".
  const cov = verdict.state !== 'failure' ? treeCoverageOf(scanResult) : null;
  if (cov && cov.trimmed) return notCheckedStatus(`${diffScope ? 'Diff-scoped · ' : ''}${GATE_SHAPES.PARTIAL} Partial: result over the size limit, some details not shown`, [], `, ${totalIssues} issue${totalIssues === 1 ? '' : 's'} found`, suffix);
  if (cov) {
    const lead = diffScope ? 'Diff-scoped · ' : '';
    const head = `${lead}${GATE_SHAPES.PARTIAL} Partial: ${cov.filesAnalysed !== null && cov.filesInRepo !== null ? `${cov.filesAnalysed} of ${cov.filesInRepo} files read` : 'part of the repository read'}`;
    const found = `, ${totalIssues} issue${totalIssues === 1 ? '' : 's'} found`;
    return partialReadStatus({ head, found, changedRead: cov.changedRead, short: cov.short, suffix });
  }
  if (diffScope && verdict.state !== 'failure') {
    const found = totalIssues === 0 ? 'clean' : `${totalIssues} issue${totalIssues === 1 ? '' : 's'}`;
    return `Diff-scoped: ${diffScope.changedFiles} changed file${diffScope.changedFiles === 1 ? '' : 's'} ${found} · ${diffScope.repoWideChecks.ranWholeTree.length} repo-wide checks ran${suffix}`.slice(0, 140);
  }
  // A module that could not look here (cveFeed with undetailed advisories) is a green status with an asterisk,
  // never "All N modules passed" (Doctrine 1, 6): the count of not-checked ones is in the 140 characters.
  const notChecked = notCheckedModulesOf(scanResult);
  if (notChecked.length > 0 && totalIssues === 0) {
    return notCheckedStatus(`${GATE_SHAPES.PARTIAL} ${moduleCount - notChecked.length} of ${moduleCount} modules passed, ${notChecked.length} not checked`, notChecked, ' — 0 issues found', suffix);
  }
  if (totalIssues === 0) {
    return `All ${moduleCount} module${moduleCount === 1 ? '' : 's'} passed — 0 issues found${suffix}`.slice(0, 140);
  }
  // A red check names what made it red; a green one with findings names
  // what was held back. "N issues found" on its own explains neither.
  const v = computeGateVerdict(scanResult, mode);
  if (v.state === 'failure') {
    const scope = v.attributed ? ' in this change' : '';
    const held = v.blockingPreExisting > 0 ? ` · ${v.blockingPreExisting} pre-existing not enforced` : '';
    const tag = diffScopeOf(scanResult) ? ' · diff-scoped' : '';
    // Name the first blocker (`rule file:line`, +N more) before the counts so the 140-char cut
    // never drops it.
    const tail = `${v.blockingInChange} blocking finding${v.blockingInChange === 1 ? '' : 's'}${scope} (${totalIssues} total)${held}${tag}`;
    // Up to five names (`rule file:line`), as many as fit in the 140 characters; the rest is "+N more".
    const first = v.blockers && v.blockers.length > 0
      ? `${namedBlockers(v.blockers, { room: 140 - tail.length - 3 })} · `
      : (v.blockerHeadline ? `${v.blockerHeadline} · ` : '');
    return `${first}${tail}`.slice(0, 140);
  }
  if (v.enforced && v.blocking > 0) {
    return `${totalIssues} issue${totalIssues === 1 ? '' : 's'} found — ${v.blocking} blocking, all pre-existing, not enforced on this change`.slice(0, 140);
  }
  const nc = notChecked.length > 0 ? `, ${notChecked.length} not checked` : '';
  return `${totalIssues} issue${totalIssues === 1 ? '' : 's'} found across ${moduleCount} module${moduleCount === 1 ? '' : 's'}${nc}${suffix}`.slice(0, 140);
}

/**
 * Fetch `.gatetest.json` from the repo's default branch to read the
 * customer-configured mode. Fail-open: missing file, parse error, or
 * API error all return 'advisory' (the soft-landing default).
 *
 * Admin detection (three signals, any one is sufficient — mirrors the
 * pre-push hook logic in integrations/husky/pre-push):
 *   1. GATETEST_ADMIN_ORGS env var — comma-separated list of GitHub
 *      org/user names that own Craig's platforms (e.g. "vapron-ai,
 *      Gate-Test,ccantynz-alt"). Checked before any API call.
 *   2. .gatetest.json has "admin": true
 *   3. .gatetest.json has "owner": "crclabs-hq"
 *
 * Admin repos get 'admin' mode: the gate runs strict (errors → failure)
 * but without any advisory-mode messaging or upgrade prompts.
 *
 * @param {string} owner
 * @param {string} repo
 * @param {string} token
 * @param {typeof fetch} [fetchImpl]
 * @param {Record<string, string|undefined>} [env]
 * @returns {Promise<'advisory'|'strict'|'admin'>}
 */
async function fetchRepoMode(owner, repo, token, fetchImpl = fetch, env = process.env) {
  // Signal 1: env-var allowlist — no API call needed for known admin orgs.
  const adminOrgs = String((env && env.GATETEST_ADMIN_ORGS) || '').split(',').map(s => s.trim()).filter(Boolean);
  if (adminOrgs.includes(owner)) return 'admin';

  try {
    const res = await fetchImpl(
      `${GITHUB_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/.gatetest.json`,
      {
        signal: fetchTimeoutSignal(),
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': USER_AGENT,
        },
      },
    );
    if (!res.ok) return 'advisory';
    const payload = await res.json();
    if (!payload || typeof payload.content !== 'string') return 'advisory';
    const raw = Buffer.from(payload.content, payload.encoding || 'base64').toString('utf-8');
    const cfg = JSON.parse(raw);
    if (!cfg) return 'advisory';
    // Signals 2 & 3: .gatetest.json admin fields (mirrors pre-push hook)
    if (cfg.admin === true || cfg.owner === 'crclabs-hq') return 'admin';
    return cfg.mode === 'strict' ? 'strict' : 'advisory';
  } catch {
    return 'advisory';
  }
}

/**
 * Linkify "path/to/file.ext:42" patterns in a detail string so each
 * finding is one click from the offending line in the GitHub UI.
 *
 * Matches the longest leading `relpath:line` token (no spaces, has a
 * known source extension or path separator), turns it into
 *   [`relpath:line`](https://github.com/owner/repo/blob/sha/relpath#L42)
 * and leaves the rest of the detail string as-is.
 *
 * @param {string} detail
 * @param {string} owner
 * @param {string} repo
 * @param {string} sha
 * @param {string} [webBase]  the host's web origin — github.com, or the
 *   Gluecron origin (same `/:owner/:repo/blob/:sha/:path` shape)
 * @returns {string} markdown
 */
function linkifyFinding(detail, owner, repo, sha, webBase = 'https://github.com') {
  // Pattern: optional leading whitespace, then a path-like token
  // (letters/digits/underscores/dots/slashes/hyphens) ending in .ext,
  // followed by :line[:col]. Captures: path, line.
  const m = String(detail).match(
    /(^|[\s(])([A-Za-z0-9_./-]+\.[A-Za-z0-9]+):(\d+)(?::\d+)?\b/,
  );
  if (!m || !owner || !repo || !sha) return detail;
  const [matchedStr, lead, filePath, lineNum] = m;
  const url = `${String(webBase).replace(/\/+$/, '')}/${owner}/${repo}/blob/${sha}/${filePath}#L${lineNum}`;
  const link = `[\`${filePath}:${lineNum}\`](${url})`;
  return detail.replace(matchedStr, `${lead}${link}`);
}

/**
 * Build a markdown PR comment body from a scan result.
 * @param {string} repository  "owner/name"
 * @param {string} sha
 * @param {object} scanResult
 * @param {string|null} [targetUrl]
 * @returns {string}
 */
/** Hard budget for the ranked "What matters" list — 5 inline items, never a wall. */
const PR_COMMENT_TOP_FINDINGS = 5;

/**
 * The lines that say what a scan did not check — empty when it checked
 * everything it claims to. Kept separate so the shape is testable on its own.
 */
function notCheckedLines(scanResult, modules) {
  const out = [];
  if (!scanResult) return out;
  if (isEngineFallback(scanResult)) {
    out.push(`> ${STATE_MARKS.cannotTell} **${fallbackSentence(scanResult, modules.length)}** The next push re-runs the full engine.`);
  }
  const covered = treeCoverageOf(scanResult), unreadFiles = unreadFilesOf(scanResult);
  if (covered && !covered.trimmed && covered.filesAnalysed !== null && covered.filesInRepo !== null) {
    // The files no scan can read have their own line below: they are not laid at the cap's door.
    const n = covered.filesInRepo - covered.filesAnalysed - (unreadFiles ? unreadFiles.total : 0);
    out.push(`> **Coverage:** ${covered.filesAnalysed} of ${covered.filesInRepo} files analysed${covered.changedRead ? `, ${covered.changedRead}` : ''} — ${covered.cause || 'the repository is over the per-scan file cap'}${n > 0 ? `, so ${n} file${n === 1 ? ' was' : 's were'} not read` : ''}.`);
  }
  if ((covered && covered.trimmed) || (scanResult.engineMeta && scanResult.engineMeta.resultTruncated)) out.push('> **Trimmed:** every finding is counted, but the result was over the size limit, so some details are not shown.');
  // Files no scan can read (binary, over the per-file limit): said whenever there are any (KI 182).
  if (unreadFiles) out.push(`> **Not read:** ${unreadFiles.sentence}.`);
  // The changed files that were not read, named with the reason and what to do (the count alone cost a sibling
  // platform a day): the paths go only to the PR on the repository they came from, like a finding's path.
  out.push(...unreadChangedLines(scanResult));
  const baseUnread = baseUnreadOf(scanResult);
  if (baseUnread) out.push(`> **Attribution:** ${baseUnread.sentence}.`);
  // ADR-020: a diff-scoped scan says what its scope was, on every comment that lists what was not checked.
  const diffScope = diffScopeOf(scanResult);
  if (diffScope) out.push(`> **Scope:** ${diffScope.sentence}.`);
  // The budget's sentence; a crash is said once, in the "Did not complete" line below.
  const cut = budgetCutOf(scanResult);
  const budgetLine = cut && (cut.byBudget || cut.byRead) ? partialSentence(scanResult) : null;
  if (budgetLine) out.push(`> ${budgetLine}`);
  // Unread files are said even when a crash line follows (the crash is said once, below).
  else if (cut && readVerdictSentence(scanResult)) out.push(`> ${readVerdictSentence(scanResult)}`);
  const deferred = scanResult.engineMeta && Array.isArray(scanResult.engineMeta.deferred) ? scanResult.engineMeta.deferred : [];
  // A module that threw or timed out did not complete: said in its own words
  // first, never folded into "not checked" and never counted as passed.
  const crashed = crashedModulesOf(scanResult);
  if (crashed.length) {
    out.push(`> ${STATE_MARKS.cannotTell} **Did not complete:** ${crashed.map((m) => `${moduleLabel(m.name)} (${customerReason(m.reason, m.name, 'failed')})`).join(', ')}. The result is missing what ${crashed.length === 1 ? 'it' : 'they'} would have checked.`);
  }
  // A module that could not look here (translateResult stamps `notChecked`; its status can stay passed) is named with its reason.
  const couldNotLook = notCheckedModulesOf(scanResult);
  // An ignore line that suppressed nothing: the author believes a finding is silenced and it is not.
  const deadIgnore = scanResult.engineMeta && Array.isArray(scanResult.engineMeta.ignoreWarnings) ? scanResult.engineMeta.ignoreWarnings : [];
  if (deadIgnore.length) {
    const shown = deadIgnore.slice(0, 5).map((w) => `\`${String(w.text).replace(/`/g, "'").slice(0, 80)}\` (${String(w.reason).slice(0, 80)})`).join('; ');
    out.push(`> **Ignore lines that did nothing:** ${deadIgnore.length} line${deadIgnore.length === 1 ? '' : 's'} in the ignore file suppressed nothing: ${shown}${deadIgnore.length > 5 ? '; and more' : ''}.`);
  }
  // A line the run could not judge is said apart from a dead one: it may still be live.
  const unjudgedIgnore = scanResult.engineMeta && Array.isArray(scanResult.engineMeta.ignoreNotJudged) ? scanResult.engineMeta.ignoreNotJudged : [];
  if (unjudgedIgnore.length) {
    const shown = unjudgedIgnore.slice(0, 5).map((w) => `\`${String(w.text).replace(/`/g, "'").slice(0, 80)}\` (${String(w.reason).slice(0, 100)})`).join('; ');
    out.push(`> **Ignore lines not judged:** ${unjudgedIgnore.length} line${unjudgedIgnore.length === 1 ? '' : 's'} could not be judged this run (the module did not run or no file under the path was read), so they are not reported as dead: ${shown}${unjudgedIgnore.length > 5 ? '; and more' : ''}.`);
  }
  const skipped = modules.filter((m) => m && !m.crashed && (m.status === 'skipped' || m.status === 'deferred') && !couldNotLook.some((c) => c.name === m.name)).map((m) => m.name);
  const notRun = [
    ...couldNotLook.map((m) => `\`${m.name}\` (${customerReason(m.reason, m.name, undefined, m.skipReason)})`),
    ...deferred.map((d) => `\`${d && d.module ? d.module : d}\`${d && d.runsIn ? ` (runs in ${d.runsIn})` : ''}`),
    ...skipped.filter((n) => !deferred.some((d) => (d && d.module) === n)).map((n) => skipLabelOf(modules.find((m) => m && m.name === n))),
  ];
  if (notRun.length) out.push(`> **Not checked:** ${notRun.join(', ')}`);
  for (const l of licensedNotCheckedLines(scanResult.engineMeta)) out.push(`> **Not checked:** ${l}`);
  if (out.length) out.push('');
  return out;
}

/**
 * The headline mark (design law: shape, never hue). A scan error is
 * "cannot tell" — never a pass; findings shown but not enforced, or a pass
 * from the in-memory fallback, are the half mark — never the full one.
 */
function headlineMark(state, notFullPass) {
  if (state === 'error') return STATE_MARKS.cannotTell;
  if (state === 'failure') return STATE_MARKS.failed;
  return notFullPass ? STATE_MARKS.advisory : STATE_MARKS.passed;
}

/**
 * One finding as its bullet line plus the optional evidence and suppression
 * sub-lines. The ONE finding renderer: the full comment and the free
 * public-repo comment (buildPublicComment) both list findings through it.
 *
 * Severity by shape + word from the ONE PR-comment definition
 * (lib/pr-comment.js findingMark), whose band is the severity map's
 * (src/core/severity-map.js) — the same band the CLI's JSON and the
 * hosted free suite give this finding — and a model's judgment
 * labelled as one (move 14), the same two the Action comment prints.
 * Until 2026-10-15 this was four coloured dots, a second severity
 * vocabulary that a reader without colour could not read.
 *
 * @param {object} f  a registry finding
 * @param {{owner: string, repoName: string, sha: string, webBase: string, githubHost: boolean, attributed: boolean}} ctx
 * @returns {string[]}
 */
function renderFindingBullet(f, ctx) {
  const { owner, repoName, sha, webBase, githubHost, attributed } = ctx;
  const out = [];
  const mark = findingMark(f);
  const where = f.file ? linkifyFinding(`${f.file}${f.line ? `:${f.line}` : ''}`, owner, repoName, sha, webBase) : '';
  const conf = typeof f.confidence === 'number' && f.confidence < 1 ? ` · confidence ${Math.round(f.confidence * 100)}%` : '';
  const tag = attributed
    ? (f.inDiff ? ' `in this change`' : f.inChangedFile ? ' `pre-existing, in a changed file`' : ' `pre-existing`')
    : '';
  out.push(`- ${mark.glyph} ${mark.label} **${customerRuleId(f.rule, f.module) || 'unknown'}**${modelJudgedTag(f)}${tag} ${where ? `${where} — ` : ''}${String(f.message || '').slice(0, 200)}${conf}`);
  // Evidence-attached (advancement #5): the verified quote, so an
  // AI finding is never taken on faith. One line, hard-truncated.
  if (f.evidence) {
    const quote = String(f.evidence).replace(/\s+/g, ' ').trim().slice(0, 120);
    out.push(`  <sub>evidence: \`${quote.replace(/`/g, "'")}\`</sub>`);
  }
  // The exact suppression for THIS finding, as the reply that applies
  // it (move 25). The engine computed and verified the line; the
  // reader copies, never composes.
  if (githubHost && typeof f.ignoreLine === 'string' && f.ignoreLine) {
    out.push(`  <sub>wrong? reply \`@gatetest ignore ${f.ignoreLine.replace(/[`\n]/g, '')}\`</sub>`);
  }
  return out;
}

const PR_COMMENT_MAX_BLOCKERS = BLOCKERS_LISTED_MAX;

/** The "Blocking" section of a red comment; always says something when the verdict is red. */
function blockerLines(verdict, ctx) {
  const list = verdict.blockers || [];
  const out = [`### Blocking — ${list.length > 0 ? list.length : verdict.blockingInChange} to fix`, ''];
  if (list.length === 0) {
    const mods = verdict.blockedModules || [];
    const who = verdict.source === 'engine' ? 'The engine reported the gate BLOCKED' : 'The scan reported a blocking failure';
    const where = mods.length > 0 ? ` (failed module${mods.length === 1 ? '' : 's'}: ${mods.slice(0, PR_COMMENT_MAX_BLOCKERS).map((n) => `**${n}**`).join(', ')}${mods.length > PR_COMMENT_MAX_BLOCKERS ? ` +${mods.length - PR_COMMENT_MAX_BLOCKERS} more` : ''})` : '';
    out.push(`- ${who} without a finding list${where}, so the blocking finding is not named here; open the full report.`, '');
    return out;
  }
  const mark = findingMark({ severity: 'error', blocking: true });
  const listed = new Set();
  for (const b of list.slice(0, PR_COMMENT_MAX_BLOCKERS)) {
    if (b.src) {
      // A registry finding goes through the one finding renderer (tags, evidence, ignore reply).
      listed.add(b.src);
      out.push(...renderFindingBullet(b.src, ctx));
      continue;
    }
    // Legacy checks have no registry finding to hand to renderFindingBullet: hand-built line.
    const where = b.where ? ` ${linkifyFinding(b.where, ctx.owner, ctx.repoName, ctx.sha, ctx.webBase)}` : '';
    out.push(`- ${mark.glyph} ${mark.label} **${b.rule}**${where} — ${b.message.replace(/\s+/g, ' ').slice(0, 200)}`);
  }
  ctx.listed = listed;
  if (list.length > PR_COMMENT_MAX_BLOCKERS) out.push(`- *+${list.length - PR_COMMENT_MAX_BLOCKERS} more (full list in the scan report)*`);
  out.push('');
  return out;
}

/**
 * @param {string} repository  "owner/name"
 * @param {string} sha
 * @param {object} scanResult
 * @param {string|null} [targetUrl]
 * @param {'advisory'|'strict'|'admin'} [mode]
 * @param {{ webBase?: string, host?: 'github'|'gluecron' }} [opts]  host web
 *   origin for file links (github.com by default; the Gluecron origin on
 *   that path) and which host's affordances the comment may offer
 * @returns {string}
 */
function buildMarkdownComment(repository, sha, scanResult, targetUrl, mode = 'advisory', opts = {}) {
  const webBase = (opts && opts.webBase) || 'https://github.com';
  // The `@gatetest ignore` reply and the Actions-secret CTA work on GitHub
  // only (github-events.js reads the reply; Gluecron has no handler yet) —
  // a Gluecron comment never offers an affordance that does nothing.
  const githubHost = !(opts && opts.host === 'gluecron');
  const ownerRepoParts = String(repository || '').split('/');
  const owner = ownerRepoParts[0] || '';
  const repoName = ownerRepoParts[1] || '';
  const verdict = computeGateVerdict(scanResult, mode);
  const state = verdict.state;
  const totalIssues = typeof (scanResult && scanResult.totalIssues) === 'number' ? scanResult.totalIssues : 0;
  // Advisory mode with findings: surface them in the comment body, but
  // ICON stays neutral and headline calls it out as advisory.
  const advisoryWithFindings = mode === 'advisory' && totalIssues > 0 && state === 'success';
  // Enforcing mode, findings present, but none of them blocking in THIS
  // change — the tick is green and the headline must say why, or the
  // reader assumes the scanner missed what it actually held back.
  const heldBack = verdict.enforced && state === 'success' && totalIssues > 0;
  // A pass from the in-memory fallback is a pass over a subset of modules
  // — it may not wear the green tick (move 17).
  const fallbackPartial = isEngineFallback(scanResult);
  // Same rule for a scan the time budget cut short: success state, never the
  // green mark, and the headline names the budget (not an engine fallback).
  const budgetCut = state === 'success' ? verdict.cut : null;
  const partial = fallbackPartial || !!budgetCut;
  const icon = headlineMark(state, advisoryWithFindings || partial);
  const budgetHeadline = budgetCut ? cutHeadline(budgetCut) : null;
  const headline = state === 'error'
    ? 'Scan error'
    : budgetHeadline
      ? budgetHeadline
      : state === 'failure'
        ? `${verdict.blockingInChange} blocking finding${verdict.blockingInChange === 1 ? '' : 's'}${verdict.attributed ? ' in this change' : ''}`
        // An engine fallback ran a subset: it is partial, never "Passed".
        : fallbackPartial
          ? `Partial scan, not a pass — engine fallback${totalIssues > 0 ? `, ${totalIssues} finding${totalIssues === 1 ? '' : 's'}, none blocking` : ''}`
          : advisoryWithFindings
            ? `${totalIssues} finding${totalIssues === 1 ? '' : 's'} (advisory)`
            : heldBack
              ? `Passed — ${totalIssues} finding${totalIssues === 1 ? '' : 's'}, none blocking${verdict.attributed ? ' in this change' : ''}`
              : 'All checks passed';
  const shortSha = sha ? sha.slice(0, 7) : '???????';

  const lines = [
    `## ${icon} GateTest — ${headline}`,
    '',
    `**Commit:** \`${shortSha}\` · **Repo:** \`${repository}\``,
    '',
  ];

  if (scanResult && scanResult.error) {
    lines.push(`**Error:** ${customerReason(scanResult.error, undefined, 'failed')}`);
  } else {
    const modules = Array.isArray(scanResult && scanResult.modules) ? scanResult.modules : [];
    const totalIssues = typeof (scanResult && scanResult.totalIssues) === 'number' ? scanResult.totalIssues : 0;
    const durationSec = typeof (scanResult && scanResult.duration) === 'number'
      ? (scanResult.duration / 1000).toFixed(1)
      : '?';

    lines.push(`**${modules.length} modules** scanned in **${durationSec}s** — **${totalIssues} issue${totalIssues === 1 ? '' : 's'}** found`);
    lines.push('');

    // What this scan did NOT check (the Fifty, move 17). A report that only
    // lists findings implies the rest was verified. Three things can make
    // that implication false, and until 2026-09-05 none of them reached
    // the reader: the full engine falling back to the in-memory tier, the
    // file cap truncating coverage, and modules deferred or skipped.
    for (const l of notCheckedLines(scanResult, modules)) lines.push(l);

    // Modules with issues first, then passed modules (collapsed).
    const failed = modules.filter((m) => m.issues > 0 || m.status === 'failed');
    const passed = modules.filter((m) => m.issues === 0 && m.status !== 'failed' && !m.crashed);

    // "What matters" — the ranked, cross-module-deduped registry view when
    // the engine produced one. A hard BUDGET of PR_COMMENT_TOP_FINDINGS
    // findings, blocking first, then severity, then confidence; everything
    // else lives in the collapsed per-module section. This is the direct
    // answer to the loudest complaint about every review bot: walls of
    // noise with the one thing that matters buried in the middle.
    let ranked = Array.isArray(scanResult.findings) ? scanResult.findings.filter((f) => f && !f.duplicateOf) : [];
    const fsum = scanResult.findingSummary || null;
    // Attribution: when the scan knew the base commit, findings carry
    // `inDiff` (on a line this change inserted or modified) and
    // `inChangedFile` (the file moved, the line did not). Findings on lines
    // THIS change touched come first (that is what a reviewer is here for),
    // then old findings in touched files, then the rest; pre-existing ones
    // are counted, not hidden — old code counted as new is the SonarQube
    // complaint that has been open since 2023, and the answer is to say
    // which is which.
    const attributed = typeof scanResult.changedFiles === 'number' && ranked.some((f) => typeof f.inDiff === 'boolean');
    let preExisting = 0;
    if (attributed) {
      preExisting = ranked.filter((f) => !f.inDiff).length;
      const rank = (f) => (f.inDiff ? 0 : f.inChangedFile ? 1 : 2);
      ranked = ranked.map((f, i) => [f, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([f]) => f);
    }
    // A red check lists every blocker (cap 10, +N more): rule, file:line, message.
    const rctx = { owner, repoName, sha, webBase, githubHost, attributed: typeof scanResult.changedFiles === 'number' && ranked.some((f) => typeof f.inDiff === 'boolean') };
    if (state === 'failure') for (const l of blockerLines(verdict, rctx)) lines.push(l);
    const unlistedAny = ranked.some((f) => !(rctx.listed && rctx.listed.has(f)));
    if (ranked.length > 0 && unlistedAny) {
      // Nothing is listed twice: blockers already under "Blocking" are not repeated here.
      const unlisted = ranked.filter((f) => !(rctx.listed && rctx.listed.has(f)));
      const top = unlisted.slice(0, PR_COMMENT_TOP_FINDINGS);
      const inDiffCount = attributed ? ranked.length - preExisting : null;
      lines.push(attributed
        ? `### What matters — ${inDiffCount} in this change, ${preExisting} pre-existing (${Math.min(top.length, ranked.length)} of ${ranked.length} shown, blocking first)`
        : `### What matters (${top.length} of ${unlisted.length} not listed above, blocking first)`);
      lines.push('');
      for (const f of top) {
        lines.push(...renderFindingBullet(f, { owner, repoName, sha, webBase, githubHost, attributed }));
      }
      if (unlisted.length > top.length) {
        lines.push(`- *…${unlisted.length - top.length} more, by module below*`);
      }
      const notes = [];
      if (fsum && fsum.duplicatesCollapsed > 0) notes.push(`${fsum.duplicatesCollapsed} duplicate report${fsum.duplicatesCollapsed === 1 ? '' : 's'} folded (the same line flagged by more than one module counts once)`);
      if (fsum && fsum.hiddenLowConfidence > 0) notes.push(`${fsum.hiddenLowConfidence} low-confidence error${fsum.hiddenLowConfidence === 1 ? '' : 's'} held back from blocking (shown, not enforced)`);
      if (verdict.blockingPreExisting > 0) notes.push(`${verdict.blockingPreExisting} blocking finding${verdict.blockingPreExisting === 1 ? '' : 's'} pre-date this change and ${verdict.blockingPreExisting === 1 ? 'is' : 'are'} not enforced on it — only code this change touched can fail the check`);
      if (verdict.source === 'registry' && !verdict.attributed && verdict.blocking > 0) notes.push('base commit unknown, so the whole repository was enforced rather than just this change');
      // Suppression in place (advancement #13): the dismissal affordance
      // lives where the reviewer already is.
      if (githubHost) notes.push('disagree with a finding? reply `@gatetest ignore <module:rule>` — it lands in `.gatetestignore` on this branch and tunes GateTest\'s precision');
      if (notes.length) { lines.push(''); lines.push(`<sub>${notes.join(' · ')}</sub>`); }
      lines.push('');
    }

    if (failed.length > 0 && ranked.length > 0) {
      lines.push('<details><summary>All findings by module</summary>');
      lines.push('');
    }
    if (failed.length > 0) {
      lines.push('### Issues by module');
      lines.push('');
      for (const mod of failed.slice(0, 15)) {
        const modIssues = typeof mod.issues === 'number' ? mod.issues : '?';
        lines.push(`**\`${mod.name}\`** — ${modIssues} issue${modIssues === 1 ? '' : 's'}`);
        const details = Array.isArray(mod.details) ? mod.details : [];
        for (const rawDetail of details.slice(0, 3)) {
          // A crashed module's detail line is the exception text, not a finding of the customer's code; a module
          // that failed on findings carries rule-authored lines (the runners write their own crash lines, scan-modules).
          const d = mod.crashed ? customerReason(rawDetail, mod.name, 'failed') : rawDetail;
          // Linkify any leading "path:line" so the reader can click
          // straight to the offending line in the GitHub diff view.
          const linkified = linkifyFinding(String(d).slice(0, 240), owner, repoName, sha, webBase);
          lines.push(`  - ${linkified}`);
        }
        if (details.length > 3) {
          lines.push(`  - *…and ${details.length - 3} more*`);
        }
      }
      if (failed.length > 15) {
        lines.push('');
        lines.push(`*…and ${failed.length - 15} more modules with issues*`);
      }
      if (ranked.length > 0) {
        lines.push('');
        lines.push('</details>');
      }
    }

    if (passed.length > 0) {
      lines.push('');
      lines.push(`<details><summary>${STATE_MARKS.passed} ${passed.length} module${passed.length === 1 ? '' : 's'} passed</summary>`);
      lines.push('');
      lines.push(passed.map((m) => `\`${m.name}\``).join(', '));
      lines.push('');
      lines.push('</details>');
    }
  }

  // Root cause on a red check (move 12) — why it blocked, the commit git
  // blame resolves it to (or the engine's honest "not checked"), and the
  // replay command; the same renderer the Action comment uses. Until
  // 2026-10-15 the hosted comment never carried it: cli-engine-runner
  // dropped `summary.rootCause`. A red check without one says so.
  lines.push(...renderStandingLines(scanResult && scanResult.standing));
  if (state === 'failure') {
    const rc = renderRootCauseLines(customerRootCause(scanResult && scanResult.rootCause));
    lines.push('');
    if (rc.length > 0) lines.push(...rc);
    else lines.push('> **Root cause:** not checked — the engine did not classify this run.');
  }

  if (targetUrl) {
    lines.push('');
    lines.push(`[View full report](${withRef(targetUrl, 'pr-comment')})`);
  }

  // Auto-fix CTA — only on gate failure, only when scanResult doesn't
  // report a fix PR was already opened. Tells the customer how to flip
  // auto-repair on without leaving the PR. Composite-action customers
  // who already set ANTHROPIC_API_KEY have nothing to do — their auto-fix
  // job runs server-side and posts its own annotation; the website-side
  // callback can't see that state, so we keep the CTA short and honest.
  if (mode === 'advisory' && totalIssues > 0) {
    lines.push('');
    lines.push('<details><summary>Why is this not red?</summary>');
    lines.push('');
    lines.push('GateTest is in **advisory mode** for this repo (the soft-landing default for fresh installs). Findings are reported but the check stays green so a mature codebase can adopt the gate without spamming every PR on day one.');
    lines.push('');
    lines.push('When you\'re ready for the gate to block on error-severity findings, edit `.gatetest.json`:');
    lines.push('');
    lines.push('```json');
    lines.push('{ "mode": "strict" }');
    lines.push('```');
    lines.push('');
    lines.push('</details>');
  }

  if (githubHost && toCommitState(scanResult, mode) === 'failure' && !scanResult?.autoFixPrUrl) {
    lines.push('');
    lines.push('<details><summary>Want these fixed automatically?</summary>');
    lines.push('');
    lines.push('Add `ANTHROPIC_API_KEY` as a repository or organisation secret. GateTest will diagnose every finding, write the fix, generate a regression test, and open a follow-up PR — all before you next refresh.');
    lines.push('');
    lines.push('1. Repo Settings → Secrets and variables → Actions → New repository secret');
    lines.push('2. Name: `ANTHROPIC_API_KEY` (get one at https://console.anthropic.com)');
    lines.push('3. Push again. The auto-fix PR opens within the same CI run.');
    lines.push('');
    lines.push('</details>');
  } else if (scanResult?.autoFixPrUrl) {
    lines.push('');
    lines.push(`**Auto-fix PR opened:** ${scanResult.autoFixPrUrl}`);
  }

  lines.push('');
  lines.push('---');
  // Feedback affordance (launch checklist §4): the earliest users tell us
  // what is wrong exactly here, in the PR, or not at all. One line, two
  // channels — the in-thread suppression command for "this finding is
  // noise", email for everything else.
  lines.push(githubHost
    ? `*Posted by [GateTest](${withRef(siteUrl(), 'pr-comment')}) — unified code quality · wrong or unhelpful result? reply \`@gatetest ignore <module:rule>\` or tell us: ${SUPPORT_EMAIL}*`
    : `*Posted by [GateTest](${withRef(siteUrl(), 'pr-comment')}) — unified code quality · wrong or unhelpful result? tell us: ${SUPPORT_EMAIL}*`);
  // Idempotency marker — postPrComment looks for this string to find a
  // prior bot comment and PATCH it in place instead of stacking duplicates
  // on every push (Known Issue #23). Hidden HTML comment, customer-invisible.
  lines.push('');
  lines.push(GATETEST_PR_COMMENT_MARKER);

  return lines.join('\n');
}

/**
 * Modules a hosted scan never runs or holds back BY DESIGN, so their absence
 * is the standing state of every scan, not something that went wrong: the
 * hosted-unsafe list (cli-engine-runner.js) and the `full` suite's own
 * deferrals (src/core/config.js SUITE_DEFERRALS). The full comment names them
 * in its "Not checked" line; the public comment lists them only when it
 * speaks, and says nothing when it is silent. Silence is never a coverage
 * claim, but it must never hide anything that is NOT on this list.
 */
function standingGapModules() {
  // eslint-disable-next-line global-require
  const { HOSTED_UNSAFE_MODULES } = require('./cli-engine-runner');
  // eslint-disable-next-line global-require
  const { SUITE_DEFERRALS } = require('../../../src/core/config');
  return new Set([...HOSTED_UNSAFE_MODULES, ...(SUITE_DEFERRALS.full || []).map((d) => d.module)]);
}

/**
 * True only when nothing went wrong that a silent or one-line comment could
 * hide (Doctrine #1: never report success while doing nothing). False sends the
 * scan to today's full comment, which says the not-checked state in words:
 *   - the engine's own gate verdict is missing, or is REPORT_ONLY / PARTIAL /
 *     NOT_CHECKED (only PASSED and BLOCKED are modelled);
 *   - a module crashed or timed out (`crashed`, stamped by cli-engine-runner.js
 *     translateResult; failed or errored with no finding behind it), or the engine gate is BLOCKED with no blocking finding to explain it;
 *   - a module was skipped, or deferred, for any reason that is not the
 *     standing by-design gap (zero applicable files, the hosted-unsafe list, the
 *     suite's own deferrals).
 */
function publicCoverageComplete(scanResult) {
  // eslint-disable-next-line global-require
  const { NEEDS_HISTORY } = require('../../../src/core/history-checks');
  const meta = scanResult.engineMeta;
  const gate = meta && typeof meta.gateStatus === 'string' ? meta.gateStatus : null;
  if (gate !== 'PASSED' && gate !== 'BLOCKED') return false;
  const findings = Array.isArray(scanResult.findings) ? scanResult.findings : [];
  if (gate === 'BLOCKED' && !findings.some((f) => f && !f.duplicateOf && f.blocking === true)) return false;
  if (crashedModulesOf(scanResult).length > 0) return false;
  const standing = standingGapModules();
  const modules = Array.isArray(scanResult.modules) ? scanResult.modules : [];
  for (const m of modules) {
    if (!m) continue;
    const noFinding = !(m.issues > 0);
    if (m.error || m.timedOut === true || ((m.status === 'failed' || m.status === 'error' || m.status === 'timeout') && noFinding)) return false;
    if (m.status === 'skipped' || m.status === 'deferred') {
      const byDesign = standing.has(m.name) || (m.status === 'skipped' && m.checks === 0 && (!m.skipped || m.skipReason === 'no-checks'));
      if (!byDesign) return false;
    }
  }
  const deferred = Array.isArray(meta.deferred) ? meta.deferred : [];
  // A history check on a hosted scan is deferred with kind NEEDS_HISTORY: the
  // scan reads a one-commit snapshot (cli-engine-runner.js seedGitRepo), so
  // prSize, prQuality and fakeFixDetector can never run there. That is the
  // standing state of every hosted scan, named by kind, not by module list.
  // The tier's own exclusion (the free tier skips the AI modules): by design only
  // when the module is in THAT tier's list (tier-exclusions.js, the list the
  // dispatcher built the skip from) and the engine says it was skipped. The tier
  // rides on engineMeta.tier; a result that does not say is not excused.
  const tier = typeof meta.tier === 'string' ? meta.tier : null;
  return deferred.every((d) => (d && d.kind === NEEDS_HISTORY) || standing.has(d && d.module ? d.module : d)
    || (tier !== null && isTierExclusionDeferral(tier, d)));
}

/**
 * Whether the free public comment can speak for this scan, and how sure it is
 * of what is new. Null means "not this path": the scan errored, was cut short
 * by its budget, ran on the in-memory fallback, was truncated by the file cap,
 * has no ranked registry, or has any coverage gap beyond the standing by-design
 * one (publicCoverageComplete) — each of those is a state the full comment
 * already says in words, and none of them may read as a clean PR.
 *
 * @returns {{attributed: boolean}|null}
 */
function publicCommentBasis(scanResult, mode) {
  if (!scanResult || scanResult.error) return null;
  const verdict = computeGateVerdict(scanResult, mode);
  if (verdict.state === 'error' || verdict.partial || verdict.unreadChanged || isEngineFallback(scanResult)) return null;
  if (scanResult.coverageTruncated === true) return null;
  const registry = Array.isArray(scanResult.findings)
    && scanResult.findingSummary && typeof scanResult.findingSummary === 'object';
  if (!registry || !publicCoverageComplete(scanResult)) return null;
  return { attributed: verdict.attributed };
}

/**
 * The free public-repo comment for this scan (GT-D.7): only the findings in
 * lines this change touched, `quiet` when there are none. Not for a private
 * repository: the caller decides that from the signed webhook's visibility.
 *
 * `attributed: false` (the base commit was unknown) cannot separate new from
 * old, so the findings the scan holds are listed under an explicit "not
 * checked" line rather than passed off as new, and a scan with no findings at
 * all is still quiet.
 *
 * @param {string} repository  "owner/name"
 * @param {string} sha
 * @param {object} scanResult
 * @param {string} targetUrl
 * @param {'advisory'|'strict'|'admin'} [mode]
 * @param {{ webBase?: string, siteBase?: string }} [opts]
 * @returns {{action: 'post'|'quiet', body: string, findings: object[], attributed: boolean}|null}
 *   null when this scan is not one the free comment may speak for
 */
function planPublicPrComment(repository, sha, scanResult, targetUrl, mode = 'advisory', opts = {}) {
  // Config softening: when committed config softened the owner's run, the worker re-ran the scan untrusted for
  // this view (engineMeta.trust.publicView). The comment, including whether it may speak at all, is that run's.
  const pv = scanResult && scanResult.engineMeta && scanResult.engineMeta.trust && scanResult.engineMeta.trust.publicView;
  if (pv && Array.isArray(pv.findings) && pv.engineMeta && typeof pv.engineMeta === 'object') {
    const cut = pv.truncated === true ? { ...pv.engineMeta, trust: { ...pv.engineMeta.trust, suppressed: [], suppressedTruncated: false, publicViewTruncated: { carried: pv.findings.length, total: pv.total } } } : pv.engineMeta;
    scanResult = { ...scanResult, findings: pv.findings, findingSummary: pv.findingSummary || scanResult.findingSummary, engineMeta: cut };
  }
  const basis = publicCommentBasis(scanResult, mode);
  if (!basis) return null;
  const [owner = '', repoName = ''] = String(repository || '').split('/');
  // GT-F.93: one scan carries both views. The commit status and verdict above
  // use `scanResult.findings` exactly as the owner's softening left them; the
  // public comment adds back what that softening hid (`engineMeta.trust.suppressed`,
  // attributed to the change by the executor via scan-worker.js) and says so. A
  // scan that does not report its trust is "not checked".
  const trustRecord = scanResult.engineMeta && scanResult.engineMeta.trust;
  // When the softening hid every finding the gate's own list is empty, so the
  // verdict cannot say the run was attributed; the hidden records can.
  const attributed = basis.attributed || (typeof scanResult.changedFiles === 'number'
    && Boolean(trustRecord) && Array.isArray(trustRecord.suppressed)
    && trustRecord.suppressed.some((f) => f && typeof f.inDiff === 'boolean'));
  const view = publicView(scanResult.findings, trustRecord, { placement: attributed ? 'diff' : 'none' });
  const note = trustRecord && trustRecord.publicViewTruncated
    ? { line: `${view.note.line ? `${view.note.line} ` : ''}Not checked: only the first ${trustRecord.publicViewTruncated.carried} of ${trustRecord.publicViewTruncated.total} findings are considered here.`, loud: true }
    : view.note;
  // ADR-011: the free comment never lists a licensed module's findings; it
  // counts the ones it would have listed and says so once, in the footer.
  const scoped = attributed ? newFindings : (x) => x;
  const live = reportable(view.findings).filter((f) => !isLicensedFinding(f));
  const heldBack = scoped(reportable(view.findings).filter((f) => isLicensedFinding(f))).length;
  const plan = planPublicComment({ findings: scoped(live), scopeKnown: attributed });
  if (plan.action === 'quiet' && note.loud) {
    return { action: 'post', body: softenedCleanBody({ note, marker: GATETEST_PR_COMMENT_MARKER, base: opts && opts.siteBase }), findings: [], attributed };
  }
  if (plan.action === 'quiet') {
    return { action: 'quiet', body: cleanBody(GATETEST_PR_COMMENT_MARKER), findings: [], attributed };
  }
  const ctx = { owner, repoName, sha, webBase: (opts && opts.webBase) || 'https://github.com', githubHost: true, attributed: false };
  const top = plan.findings.slice(0, PR_COMMENT_TOP_FINDINGS);
  const lines = [publicHeadline({ count: plan.findings.length, scopeKnown: plan.scopeKnown, blocking: plan.findings.some((f) => f.blocking === true) }), ''];
  if (!plan.scopeKnown) lines.push(`> ${UNSCOPED_NOTE}`, '');
  for (const f of top) lines.push(...renderFindingBullet(f, ctx));
  if (plan.findings.length > top.length) lines.push(`- *…${plan.findings.length - top.length} more in the full report*`);
  const modules = Array.isArray(scanResult.modules) ? scanResult.modules : [];
  const notChecked = notCheckedLines(scanResult, modules);
  if (notChecked.length) lines.push('', ...notChecked);
  if (targetUrl) lines.push('', `[View full report](${withRef(targetUrl, 'pr-comment')})`);
  lines.push(...softeningLines(note));
  lines.push(...publicFooterLines({ base: opts && opts.siteBase, heldBack, usd: NO_SLOP_GATE_USD_PER_MONTH }), '', GATETEST_PR_COMMENT_MARKER);
  return { action: 'post', body: lines.join('\n'), findings: plan.findings, attributed, heldBack };
}

/**
 * POST a commit status to GitHub.
 * @returns {Promise<{ok: boolean, status?: number, reason?: string}>}
 */
async function postCommitStatus({ owner, repo, sha, state, description, targetUrl, token, fetchImpl }) {
  const body = JSON.stringify({
    state,
    description: description.slice(0, 140),
    context: STATUS_CONTEXT,
    ...(targetUrl ? { target_url: targetUrl } : {}),
  });

  try {
    const res = await fetchImpl(`${GITHUB_API}/repos/${owner}/${repo}/statuses/${sha}`, {
      signal: fetchTimeoutSignal(),
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT,
      },
      body,
    });
    if (res.status !== 201) {
      console.error(`[github-callback] setCommitStatus non-201: ${res.status} for ${owner}/${repo}@${sha.slice(0, 7)}`);
      return { ok: false, status: res.status, reason: 'non-201' };
    }
    return { ok: true, status: 201 };
  } catch (err) {
    console.error('[github-callback] setCommitStatus fetch error:', err && err.message ? err.message : err);
    return { ok: false, reason: 'fetch-error' };
  }
}

/**
 * GitHub REST transport for lib/pr-comment.js ports: `(method, path, body)`
 * → `{status, data}`. Never throws on an HTTP status; a network error
 * rejects and the upsert reports it.
 */
function githubRequestVia(fetchImpl, token) {
  return async (method, apiPath, payload) => {
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': USER_AGENT,
    };
    if (payload) headers['Content-Type'] = 'application/json';
    const res = await fetchImpl(`${GITHUB_API}${apiPath}`, {
      signal: fetchTimeoutSignal(),
      method,
      headers,
      ...(payload ? { body: JSON.stringify(payload) } : {}),
    });
    let data = null;
    try { data = await res.json(); } catch { data = null; } // error-ok — a body-less response (204, HTML error page) is reported by status
    return { status: res.status, data };
  };
}

/**
 * Post or update the GateTest comment on a PR.
 *
 * A body carrying GATETEST_PR_COMMENT_MARKER (every buildMarkdownComment
 * body) goes through the shared find-and-update (lib/pr-comment.js): every
 * page searched, the App's own comment PATCHed in place, its duplicates
 * collapsed — never a human's comment, never the Action's (each gate owns
 * its own comment; move-7 review 2026-10-16). `idempotencyTag` keeps the
 * same behaviour for a caller-named comment kind (`<!-- gatetest-tag:<t> -->`).
 * A body with neither is a plain POST.
 *
 * `createIfMissing: false` (the free public-repo comment on a clean PR) updates
 * a comment of ours when one exists and writes NOTHING otherwise: the result is
 * `{ok: true, action: 'skipped'}`.
 *
 * Why: noisy PRs full of identical bot comments are the #1 reason a GitHub
 * App is uninstalled. One comment per kind per PR — always the latest.
 *
 * @returns {Promise<{ok: boolean, status?: number, reason?: string, action?: 'created'|'updated'|'unchanged'}>}
 */
async function postPrComment({ owner, repo, prNumber, body, token, fetchImpl, idempotencyTag, createIfMissing = true }) {
  const request = githubRequestVia(fetchImpl, token);
  const marker = idempotencyTag
    ? `<!-- gatetest-tag:${idempotencyTag} -->`
    : (typeof body === 'string' && body.includes(GATETEST_PR_COMMENT_MARKER) ? GATETEST_PR_COMMENT_MARKER : null);

  if (!marker) {
    try {
      const res = await request('POST', `/repos/${owner}/${repo}/issues/${prNumber}/comments`, { body });
      if (res.status !== 201) {
        console.error(`[github-callback] addPrComment non-201: ${res.status} for ${owner}/${repo}#${prNumber}`);
        return { ok: false, status: res.status, reason: 'non-201' };
      }
      return { ok: true, status: 201, action: 'created' };
    } catch (err) {
      console.error('[github-callback] addPrComment fetch error:', err && err.message ? err.message : err);
      return { ok: false, reason: 'fetch-error' };
    }
  }

  const result = await upsertPrComment({
    port: githubCommentPort({ request, owner, repo, prNumber }),
    body: idempotencyTag ? `${body}\n\n${marker}\n` : body,
    marker,
    createIfMissing,
  });
  if (result.lookup === 'failed') {
    console.warn('[github-callback] comment lookup failed, posted a new comment instead:', result.reason);
  }
  if (!result.ok) {
    console.error(`[github-callback] PR comment not written for ${owner}/${repo}#${prNumber}: ${result.reason || result.action}`);
    return { ok: false, ...(typeof result.status === 'number' ? { status: result.status } : {}), reason: result.reason || 'write-failed' };
  }
  return { ok: true, status: result.status, action: result.action };
}

/**
 * Find a previous bot comment with our marker, walking every page through
 * the same port the upsert uses. Only a bot/App author counts (a human
 * comment quoting the marker is not ours — move-7 review 2026-10-16). Null
 * when none, or when a page cannot be read (the caller then posts — a fresh
 * verdict beats none).
 *
 * @returns {Promise<{id: number, body: string} | null>}
 */
async function findExistingComment({ owner, repo, prNumber, token, fetchImpl, marker, tag }) {
  const searchMarker = marker || `<!-- gatetest-tag:${tag} -->`;
  const port = githubCommentPort({ request: githubRequestVia(fetchImpl, token), owner, repo, prNumber });
  try {
    for (let page = 1; page <= MAX_COMMENT_PAGES; page += 1) {
      const batch = await port.listPage(page, COMMENTS_PER_PAGE);
      for (const c of batch) {
        if (c && typeof c.body === 'string' && c.body.includes(searchMarker) && commentAuthor(c).bot) return { id: c.id, body: c.body };
      }
      if (batch.length < COMMENTS_PER_PAGE) return null;
    }
  } catch { // error-ok — an unreadable page means "not found"; the caller posts
    return null;
  }
  return null;
}

/**
 * Fire-and-forget GitHub feedback after a scan completes.
 * Posts a commit status and (when triggered by a PR) a formatted PR comment.
 * Never throws.
 *
 * @param {object} opts
 * @param {string} opts.repository         "owner/name"
 * @param {string} opts.sha                full 40-char commit SHA
 * @param {number|null} [opts.pullRequestNumber]
 * @param {string} [opts.repoVisibility]    'public' | 'private' | 'not checked': what the signed webhook stated;
 *                                         only 'public' opens the free public-repo comment (GT-D.7)
 * @param {object} opts.scanResult
 * @param {boolean} [opts.readRetrying]    the worker re-queued the job once for a deadline-partial read: post pending, no comment
 * @param {string} [opts.token]            explicit GitHub token (App installation
 *                                         token minted per-repo by the caller);
 *                                         takes precedence over env PATs
 * @param {string[]} [opts.dbAdminOrgs]    admin orgs pre-fetched from the platform registry DB
 * @param {typeof fetch} [opts.fetchImpl]  override for testing
 * @param {Record<string, string|undefined>} [opts.env]
 * @returns {Promise<{statusSent: boolean, commentSent: boolean, reason?: string}>}
 */
async function sendGithubCallback(opts) {
  const env = opts.env || process.env;

  // Merge DB-sourced admin orgs with env-var list so fetchRepoMode can see all of them.
  const dbOrgs = Array.isArray(opts.dbAdminOrgs) ? opts.dbAdminOrgs : [];
  const envOrgs = String(env.GATETEST_ADMIN_ORGS || '').split(',').map(s => s.trim()).filter(Boolean);
  const allAdminOrgs = [...new Set([...envOrgs, ...dbOrgs])];
  const mergedEnv = allAdminOrgs.length > 0
    ? { ...env, GATETEST_ADMIN_ORGS: allAdminOrgs.join(',') }
    : env;
  // Token precedence: an explicit token from the caller (a GitHub App
  // INSTALLATION token, minted per-repo in the TS layer that can reach
  // github-app.ts) wins over an env PAT. Without this, a customer who
  // installed the App but set no PAT got NO commit status at all — the
  // free-tier's core promise silently failed, and a Marketplace reviewer
  // installing on their own repo would see nothing post. (KI #29.)
  const token = opts.token || resolveGitHubToken(env);

  if (!token) {
    console.warn('[github-callback] no GitHub token configured (no App installation token and no PAT) — skipping feedback');
    return { statusSent: false, commentSent: false, reason: 'no-token' };
  }

  const { repository, sha, pullRequestNumber, scanResult } = opts;
  const readRetrying = Boolean(opts.readRetrying);

  if (!repository || !sha) {
    return { statusSent: false, commentSent: false, reason: 'missing-repo-or-sha' };
  }

  const parts = repository.split('/');
  if (parts.length !== 2) {
    return { statusSent: false, commentSent: false, reason: 'invalid-repository' };
  }
  const [owner, repo] = parts;

  const doFetch = opts.fetchImpl || fetch;
  const baseUrl = resolveSiteUrl(env);
  const targetUrl = withRef(`${baseUrl}/scan/status`, 'report');

  // Read repo's gate mode. Fresh installs default to 'advisory' so a
  // mature codebase isn't spammed red on install day. Customer opts in
  // to 'strict' via .gatetest.json when ready.
  const mode = await fetchRepoMode(owner, repo, token, doFetch, mergedEnv);

  const state = toCommitState(scanResult, mode, { readRetrying });
  const description = buildDescription(scanResult, mode, { readRetrying });

  const statusResult = await postCommitStatus({
    owner, repo, sha, state, description, targetUrl, token, fetchImpl: doFetch,
  });

  // Visibility is what the signed webhook stated, carried on the queue row
  // (github-events.js → scan-worker.js). Only the literal 'public' opens the
  // free path; private, missing or unrecognised is not public (fail closed)
  // and is reported back as "not checked" rather than guessed.
  const visibility = opts.repoVisibility === VISIBILITY.PUBLIC || opts.repoVisibility === VISIBILITY.PRIVATE
    ? opts.repoVisibility
    : VISIBILITY.NOT_CHECKED;

  let commentResult = { ok: false, reason: 'no-pr' };
  let commentMode = 'standard';
  // A pending interim status carries no PR comment: the retry's own run posts it.
  if (state === 'pending') {
    commentResult = { ok: false, reason: 'read-retry-pending' };
  } else if (pullRequestNumber && typeof pullRequestNumber === 'number') {
    const publicPlan = visibility === VISIBILITY.PUBLIC
      ? planPublicPrComment(repository, sha, scanResult, targetUrl, mode, { siteBase: baseUrl })
      : null;
    if (publicPlan) {
      // D-AL: one sticky comment, only what this change introduced, nothing
      // at all on a clean PR (a stale one is corrected, never created).
      commentMode = 'public';
      commentResult = await postPrComment({
        owner, repo, prNumber: pullRequestNumber, body: publicPlan.body, token, fetchImpl: doFetch,
        createIfMissing: publicPlan.action === 'post',
      });
    } else {
      // buildMarkdownComment now also passes the mode through so the body
      // displays advisory headline/upgrade-note when appropriate. The body
      // includes GATETEST_PR_COMMENT_MARKER at the bottom which postPrComment
      // auto-detects to PATCH a prior bot comment instead of stacking.
      const body = buildMarkdownComment(repository, sha, scanResult, targetUrl, mode);
      commentResult = await postPrComment({
        owner, repo, prNumber: pullRequestNumber, body, token, fetchImpl: doFetch,
      });
    }
  }

  const skipped = commentResult.action === 'skipped';
  return {
    statusSent: statusResult.ok,
    ...(Number.isInteger(statusResult.status) ? { statusCode: statusResult.status } : {}),
    commentSent: commentResult.ok && !skipped,
    ...(statusResult.reason ? { statusReason: statusResult.reason } : {}),
    ...(commentResult.reason ? { commentReason: commentResult.reason } : {}),
    ...(skipped ? { commentReason: 'clean-pr-no-comment' } : {}),
    // Only the free public path adds fields, so private repos return exactly
    // what they returned before.
    ...(commentMode === 'public' ? { commentMode, visibility, commentAction: commentResult.action } : {}),
    ...(commentMode !== 'public' && visibility === VISIBILITY.NOT_CHECKED && pullRequestNumber ? { visibility } : {}),
  };
}

/**
 * The worker's three-state delivery for a sendGithubCallback result (KI 196
 * host parity with the Merjax sender). The commit status is the verdict; a
 * missing token is not_configured, anything else the status did not reach is
 * undelivered. Never throws.
 * @param {{statusSent?:boolean, statusCode?:number, reason?:string}|null|undefined} result
 * @returns {{delivery:'delivered'|'undelivered'|'not_configured', status:number}}
 */
function githubDeliveryOf(result) {
  const status = result && Number.isInteger(result.statusCode) ? result.statusCode : 0;
  if (result && result.statusSent === true) return { delivery: 'delivered', status };
  if (result && result.reason === 'no-token') return { delivery: 'not_configured', status: 0 };
  return { delivery: 'undelivered', status };
}

module.exports = {
  githubDeliveryOf,
  resolveGitHubToken,
  toCommitState,
  buildDescription,
  buildMarkdownComment,
  notCheckedLines,
  linkifyFinding,
  fetchRepoMode,
  sendGithubCallback,
  // exposed for the free public-repo comment (GT-D.7)
  planPublicPrComment,
  renderFindingBullet,
  // exposed for tests of the idempotent comment path
  postPrComment,
  findExistingComment,
  GATETEST_PR_COMMENT_MARKER,
  // exposed for the enqueue-time pending status (advancement #11)
  postCommitStatus,
};

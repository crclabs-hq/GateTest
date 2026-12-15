#!/usr/bin/env node
/**
 * post-scan-summary-comment.js — posts (or updates) ONE PR comment
 * summarising the gate's verdict: grade + error/warning counts + top
 * findings. This is the piece action.yml's own `block` input
 * description promised ("fresh installs report findings as a PR
 * comment") but that no script actually implemented — inline
 * ```suggestion``` comments (post-inline-suggestions.js) cover
 * individual auto-fixable findings, and track-non-fixable.js opens
 * Issues for non-fixable ones, but neither gives a reviewer the single
 * "what's the overall verdict" comment a PR needs at a glance.
 *
 * Idempotent through the ONE definition every GateTest poster shares
 * (lib/pr-comment.js): the same marker the App, the HostBridge and the
 * Gluecron path write, every page of the PR's comments searched, the
 * Action's OWN comment (bot-authored, source `action`) updated in place and
 * its own duplicates collapsed. It never writes a human's comment or the
 * App's: the App enforces the whole repo while this defaults to the diff, so
 * "App red, Action green" is ordinary, and one shared comment let the last
 * writer hide the red verdict (move-7 review, 2026-10-16). Until 2026-10-15
 * this script read only the first 100 comments (so a long PR got a new
 * comment every run).
 *
 * Grade is derived from the same JSON report install-and-clone runs
 * already produce (.gatetest/reports/gatetest-report-latest.json),
 * using the identical formula the website's playground uses
 * (website/app/api/playground/scan/route.ts computeHealthScore) so a
 * grade means the same thing whether you saw it in CI or on
 * gatetest.io — base = passed/total*100, penalty = min(50, errors*3).
 *
 * Failures here are NEVER fatal — same contract as every other
 * post-*.js script in this directory. The gate's own exit code is the
 * enforcement layer; this comment is purely informational.
 *
 * Entry points (one definition, src/core/action-steps.js):
 *   gatetest comment-summary   — post/update the PR comment (action.yml)
 *   gatetest grade             — print "<grade> <score>" for the latest report
 * Both ship in @gatetest/cli, so the public thin action runs the same code.
 *
 * Required env (Actions context, GitHub or Gluecron):
 *   GITHUB_TOKEN       — token with pull-requests: write
 *   GITHUB_REPOSITORY  — owner/repo
 *   GITHUB_EVENT_NAME  — must be `pull_request` or `pull_request_target`
 *   GITHUB_EVENT_PATH  — event payload JSON (for the PR number)
 *   GITHUB_API_URL     — the host's REST API (or GITHUB_SERVER_URL to derive
 *                        it); src/core/git-host-api.js — never a typed host
 */

'use strict';

const fs = require('fs');
const path = require('path');
// Move 15 (onboarding mode): "would this finding have blocked under real
// enforcement" — deliberately re-derived against the REAL default
// threshold, not `report.summary.confidenceThreshold` (that field reflects
// whatever the gate actually ran with, which report-only inflates to
// Infinity so nothing there ever reads as blocking).
const { wouldBlockFinding } = require('../src/core/confidence');
const { budgetVerdictSentence, cutStatusOf, gradeWithheldReason, GATE_SHAPES } = require('../src/core/gate-status');
const { gitHostApiBase, gitHostServerUrl, repoWebUrl, API_HOST_UNKNOWN } = require('../src/core/git-host-api');
const { ciRunUrl, runHostLabel } = require('../src/core/ci-run-url');
// The ranked view the PR comment lists is the finding registry's (blocking
// first, then severity, then confidence) — read off the report, or rebuilt
// with the same function for a report written before the registry existed.
const { normalizeFindings } = require('../src/core/finding-registry');
const {
  PR_COMMENT_MARKER,
  STATE_MARKS,
  findingMark,
  modelJudgedTag,
  renderRootCauseLines,
  renderStandingLines,
  upsertPrComment,
  githubCommentPort,
  gluecronCommentPort,
  describeUpsert,
} = require('../lib/pr-comment');
// The free public-repo comment (GT-D.7, D-AL): when it applies, what counts as
// new, when it is silent, its footer. ONE definition, shared with the hosted
// App (website/app/lib/github-callback.js).
const {
  attackChainCommentLines, VISIBILITY, UNSCOPED_NOTE, visibilityOf, reportable, planPublicComment, cleanBody,
  publicHeadline, publicFooterLines, publicView, softeningLines, softenedCleanBody,
} = require('../lib/public-pr-comment');
const {
  DEFAULT_MAX_COMMENT_ITEMS, isStyleNit, applyCommentBudget, decideCommentAction, formatOmittedSummary,
} = require('../lib/pr-comment-budget');

const USER_AGENT = 'GateTest-Scan-Summary/1.0';
/** Shown inline; the rest of the listed findings fold into a <details>. */
const INLINE_FINDINGS = 5;
/** Never a wall: shared hard item cap from lib/pr-comment-budget.js. */
const MAX_LISTED_FINDINGS = DEFAULT_MAX_COMMENT_ITEMS;

function log(...args) { console.log('[post-scan-summary]', ...args); }

function readReport(workspace) {
  const reportPath = path.join(workspace, '.gatetest', 'reports', 'gatetest-report-latest.json');
  if (!fs.existsSync(reportPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(reportPath, 'utf-8'));
  } catch {
    return null;
  }
}

/** Same formula as website/app/api/playground/scan/route.ts computeHealthScore. */
function computeGrade(report) {
  const modules = report?.summary?.modules || {};
  const checks = report?.summary?.checks || {};
  const totalModules = Number(modules.total || 0);
  const passed = Number(modules.passed || 0);
  const errors = Number(checks.errors || 0);
  const warnings = Number(checks.warnings || 0);

  if (totalModules === 0) return { score: 0, grade: 'F', errors, warnings, total: totalModules, passed };
  const base = Math.round((passed / totalModules) * 100);
  const penalty = Math.min(50, errors * 3);
  const score = Math.max(0, base - penalty);

  let grade;
  if (score >= 90) grade = 'A';
  else if (score >= 75) grade = 'B';
  else if (score >= 60) grade = 'C';
  else if (score >= 40) grade = 'D';
  else grade = 'F';

  return { score, grade, errors, warnings, total: totalModules, passed };
}

/**
 * The findings the comment lists, BLOCKING FIRST. Until 2026-10-15 this
 * walked `report.results` in module order and took the first ten failed
 * checks, so a blocking secret in the thirtieth module sat under ten style
 * warnings — or was cut off entirely. Now: the registry's ranked
 * `report.findings` (duplicates folded), or the same ranking rebuilt from
 * `results` for an older report.
 */
function rankedFindings(report) {
  if (Array.isArray(report?.findings) && report.findings.length > 0) return report.findings;
  // Older reports: a check's message may live under `details.message`.
  const results = (report?.results || []).map((r) => ({
    ...r,
    checks: (r.checks || []).map((c) => (c && !c.message && c.details && c.details.message ? { ...c, message: c.details.message } : c)),
  }));
  return normalizeFindings(results);
}

function isListable(f) {
  return Boolean(f) && !f.duplicateOf && !isStyleNit(f) && (f.severity === 'error' || f.severity === 'warning');
}
function topFindings(report, limit = MAX_LISTED_FINDINGS) { return topOf(rankedFindings(report), limit); }

/** The listable findings of an explicit list, capped by the shared budget. */
function topOf(list, limit = MAX_LISTED_FINDINGS) {
  const findings = [];
  for (const f of applyCommentBudget(list, { limit, newOnly: false, preserveOrder: true }).listed) {
    findings.push({
      module: f.module, severity: f.severity, blocking: f.blocking === true,
      message: f.message || f.rule || f.id, file: f.file || null, line: f.line || null,
      verdictSource: f.verdictSource || 'deterministic',
    });
  }
  return findings;
}
function countListable(report) { return applyCommentBudget(rankedFindings(report), { newOnly: false }).totalActionable; }

/** One finding, one line — shape and word carry the severity, never a hue. */
function renderFindingLine(f) {
  const mark = findingMark(f);
  const where = f.file ? ` · \`${f.file}${f.line ? `:${f.line}` : ''}\`` : '';
  return `- ${mark.glyph} **${mark.label}** \`${f.module}\`${modelJudgedTag(f)} — ${f.message}${where}\n  _${require('../src/core/rule-standing-report').precisionOf(f).label}_`;
}

function renderFindingsSection(findings, total) {
  if (!Array.isArray(findings) || findings.length === 0) return [];
  const listed = findings.length;
  const all = typeof total === 'number' && total > listed ? total : listed;
  const omitted = formatOmittedSummary(all - listed, listed);
  const inline = findings.slice(0, INLINE_FINDINGS);
  const lines = [`### What matters (${inline.length} of ${all}, blocking first)`, ''];
  for (const f of inline) lines.push(renderFindingLine(f));
  const folded = findings.slice(INLINE_FINDINGS);
  if (folded.length > 0) {
    lines.push('', `<details><summary>${folded.length} more${all > listed ? ` — ${all - listed} omitted` : ''}</summary>`, '');
    for (const f of folded) lines.push(renderFindingLine(f));
    lines.push('', '</details>');
    if (omitted) lines.push('', `_${omitted}_`);
  } else if (omitted) {
    lines.push(`- *${omitted}*`);
  }
  lines.push('');
  return lines;
}

/**
 * "Accepted risks" section — a recorded, expiring override (move 3,
 * docs/LAUNCH_BOARD.md) is never silent: a reviewer reading the PR must be
 * able to see every override that applied this run WITHOUT opening the raw
 * JSON report, with its reason/by/until, and whether it has expired (in
 * which case the finding is blocking again, not overridden).
 */
function renderOverridesSection(overrides) {
  if (!Array.isArray(overrides) || overrides.length === 0) return [];
  const lines = [`<details><summary>Accepted risks (${overrides.length})</summary>`, ''];
  for (const o of overrides) {
    const bits = [];
    if (o.by) bits.push(`by ${o.by}`);
    if (o.until) bits.push(o.expired ? `expired ${o.until} — now blocking` : `until ${o.until}`);
    const meta = bits.length > 0 ? ` (${bits.join(', ')})` : '';
    lines.push(`- \`${o.id}\`${meta} — ${o.reason || '_no reason on record_'}`);
  }
  lines.push('', '</details>', '');
  return lines;
}

/**
 * "Flaky tests" section (launch move 6) — a quarantined failure stops
 * blocking, so it must be visible in the PR without opening the raw report:
 * which test, how often it flipped, when the quarantine ends. A flaky test
 * that is NOT quarantined (expired, --no-quarantine, or the runner output
 * could not be fully accounted for) is listed too, marked as still blocking.
 */
function renderFlakySection(flaky, flake) {
  const list = Array.isArray(flaky) ? flaky : [];
  if (list.length === 0) return [];
  const quarantined = list.filter((f) => f.state === 'quarantined').length;
  const rate = flake && flake.measured && typeof flake.rate === 'number' ? ` · flake rate ${flake.rate}%` : '';
  const lines = [`<details><summary>Flaky tests (${list.length}, ${quarantined} quarantined${rate})</summary>`, ''];
  for (const f of list) {
    const flips = `flipped ${f.flips} of last ${f.runs} runs`;
    let status;
    if (f.state === 'quarantined') {
      status = `quarantined, warning only — ends ${f.expiresAt ? String(f.expiresAt).slice(0, 10) : 'soon'}, then it blocks again unless fixed`;
    } else if (f.state === 'expired') {
      status = `quarantine expired ${f.expiresAt ? String(f.expiresAt).slice(0, 10) : ''} — blocking`.replace(/\s+—/, ' —');
    } else if (f.state === 'off') {
      status = 'quarantine is off — blocking';
    } else {
      status = 'blocking (the run could not be fully accounted for)';
    }
    const where = f.file ? ` (\`${f.file}${f.line ? `:${f.line}` : ''}\`)` : '';
    lines.push(`- \`${f.name}\`${where} — ${flips}; ${status}`);
  }
  lines.push('', '</details>', '');
  return lines;
}

/**
 * What the GATE decided — the one thing the headline mark may say.
 *
 * Until 2026-10-16 the mark came from the grade alone, so a quick scan that
 * BLOCKED on three findings (a live key among them) but graded B was
 * headlined with the passed mark (move-7 review, reproduced by
 * tests/post-scan-summary-comment.test.js). The grade is a health score; the
 * gate is the verdict. Read from the JSON report the gate wrote:
 *   blocked     — `gatetest.gateStatus` BLOCKED, or any blocking finding
 *   partial     — a --budget cut left modules unrun (`gatetest.gateStatus`
 *                 PARTIAL, or the budget numbers on a report-only run)
 *   notChecked  — the budget ran out before any module started (NOT_CHECKED)
 *   reportOnly  — the run did not enforce (`summary.enforcing === false`)
 *
 * The order is gate-status.js's (`cutStatusOf`): a cut run is the cut even
 * when it was also report-only — the old order put reportOnly first, so a
 * report-only run the budget cut headlined "Not enforced · Grade A" (GT-F.15).
 *   cannotTell  — no gate status on the report, or nothing was checked
 *   passed      — `gatetest.gateStatus` PASSED with nothing blocking
 */
function gateOutcome(report) {
  const status = report?.gatetest?.gateStatus;
  const blockingCount = Number(report?.summary?.checks?.blockingErrors || 0)
    || (Array.isArray(report?.findings) ? report.findings.filter((f) => f && f.blocking === true && !f.duplicateOf).length : 0);
  if (status === 'BLOCKED' || blockingCount > 0) return 'blocked';
  // Move 4: a --budget cut is neither a pass nor a block — it has its own
  // verdict (src/core/gate-status.js), so the headline says what happened.
  // GT-F.15: ranked above report-only, by the same helper the console uses.
  const cut = cutStatusOf({ ...(report?.summary || {}), gateStatus: status });
  if (cut === 'PARTIAL') return 'partial';
  if (cut === 'NOT_CHECKED') return 'notChecked';
  if (report?.summary?.enforcing === false || status === 'REPORT_ONLY') return 'reportOnly';
  if (report?.summary?.nothingChecked === true) return 'cannotTell';
  if (status === 'PASSED') return 'passed';
  return 'cannotTell';
}

/**
 * Gate outcome (+ grade, on a pass) → shape and word. Design law: severity by
 * shape and word, never hue. A pass with a weak grade is advisory, never the
 * failed mark (that would be red on a passing gate); an unknown gate is
 * "cannot tell", never a pass. A report-only run is "Not checked" (GT-F.15):
 * it was scanned but never judged, and "Not enforced" beside a grade A read
 * as a pass nobody had to earn.
 */
function headlineState({ gate, grade }) {
  const good = grade === 'A' || grade === 'B';
  if (gate === 'blocked') return { mark: STATE_MARKS.failed, word: 'Blocked' };
  if (gate === 'reportOnly') return { mark: GATE_SHAPES.NOT_CHECKED, word: 'Not checked' };
  if (gate === 'partial') return { mark: GATE_SHAPES.PARTIAL, word: 'Partial' };
  if (gate === 'notChecked') return { mark: GATE_SHAPES.NOT_CHECKED, word: 'Not checked' };
  if (gate === 'passed') return { mark: good ? STATE_MARKS.passed : STATE_MARKS.advisory, word: 'Passed' };
  return { mark: STATE_MARKS.cannotTell, word: 'Cannot tell' };
}

/** The engine verdict each gate outcome stands for, so one helper decides grading. */
const GATE_STATUS_OF_OUTCOME = Object.freeze({
  partial: 'PARTIAL', notChecked: 'NOT_CHECKED', reportOnly: 'REPORT_ONLY', blocked: 'BLOCKED', passed: 'PASSED',
});

function renderBody({
  grade, runUrl, overrides, deferred, budgetLimited, rootCause,
  enforcing, reportOnlyUntil, wouldBlock, flaky, flake, gate, budgetSentence, standing,
}) {
  const budgetNote = budgetLimited ? ' · budget-limited' : '';
  // Move 15 (onboarding mode): a report-only(-until) run must never wear
  // the same mark as a real pass when a finding would have blocked under
  // enforcement — this isn't a pass, it's an unused grace period.
  // `enforcing === false` only when the JSON report says so explicitly
  // (older reports without the field default to enforcing, unaffected).
  const reportOnlyActive = enforcing === false;
  // No gate outcome supplied → "cannot tell", never a pass by default.
  const head = headlineState({
    gate: reportOnlyActive && gate !== 'partial' && gate !== 'notChecked' && gate !== 'blocked' ? 'reportOnly' : gate,
    grade: grade.grade,
  });
  // A cut or report-only run never wears a grade (GT-F.15) — the decision is
  // gate-status.js's, fed the outcome this headline was built from.
  const withheld = gradeWithheldReason({
    gateStatus: GATE_STATUS_OF_OUTCOME[gate],
    enforcing,
    budgetLimited,
  });
  const gradeNote = withheld ? '' : ` · Grade ${grade.grade} (${grade.score}/100)`;
  const modeNote = reportOnlyActive
    ? (reportOnlyUntil && reportOnlyUntil.active
        ? ` · report-only until ${reportOnlyUntil.date} (${reportOnlyUntil.daysLeft} day${reportOnlyUntil.daysLeft === 1 ? '' : 's'} left)`
        : ' · report-only')
    : '';
  const lines = [
    PR_COMMENT_MARKER,
    `## ${head.mark} GateTest — ${head.word}${gradeNote}${budgetNote}${modeNote}`,
    '',
    `**${grade.passed}/${grade.total}** modules passed  |  **${grade.errors}** error(s)  |  **${grade.warnings}** warning(s)`,
    '',
  ];
  // Move 4: a --budget cut says so in words under the headline (PARTIAL /
  // NOT_CHECKED only — budgetVerdictSentence is null for every other verdict).
  if (budgetSentence) lines.push(`> **${budgetSentence}**`, '');
  if (reportOnlyActive && wouldBlock) {
    lines.push(
      '> **This run did not enforce** — at least one finding below would ' +
      'have blocked the gate under normal enforcement. Nothing here failed the build.',
      '',
    );
  }

  // Blocking first, ABOVE everything collapsed: the one thing a reviewer is
  // here for sits at the top of the comment, not inside a <details>.
  lines.push(...attackChainCommentLines(rootCause), ...renderFindingsSection(grade.findings, grade.findingsTotal));

  // Move 4 (time-to-verdict contract) — every deferred module, whether
  // SUITE_DEFERRALS or a --budget cut, is named here with why (Forbidden
  // #16 — a scan that skipped work never gets to look exhaustive).
  if (Array.isArray(deferred) && deferred.length > 0) {
    lines.push('<details><summary>Deferred modules</summary>', '');
    for (const d of deferred) {
      lines.push(`- \`${d.module}\` — ${d.reason}. Runs in: ${d.runsIn}`);
    }
    lines.push('', '</details>', '');
  }

  lines.push(...renderOverridesSection(overrides));
  lines.push(...renderFlakySection(flaky, flake));
  lines.push(...renderStandingLines(standing));

  // Root cause on every red run (move 12): why this blocked, which commit
  // git blame resolves it to (or an honest "not checked"/"unknown"), and
  // the replay command — one renderer, shared with the hosted comment
  // (lib/pr-comment.js). Absent on a green run.
  lines.push(...renderRootCauseLines(rootCause));

  // No run URL (the host gave no run id) → no link, never a link to a
  // different host than the one the PR lives on.
  lines.push(runUrl ? `[Full run](${runUrl}) · [gatetest.io](https://gatetest.io)` : '[gatetest.io](https://gatetest.io)');
  return lines.join('\n');
}

async function githubRequest(fetchImpl, method, url, token, body) {
  const res = await fetchImpl(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': USER_AGENT,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = null; }
  return { status: res.status, data };
}

/** The event payload the host handed this job, or null when unreadable. */
function readEvent(env) {
  try {
    const eventPath = env.GITHUB_EVENT_PATH;
    if (!eventPath || !fs.existsSync(eventPath)) return null;
    return JSON.parse(fs.readFileSync(eventPath, 'utf-8'));
  } catch {
    return null;
  }
}

function readPrNumberFromEvent(env) {
  const event = readEvent(env);
  return (event && event.pull_request && event.pull_request.number) || null;
}

/**
 * Whether this repository is public, from the host's own event payload
 * (`repository.private`) — never from an input or an env flag a workflow could
 * set. Missing or not a boolean is "not checked", which is NOT public.
 */
function readVisibility(env) {
  const event = readEvent(env);
  return visibilityOf(event && event.repository);
}

/** The PR comment body for `report`, or null when there is nothing to say. */
function buildSummaryBody(report, { env, owner, repo }) {
  const grade = computeGrade(report);
  grade.findings = topFindings(report);
  grade.findingsTotal = countListable(report);
  const rootCause = (report.summary && report.summary.rootCause) || null;

  // Move 15 (onboarding mode): `enforcing === false` only when the report
  // says so explicitly — a report from before this field existed still
  // reads as enforcing, never as report-only by accident.
  const enforcing = report?.summary?.enforcing !== false;
  const reportOnlyUntil = report?.summary?.reportOnlyUntil || null;
  const wouldBlock = !enforcing
    && Array.isArray(report.findings)
    && report.findings.some((f) => wouldBlockFinding({ severity: f.severity, confidence: f.confidence, passed: false }));

  return renderBody({
    grade,
    runUrl: ciRunUrl(env) || repoWebUrl(env, `${owner}/${repo}`),
    overrides: Array.isArray(report.overrides) ? report.overrides : [],
    flaky: Array.isArray(report.flaky) ? report.flaky : [],
    flake: report?.summary?.flake || null,
    deferred: report?.summary?.deferred,
    budgetLimited: report?.summary?.budgetLimited === true,
    budgetSentence: budgetVerdictSentence({ ...(report.summary || {}), gateStatus: report?.gatetest?.gateStatus }),
    rootCause,
    enforcing,
    reportOnlyUntil,
    wouldBlock,
    standing: report?.summary?.standing || null,
    gate: gateOutcome(report),
  });
}

/**
 * Whether this run's findings are scoped to the change: the engine narrowed
 * the scan to the PR's files (`--pr`, the Action's `diff-only` default), or a
 * committed baseline grandfathered everything already there. The report says
 * so in `provenance.scope`; a run that did neither cannot say what is new.
 */
function findingsAreScoped(report) {
  const scope = (report && report.provenance && report.provenance.scope) || {};
  return scope.diffOnly === true || Boolean(scope.baseline && typeof scope.baseline.fingerprints === 'number');
}

/**
 * The free public-repo comment for `report` (GT-D.7): the findings this run
 * holds under the heading of what is new, or `quiet` when there are none.
 * Null when the run is not one it may speak for — a budget cut, a report-only
 * run, an unknown gate — because the full comment already says those in words
 * and none of them may read as a clean PR.
 *
 * @returns {{action: 'post'|'quiet', body: string}|null}
 */
function buildPublicSummary(report, { env, owner, repo }) {
  const gate = gateOutcome(report);
  if (gate !== 'blocked' && gate !== 'passed') return null;
  if (report?.summary?.enforcing === false) return null;
  // BLOCKED must be explained by a finding the comment can list. The runner
  // also sets BLOCKED when a module crashes or times out, and then there is no
  // finding behind it: that is a gate that did not run to the end, never "no
  // new findings", so it keeps the full comment (Doctrine #1).
  const ranked = rankedFindings(report);
  if (gate === 'blocked' && !reportable(ranked).some((f) => f.blocking === true)) return null;
  const scopeKnown = findingsAreScoped(report);
  // GT-F.93: one run carries both views. The owner's gate is the findings as
  // ranked; a public comment adds back what the repository's committed
  // softening hid (summary.trust.suppressed) and says so. A baseline is itself
  // softening, so a baseline-only scope places nothing.
  const scope = (report && report.provenance && report.provenance.scope) || {};
  const placement = scope.diffOnly === true ? 'diff' : (scopeKnown ? 'baseline' : 'none');
  const view = publicView(ranked, report?.summary?.trust, { placement });
  const note = view.note;
  const merged = view.findings.length === ranked.length
    ? view.findings
    : view.findings.slice().sort((a, b) => Number(b.blocking === true) - Number(a.blocking === true));
  const listable = reportable(merged);
  const plan = planPublicComment({ findings: listable, scopeKnown });
  // The green "no new findings" line is for a gate that PASSED, nothing else.
  if (plan.action === 'quiet') {
    if (gate !== 'passed') return null;
    return note.loud
      ? { action: 'post', body: softenedCleanBody({ note, marker: PR_COMMENT_MARKER }) }
      : { action: 'quiet', body: cleanBody(PR_COMMENT_MARKER) };
  }
  const lines = [PR_COMMENT_MARKER, publicHeadline({ count: plan.totalFindings, scopeKnown, blocking: gate === 'blocked' }), ''];
  if (!scopeKnown) lines.push(`> ${UNSCOPED_NOTE}`, '');
  lines.push(...attackChainCommentLines(report?.summary?.rootCause), ...renderFindingsSection(topOf(plan.findings, plan.cap), plan.totalFindings));
  lines.push(...renderRootCauseLines(report?.summary?.rootCause));
  const runUrl = ciRunUrl(env) || repoWebUrl(env, `${owner}/${repo}`);
  if (runUrl) lines.push(`[Full run](${runUrl})`);
  lines.push(...softeningLines(note));
  lines.push(...publicFooterLines());
  return { action: 'post', body: lines.join('\n') };
}

/**
 * `gatetest comment-summary`. Always resolves 0 — a comment poster never
 * fails the gate — and returns why it did or did not post, for tests.
 * @param {string[]} [_argv]
 * @param {{ env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch, cwd?: string }} [deps]
 */
async function main(_argv = [], deps = {}) {
  const env = deps.env || process.env;
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const skip = (reason) => { log(reason); return { code: 0, posted: false, reason }; };

  const eventName = env.GITHUB_EVENT_NAME || '';
  if (eventName !== 'pull_request' && eventName !== 'pull_request_target') {
    return skip(`event is "${eventName}" — summary comment only posts on pull_request. Skipping.`);
  }
  const token = env.GITHUB_TOKEN;
  if (!token) return skip('GITHUB_TOKEN not present. Skipping.');
  const repoSlug = env.GITHUB_REPOSITORY || '';
  const [owner, repo] = repoSlug.split('/');
  if (!owner || !repo) return skip(`GITHUB_REPOSITORY missing/malformed: "${repoSlug}". Skipping.`);
  const api = gitHostApiBase(env);
  if (!api) return skip(API_HOST_UNKNOWN);
  const prNumber = readPrNumberFromEvent(env);
  if (!prNumber) return skip('Could not determine PR number from GITHUB_EVENT_PATH. Skipping.');

  const workspace = env.GITHUB_WORKSPACE || deps.cwd || process.cwd();
  const report = readReport(workspace);
  if (!report) return skip('No JSON report found — skipping summary comment.');

  // Free on public repositories (D-AL): only what is new, nothing on a clean
  // PR. Visibility comes from the host's event payload; private or unknown
  // keeps the full comment exactly as before.
  const host = commentHost(env);
  // D-AL is about the GitHub App and the Action on GitHub: a Gluecron-hosted
  // job keeps today's comment whatever its event file says.
  const visibility = host === 'github' ? readVisibility(env) : VISIBILITY.NOT_CHECKED;
  const publicPlan = visibility === VISIBILITY.PUBLIC ? buildPublicSummary(report, { env, owner, repo }) : null;
  // opt-out-switch: suppresses clean-PR comments on private repos; public PRs are silent on clean by default
  const silentClean = Boolean(publicPlan) || (env.GATETEST_SILENT_WHEN_CLEAN === '1' && gateOutcome(report) === 'passed');
  const actionDecision = decideCommentAction({
    actionableCount: publicPlan ? (publicPlan.action === 'post' ? 1 : 0) : countListable(report),
    forcePost: !silentClean,
  });
  const body = publicPlan
    ? publicPlan.body
    : (!actionDecision.createIfMissing ? cleanBody(PR_COMMENT_MARKER) : buildSummaryBody(report, { env, owner, repo }));
  // Gluecron's comment routes hang off its server URL (lib/pr-comment.js
  // gluecronCommentPort spells the /api/v2 and /api/v3 paths); GitHub's off
  // the API base GITHUB_API_URL names.
  const base = host === 'gluecron' ? gitHostServerUrl(env) : api;
  let result;
  try {
    result = await postSummary({
      owner, repo, prNumber, body, host,
      createIfMissing: actionDecision.createIfMissing,
      request: (method, apiPath, payload) => githubRequest(fetchImpl, method, `${base}${apiPath}`, token, payload),
    });
  } catch (err) {
    return skip(`unexpected error (non-fatal): ${err && err.message ? err.message : err}`);
  }
  // Non-fatal by contract (the gate's exit code enforces), but never silent:
  // a failed write is a workflow warning on the run page, not a log line.
  const described = describeUpsert(result);
  log(`summary comment: ${described}`);
  if (!result.ok) console.log(`::warning title=GateTest summary comment::${described}`);
  return { code: 0, posted: result.ok === true && result.action !== 'skipped', reason: described };
}

/**
 * Which comment port the host this job runs on needs: `gluecron` when
 * GITHUB_SERVER_URL is Gluecron (the one definition of that host name,
 * src/core/ci-run-url.js runHostLabel), else `github` — github.com and
 * Enterprise Server share one shape.
 * @param {NodeJS.ProcessEnv} env
 * @returns {'github'|'gluecron'}
 */
function commentHost(env) {
  const server = gitHostServerUrl(env);
  return server && runHostLabel(server) === 'Gluecron' ? 'gluecron' : 'github';
}

/**
 * Find-and-update the ONE GateTest comment on this PR (lib/pr-comment.js),
 * through the port of the host the job runs on: GitHub's issue-comment
 * routes, or Gluecron's (it numbers PRs and issues separately, so a PR
 * comment is created on /api/v2's PR route and listed / edited on /api/v3).
 * `request(method, path, body)` resolves `{status, data}`; injected so the
 * paging and the update/create decisions are tested without the network.
 * `createIfMissing: false` updates our comment when one exists and writes
 * nothing otherwise (the free public-repo comment on a clean PR).
 * @param {{ owner: string, repo: string, prNumber: number, body: string,
 *   request: Function, host?: 'github'|'gluecron', createIfMissing?: boolean }} p
 */
function postSummary({ owner, repo, prNumber, body, request, host = 'github', createIfMissing = true }) {
  const makePort = host === 'gluecron' ? gluecronCommentPort : githubCommentPort;
  return upsertPrComment({ port: makePort({ request, owner, repo, prNumber }), body, source: 'action', createIfMissing });
}

/**
 * `gatetest grade [--report <path>]` — prints "<grade> <score>" on stdout for
 * the latest JSON report, or nothing when there is no readable report, or the
 * run was report-only or cut by --budget (GT-F.15; the
 * reason goes to stderr). The action's grade step reads that one line; an
 * empty line means "no grade", which never fails the threshold gate.
 * @param {string[]} [argv]
 * @param {{ cwd?: string, stdout?: { write(s: string): unknown }, stderr?: { write(s: string): unknown } }} [deps]
 */
function gradeMain(argv = [], deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const at = argv.indexOf('--report');
  const reportPath = path.resolve(deps.cwd || process.cwd(),
    at >= 0 && argv[at + 1] ? argv[at + 1] : path.join('.gatetest', 'reports', 'gatetest-report-latest.json'));
  if (!fs.existsSync(reportPath)) {
    stderr.write(`[gatetest grade] not checked: no JSON report at ${reportPath} — no grade computed\n`);
    return 0;
  }
  let report;
  try {
    report = JSON.parse(fs.readFileSync(reportPath, 'utf-8'));
  } catch (err) {
    stderr.write(`[gatetest grade] not checked: ${reportPath} is not readable JSON (${err.message}) — no grade computed\n`);
    return 0;
  }
  // A cut or report-only run has no grade (GT-F.15): print nothing, say why.
  const withheld = gradeWithheldReason({ ...(report?.summary || {}), gateStatus: report?.gatetest?.gateStatus });
  if (withheld) {
    // The parenthesised token is the contract action.yml's grade step greps:
    // "report-only" or "budget-cut" (it becomes the grade-withheld step output).
    stderr.write(`[gatetest grade] not checked (${withheld === 'REPORT_ONLY' ? 'report-only' : 'budget-cut'}): the run was ${withheld === 'REPORT_ONLY' ? 'report-only (the gate was not applied)' : 'cut short by --budget'} — no grade computed\n`);
    return 0;
  }
  const g = computeGrade(report);
  stdout.write(`${g.grade} ${g.score}\n`);
  return 0;
}

// Run only when invoked directly (`node scripts/post-scan-summary-comment.js`
// still works for workflows pinned to an older action). Requiring this file —
// the CLI's `gatetest grade` / `comment-summary`, the tests — must not post a
// comment or print a log line (the log line became the `grade` output —
// 2026-09-14 dogfood run).
if (require.main === module) {
  main().then(() => process.exit(0), (err) => {
    log('crashed (non-fatal):', err && err.message ? err.message : err);
    process.exit(0);
  });
}

module.exports = {
  computeGrade, gateOutcome, rankedFindings, isListable, topFindings, countListable, renderBody, renderFindingsSection,
  renderOverridesSection, renderFlakySection, postSummary, commentHost,
  buildSummaryBody, buildPublicSummary, findingsAreScoped, readVisibility, main, gradeMain,
};

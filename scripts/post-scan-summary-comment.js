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
 * Idempotent: looks for an existing comment carrying the
 * HTML marker below and PATCHes it instead of posting a new one on
 * every re-run — a PR that gets re-scanned 10 times should have ONE
 * updated comment, not 10.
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
 * Required env (Actions context):
 *   GITHUB_TOKEN       — token with pull-requests: write
 *   GITHUB_REPOSITORY  — owner/repo
 *   GITHUB_EVENT_NAME  — must be `pull_request` or `pull_request_target`
 *   GITHUB_EVENT_PATH  — event payload JSON (for the PR number)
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
const { budgetVerdictSentence, GATE_SHAPES } = require('../src/core/gate-status');

const GITHUB_API = 'https://api.github.com';
const USER_AGENT = 'GateTest-Scan-Summary/1.0';
const COMMENT_MARKER = '<!-- gatetest-scan-summary -->';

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

function topFindings(report, limit = 10) {
  const findings = [];
  for (const mod of report?.results || []) {
    const checks = mod.checks || [];
    for (const c of checks) {
      if (c.severity !== 'error' && c.severity !== 'warning') continue;
      if (c.passed) continue;
      findings.push({
        module: mod.module || mod.name,
        severity: c.severity,
        message: (c.details && c.details.message) || c.name,
        // The Fifty, move 14: a model-judged finding is labelled on the PR
        // comment so a reviewer doesn't weigh an AI opinion the same as a
        // deterministic rule firing.
        verdictSource: c.verdictSource || 'deterministic',
      });
      if (findings.length >= limit) return findings;
    }
  }
  return findings;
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

function renderBody({
  grade, runUrl, overrides, deferred, budgetLimited, rootCause,
  enforcing, reportOnlyUntil, wouldBlock, flaky, flake, gateStatus, budgetSentence,
}) {
  const gradeEmoji = { A: '🟢', B: '🟢', C: '🟡', D: '🟠', F: '🔴' }[grade.grade] || '⚪';
  const budgetNote = budgetLimited ? ' ⏱️ budget-limited' : '';
  // Move 15 (onboarding mode): a report-only(-until) run must never wear
  // the same green tick as a real pass when a finding would have blocked
  // under enforcement — this isn't a pass, it's an unused grace period.
  // `enforcing === false` only when the JSON report says so explicitly
  // (older reports without the field default to enforcing, unaffected).
  const reportOnlyActive = enforcing === false;
  // Move 4 gap (2026-10-15): a --budget cut (PARTIAL / NOT_CHECKED) never
  // wears the grade's green dot — its shape says not checked.
  const budgetShape = GATE_SHAPES[gateStatus] || null;
  const badge = budgetShape || ((reportOnlyActive && wouldBlock) ? '🕓' : gradeEmoji);
  const modeNote = reportOnlyActive
    ? (reportOnlyUntil && reportOnlyUntil.active
        ? ` 🕓 report-only until ${reportOnlyUntil.date} (${reportOnlyUntil.daysLeft} day${reportOnlyUntil.daysLeft === 1 ? '' : 's'} left)`
        : ' 🕓 report-only')
    : '';
  const lines = [
    COMMENT_MARKER,
    `## ${badge} GateTest — Grade ${grade.grade} (${grade.score}/100)${budgetNote}${modeNote}`,
    '',
    `**${grade.passed}/${grade.total}** modules passed  |  **${grade.errors}** error(s)  |  **${grade.warnings}** warning(s)`,
    '',
  ];
  if (budgetShape && budgetSentence) lines.push(`> **${budgetSentence}**`, '');
  if (reportOnlyActive && wouldBlock) {
    lines.push(
      '> ⚠️ **This run did not enforce** — at least one finding above would ' +
      'have blocked the gate under normal enforcement. Nothing here failed the build.',
      '',
    );
  }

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

  if (grade.findings && grade.findings.length > 0) {
    lines.push('<details><summary>Top findings</summary>', '');
    for (const f of grade.findings) {
      const modelTag = f.verdictSource === 'model' ? ' _(model-judged)_' : '';
      lines.push(`- **[${f.severity}]** \`${f.module}\`${modelTag} — ${f.message}`);
    }
    lines.push('', '</details>', '');
  }

  lines.push(...renderOverridesSection(overrides));
  lines.push(...renderFlakySection(flaky, flake));

  // Root cause on every red run (move 12): why this blocked, which commit
  // git blame resolves it to (or an honest "not checked"/"unknown"), and
  // the exact command to reproduce it locally. Absent on a green run.
  if (rootCause && rootCause.why) {
    const sinceText = rootCause.since && rootCause.since.sha
      ? `${String(rootCause.since.sha).slice(0, 8)} ${rootCause.since.subject || ''}`.trim()
      : (rootCause.since && rootCause.since.subject) || 'unknown';
    lines.push('<details><summary>Root cause</summary>', '');
    lines.push(`- **why:** ${rootCause.why}`);
    lines.push(`- **since:** ${sinceText}`);
    lines.push(`- **replay:** \`${rootCause.replay}\``);
    lines.push('', '</details>', '');
  }

  lines.push(`[Full run](${runUrl}) · [gatetest.io](https://gatetest.io)`);
  return lines.join('\n');
}

async function githubRequest(method, url, token, body) {
  const res = await fetch(url, {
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

function readPrNumberFromEvent() {
  try {
    const eventPath = process.env.GITHUB_EVENT_PATH;
    if (!eventPath || !fs.existsSync(eventPath)) return null;
    const event = JSON.parse(fs.readFileSync(eventPath, 'utf-8'));
    return (event && event.pull_request && event.pull_request.number) || null;
  } catch {
    return null;
  }
}

async function main() {
  const eventName = process.env.GITHUB_EVENT_NAME || '';
  if (eventName !== 'pull_request' && eventName !== 'pull_request_target') {
    log(`event is "${eventName}" — summary comment only posts on pull_request. Skipping.`);
    return 0;
  }

  const token = process.env.GITHUB_TOKEN;
  if (!token) { log('GITHUB_TOKEN not present. Skipping.'); return 0; }

  const repoSlug = process.env.GITHUB_REPOSITORY || '';
  const [owner, repo] = repoSlug.split('/');
  if (!owner || !repo) { log(`GITHUB_REPOSITORY missing/malformed: "${repoSlug}". Skipping.`); return 0; }

  const prNumber = readPrNumberFromEvent();
  if (!prNumber) { log('Could not determine PR number from GITHUB_EVENT_PATH. Skipping.'); return 0; }

  const workspace = process.env.GITHUB_WORKSPACE || process.cwd();
  const report = readReport(workspace);
  if (!report) { log('No JSON report found — skipping summary comment.'); return 0; }

  const grade = computeGrade(report);
  grade.findings = topFindings(report);
  const rootCause = (report.summary && report.summary.rootCause) || null;

  // Move 15 (onboarding mode): `enforcing === false` only when the report
  // says so explicitly — a report from before this field existed still
  // reads as enforcing, never as report-only by accident.
  const enforcing = report?.summary?.enforcing !== false;
  const reportOnlyUntil = report?.summary?.reportOnlyUntil || null;
  const wouldBlock = !enforcing
    && Array.isArray(report.findings)
    && report.findings.some((f) => wouldBlockFinding({ severity: f.severity, confidence: f.confidence, passed: false }));

  const runUrl = process.env.GITHUB_SERVER_URL && process.env.GITHUB_RUN_ID
    ? `${process.env.GITHUB_SERVER_URL}/${owner}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}`
    : `https://github.com/${owner}/${repo}`;

  const body = renderBody({
    grade,
    runUrl,
    overrides: Array.isArray(report.overrides) ? report.overrides : [],
    flaky: Array.isArray(report.flaky) ? report.flaky : [],
    flake: report?.summary?.flake || null,
    deferred: report?.summary?.deferred,
    budgetLimited: report?.summary?.budgetLimited === true,
    gateStatus: report?.gatetest?.gateStatus || null,
    budgetSentence: budgetVerdictSentence({ ...(report.summary || {}), gateStatus: report?.gatetest?.gateStatus }),
    rootCause,
    enforcing,
    reportOnlyUntil,
    wouldBlock,
  });

  try {
    const list = await githubRequest(
      'GET',
      `${GITHUB_API}/repos/${owner}/${repo}/issues/${prNumber}/comments?per_page=100`,
      token,
    );
    const existing = Array.isArray(list.data)
      ? list.data.find((c) => typeof c.body === 'string' && c.body.includes(COMMENT_MARKER))
      : null;

    if (existing) {
      const r = await githubRequest(
        'PATCH',
        `${GITHUB_API}/repos/${owner}/${repo}/issues/comments/${existing.id}`,
        token,
        { body },
      );
      log(`updated existing summary comment #${existing.id} (status ${r.status})`);
    } else {
      const r = await githubRequest(
        'POST',
        `${GITHUB_API}/repos/${owner}/${repo}/issues/${prNumber}/comments`,
        token,
        { body },
      );
      log(`posted new summary comment (status ${r.status})`);
    }
  } catch (err) {
    log('unexpected error (non-fatal):', err && err.message ? err.message : err);
  }
  return 0;
}

// Run only when invoked directly. action.yml's grade step requires this file
// for computeGrade; an import must not post a comment or print a log line
// (the log line became the `grade` output — 2026-09-14 dogfood run).
if (require.main === module) {
  main().catch((err) => {
    log('crashed (non-fatal):', err && err.message ? err.message : err);
    process.exit(0);
  });
}

module.exports = { computeGrade, topFindings, renderBody, renderOverridesSection, renderFlakySection };

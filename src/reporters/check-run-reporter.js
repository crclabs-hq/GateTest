'use strict';
/**
 * Check-run reporter: the gate's findings as a GitHub check run with line
 * annotations (Checks API). Entry point `gatetest check-run` (action.yml).
 *
 * Findings come from the JSON report's ranked list (the one finding model,
 * src/core/finding-registry.js, handed in by the caller), the verdict from
 * gateOutcome() in scripts/post-scan-summary-comment.js, so the check run, the
 * PR comment and the exit code cannot disagree (Doctrine 4).
 *
 * Contract: at most 50 annotations per request (the API limit), the first
 * batch rides the POST, the rest are PATCHed. A run that skipped modules or
 * files says "Not checked" in the summary and never concludes `success`
 * (Doctrine 6). Never fatal: the gate's exit code is the enforcement.
 */
const fs = require('fs');
const path = require('path');
const { gitHostApiBase, API_HOST_UNKNOWN } = require('../core/git-host-api');
const { defaultReportPath } = require('../core/report-paths');
const { budgetVerdictSentence } = require('../core/gate-status');

const MAX_PER_REQUEST = 50;
/** We stop at ten requests' worth; the summary says how many were left out. */
const MAX_ANNOTATIONS = 500;
const CHECK_NAME = 'GateTest';
const MAX_TITLE = 255;
const MAX_MESSAGE = 60000;

const clip = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));

/** error (that blocks) → failure; a non-blocking error and a warning → warning; the rest → notice. */
function levelFor(finding) {
  if (finding.severity === 'error') return finding.blocking === false ? 'warning' : 'failure';
  if (finding.severity === 'warning') return 'warning';
  return 'notice';
}

/**
 * A finding's path as the repo-root-relative POSIX path the Checks API wants,
 * or null when it cannot honestly be placed (empty, or outside the checkout).
 * `prefix` is the working-directory relative to the repo root.
 */
function normalisePath(file, { workspace = '', prefix = '' } = {}) {
  if (typeof file !== 'string' || file.trim() === '') return null;
  let p = file.replace(/\\/g, '/');
  const ws = workspace.replace(/\\/g, '/').replace(/\/+$/, '');
  if (ws && p.startsWith(`${ws}/`)) p = p.slice(ws.length + 1);
  else if (p.startsWith('/') || /^[A-Za-z]:\//.test(p)) return null;
  p = p.replace(/^(\.\/)+/, '');
  const pre = prefix.replace(/\\/g, '/').replace(/^(\.\/)+|\/+$/g, '');
  if (pre && pre !== '.' && !p.startsWith(`${pre}/`)) p = `${pre}/${p}`;
  p = path.posix.normalize(p);
  return p === '.' || p === '..' || p.startsWith('../') ? null : p;
}

/** @returns {{annotations: object[], unlocated: number, truncated: number}} */
function buildAnnotations(findings, opts = {}) {
  const annotations = [];
  let unlocated = 0;
  let truncated = 0;
  for (const f of findings || []) {
    if (!f || f.duplicateOf || f.suppressed) continue;
    const file = normalisePath(f.file, opts);
    if (!file) { unlocated += 1; continue; }
    if (annotations.length >= MAX_ANNOTATIONS) { truncated += 1; continue; }
    const line = Math.max(1, parseInt(f.line, 10) || 1);
    annotations.push({
      path: file,
      start_line: line,
      end_line: line,
      annotation_level: levelFor(f),
      title: clip(`GateTest / ${f.module || 'finding'}`, MAX_TITLE),
      message: clip(f.message || f.rule || f.id || 'GateTest finding', MAX_MESSAGE),
    });
  }
  return { annotations, unlocated, truncated };
}

/** Consecutive slices of at most 50. Zero annotations is zero batches. */
function batch(list, size = MAX_PER_REQUEST) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** gateOutcome() key → check-run conclusion. Only a real, enforced pass is `success`. */
function conclusionFor(outcome) {
  if (outcome === 'blocked') return 'failure';
  return outcome === 'passed' ? 'success' : 'neutral';
}

const TITLES = {
  blocked: 'Gate blocked', passed: 'Gate passed', partial: 'Partial: not everything was checked',
  notChecked: 'Not checked', reportOnly: 'Not enforced (report-only)', cannotTell: 'Cannot tell',
};

/** The "Not checked" lines of a report: one per kind of gap, empty when nothing was skipped. */
function notCheckedLines(report) {
  const s = (report && report.summary) || {};
  const lines = [];
  const cut = budgetVerdictSentence({ ...s, gateStatus: report && report.gatetest && report.gatetest.gateStatus });
  if (cut) lines.push(cut);
  const deferred = Array.isArray(s.deferred) ? s.deferred : [];
  if (deferred.length > 0) {
    const names = deferred.map((d) => d && d.module).filter(Boolean);
    lines.push(`Not checked: ${deferred.length} module${deferred.length === 1 ? '' : 's'} skipped${names.length ? ` (${clip(names.join(', '), 300)})` : ''}.`);
  }
  const files = Array.isArray(s.notChecked) ? s.notChecked.length : 0;
  if (files > 0) lines.push(`Not checked: ${files} file${files === 1 ? '' : 's'} over the size limit.`);
  if (s.nothingChecked === true) lines.push('Not checked: no source files were found, so nothing was inspected.');
  if (s.enforcing === false) lines.push('Not checked: the run was report-only, so the gate was not applied.');
  return lines;
}

function buildSummary({ report, outcome, counts, unlocated, truncated }) {
  const c = (report && report.summary && report.summary.checks) || {};
  const lines = [
    `**${TITLES[outcome] || TITLES.cannotTell}.** ${Number(c.errors) || 0} error(s), ${Number(c.warnings) || 0} warning(s), ${Number(c.blockingErrors) || 0} blocking.`,
    `${counts} finding(s) annotated on the changed code.`,
  ];
  if (unlocated > 0) lines.push(`${unlocated} finding(s) have no file location and are not annotated; see the full report.`);
  if (truncated > 0) lines.push(`${truncated} further finding(s) were left out of the annotations (limit ${MAX_ANNOTATIONS}); see the full report.`);
  const gaps = notCheckedLines(report);
  if (gaps.length) lines.push('', ...gaps);
  return lines.join('\n');
}

/** The Checks API calls for one check run, in order: one POST, then a PATCH per remaining batch. */
function buildCalls({ report, findings, outcome, headSha, opts }) {
  const built = buildAnnotations(findings, opts);
  const batches = batch(built.annotations);
  const output = {
    title: TITLES[outcome] || TITLES.cannotTell,
    summary: buildSummary({ report, outcome, counts: built.annotations.length, unlocated: built.unlocated, truncated: built.truncated }),
  };
  const calls = [{
    method: 'POST',
    body: {
      name: CHECK_NAME, head_sha: headSha, status: 'completed', conclusion: conclusionFor(outcome),
      output: { ...output, annotations: batches[0] || [] },
    },
  }];
  for (const b of batches.slice(1)) calls.push({ method: 'PATCH', body: { output: { ...output, annotations: b } } });
  return { calls, built };
}

/** Run the calls through `request(method, apiPath, body) -> {status, data}`; stops at the first failure. */
async function publish({ calls, owner, repo, request }) {
  let id = null;
  for (const [i, call] of calls.entries()) {
    const apiPath = i === 0 ? `/repos/${owner}/${repo}/check-runs` : `/repos/${owner}/${repo}/check-runs/${id}`;
    const res = await request(call.method, apiPath, call.body);
    if (!res || res.status < 200 || res.status >= 300) {
      return { ok: false, calls: i + 1, reason: `${call.method} ${apiPath} returned HTTP ${res ? res.status : 'no response'}` };
    }
    if (i === 0) id = res.data && res.data.id;
    if (i === 0 && !id && calls.length > 1) return { ok: false, calls: 1, reason: 'the host returned no check-run id' };
  }
  return { ok: true, calls: calls.length, id };
}

function headShaFrom(env) {
  try {
    const ev = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
    if (ev && ev.pull_request && ev.pull_request.head && ev.pull_request.head.sha) return ev.pull_request.head.sha;
  } catch { /* error-ok: no readable event file, fall back to GITHUB_SHA */ }
  return env.GITHUB_SHA || '';
}

async function httpRequest(fetchImpl, method, url, token, body) {
  const res = await fetchImpl(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'gatetest-action' },
    body: JSON.stringify(body),
  });
  let data = null;
  try { data = JSON.parse(await res.text()); } catch { /* error-ok: a non-JSON body only loses the id */ }
  return { status: res.status, data };
}

/**
 * `gatetest check-run`. Always resolves code 0 and says why it did or did not
 * post. Needs `permissions: checks: write` on the job's token.
 */
async function main(argv = [], deps = {}) {
  const env = deps.env || process.env;
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const skip = (reason) => {
    console.log(`::warning title=GateTest check run::not posted: ${reason}`);
    return { code: 0, posted: false, reason };
  };
  const token = env.GITHUB_TOKEN;
  if (!token) return skip('GITHUB_TOKEN is not present.');
  const [owner, repo] = (env.GITHUB_REPOSITORY || '').split('/');
  if (!owner || !repo) return skip(`GITHUB_REPOSITORY is missing or malformed: "${env.GITHUB_REPOSITORY || ''}".`);
  const api = gitHostApiBase(env);
  if (!api) return skip(API_HOST_UNKNOWN);
  const headSha = headShaFrom(env);
  if (!headSha) return skip('no commit SHA (GITHUB_SHA and the event payload are both empty).');
  // --working-directory <dir>: where the scan ran, relative to the repo root (action.yml passes its input).
  const wdAt = argv.indexOf('--working-directory');
  const workdir = wdAt >= 0 && argv[wdAt + 1] ? argv[wdAt + 1] : '';
  const workspace = env.GITHUB_WORKSPACE || deps.cwd || process.cwd();
  // Computed path: src/ must not statically import scripts/ (the engine loads without them).
  const summaryScript = require(path.join(__dirname, '..', '..', 'scripts', 'post-scan-summary-comment.js'));
  const reportPath = path.join(workspace, workdir, defaultReportPath('latestJson'));
  let report;
  try { report = JSON.parse(fs.readFileSync(reportPath, 'utf8')); } catch { return skip(`no readable JSON report at ${reportPath}.`); }
  const prefix = workdir ? path.relative(workspace, path.resolve(workspace, workdir)) : '';
  const { calls, built } = buildCalls({
    report, findings: summaryScript.rankedFindings(report).filter(summaryScript.isListable),
    outcome: summaryScript.gateOutcome(report), headSha, opts: { workspace, prefix },
  });
  let result;
  try {
    result = await publish({ calls, owner, repo, request: (m, p, b) => httpRequest(fetchImpl, m, `${api}${p}`, token, b) });
  } catch (err) {
    return skip(`unexpected error: ${err && err.message ? err.message : err}`);
  }
  if (!result.ok) return skip(`${result.reason}. The job needs permissions: checks: write.`);
  console.log(`[gatetest check-run] posted check run ${result.id} with ${built.annotations.length} annotation(s) in ${result.calls} request(s)`);
  return { code: 0, posted: true, reason: 'posted', calls: result.calls };
}

module.exports = {
  MAX_PER_REQUEST, MAX_ANNOTATIONS, CHECK_NAME, levelFor, normalisePath, buildAnnotations, batch,
  conclusionFor, notCheckedLines, buildSummary, buildCalls, publish, main,
};

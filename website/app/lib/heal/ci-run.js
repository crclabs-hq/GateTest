'use strict';
/**
 * Gluecron workflow-run answers, normalised at the boundary — the ONE
 * reader of the runs listing and the run-logs answer for the medic
 * (KI #119 rung a part 2: case ci:main-red + the fixer rung).
 *
 * Why a normaliser: the REST listing documented by
 * scripts/deploy/gluecron-ci-verdict.js is snake_case (`workflow_runs`,
 * `head_sha`, `run_number`) while the MCP mirror of the same endpoint is
 * camelCase (`runs`, `commitSha`, `runNumber`, `ref`). Reading either
 * spelling HERE, once, is what lets the probe and the fixer stay
 * shape-blind — and a body that is neither (an HTML error page, a ZIP) is
 * `null` / `ok: false`, never an empty pass (Doctrine #1).
 *
 * Verdict rules (classifyRun):
 *   conclusion `failure` → fail (the code was judged and failed)
 *   conclusion `success` → pass
 *   anything else (cancelled, skipped, timeout, runner_restarted, a run
 *   that is not finished) → not_checked: the run did not judge the code.
 * scripts/deploy/gluecron-ci-verdict.js keeps its own per-commit verdict
 * for the deploy pipeline, which the medic never touches; the sets below
 * are the medic's own reading of the same wire.
 *
 * Pure: objects in, objects out. Never throws on a bad shape.
 */

/** A run in one of these states has not finished; it cannot be "the latest completed run". */
const UNFINISHED_STATUSES = Object.freeze(['queued', 'running', 'in_progress', 'waiting', 'pending']);

function str(v) {
  return typeof v === 'string' ? v : v === null || v === undefined ? null : String(v);
}

function branchOf(raw) {
  const b = str(raw.head_branch) || str(raw.headBranch) || str(raw.branch) || str(raw.ref);
  if (!b) return null;
  return b.startsWith('refs/heads/') ? b.slice('refs/heads/'.length) : b;
}

/** One run, both spellings. */
function normaliseRun(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const runNumber = Number(raw.run_number ?? raw.runNumber);
  return {
    id: str(raw.id),
    runNumber: Number.isInteger(runNumber) ? runNumber : null,
    sha: str(raw.head_sha) || str(raw.commitSha) || str(raw.sha),
    branch: branchOf(raw),
    status: str(raw.status),
    conclusion: str(raw.conclusion),
    event: str(raw.event),
    startedAt: str(raw.run_started_at) || str(raw.startedAt) || str(raw.started_at) || str(raw.created_at) || str(raw.queuedAt),
    finishedAt: str(raw.finishedAt) || str(raw.finished_at) || str(raw.updated_at),
    htmlUrl: str(raw.html_url) || str(raw.htmlUrl),
  };
}

/** The run list of a listing answer, or null when the body is not a listing. */
function runsFromAnswer(data) {
  if (!data || typeof data !== 'object') return null;
  const list = Array.isArray(data.workflow_runs) ? data.workflow_runs : Array.isArray(data.runs) ? data.runs : null;
  if (!list) return null;
  return list.map(normaliseRun).filter(Boolean);
}

/**
 * The first run (the listing is newest-first within a workflow) on
 * `branch` whose status is no longer unfinished. A run with no branch
 * field never matches: "could not tell which branch" is not "main".
 */
function latestCompletedRun(runs, { branch }) {
  const list = Array.isArray(runs) ? runs : [];
  const onBranch = list.filter((r) => r && r.branch === branch);
  const run = onBranch.find((r) => r.id && r.status && !UNFINISHED_STATUSES.includes(r.status)) || null;
  if (run) return { run, reason: null };
  return {
    run: null,
    reason: `no completed run of the merge gate on ${branch} among the ${list.length} listed (${onBranch.length} on the branch)`,
  };
}

/** Three-state reading of one completed run. */
function classifyRun(run) {
  const conclusion = run && typeof run.conclusion === 'string' ? run.conclusion : '';
  if (conclusion === 'failure') return { status: 'fail', reason: 'concluded failure' };
  if (conclusion === 'success') return { status: 'pass', reason: 'concluded success' };
  const ended = conclusion || (run && run.status) || 'unknown';
  return { status: 'not_checked', reason: `ended ${ended} — the run did not judge the code` };
}

function stepFailed(step) {
  const conclusion = str(step.conclusion) || str(step.status) || '';
  const exitCode = Number(step.exitCode ?? step.exit_code);
  return conclusion === 'failure' || (Number.isInteger(exitCode) && exitCode !== 0);
}

/**
 * The live Merjax shape: no `jobs`, flat `failedSteps` / `testFailures` /
 * `tail` (also snake_case). Anything with none of them is not a logs answer.
 */
function liveLogsFromAnswer(data) {
  const list = (v) => (Array.isArray(v) ? v.map(str).filter(Boolean) : null);
  const failedSteps = list(data.failedSteps) || list(data.failed_steps);
  const testFailures = list(data.testFailures) || list(data.test_failures);
  const tail = list(data.tail);
  if (!failedSteps && !testFailures && !tail) {
    return { ok: false, reason: 'run logs answer carries no jobs array and no failedSteps/testFailures/tail (not a logs shape)' };
  }
  const log = [...(testFailures || []), ...(tail || [])].join('\n');
  const n = Number(data.runNumber ?? data.run_number);
  return {
    ok: true,
    runNumber: Number.isInteger(n) ? n : null,
    workflow: str(data.workflow) || null,
    failedSteps: failedSteps || [],
    failedJobs: [],
    log,
  };
}

/**
 * The run-logs answer: failed steps, the failed jobs with their step names
 * and log text. A body without a `jobs` array (a ZIP, an error page) is
 * `ok: false` with the reason.
 */
function logsFromAnswer(data) {
  if (!data || typeof data !== 'object') return { ok: false, reason: 'run logs answer is not an object' };
  if (!Array.isArray(data.jobs)) return liveLogsFromAnswer(data);
  const failedSteps = (Array.isArray(data.failedSteps) ? data.failedSteps : Array.isArray(data.failed_steps) ? data.failed_steps : [])
    .map(str).filter(Boolean);
  const jobs = data.jobs.map((job) => {
    const steps = Array.isArray(job.steps) ? job.steps : [];
    const failedStepNames = steps.filter(stepFailed).map((s) => str(s.name)).filter(Boolean);
    const jobConclusion = str(job.conclusion) || str(job.status) || '';
    return {
      name: str(job.name) || '?',
      failed: jobConclusion === 'failure' || failedStepNames.length > 0,
      failedStepNames,
      logs: typeof job.logs === 'string' ? job.logs : typeof job.log === 'string' ? job.log : '',
    };
  });
  const failedJobs = jobs.filter((j) => j.failed);
  // The failed jobs' logs, in order; when the answer marks none failed (an
  // older shape), every job's log so a diagnosis still has something.
  const log = (failedJobs.length > 0 ? failedJobs : jobs).map((j) => j.logs).filter(Boolean).join('\n');
  if (failedSteps.length === 0) {
    for (const j of failedJobs) for (const s of j.failedStepNames) failedSteps.push(`${j.name} / ${s}`);
  }
  return {
    ok: true,
    runNumber: Number.isInteger(Number(data.runNumber ?? data.run_number)) ? Number(data.runNumber ?? data.run_number) : null,
    workflow: str(data.workflow) || null,
    failedSteps,
    failedJobs,
    log,
  };
}

module.exports = {
  UNFINISHED_STATUSES,
  normaliseRun,
  runsFromAnswer,
  latestCompletedRun,
  classifyRun,
  logsFromAnswer,
};

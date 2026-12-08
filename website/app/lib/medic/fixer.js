'use strict';
/**
 * The fixer rung — KI #119 phase 2 rung (a) part 2 (2026-10-24). The AI
 * CI fixer, folded under the medic's decision loop: it replaces nothing
 * that runs today (the GitHub-era scripts/ai-ci-fixer.js is a CLI step
 * for customer repositories), it is GateTest's own merge gate on main
 * being red that this rung treats.
 *
 * What it does, for the ONE run the ci:main-red probe named (lib/medic/
 * cases.js — the latest completed run of the merge gate on main, concluded
 * failure):
 *   1. budget gates, in order, each the action's `skipped` reason when it
 *      refuses (lib/medic/budget.js aiRungGate with the `fixer` control):
 *      the control (read BEFORE any ledger read), the Meter 3 platform
 *      ceiling, the medic's own daily cap — the SAME cap the surgeon
 *      spends against, one `medic:` ledger prefix
 *   2. record the run in heal_log (kind 'ci', source_id = run id —
 *      lib/heal/store.js, one table): idempotent, so the same red run on
 *      the next sweep is `skipped` "already treated" with its proposal URL
 *      or failure reason, and nothing is spent twice
 *   3. read the run's logs from Gluecron (fetchWorkflowRunLogs), keep the
 *      failed jobs' ANSI-stripped tail (lib/heal/ci-log.js,
 *      LOG_TAIL_MAX_CHARS), and try to read — reads only, zero spend — the
 *      first file the log names that the one path mapping accepts
 *      (lib/heal/repo-path.js, denylist included), for a source excerpt
 *   4. diagnose with the shared model path (lib/heal/diagnose.js
 *      diagnoseCiFailure, CHEAP_MODEL), spend booked under `medic:fixer`
 *      in the one ledger; write diagnosis / patch / confidence → `diagnosed`
 *   5. the FILE the diagnosis names goes through the same mapping; a
 *      refused path (unsafe, denylisted: .gluecron/, package manifests, the
 *      client that opens these PRs) or no file at all ends the row `failed`
 *      with the reason, the diagnosis staying on it for the page
 *   6. propose through lib/medic/propose.js: strict patch (no fuzz, edits
 *      only), branch `medic/fixer/<runNumber>-<slug>`, one-file commit,
 *      DRAFT pull request titled `medic(fixer): <summary>` → `proposed`
 *
 * What it never does: merge, approve, deploy, dispatch or re-run a
 * workflow, cancel a run, push to main. Pinned at source level by
 * tests/medic-fixer.test.js and the merge-call walk in
 * tests/medic-surgeon.test.js.
 *
 * Per-sweep cap: exactly one run (budget.FIXER_MAX_PER_SWEEP). There is
 * one latest completed run of the merge gate; an observed ci backlog in
 * heal_log (a store-stop left one behind) is never drained by this rung.
 *
 * Stop rules, copied from the surgeon through propose.js: a model call the
 * ledger refuses to book → the row is finished honestly, the action is
 * `failed` with `ledgerWriteFailed: true`; a heal_log write that throws →
 * the row is recorded failed (best effort), the action is `failed` with
 * `storeWriteFailed: true`. Either way a human is paged.
 *
 * Outcome contract (repair-registry.js): `done` + `settled` when the run
 * is now `proposed` — main stays red until that PR merges through the
 * gate, so the board keeps the red and nobody is paged THIS sweep; the next
 * sweep finds the run already treated, records `skipped`, and escalate
 * pages (once per 24 h) with the proposal URL, because a red main with a
 * draft PR waiting is a human's to review. `skipped` when a gate refused
 * before anything was read or spent; `failed` otherwise, with the row's
 * outcome in `detail.rows`.
 *
 * Follow-ups from the review of PR 6965 (comment 04c91058):
 *   H1  the log tail and the failed step names are passed through
 *       `redactSecrets` (src/modules/secrets.js, the scanner's own pattern
 *       table — one definition) BEFORE the model sees them, so a known
 *       credential shape can neither be echoed nor reach heal_log, the
 *       PR, the commit, the branch or the email; the model's own text is
 *       redacted again in lib/heal/diagnose.js.
 *   N4  `stepLabel` is the one helper behind the PR title, the commit
 *       message and the branch slug: job prefix off, ANSI and control
 *       characters out, redacted, one line, capped.
 *   H3  a row that failed `run logs not readable` cost nothing and may be
 *       a transient 404: it is re-treated on the next sweep (same row,
 *       `retreated: true` in the detail). Every other failure is final.
 *
 * Pure + DI: deps = { sql, env, now, fetch, gluecron, spendGuard? }.
 */

const healStore = require('../heal/store');
const { diagnoseCiFailure, sourceExcerpt } = require('../heal/diagnose');
const { repoPathFor } = require('../heal/repo-path');
const ciLog = require('../heal/ci-log');
const { logsFromAnswer } = require('../heal/ci-run');
const { checkServerSpend } = require('../server-spend-guard');
const budget = require('./budget');
const { CONTROL_FIXER } = require('./store');
// The secrets scanner's own redaction (one pattern table for the scanner
// and for everything the medic writes down) — the same relative require
// lib/trainers/hacker-news-monitor.js uses to reach the engine.
const { redactSecrets } = require('../../../../src/modules/secrets');
const {
  draftPrSentence, slugify,
  resolveHost, readSource, bookDiagnosis, proposeDraftPr, recordStoreFailure,
} = require('./propose');

const FIXER_BRANCH_PREFIX = 'medic/fixer/';
const DRAFT_PR_SENTENCE = draftPrSentence('fixer');

/** The failure-reason prefix of "nothing could be read, nothing was spent" — the ONE re-treatable failure (H3). */
const REASON_LOGS_UNREADABLE = 'run logs not readable';

/** The most of a step name the title, the commit message and the slug carry. */
const STEP_LABEL_MAX_CHARS = 60;

/**
 * The failed step as a label: `job / step` → `step`, ANSI and control
 * characters out, credentials redacted, whitespace collapsed to one line,
 * capped. The ONE helper behind the PR title, the commit message and the
 * branch slug (N4); empty → 'merge gate'.
 */
function stepLabel(raw) {
  const text = redactSecrets(ciLog.stripAnsi(String(raw || '')).replace(/^[^/]*\/\s*/, ''))
    .replace(/[\0-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return (text || 'merge gate').slice(0, STEP_LABEL_MAX_CHARS).trim();
}

/** The run the probe named, from the case evidence; null when the evidence carries none. */
function runFromEvidence(evidence) {
  const e = evidence && typeof evidence === 'object' ? evidence : {};
  if (typeof e.runId !== 'string' || !e.runId) return null;
  return {
    runId: e.runId,
    runNumber: Number.isInteger(e.runNumber) ? e.runNumber : null,
    sha: typeof e.sha === 'string' ? e.sha : null,
    workflow: typeof e.workflow === 'string' ? e.workflow : null,
    event: typeof e.event === 'string' ? e.event : null,
    startedAt: typeof e.startedAt === 'string' ? e.startedAt : null,
    finishedAt: typeof e.finishedAt === 'string' ? e.finishedAt : null,
    htmlUrl: typeof e.htmlUrl === 'string' ? e.htmlUrl : null,
  };
}

function summaryOf(run, failedSteps) {
  return `${stepLabel(failedSteps[0])} red on main (run ${run.runNumber ?? '?'})`;
}

function prBody({ run, failedSteps, diag, evidence, runId, repoPath, healLogId }) {
  return [
    '## Merge gate red on main — diagnosed by the GateTest medic',
    '',
    `- Run: #${run.runNumber ?? '?'} (id \`${run.runId}\`)${run.htmlUrl ? ` ${run.htmlUrl}` : ''}`,
    `- Commit: \`${run.sha || '?'}\``,
    `- Failed steps: ${failedSteps.length > 0 ? failedSteps.map((s) => `\`${s}\``).join(', ') : '(not reported)'}`,
    `- File: \`${repoPath}\``,
    `- Confidence: ${diag.confidence}`,
    `- Medic run: ${runId ?? 'n/a'} · heal_log row ${healLogId}`,
    '',
    '### Diagnosis',
    diag.diagnosis,
    '',
    '### Evidence',
    '```json',
    JSON.stringify(evidence ?? null, null, 2),
    '```',
    '',
    DRAFT_PR_SENTENCE,
  ].join('\n');
}

/** The failed jobs' log tail, or the reason there is none. Reads only. */
async function readRunLogs(host, repoCfg, run) {
  if (!host.ok) return { ok: false, reason: host.reason };
  if (typeof host.client.fetchWorkflowRunLogs !== 'function') return { ok: false, reason: 'git host client cannot read run logs' };
  let res;
  try {
    res = await host.client.fetchWorkflowRunLogs(repoCfg.owner, repoCfg.repo, run.runId, { tailLines: ciLog.LOG_TAIL_LINES_HINT });
  } catch (err) {
    return { ok: false, reason: `${REASON_LOGS_UNREADABLE}: request threw: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!res || res.status !== 200) return { ok: false, reason: `${REASON_LOGS_UNREADABLE}: HTTP ${res && res.status}` };
  const parsed = logsFromAnswer(res.data);
  if (!parsed.ok) return { ok: false, reason: `${REASON_LOGS_UNREADABLE}: ${parsed.reason}` };
  // Redacted BEFORE the model sees it (H1): a credential the runner did not
  // mask cannot be echoed into the diagnosis, and never reaches heal_log,
  // the PR body or the email through the failed step names either. The
  // WHOLE log is redacted and only then capped (review of PR 6967, note
  // 3): a credential straddling the cut would otherwise lose its prefix,
  // match nothing, and hand its tail to the model.
  const logTail = ciLog.tailOf(redactSecrets(ciLog.stripAnsi(parsed.log)));
  if (!logTail) return { ok: false, reason: `${REASON_LOGS_UNREADABLE}: the failed jobs carry no log text` };
  return { ok: true, failedSteps: parsed.failedSteps.map((step) => redactSecrets(step)), logTail, workflow: parsed.workflow };
}

/** The first log-named file the mapping accepts and the host can read (reads only). */
async function sourceFromLog(host, repoCfg, logTail) {
  const candidates = ciLog.fileCandidatesFromLog(logTail);
  for (const c of candidates) {
    const source = await readSource(host, repoCfg, { ok: true, path: c.path });
    if (source.ok) return { path: c.path, content: source.content, excerpt: sourceExcerpt(source.content, c.lineno) };
  }
  return null;
}

/** One red run, start to finish. Never throws on its own; a heal_log throw is the caller's stop rule. */
async function treatRun(deps, ctx, row, { repoCfg, host, booking, run }) {
  const t0 = Date.now();
  const logs = await readRunLogs(host, repoCfg, run);
  if (!logs.ok) {
    // Nothing to diagnose on: nothing spent, the row says why.
    await healStore.markFailed(deps.sql, { id: row.id, reason: logs.reason, medicRunId: ctx.runId });
    return { id: row.id, status: 'failed', reason: logs.reason, failedSteps: [] };
  }
  const sourced = await sourceFromLog(host, repoCfg, logs.logTail);

  const spendCheck = (deps.spendGuard && deps.spendGuard.checkServerSpend) || checkServerSpend;
  const diag = await diagnoseCiFailure(
    { workflow: logs.workflow || run.workflow, runNumber: run.runNumber, sha: run.sha, failedSteps: logs.failedSteps, logTail: logs.logTail },
    { fetch: deps.fetch || globalThis.fetch, env: deps.env, meter: { check: () => spendCheck({ sql: deps.sql, now: deps.now }) }, source: sourced ? { path: sourced.path, excerpt: sourced.excerpt } : null },
  );
  await bookDiagnosis(deps, { route: budget.FIXER_ROUTE, diag, booking });
  if (!diag.ok) {
    const reason = `diagnosis failed: ${diag.reason}`;
    await healStore.markFailed(deps.sql, { id: row.id, reason, medicRunId: ctx.runId });
    return { id: row.id, status: 'failed', reason, failedSteps: logs.failedSteps, ...booking };
  }

  // The file the fix lands in: the one the diagnosis names, through the
  // one mapping; or, when it names none, the file the log named.
  let mapped;
  if (diag.file) mapped = repoPathFor(diag.file);
  else if (sourced) mapped = { ok: true, path: sourced.path };
  else mapped = { ok: false, reason: 'the diagnosis names no file' };
  const repoPath = mapped.ok ? mapped.path : '';

  await healStore.markDiagnosed(deps.sql, {
    id: row.id,
    diagnosis: diag.diagnosis,
    patch: diag.patch,
    confidence: diag.confidence,
    medicRunId: ctx.runId,
    durationMs: Date.now() - t0,
    filePath: repoPath,
  });
  const summary = { id: row.id, confidence: diag.confidence, diagnosis: diag.diagnosis, failedSteps: logs.failedSteps, file: repoPath, ...booking };

  let proposal;
  if (!mapped.ok) proposal = { ok: false, reason: mapped.reason };
  else if (!diag.patch) proposal = { ok: false, reason: 'the diagnosis carries no patch' };
  else {
    try {
      const source = sourced && sourced.path === repoPath ? { ok: true, content: sourced.content } : await readSource(host, repoCfg, mapped);
      if (!source.ok) proposal = { ok: false, reason: source.reason };
      else {
        const title = `medic(fixer): ${summaryOf(run, logs.failedSteps)}`;
        proposal = await proposeDraftPr(host, repoCfg, {
          repoPath,
          content: source.content,
          patch: diag.patch,
          branch: `${FIXER_BRANCH_PREFIX}${run.runNumber ?? row.id}-${slugify(stepLabel(logs.failedSteps[0])) || 'merge-gate'}`,
          title,
          commitMessage: `${title}\n\nGluecron run ${run.runId}${run.sha ? ` on ${run.sha}` : ''}; heal_log row ${row.id}; medic run ${ctx.runId ?? 'n/a'}.`,
          body: prBody({ run, failedSteps: logs.failedSteps, diag, evidence: ctx.evidence, runId: ctx.runId, repoPath, healLogId: row.id }),
        });
      }
    } catch (err) {
      proposal = { ok: false, reason: `proposal threw: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  if (!proposal.ok) {
    await healStore.markFailed(deps.sql, { id: row.id, reason: proposal.reason, medicRunId: ctx.runId });
    return { ...summary, status: 'failed', reason: proposal.reason };
  }
  await healStore.markProposed(deps.sql, { id: row.id, proposalUrl: proposal.url });
  return { ...summary, status: 'proposed', proposalUrl: proposal.url, branch: proposal.branch };
}

/** The registry action. */
async function executeFixer(deps, ctx) {
  try {
    const gate = await budget.aiRungGate(deps, { control: CONTROL_FIXER });
    if (!gate.allowed) return { status: 'skipped', detail: { reason: gate.reason, ...(gate.detail || {}) } };

    const repoCfg = budget.medicRepo(deps.env);
    if (!repoCfg.ok) return { status: 'skipped', detail: { reason: repoCfg.reason } };

    const run = runFromEvidence(ctx.evidence);
    if (!run) return { status: 'failed', detail: { reason: 'the case evidence names no failing run', repo: repoCfg.slug } };

    // One row per run id, written before anything is read or spent.
    const observed = await healStore.observeCiRun(deps.sql, { runId: run.runId, repoName: repoCfg.slug, target: run }, { now: deps.now });
    // H3: a failure that read nothing and spent nothing (a transient 404, a
    // logs shape the reader did not know) is re-treated; any other failed,
    // diagnosed or proposed row is final for this run id.
    const retreated = !observed.created && observed.status === 'failed'
      && typeof observed.failureReason === 'string' && observed.failureReason.startsWith(REASON_LOGS_UNREADABLE);
    if (!observed.created && observed.status !== 'observed' && !retreated) {
      return {
        status: 'skipped',
        detail: {
          reason: `run ${run.runNumber ?? run.runId} already treated: ${observed.status}${observed.failureReason ? ` (${observed.failureReason})` : ''}`,
          repo: repoCfg.slug,
          runId: run.runId,
          runNumber: run.runNumber,
          healLogId: observed.id,
          proposalUrl: observed.proposalUrl,
        },
      };
    }
    const row = { id: observed.id };

    const host = await resolveHost(deps, repoCfg);
    const booking = {};
    let storeWriteFailed = false;
    let result;
    try {
      result = await treatRun(deps, ctx, row, { repoCfg, host, booking, run });
    } catch (err) {
      storeWriteFailed = true;
      result = { ...(await recordStoreFailure(deps, ctx, row, err)), ...booking };
    }
    const ledgerWriteFailed = result.ledgerRecorded === false;
    const proposed = result.status === 'proposed' && !ledgerWriteFailed && !storeWriteFailed;
    const detail = {
      repo: repoCfg.slug,
      runId: run.runId,
      runNumber: run.runNumber,
      sha: run.sha,
      maxPerSweep: budget.FIXER_MAX_PER_SWEEP,
      taken: 1,
      retreated,
      proposed: proposed ? 1 : 0,
      ledgerWriteFailed,
      storeWriteFailed,
      reason: proposed
        ? `draft PR proposed: ${result.proposalUrl}`
        : [
            ledgerWriteFailed ? 'spend could not be booked in the usage ledger — rung stopped' : null,
            storeWriteFailed ? 'a heal_log write failed — rung stopped' : null,
            result.status !== 'proposed' ? `row ${result.id}: ${result.reason}` : null,
          ].filter(Boolean).join('; '),
      rows: [result],
    };
    // No re-probe: main stays red until the draft PR merges through the
    // gate, and the board should say so.
    return { status: proposed ? 'done' : 'failed', detail, settled: proposed };
  } catch (err) {
    return { status: 'failed', detail: { error: err instanceof Error ? err.message : String(err) } };
  }
}

module.exports = {
  FIXER_BRANCH_PREFIX,
  DRAFT_PR_SENTENCE,
  REASON_LOGS_UNREADABLE,
  STEP_LABEL_MAX_CHARS,
  stepLabel,
  runFromEvidence,
  executeFixer,
};

'use strict';
/**
 * The surgeon rung — KI #119 phase 2 rung (a) part 1 (2026-10-24).
 *
 * What it does, per observed production error (heal_log status `observed`,
 * oldest first, at most surgeonMaxPerSweep rows per sweep):
 *   1. budget gates, in order, each the action's `skipped` reason when it
 *      refuses (lib/medic/budget.js aiRungGate): the `surgeon` control,
 *      the Meter 3 platform ceiling, the medic's own daily cap — re-checked
 *      before every row, so a cap reached mid-sweep stops the next row
 *   2. diagnose with the shared module (lib/heal/diagnose.js, CHEAP_MODEL),
 *      spend recorded under route `medic:surgeon` in the one ledger
 *   3. write diagnosis / patch / confidence to the row → `diagnosed`
 *   4. propose: fetch the file from the default branch on Gluecron, apply
 *      the patch STRICTLY (lib/heal/unified-diff.js), create a branch
 *      `medic/surgeon/<id>-<slug>`, commit the one file, open a DRAFT pull
 *      request → `proposed` with its URL. Any refusal on the way — no git
 *      host auth, file not readable, patch does not apply, API refused —
 *      records the row `failed` with the exact reason; the diagnosis stays
 *      on the row and the escalation email carries it.
 *
 * What it never does: merge, approve, deploy. The PR goes through the
 * normal gate and an independent review like any other; the invariant is
 * pinned at source level by tests/medic-surgeon.test.js.
 *
 * Stop rules inside a sweep: a model call the usage ledger refuses to book,
 * or a heal_log write that throws, finishes the current row honestly and
 * skips every remaining row (`medic ledger unavailable` / `heal store
 * unavailable`) with the action `failed`, so a human is paged and nothing
 * more is spent against a record that is not being kept.
 *
 * Outcome contract (repair-registry.js): `done` when every row it took is
 * now `proposed`; `skipped` when a gate refused before any row; `failed`
 * otherwise, with every row's outcome in `detail.rows`. `settled: true`
 * accompanies `done` — the rung took every row it was allowed to, so the
 * remaining red (if the backlog is longer than the per-sweep cap) is its
 * own work for the next sweep, not a page.
 *
 * Pure + DI: deps = { sql, env, now, fetch, gluecron, spendGuard? }.
 * `gluecron` is the git-host client the host tick builds from
 * lib/gluecron-client.ts (resolveRepoAuth, resolveBaseBranchSha, fetchBlob,
 * fetchFileSha, createBranch, upsertFile, openPullRequest, webBase).
 *
 * The host resolution, the source read, the spend booking, the draft PR
 * and the store-failure record are shared with the fixer rung (rung a
 * part 2) through lib/medic/propose.js — one definition each.
 */

const healStore = require('../heal/store');
const { diagnoseWithClaude, sourceExcerpt } = require('../heal/diagnose');
const { screenDiagnosisText, screenSecurityRegressions } = require('../fix-security-regression');
const { checkServerSpend } = require('../server-spend-guard');
const budget = require('./budget');
const {
  REASON_STORE_UNAVAILABLE, draftPrSentence, slugify, resolveHost, readSource, bookDiagnosis,
  proposeDraftPr, recordStoreFailure, buildMedicPrBody, finalizeRowProposal, formatStopReasons,
} = require('./propose');

const SURGEON_BRANCH_PREFIX = 'medic/surgeon/';
const DRAFT_PR_SENTENCE = draftPrSentence('surgeon');

// Sentry frame path → repository path: ONE mapping shared with the webhook
// (lib/heal/repo-path.js); re-exported so the registry's tests can pin it.
const { repoPathFor } = require('../heal/repo-path');

function slugFor(row) {
  return slugify(`${row.errorType || 'error'}-${(row.filePath || '').split('/').pop() || 'file'}`) || 'error';
}

function targetOf(row) {
  const t = row.target && typeof row.target === 'object' ? row.target : {};
  return {
    sentryIssueId: row.sentryId,
    repoName: row.repoName,
    errorType: row.errorType,
    message: typeof t.message === 'string' ? t.message : '',
    culprit: typeof t.culprit === 'string' ? t.culprit : '',
    file: row.filePath,
    fileRefused: typeof t.fileRefused === 'string' && t.fileRefused ? t.fileRefused : null,
    lineno: Number.isInteger(t.lineno) ? t.lineno : null,
    functionName: typeof t.functionName === 'string' ? t.functionName : '',
    frames: Array.isArray(t.frames) ? t.frames : [],
    issueUrl: typeof t.issueUrl === 'string' ? t.issueUrl : '',
    issueTitle: typeof t.issueTitle === 'string' ? t.issueTitle : '',
  };
}

function prBody({ row, target, diag, evidence, runId, repoPath }) {
  return buildMedicPrBody({
    heading: '## Production error — diagnosed by the GateTest medic',
    metaLines: [
      `- Sentry issue: ${target.issueUrl ? `${target.issueUrl} ` : ''}(id \`${row.sentryId}\`)`,
      `- File: \`${repoPath}${target.lineno ? `:${target.lineno}` : ''}\``,
      `- Function: \`${target.functionName || '?'}\``,
      `- Confidence: ${diag.confidence}`,
      `- Medic run: ${runId ?? 'n/a'} · heal_log row ${row.id}`,
    ],
    diagnosis: diag.diagnosis,
    evidence,
    sentence: DRAFT_PR_SENTENCE,
  });
}

/** One observed row, start to finish. Never throws; returns the row's outcome. */
async function treatRow(deps, ctx, row, { repoCfg, host, booking }) {
  const target = targetOf(row);
  // The webhook already ran the one mapping; a refusal it recorded
  // (target_json.fileRefused) is the reason, and file_path is empty.
  const mapped = target.fileRefused ? { ok: false, reason: target.fileRefused } : repoPathFor(row.filePath);
  const repoPath = mapped.ok ? mapped.path : '';
  const source = await readSource(host, repoCfg, mapped);
  const t0 = Date.now();

  const spendCheck = (deps.spendGuard && deps.spendGuard.checkServerSpend) || checkServerSpend;
  const diag = await diagnoseWithClaude(target, {
    fetch: deps.fetch || globalThis.fetch,
    env: deps.env,
    meter: { check: () => spendCheck({ sql: deps.sql, now: deps.now }) },
    source: source.ok ? { path: repoPath, excerpt: sourceExcerpt(source.content, target.lineno) } : null,
  });
  // Booked onto the caller's object the moment it is known (reviews A10,
  // D1, N3 — lib/medic/propose.js bookDiagnosis is the one definition).
  await bookDiagnosis(deps, { route: budget.SURGEON_ROUTE, diag, booking });
  if (!diag.ok) {
    const reason = `diagnosis failed: ${diag.reason}`;
    await healStore.markFailed(deps.sql, { id: row.id, reason, medicRunId: ctx.runId });
    return { id: row.id, status: 'failed', reason, ...booking };
  }

  let safeDiagnosis;
  try {
    const screenText = deps.screenDiagnosisText || screenDiagnosisText;
    safeDiagnosis = await screenText(diag.diagnosis);
  } catch (err) {
    const reason = `security screen failed on diagnosis: ${err instanceof Error ? err.message : String(err)}`;
    await healStore.markFailed(deps.sql, { id: row.id, reason, medicRunId: ctx.runId });
    return { id: row.id, status: 'failed', reason, ...booking };
  }
  const screenedDiag = { ...diag, diagnosis: safeDiagnosis };

  await healStore.markDiagnosed(deps.sql, {
    id: row.id,
    diagnosis: screenedDiag.diagnosis,
    patch: screenedDiag.patch,
    confidence: screenedDiag.confidence,
    medicRunId: ctx.runId,
    durationMs: Date.now() - t0,
  });
  const summary = { id: row.id, confidence: screenedDiag.confidence, diagnosis: screenedDiag.diagnosis, ...booking };

  let proposal;
  if (!source.ok) proposal = { ok: false, reason: source.reason };
  else if (!screenedDiag.patch) proposal = { ok: false, reason: 'the diagnosis carries no patch' };
  else {
    try {
      const title = `medic(surgeon): ${row.errorType} in ${repoPath}`;
      proposal = await proposeDraftPr(host, repoCfg, {
        repoPath,
        content: source.content,
        patch: screenedDiag.patch,
        branch: `${SURGEON_BRANCH_PREFIX}${row.id}-${slugFor(row)}`,
        title,
        commitMessage: `${title}\n\nSentry issue ${row.sentryId}; heal_log row ${row.id}; medic run ${ctx.runId ?? 'n/a'}.`,
        body: prBody({ row, target, diag: screenedDiag, evidence: ctx.evidence, runId: ctx.runId, repoPath }),
        screenPatch: deps.screenSecurityRegressions || screenSecurityRegressions,
      });
    } catch (err) {
      proposal = { ok: false, reason: `proposal threw: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  return finalizeRowProposal(deps, ctx, row, summary, proposal);
}

/** The registry action. */
async function executeSurgeon(deps, ctx) {
  try {
    const gate = await budget.aiRungGate(deps);
    if (!gate.allowed) return { status: 'skipped', detail: { reason: gate.reason, ...(gate.detail || {}) } };

    const cap = budget.surgeonMaxPerSweep(deps.env);
    if (!cap.ok) return { status: 'skipped', detail: { reason: cap.reason, raw: cap.raw } };
    const repoCfg = budget.medicRepo(deps.env);
    if (!repoCfg.ok) return { status: 'skipped', detail: { reason: repoCfg.reason } };

    // Sentry rows only: the fixer's ci rows are its own work list.
    const rows = await healStore.listObserved(deps.sql, { limit: cap.value, kind: healStore.HEAL_KIND_SENTRY });
    if (rows.length === 0) {
      return { status: 'done', detail: { rows: [], reason: 'nothing observed' }, verdict: await ctx.runProbe(), settled: true };
    }

    const host = await resolveHost(deps, repoCfg);
    const results = [];
    // Review D1 (PR 6956): a call the ledger refused to book is spend the
    // daily cap can no longer see — the gate re-check reads the ledger and
    // would wave the next row through. The row whose tokens are already
    // spent is finished honestly; every remaining row is skipped, and the
    // action fails so a human is paged.
    let ledgerWriteFailed = false;
    // Re-review note 4 (18f5cfaa): everything inside treatRow that can fail
    // answers with a reason — except a heal_log write, which throws. A
    // throw is therefore "the store refused": the row is recorded failed
    // (best effort), and the rung stops for the remaining rows exactly as
    // it does for the ledger, so a half-written row is never followed by
    // more spend against a store that is not keeping the record.
    let storeWriteFailed = false;
    for (const row of rows) {
      if (ledgerWriteFailed) {
        results.push({ id: row.id, status: 'skipped', reason: budget.REASON_LEDGER_UNAVAILABLE });
        continue;
      }
      if (storeWriteFailed) {
        results.push({ id: row.id, status: 'skipped', reason: REASON_STORE_UNAVAILABLE });
        continue;
      }
      if (results.length > 0) {
        const again = await budget.aiRungGate(deps, { skipControl: true });
        if (!again.allowed) {
          results.push({ id: row.id, status: 'skipped', reason: again.reason });
          continue;
        }
      }
      let result;
      const booking = {};
      try {
        result = await treatRow(deps, ctx, row, { repoCfg, host, booking });
      } catch (err) {
        storeWriteFailed = true;
        result = { ...(await recordStoreFailure(deps, ctx, row, err)), ...booking };
      }
      results.push(result);
      if (result.ledgerRecorded === false) ledgerWriteFailed = true;
    }

    const proposed = results.filter((r) => r.status === 'proposed').length;
    const allProposed = proposed === results.length && !ledgerWriteFailed && !storeWriteFailed;
    // Re-probe only when every row was proposed: a failed row is no longer
    // `observed`, so a re-probe would read pass and silence the escalation
    // that must carry its diagnosis to a human. The measured red stands for
    // this sweep; the row keeps `failed` + failure_reason in heal_log.
    const verdict = allProposed ? await ctx.runProbe() : undefined;
    const notProposed = results.filter((r) => r.status !== 'proposed').map((r) => `row ${r.id}: ${r.reason}`);
    const detail = {
      repo: repoCfg.slug,
      maxPerSweep: cap.value,
      taken: results.length,
      proposed,
      ledgerWriteFailed,
      storeWriteFailed,
      reason: allProposed
        ? `${proposed} draft PR(s) proposed`
        : formatStopReasons({ ledgerWriteFailed, storeWriteFailed, notProposed }),
      rows: results,
    };
    return { status: allProposed ? 'done' : 'failed', detail, verdict, settled: allProposed };
  } catch (err) {
    return { status: 'failed', detail: { error: err instanceof Error ? err.message : String(err) } };
  }
}

module.exports = {
  SURGEON_BRANCH_PREFIX,
  DRAFT_PR_SENTENCE,
  repoPathFor,
  slugFor,
  executeSurgeon,
};

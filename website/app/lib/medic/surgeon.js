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
 */

const healStore = require('../heal/store');
const { diagnoseWithClaude, sourceExcerpt } = require('../heal/diagnose');
const { applyUnifiedDiff } = require('../heal/unified-diff');
const { recordServerSpend } = require('../server-spend-guard');
const budget = require('./budget');

const SURGEON_BRANCH_PREFIX = 'medic/surgeon/';
const SLUG_MAX_LENGTH = 40;
const DRAFT_PR_SENTENCE =
  'Opened as a draft by the GateTest medic surgeon rung. It merges only through the normal gate and an independent review; the medic never merges.';

// Sentry frame path → repository path: ONE mapping shared with the webhook
// (lib/heal/repo-path.js); re-exported so the registry's tests can pin it.
const { repoPathFor } = require('../heal/repo-path');

function slugFor(row) {
  const base = `${row.errorType || 'error'}-${(row.filePath || '').split('/').pop() || 'file'}`;
  return base.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, SLUG_MAX_LENGTH) || 'error';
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
  return [
    `## Production error — diagnosed by the GateTest medic`,
    '',
    `- Sentry issue: ${target.issueUrl ? `${target.issueUrl} ` : ''}(id \`${row.sentryId}\`)`,
    `- File: \`${repoPath}${target.lineno ? `:${target.lineno}` : ''}\``,
    `- Function: \`${target.functionName || '?'}\``,
    `- Confidence: ${diag.confidence}`,
    `- Medic run: ${runId ?? 'n/a'} · heal_log row ${row.id}`,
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

function httpOk(res, expected) {
  return res && expected.includes(res.status);
}

/** Resolve git-host auth + base ref once per sweep; every refusal is a reason. */
async function resolveHost(deps, repoCfg) {
  const client = deps.gluecron;
  if (!client || typeof client.resolveRepoAuth !== 'function') {
    return { ok: false, reason: 'no git host client wired into the medic' };
  }
  let auth;
  try {
    auth = await client.resolveRepoAuth(repoCfg.owner, repoCfg.repo);
  } catch (err) {
    return { ok: false, reason: `git host auth threw: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!auth || !auth.token) return { ok: false, reason: `no git host auth: ${(auth && auth.error) || 'unknown'}` };
  if (auth.source !== 'gluecron') {
    // GitHub main is frozen (docs/handoff/LEDGER.json codeOfRecord); a draft
    // PR there reaches nobody, so the GitHub fallback is refused, not used.
    return { ok: false, reason: `git host auth resolved to ${auth.source}; the surgeon proposes only to Gluecron` };
  }
  let base;
  try {
    base = await client.resolveBaseBranchSha(repoCfg.owner, repoCfg.repo, '', auth.token);
  } catch (err) {
    return { ok: false, reason: `base branch sha threw: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!base || !base.sha) return { ok: false, reason: `base branch sha not resolved: ${(base && base.reason) || 'unknown'}` };
  return { ok: true, client, token: auth.token, baseSha: base.sha, defaultBranch: base.defaultBranch || 'main' };
}

async function readSource(host, repoCfg, mapped) {
  if (!mapped.ok) return { ok: false, reason: mapped.reason };
  if (!host.ok) return { ok: false, reason: host.reason };
  const repoPath = mapped.path;
  let content = '';
  try {
    content = await host.client.fetchBlob(repoCfg.owner, repoCfg.repo, repoPath, host.defaultBranch, host.token);
  } catch (err) {
    return { ok: false, reason: `file read threw: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!content) return { ok: false, reason: `file not readable at ${repoPath} on ${host.defaultBranch}` };
  return { ok: true, content };
}

async function proposeDraftPr(deps, { host, repoCfg, repoPath, row, target, diag, evidence, runId, content }) {
  const applied = applyUnifiedDiff(content, diag.patch, { path: repoPath });
  if (!applied.ok) return { ok: false, reason: `patch did not apply: ${applied.reason}` };

  const branch = `${SURGEON_BRANCH_PREFIX}${row.id}-${slugFor(row)}`;
  const { client, token } = host;
  const created = await client.createBranch(repoCfg.owner, repoCfg.repo, branch, host.baseSha, token);
  if (!httpOk(created, [200, 201])) return { ok: false, reason: `branch create refused: HTTP ${created && created.status}` };

  const existingSha = await client.fetchFileSha(repoCfg.owner, repoCfg.repo, repoPath, branch, token);
  const title = `medic(surgeon): ${row.errorType} in ${repoPath}`;
  const committed = await client.upsertFile(
    repoCfg.owner, repoCfg.repo, repoPath, applied.content,
    `${title}\n\nSentry issue ${row.sentryId}; heal_log row ${row.id}; medic run ${runId ?? 'n/a'}.`,
    branch, existingSha || null, token,
  );
  if (!httpOk(committed, [200, 201])) return { ok: false, reason: `file commit refused: HTTP ${committed && committed.status}` };

  const pr = await client.openPullRequest(
    repoCfg.owner, repoCfg.repo, title,
    prBody({ row, target, diag, evidence, runId, repoPath }),
    branch, host.defaultBranch, token,
    { draft: true },
  );
  if (!httpOk(pr, [200, 201])) return { ok: false, reason: `draft PR refused: HTTP ${pr && pr.status}` };
  const data = pr.data || {};
  const url = data.html_url || data.url
    || (data.number && client.webBase ? `${client.webBase}/${repoCfg.slug}/pulls/${data.number}` : null);
  if (!url) return { ok: false, reason: 'draft PR opened but the host returned no URL' };
  return { ok: true, url, branch };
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

  const diag = await diagnoseWithClaude(target, {
    fetch: deps.fetch || globalThis.fetch,
    env: deps.env,
    source: source.ok ? { path: repoPath, excerpt: sourceExcerpt(source.content, target.lineno) } : null,
  });
  // Book every completed call — a 200 without a `usage` block is still a
  // call (aiCalls 1, zero tokens), never an unbooked one (review A10). The
  // ledger's answer is kept: recordServerSpend never throws, it reports
  // { recorded: false }, and an unbooked call is spend the daily cap can
  // no longer see (review D1) — the caller stops the sweep on it.
  let ledger = { recorded: true, reason: 'nothing to book' };
  if (diag.ok || diag.inputTokens > 0 || diag.outputTokens > 0) {
    ledger = await recordServerSpend({
      sql: deps.sql,
      route: budget.SURGEON_ROUTE,
      model: diag.model,
      inputTokens: diag.inputTokens,
      outputTokens: diag.outputTokens,
      now: deps.now,
    });
  }
  // Written onto the caller's object the moment it is known, so a heal_log
  // write that throws later in this row cannot drop the booking fact
  // (review of PR 6958, N3).
  booking.ledgerRecorded = ledger.recorded === true;
  booking.ledgerReason = ledger.recorded === true ? null : ledger.reason || 'unknown';
  if (!diag.ok) {
    const reason = `diagnosis failed: ${diag.reason}`;
    await healStore.markFailed(deps.sql, { id: row.id, reason, medicRunId: ctx.runId });
    return { id: row.id, status: 'failed', reason, ...booking };
  }

  await healStore.markDiagnosed(deps.sql, {
    id: row.id,
    diagnosis: diag.diagnosis,
    patch: diag.patch,
    confidence: diag.confidence,
    medicRunId: ctx.runId,
    durationMs: Date.now() - t0,
  });
  const summary = { id: row.id, confidence: diag.confidence, diagnosis: diag.diagnosis, ...booking };

  let proposal;
  if (!source.ok) proposal = { ok: false, reason: source.reason };
  else if (!diag.patch) proposal = { ok: false, reason: 'the diagnosis carries no patch' };
  else {
    try {
      proposal = await proposeDraftPr(deps, {
        host, repoCfg, repoPath, row, target, diag, evidence: ctx.evidence, runId: ctx.runId, content: source.content,
      });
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

const REASON_STORE_UNAVAILABLE = 'heal store unavailable';

/** A heal_log write threw mid-row: record the row failed if the store will still take it. */
async function recordStoreFailure(deps, ctx, row, err) {
  const message = err instanceof Error ? err.message : String(err);
  let reason = `heal store write failed: ${message}`;
  try {
    await healStore.markFailed(deps.sql, { id: row.id, reason, medicRunId: ctx.runId });
  } catch (second) {
    reason += ` (and the failure could not be recorded: ${second instanceof Error ? second.message : String(second)})`;
    return { id: row.id, status: 'failed', reason, recorded: false };
  }
  return { id: row.id, status: 'failed', reason };
}

/** The registry action. */
async function executeSurgeon(deps, ctx) {
  try {
    const gate = await budget.aiRungGate(deps);
    if (!gate.allowed) return { status: 'skipped', detail: { reason: gate.reason, ...(gate.detail || {}) } };

    const cap = budget.surgeonMaxPerSweep(deps.env);
    if (!cap.ok) return { status: 'skipped', detail: { reason: cap.reason, raw: cap.raw } };
    const repoCfg = budget.surgeonRepo(deps.env);
    if (!repoCfg.ok) return { status: 'skipped', detail: { reason: repoCfg.reason } };

    const rows = await healStore.listObserved(deps.sql, { limit: cap.value });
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
        : [
            ledgerWriteFailed ? 'spend could not be booked in the usage ledger — rung stopped' : null,
            storeWriteFailed ? 'a heal_log write failed — rung stopped' : null,
            ...notProposed,
          ].filter(Boolean).join('; '),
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

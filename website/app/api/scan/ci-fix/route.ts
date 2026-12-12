/**
 * POST /api/scan/ci-fix
 *
 * Internal endpoint — called fire-and-forget from the GitHub webhook handler
 * when a `workflow_run` failure event arrives from any repo that has the
 * GateTest App installed.
 *
 * Flow:
 *   1. Validate the CRON_SECRET bearer token (same guard as the worker tick).
 *   2. Take the operator token (GATETEST_GITHUB_TOKEN / GITHUB_TOKEN); with
 *      none set, answer 503 `not_checked` rather than dispatching, and record
 *      a `ci_fix.not_checked` audit_log row (the caller does not wait for us).
 *      A dispatch that GitHub refuses or that never reaches it (non-204,
 *      network error) is recorded the same way, with the status class as the
 *      reason, and answers 502 `not_checked`.
 *   3. Dispatch `workflow_dispatch` on the GateTest repo to trigger
 *      `.github/workflows/ai-ci-fixer-remote.yml` with the target repo
 *      and failed run-id as inputs.
 *   4. The remote workflow checks out the target repo, runs ai-ci-fixer.js,
 *      and opens a fix PR — all with repo-scoped App credentials the workflow
 *      mints itself.
 *
 * Auth: `Authorization: Bearer <CRON_SECRET>` — same as /api/scan/worker/tick.
 *
 * Body (JSON):
 *   {
 *     repository:   "owner/repo",   // failing repo
 *     runId:        12345678,        // workflow run id
 *     headSha:      "abc123...",     // 40-hex sha of failing commit
 *     headBranch:   "main",          // branch name
 *     workflowName: "Build & Release",
 *     eventId:      "<uuid>",        // X-GitHub-Delivery (idempotency)
 *   }
 */

import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "crypto";
import { readJsonBody } from "../../../lib/json-body";

// The remote workflow spends GateTest's own key on a runner, so the dispatch is
// the one place this route can meter it: under the same daily ceiling as every
// other server-key caller (Usage Doctrine Meter 3, rule 9). BYOK never reaches
// here: the workflow only ever runs on the key in GateTest's own repo.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { checkServerSpend, recordServerSpend, describeNotChecked } = require("../../../lib/server-spend-guard") as {
  checkServerSpend: (opts: { sql?: unknown; now?: Date }) => Promise<{ allowed: boolean; spentMicros: number; ceilingMicros: number | null; reason: string }>;
  recordServerSpend: (opts: { sql?: unknown; route: string; model: string; inputTokens: number; outputTokens: number; now?: Date; isCustomerKey?: boolean }) => Promise<{ recorded: boolean; reason?: string }>;
  describeNotChecked: (check: { reason?: string }) => { code: string; message: string };
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { CHEAP_MODEL } = require("../../../lib/engine-models") as { CHEAP_MODEL: string };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { usdFor } = require("../../../../../src/core/budget-tracker") as {
  usdFor: (model: string, inputTokens: number, outputTokens: number) => number;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const {
  evaluateSecondOpinionEligibility,
  runGuardedSecondOpinion,
} = require("../../../../../src/core/forensic-second-opinion-guard") as {
  evaluateSecondOpinionEligibility: (opts: Record<string, unknown>) => {
    allowed: boolean;
    status: string;
    reason: string;
  };
  runGuardedSecondOpinion: (opts: Record<string, unknown>) => Promise<{
    ok: boolean;
    status: string;
    reason: string;
    modelCalled: boolean;
    settled: boolean;
    released: boolean;
  }>;
};

// The runner's token use is not visible at dispatch, so each dispatch books its
// WORST CASE (src/core/ci-fix-spend.js, the one home); /api/scan/ci-fix/reconcile
// settles the runner's real usage against it.
const {
  CI_FIX_ESTIMATED_INPUT_TOKENS,
  CI_FIX_ESTIMATED_OUTPUT_TOKENS,
  reconcileToken,
} = require("../../../../../src/core/ci-fix-spend") as { CI_FIX_ESTIMATED_INPUT_TOKENS: number; CI_FIX_ESTIMATED_OUTPUT_TOKENS: number; reconcileToken: (s: string, r: number, h: string) => string };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { siteUrl } = require("../../../../../src/core/site-url") as { siteUrl: () => string };
const CI_FIX_MAX_ESTIMATED_CENTS = 250;
const CI_FIX_DISPATCH_TIMEOUT_MS = 20_000;
const CI_FIX_ALLOWED_PROVIDERS = ["anthropic"] as const;
// 32 KiB wire cap: accommodates GitHub workflow_run dispatch metadata with headroom.
const MAX_BODY_BYTES = 32 * 1024;

export const runtime = "nodejs";
export const maxDuration = 30;

const GATETEST_REPO = "crclabs-hq/GateTest";
const REMOTE_WORKFLOW_FILE = "ai-ci-fixer-remote.yml";
const GH_API = "https://api.github.com";

function unauthorised(msg: string) {
  return NextResponse.json({ error: msg }, { status: 401 });
}

type CiFixRun = {
  repository: string;
  runId: number;
  headSha: string;
  headBranch: string;
  workflowName: string;
};

// The GitHub status CLASS only (never the token, never the response body), so
// "why was this run not checked" is queryable without leaking anything.
function dispatchReason(status: number | null): string {
  if (status === null) return "dispatch_network";
  if (status >= 500) return "dispatch_http_5xx";
  return `dispatch_http_${status}`;
}

// The webhook kicks this route fire-and-forget and answers 202 before any
// answer here exists, so every not_checked outcome is recorded in the
// append-only audit_log (no new table or column): the `ci_fix.not_checked`
// action, keyed by repository@headSha. No GitHub call is made to announce it
// (D-AR). A write failure never changes the answer the route returns.
// The route cannot tell "recorded" from "could not record":
// recordEventIfConfigured returns null with no DATABASE_URL and the store
// swallows insert failures, so the console line the caller logs is the
// fallback record.
async function recordNotChecked(run: CiFixRun, reason: string): Promise<void> {
  try {
    const { recordEventIfConfigured } = require("../../../lib/audit-log-store");
    await recordEventIfConfigured({
      actor: "system",
      action: "ci_fix.not_checked",
      resourceType: "ci_fix",
      resourceId: `${run.repository}@${run.headSha}`,
      metadata: { ...run, reason },
    });
  } catch (err) { // error-ok — recording is best effort; the caller's answer is the answer
    console.error("[ci-fix] could not record the not_checked outcome:", err instanceof Error ? err.message : err);
  }
}

export async function POST(req: NextRequest) {
  // Auth — same bearer-token guard as /api/scan/worker/tick.
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) {
    return NextResponse.json({ error: "CRON_SECRET not set" }, { status: 503 });
  }
  const auth = req.headers.get("authorization") || "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const a = Buffer.from(bearer, "utf-8");
  const b = Buffer.from(cronSecret, "utf-8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return unauthorised("invalid token");
  }

  const read = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES });
  if (!read.ok) {
    return NextResponse.json(
      { error: read.status === 413 ? "Request body too large" : "invalid JSON body" },
      { status: read.status },
    );
  }
  const body = read.body;

  const repository   = typeof body.repository   === "string" ? body.repository   : null;
  const runId        = typeof body.runId         === "number" ? body.runId        : null;
  const headSha      = typeof body.headSha       === "string" ? body.headSha      : null;
  const headBranch   = typeof body.headBranch    === "string" ? body.headBranch   : "main";
  const workflowName = typeof body.workflowName  === "string" ? body.workflowName : "";

  if (!repository || !/^[^/]+\/[^/]+$/.test(repository)) {
    return NextResponse.json({ error: "repository is required (owner/repo)" }, { status: 400 });
  }
  if (!runId) {
    return NextResponse.json({ error: "runId is required" }, { status: 400 });
  }
  if (!headSha || !/^[0-9a-f]{40}$/i.test(headSha)) {
    return NextResponse.json({ error: "headSha must be a 40-hex sha" }, { status: 400 });
  }

  // The dispatch targets GateTest's OWN repo (where the remote workflow
  // lives), so it carries GateTest's own identity: the operator token, and
  // only that. It never borrows the customer App's installation token (D-AR,
  // Craig 2026-10-28); the App's `actions: read` covers what the workflow does
  // on the CUSTOMER's repo afterwards, with a token the workflow mints itself.
  // No operator token means the dispatch cannot be made: say so (503), never
  // answer ok.
  const token = process.env.GITHUB_TOKEN || process.env.GATETEST_GITHUB_TOKEN || "";
  if (!token) {
    console.error("[ci-fix] not dispatched: no operator token (GATETEST_GITHUB_TOKEN / GITHUB_TOKEN) is set");
    await recordNotChecked(
      { repository, runId, headSha, headBranch, workflowName },
      "no operator GitHub token configured"
    );
    return NextResponse.json(
      { ok: false, status: "not_checked", error: "ci-fix not dispatched: no operator GitHub token is configured (set GATETEST_GITHUB_TOKEN)" },
      { status: 503 }
    );
  }

  // Daily server-key ceiling: at it (or when it cannot be read), the fixer is
  // NOT dispatched. Say so, record it, and never answer ok (Forbidden #16).
  const run: CiFixRun = { repository, runId, headSha, headBranch, workflowName };
  const spendCheck = await checkServerSpend({});
  if (!spendCheck.allowed) {
    const { code, message } = describeNotChecked(spendCheck);
    console.warn(`[ci-fix] not dispatched: server spend guard: ${spendCheck.reason}`);
    await recordNotChecked(run, code);
    return NextResponse.json(
      { ok: false, status: "not_checked", reason: code, error: `ci-fix ${message}` },
      { status: 503 }
    );
  }

  const totalInputTokens = CI_FIX_ESTIMATED_INPUT_TOKENS;
  const totalOutputTokens = CI_FIX_ESTIMATED_OUTPUT_TOKENS;
  const estimatedCents = Math.max(0.01, Number((usdFor(CHEAP_MODEL, totalInputTokens, totalOutputTokens) * 100).toFixed(4)));
  const budgetSnapshot = spendCheck.ceilingMicros !== null
    ? { remainingCents: Math.max(0, (spendCheck.ceilingMicros - spendCheck.spentMicros) / 10_000), estimatedCents }
    : { remainingCents: Number.MAX_SAFE_INTEGER, estimatedCents };

  // GT-F.104: fail-closed projected spend eligibility against remaining daily budget
  // and per-dispatch ceiling before attempting the remote workflow dispatch.
  const eligibility = evaluateSecondOpinionEligibility({
    finding: { id: `${repository}@${headSha}`, ...run },
    budgetSnapshot,
    maxEstimatedCents: CI_FIX_MAX_ESTIMATED_CENTS,
    allowedProviders: [...CI_FIX_ALLOWED_PROVIDERS],
    provider: "anthropic",
    estimatedCents,
  });
  if (!eligibility.allowed) {
    const isBudget = eligibility.reason === "budget_exhausted";
    const refusalCode = isBudget ? "daily_budget_reached" : "second_opinion_ineligible";
    const refusalError = isBudget
      ? "ci-fix not checked: daily AI budget reached"
      : "ci-fix not checked: spend eligibility check did not pass";
    console.warn(`[ci-fix] not dispatched: eligibility guard: ${eligibility.reason}`);
    await recordNotChecked(run, refusalCode);
    return NextResponse.json(
      { ok: false, status: "not_checked", reason: refusalCode, error: refusalError },
      { status: 503 }
    );
  }

  // Dispatch the remote workflow through the guarded lifecycle (GT-F.104):
  // reserve -> raw-secret screen -> bounded dispatch -> settle + meter (or release on failure).
  let dispatchStatus: number | null = null;
  const guarded = await runGuardedSecondOpinion({
    finding: { id: `${repository}@${headSha}`, ...run },
    prompt: `${repository}@${headSha} ${headBranch} ${workflowName}`,
    provider: "anthropic",
    model: CHEAP_MODEL,
    estimatedCents,
    maxEstimatedCents: CI_FIX_MAX_ESTIMATED_CENTS,
    allowedProviders: [...CI_FIX_ALLOWED_PROVIDERS],
    budgetSnapshot,
    timeoutMs: CI_FIX_DISPATCH_TIMEOUT_MS,
    reserveFn: async () => ({ allowed: true, reservationId: `ci-fix-${runId}-${headSha.slice(0, 8)}` }),
    settleFn: async () => ({ settled: true }),
    releaseFn: async () => ({ released: true }),
    recordUsageFn: async () => recordServerSpend({
      route: "/api/scan/ci-fix",
      model: CHEAP_MODEL,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
    }),
    callModelFn: async ({ signal }: { signal?: AbortSignal }) => {
      const send = (inputs: Record<string, string>) => fetch(
        `${GH_API}/repos/${GATETEST_REPO}/actions/workflows/${REMOTE_WORKFLOW_FILE}/dispatches`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "Content-Type": "application/json" },
          body: JSON.stringify({ ref: "main", inputs }),
          signal,
        }
      );
      const base = { target_repo: repository, run_id: String(runId), head_sha: headSha, head_branch: headBranch, workflow_name: workflowName };
      try {
        let dispatchRes = await send({ ...base, reconcile_url: `${siteUrl()}/api/scan/ci-fix/reconcile`, reconcile_token: reconcileToken(cronSecret, runId, headSha) });
        let text = "";
        if (dispatchRes.status !== 204) text = await dispatchRes.text().catch(() => "");
        // A workflow that predates the reconcile inputs answers 422 "Unexpected inputs": retry ONCE without them.
        // Any other 422 (a missing ref, say) is not retried. The estimate then stays this run's booking.
        if (dispatchRes.status === 422 && /unexpected inputs?/i.test(text)) {
          console.warn("[ci-fix] workflow does not declare the reconcile inputs; retrying once without them (this run's spend stays on the dispatch estimate)");
          dispatchRes = await send(base);
          text = dispatchRes.status === 204 ? "" : await dispatchRes.text().catch(() => "");
        }
        dispatchStatus = dispatchRes.status;
        if (dispatchRes.status !== 204) {
          console.error(`[ci-fix] workflow_dispatch failed (${dispatchRes.status}):`, text.slice(0, 300));
          throw new Error(`dispatch_http_${dispatchRes.status}`);
        }
        return { tokensIn: totalInputTokens, tokensOut: totalOutputTokens, actualCents: estimatedCents };
      } catch (err) { // error-ok — a non-204 or network failure releases the reservation below
        if (dispatchStatus === null) {
          console.error("[ci-fix] workflow_dispatch unreachable:", err instanceof Error ? err.name : "error");
        }
        throw err;
      }
    },
  });

  if (guarded.reason === "raw_secret_in_prompt") {
    await recordNotChecked(run, "raw_secret_in_prompt");
    return NextResponse.json(
      { ok: false, status: "not_checked", reason: "raw_secret_in_prompt", error: "ci-fix blocked: raw credential detected in dispatch metadata" },
      { status: 422 }
    );
  }

  if (dispatchStatus !== 204) {
    const reason = dispatchReason(dispatchStatus);
    await recordNotChecked(run, reason);
    return NextResponse.json(
      { ok: false, status: "not_checked", reason, error: `workflow_dispatch failed (${reason})` },
      { status: 502 }
    );
  }

  // code-quality-ok — operational status log, not debug leftover
  console.log(`[ci-fix] dispatched ai-ci-fixer-remote for ${repository} run ${runId}`);
  return NextResponse.json({ ok: true, repository, runId });
}

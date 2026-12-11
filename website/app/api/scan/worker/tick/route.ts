/**
 * Signal Bus E1 — cron-driven worker tick.
 *
 * Triggered by:
 *   1. Platform (Tallrig) scheduler (crontab / systemd timer, see docs/deploy/VAPRON-DEPLOY.md)
 *   2. Inline kick from /api/events/push and /api/webhook after enqueue
 *   3. Admin-auth'd manual trigger (for debugging)
 *
 * Responsibility:
 *   - Reclaim rows stuck in status='running' (older than the scan budget plus
 *     its overrun margin, scan-queue-store.js STUCK_RUNNING_MINUTES) via reclaimStuck
 *   - Claim the next ready row via claimNextJob (FOR UPDATE SKIP LOCKED)
 *   - Run the scan via scan-executor.runScan
 *   - On success: markDone + host-aware callback
 *       GitHub jobs → sendGithubCallback (commit status + PR comment)
 *       Gluecron jobs → sendGluecronCallback (existing Signal Bus hook),
 *         a commit status, and the same single ranked PR comment (move 7)
 *   - On failure: markFailed(willRetry). If dead-lettered, also fire
 *     a callback so neither host waits forever.
 *   - NEVER throws to Vercel — all errors are caught and returned as JSON.
 *
 * See website/app/lib/scan-worker.js for pure helpers.
 * Tests: tests/scan-worker-tick.test.js
 */

import { loggedFailure } from "@/app/lib/api-error";
import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/app/lib/db";
import { captureWorkerError } from "@/app/lib/worker-capture";
import { isAdminRequestSameOriginAsync } from "@/app/lib/admin-auth-origin";
import { runScan } from "@/app/lib/scan-executor";
import { sendGluecronCallback, retryTransient } from "@/app/lib/gluecron-callback";
import { sendGithubCallback, buildMarkdownComment, githubDeliveryOf } from "@/app/lib/github-callback";
import { getAdminOrgs } from "@/app/lib/admin-platforms";
import {
  postStatus as postGluecronStatus,
  upsertPrComment as upsertGluecronPrComment,
  gluecronWebBase,
  describeCommentUpsert,
  PR_COMMENT_MARKER,
} from "@/app/lib/gluecron-client";
import { computeGateVerdict, commitStateOf, diffScopeLead } from "@/app/lib/gate-verdict";
import { siteUrl } from "@/app/lib/site-url";
import { beat } from "@/app/lib/control/stores/heartbeats";
import { consoleSchemaState } from "@/app/lib/control/migrate";
import { enqueueJob, purgeKey, runJobs, EVENTS_PURGE_KIND, type JobSql } from "@/app/lib/control/stores/jobs";
import { recordScanBatch } from "@/app/lib/scan-telemetry-store";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { makeEstateFeed } = require("@/app/lib/estate-flywheel") as { makeEstateFeed: (deps: { recordBatch: (records: unknown[]) => Promise<{ ok: boolean; reason?: string }> }) => (job: unknown) => Promise<{ state: string }> };
import { record as recordModuleStatsRows } from "@/app/lib/control/stores/module-stats";
import { runMaintenanceTick } from "@/app/lib/maintenance-tick";
// CommonJS interop.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const scanWorker = require("@/app/lib/scan-worker");
const { makeNoCiTestRun } = require("@/app/lib/scan-worker-no-ci") as {
  makeNoCiTestRun: (o: { env: NodeJS.ProcessEnv; sql: unknown; getHost: () => string | undefined; resolveToken: (owner: string, repo: string) => Promise<string | null> }) => unknown;
};
const { withComputeDispatch } = require("@/app/lib/compute-dispatch") as { withComputeDispatch: <T>(run: T) => T };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { guardSweepCallbacks } = require("@/app/lib/estate-sweep") as { guardSweepCallbacks: (a: { queueStore: unknown; sendCallback: (args: CallbackArgs) => Promise<Delivery | void> }) => { queueStore: unknown; sendCallback: (args: CallbackArgs) => Promise<Delivery | void> } };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const queueStore = require("@/app/lib/scan-queue-store");
const { parseWorkerShardsConfig, withShardScopedClaim } = require("@/app/lib/scan-queue-fairness") as {
  parseWorkerShardsConfig: (env?: NodeJS.ProcessEnv) => { configured: boolean; ok: boolean; assignedShards: number[] | null; reason?: string };
  withShardScopedClaim: (store: unknown, opts: { assignedShards: number[] | null; env?: NodeJS.ProcessEnv }) => unknown;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const continuousStore = require("@/app/lib/continuous-subscription-store");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const usageStore = require("@/app/lib/usage-ledger");
const { resolveIsPaidScan } = require("@/app/lib/callback-resend") as {
  resolveIsPaidScan: (input: { isPaidScan?: unknown; row?: unknown; scanResult?: unknown }) => boolean;
};

const paidScanOpt = (isPaidScan: boolean): { isPaidScan: boolean } => ({ isPaidScan });

interface ClaimedJobMeta {
  host?: string;
  repository?: string;
  sha?: string;
  metadata?: unknown;
}

interface CallbackArgs {
  repository: string;
  sha: string;
  ref?: string | null;
  pullRequestNumber?: number | null;
  host?: string;
  /** public | private | "not checked": what the signed webhook stated (GT-D.7). */
  repoVisibility?: string;
  /** The GitHub App installation the signed webhook named for this job: its token writes the status and comment. */
  installationId?: number;
  scanResult: unknown;
  /** The worker re-queued this job once for a deadline-partial read: post pending, not error. */
  readRetrying?: boolean;
  /** The id Merjax sent with the event this job was queued from (validated at intake); echoed to Merjax only. */
  eventId?: string;
  /** ADR-029 (GT-F.266): fail-closed paid-scan flag propagated into verdict & callbacks. */
  isPaidScan?: boolean;
}

interface ChannelState {
  state: "delivered" | "undelivered" | "not_configured" | "skipped";
  status: number;
}

/** Three-state delivery the worker records: delivered / undelivered (with the host's status) / not_configured. */
interface Delivery {
  delivery: "delivered" | "undelivered" | "not_configured";
  status: number;
  channels?: { hook: ChannelState; commitStatus: ChannelState; prComment: ChannelState };
}

function matchingClaimedJob(job: ClaimedJobMeta | null, args: CallbackArgs): ClaimedJobMeta | null {
  if (!job) return null;
  const sameHost = (job.host || queueStore.DEFAULT_HOST) === (args.host || queueStore.DEFAULT_HOST);
  const sameRepo = String(job.repository || "").toLowerCase() === String(args.repository || "").toLowerCase();
  return sameHost && sameRepo && job.sha === args.sha ? job : null;
}

async function dispatchCallback(args: CallbackArgs, claimedJob: ClaimedJobMeta | null = null): Promise<Delivery | void> {
  const isPaidScan = resolveIsPaidScan({
    isPaidScan: args.isPaidScan,
    row: claimedJob,
    scanResult: args.scanResult,
  });
  if (args.host === "github") {
    // Pre-fetch admin orgs from the platform registry (fail-open).
    const dbAdminOrgs = await getAdminOrgs().catch(() => [] as string[]);
    // Mint a GitHub App INSTALLATION token for this specific repo. Without
    // this, sendGithubCallback only sees env PATs — so a customer who
    // installed the App (the entire free-tier flow) but configured no PAT
    // got zero commit statuses, and a Marketplace reviewer installing on
    // their own repo would see nothing post. resolveGithubToken returns the
    // env PAT if one is set (unchanged for the self-hosted path) or mints an
    // App token via the private key; null when neither is available, in
    // which case sendGithubCallback logs and skips. (KI #29.) The job's own
    // installation token comes first: the box PAT is dead (KI 112), and a
    // status written with it answered 401 on every private repo (2026-11-24).
    let appToken: string | undefined;
    const slashParts = args.repository.split("/");
    if (slashParts.length === 2) {
      try {
        const { githubCallbackToken } = await import("@/app/lib/github-app");
        const resolved = await githubCallbackToken(slashParts[0], slashParts[1], args.installationId ?? null);
        if (resolved.token) appToken = resolved.token;
      } catch (err) {
        captureWorkerError(err, "scan-worker-tick:app-token");
        console.error("[worker-tick] App token resolution failed", {
          repository: args.repository,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    // KI 196: the worker records this three-state outcome on the scan row.
    return githubDeliveryOf(await sendGithubCallback({
      repository: args.repository,
      sha: args.sha,
      pullRequestNumber: args.pullRequestNumber ?? null,
      repoVisibility: args.repoVisibility,
      scanResult: args.scanResult as object,
      readRetrying: args.readRetrying === true,
      ...paidScanOpt(isPaidScan),
      dbAdminOrgs,
      ...(appToken ? { token: appToken } : {}),
    }));
  } else {
    // JSDoc types the .js helpers' scanResult as `object`; a null result is
    // handled inside (it becomes status 'error'), so hand it an empty object.
    const scanResult = (args.scanResult ?? {}) as object;
    const hook = await sendGluecronCallback({
      repository: args.repository,
      sha: args.sha,
      ref: args.ref ?? undefined,
      pullRequestNumber: args.pullRequestNumber ?? null,
      scanResult,
      readRetrying: args.readRetrying === true,
      ...paidScanOpt(isPaidScan),
      ...(args.eventId ? { eventId: args.eventId } : {}),
    });
    let delivery: Delivery["delivery"] = hook.sent
      ? "delivered"
      : hook.reason === "missing-config" ? "not_configured" : "undelivered";
    let failedStatus = hook.sent ? 0 : (hook.status ?? 0);
    const channels: NonNullable<Delivery["channels"]> = {
      hook: { state: delivery, status: hook.status ?? (hook.sent ? 200 : 0) },
      commitStatus: { state: "skipped", status: 0 },
      prComment: { state: "skipped", status: 0 },
    };
    const parts = args.repository.split("/");
    if (parts.length === 2) {
      try {
        const verdict = computeGateVerdict(scanResult, "strict", { readRetrying: args.readRetrying === true, isPaidScan });
        const res = await retryTransient(() => postGluecronStatus( // retired-ok: existing client import
          parts[0], parts[1], args.sha, commitStateOf(scanResult, verdict), "gatetest / scan",
          `${diffScopeLead(verdict)}${verdict.reason || ""}`.slice(0, 140), "", `${siteUrl()}/scan/status`,
        ));
        if (res.status >= 200 && res.status < 300) {
          channels.commitStatus = { state: "delivered", status: res.status };
        } else {
          channels.commitStatus = { state: "undelivered", status: res.status || 0 };
          if (delivery === "delivered") delivery = "undelivered";
          failedStatus = failedStatus || res.status;
          console.warn(`[worker-tick] Host commit status for ${args.repository}@${args.sha.slice(0, 7)} → ${res.status}`);
        }
      } catch (err) { // error-ok — the gate_runs hook already carried the verdict
        channels.commitStatus = { state: "undelivered", status: 0 };
        if (delivery === "delivered") delivery = "undelivered";
        console.warn("[worker-tick] Host commit status failed:", err instanceof Error ? err.message : String(err));
      }
      if (args.readRetrying !== true && typeof args.pullRequestNumber === "number" && args.pullRequestNumber > 0) {
        const prRes = await postGluecronPrComment(parts[0], parts[1], args.pullRequestNumber, args.repository, args.sha, scanResult, isPaidScan); // retired-ok: existing helper
        channels.prComment = { state: prRes.ok ? "delivered" : "undelivered", status: prRes.status };
        if (!prRes.ok) {
          if (delivery === "delivered") delivery = "undelivered";
          failedStatus = failedStatus || prRes.status;
        }
      }
    }
    return { delivery, status: delivery === "delivered" ? (channels.hook.status || 200) : failedStatus, channels };
  }
}

/** The gate comment on a PR. Never throws; the outcome is logged and returned for channel tracking. */
async function postGluecronPrComment( // retired-ok: existing helper name
  owner: string,
  repo: string,
  prNumber: number,
  repository: string,
  sha: string,
  scanResult: object,
  isPaidScan = false,
): Promise<{ ok: boolean; status: number }> {
  try {
    const body = buildMarkdownComment(repository, sha, scanResult, `${siteUrl()}/scan/status`, "strict", {
      webBase: gluecronWebBase(), // retired-ok: existing client export
      host: "gluecron", // retired-ok: existing host identifier
      ...paidScanOpt(isPaidScan),
    });
    const result = await upsertGluecronPrComment(owner, repo, prNumber, body, "", PR_COMMENT_MARKER, "gluecron"); // retired-ok: existing client export
    const line = `[worker-tick] Host PR comment ${repository}#${prNumber}: ${describeCommentUpsert(result)}`;
    if (result.ok) console.log(line);
    else console.warn(line);
    return { ok: Boolean(result.ok), status: result.status ?? (result.ok ? 200 : 0) };
  } catch (err) { // error-ok — the hook and the commit status already carried the verdict
    console.warn("[worker-tick] Host PR comment failed:", err instanceof Error ? err.message : String(err));
    return { ok: false, status: 0 };
  }
}

export async function POST(req: NextRequest) {
  try {
    // Vercel cron invocations authenticate with `Authorization: Bearer
    // <CRON_SECRET>` — the platform never sends a custom header. The
    // x-vercel-cron-secret header is our own convention, sent only by the
    // internal inline kicks (events-push.js, github-events.js). Accept both;
    // before this, setting CRON_SECRET (fail-closed, KI #57e) would have
    // 401'd every real Vercel cron tick and silently stopped the queue.
    const authHeader = req.headers.get("authorization") || "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
    const cronHeader = req.headers.get("x-vercel-cron-secret") || bearer || null;
    const isAdmin = await isAdminRequestSameOriginAsync(req);

    const authed = scanWorker.isAuthorisedTick({
      cronHeader,
      isAdmin,
      env: process.env,
    });
    if (!authed) {
      return NextResponse.json({ error: "unauthorised" }, { status: 401 });
    }

    const workerShards = parseWorkerShardsConfig(process.env);
    if (workerShards.configured && !workerShards.ok) {
      return NextResponse.json(
        { ok: false, state: "not_checked", code: "invalid_worker_shards", reason: loggedFailure("scan-worker-tick:worker-shards", workerShards.reason || "invalid worker shards", "invalid worker shard configuration") },
        { status: 503 },
      );
    }

    let sql;
    try {
      sql = getDb();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "db not configured";
      return NextResponse.json({ error: msg }, { status: 503 });
    }

    // Self-heal the queue schema before touching it. `ensureScanQueueTable` is
    // idempotent (CREATE TABLE IF NOT EXISTS + ADD COLUMN IF NOT EXISTS), but
    // until 2026-08-05 it was only called from /api/db/init and the GitHub
    // callback — never from the worker. Production's scan_queue predated the
    // dual-host `host` column, so every tick died with
    // `column q.host does not exist` and returned {"ok":false} with HTTP 200.
    // Nothing drained the queue, which made the Marketplace listing's core
    // promise — "scans run on every push" — false in production: a reviewer
    // would install, push, and see nothing happen. The enqueue path migrates
    // itself; the consume path must too, or a schema change silently breaks
    // exactly the half nobody watches.
    try {
      await queueStore.ensureScanQueueTable(sql);
    } catch (err) {
      // The schema is owned by the migration runner (ADR-003). A tick that cannot check it
      // claims and fails nothing: it reports not_checked with no further statement.
      if ((err as { code?: string } | null)?.code === "schema_not_checked") {
        return NextResponse.json({ ok: false, state: "not_checked", code: "schema_not_checked", reason: (err as Error).message }, { status: 503 });
      }
      // error-ok — any other ensure failure must not stop a tick that might still drain older rows
      console.error("[scan-worker/tick] schema ensure failed (continuing):", err);
      captureWorkerError(err, "scan-worker-tick:schema-ensure");
    }

    // Ticks do not migrate (ADR-015 A06). The console schema is asserted by one read-only,
    // lock-free, time-bounded check; when it is behind or unreadable, scans are claimed and run
    // exactly as before and heartbeats, jobs and events are skipped (`console: not_checked`).
    const consoleState = await consoleSchemaState(sql);
    const consoleOk = consoleState.state === "ok";
    const eventsReport = { written: 0, dropped: 0, reason: null as string | null, tripped: false, skipped: 0, skippedReason: null as string | null };
    const migrateDeps = { ensureMigrated: async () => ({ state: consoleState.state, reason: (consoleState as { reason?: string }).reason, applied: [] }) };

    // A nightly-sweep job is GateTest's own scan of the owner's repos: its verdict stays in
    // scan_queue and no host callback is sent for it (the host never requested it).
    const baseQueueStore = workerShards.configured && workerShards.ok
      ? withShardScopedClaim(queueStore, { assignedShards: workerShards.assignedShards, env: process.env })
      : queueStore;
    const eventQueueStore = consoleOk ? queueStore.withQueueEvents(baseQueueStore, eventsReport) : baseQueueStore;
    let claimedJob: ClaimedJobMeta | null = null;
    const trackedQueueStore = {
      ...eventQueueStore,
      claimNextJob: async (...a: unknown[]) => {
        const job = await eventQueueStore.claimNextJob(...a);
        claimedJob = job || null;
        return job;
      },
      ...(typeof eventQueueStore.claimNextJobOutcome === "function"
        ? {
            claimNextJobOutcome: async (...a: unknown[]) => {
              const out = await eventQueueStore.claimNextJobOutcome(...a);
              claimedJob = (out && out.job) || null;
              return out;
            },
          }
        : {}),
    };
    const guarded = guardSweepCallbacks({
      queueStore: trackedQueueStore,
      sendCallback: (args: CallbackArgs) => dispatchCallback(args, matchingClaimedJob(claimedJob, args)),
    });
    const result = await scanWorker.runWorkerTick({
      sql,
      queueStore: guarded.queueStore,
      // GT-3.2: broker dispatch; unset broker or snapshot => local run labelled NOT CHECKED.
      runScan: withComputeDispatch(runScan),
      sendCallback: guarded.sendCallback,
      continuousStore,
      usageStore,
      recordModuleStats: (scanId: string, modules: unknown[]) =>
        recordModuleStatsRows(sql, scanId, modules as Parameters<typeof recordModuleStatsRows>[2]),
      recordEstateTelemetry: makeEstateFeed({ recordBatch: recordScanBatch }),
      // GT-C.34: no-CI microVM test run for PR scans; each missing prerequisite reads NOT CHECKED with its reason.
      noCiTestRun: makeNoCiTestRun({
        env: process.env,
        sql,
        getHost: () => (claimedJob as ClaimedJobMeta | null)?.host,
        resolveToken: async (owner: string, repo: string) => {
          const { githubCallbackToken } = await import("@/app/lib/github-app");
          return (await githubCallbackToken(owner, repo, null)).token || null;
        },
      }),
    });

    // Mission Control S0: the tick's own heartbeat. A failed write never
    // changes the tick's outcome; it is reported as persistence: not_checked.
    const heartbeat = await beat(sql, "worker_tick", result && result.ok === false ? "error" : "ok", {
      ran: (result as { ran?: unknown })?.ran ?? null,
    }, migrateDeps);

    // Long admin work (control_jobs) is drained after the scans, bounded; a throw here never
    // turns a tick that already ran scans into an error. The hourly outbox purge is one such job.
    let jobs: unknown = { state: "not_checked", reason: "console schema not asserted" };
    if (consoleOk) {
      try {
        await enqueueJob(sql as unknown as JobSql, { kind: EVENTS_PURGE_KIND, dedupeKey: purgeKey(), actor: "system" });
        jobs = await runJobs(sql as unknown as JobSql, undefined, { worker: "worker_tick" });
      } catch (err) { // error-ok — reported in the response; the scan result is already decided
        jobs = { state: "not_checked", reason: loggedFailure("worker-tick", err, "job drain failed") };
      }
    }
    // GT-4.1 + GT-4.2: throttled daily retention purge (8d scan_queue floor + support purge) & hot-row slimming.
    let maintenance: unknown = { ran: false, status: "NOT CHECKED", reason: "maintenance skipped" };
    try {
      maintenance = await runMaintenanceTick({ sql, env: process.env });
    } catch (err) { // error-ok — maintenance never turns a completed scan tick into an error
      maintenance = { ran: false, status: "NOT CHECKED", reason: loggedFailure("worker-tick", err, "maintenance tick failed") };
    }
    const persistence = (result as { persistence?: unknown })?.persistence ?? heartbeat;
    return NextResponse.json({ ...result, persistence, heartbeat, jobs, maintenance, console: consoleState, events: consoleOk ? (eventsReport.dropped > 0 ? { state: "not_checked", ...eventsReport } : { state: "ok", ...eventsReport }) : { state: "not_checked", reason: "console schema not asserted" } }, { status: 200 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "worker tick crashed";
    console.error("[scan-worker/tick] crashed:", msg);
    captureWorkerError(err, "scan-worker-tick:crashed");
    return NextResponse.json({ ok: false, error: msg }, { status: 200 });
  }
}

/**
 * GET must DRAIN THE QUEUE, not describe it.
 *
 * This used to return a self-documenting JSON blob and do no work. That is
 * the same invisible failure as the 405 on /api/watches/tick, only quieter:
 * Vercel's built-in cron issues GET — and this endpoint's own response
 * listed a cron platform as its first trigger — so the scheduler received a
 * cheerful `{"ok":true}` on every tick while the queue drained nothing. A
 * 200 is the one status nobody investigates.
 *
 * `tests/cron-endpoint-methods.test.js` did not catch it because it asserted
 * both methods were EXPORTED, not that either did the work. Strengthened
 * alongside this fix. Found 2026-07-28 by the readiness probe.
 */
export async function GET(req: NextRequest) {
  return POST(req);
}

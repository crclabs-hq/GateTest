import { NextResponse } from "next/server";
import { siblingUrlMap } from "@/app/lib/platform-siblings";
import { getDb } from "@/app/lib/db";

// These helpers are CommonJS .js modules (shared with scripts/ outside the
// Next app); a namespace import gives the bundler interop without an inline
// lint disable.
import * as tallrigPushEventStore from "@/app/lib/tallrig-push-event-store";
import * as pullDeployStatus from "@/app/lib/pull-deploy-status";
import * as engineBuild from "@/app/lib/engine-build";
// The one definition of the patch clocks (engine and site share it; no website copy).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { liveMemoryBudget } = require("../../lib/scan-memory-live") as { liveMemoryBudget: () => Record<string, number | boolean | string | null> };
import * as patchSla from "../../../../src/core/patch-sla";
import * as deployLag from "../../../../src/core/deploy-lag";
import * as dbHealth from "@/app/lib/db-health";
import * as scanQueueHealth from "@/app/lib/scan-queue-health";
import * as schemaStatus from "@/app/lib/migrate/status";
import * as migrateAdapter from "@/app/lib/migrate/adapter";
import { readConsoleSchemaStatus } from "@/app/lib/control/migrate";
import type { Sql as ControlSql } from "@/app/lib/control/contracts";
import { readPlatformHealth } from "@/app/lib/platform-health-read";
import * as estateIntakeStore from "@/app/lib/estate-intake-store";

// The build stamp comes from the ONE definition every surface imports
// (app/lib/engine-build.js), read per request: the real git SHA baked at
// build time makes a STALE deploy obvious (it won't match main's tip), and a
// web-scan result's `build` is this same value, so a report's provenance
// always names the commit this endpoint names (onboarding PR 13). This route
// used to read GIT_COMMIT once at module load, and on 2026-10-08 the live
// site reported two different commits for one deploy.
const PRODUCT = "gatetest" as const;

// Sibling URLs come from ONE registry shared with the admin health
// aggregator (app/lib/platform-siblings.js). They used to be written out
// here as literals; the platform entry (then Vapron) advertised a site-host
// `/api/platform-status` URL long after that path was measured at 404 and
// corrected in the admin copy — this map is how other products discover the
// platform, so it was handing them a dead URL. Resolved per-request, not at module load, so a deployment can
// repoint a sibling with an env var without a rebuild.

export const dynamic = "force-dynamic";

export async function GET() {
  // No `deployedBy` field exists on this response for a Tallrig push event
  // to populate (issue #672) — this is the closest fit instead: the sha of
  // the most recent `deploy.finished` event Tallrig has sent us, or null
  // until one has been received. Read is best-effort; a store error here
  // must never turn a healthy platform-status response into a 500.
  let lastTallrigDeploy = null;
  try {
    lastTallrigDeploy = tallrigPushEventStore.lastTallrigDeploy();
  } catch {
    // not checked — the store had a problem; the rest of this response is
    // still accurate, so it ships without the field rather than failing.
  }

  // The box's own deploy status (issue #706) — scripts/deploy/pull-deploy.sh
  // writes this on every tick. readLastPullDeploy() is contracted never to
  // throw (a missing, unreadable or malformed file comes back as
  // `result: "unknown"` with the reason; tests/pull-deploy-status.test.js
  // proves each case), so no catch is needed here — a catch that could only
  // hold a comment would hide a broken contract instead of handling it.
  const lastPullDeploy = pullDeployStatus.readLastPullDeploy();
  const { version, commit, builtAt } = engineBuild.buildStamp();

  // GT-F.121: oldest open transaction age + scan_queue vacuum health & archival posture.
  // Three-state: a missing database or a denied read is `checked: false` / `NOT CHECKED`.
  let oldestTransaction: { checked: boolean; seconds?: number; warn?: boolean; reason?: string };
  try {
    oldestTransaction = await Promise.race([
      dbHealth.readOldestTransactionAge(getDb()),
      new Promise<{ checked: false; reason: string }>((resolve) =>
        setTimeout(() => resolve({ checked: false, reason: "not checked: database read timed out" }), 2500),
      ),
    ]);
  } catch {
    oldestTransaction = { checked: false, reason: "not checked: no database connection" };
  }
  let queueVacuum;
  try {
    queueVacuum = await Promise.race([
      scanQueueHealth.readQueueVacuumHealth(getDb(), { oldestTransaction }),
      new Promise((resolve) =>
        setTimeout(() => resolve({ checked: false, status: "NOT CHECKED", reason: "not checked: vacuum read timed out" }), 2500),
      ),
    ]);
  } catch {
    queueVacuum = { checked: false, status: "NOT CHECKED", reason: "not checked: no database connection" };
  }

  // ADR-003 stage 3: the applied schema version against the newest migration this
  // build carries. One cached ledger read; readSchemaStatus never runs DDL and
  // never throws (an unreachable database is status "not_checked" with the reason).
  const schema = await schemaStatus.readSchemaStatus({
    getAdapter: () => migrateAdapter.fromSql(getDb()),
  });

  // ADR-015 section 8.4: the console migrations the deploy applied, beside `schema`. Read-only,
  // never throws; a fixed-vocabulary reason, never a driver message or a path.
  const consoleSchema = await readConsoleSchemaStatus(() => getDb() as unknown as ControlSql);
  // GT-S.18 (Doctrine 15): days behind the Node and Postgres patch floors. No network here:
  // the floors file is regenerated nightly; a missing or stale one reads not_checked.
  // readPatchBlock never throws (an unreadable server_version is postgres not_checked).
  let patchSql = null;
  try {
    patchSql = getDb();
  } catch {
    // not checked — no database connection: postgres reads not_checked below, node is still judged.
  }
  const patch = await patchSla.readPatchBlock({ sql: patchSql });
  // `healthy` is derived, never typed (AUDIT-4), by the ONE reader shared with /api/status
  // (lib/platform-health-read.ts): the required deep-health checks and the backups, by the
  // rule in lib/platform-health.js. A read that cannot be made is "cannot tell", which is not
  // healthy. The deploy scripts read only `commit` and the HTTP status from this document,
  // never `healthy` (tests/platform-status-healthy.test.js).
  const { backups, selfScan, healthy, healthReasons, healthNotes } = await readPlatformHealth({ sql: patchSql, commit, builtAt });

  const deploy = await readDeploy(commit);
  const estate = await readEstateStatus(patchSql);

  return NextResponse.json(
    {
      product: PRODUCT,
      version,
      commit,
      builtAt,
      healthy,
      healthReasons,
      healthNotes,
      timestamp: new Date().toISOString(),
      siblings: siblingUrlMap(),
      lastTallrigDeploy,
      lastPullDeploy,
      // Deploy lag: is this build on Merjax main? ok / behind (main green 30+ min and we differ) /
      // not_checked (a source unreadable). Computed per request, never held in memory.
      deploy,
      // ADR-009: ok / stale / failed / not_checked from the box's backup
      // health files; never throws (a missing file is not_checked).
      backups,
      selfScan,
      // ADR-027 (GT-F.240): 26h daily estate full-scan freshness across owned repos.
      // green / red / not_checked; never throws or blocks deploys.
      estate,
      patch,
      // The memory budget as this box really is (scan-memory-live.js): the process's own cgroup limits, the web RSS, the engine
      // child heap and concurrency, whether the configured budget holds (true, false, not_checked) and whether the unit file
      // with the expected limits is applied (unitApplied). Never throws.
      memory: readMemoryBudget(),
      database: { oldestTransaction },
      schema,
      consoleSchema,
      queueVacuum,
    },
    {
      headers: {
        "cache-control": "no-store",
        "access-control-allow-origin": "*",
      },
    },
  );
}

/** The live memory budget (scan-memory-live.js), or not_checked when it cannot be computed: a status read never fails on it. */
function readMemoryBudget() {
  try {
    const m = liveMemoryBudget();
    return {
      cgroupMaxMb: m.cgroupMaxMb, cgroupHighMb: m.cgroupHighMb, webRssMb: m.webRssMb, webHeapLimitMb: m.webHeapLimitMb,
      childHeapMb: m.childHeapMb, concurrent: m.concurrent, plannedPeakMb: m.plannedPeakMb, slots: m.slots,
      holds: m.holds, unitApplied: m.unitApplied,
    };
  } catch {
    return { holds: "not_checked" as const, unitApplied: "not_checked" as const };
  }
}

/**
 * `deploy` for the status document: `live` is this build's own stamp, `main` Merjax's head. The Merjax
 * reads carry a 60 s Next data-cache hint (no in-memory state) and the whole read a 1.8 s ceiling.
 * Never throws: any failure is `not_checked` with the reason.
 */
async function readDeploy(commit: string) {
  try {
    const own = commit && commit !== "unknown" ? commit : null;
    if (!own) return { live: null, main: null, behind_minutes: null, state: "not_checked" as const, reason: "no_build_stamp" };
    const r = await Promise.race([
      deployLag.readDeployLag({
        // The build stamp is the live commit: no self-fetch of this very route.
        liveCommit: own,
        init: { next: { revalidate: 60 } },
        timeoutMs: 1800,
      }),
      new Promise<{ state: "not_checked"; live: string; main: null; behind_minutes: null; code: string }>((resolve) =>
        setTimeout(() => resolve({ state: "not_checked", live: own, main: null, behind_minutes: null, code: "timeout" }), 1900),
      ),
    ]);
    return { live: r.live, main: r.main, behind_minutes: r.behind_minutes, state: r.state, reason: r.code };
  } catch {
    return { live: null, main: null, behind_minutes: null, state: "not_checked" as const, reason: "unreadable" };
  }
}

/** ADR-027 26h estate full-scan freshness (`green` | `red` | `not_checked`). Never throws. */
async function readEstateStatus(sql: unknown) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      estateIntakeStore.readEstateFreshness({ sql }),
      new Promise((resolve) => {
        timer = setTimeout(
          () => resolve({ status: "not_checked", checked: false, healthy: false, freshHours: estateIntakeStore.ESTATE_FRESH_HOURS, reason: "intake_store_timeout", platforms: [], staleRepos: [] }),
          2000,
        );
      }),
    ]);
  } catch {
    return { status: "not_checked", checked: false, healthy: false, freshHours: estateIntakeStore.ESTATE_FRESH_HOURS, reason: "intake_store_unreadable", platforms: [], staleRepos: [] };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

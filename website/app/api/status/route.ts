/**
 * Config-readiness probe — GET /api/status
 *
 * The "why isn't the site going?" endpoint, for operators. Unlike
 * /api/admin/health (which needs an admin session + makes real network
 * calls, so it's useless when auth itself is misconfigured), this endpoint
 * for an AUTHENTICATED caller:
 *   - needs NO session cookie, NO network beyond the queue-depth block
 *     (2026-08-18 audit advancement #11, which races the database against a
 *     2s timeout and degrades to an error string — never a hang, never a 500);
 *   - returns booleans and variable NAMES — never a secret value, never a
 *     key, never a connection string.
 *
 * It answers one question: is the deployed environment configured well enough
 * for the core user flows (scan, auth, payment) to work? If `ready` is false,
 * `missing_required` lists exactly which required vars to set.
 *
 * GT-02 (outside reviewer, 2026-09-26): this used to be the answer for EVERY
 * caller, unauthenticated — a reconnaissance map of exactly which secrets a
 * live deployment is missing, by name, with the hint of what depends on each
 * one. Operator detail (variable names, Stripe mode, queue depth, platform
 * pointing) now requires an admin session OR `Authorization: Bearer
 * $CRON_SECRET` (see isAuthorisedTick, shared with scan/worker/tick). Every
 * other caller gets `{ ok, alive, ready, healthy, healthReasons, healthNotes,
 * version, commit, checked_at }` — enough to know the deploy is up and which
 * commit is live, nothing an attacker can act on. GATETEST_STATUS_TOKEN
 * (below) still exists as a total lock in front of BOTH bodies, for an
 * operator who wants /api/status dark entirely.
 *
 * THREE DIFFERENT QUESTIONS, THREE FIELDS (2026-11-22: this route said
 * `healthy: true` while /api/platform-status said false and the AI check was
 * down; one product, two answers):
 *   - `alive` (and the legacy `ok`): this process answered. Always true here.
 *     It never depends on a third party, so a deploy or load check that only
 *     needs "is it serving" cannot fail because a provider rejected a key.
 *   - `ready`: the deployment's required variables are present and real
 *     (env-catalogue.js ready()). Drives the HTTP status (200 / 503), which is
 *     what the deploy smoke reads, so it does not flap on a provider outage.
 *   - `healthy`, `healthReasons`, `healthNotes`: the platform health verdict,
 *     the SAME computePlatformHealth result /api/platform-status serves, read
 *     by the same function (lib/platform-health-read.ts, one 30 s cache).
 *     Anything not measured reads false with a reason, never true.
 */

import { NextRequest, NextResponse } from "next/server";
// The build stamp: one definition, read per request (onboarding PR 13).
import * as engineBuild from "@/app/lib/engine-build";
import { isAdminRequestAsync } from "@/app/lib/admin-auth";
import { adminSigninPosture } from "@/app/lib/admin-signin-posture";
// The ONE reader of the health verdict, shared with /api/platform-status.
import { readPlatformHealth } from "@/app/lib/platform-health-read";
const { findPlaceholders } = require("@/app/lib/env-placeholder");
// Which brand the platform variables are pointed at (Vapron → Tallrig rename,
// Craig 2026-09-14): names only, so the readiness card shows a flipped
// box as flipped. Requested by the platform side.
const { platformPointing } = require("@/app/lib/platform-config");
// Same authorisation the worker tick route uses (scan/worker/tick/route.ts)
// — imported, not re-implemented, so "who may see operator detail" has one
// definition (Doctrine #4).
const { isAuthorisedTick } = require("@/app/lib/scan-worker");
// What the rate limiters count in (shared database / per instance / not
// checked): one definition, next to the limiter wiring it describes (GT-F.85).
const { limiterPosture } = require("@/app/lib/db-rate-limit");
const { salesPaused } = require("@/app/lib/sales-pause") as {
  salesPaused: (env?: Record<string, string | undefined>) => boolean;
};

const hasCriticalHealthFailure = (reasons: string[]): boolean =>
  reasons.includes("deep_db_not_ok") || reasons.includes("deep_health_unreadable");

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// The catalogue — REQUIRED / IMPORTANT / OPTIONAL / ALIASES and isSet() —
// lives in app/lib/env-catalogue.js since 2026-09-30, so plain CommonJS (the
// admin secrets panel, the test suite, the catalogue drift test) can read the
// same definition this route answers from (Doctrine #4). Nothing is exported
// from here but route fields: the admin Overview reads the catalogue directly
// (a route module's extra exports fail the webpack build's route type check).
const catalogue = require("@/app/lib/env-catalogue") as {
  REQUIRED: Array<{ name: string; why: string }>;
  IMPORTANT: Array<{ name: string; why: string }>;
  OPTIONAL: string[];
  isSet: (name: string, env: Record<string, string | undefined>) => boolean;
  catalogueEntries: () => Array<{ name: string; tier: string }>;
  ready: (env: Record<string, string | undefined>) => { ready: boolean; total: number; missing: Array<{ name: string; why: string }> };
  catalogueId: (name: string) => string;
  functionOf: (name: string) => string | null;
};

// Vars whose absence BREAKS a core user flow (scan / auth / payment).
const REQUIRED: Array<{ name: string; why: string }> = catalogue.REQUIRED;
// Vars whose absence DEGRADES a feature but doesn't break the core flow.
const IMPORTANT: Array<{ name: string; why: string }> = catalogue.IMPORTANT;
// Purely optional integrations.
const OPTIONAL: string[] = catalogue.OPTIONAL;

// A variable holding documentation filler is NOT set — catalogue.isSet()
// counts a value only when inspectEnvValue() says it is real, so `ready` is
// never a presence check again (the 2026-08-31 GATETEST_PRIVATE_KEY incident;
// see app/lib/env-catalogue.js).
function isSet(name: string): boolean {
  return catalogue.isSet(name, process.env as Record<string, string | undefined>);
}

/** The health verdict fields, read once by the one shared reader; never throws. */
async function healthFields(commit: string, builtAt: string | null) {
  let sql: unknown = null;
  try {
    sql = (require("@/app/lib/db") as { getDb: () => unknown }).getDb();
  } catch {
    // not checked: no database connection; the self-scan note reads not_checked.
  }
  const { healthy, healthReasons, healthNotes } = await readPlatformHealth({ sql, commit, builtAt });
  return { healthy, healthReasons, healthNotes };
}

export async function GET(req: NextRequest) {
  // Optional lock: only enforced if the operator sets GATETEST_STATUS_TOKEN.
  const gate = process.env.GATETEST_STATUS_TOKEN;
  if (gate) {
    const token = new URL(req.url).searchParams.get("token") || "";
    if (token !== gate) {
      return NextResponse.json({ error: "forbidden" }, { status: 403 });
    }
  }

  // GT-02 (outside reviewer, 2026-09-26, unauthenticated crawl of gatetest.io):
  // this route used to hand ANY caller the names of missing secrets, the
  // "why" hints, Stripe mode, queue depth and platform.pointed_at — a
  // reconnaissance map. Operator detail below is now gated the same way the
  // worker tick accepts a trusted caller (scan/worker/tick/route.ts): an
  // admin session, or `Authorization: Bearer $CRON_SECRET` (the same secret
  // the tick routes already require). Anyone else gets a minimal, honest
  // body — no env var name, no provider, no queue count, no platform
  // pointing ever appears in it.
  const authHeader = req.headers.get("authorization") || "";
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
  const cronHeader = req.headers.get("x-vercel-cron-secret") || bearer || null;
  const authed = isAuthorisedTick({ cronHeader, isAdmin: await isAdminRequestAsync(req), env: process.env });

  if (!authed) {
    // The same catalogue.ready() as the full body below (and as the
    // /admin/health self-test) — only the verdict is exposed, never which
    // variable or why.
    const env = process.env as Record<string, string | undefined>;
    const ready = catalogue.ready(env).ready;
    const paused = salesPaused(env);
    const stamp = engineBuild.buildStamp();
    const { healthy, healthReasons, healthNotes } = await healthFields(stamp.commit, stamp.builtAt);
    const statusOk = ready && !hasCriticalHealthFailure(healthReasons);
    return NextResponse.json(
      {
        ok: true,
        alive: true,
        ready,
        salesPaused: paused,
        healthy,
        healthReasons,
        healthNotes,
        version: stamp.version,
        commit: stamp.commit,
        checked_at: new Date().toISOString(),
      },
      { status: statusOk ? 200 : 503 },
    );
  }

  // Everything below is the authenticated, full operator body. Vendor-named
  // variables are reported under their console id (env-catalogue.js
  // catalogueId — the ONE namer: the admin Overview and /admin/secrets/<id>
  // use the same id), so the response never says which AI provider the engine
  // uses; the entry (and its `why`) stays so the readiness probe still fails
  // on it. Was a route-private regex rename of both vendor keys to one shared
  // label: the Overview called the same missing key AI_API_KEY, and the
  // label's /admin/secrets/<label> page resolved to nothing (review of
  // Gluecron #6490).
  const publicName = (name: string) => catalogue.catalogueId(name);
  // One definition of Ready (env-catalogue.js ready()), shared with /admin/health.
  const verdict = catalogue.ready(process.env as Record<string, string | undefined>);
  const missing = verdict.missing.map((v) => ({ name: publicName(v.name), why: v.why }));
  const importantMissing = IMPORTANT.filter((v) => !isSet(v.name)).map((v) => ({ name: publicName(v.name), why: v.why, function: catalogue.functionOf(v.name) }));
  const optionalMissing = catalogue.catalogueEntries().filter((e) => e.tier === "optional" && !isSet(e.name)).map((e) => publicName(e.name));

  // PRESENT-BUT-FAKE. `isSet` only asks "length > 0", which is how
  // GATETEST_PRIVATE_KEY sat in production holding the literal documentation
  // example ("-----BEGIN RSA PRIVATE KEY-----\n...(all the base64 lines)...")
  // while every dashboard reported green and GitHub App auth was dead.
  // A variable that is set to filler is worse than one that is unset, because
  // every other guard here is looking for absence.
  const placeholders = findPlaceholders(
    [
      ...REQUIRED.map((v) => v.name),
      ...IMPORTANT.map((v) => v.name),
      ...OPTIONAL,
      // Not in the lists above, but the credential whose fake value caused the
      // incident — the App auth path fails silently without it.
      "GATETEST_PRIVATE_KEY",
      "GATETEST_APP_ID",
      "GITHUB_TOKEN",
      "GITHUB_WEBHOOK_SECRET",
    ],
    process.env as Record<string, string | undefined>,
  );

  // Stripe mode — while sales are paused (Boss Rule 1, GATETEST_SALES_PAUSED !== "0"),
  // checkout is off by design so report "paused" honestly without a false outage warning.
  // When live sales are open, test keys in production mean real cards fail (ROADMAP #3).
  const paused = salesPaused(process.env as Record<string, string | undefined>);
  const stripeKey = process.env.STRIPE_SECRET_KEY || "";
  const stripeMode = paused
    ? "paused"
    : stripeKey.startsWith("sk_live_")
      ? "live"
      : stripeKey.startsWith("sk_test_")
        ? "test"
        : stripeKey
          ? "unknown"
          : "unset";
  const inProduction =
    process.env.VERCEL_ENV === "production" || process.env.NODE_ENV === "production";
  const stripeWarning =
    !paused && inProduction && stripeMode === "test"
      ? "Stripe is in TEST mode in production — real customer cards will fail. Swap to sk_live_ keys."
      : null;

  const ready = verdict.ready;
  const stamp = engineBuild.buildStamp();
  const health = await healthFields(stamp.commit, stamp.builtAt);
  const statusOk = ready && !hasCriticalHealthFailure(health.healthReasons);

  // Queue posture (advancement #11: "queue depth on /api/status") — the
  // number that says whether pushes are actually being scanned. Bounded:
  // the DB read races a 2s timeout so this probe keeps its can't-hang
  // promise; any failure degrades to an error string.
  //
  // GT-3.15: `queue.slots` is the hosted-scan capacity read (scan-queue-store
  // readSlotUsage, the ONE definition the admin Overview shares): slots held
  // out of the cap N, the oldest heartbeat age, due jobs deferred at the cap,
  // and a `state` that tells a busy queue at the cap ("at_cap") from a slot
  // held by a dead worker ("dead_worker"). A read that did not answer is
  // `{ checked: false, reason }` — never zeros. When the whole queue read
  // fails, the slots say so too instead of being silently absent.
  let queue: Record<string, unknown>;
  // True only when the database answered the read above; the limiter posture
  // below reads it (a configured but silent store is "not checked", not "shared").
  let storeReachable = false;
  try {
    const { getDb } = require("@/app/lib/db") as { getDb: () => unknown };
    const queueStore = require("@/app/lib/scan-queue-store") as {
      getQueueStats: (sql: unknown) => Promise<Record<string, unknown>>;
    };
    queue = (await Promise.race([
      queueStore.getQueueStats(getDb()),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("queue stats timed out (2s)")), 2000)),
    ])) as Record<string, unknown>;
    storeReachable = true;
  } catch (err) {
    console.error("[api/status] queue stats unavailable:", err instanceof Error ? err.message : String(err));
    queue = { error: "queue stats unavailable", slots: { checked: false, reason: "not checked: the queue read failed" } };
  }

  return NextResponse.json(
    {
      alive: true,
      ready,
      salesPaused: paused,
      ...health,
      queue,
      // GT-F.85: "per_instance" (degraded) when DATABASE_URL is empty — the
      // DB-backed limiters then count in each process; "shared" only when the
      // database answered; otherwise "not_checked". State and a sentence, no values.
      rate_limiter: limiterPosture({ env: process.env, storeReachable }),
      // The headline: what to fix, by name, no values.
      missing_required: missing.map((v) => ({ name: v.name, why: v.why })),
      missing_important: importantMissing.map((v) => ({ name: v.name, why: v.why, function: v.function })),
      // Set, but not real. Never echoes the value — only the name and why it
      // cannot be genuine.
      invalid_placeholders: placeholders.map((p: { name: string; reason: string }) => ({ ...p, name: publicName(p.name), function: catalogue.functionOf(p.name) })),
      missing_optional: optionalMissing,
      stripe: { mode: stripeMode, paused, warning: stripeWarning },
      // Brand each platform variable resolves from (tallrig / legacy),
      // independent of one another — no values, no pre-rename names.
      platform: platformPointing(process.env),
      // Who can open /admin: booleans and a sentence, never an address or login.
      adminAllowlist: adminSigninPosture(process.env),
      environment: process.env.VERCEL_ENV || process.env.NODE_ENV || "unknown",
      // Present-count so a healthy deploy reads cleanly.
      summary: {
        required_set: verdict.total - missing.length,
        required_total: verdict.total,
        important_set: IMPORTANT.length - importantMissing.length,
        important_total: IMPORTANT.length,
      },
      note: "Booleans + variable names only — no secret values are ever returned.",
      generated_at: new Date().toISOString(),
    },
    { status: statusOk ? 200 : 503 },
  );
}

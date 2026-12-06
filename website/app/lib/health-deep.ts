/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS helpers shared with scripts/ outside the Next app (as in the route this was moved from) */
/**
 * The deep-health probes and their cached results, shared by GET /api/health/deep
 * (all five checks) and GET /api/platform-status (the three REQUIRED ones, so the
 * status document can say `healthy` from the same readings and never from a
 * constant). Moved here from the deep route unchanged (AUDIT-4): a Next route
 * file cannot export anything but its handlers. The verdict rules live in
 * lib/health-composite.js; this file only gathers the readings.
 */

import { unstable_cache } from "next/cache";
import { getDb } from "@/app/lib/db";
import { freshReading } from "@/app/lib/fresh-reading";

const composite = require("@/app/lib/health-composite") as {
  AI_RECENT_HOURS: number;
  judgeAi: (i: { keyConfigured: boolean; byok?: boolean; provider: "alive" | "dead" | "cannot-tell"; lastCallAt?: string | null; now?: number }) => Reading;
  HEALTH_TTL_SECONDS: number;
  runChecks: (
    probes: Record<string, () => Promise<Reading>>,
    opts: { timeouts: Record<string, number>; onTimeout: Record<string, string>; onError: Record<string, string> },
  ) => Promise<Results>;
  composeHealth: (results: Record<string, unknown>) => Verdict;
  httpStatusOf: (verdict: Verdict) => number;
};
const catalogue = require("@/app/lib/env-catalogue") as { serverAiOff: (env: Record<string, string | undefined>) => boolean };
const { inspectEnvValue } = require("@/app/lib/env-placeholder") as {
  inspectEnvValue: (name: string, value: string) => { ok: boolean };
};
const { getQueueStats } = require("@/app/lib/scan-queue-store") as {
  getQueueStats: (sql: unknown) => Promise<QueueStats>;
};
const { driverFor } = require("@/app/lib/db-driver") as { driverFor: (url: string) => string };
const { probeFreshConnection, redactDbError } = require("@/app/lib/db-fresh-connect") as {
  probeFreshConnection: (url: string) => Promise<{ ok: boolean; message?: string }>;
  redactDbError: (err: unknown, url: string) => string;
};
const publicStatus = require("@/app/lib/public-status") as {
  formatAge: (ms: number) => string;
  _mappers: {
    mapHostedScans: (queue: QueueStats) => Mapped;
    mapScanWorker: (worker: { lastActivityAt: string | null }, queue: QueueStats, now: number) => Mapped;
  };
};
const { mailProvider, mailConfigured, PLATFORM_PROVIDER } = require("@/app/lib/mail-transport") as {
  mailProvider: () => string;
  mailConfigured: () => boolean;
  PLATFORM_PROVIDER: string;
};
const { platformEnv, platformStatusUrl, platformMailUrl } = require("@/app/lib/platform-config") as {
  platformEnv: (name: string) => string | undefined;
  platformStatusUrl: () => string;
  platformMailUrl: () => string;
};

type Reading = { status: string; reason: string; checkedAt?: string };
type Mapped = { state: string; detail: string };
export type Verdict = { ok: boolean; status: string; checks: Record<string, { status?: string }> };
interface QueueStats { queued: number; running: number; done: number; dead: number; oldest_queued_age_s: number | null; recent?: unknown }
type Sql = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;

const DB_TIMEOUT_MS = 2000;
const HTTP_TIMEOUT_MS = 2500;

/** A variable is set when it is non-empty AND not documentation filler (the /api/status rule). */
function envSet(name: string): boolean {
  const v = process.env[name];
  if (typeof v !== "string" || v.trim().length === 0) return false;
  return inspectEnvValue(name, v).ok;
}

function missingRelation(err: unknown): boolean {
  return /does not exist/i.test(err instanceof Error ? err.message : String(err));
}

/** Read-only GET with a hard ceiling. Resolves `{ status, json }`; a network failure is status 0. */
async function probeHttp(url: string, headers?: Record<string, string>): Promise<{ status: number; json: Record<string, unknown> | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
  try {
    const res = await fetch(url, { method: "GET", headers: { accept: "application/json", ...headers }, signal: controller.signal, cache: "no-store" });
    let json: Record<string, unknown> | null = null;
    try {
      const body: unknown = await res.json();
      json = body && typeof body === "object" ? (body as Record<string, unknown>) : null;
    } catch {
      json = null;
    }
    return { status: res.status, json };
  } catch {
    return { status: 0, json: null };
  } finally {
    clearTimeout(timer);
  }
}

// ── Probes — each resolves { status, reason }; throws and timeouts are mapped by runChecks ──

/** db (required): one round trip. Not configured is down — nothing persists without it. */
async function probeDb(): Promise<Reading> {
  if (!envSet("DATABASE_URL")) return { status: "down", reason: "database not configured" };
  try {
    await (getDb() as unknown as Sql)`SELECT 1 AS one`;
  } catch (err) {
    return { status: "down", reason: `connection failed: ${redactDbError(err, process.env.DATABASE_URL ?? "")}` };
  }
  // The pooled query above can ride a connection opened before the server began
  // refusing new ones; only a fresh connection proves the next request can connect.
  try {
    if (driverFor(process.env.DATABASE_URL ?? "") === "pg") {
      const fresh = await probeFreshConnection(process.env.DATABASE_URL ?? "");
      if (!fresh.ok) return { status: "down", reason: `new connection refused: ${fresh.message}` };
    }
  } catch (err) {
    return { status: "down", reason: `connection check failed: ${redactDbError(err, process.env.DATABASE_URL ?? "")}` };
  }
  return { status: "ok", reason: "connected" };
}

/**
 * queue (required): the scan_queue posture through the SAME mappers the
 * status page uses (stale-queue and stale-worker ceilings have one home).
 * The worse of "hosted scans" and "scan worker" is the verdict.
 */
async function probeQueue(): Promise<Reading> {
  if (!envSet("DATABASE_URL")) return { status: "down", reason: "database not configured" };
  const sql = getDb() as unknown as Sql;
  let stats: QueueStats;
  let lastActivityAt: string | null = null;
  try {
    stats = await getQueueStats(sql);
    const rows = (await sql`SELECT MAX(GREATEST(started_at, completed_at))::text AS last_activity FROM scan_queue`) as Array<{ last_activity: string | null }>;
    lastActivityAt = Array.isArray(rows) && rows[0] ? rows[0].last_activity : null;
  } catch (err) {
    if (missingRelation(err)) return { status: "unknown", reason: "no scan queue on this deployment yet" };
    return { status: "down", reason: `queue table unreadable: ${redactDbError(err, process.env.DATABASE_URL ?? "")}` };
  }
  const rank: Record<string, number> = { operational: 0, unknown: 1, degraded: 2, down: 3 };
  const toStatus: Record<string, string> = { operational: "ok", unknown: "unknown", degraded: "degraded", down: "down" };
  const scans = publicStatus._mappers.mapHostedScans(stats);
  const worker = publicStatus._mappers.mapScanWorker({ lastActivityAt }, stats, Date.now());
  const worst = (rank[worker.state] ?? 1) >= (rank[scans.state] ?? 1) ? worker : scans;
  return { status: toStatus[worst.state] ?? "unknown", reason: worst.detail };
}

/**
 * ai (required): three readings, none of which spends anything.
 *   1. the key must be configured (a missing one takes review and fix down);
 *   2. the provider is asked a free read-only question (list models, the
 *      secrets-liveness probe, never a model call): accepted is ok, rejected
 *      (401/403) is down, anything else cannot tell. Never older than 15
 *      minutes, per configuration, one in flight (lib/fresh-reading.js);
 *   3. when the provider cannot be asked, the last successful call in the
 *      usage ledger inside the window proves it; with neither the answer is
 *      "not-checked", which does not degrade the verdict. The ledger records
 *      successes only, so a failed call leaves no trace there.
 * The verdict rule is composite.judgeAi (pure, tested).
 */
const AI_PROVIDER_TTL_SECONDS = 900;
const readAiProvider = freshReading({
  cache: unstable_cache,
  key: "health-ai-provider-v2",
  ttlSeconds: AI_PROVIDER_TTL_SECONDS,
  maxAgeMs: AI_PROVIDER_TTL_SECONDS * 1000,
  ceilingMs: HTTP_TIMEOUT_MS,
  measure: () => {
    const { probeLiveness } = require("@/app/lib/secrets/liveness") as {
      probeLiveness: (name: string, o: { get: (n: string) => string | undefined; timeoutMs: number }) => Promise<string>;
    };
    return probeLiveness(envSet("ANTHROPIC_API_KEY") ? "ANTHROPIC_API_KEY" : "AI_BASE_URL", { get: (n) => process.env[n], timeoutMs: 1500 });
  },
});

async function lastAiCall(): Promise<string | null> {
  if (!envSet("DATABASE_URL")) return null;
  try {
    const rows = (await (getDb() as unknown as Sql)`SELECT MAX(occurred_at)::text AS last FROM usage_events WHERE ai_calls > 0`) as Array<{ last: string | null }>;
    return Array.isArray(rows) && rows[0] ? rows[0].last : null;
  } catch {
    return null;
  }
}

async function probeAi(): Promise<Reading> {
  const keyConfigured = envSet("ANTHROPIC_API_KEY");
  const gatewayConfigured = !keyConfigured && envSet("AI_BASE_URL");
  if (!keyConfigured && !gatewayConfigured) {
    return composite.judgeAi({ keyConfigured: false, byok: catalogue.serverAiOff(process.env), provider: "cannot-tell" });
  }
  const asked = await readAiProvider();
  const provider = (asked.value ?? "cannot-tell") as "alive" | "dead" | "cannot-tell";
  const lastCallAt = provider === "cannot-tell" ? await lastAiCall() : null;
  return { ...composite.judgeAi({ keyConfigured: true, provider, lastCallAt }), checkedAt: new Date(asked.at).toISOString() };
}

/**
 * mail (optional): the configured provider is asked a read-only question —
 * the platform provider's send endpoint must answer (any non-5xx means it
 * exists and is reachable; the key is not exercised), the other provider's
 * key is checked against a list endpoint that sends nothing.
 */
async function probeMail(): Promise<Reading> {
  if (!mailConfigured()) return { status: "not-configured", reason: "no mail provider configured" };
  if (mailProvider() === PLATFORM_PROVIDER) {
    const r = await probeHttp(platformMailUrl());
    if (r.status === 0) return { status: "down", reason: "mail provider unreachable" };
    if (r.status >= 500) return { status: "down", reason: "mail provider not answering" };
    return { status: "ok", reason: "mail provider endpoint reachable; send not exercised" };
  }
  const r = await probeHttp("https://api.resend.com/domains", { authorization: `Bearer ${process.env.RESEND_API_KEY}` });
  if (r.status === 0) return { status: "down", reason: "mail provider unreachable" };
  if (r.status === 200) return { status: "ok", reason: "mail provider accepted the key" };
  // A sending-only key answers 401 restricted_api_key "This API key is
  // restricted to only send emails" on every non-send endpoint. That response
  // is itself a successful verification — Resend resolved the key and named
  // its scope; a dead key answers "API key is invalid" instead. Reading it as
  // down was KI #113's false alarm for a key that sends mail fine.
  if (r.status === 401 && r.json && r.json.name === "restricted_api_key") {
    return { status: "ok", reason: "mail provider accepted the key (sending-only scope; send endpoint not exercised)" };
  }
  if (r.status === 401 || r.status === 403) return { status: "down", reason: "mail provider rejected the key" };
  // Resend answers an INVALID key with 400 validation_error "API key is
  // invalid", not 401 (measured 2026-10-04). Until then this read as
  // "answered unexpectedly (HTTP 400)" while no mail could be sent at all.
  if (r.status === 400 && r.json && r.json.name === "validation_error" && /api key/i.test(String(r.json.message || ""))) {
    return { status: "down", reason: "mail provider rejected the key (invalid API key)" };
  }
  if (r.status === 429) return { status: "degraded", reason: "mail provider rate-limited the check" };
  if (r.status >= 500) return { status: "down", reason: "mail provider not answering" };
  return { status: "degraded", reason: `mail provider answered unexpectedly (HTTP ${r.status})` };
}

/**
 * runtime (optional): the browser worker tier. Configured means the three
 * dispatch settings dispatchRuntimeScan needs are all set; reachable means
 * the platform's public status document answers and reports itself healthy.
 */
async function probeRuntime(): Promise<Reading> {
  const configured = Boolean(platformEnv("BASE_URL") && platformEnv("API_TOKEN") && platformEnv("DISPATCH_SECRET"));
  if (!configured) return { status: "not-configured", reason: "runtime worker not configured on this deployment" };
  const r = await probeHttp(platformStatusUrl());
  if (r.status === 0) return { status: "down", reason: "runtime worker platform unreachable" };
  if (r.status !== 200) return { status: "down", reason: `runtime worker platform status not answering (HTTP ${r.status})` };
  // The default is the cross-repo /api/platform-status contract, which says
  // `healthy: boolean` (Tallrig: overall === "ok"; degraded or unknown is
  // false). A TALLRIG_STATUS_URL override at /api/health/status speaks
  // `overall` instead, so both dialects are read; the boolean wins.
  if (typeof r.json?.healthy === "boolean") {
    return r.json.healthy
      ? { status: "ok", reason: "runtime worker platform reports healthy" }
      : { status: "degraded", reason: "runtime worker platform reports unhealthy" };
  }
  const overall = typeof r.json?.overall === "string" ? r.json.overall.toLowerCase() : "";
  if (overall === "ok" || overall === "operational" || overall === "healthy") return { status: "ok", reason: "runtime worker platform reports healthy" };
  if (/^[a-z-]{1,24}$/.test(overall)) return { status: "degraded", reason: `runtime worker platform reports ${overall}` };
  return { status: "unknown", reason: "runtime worker platform status unreadable" };
}

type Results = Record<string, { status: string; latencyMs?: number; reason: string; checkedAt?: string }>;
const PROBES: Record<string, () => Promise<Reading>> = { db: probeDb, queue: probeQueue, ai: probeAi, mail: probeMail, runtime: probeRuntime };
const TIMEOUTS: Record<string, number> = { db: DB_TIMEOUT_MS, queue: DB_TIMEOUT_MS, ai: DB_TIMEOUT_MS, mail: HTTP_TIMEOUT_MS, runtime: HTTP_TIMEOUT_MS };
// A database that does not answer in time IS down for readiness; a ledger that does not is unverified.
const UNANSWERED: Record<string, string> = { db: "down", queue: "down", ai: "not-checked", mail: "down", runtime: "down" };

/** Run the named checks, or say not checked: never a reading older than the TTL (lib/fresh-reading.js). */
function checkReader(key: string, names: string[]): () => Promise<Results> {
  const read = freshReading({
    cache: unstable_cache,
    key,
    ttlSeconds: composite.HEALTH_TTL_SECONDS,
    maxAgeMs: composite.HEALTH_TTL_SECONDS * 1000,
    ceilingMs: HTTP_TIMEOUT_MS + 500,
    measure: () => composite.runChecks(Object.fromEntries(names.map((n) => [n, PROBES[n]])), { timeouts: TIMEOUTS, onTimeout: UNANSWERED, onError: UNANSWERED }),
  });
  return async () => {
    const r = await read();
    if (r.value) return r.value;
    return Object.fromEntries(names.map((n) => [n, { status: "not-checked", reason: r.notChecked ?? "", checkedAt: new Date(r.at).toISOString() }]));
  };
}

export const getCheckResults = checkReader("health-deep-v2", ["db", "queue", "ai", "mail", "runtime"]);

/**
 * Only the REQUIRED checks (db, queue, ai), under their own cache key: what
 * /api/platform-status needs for `healthy`. The optional probes (mail, runtime)
 * make outbound HTTP calls a status document polled by every deploy has no use for.
 */
export const getRequiredCheckResults = checkReader("health-required-v2", ["db", "queue", "ai"]);

export const composeHealth: (results: Record<string, unknown>) => Verdict = composite.composeHealth;
export const httpStatusOf: (verdict: Verdict) => number = composite.httpStatusOf;

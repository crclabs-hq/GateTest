/**
 * The Overview's server reads (docs/admin-audit/05-synthesis.md §6 PR 3).
 *
 * Every panel is read independently and lands in exactly one of three states
 * (lib/admin-overview-model.ts): a failure in one never blocks the rest, and
 * none is ever shown as a zero, an empty list or "healthy".
 *
 * Sources, one round trip each:
 *   - env catalogue (in process, env-catalogue.js): secrets and readiness.
 *     Was: an in-process call to /api/status, whose body renames a missing
 *     vendor-named key to a neutral label — the page then matched the RAW
 *     name against it and a missing AI key read "present" (01-measure.md,
 *     admin-overview.ts:269,278 on cb26ff38). The catalogue is read directly
 *     and every secret is carried by its console id (catalogueId).
 *   - scan_queue, ONE aggregate row: worker, queue and git-host deliveries —
 *     including how long the oldest RUNNING row has been held, judged against
 *     the store's own STUCK_RUNNING_MINUTES (a worker that died mid-job).
 *   - scans + customers, ONE aggregate row: volume and "Billed (scans)" —
 *     SUM(tier_price_usd) over COMPLETED scans only. Was every scan's list
 *     price, failed ones included, labelled "Revenue".
 *   - marketplace_purchases and the Tallrig push-event ledger: listeners.
 *
 * DATABASE_URL unset or a table missing is CANNOT TELL with the action that
 * decides it; a query error or a timeout is FAILED. Never a row of zeros.
 */

import { getDb } from "@/app/lib/db";
import {
  cannotTellRead,
  classifyDeliveries,
  classifyListener,
  classifyWorker,
  failedRead,
  GATE_WINDOW_HOURS,
  okRead,
  readinessFromSecrets,
  secretHref,
  secretsFromCatalogue,
  type CatalogueEntry,
  type IntegrationFacts,
  type OverviewFacts,
  type PanelRead,
  type QueueFacts,
  type ScanVolume,
  type SecretProblem,
  type SecretsFacts,
} from "@/app/lib/admin-overview-model";
import { buildNextActions } from "@/app/lib/admin-next-actions";

// CommonJS stores (same reason as the secrets panel: node:test requires them too).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const catalogue = require("@/app/lib/env-catalogue") as {
  REQUIRED: Array<{ name: string; why: string }>;
  IMPORTANT: Array<{ name: string; why: string }>;
  ALIASES: Record<string, string[]>;
  isSet: (name: string, env?: Record<string, string | undefined>) => boolean;
  catalogueId: (name: string) => string;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const tallrigPushEventStore = require("@/app/lib/tallrig-push-event-store") as {
  listRecent: (n: number) => Array<{ type: string | null; receivedAt: string }>;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const scanQueueStore = require("@/app/lib/scan-queue-store") as { STUCK_RUNNING_MINUTES: number };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const marketplacePurchaseStore = require("@/app/lib/marketplace-purchase-store") as {
  summarize: (sql: unknown) => Promise<{ activeInstalls: number }>;
};

export const DB_TIMEOUT_MS = 2500;
type Sql = ReturnType<typeof getDb>;

/** Races a query against a timer that is always cleared — no handle outlives the read. */
async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer within ${ms / 1000} s`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** An error message safe to show the owner: a connection string is never echoed. */
export function safeMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>").slice(0, 300);
}

const DB_UNSET = () =>
  cannotTellRead<never>(
    "DATABASE_URL is not set — this deployment has no scan store to read",
    "Set DATABASE_URL; the first read after that decides it.",
    { verb: "Set DATABASE_URL", href: secretHref("DATABASE_URL") },
  );

/** A query that threw: a missing table cannot tell, anything else failed. */
function dbFailure<T>(err: unknown, table: string): PanelRead<T> {
  const message = safeMessage(err);
  if (/does not exist/i.test(message)) {
    return cannotTellRead(
      `the ${table} table does not exist on this database`,
      "Nothing has ever been written here, or the schema was never created — this panel cannot decide which. Initialising the database decides it.",
      { verb: "Open health", href: "/admin/health" },
    );
  }
  return failedRead(`${table} query failed: ${message}`);
}

/** Parse one count-like DB cell. A value that is not a count is a malformed answer, not a zero. */
function count(v: unknown, field: string): number {
  const n = typeof v === "string" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) throw new Error(`malformed ${field} in the answer`);
  return Math.floor(n);
}
const timeOrNull = (v: unknown): string | null => (typeof v === "string" && Number.isFinite(Date.parse(v)) ? v : null);
const secondsOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : count(v, "age"));

// ── secrets and readiness ─────────────────────────────────────────────────

function catalogueEntries(): CatalogueEntry[] {
  const row = (tier: CatalogueEntry["tier"]) => (v: { name: string; why: string }) => ({
    name: v.name,
    id: catalogue.catalogueId(v.name),
    tier,
    why: v.why,
  });
  return [...catalogue.REQUIRED.map(row("required")), ...catalogue.IMPORTANT.map(row("important"))];
}

/** set / placeholder / missing for one name, aliases included; the value is never returned. */
export function probeSecret(name: string, env: Record<string, string | undefined> = process.env): "set" | SecretProblem {
  if (catalogue.isSet(name, env)) return "set";
  const names = [name, ...(catalogue.ALIASES[name] ?? [])];
  return names.some((n) => typeof env[n] === "string" && (env[n] as string).trim().length > 0) ? "placeholder" : "missing";
}

export function readSecrets(): PanelRead<SecretsFacts> {
  try {
    return okRead(secretsFromCatalogue(catalogueEntries(), (n) => probeSecret(n)));
  } catch (err) {
    return failedRead(`the environment catalogue could not be read: ${safeMessage(err)}`);
  }
}

// ── scan_queue: worker, queue, deliveries ─────────────────────────────────

async function readQueue(sql: Sql): Promise<PanelRead<QueueFacts>> {
  try {
    const rows = (await withTimeout(
      sql`SELECT
            GREATEST(MAX(started_at), MAX(completed_at))::text AS last_activity,
            MAX(created_at) FILTER (WHERE host IN ('github', 'gluecron'))::text AS last_delivery,
            COUNT(*) FILTER (WHERE status = 'queued' AND next_run_at <= NOW())::int AS waiting,
            COUNT(*) FILTER (WHERE status = 'running')::int AS running,
            EXTRACT(EPOCH FROM NOW() - MIN(next_run_at) FILTER (WHERE status = 'queued' AND next_run_at <= NOW()))::int AS oldest_waiting_s,
            EXTRACT(EPOCH FROM NOW() - MIN(started_at) FILTER (WHERE status = 'running'))::int AS oldest_running_s,
            COUNT(*) FILTER (WHERE status = 'done' AND completed_at >= NOW() - make_interval(hours => ${GATE_WINDOW_HOURS}::int))::int AS done_window,
            COUNT(*) FILTER (WHERE status = 'dead' AND completed_at >= NOW() - make_interval(hours => ${GATE_WINDOW_HOURS}::int))::int AS dead_window
          FROM scan_queue`,
      DB_TIMEOUT_MS,
    )) as Array<Record<string, unknown>>;
    const r = rows[0];
    if (!r) return failedRead("scan_queue query returned no row");
    return okRead({
      lastActivityAt: timeOrNull(r.last_activity),
      lastDeliveryAt: timeOrNull(r.last_delivery),
      waiting: count(r.waiting, "waiting"),
      running: count(r.running, "running"),
      oldestWaitingSeconds: secondsOrNull(r.oldest_waiting_s),
      oldestRunningSeconds: secondsOrNull(r.oldest_running_s),
      doneInWindow: count(r.done_window, "done"),
      deadInWindow: count(r.dead_window, "dead"),
    });
  } catch (err) {
    return dbFailure(err, "scan_queue");
  }
}

function ingress() {
  return {
    gitHubApp: ["GITHUB_WEBHOOK_SECRET", "GATETEST_APP_ID", "GATETEST_PRIVATE_KEY"].every((n) => catalogue.isSet(n)),
    gluecron: catalogue.isSet("GLUECRON_EMITTER_SECRET"),
  };
}

// ── scans ─────────────────────────────────────────────────────────────────

async function readScans(sql: Sql): Promise<PanelRead<ScanVolume>> {
  try {
    const rows = (await withTimeout(
      sql`SELECT
            COUNT(*) FILTER (WHERE created_at >= date_trunc('day', NOW()))::int AS today,
            COUNT(*) FILTER (WHERE created_at >= date_trunc('week', NOW()))::int AS this_week,
            COUNT(*)::int AS total_scans,
            COUNT(*) FILTER (WHERE status = 'completed')::int AS completed_scans,
            COALESCE(SUM(tier_price_usd) FILTER (WHERE status = 'completed'), 0)::text AS billed,
            ROUND(AVG(score) FILTER (WHERE status = 'completed' AND score IS NOT NULL))::int AS avg_score,
            (SELECT COUNT(*)::int FROM customers) AS total_customers
          FROM scans`,
      DB_TIMEOUT_MS,
    )) as Array<Record<string, unknown>>;
    const r = rows[0];
    if (!r) return failedRead("scans query returned no row");
    const billed = Number(r.billed);
    if (!Number.isFinite(billed) || billed < 0) throw new Error("malformed billed total in the answer");
    return okRead({
      today: count(r.today, "today"),
      thisWeek: count(r.this_week, "this week"),
      totalScans: count(r.total_scans, "total"),
      completedScans: count(r.completed_scans, "completed"),
      billedUsd: billed,
      avgScore: r.avg_score === null || r.avg_score === undefined ? null : count(r.avg_score, "score"),
      totalCustomers: count(r.total_customers, "customers"),
    });
  } catch (err) {
    return dbFailure(err, "scans / customers");
  }
}

// ── integrations ──────────────────────────────────────────────────────────

async function readMarketplace(sql: Sql | null, nowMs: number): Promise<IntegrationFacts["marketplace"]> {
  if (!sql) return DB_UNSET();
  try {
    const summary = await withTimeout(marketplacePurchaseStore.summarize(sql), DB_TIMEOUT_MS);
    const rows = (await withTimeout(sql`SELECT MAX(received_at)::text AS last FROM marketplace_purchases`, DB_TIMEOUT_MS)) as Array<
      Record<string, unknown>
    >;
    return classifyListener({ activeInstalls: count(summary.activeInstalls, "installs"), lastEventAt: timeOrNull(rows[0]?.last) }, nowMs);
  } catch (err) {
    return dbFailure(err, "marketplace_purchases");
  }
}

function readTallrig(nowMs: number): IntegrationFacts["tallrig"] {
  try {
    const [last] = tallrigPushEventStore.listRecent(1);
    // Was: a ledger that threw read as "no events" — a failure shown as silence.
    return classifyListener({ lastEventType: last?.type ?? null, lastEventAt: last ? timeOrNull(last.receivedAt) : null }, nowMs);
  } catch (err) {
    return failedRead(`the Tallrig event ledger could not be read: ${safeMessage(err)}`);
  }
}

// ── the payload ───────────────────────────────────────────────────────────

/** Every panel, read once, in parallel; then the actions built from those same reads. */
export async function getOverviewFacts(nowMs: number = Date.now()): Promise<OverviewFacts> {
  const secrets = readSecrets();
  let sql: Sql | null = null;
  try {
    sql = getDb();
  } catch {
    sql = null; // error-ok — DATABASE_URL unset is reported per panel as cannot tell
  }
  const [queue, scans, marketplace] = await Promise.all([
    sql ? readQueue(sql) : Promise.resolve(DB_UNSET()),
    sql ? readScans(sql) : Promise.resolve(DB_UNSET()),
    readMarketplace(sql, nowMs),
  ]);
  const ing = ingress();
  const panels: OverviewFacts["panels"] = {
    readiness: secrets.state === "ok" ? okRead(readinessFromSecrets(secrets.value)) : secrets,
    queue,
    // The queue's own stuck threshold (one definition): a running row held past it is judged, never "busy".
    worker: queue.state === "ok" ? classifyWorker(queue.value, nowMs, scanQueueStore.STUCK_RUNNING_MINUTES * 60) : queue,
    deliveries: queue.state === "ok" ? classifyDeliveries(queue.value.lastDeliveryAt, ing, nowMs) : queue,
    scans,
    integrations: okRead({
      gitHubAppConfigured: ing.gitHubApp,
      gluecronConfigured: ing.gluecron,
      marketplace,
      tallrig: readTallrig(nowMs),
    }),
    secrets,
  };
  return { generatedAt: new Date(nowMs).toISOString(), windowHours: GATE_WINDOW_HOURS, panels, actions: buildNextActions(panels) };
}

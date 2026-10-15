/**
 * The owner console's Overview, as pure data and pure decisions
 * (docs/admin-audit/05-synthesis.md §1 rule zero, §4 Overview row, §6 PR 3).
 *
 * No fetch, no database, no React: the server (lib/admin-overview.ts) feeds
 * it rows, the page renders what it returns, and tests/admin-overview-model
 * .test.js runs every branch. Each Overview panel is ONE of three read states:
 *
 *   ok           the read happened; `value` is what it said
 *   failed       the read was attempted and did not answer (query error,
 *                timeout, a malformed answer) — never shown as a number
 *   cannot-tell  the read answered, and the answer cannot decide the
 *                question (database unset, table missing, silence that is
 *                either a quiet day or a dead pipeline)
 *
 * Defects this replaces (01-measure.md, Overview, measured on cb26ff38): an
 * idle worker read "Healthy"; missing tables read as a row of zeros; "Not
 * ready" gave no reason; "Revenue" summed every scan's list price, failed
 * scans included.
 */

import { absoluteTime, formatRelative } from "./relative-time";
import type { MarkKind } from "../admin/_ui/marks";

/** The gate-path silence window: no job inside it is not proof of anything. */
export const GATE_WINDOW_HOURS = 24;
const WINDOW_SECONDS = GATE_WINDOW_HOURS * 60 * 60;
/** A job eligible this long with nothing claimed means the worker stalled. */
export const STALL_SECONDS = 15 * 60;
/** A webhook listener silent this long is no longer evidence it works. */
export const LISTENER_SILENCE_DAYS = 30;

/** A link that decides or fixes something. Every href is a real console route. */
export interface ActionLink {
  verb: string;
  href: string;
}

export type PanelRead<T> =
  | { state: "ok"; value: T }
  | { state: "failed"; reason: string }
  | { state: "cannot-tell"; reason: string; decide: string; action: ActionLink | null };

export const okRead = <T>(value: T): PanelRead<T> => ({ state: "ok", value });
export const failedRead = <T>(reason: string): PanelRead<T> => ({ state: "failed", reason });
export const cannotTellRead = <T>(reason: string, decide: string, action: ActionLink | null = null): PanelRead<T> => ({
  state: "cannot-tell",
  reason,
  decide,
  action,
});

export const secretHref = (id: string) => `/admin/secrets/${encodeURIComponent(id)}`;

// ── secrets and readiness ─────────────────────────────────────────────────

export type SecretTier = "required" | "important";
export type SecretProblem = "missing" | "placeholder";

/**
 * A catalogued secret that is not usable. `id` is the console id
 * (env-catalogue.js catalogueId) — the only name the payload carries, so a
 * vendor-named variable never reaches the page under its raw name.
 */
export interface SecretRef {
  id: string;
  tier: SecretTier;
  why: string;
  problem: SecretProblem;
}

export interface SecretsFacts {
  required: { set: number; total: number };
  important: { set: number; total: number };
  /** Required first, then important; catalogue order inside each tier. */
  problems: SecretRef[];
}

export interface ReadinessFacts {
  ready: boolean;
  requiredSet: number;
  requiredTotal: number;
  /** Why it is not ready — the required secrets that are missing or filler. */
  blocking: SecretRef[];
}

/** One catalogue row: probed by `name`, shown and linked by `id`. */
export interface CatalogueEntry {
  name: string;
  id: string;
  tier: SecretTier;
  why: string;
}

/** Secrets panel facts from the catalogue and a per-name probe. Pure. */
export function secretsFromCatalogue(
  entries: readonly CatalogueEntry[],
  probe: (name: string) => "set" | SecretProblem,
): SecretsFacts {
  const problems: SecretRef[] = [];
  const count = { required: { set: 0, total: 0 }, important: { set: 0, total: 0 } };
  for (const tier of ["required", "important"] as const) {
    for (const e of entries.filter((x) => x.tier === tier)) {
      const state = probe(e.name);
      count[tier].total += 1;
      if (state === "set") count[tier].set += 1;
      else problems.push({ id: e.id, tier, why: e.why, problem: state });
    }
  }
  return { ...count, problems };
}

/** Readiness is the required tier of the same read — the two panels cannot disagree. */
export function readinessFromSecrets(s: SecretsFacts): ReadinessFacts {
  const blocking = s.problems.filter((p) => p.tier === "required");
  return { ready: blocking.length === 0, requiredSet: s.required.set, requiredTotal: s.required.total, blocking };
}

// ── gate path: worker, queue, git-host deliveries ─────────────────────────

/** One aggregate row over scan_queue, parsed. */
export interface QueueFacts {
  /** Latest started_at / completed_at — the worker's own footprint. */
  lastActivityAt: string | null;
  /** Latest row a git host (GitHub App or Gluecron) put on the queue. */
  lastDeliveryAt: string | null;
  /** Rows eligible to run now and not yet claimed. */
  waiting: number;
  /** Rows a worker holds right now (status running). */
  running: number;
  oldestWaitingSeconds: number | null;
  doneInWindow: number;
  deadInWindow: number;
}

export interface WorkerFacts extends QueueFacts {
  /** Set when the read itself says the gate is not running. */
  down: string | null;
}

function ageSeconds(at: string | null, nowMs: number): number | null {
  const t = at ? Date.parse(at) : NaN;
  return Number.isFinite(t) ? Math.max(0, Math.floor((nowMs - t) / 1000)) : null;
}

/** "2026-10-14 09:36 UTC (26h ago)" — absolute first, so a stale payload still reads true. */
export function since(at: string, nowMs: number): string {
  const abs = absoluteTime(at) ?? at;
  const rel = formatRelative(at, nowMs);
  return rel ? `${abs} (${rel})` : abs;
}
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const DECIDE_WITH_A_SCAN = "A scan queued now decides it: if the worker claims it, the gate is running.";

/** Worker verdict from the queue row. Silence is cannot tell, never healthy. */
export function classifyWorker(q: QueueFacts, nowMs: number): PanelRead<WorkerFacts> {
  const age = ageSeconds(q.lastActivityAt, nowMs);
  const waitedMin = Math.floor((q.oldestWaitingSeconds ?? 0) / 60);
  const idleSinceWait = age === null || age > (q.oldestWaitingSeconds ?? 0);
  // A worker busy on a long job is not stalled: only a queue nobody holds can be.
  if (q.waiting > 0 && q.running === 0 && (q.oldestWaitingSeconds ?? 0) > STALL_SECONDS && idleSinceWait) {
    const last = q.lastActivityAt ? `the last claim was ${since(q.lastActivityAt, nowMs)}` : "no job has ever been claimed";
    return okRead({ ...q, down: `${plural(q.waiting, "job")} waiting, the oldest for ${waitedMin} min, and ${last}` });
  }
  if (q.deadInWindow > 0 && q.doneInWindow === 0) {
    return okRead({ ...q, down: `every job finished in the last ${GATE_WINDOW_HOURS} h failed — ${q.deadInWindow} dead-lettered, 0 done` });
  }
  if (age !== null && age <= WINDOW_SECONDS) return okRead({ ...q, down: null });
  if (q.waiting > 0) {
    return cannotTellRead(
      `${plural(q.waiting, "job")} waiting for ${waitedMin} min and none claimed yet`,
      `If nothing is claimed within ${STALL_SECONDS / 60} min of becoming eligible, the worker is down; until then this panel cannot decide.`,
    );
  }
  if (age === null) {
    return cannotTellRead("no scan has ever been claimed on this database", DECIDE_WITH_A_SCAN);
  }
  return cannotTellRead(
    `no job claimed or finished since ${since(q.lastActivityAt as string, nowMs)}, and none waiting`,
    `Either nobody pushed or the pipeline is down — this panel cannot decide. ${DECIDE_WITH_A_SCAN}`,
  );
}

export interface DeliveryFacts {
  lastDeliveryAt: string | null;
  ingress: { gitHubApp: boolean; gluecron: boolean };
  down: string | null;
}

/** Git-host deliveries: an ingress that cannot receive is down; a quiet one cannot tell. */
export function classifyDeliveries(
  lastDeliveryAt: string | null,
  ingress: DeliveryFacts["ingress"],
  nowMs: number,
): PanelRead<DeliveryFacts> {
  if (!ingress.gitHubApp && !ingress.gluecron) {
    return okRead({ lastDeliveryAt, ingress, down: "no git-host ingress is configured, so no push can reach the gate" });
  }
  const age = ageSeconds(lastDeliveryAt, nowMs);
  if (age !== null && age <= WINDOW_SECONDS) return okRead({ lastDeliveryAt, ingress, down: null });
  if (age === null) {
    return cannotTellRead(
      "no push has ever arrived — an ingress is not live until its first event",
      "Push one commit to a connected repository; its arrival decides it.",
    );
  }
  return cannotTellRead(
    `no push has arrived since ${since(lastDeliveryAt as string, nowMs)}`,
    "Either nobody pushed or deliveries are not reaching us — this panel cannot decide. One push decides it.",
  );
}

// ── listeners (webhooks that only speak when something happens) ──────────

/** A listener is live only after its first event, and silence past 30 days is not health. */
export function classifyListener<T extends { lastEventAt: string | null }>(value: T, nowMs: number): PanelRead<T> {
  const age = ageSeconds(value.lastEventAt, nowMs);
  if (age === null) {
    return cannotTellRead("no event has ever arrived — not live until its first event", "A test delivery decides it.");
  }
  if (age > LISTENER_SILENCE_DAYS * 86_400) {
    return cannotTellRead(
      `no event since ${since(value.lastEventAt as string, nowMs)}`,
      "Either nothing happened or deliveries are not reaching us — this panel cannot decide. A test delivery decides it.",
    );
  }
  return okRead(value);
}

// ── scans and integrations ────────────────────────────────────────────────

export interface ScanVolume {
  today: number;
  thisWeek: number;
  totalScans: number;
  completedScans: number;
  /** SUM(tier_price_usd) over COMPLETED scans — list price billed, not money received. */
  billedUsd: number;
  /** null when no completed scan carries a score. */
  avgScore: number | null;
  totalCustomers: number;
}

export interface IntegrationFacts {
  gitHubAppConfigured: boolean;
  gluecronConfigured: boolean;
  marketplace: PanelRead<{ activeInstalls: number; lastEventAt: string | null }>;
  tallrig: PanelRead<{ lastEventType: string | null; lastEventAt: string | null }>;
}

// ── the payload ───────────────────────────────────────────────────────────

export interface OverviewPanels {
  readiness: PanelRead<ReadinessFacts>;
  /** The raw queue read: "0 waiting" is a real number even when the worker cannot be judged. */
  queue: PanelRead<QueueFacts>;
  worker: PanelRead<WorkerFacts>;
  deliveries: PanelRead<DeliveryFacts>;
  scans: PanelRead<ScanVolume>;
  integrations: PanelRead<IntegrationFacts>;
  secrets: PanelRead<SecretsFacts>;
}

export type PanelKey = keyof OverviewPanels;
export const PANEL_KEYS: readonly PanelKey[] = Object.freeze(["readiness", "queue", "worker", "deliveries", "scans", "integrations", "secrets"]);

export const PANEL_LABELS: Readonly<Record<PanelKey, string>> = Object.freeze({
  readiness: "Readiness",
  queue: "Queue",
  worker: "Worker",
  deliveries: "Git-host deliveries",
  scans: "Scans",
  integrations: "Integrations",
  secrets: "Secrets",
});

/** The panels on the gate path (rule zero); the deployed build joins in PR 6. */
export const GATE_PATH: readonly PanelKey[] = Object.freeze(["worker", "deliveries"]);

/**
 * Where each panel's list lives. Every number on the page links somewhere
 * real: `/admin?tab=` is read by the Overview page today and becomes a
 * redirect to the routed list in PR 4.
 */
export const PANEL_HREFS: Readonly<Record<PanelKey, string>> = Object.freeze({
  readiness: "/admin/health",
  queue: "/admin/pipeline-trace",
  worker: "/admin/pipeline-trace",
  deliveries: "/admin/pipeline-trace",
  scans: "/admin?tab=scans",
  integrations: "/admin?tab=platforms",
  secrets: "/admin/secrets",
});

export interface NextAction {
  /** Stable key (also the React key). */
  key: string;
  /** Never "pass": an action exists only because something is not ok. */
  mark: Exclude<MarkKind, "pass">;
  gatePath: boolean;
  title: string;
  detail: string;
  verb: string;
  /** A link, or null when the action is "read again" (the page's own Retry). */
  href: string | null;
}

export interface OverviewFacts {
  generatedAt: string;
  windowHours: number;
  panels: OverviewPanels;
  /** Built on the server from `panels` (lib/admin-next-actions.ts), ranked. */
  actions: NextAction[];
}

const READ_STATES = new Set(["ok", "failed", "cannot-tell"]);

/** Boundary check on the client: a body that is not an Overview payload is a failed read, never a blank page. */
export function isOverviewFacts(v: unknown): v is OverviewFacts {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  if (typeof o.generatedAt !== "string" || !Array.isArray(o.actions)) return false;
  const panels = o.panels as Record<string, unknown> | undefined;
  if (typeof panels !== "object" || panels === null) return false;
  return PANEL_KEYS.every((k) => {
    const p = panels[k] as { state?: unknown } | undefined;
    return typeof p === "object" && p !== null && READ_STATES.has(String(p.state));
  });
}

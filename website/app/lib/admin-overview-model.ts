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

/**
 * GT-3.15 — the hosted-scan capacity read: what scan-queue-store.js
 * readSlotUsage returns (the ONE definition, shared with getQueueStats and so
 * /api/status). `state` tells a busy queue at the cap ("at_cap": every slot
 * held by a LIVE worker) from a slot held by a dead worker ("dead_worker":
 * heartbeat older than the store's stale window). Field names are the store's.
 */
export type SlotState = "idle" | "busy" | "at_cap" | "draining" | "dead_worker";
export interface SlotUsage {
  checked: true;
  state: SlotState;
  /** The cap N (GATETEST_SCAN_CONCURRENCY, read by the store). */
  cap: number;
  held: number;
  live: number;
  dead_worker_slots: number;
  over_cap_live: number;
  /** Age of the oldest held slot's heartbeat; null only when nothing is held. */
  oldest_heartbeat_age_s: number | null;
  stale_after_s: number;
  heartbeat_every_s: number;
  due_waiting: number;
  /** Due jobs the next worker tick would defer because no slot can be claimed. */
  deferred_at_cap: number;
  /** The store's one-sentence description of this read. */
  summary: string;
}

const SLOT_STATES: ReadonlySet<string> = new Set(["idle", "busy", "at_cap", "draining", "dead_worker"]);

export interface SlotCell {
  /** dead-worker is a slot nobody is beating; busy is a queue at (or held to) its cap; not-checked is a read that did not happen. */
  kind: "ok" | "busy" | "dead-worker" | "not-checked";
  text: string;
}

/**
 * How the Overview words the slot read. A read that failed, cannot tell, or is
 * malformed is NOT CHECKED with its reason — never "0 of N" (Doctrine #1). A
 * queue at the cap is "busy" and never "dead-worker": that verdict comes only
 * from the store's own `dead_worker` state.
 */
export function slotCell(raw: PanelRead<SlotUsage> | undefined): SlotCell {
  const read = checkedRead(raw);
  if (read.state !== "ok") return { kind: "not-checked", text: `Slots not checked — ${read.reason}` };
  const v = read.value;
  const numbers = [v.cap, v.held, v.live, v.dead_worker_slots, v.deferred_at_cap];
  if (!SLOT_STATES.has(String(v.state)) || !numbers.every((n) => Number.isInteger(n) && n >= 0) || typeof v.summary !== "string" || v.summary === "") {
    return { kind: "not-checked", text: "Slots not checked — the slot read came back malformed" };
  }
  const kind = v.state === "dead_worker" ? "dead-worker" : v.state === "at_cap" || v.state === "draining" ? "busy" : "ok";
  return { kind, text: `Slots: ${v.summary}` };
}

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
  /** How long the oldest running row has been held (NOW - MIN(started_at)); null when none is running. */
  oldestRunningSeconds: number | null;
  doneInWindow: number;
  deadInWindow: number;
  /**
   * Hosted-scan slot usage (GT-3.15): its own read, so a slot read that fails never turns the counts above into
   * "failed". The server always sets it; a payload without it (an older server, a fixture) is worded "not checked"
   * by slotCell, never as zero slots held.
   */
  slots?: PanelRead<SlotUsage>;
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

/**
 * A row held in running is judged against the queue store's own stuck
 * threshold (scan-queue-store.js STUCK_RUNNING_MINUTES, passed in by the
 * server — this module stays free of server imports). Every worker tick
 * reclaims a row held past it, so a row held past it AND past the stall
 * window means no tick has run: the worker died mid-job. Between the two, a
 * tick may simply not have come round yet — cannot tell, never ok.
 *
 * Defect this replaces (review of Gluecron #6490, probe case A): running > 0
 * read as "busy on a long job" with no age check, so an orphaned row turned
 * stall detection off while the backlog grew — "Gate held" for up to 24 h.
 */
function classifyRunning(q: QueueFacts, stuckAfterSeconds: number, nowMs: number): PanelRead<WorkerFacts> | null {
  if (q.running === 0) return null;
  const held = q.oldestRunningSeconds;
  if (held === null) {
    return cannotTellRead(
      `${plural(q.running, "job")} in running with no start time recorded`,
      "The queue cannot say how long it has been held, so this panel cannot decide whether the worker is alive. The next worker tick decides it.",
    );
  }
  if (held <= stuckAfterSeconds) return null;
  const heldMin = Math.floor(held / 60);
  const stuckMin = Math.round(stuckAfterSeconds / 60);
  if (held > Math.max(STALL_SECONDS, stuckAfterSeconds)) {
    const backlog = q.waiting > 0 ? `, ${plural(q.waiting, "job")} waiting behind it` : "";
    return okRead({
      ...q,
      down: `a job has been held in running for ${heldMin} min${backlog} — every worker tick reclaims a running job after ${stuckMin} min, so no tick has run since ${since(new Date(nowMs - held * 1000).toISOString(), nowMs)}`,
    });
  }
  return cannotTellRead(
    `a job has been held in running for ${heldMin} min, past the queue's ${stuckMin}-min stuck threshold`,
    `The next worker tick reclaims it. If it is still held ${STALL_SECONDS / 60} min after it started, the worker is down; until then this panel cannot decide.`,
  );
}

/** Worker verdict from the queue row. Silence is cannot tell, never healthy. */
export function classifyWorker(q: QueueFacts, nowMs: number, stuckAfterSeconds: number): PanelRead<WorkerFacts> {
  const running = classifyRunning(q, stuckAfterSeconds, nowMs);
  if (running) return running;
  const age = ageSeconds(q.lastActivityAt, nowMs);
  const waitedMin = Math.floor((q.oldestWaitingSeconds ?? 0) / 60);
  const idleSinceWait = age === null || age > (q.oldestWaitingSeconds ?? 0);
  // A worker busy on a job younger than the stuck threshold is not stalled
  // (classifyRunning has judged every older one): only a queue nobody holds can be.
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

// ── reads nested inside a panel, and the state a panel really is in ──────

export type ReadState = PanelRead<unknown>["state"];

/** A read nested inside a panel's ok value (the Integrations listeners today). */
export interface SubRead {
  key: string;
  label: string;
  read: PanelRead<unknown>;
}

const READ_STATES = new Set(["ok", "failed", "cannot-tell"]);

/** The listeners nested inside the Integrations panel, in page order. */
const INTEGRATION_SUB_READS = [
  { key: "marketplace", label: "Marketplace webhook" },
  { key: "tallrig", label: "Tallrig deploy events" },
] as const;

const isText = (v: unknown): v is string => typeof v === "string";

/** Why a nested read cannot be trusted as a PanelRead, or null when it is well-formed. */
function malformedWhy(read: unknown): string | null {
  if (typeof read !== "object" || read === null) return "it is missing";
  const r = read as { state?: unknown; reason?: unknown; decide?: unknown };
  if (!READ_STATES.has(String(r.state))) return `its state is ${JSON.stringify(r.state ?? null)}, not ok, failed or cannot-tell`;
  if (r.state === "ok" && (typeof (r as { value?: unknown }).value !== "object" || (r as { value?: unknown }).value === null)) return "an ok read carries no value";
  if (r.state === "failed" && !isText(r.reason)) return "a failed read carries no reason";
  if (r.state === "cannot-tell" && !(isText(r.reason) && isText(r.decide))) return "a cannot-tell read carries no reason or decide copy";
  return null;
}

/**
 * A nested read as the page may trust it: the read itself when well-formed,
 * otherwise a failed read that says what was wrong. The renderer and
 * subReadsOf both go through this, so a malformed read is the same failure
 * everywhere it is looked at.
 */
export function checkedRead<T>(read: PanelRead<T> | undefined): PanelRead<T> {
  const why = malformedWhy(read);
  return why === null ? (read as PanelRead<T>) : failedRead<T>(`malformed sub-read: ${why}`);
}

/**
 * The nested reads of one panel, in page order. One definition: the verdict,
 * the log, the chrome and Next actions all walk this.
 *
 * A nested read that is missing or malformed is a FAILED read, never skipped
 * and never ok: the top-level check (isOverviewFacts) cannot see inside an ok
 * panel, so this is where a malformed Integrations value is caught (review of
 * Gluecron #6490, B1: `marketplace: { state: "weird" }` still gave "Gate held").
 */
export function subReadsOf(panels: OverviewPanels, key: PanelKey): SubRead[] {
  if (key !== "integrations") return [];
  const p = panels.integrations;
  if (p?.state !== "ok") return [];
  const value = (typeof p.value === "object" && p.value !== null ? p.value : {}) as unknown as Record<string, unknown>;
  return INTEGRATION_SUB_READS.map((s) => ({ key: s.key, label: s.label, read: checkedRead(value[s.key] as PanelRead<unknown> | undefined) }));
}

const sentenceOf = (s: string) => s.replace(/[.\s]+$/, "");

/**
 * The read a panel's chrome, the verdict and the log go by: its own read when
 * that is not ok; otherwise the worst of its nested reads (failed > cannot
 * tell), so an ok shell around a failed sub-read is never an ok panel.
 *
 * Defect this replaces (review of Gluecron #6490, probe cases B and C): the
 * Integrations panel was okRead(...) around its listener reads and only the
 * top-level state was judged — a failed Marketplace query, a throwing Tallrig
 * ledger or a listener that never had an event still gave "● Gate held"
 * under "Read Xs ago", while Next actions listed the failed read.
 */
export function effectiveRead<K extends PanelKey>(panels: OverviewPanels, key: K): OverviewPanels[K] {
  const own = panels[key];
  if (own?.state !== "ok") return own;
  const subs = subReadsOf(panels, key);
  const failed = subs.filter((s) => s.read.state === "failed");
  if (failed.length > 0) {
    return failedRead(
      failed.map((s) => `${s.label} read failed — ${sentenceOf(s.read.state === "failed" ? s.read.reason : "")}`).join("; "),
    ) as OverviewPanels[K];
  }
  const unknown = subs.flatMap((s) => (s.read.state === "cannot-tell" ? [{ label: s.label, read: s.read }] : []));
  if (unknown.length > 0) {
    return cannotTellRead(
      unknown.map((u) => `${u.label}: ${sentenceOf(u.read.reason)}`).join("; "),
      unknown.map((u) => u.read.decide).join(" "),
      unknown.find((u) => u.read.action)?.read.action ?? null,
    ) as OverviewPanels[K];
  }
  return own;
}

/** ok / failed / cannot-tell for a panel, nested reads included. */
export function panelState(panels: OverviewPanels, key: PanelKey): ReadState {
  return effectiveRead(panels, key)?.state ?? "failed";
}

/** Every failed read on the page, nested ones as "panel.sub", for the server log under the request id. */
export function failedReads(panels: OverviewPanels): Array<{ at: string; reason: string }> {
  const out: Array<{ at: string; reason: string }> = [];
  for (const key of PANEL_KEYS) {
    const own = panels[key];
    if (own?.state === "failed") out.push({ at: key, reason: own.reason });
    for (const s of subReadsOf(panels, key)) if (s.read.state === "failed") out.push({ at: `${key}.${s.key}`, reason: s.read.reason });
  }
  return out;
}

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

/** GitHub's own delivery log (lib/github-app-delivery-health.js): green, red with reasons, or not checked. */
export type GithubAppHealth =
  | { state: "not-checked"; reason: string }
  | {
      state: "ok";
      verdict: "green" | "red";
      reasons: string[];
      facts: {
        hookHost: string | null;
        hookIsOurs: boolean;
        hookPathIsOurs: boolean;
        installations: number;
        newestDeliveredAt: string | null;
        statusClasses: Record<string, number>;
        newestFailure: { event: string; statusCode: number } | null;
        failedOfLast: number;
        lastCount: number;
        note: string | null;
      };
    };

export interface OverviewFacts {
  generatedAt: string;
  windowHours: number;
  panels: OverviewPanels;
  /** GitHub's side of the webhook; absent on a payload from before this read existed. Not a panel: it is an outside call. */
  githubApp?: GithubAppHealth;
  /** Built on the server from `panels` (lib/admin-next-actions.ts), ranked. */
  actions: NextAction[];
}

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

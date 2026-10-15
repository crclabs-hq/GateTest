/**
 * Next actions — what the owner should do next, built from the SAME panel
 * reads the Overview renders, so the list cannot disagree with the page
 * (docs/admin-audit/05-synthesis.md §3 `NextActions`).
 *
 * Ranked gate path first, then by mark: ■ blocker, ▍ read failed, ◆ high,
 * ◐ medium, ◌ cannot tell, ○ low (MARK_RANK, the one definition). An action
 * exists only because something is not ok, so none carries the pass mark.
 *
 * Defect this replaces (01-measure.md, Overview): "Not ready" with no reason
 * and no link — the owner had to guess which variable to set, and a missing
 * AI key read "present" because the page matched a renamed label.
 *
 * Pure: tests/admin-overview-model.test.js runs every branch.
 */

import { MARK_RANK } from "../admin/_ui/marks";
import {
  GATE_PATH,
  PANEL_HREFS,
  PANEL_KEYS,
  PANEL_LABELS,
  secretHref,
  type NextAction,
  type OverviewPanels,
  type PanelKey,
  type PanelRead,
  type SecretRef,
} from "./admin-overview-model";

const CANNOT_TELL_TITLES: Partial<Record<PanelKey, string>> = {
  worker: "Cannot tell whether the worker is running",
  deliveries: "Cannot tell whether pushes reach the gate",
};

/** The verb for "go look at the list behind this panel" (PANEL_HREFS). */
const OPEN_VERBS: Readonly<Record<PanelKey, string>> = Object.freeze({
  readiness: "Open health",
  queue: "Open pipeline trace",
  worker: "Open pipeline trace",
  deliveries: "Open pipeline trace",
  scans: "Open scans",
  integrations: "Open integrations",
  secrets: "Open secrets",
});

function fromRead(key: PanelKey, read: PanelRead<unknown>): NextAction | null {
  const gatePath = GATE_PATH.includes(key);
  if (read.state === "failed") {
    return {
      key: `${key}:failed`,
      mark: "failed",
      gatePath,
      title: `${PANEL_LABELS[key]} read failed`,
      detail: `${read.reason}. Nothing from this panel is shown until a read succeeds.`,
      verb: "Retry",
      href: null,
    };
  }
  if (read.state === "cannot-tell") {
    return {
      key: `${key}:cannot-tell`,
      mark: "notrun",
      gatePath,
      title: CANNOT_TELL_TITLES[key] ?? `${PANEL_LABELS[key]}: cannot tell`,
      detail: `${read.reason}. ${read.decide}`,
      verb: read.action?.verb ?? OPEN_VERBS[key],
      href: read.action?.href ?? PANEL_HREFS[key],
    };
  }
  return null;
}

function fromSecret(s: SecretRef): NextAction {
  const what = s.problem === "missing" ? "missing" : "holds placeholder text, not a real value";
  return {
    key: `secret:${s.id}`,
    mark: s.tier === "required" ? "blocker" : "high",
    gatePath: false,
    title: `${s.id} ${what}`,
    detail: `${s.tier} · ${s.why}`,
    verb: "Set secret",
    href: secretHref(s.id),
  };
}

function fromSubRead(key: string, label: string, read: PanelRead<unknown>): NextAction | null {
  if (read.state === "ok") return null;
  const failed = read.state === "failed";
  return {
    key: `integrations:${key}`,
    mark: failed ? "failed" : "notrun",
    gatePath: false,
    title: failed ? `${label} read failed` : `${label}: cannot tell`,
    detail: failed ? read.reason : `${read.reason}. ${read.decide}`,
    verb: failed ? "Retry" : "Open integrations",
    href: failed ? null : PANEL_HREFS.integrations,
  };
}

/** Every action the panels imply, ranked. Pure. */
export function buildNextActions(p: OverviewPanels): NextAction[] {
  const out: NextAction[] = [];
  for (const key of PANEL_KEYS) {
    // Readiness is the required tier of the secrets read, and the queue is the
    // worker's own read: one action per cause, not two.
    if (key === "readiness" || key === "queue") continue;
    const a = fromRead(key, p[key]);
    if (a) out.push(a);
  }
  if (p.worker.state === "ok" && p.worker.value.down) {
    out.push({
      key: "worker:down",
      mark: "blocker",
      gatePath: true,
      title: "Gate is not running — the worker stalled",
      detail: p.worker.value.down,
      verb: "Open pipeline trace",
      href: PANEL_HREFS.worker,
    });
  }
  if (p.deliveries.state === "ok" && p.deliveries.value.down) {
    out.push({
      key: "deliveries:down",
      mark: "blocker",
      gatePath: true,
      title: "No push can reach the gate",
      detail: `${p.deliveries.value.down}. Set the Gluecron emitter secret or the GitHub App credentials.`,
      verb: "Set secret",
      href: secretHref("GLUECRON_EMITTER_SECRET"),
    });
  }
  if (p.secrets.state === "ok") out.push(...p.secrets.value.problems.map(fromSecret));
  if (p.integrations.state === "ok") {
    for (const a of [
      fromSubRead("marketplace", "Marketplace webhook", p.integrations.value.marketplace),
      fromSubRead("tallrig", "Tallrig deploy events", p.integrations.value.tallrig),
    ]) {
      if (a) out.push(a);
    }
  }
  return rankActions(dedupe(out));
}

/**
 * One action per cause: panels that share a read (worker and deliveries both
 * come from the scan_queue row) fail or go silent for the SAME reason with
 * the SAME fix — "Set DATABASE_URL" three times is noise, not three tasks.
 * The first (page-order) action keeps the cause; the rest are dropped.
 */
function dedupe(actions: readonly NextAction[]): NextAction[] {
  const seen = new Set<string>();
  return actions.filter((a) => {
    const cause = `${a.href ?? "retry"}|${a.detail}`;
    if (seen.has(cause)) return false;
    seen.add(cause);
    return true;
  });
}

/** Gate path first, then by mark; stable inside a rank (catalogue / page order). */
export function rankActions(actions: readonly NextAction[]): NextAction[] {
  return actions
    .map((a, i) => ({ a, i }))
    .sort((x, y) => Number(y.a.gatePath) - Number(x.a.gatePath) || MARK_RANK[x.a.mark] - MARK_RANK[y.a.mark] || x.i - y.i)
    .map((x) => x.a);
}

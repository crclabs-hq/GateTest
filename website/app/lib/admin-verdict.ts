/**
 * Rule zero — the Overview headline (docs/admin-audit/05-synthesis.md §0).
 *
 * The headline takes the WORST state on the gate path (worker, queue and
 * git-host deliveries today; the deployed build joins in PR 6):
 *
 *   1. a gate-path read failed     "Cannot confirm the gate"                 ▍
 *   2. a gate-path read cannot tell "Cannot tell whether the gate is running — {reason}"  ◌
 *   3. worker stalled / no ingress  "Gate is not running"                     ■
 *   4. everything read ok           "Gate held"                               ●
 *
 * "Gate held" is the only pass mark a headline may carry, and only when
 * every panel on the page read ok. When the gate path is fine but another
 * panel did not read, the headline drops to "Gate running" (no mark) and
 * says "Partial verdict: N panels are not ok". A panel is ok only when its
 * own read AND every read nested in it are ok (panelState — was: the
 * top-level state only, so a failed Marketplace read inside Integrations
 * still gave "Gate held"; review of Gluecron #6490). Rule 4 of the synthesis
 * ("Gate running · N merges blocked") needs per-PR gate results the store
 * does not keep yet; it lands with them (W2), never as a guessed number.
 *
 * Pure: tests/admin-overview-model.test.js runs every branch.
 */

import type { MarkKind } from "../admin/_ui/marks";
import { GATE_PATH, PANEL_KEYS, PANEL_LABELS, panelState, type OverviewPanels, type PanelKey } from "./admin-overview-model";

export type VerdictKind = "read-failed" | "cannot-tell" | "not-running" | "running-partial" | "held";

export interface Verdict {
  kind: VerdictKind;
  /** null only for "Gate running" with a partial page: no mark claims more than was read. */
  mark: Exclude<MarkKind, "high" | "medium" | "low"> | null;
  headline: string;
  why: string;
  /** "Partial verdict: N panels are not ok", or null. */
  partial: string | null;
  /** Every panel whose read was not ok, in page order. */
  notOk: PanelKey[];
}

/** The five rules, in order, for the "How is this decided?" disclosure. One definition. */
export const VERDICT_RULES: readonly string[] = Object.freeze([
  "Any gate-path read failed: Cannot confirm the gate.",
  "Any gate-path read cannot tell: Cannot tell whether the gate is running.",
  "Worker stalled or no git-host ingress: Gate is not running.",
  "Running with blocked merges: Gate running · N merges blocked (lands when per-PR gate results are stored).",
  "Only when all of the above are clear and every panel read: Gate held — the one place the pass mark appears.",
]);

const sentence = (s: string) => s.replace(/[.\s]+$/, "");

function partialLine(notOk: PanelKey[]): string | null {
  if (notOk.length === 0) return null;
  return `Partial verdict: ${notOk.length} ${notOk.length === 1 ? "panel is" : "panels are"} not ok (${notOk
    .map((k) => PANEL_LABELS[k])
    .join(", ")}).`;
}

/** Rule zero over the panels the server read. */
export function verdictFromPanels(panels: OverviewPanels): Verdict {
  const notOk = PANEL_KEYS.filter((k) => panelState(panels, k) !== "ok");
  const partial = partialLine(notOk);
  const gate = GATE_PATH.map((k) => ({ key: k, read: panels[k] }));

  const failed = gate.find((g) => g.read.state === "failed");
  if (failed && failed.read.state === "failed") {
    return {
      kind: "read-failed",
      mark: "failed",
      headline: "Cannot confirm the gate",
      why: `The ${PANEL_LABELS[failed.key].toLowerCase()} read failed — ${sentence(failed.read.reason)}. No gate state is shown because none was read.`,
      partial,
      notOk,
    };
  }
  const unknown = gate.find((g) => g.read.state === "cannot-tell");
  if (unknown && unknown.read.state === "cannot-tell") {
    return {
      kind: "cannot-tell",
      mark: "notrun",
      headline: `Cannot tell whether the gate is running — ${sentence(unknown.read.reason)}`,
      why: unknown.read.decide,
      partial,
      notOk,
    };
  }
  const down = [panels.worker, panels.deliveries].flatMap((r) => (r.state === "ok" && r.value.down ? [r.value.down] : []));
  if (down.length > 0) {
    return {
      kind: "not-running",
      mark: "blocker",
      headline: "Gate is not running",
      why: `${down.map(sentence).join("; ")}.`,
      partial,
      notOk,
    };
  }
  if (notOk.length > 0) {
    return {
      kind: "running-partial",
      mark: null,
      headline: "Gate running",
      why: "The worker is claiming jobs and pushes are arriving. The rest of the page did not fully read, so this is not a pass.",
      partial,
      notOk,
    };
  }
  return {
    kind: "held",
    mark: "pass",
    headline: "Gate held",
    why: "The worker is claiming jobs, pushes are arriving, and every panel on this page read.",
    partial: null,
    notOk,
  };
}

/** The headline when the Overview read itself failed: nothing below it was read. */
export function verdictForFailedRead(message: string): Verdict {
  return {
    kind: "read-failed",
    mark: "failed",
    headline: "Cannot confirm the gate",
    why: `The Overview read failed — ${sentence(message)}. No gate state is shown because none was read.`,
    partial: null,
    notOk: [...PANEL_KEYS],
  };
}

/** The headline when the server answered that it could not check at all. */
export function verdictForCannotTell(reason: string): Verdict {
  return {
    kind: "cannot-tell",
    mark: "notrun",
    headline: `Cannot tell whether the gate is running — ${sentence(reason)}`,
    why: "The Overview endpoint answered, and its answer is that it could not check. This page cannot decide.",
    partial: null,
    notOk: [...PANEL_KEYS],
  };
}

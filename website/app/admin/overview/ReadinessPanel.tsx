"use client";

/**
 * Readiness — the gate path and the required secrets as one strip
 * (docs/admin-audit/05-synthesis.md §1 "Box readiness", §2 "strip cells
 * carry own state"). Each cell is its own read: a failed cell is ruled and
 * says Failed, a cannot-tell cell is hatched and says Cannot tell, and
 * neither ever shows a number. Every cell links to the list behind it.
 *
 * Replaces the old Readiness card, which said "Not ready" with no reason
 * and no link (01-measure.md, Overview).
 */

import type { ReactNode } from "react";
import { PANEL_HREFS, secretHref, slotCell, type OverviewFacts, type PanelRead, type SlotCell } from "../../lib/admin-overview-model";
import { Mark, ReadStamp, RelativeTime, Stat, StatStrip, type ReadView, type StatState } from "../_ui";
import type { MarkKind } from "../_ui/marks";

type Cell = { state: StatState; label: ReactNode; value?: ReactNode; detail: ReactNode; href: string };

const labelled = (kind: MarkKind | null, word: string) => (
  <>
    {kind ? <Mark kind={kind} /> : null} {word}
  </>
);

/** A cell for a read that is not ok: the state word and the reason, never a value. */
function notOkCell<T>(word: string, read: Exclude<PanelRead<T>, { state: "ok" }>, href: string): Cell {
  return { state: read.state, label: labelled(null, word), detail: read.reason, href };
}

function readinessCell(f: OverviewFacts): Cell {
  const r = f.panels.readiness;
  if (r.state !== "ok") return notOkCell("Required secrets", r, PANEL_HREFS.secrets);
  const { ready, requiredSet, requiredTotal, blocking } = r.value;
  if (ready) {
    return { state: "ok", label: labelled("pass", "Required secrets"), value: "Ready", detail: `${requiredSet} / ${requiredTotal} set`, href: PANEL_HREFS.secrets };
  }
  const first = blocking[0];
  const more = blocking.length > 1 ? ` · ${blocking.length - 1} more` : "";
  return {
    state: "ok",
    label: labelled("blocker", "Required secrets"),
    value: "Not ready",
    detail: `${first.id} ${first.problem === "missing" ? "missing" : "is placeholder text"}${more}`,
    href: blocking.length === 1 ? secretHref(first.id) : PANEL_HREFS.secrets,
  };
}

function workerCell(f: OverviewFacts): Cell {
  const w = f.panels.worker;
  if (w.state !== "ok") return notOkCell("Worker", w, PANEL_HREFS.worker);
  const counts = `${w.value.doneInWindow} done, ${w.value.deadInWindow} dead in ${f.windowHours} h`;
  if (w.value.down) return { state: "ok", label: labelled("blocker", "Worker"), value: "Stalled", detail: w.value.down, href: PANEL_HREFS.worker };
  return {
    state: "ok",
    label: labelled("pass", "Worker"),
    value: "Claiming jobs",
    detail: (
      <>
        last claim <RelativeTime value={w.value.lastActivityAt} /> · {counts}
      </>
    ),
    href: PANEL_HREFS.worker,
  };
}

/** GT-3.15: the slot line — a dead worker's slot is marked, a queue at the cap is plain "busy", an unread stat says not checked. */
const SLOT_MARK: Record<SlotCell["kind"], MarkKind | null> = { ok: null, busy: null, "dead-worker": "high", "not-checked": "notrun" };

function queueCell(f: OverviewFacts): Cell {
  const q = f.panels.queue;
  if (q.state !== "ok") return notOkCell("Queue", q, PANEL_HREFS.queue);
  const oldest = q.value.oldestWaitingSeconds;
  const slots = slotCell(q.value.slots);
  return {
    state: "ok",
    label: labelled(null, "Queue"),
    value: `${q.value.waiting} waiting`,
    detail: (
      <>
        {q.value.running} running{oldest !== null && q.value.waiting > 0 ? ` · oldest ${Math.floor(oldest / 60)} min` : ""}
        <br />
        <span data-slots={slots.kind}>{labelled(SLOT_MARK[slots.kind], slots.text)}</span>
      </>
    ),
    href: PANEL_HREFS.queue,
  };
}

function deliveriesCell(f: OverviewFacts): Cell {
  const d = f.panels.deliveries;
  if (d.state !== "ok") return notOkCell("Git-host deliveries", d, PANEL_HREFS.deliveries);
  const hosts = [d.value.ingress.gluecron ? "Gluecron" : null, d.value.ingress.gitHubApp ? "GitHub App" : null].filter(Boolean).join(" · ");
  if (d.value.down) {
    return { state: "ok", label: labelled("blocker", "Git-host deliveries"), value: "No ingress", detail: d.value.down, href: secretHref("GLUECRON_EMITTER_SECRET") };
  }
  return {
    state: "ok",
    label: labelled("pass", "Git-host deliveries"),
    value: <RelativeTime value={d.value.lastDeliveryAt} prefix="Last push" />,
    detail: `ingress: ${hosts}`,
    href: PANEL_HREFS.deliveries,
  };
}

const CELLS = [
  ["readiness", readinessCell],
  ["worker", workerCell],
  ["queue", queueCell],
  ["deliveries", deliveriesCell],
] as const;

export function ReadinessPanel({ page }: { page: ReadView<OverviewFacts> }) {
  const cur = page.current;
  return (
    <section className="gt-ov-ready" aria-labelledby="gt-ov-ready-h" data-state={cur ? cur.state : "loading"}>
      <div className="gt-ov-sec-h">
        <h2 id="gt-ov-ready-h">Readiness</h2>
        <ReadStamp view={page as ReadView<unknown>} />
      </div>
      {cur?.state === "ok" ? (
        <StatStrip label="Readiness: required secrets and the gate path">
          {CELLS.map(([key, cell]) => {
            const c = cell(cur.data);
            return <Stat key={key} state={c.state} label={c.label} value={c.value} detail={c.detail} href={c.href} />;
          })}
        </StatStrip>
      ) : null}
      <p className="gt-ov-def">
        The gate path is the worker, the queue and git-host deliveries. Silence for {cur?.state === "ok" ? cur.data.windowHours : 24} h is
        cannot tell, never healthy.
      </p>
    </section>
  );
}

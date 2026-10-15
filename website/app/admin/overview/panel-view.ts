/**
 * The Overview reads ONE endpoint; each of its panels renders through the
 * shared <Panel> as if it were its own read. These adapters turn the page's
 * ReadView plus one panel's server-side state into the ReadView <Panel>
 * expects, so every panel gets the same three states, the same failed copy
 * and the same evidence line ("GET /api/admin/overview → 200 · request id …")
 * without a second fetch.
 *
 * Pure (no React): tests/admin-overview-model.test.js runs both functions.
 */

import type { AdminRead } from "../../lib/admin-fetch";
import { isOverviewFacts, type OverviewFacts, type PanelRead } from "../../lib/admin-overview-model";
import type { ReadView } from "../_ui/useAdminFetch";

/** The page read, with a 2xx body that is not an Overview payload judged as failed — never rendered blank. */
export function overviewView(view: ReadView<unknown>): ReadView<OverviewFacts> {
  const check = (r: AdminRead<unknown> | null): AdminRead<OverviewFacts> | null => {
    if (!r || r.state !== "ok") return r as AdminRead<OverviewFacts> | null;
    if (isOverviewFacts(r.data)) return { state: "ok", data: r.data, meta: r.meta };
    return { state: "failed", kind: "unreadable", message: "The response was not an Overview payload", meta: r.meta };
  };
  const current = check(view.current);
  const lastOk = view.lastOk && isOverviewFacts(view.lastOk.data) ? { state: "ok" as const, data: view.lastOk.data, meta: view.lastOk.meta } : null;
  return { ...view, current, lastOk };
}

function fromPanel<T>(page: Extract<AdminRead<OverviewFacts>, { state: "ok" }>, read: PanelRead<T>): AdminRead<T> {
  if (read.state === "ok") return { state: "ok", data: read.value, meta: page.meta };
  if (read.state === "failed") return { state: "failed", kind: "http", message: read.reason, meta: page.meta };
  return { state: "cannot-tell", reason: read.reason, meta: page.meta };
}

/** One panel's view: the page's failure when the page failed, else the panel's own state. */
export function panelView<T>(page: ReadView<OverviewFacts>, pick: (f: OverviewFacts) => PanelRead<T>): ReadView<T> {
  const cur = page.current;
  const current: AdminRead<T> | null = !cur ? null : cur.state === "ok" ? fromPanel(cur, pick(cur.data)) : cur;
  const lastPanel = page.lastOk ? pick(page.lastOk.data) : null;
  const lastOk = page.lastOk && lastPanel?.state === "ok" ? { state: "ok" as const, data: lastPanel.value, meta: page.lastOk.meta } : null;
  return { ...page, current, lastOk: current?.state === "ok" ? current : lastOk };
}

/** The "decide" sentence and action of a cannot-tell panel, for <Panel cannotTell>. */
export function cannotTellOf<T>(page: ReadView<OverviewFacts>, pick: (f: OverviewFacts) => PanelRead<T>) {
  const cur = page.current;
  if (!cur || cur.state !== "ok") return null;
  const read = pick(cur.data);
  return read.state === "cannot-tell" ? read : null;
}

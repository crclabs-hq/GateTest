/**
 * The Overview reads ONE endpoint; each of its panels renders through the
 * shared <Panel> as if it were its own read. These adapters turn the page's
 * ReadView plus one panel's server-side state into the ReadView <Panel>
 * expects, so every panel gets the same three states, the same failed copy
 * and the same evidence line ("GET /api/admin/overview → 200 · request id …")
 * without a second fetch.
 *
 * A panel's state is its EFFECTIVE read (admin-overview-model.ts
 * effectiveRead): an ok shell around a failed or cannot-tell sub-read is that
 * failure, so the chrome never says "Read Xs ago" over a row that says "Read
 * failed" (review of Gluecron #6490). The rows that did read are still handed
 * to the panel by readPartOf, shown beneath the state, never as the state.
 *
 * Pure (no React): tests/admin-overview-model.test.js runs every function.
 */

import type { AdminRead } from "../../lib/admin-fetch";
import { effectiveRead, isOverviewFacts, type OverviewFacts, type OverviewPanels, type PanelKey, type PanelRead } from "../../lib/admin-overview-model";
import type { ReadView } from "../_ui/useAdminFetch";

/** The value an ok read of panel K carries. */
export type PanelValue<K extends PanelKey> = OverviewPanels[K] extends PanelRead<infer T> ? T : never;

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

const readOf = <K extends PanelKey>(f: OverviewFacts, key: K) => effectiveRead(f.panels, key) as PanelRead<PanelValue<K>>;

/** One panel's view: the page's failure when the page failed, else the panel's effective state. */
export function panelView<K extends PanelKey>(page: ReadView<OverviewFacts>, key: K): ReadView<PanelValue<K>> {
  const cur = page.current;
  const current: AdminRead<PanelValue<K>> | null = !cur ? null : cur.state === "ok" ? fromPanel(cur, readOf(cur.data, key)) : cur;
  const lastPanel = page.lastOk ? readOf(page.lastOk.data, key) : null;
  const lastOk = page.lastOk && lastPanel?.state === "ok" ? { state: "ok" as const, data: lastPanel.value, meta: page.lastOk.meta } : null;
  return { ...page, current, lastOk: current?.state === "ok" ? current : lastOk };
}

/** The "decide" sentence and action of a cannot-tell panel, for <Panel cannotTell>. */
export function cannotTellOf<K extends PanelKey>(page: ReadView<OverviewFacts>, key: K) {
  const cur = page.current;
  if (!cur || cur.state !== "ok") return null;
  const read = readOf(cur.data, key);
  return read.state === "cannot-tell" ? read : null;
}

/** The value of a panel whose own read was ok but a nested read was not: what DID read, shown beneath the state. */
export function readPartOf<K extends PanelKey>(page: ReadView<OverviewFacts>, key: K): PanelValue<K> | null {
  const cur = page.current;
  if (!cur || cur.state !== "ok") return null;
  const own = cur.data.panels[key] as PanelRead<PanelValue<K>>;
  return own.state === "ok" && readOf(cur.data, key).state !== "ok" ? own.value : null;
}

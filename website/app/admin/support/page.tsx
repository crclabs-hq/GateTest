"use client";

/**
 * /admin/support — the support agent's cost, volume, satisfaction and
 * escalations, and its model control. Reads GET /api/admin/support
 * (admin-gated); the control is POST /api/admin/support { model }.
 *
 * Honest states: a section the server could not read says "Cannot tell"
 * with the reason in its own header (pickView), never zeros; the model is
 * shown as answering only when the control is on AND the daily cap is
 * configured AND a key is present, the same three things the budget gate
 * checks first.
 */

import { useState } from "react";
import { Panel, RelativeTime, StatusLabel, useAdminFetch } from "../_ui";
import { DataTable, type Column } from "../feedback/DataTable";
import { pickView, type Picked } from "../feedback/pick-view";
import "../feedback/data-screens.css";
import { ModelPanel, usd, type ModelConfig } from "./ModelPanel";

interface Section { state: "ok" | "not_checked"; reason?: string }
interface RouteCost { calls: number; tokensIn: number; tokensOut: number; usd: number }
interface CostWindow { routes: Record<string, RouteCost>; calls: number; usd: number }
interface Report {
  ok: boolean;
  error?: string;
  generatedAt?: string;
  config?: Section & ModelConfig;
  cost?: Section & { today: CostWindow; d7: CostWindow; d30: CostWindow };
  volume?: Section & { conversationsToday: number; conversations30d: number; messages30d: number; byState: Array<{ state: string; channel: string; n: number }> };
  satisfaction?: Section & { d7: { up: number; down: number; rated: number }; d30: { up: number; down: number; rated: number } };
  escalations?: Section & {
    byReason: Array<{ reason: string; ticket: string; n: number }>;
    recent: Array<{ id: string; at: string; channel: string; reason: string; ticket: string; signedIn: boolean; firstMessage: string | null }>;
  };
}

type SectionKey = "config" | "cost" | "volume" | "satisfaction" | "escalations";
type Body<K extends SectionKey> = NonNullable<Report[K]>;

const ENDPOINT = "/api/admin/support";
const SHAPE = "The server answered, but this part of its answer was not read. No figure is shown because none was read.";

/** One section of the answer, or why it is not there: missing, or the server said "not checked". */
function pickSection<K extends SectionKey>(key: K) {
  return (d: Report): Picked<Body<K>> => {
    const s = d[key] as Body<K> | undefined;
    if (!s) return { ok: false, reason: "the server answered without this section" };
    if (s.state !== "ok") return { ok: false, reason: s.reason || "the server could not check this section" };
    return { ok: true, data: s };
  };
}

const WINDOWS = [
  { key: "today", label: "Today (UTC)" },
  { key: "d7", label: "7 days" },
  { key: "d30", label: "30 days" },
] as const;

type Cost = Body<"cost">;
type WindowRow = (typeof WINDOWS)[number];

const costColumns = (cost: Cost): ReadonlyArray<Column<WindowRow>> => {
  const at = (w: WindowRow) => cost[w.key];
  return [
    { header: "Window", rowHeader: true, cell: (w) => w.label },
    { header: "Calls", mono: true, end: true, cell: (w) => at(w).calls },
    { header: "First tier", mono: true, end: true, cell: (w) => usd(at(w).routes["support:answer"]?.usd ?? 0) },
    { header: "Escalation", mono: true, end: true, cell: (w) => usd(at(w).routes["support:escalate"]?.usd ?? 0) },
    { header: "Total", mono: true, end: true, cell: (w) => <b>{usd(at(w).usd)}</b> },
  ];
};

type Sat = Body<"satisfaction">;
type SatRow = { label: string; up: number; down: number };

const SAT_COLUMNS: ReadonlyArray<Column<SatRow>> = [
  { header: "Window", rowHeader: true, cell: (r) => r.label },
  { header: "Up", mono: true, end: true, cell: (r) => r.up },
  { header: "Down", mono: true, end: true, cell: (r) => (r.down > 0 ? <StatusLabel kind="high">{r.down}</StatusLabel> : r.down) },
];

const satRows = (s: Sat): SatRow[] => [
  { label: "7 days", up: s.d7.up, down: s.d7.down },
  { label: "30 days", up: s.d30.up, down: s.d30.down },
];

type Esc = Body<"escalations">;
type Recent = Esc["recent"][number];
type ByReason = Esc["byReason"][number];

const REASON_COLUMNS: ReadonlyArray<Column<ByReason>> = [
  { header: "Reason", mono: true, rowHeader: true, cell: (r) => r.reason },
  { header: "Ticket", mono: true, cell: (r) => r.ticket },
  { header: "Hand-offs", mono: true, end: true, cell: (r) => r.n },
];

const RECENT_COLUMNS: ReadonlyArray<Column<Recent>> = [
  { header: "When", cell: (r) => <RelativeTime value={r.at} /> },
  { header: "Reason", mono: true, cell: (r) => r.reason },
  { header: "Ticket", mono: true, cell: (r) => (r.ticket === "failed" ? <StatusLabel kind="failed">failed</StatusLabel> : r.ticket) },
  { header: "Signed in", cell: (r) => (r.signedIn ? "yes" : "no") },
  { header: "First message (redacted)", wrap: true, cell: (r) => r.firstMessage ?? "—" },
  { header: "Conversation", mono: true, cell: (r) => <span className="gt-quiet">{r.id}</span> },
];

function Volume({ v }: { v: Body<"volume"> }) {
  return (
    <ul className="gt-ds-rows">
      <li><span className="gt-k">Conversations today</span><span className="gt-v gt-mono">{v.conversationsToday}</span></li>
      <li><span className="gt-k">Conversations, 30 days</span><span className="gt-v gt-mono">{v.conversations30d}</span></li>
      <li><span className="gt-k">Messages, 30 days</span><span className="gt-v gt-mono">{v.messages30d}</span></li>
      {v.byState.map((r) => (
        <li key={`${r.state}-${r.channel}`}>
          <span className="gt-k gt-mono">{r.channel} · {r.state}</span>
          <span className="gt-v gt-mono">{r.n}</span>
        </li>
      ))}
    </ul>
  );
}

export default function AdminSupportPage() {
  const read = useAdminFetch<Report>(ENDPOINT);
  const [busy, setBusy] = useState(false);
  const [controlError, setControlError] = useState<string | null>(null);

  async function setModel(model: "on" | "off") {
    setBusy(true);
    setControlError(null);
    try {
      const res = await fetch(ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ model }),
      });
      if (!res.ok) setControlError(`Could not change the control (HTTP ${res.status})`);
      else read.retry?.();
    } catch (err) {
      setControlError(err instanceof Error ? err.message : "Network error");
    } finally {
      setBusy(false);
    }
  }

  const cannotTell = { explain: SHAPE };

  return (
    <div className="gt-admin-page gt-ds">
      <header className="gt-page-h">
        <h1>Support agent</h1>
        <p>Cost, volume, satisfaction and escalations. Every model call is booked in the usage ledger under support: routes.</p>
      </header>

      <div className="gt-ds-pair">
        <ModelPanel view={pickView(read, pickSection("config"))} busy={busy} error={controlError} onSet={(m) => void setModel(m)} />
        <div className="gt-ds-stack">
          <Panel title="Satisfaction" view={pickView(read, pickSection("satisfaction"))} what="the satisfaction counts" cannotTell={cannotTell}>
            {(s) => <DataTable label="Ratings by window" columns={SAT_COLUMNS} rows={satRows(s)} rowKey={(r) => r.label} />}
          </Panel>
          <Panel title="Volume" view={pickView(read, pickSection("volume"))} what="the conversation volume" cannotTell={cannotTell}>
            {(v) => <Volume v={v} />}
          </Panel>
        </div>
      </div>

      <Panel
        title="Cost (usage ledger, support: routes)"
        view={pickView(read, pickSection("cost"))}
        what="the support cost"
        cannotTell={cannotTell}
        definition="Booked cost of every support model call, from the usage ledger. Today is the UTC day."
      >
        {(c) => <DataTable label="Cost by window" columns={costColumns(c)} rows={WINDOWS} rowKey={(w) => w.key} />}
      </Panel>

      <Panel
        title="Escalations"
        view={pickView(read, pickSection("escalations"))}
        what="the escalations"
        cannotTell={cannotTell}
        isEmpty={(e) => e.byReason.length === 0 && e.recent.length === 0}
        emptyFill="No hand-offs in the last 30 days."
      >
        {(e) => (
          <>
            {e.byReason.length > 0 && (
              <DataTable label="Hand-offs by reason, last 30 days" columns={REASON_COLUMNS} rows={e.byReason} rowKey={(r) => `${r.reason}-${r.ticket}`} />
            )}
            {e.recent.length > 0 && <DataTable label="Recent escalations" columns={RECENT_COLUMNS} rows={e.recent} rowKey={(r) => r.id} />}
          </>
        )}
      </Panel>
    </div>
  );
}

"use client";

/**
 * /admin/feedback — the triage view for the two customer feedback loops.
 * Reads GET /api/admin/feedback (admin-gated): up / down per surface over
 * 7 and 30 days, then the last 200 events with their escalation state.
 * Linked from every issue the escalation opens.
 *
 * Every panel is one of the three read states (Panel): a read that failed is
 * "Failed" with its endpoint and status, never an empty table; an ok read
 * with no rows is "None. Verified: GET … → 200, 0 rows".
 */

import { Panel, RelativeTime, StatusLabel, useAdminFetch } from "../_ui";
import { DataTable, type Column } from "./DataTable";
import { pickView, type Picked } from "./pick-view";
import "./data-screens.css";

interface Row {
  id: string;
  ts: string;
  scan_id: string | null;
  surface: string;
  tier: string | null;
  rating: "up" | "down";
  rule: string | null;
  text: string | null;
  page: string | null;
  escalated: boolean;
  issue_number: number | null;
  escalation_ref: string | null;
}

interface Count { surface: string; up: number; down: number }

interface Payload {
  ok: boolean;
  rows?: Row[];
  counts?: { d7: Count[]; d30: Count[] };
  generatedAt?: string;
  error?: string;
}

const ENDPOINT = "/api/admin/feedback";
const NO_COUNTS = "The server answered without the per-surface counts, so this window was not read.";
const NO_ROWS = "The server answered without the event list, so the events were not read.";

const SHAPE = "The server answered, but this part of its answer was not read. No figure is shown because none was read.";

const isHttpUrl = (v: string) => /^https?:\/\//i.test(v);

const COUNT_COLUMNS: ReadonlyArray<Column<Count>> = [
  { header: "Surface", mono: true, rowHeader: true, cell: (c) => c.surface },
  { header: "Up", mono: true, end: true, cell: (c) => c.up },
  { header: "Down", mono: true, end: true, cell: (c) => c.down },
];

function CountsBody({ counts, window }: { counts: Count[]; window: string }) {
  const up = counts.reduce((n, c) => n + c.up, 0);
  const down = counts.reduce((n, c) => n + c.down, 0);
  return (
    <>
      <p className="gt-ds-sum">
        <StatusLabel kind="pass">{up} up</StatusLabel>
        {down > 0 ? <StatusLabel kind="high">{down} down</StatusLabel> : <span>0 down</span>}
      </p>
      <DataTable label={`Ratings by surface, ${window}`} columns={COUNT_COLUMNS} rows={counts} rowKey={(c) => c.surface} />
    </>
  );
}

function RatingLabel({ rating }: { rating: Row["rating"] }) {
  return rating === "up" ? <StatusLabel kind="pass">Up</StatusLabel> : <StatusLabel kind="high">Down</StatusLabel>;
}

function Escalation({ row }: { row: Row }) {
  if (row.escalation_ref && isHttpUrl(row.escalation_ref)) {
    return (
      <a href={row.escalation_ref} target="_blank" rel="noopener noreferrer">
        #{row.issue_number ?? "issue"}
      </a>
    );
  }
  if (row.rating === "down") return <span className="gt-quiet">not escalated</span>;
  return <span className="gt-quiet">—</span>;
}

const ROW_COLUMNS: ReadonlyArray<Column<Row>> = [
  { header: "When", cell: (r) => <RelativeTime value={r.ts} unknown="unknown time" /> },
  { header: "Surface", mono: true, cell: (r) => r.surface },
  { header: "Tier", mono: true, cell: (r) => r.tier || "—" },
  { header: "Rating", cell: (r) => <RatingLabel rating={r.rating} /> },
  { header: "Rule", mono: true, cell: (r) => r.rule || "—" },
  { header: "Text", wrap: true, cell: (r) => r.text || "—" },
  { header: "Page", mono: true, cell: (r) => r.page || "—" },
  { header: "Escalation", cell: (r) => <Escalation row={r} /> },
];

const pickCounts = (key: "d7" | "d30") => (d: Payload): Picked<Count[]> =>
  d.counts?.[key] ? { ok: true, data: d.counts[key] } : { ok: false, reason: NO_COUNTS };

const pickRows = (d: Payload): Picked<Row[]> => (d.rows ? { ok: true, data: d.rows } : { ok: false, reason: NO_ROWS });

export default function AdminFeedbackPage() {
  const read = useAdminFetch<Payload>(ENDPOINT);
  const d7 = pickView(read, pickCounts("d7"));
  const d30 = pickView(read, pickCounts("d30"));
  const rows = pickView(read, pickRows);

  return (
    <div className="gt-admin-page gt-ds">
      <header className="gt-page-h">
        <h1>Customer feedback</h1>
        <p>
          Scan-result ratings and finding-wrong reports. Down ratings with text and finding-wrong clicks open issues on
          the repository automatically.
        </p>
      </header>

      <div className="gt-ds-pair">
        <Panel
          title="Last 7 days"
          view={d7}
          what="the 7-day ratings"
          isEmpty={(c) => c.length === 0}
          emptyFill="No feedback in this window."
          cannotTell={{ explain: SHAPE }}
        >
          {(c) => <CountsBody counts={c} window="last 7 days" />}
        </Panel>
        <Panel
          title="Last 30 days"
          view={d30}
          what="the 30-day ratings"
          isEmpty={(c) => c.length === 0}
          emptyFill="No feedback in this window."
          cannotTell={{ explain: SHAPE }}
        >
          {(c) => <CountsBody counts={c} window="last 30 days" />}
        </Panel>
      </div>

      <Panel
        title="Events"
        view={rows}
        what="the feedback events"
        cannotTell={{ explain: SHAPE }}
        consequence="No event is shown because none was read."
        isEmpty={(r) => r.length === 0}
        emptyFill="No feedback recorded yet."
        definition="The last 200 feedback events, with the issue each escalation opened. A down rating that carries text, or a finding-wrong click, escalates on its own."
      >
        {(r) => <DataTable label="Feedback events" columns={ROW_COLUMNS} rows={r} rowKey={(row) => row.id} />}
      </Panel>
    </div>
  );
}

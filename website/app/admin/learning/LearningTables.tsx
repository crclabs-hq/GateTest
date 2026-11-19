"use client";

/**
 * The two ruled tables on /admin/learning: the modules whose confidence the
 * dissent has moved, and the dissent events behind them. The action a score
 * leads to is a mark plus a word (shape carries the meaning): trust is the
 * passed orb; downgrade, double-down and suppress climb the severity marks.
 */

import { RelativeTime, StatusLabel, type MarkKind } from "../_ui";
import { DataTable, Pill, type Column } from "../feedback/DataTable";
import { KIND_LABEL, type DissentRow, type TrackedModule } from "./types";

const ACTION_MARK: Record<TrackedModule["action"], MarkKind> = {
  trust: "pass",
  downgrade: "medium",
  "double-down": "high",
  suppress: "blocker",
};

const TRACKED_COLUMNS: ReadonlyArray<Column<TrackedModule>> = [
  { header: "Module", rowHeader: true, cell: (m) => m.module },
  { header: "Pattern", mono: true, cell: (m) => m.patternHash || "(module-level)" },
  { header: "Score", mono: true, end: true, cell: (m) => m.score.toFixed(3) },
  { header: "Action", cell: (m) => <StatusLabel kind={ACTION_MARK[m.action]}>{m.action}</StatusLabel> },
  { header: "Dissent", mono: true, end: true, cell: (m) => m.dissentCount },
  { header: "Repos", mono: true, end: true, cell: (m) => m.distinctRepos },
  { header: "Updated", end: true, cell: (m) => <RelativeTime value={m.updatedAt} unknown="—" /> },
];

const DISSENT_COLUMNS: ReadonlyArray<Column<DissentRow>> = [
  { header: "When", cell: (r) => <RelativeTime value={r.createdAt} unknown="—" /> },
  { header: "Module", cell: (r) => r.module },
  { header: "Kind", cell: (r) => <Pill>{KIND_LABEL[r.kind] || r.kind}</Pill> },
  { header: "Pattern", mono: true, cell: (r) => r.patternHash || "—" },
  { header: "PR #", mono: true, end: true, cell: (r) => r.fixPrNumber ?? "—" },
];

export function TrackedTable({ rows }: { rows: TrackedModule[] }) {
  return <DataTable label="Tracked modules" columns={TRACKED_COLUMNS} rows={rows} rowKey={(m, i) => `${m.module}-${m.patternHash ?? "all"}-${i}`} />;
}

export function DissentTable({ rows }: { rows: DissentRow[] }) {
  return <DataTable label="Recent dissent events" columns={DISSENT_COLUMNS} rows={rows} rowKey={(r) => String(r.id)} />;
}

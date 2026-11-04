"use client";

import { countBySeverity, isForensicModule, ruleIdOf } from "@/app/lib/forensic-scan";
import { buildFindings } from "@/app/components/FindingsPanel";

type Severity = "error" | "warning" | "info";

export interface ForensicRow {
  id: string;
  severity: Severity;
  ruleId: string;
  file: string | null;
  line: number | null;
  message: string;
}

export type ForensicState = "pending" | "scanning" | "complete" | "failed";

interface ModuleLike {
  name: string;
  status: "passed" | "failed" | "skipped" | "pending" | "running";
  checks: number;
  issues: number;
  duration: number;
  details?: string[];
  skipped?: string;
}

/** The forensic modules' findings out of a scan result's module list. */
export function forensicRowsFromModules(modules: ModuleLike[]): ForensicRow[] {
  return buildFindings(modules.filter((m) => isForensicModule(m.name))).map((f) => ({
    id: f.id,
    severity: f.severity,
    ruleId: ruleIdOf(f.raw, f.module),
    file: f.file,
    line: f.line,
    message: f.message,
  }));
}

const SEV_ORDER: Record<Severity, number> = { error: 0, warning: 1, info: 2 };
const SEV_COLOR: Record<Severity, string> = {
  error: "text-[var(--v2-bad)]",
  warning: "text-[var(--v2-warn)]",
  info: "text-[var(--v2-muted)]",
};
const MONO = "font-mono [font-variant-numeric:tabular-nums]";

const EMPTY_TEXT: Record<Exclude<ForensicState, "complete">, string> = {
  pending: "Queued. The forensic scan has not started.",
  scanning: "Scanning for stubbed, hollow and swallowed-error code...",
  failed: "The forensic scan failed.",
};

export default function ForensicFindingsTable({
  state,
  rows,
  error,
}: {
  state: ForensicState;
  rows: ForensicRow[];
  error?: string;
}) {
  const counts = countBySeverity(rows);
  const sorted = [...rows].sort((a, b) => SEV_ORDER[a.severity] - SEV_ORDER[b.severity]);
  const live = state === "pending" || state === "scanning";

  return (
    <section
      aria-label="Forensic scan findings"
      data-state={state}
      className="rounded-[6px] border border-[var(--v2-line)] bg-[var(--v2-bg-alt)] text-[13px] text-[var(--v2-fg)] "
    >
      <header className="flex flex-wrap items-center gap-x-5 gap-y-1 border-b border-[var(--v2-line)] px-4 py-3">
        <h2 className="text-[14px] font-semibold tracking-[-0.015em]">Forensic scan</h2>
        {state === "complete" && (
          <dl className={`flex gap-4 ${MONO}`}>
            {(["error", "warning", "info"] as const).map((s) => (
              <div key={s} className="flex items-baseline gap-1.5">
                <dd className={`${SEV_COLOR[s]} font-semibold`} data-count={s}>{counts[s]}</dd>
                <dt className="text-[var(--v2-muted)]">{s}</dt>
              </div>
            ))}
          </dl>
        )}
        {live && <span className="animate-pulse text-[var(--v2-warn)]" role="status">{state}</span>}
      </header>

      {state === "failed" && (
        <p role="alert" className="px-4 py-4 text-[var(--v2-bad)]">
          {EMPTY_TEXT.failed}{error ? ` ${error}` : ""} Nothing was checked, so this is not a pass.
        </p>
      )}
      {live && <p className="px-4 py-4 text-[var(--v2-muted)]">{EMPTY_TEXT[state]}</p>}
      {state === "complete" && sorted.length === 0 && (
        <p className="px-4 py-4 text-[var(--v2-muted)]">No forensic findings in this scan.</p>
      )}
      {state === "complete" && sorted.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left">
            <thead>
              <tr className="text-[11px] uppercase tracking-wider text-[var(--v2-muted)]">
                <th scope="col" className="px-4 py-2 font-medium">Severity</th>
                <th scope="col" className="px-4 py-2 font-medium">Rule</th>
                <th scope="col" className="px-4 py-2 font-medium">Location</th>
                <th scope="col" className="px-4 py-2 font-medium">Message</th>
              </tr>
            </thead>
            <tbody>
              {sorted.map((r) => (
                <tr key={r.id} className="h-9 border-t border-[var(--v2-line)] hover:bg-[var(--v2-bg)]">
                  <td className={`px-4 py-1.5 font-semibold ${SEV_COLOR[r.severity]}`}>{r.severity}</td>
                  <td className={`px-4 py-1.5 ${MONO}`}>{r.ruleId}</td>
                  <td className={`px-4 py-1.5 ${MONO}`}>{r.file ? `${r.file}${r.line ? `:${r.line}` : ""}` : "-"}</td>
                  <td className="px-4 py-1.5">{r.message}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

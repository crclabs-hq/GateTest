"use client";

/**
 * The two ruled tables on /admin/learning: the modules whose confidence the
 * dissent has moved, and the dissent events behind them.
 */

import { RelativeTime } from "../_ui/RelativeTime";
import { KIND_LABEL, type DissentRow, type TrackedModule } from "./types";

const ACTION_TONE: Record<TrackedModule["action"], string> = {
  trust: "bg-[var(--gt-admin-sel)] text-[var(--gt-admin-sky)] border-[var(--gt-admin-lit-line)]",
  downgrade: "bg-amber-50 text-amber-700 border-amber-200",
  "double-down": "bg-orange-50 text-orange-700 border-orange-200",
  suppress: "bg-red-50 text-red-700 border-red-200",
};

function TrackedTable({ data }: { data: { trackedModules?: TrackedModule[] } }) {
  return (
    <>
              {data.trackedModules && data.trackedModules.length > 0 ? (
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="border-b border-border text-muted">
                        <th className="text-left py-2 font-semibold">Module</th>
                        <th className="text-left py-2 font-semibold">Pattern</th>
                        <th className="text-right py-2 font-semibold">Score</th>
                        <th className="text-left py-2 font-semibold">Action</th>
                        <th className="text-right py-2 font-semibold">Dissent</th>
                        <th className="text-right py-2 font-semibold">Repos</th>
                        <th className="text-right py-2 font-semibold">Updated</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.trackedModules.map((m, i) => (
                        <tr key={`${m.module}-${m.patternHash ?? "all"}-${i}`} className="border-b border-border/40">
                          <td className="py-2 font-medium text-foreground">{m.module}</td>
                          <td className="py-2 font-mono text-muted">{m.patternHash || "(module-level)"}</td>
                          <td className="py-2 text-right font-mono tabular-nums">{m.score.toFixed(3)}</td>
                          <td className="py-2">
                            <span className={`inline-block px-1.5 py-0.5 rounded border text-2xs font-bold uppercase ${ACTION_TONE[m.action]}`}>
                              {m.action}
                            </span>
                          </td>
                          <td className="py-2 text-right font-mono tabular-nums">{m.dissentCount}</td>
                          <td className="py-2 text-right font-mono tabular-nums">{m.distinctRepos}</td>
                          <td className="py-2 text-right text-muted"><RelativeTime value={m.updatedAt} unknown="—" /></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="text-sm text-muted">
                  No modules tracked yet. Once dissent rows accumulate, run &quot;Refresh confidence&quot; to populate.
                </p>
              )}
    </>
  );
}

function DissentTable({ data }: { data: { recentDissent?: DissentRow[] } }) {
  return (
    <>
              {data.recentDissent && data.recentDissent.length > 0 ? (
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="border-b border-border text-muted">
                        <th className="text-left py-2 font-semibold">When</th>
                        <th className="text-left py-2 font-semibold">Module</th>
                        <th className="text-left py-2 font-semibold">Kind</th>
                        <th className="text-left py-2 font-semibold">Pattern</th>
                        <th className="text-right py-2 font-semibold">PR #</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.recentDissent.map((r) => (
                        <tr key={r.id} className="border-b border-border/40">
                          <td className="py-2 text-muted"><RelativeTime value={r.createdAt} unknown="—" /></td>
                          <td className="py-2 font-medium text-foreground">{r.module}</td>
                          <td className="py-2">
                            <span className="inline-block px-1.5 py-0.5 rounded bg-background-alt text-foreground text-2xs font-mono">
                              {KIND_LABEL[r.kind] || r.kind}
                            </span>
                          </td>
                          <td className="py-2 font-mono text-muted">{r.patternHash || "—"}</td>
                          <td className="py-2 text-right font-mono">{r.fixPrNumber ?? "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="text-sm text-muted">No dissent recorded in the window.</p>
              )}
    </>
  );
}

export { TrackedTable, DissentTable };

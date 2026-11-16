"use client";

/**
 * The pictures on /admin/learning: the false-positive-rate trend and the
 * dissent-by-kind breakdown. Pure CSS (no chart library).
 */

import { KIND_LABEL, type TrendBucket, type TrendData } from "./types";

function TrendSummary({
  summary,
  totalDissent,
}: {
  summary: TrendData["summary"];
  totalDissent: number;
}) {
  if (!summary || summary.direction === "no-data") {
    return (
      <p className="text-sm text-muted mb-3">
        No dissent recorded yet — ship a few customer scans, the trend will populate.
      </p>
    );
  }
  if (summary.direction === "insufficient-data") {
    return (
      <p className="text-sm text-muted mb-3">
        {totalDissent} dissent event{totalDissent === 1 ? "" : "s"} recorded so far —
        need at least two non-empty buckets before a trend can be drawn.
      </p>
    );
  }
  const tone =
    summary.direction === "improving"
      ? "text-[var(--gt-admin-sky)]"
      : summary.direction === "regressing"
        ? "text-amber-700"
        : "text-foreground";
  const arrow =
    summary.direction === "improving" ? "↓" : summary.direction === "regressing" ? "↑" : "→";
  return (
    <div className="flex items-baseline gap-3 mb-3">
      <span className={`text-2xl font-bold tabular-nums ${tone}`}>
        {arrow} {Math.abs(summary.deltaPercent)}%
      </span>
      <span className="text-sm text-muted">
        FP rate {summary.direction === "regressing" ? "regressed" : summary.direction === "improving" ? "improved" : "stayed flat"} vs the start of the window
        {" "}
        ({(summary.firstBucketRate ?? 0).toFixed(2)} → {(summary.lastBucketRate ?? 0).toFixed(2)}).
        {totalDissent > 0 && ` Based on ${totalDissent} dissent event${totalDissent === 1 ? "" : "s"}.`}
      </span>
    </div>
  );
}

function TrendChart({ buckets }: { buckets: TrendBucket[] }) {
  // Pure-CSS bar+line chart — no chart-library dep. Bars = dissent
  // count (left axis); a tinted overlay band = computed FP rate
  // (right axis, 0-100%).
  const maxDissent = Math.max(1, ...buckets.map((b) => b.totalDissent));
  return (
    <div className="overflow-x-auto">
      <div className="flex items-end gap-1 min-h-30 pt-2">
        {buckets.map((b) => {
          const heightPct = b.totalDissent === 0 ? 0 : Math.max(2, (b.totalDissent / maxDissent) * 100);
          const ratePct = b.fpRate == null ? 0 : Math.round(b.fpRate * 100);
          return (
            <div
              key={b.date}
              className="flex flex-col items-center min-w-6 flex-1 group"
              title={`${b.date} · dissent=${b.totalDissent} · FP=${b.fpRate ?? "n/a"} · repos=${b.distinctRepos}`}
            >
              <div className="relative w-full flex items-end" style={{ height: 110 }}>
                <div
                  className="w-full rounded-t transition-all"
                  style={{
                    height: `${heightPct}%`,
                    background:
                      b.fpRate == null
                        ? "var(--color-surface-light)"
                        : "var(--gt-admin-lacquer-fill)",
                    opacity: b.fpRate == null ? 0.3 : 0.85,
                  }}
                />
                {b.fpRate != null && (
                  <span
                    className="absolute -top-1 left-1/2 -translate-x-1/2 text-2xs font-mono font-bold text-foreground bg-surface-solid rounded px-0.5 opacity-0 group-hover:opacity-100 transition-opacity"
                  >
                    {ratePct}%
                  </span>
                )}
              </div>
              <span className="text-2xs text-muted mt-1 font-mono truncate w-full text-center">
                {b.date.slice(5)}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function KindBar({ kind, count, total }: { kind: string; count: number; total: number }) {
  const pct = total > 0 ? Math.round((count / total) * 100) : 0;
  return (
    <div className="flex items-center gap-2 text-xs">
      <span className="font-medium text-foreground w-44 truncate">{KIND_LABEL[kind] || kind}</span>
      <div className="flex-1 h-2 rounded-full bg-background-alt overflow-hidden">
        <div className="h-full rounded-full" style={{ width: `${pct}%`, background: "var(--gt-admin-lacquer-fill)" }} />
      </div>
      <span className="text-muted tabular-nums w-20 text-right">{count} ({pct}%)</span>
    </div>
  );
}

export { TrendSummary, TrendChart, KindBar };

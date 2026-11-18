"use client";

/**
 * The two pictures on /admin/learning: the false-positive-rate trend and the
 * dissent-by-kind breakdown. Pure CSS (no chart library). Each bar is
 * lacquered glass with a lit edge (learning.css) and carries its numbers as
 * text, so a reader who cannot see the bar still gets the figure: the trend
 * columns are focusable and named, the kind rows print count and share.
 */

import { StatusLabel } from "../_ui";
import { KIND_LABEL, type KindBreakdown, type TrendBucket, type TrendSummaryData } from "./types";

export function TrendSummary({ summary, totalDissent }: { summary: TrendSummaryData | undefined; totalDissent: number }) {
  if (!summary || summary.direction === "no-data") {
    return <p className="gt-ds-note">No dissent recorded yet. Ship a few customer scans and the trend will populate.</p>;
  }
  if (summary.direction === "insufficient-data") {
    return (
      <p className="gt-ds-note">
        {totalDissent} dissent event{totalDissent === 1 ? "" : "s"} recorded so far. A trend needs at least two non-empty buckets.
      </p>
    );
  }
  const { direction } = summary;
  const arrow = direction === "improving" ? "↓" : direction === "regressing" ? "↑" : "→";
  const word = direction === "regressing" ? "regressed" : direction === "improving" ? "improved" : "stayed flat";
  const kind = direction === "regressing" ? "high" : direction === "improving" ? "pass" : "low";
  return (
    <div className="gt-trend-sum">
      <span className="gt-trend-fig">
        {arrow} {Math.abs(summary.deltaPercent)}%
      </span>
      <StatusLabel kind={kind}>{direction === "flat" ? "Flat" : direction === "improving" ? "Improving" : "Regressing"}</StatusLabel>
      <span className="gt-trend-words">
        FP rate {word} against the start of the window ({(summary.firstBucketRate ?? 0).toFixed(2)} →{" "}
        {(summary.lastBucketRate ?? 0).toFixed(2)}).
        {totalDissent > 0 && ` Based on ${totalDissent} dissent event${totalDissent === 1 ? "" : "s"}.`}
      </span>
    </div>
  );
}

function bucketLabel(b: TrendBucket): string {
  const rate = b.fpRate == null ? "no FP rate computed" : `FP rate ${b.fpRate}`;
  return `${b.date}: ${b.totalDissent} dissent, ${rate}, ${b.distinctRepos} repos`;
}

export function TrendChart({ buckets }: { buckets: TrendBucket[] }) {
  const maxDissent = Math.max(1, ...buckets.map((b) => b.totalDissent));
  return (
    <div className="gt-trend" role="list" aria-label="Dissent per bucket">
      {buckets.map((b) => {
        const heightPct = b.totalDissent === 0 ? 0 : Math.max(2, (b.totalDissent / maxDissent) * 100);
        return (
          <div key={b.date} className="gt-trend-col" role="listitem" tabIndex={0} aria-label={bucketLabel(b)} title={bucketLabel(b)}>
            <div className="gt-trend-well">
              <div className="gt-trend-bar" data-rate={b.fpRate == null ? "none" : "set"} style={{ height: `${heightPct}%`, display: heightPct === 0 ? "none" : undefined }} />
              {b.fpRate != null && <span className="gt-trend-rate">{Math.round(b.fpRate * 100)}%</span>}
            </div>
            <span className="gt-trend-date">{b.date.slice(5)}</span>
          </div>
        );
      })}
    </div>
  );
}

function KindRow({ kind, count, total }: { kind: string; count: number; total: number }) {
  const ratio = total > 0 ? count / total : 0;
  const pct = Math.round(ratio * 100);
  return (
    <li>
      <span>{KIND_LABEL[kind] || kind}</span>
      <span className="gt-meter" aria-hidden="true">
        {count > 0 && <i style={{ width: `${Math.max(3, ratio * 100)}%` }} />}
      </span>
      <span className="gt-kind-n">
        {count} ({pct}%)
      </span>
    </li>
  );
}

export function KindBars({ kinds, total }: { kinds: KindBreakdown[]; total: number }) {
  return (
    <ul className="gt-kinds">
      {kinds.map((k) => (
        <KindRow key={k.kind} kind={k.kind} count={k.n} total={total} />
      ))}
    </ul>
  );
}

"use client";

/**
 * /admin/learning — the closed feedback loop's operator dashboard.
 *
 * Surfaces the loop's state so an operator can:
 *   - see which modules are getting noisy (low confidence score)
 *   - see which modules are stable (high confidence score)
 *   - see the dissent kind breakdown (where signals come from)
 *   - manually trigger a confidence refresh after dissent flows in
 *   - spot drift (a module's score dropping) before it hurts customers
 *
 * Three reads (the dissent summary, the refresh status, the trend), each its
 * own state: a figure whose read failed says "Failed" in its own cell and
 * never shows a zero. Auth: the admin cookie, checked by ./layout.tsx for the
 * page and by the API routes for the data.
 */

import { useState } from "react";
import { Panel, StatStrip, useAdminFetch } from "../_ui";
import "../feedback/data-screens.css";
import "./learning.css";
import { KindBars, TrendChart, TrendSummary } from "./LearningCharts";
import { figure, score, StarTile, sumKinds } from "./LearningParts";
import { DissentTable, TrackedTable } from "./LearningTables";
import type { LearningData, RefreshStatus, TrendData } from "./types";

export default function LearningDashboard() {
  const learning = useAdminFetch<LearningData>("/api/admin/learning");
  const status = useAdminFetch<RefreshStatus>("/api/admin/learning/refresh");
  const trend = useAdminFetch<TrendData>("/api/admin/learning/trend");
  const [refreshing, setRefreshing] = useState(false);
  const [refreshMessage, setRefreshMessage] = useState<{ text: string; failed: boolean } | null>(null);

  const reload = () => {
    learning.retry?.();
    status.retry?.();
    trend.retry?.();
  };

  async function refresh() {
    setRefreshing(true);
    setRefreshMessage(null);
    try {
      const res = await fetch("/api/admin/learning/refresh", { method: "POST" });
      const json = (await res.json()) as { ok: boolean; updated?: number; scanned?: number; message?: string; error?: string };
      if (json.ok) {
        setRefreshMessage({ text: json.message || `Refreshed ${json.updated} rows from ${json.scanned} aggregates.`, failed: false });
        reload();
      } else {
        setRefreshMessage({ text: json.error || "refresh failed", failed: true });
      }
    } catch (e) {
      setRefreshMessage({ text: e instanceof Error ? e.message : "request failed", failed: true });
    } finally {
      setRefreshing(false);
    }
  }

  const windowDays = (d: LearningData) => d.meta?.windowDays || 30;

  return (
    <div className="gt-admin-page gt-ds">
      <div className="gt-learn-head">
        <StarTile />
        <div className="gt-learn-title">
          <header className="gt-page-h">
            <h1>Learning</h1>
            <p>How often each module is overruled, and the confidence score that follows from it. Refresh after dissent flows in.</p>
          </header>
        </div>
        <button type="button" onClick={() => void refresh()} disabled={refreshing} className="gt-admin-btn gt-admin-btn-primary">
          {refreshing ? "Refreshing…" : "Refresh confidence"}
        </button>
      </div>

      {refreshMessage && (
        refreshMessage.failed ? (
          <p role="alert" className="gt-admin-callout">{refreshMessage.text}</p>
        ) : (
          <p role="status" className="gt-ds-banner">{refreshMessage.text}</p>
        )
      )}

      <StatStrip label="Learning figures">
        {figure(status, "Modules tracked", (s) => ({ value: s.tracked, detail: s.lowestScoreModule ? `lowest: ${s.lowestScoreModule}` : undefined }))}
        {figure(status, "Lowest score", (s) => ({ value: score(s.minScore) }))}
        {figure(status, "Highest score", (s) => ({ value: score(s.maxScore) }))}
        {figure(learning, "Dissent in window", (d) => ({ value: sumKinds(d), detail: `last ${windowDays(d)} days` }))}
      </StatStrip>

      <div className="gt-ds-pair">
        <Panel
          title="FP-rate trend"
          view={trend}
          what="the false-positive trend"
          isEmpty={(t) => !t.buckets || t.buckets.length === 0}
          emptyFill="No dissent recorded in the window, so there is no trend to draw."
          definition="Each column is one bucket: its height is the dissent in that bucket, and the rate appears on hover or focus. Lower is better. The rate floors at 20% for any bucket with dissent (the conservative 5x multiplier in module-confidence.js), so the shape of the trend is the signal, not the absolute number."
        >
          {(t) => (
            <>
              <p className="gt-ds-hint">
                {t.meta?.daysBack || 90} days in {t.meta?.bucketDays || 7}-day buckets
              </p>
              <TrendSummary summary={t.summary} totalDissent={t.meta?.totalDissentRows || 0} />
              <TrendChart buckets={t.buckets ?? []} />
            </>
          )}
        </Panel>
        <Panel
          title="Dissent by kind"
          view={learning}
          what="the dissent breakdown"
          isEmpty={(d) => !d.kindsBreakdown || d.kindsBreakdown.length === 0}
          emptyFill="No dissent recorded in the window."
        >
          {(d) => (
            <>
              <p className="gt-ds-hint">{windowDays(d)}-day window</p>
              <KindBars kinds={d.kindsBreakdown ?? []} total={sumKinds(d)} />
            </>
          )}
        </Panel>
      </div>

      <Panel
        title="Tracked modules"
        view={learning}
        what="the tracked modules"
        isEmpty={(d) => !d.trackedModules || d.trackedModules.length === 0}
        emptyFill='No modules tracked yet. Once dissent rows accumulate, run "Refresh confidence" to populate.'
      >
        {(d) => <TrackedTable rows={d.trackedModules ?? []} />}
      </Panel>

      <Panel
        title="Recent dissent events"
        view={learning}
        what="the recent dissent events"
        isEmpty={(d) => !d.recentDissent || d.recentDissent.length === 0}
        emptyFill="No dissent recorded in the window."
      >
        {(d) => <DissentTable rows={d.recentDissent ?? []} />}
      </Panel>
    </div>
  );
}

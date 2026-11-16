"use client";

/**
 * Phase 5.2.4 — /admin/learning operator dashboard.
 *
 * Surfaces the closed-feedback-loop's state so an operator can:
 *   - see which modules are getting noisy (low confidence score)
 *   - see which modules are stable (high confidence score)
 *   - see the dissent kind breakdown (where signals come from)
 *   - manually trigger a confidence refresh after dissent flows in
 *   - spot drift (a module's score dropping) before it hurts customers
 *
 * Auth: same admin-cookie pattern. Page itself just renders; auth
 * happens in the API routes.
 */

import { useCallback, useEffect, useState } from "react";
import { Stat } from "../_ui/Stat";
import { KindBar, TrendChart, TrendSummary } from "./LearningCharts";
import { Card } from "./LearningParts";
import { DissentTable, TrackedTable } from "./LearningTables";
import type { LearningData, RefreshStatus, TrendData } from "./types";

export default function LearningDashboard() {
  const [data, setData] = useState<LearningData | null>(null);
  const [status, setStatus] = useState<RefreshStatus | null>(null);
  const [trend, setTrend] = useState<TrendData | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [refreshMessage, setRefreshMessage] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const [learningRes, statusRes, trendRes] = await Promise.all([
        fetch("/api/admin/learning").then((r) => r.json() as Promise<LearningData>),
        fetch("/api/admin/learning/refresh").then((r) => r.json() as Promise<RefreshStatus>),
        fetch("/api/admin/learning/trend").then((r) => r.json() as Promise<TrendData>),
      ]);
      if (!learningRes.ok) {
        setError(learningRes.error || "Failed to load learning data");
      } else {
        setData(learningRes);
      }
      if (statusRes.ok) setStatus(statusRes);
      if (trendRes.ok) setTrend(trendRes);
    } catch (e) {
      setError(e instanceof Error ? e.message : "request failed");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function refresh() {
    setRefreshing(true);
    setRefreshMessage("");
    try {
      const res = await fetch("/api/admin/learning/refresh", { method: "POST" });
      const json = (await res.json()) as { ok: boolean; updated?: number; scanned?: number; message?: string; error?: string };
      if (json.ok) {
        setRefreshMessage(json.message || `Refreshed ${json.updated} rows from ${json.scanned} aggregates.`);
        await load();
      } else {
        setRefreshMessage(json.error || "refresh failed");
      }
    } catch (e) {
      setRefreshMessage(e instanceof Error ? e.message : "request failed");
    } finally {
      setRefreshing(false);
    }
  }

  const totalDissent = (data?.kindsBreakdown || []).reduce((s, k) => s + (k.n || 0), 0);

  return (
    <div className="gt-admin-page">
      <div className="max-w-6xl mx-auto">
        <div className="mb-6 flex items-start justify-between flex-wrap gap-3">
          <div>
            <div className="flex items-center gap-2 mb-1">
              <span
                className="inline-flex items-center justify-center w-7 h-7 rounded-md text-xs font-bold text-white"
                style={{ background: "var(--gt-admin-brand-fill)" }}
                aria-hidden
              >
                ✦
              </span>
              <h1 className="text-2xl sm:text-3xl font-bold text-foreground">Learning</h1>
              <span className="text-2xs uppercase tracking-wider font-bold px-1.5 py-0.5 rounded bg-accent/10 text-accent border border-accent/20">
                5.2 — Closed feedback loop
              </span>
            </div>
            <p className="text-sm text-muted">
              Per-module confidence scores driven by customer dissent. Modules in red are being downgraded or suppressed.
              Refresh weekly via cron or manually from this page after dissent flows in.
            </p>
          </div>
          <button
            type="button"
            onClick={refresh}
            disabled={refreshing}
            className="btn-primary px-5 py-2 text-sm disabled:opacity-50"
          >
            {refreshing ? "Refreshing…" : "Refresh confidence"}
          </button>
        </div>

        {refreshMessage && (
          <div className="p-3 rounded-lg bg-[var(--gt-admin-sel)] border border-[var(--gt-admin-lit-line)] text-sm text-[var(--gt-admin-sky)] mb-4">
            {refreshMessage}
          </div>
        )}
        {error && (
          <div className="p-4 rounded-lg bg-red-50 border border-red-200 text-sm text-red-700 mb-4">
            {error}
          </div>
        )}

        {/* Headline stats */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-6">
          <Stat label="Modules tracked" value={status?.tracked ?? 0} />
          <Stat
            label="Lowest score"
            value={status?.minScore != null ? status.minScore.toFixed(2) : "—"}
          />
          <Stat label="Highest score" value={status?.maxScore != null ? status.maxScore.toFixed(2) : "—"} />
          <Stat
            label="Dissent (30d)"
            value={totalDissent}
          />
        </div>

        {loading && !data && (
          <div className="p-8 text-center text-sm text-muted">Loading learning data…</div>
        )}

        {data && (
          <div className="space-y-6">
            {/* Phase 6.2.5 — FP-rate trend chart. Proves the closed
                feedback loop is working: dissent volume + computed
                FP rate over time, with a one-line headline summary. */}
            {trend && trend.ok && trend.buckets && trend.buckets.length > 0 && (
              <Card title={`FP-rate trend (${trend.meta?.daysBack || 90}d, ${trend.meta?.bucketDays || 7}d buckets)`}>
                <TrendSummary summary={trend.summary} totalDissent={trend.meta?.totalDissentRows || 0} />
                <TrendChart buckets={trend.buckets} />
                <p className="mt-3 text-2xs text-muted">
                  Each bar = one bucket. Bar height = total dissent in that bucket.
                  Dotted line = computed FP-rate (right axis). Lower = better. The
                  scoring math intentionally floors at 20% for any bucket with dissent
                  (matches the conservative 5× multiplier in module-confidence.js) —
                  the SHAPE of the trend is the signal, not the absolute number.
                </p>
              </Card>
            )}

            {/* Kinds breakdown */}
            {data.kindsBreakdown && data.kindsBreakdown.length > 0 && (
              <Card title={`Dissent by kind (${data.meta?.windowDays || 30}d window)`}>
                <div className="space-y-1.5">
                  {data.kindsBreakdown.map((k) => (
                    <KindBar key={k.kind} kind={k.kind} count={k.n} total={totalDissent} />
                  ))}
                </div>
              </Card>
            )}

            {/* Tracked modules */}
            <Card title={`Tracked modules (${data.trackedModules?.length || 0})`}>
              <TrackedTable data={data} />
            </Card>

            {/* Recent dissent */}
            <Card title={`Recent dissent events (${data.recentDissent?.length || 0})`}>
              <DissentTable data={data} />
            </Card>
          </div>
        )}

        <p className="text-center text-xs text-muted pt-6">
          Phase 5.2 closed feedback loop · cron `0 6 * * 1` · gatetest.io
        </p>
      </div>
    </div>
  );
}

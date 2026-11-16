"use client";

/**
 * Platform Siblings health widget — shown inside the admin command center.
 *
 * Renders three cards (the platform — Tallrig today —, Gluecron, GateTest) each surfacing up/down,
 * latency, and last-updated. Fetched from /api/admin/platform-siblings which
 * aggregates the public /api/platform-status endpoint on each sibling with
 * a 3s timeout and 30s server-side cache.
 */

import { useCallback, useEffect, useState } from "react";
import { PLATFORM_ID, PLATFORM_NAME } from "../../lib/platform-config";
import { RelativeTime } from "../_ui/RelativeTime";

type SiblingStatus = "up" | "down" | "unreachable" | "needs_key";

interface SiblingResult {
  id: string; // PLATFORM_ID ("tallrig" today) | "gluecron" | "gatetest"
  name: string;
  url: string;
  status: SiblingStatus;
  healthy: boolean;
  latency_ms: number | null;
  version: string | null;
  commit: string | null;
  last_updated: string | null;
  error: string | null;
  checked_at: string;
}

interface AggregateReport {
  siblings: SiblingResult[];
  generated_at: string;
  cached: boolean;
}

function statusPalette(status: SiblingStatus) {
  switch (status) {
    case "up":
      return {
        dot: "bg-[image:var(--gt-admin-orb)]",
        pulse: "bg-[var(--gt-admin-blue-mark)]/40",
        text: "text-[var(--gt-admin-sky)]",
        label: "UP",
        border: "border-[var(--gt-admin-lit-line)]",
      };
    case "down":
      return {
        dot: "bg-amber-400",
        pulse: "bg-amber-400/40",
        text: "text-amber-300",
        label: "DOWN",
        border: "border-amber-500/20",
      };
    // Answered, but key-gated — we were not allowed to observe health. Slate,
    // not red: this is a gap in our credentials, not an outage to page on.
    case "needs_key":
      return {
        dot: "bg-slate-400",
        pulse: "bg-slate-400/40",
        text: "text-slate-300",
        label: "NEEDS KEY",
        border: "border-slate-500/20",
      };
    case "unreachable":
    default:
      return {
        dot: "bg-red-400",
        pulse: "bg-red-400/40",
        text: "text-red-300",
        label: "UNREACHABLE",
        border: "border-red-500/20",
      };
  }
}

export default function PlatformSiblings() {
  const [report, setReport] = useState<AggregateReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setError("");
    try {
      const res = await fetch("/api/admin/platform-siblings", { cache: "no-store" });
      if (!res.ok) {
        setError(`HTTP ${res.status}`);
        return;
      }
      const data = (await res.json()) as AggregateReport;
      setReport(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : "network error");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    // Refresh every 30s (matches server cache TTL).
    const interval = setInterval(load, 30_000);
    return () => clearInterval(interval);
  }, [load]);

  return (
    <div className="rounded-xl bg-[var(--gt-admin-surface-2)] border border-[var(--gt-admin-line)] p-5 mb-6">
      <div className="flex items-center justify-between mb-4">
        <div>
          <h3 className="text-sm font-bold text-[var(--gt-admin-ink-1)]">Platform Family</h3>
          <p className="text-xs text-[var(--gt-admin-ink-2)]">
            Live health across {PLATFORM_NAME}, Merjax, and GateTest.
            {report?.cached && <span className="ml-1">(cached)</span>}
          </p>
        </div>
        <button
          onClick={load}
          disabled={loading}
          className="gt-admin-btn text-xs"
        >
          {loading && !report ? "Loading…" : "Refresh"}
        </button>
      </div>

      {error && (
        <p className="text-xs text-red-300 mb-3">
          Could not load sibling health: <span className="font-mono">{error}</span>
        </p>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {(report?.siblings ?? [
          { id: PLATFORM_ID, name: PLATFORM_NAME },
          { id: "gluecron" as const, name: "Merjax" },
          { id: "gatetest" as const, name: "GateTest" },
        ]).map((s) => {
          const full = "status" in s ? (s as SiblingResult) : null;
          const palette = full ? statusPalette(full.status) : statusPalette("unreachable");
          return (
            <div
              key={s.id}
              className={`rounded-lg bg-panel border ${full ? palette.border : "border-white/10"} p-4`}
            >
              <div className="flex items-center justify-between mb-2">
                <span className="text-sm font-semibold text-white">{s.name}</span>
                {full ? (
                  <span className="flex items-center gap-1.5">
                    <span className="relative flex h-2 w-2">
                      <span
                        className={`animate-ping absolute inline-flex h-full w-full rounded-full ${palette.pulse} opacity-75`}
                      />
                      <span className={`relative inline-flex rounded-full h-2 w-2 ${palette.dot}`} />
                    </span>
                    <span className={`text-2xs font-bold font-mono ${palette.text}`}>
                      {palette.label}
                    </span>
                  </span>
                ) : (
                  <span className="text-2xs font-bold font-mono text-white/30">—</span>
                )}
              </div>

              <dl className="space-y-1 text-xs">
                <div className="flex items-center justify-between">
                  <dt className="text-white/40">Latency</dt>
                  <dd className="font-mono text-white/70">
                    {full?.latency_ms != null ? `${full.latency_ms}ms` : "—"}
                  </dd>
                </div>
                <div className="flex items-center justify-between">
                  <dt className="text-white/40">Last seen</dt>
                  <dd className="font-mono text-white/70" title={full?.last_updated ?? undefined}>
                    {full ? <RelativeTime value={full.last_updated || full.checked_at} unknown="—" /> : "—"}
                  </dd>
                </div>
                <div className="flex items-center justify-between">
                  <dt className="text-white/40">Version</dt>
                  <dd className="font-mono text-white/70 truncate max-w-35" title={full?.version ?? undefined}>
                    {full?.version ?? "—"}
                  </dd>
                </div>
                {full?.commit && (
                  <div className="flex items-center justify-between">
                    <dt className="text-white/40">Commit</dt>
                    <dd className="font-mono text-white/70">{full.commit.slice(0, 7)}</dd>
                  </div>
                )}
                {full?.error && (
                  <div className="pt-1 mt-1 border-t border-white/5">
                    <p className="text-2xs text-red-300 font-mono truncate" title={full.error}>
                      {full.error}
                    </p>
                  </div>
                )}
              </dl>
            </div>
          );
        })}
      </div>

      {report?.generated_at && (
        <p className="text-2xs text-[var(--gt-admin-ink-2)] mt-3 font-mono">
          Generated <RelativeTime value={report.generated_at} />
        </p>
      )}
    </div>
  );
}

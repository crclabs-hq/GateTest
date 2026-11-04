"use client";

import { useEffect, useState } from "react";
import CountUp from "./CountUp";

interface StatsPayload {
  scans_completed: number;
  repos_scanned: number;
  avg_score: number | null;
}

function fmt(n: number): string {
  if (n >= 1000) return `${Math.floor(n / 100) * 100}+`;
  return String(n);
}

export default function LiveStats() {
  const [stats, setStats] = useState<StatsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/stats/public")
      .then((r) => {
        if (!r.ok) throw new Error(`stats answered ${r.status}`);
        return r.json();
      })
      .then((d: StatsPayload | null) => {
        if (cancelled) return;
        if (d && d.scans_completed > 0) setStats(d);
        setLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setError(true);
        setLoading(false);
      });
    return () => { cancelled = true; };
  }, []);

  // Loading: a same-height placeholder so the page does not jump when the figures arrive.
  if (loading) {
    return <div className="h-11 rounded-xl bg-surface-light border border-border animate-pulse" aria-hidden="true" data-live-stats="loading" />;
  }
  // Error or empty (no scans yet): this strip is decoration, so it shows nothing rather than a
  // zero or an apology. It never prints a figure it did not read.
  if (error || !stats) return null;

  return (
    <div className="flex flex-wrap items-center justify-center gap-x-8 gap-y-3 py-3 px-4 rounded-xl bg-surface-light border border-border text-sm">
      <LiveStat value={fmt(stats.scans_completed)} label="scans completed" />
      {stats.repos_scanned > 0 && (
        <LiveStat value={fmt(stats.repos_scanned)} label="repos scanned" />
      )}
      {stats.avg_score !== null && (
        <LiveStat value={`${Math.round(stats.avg_score)}/100`} label="avg score" />
      )}
    </div>
  );
}

function LiveStat({ value, label }: { value: string; label: string }) {
  return (
    <span className="flex items-baseline gap-1.5">
      <span className="font-extrabold tabular-nums text-foreground">
        <CountUp value={value} duration={1200} />
      </span>
      <span className="text-accent">{label}</span>
    </span>
  );
}

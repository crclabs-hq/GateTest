/**
 * <HomeSelfScan> — "we eat our own dog food" trust badge.
 *
 * Reads live data from the in-memory self-scan store via the shared lib
 * (see website/app/lib/self-scan-status.js, populated by CI publishes to
 * /api/internal/self-scan-status). When no live publish has arrived
 * (fresh deploy, CI secret unset), falls back to the last MEASURED
 * self-scan committed at website/app/data/self-scan-fallback.json —
 * dated and labeled as such, never presented as live. A trust panel
 * showing "STANDBY / Awaiting first scan" is anti-trust; a dated real
 * result is honest.
 */

import Link from "next/link";
import selfScanFallback from "../data/self-scan-fallback.json";
import * as selfScanStore from "@/app/lib/control/stores/self-scan";
import { getDb } from "@/app/lib/db";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const engineBuild = require("@/app/lib/engine-build") as { buildStamp(): { commit: string } };

// CommonJS interop — shared with the route handler + the unit tests.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const selfScanStatus = require("@/app/lib/self-scan-status") as {
  getLatestStatus(nowMs?: number): unknown;
  describePublication(a: { latest: unknown; deployedCommit: string }): { status: string };
  getLatestStatusDurable(a: { store: unknown; sql: unknown }): Promise<unknown>;
  deriveBadgeState(data: unknown, fetchError?: unknown, publication?: { status: string }): {
    variant: "passed" | "blocked" | "stale" | "unverified" | "awaiting";
    labelText: string;
    metricLine: string | null;
    commitShaShort: string | null;
    ariaLabel: string;
  };
  // One definition, imported: the live badge and this fallback must name the
  // same suite the same way (tests/module-count-sync.test.js does not catch
  // small non-3-digit counts like "42/42" going unlabeled — this is that fix).
  SELF_SCAN_SUITE_LABEL: string;
};

interface LatestStatus {
  status?: string;
  gateStatus?: "PASSED" | "BLOCKED";
  modulesPassedCount?: number;
  modulesTotalCount?: number;
  errorCount?: number;
  warningCount?: number;
  ageMinutes?: number;
  commitSha?: string;
  scannedAt?: string;
  durationMs?: number;
}

export default async function HomeSelfScan() {
  // The durable store, not this process's memory: a restart empties memory, not the database.
  let sql = null;
  try { sql = getDb(); } catch { /* not checked: no database; the store answers not_checked */ }
  const latest = (await selfScanStatus.getLatestStatusDurable({ store: selfScanStore, sql })) as LatestStatus & { source?: string };
  const publication = selfScanStatus.describePublication({ latest, deployedCommit: engineBuild.buildStamp().commit });
  const liveData = latest as LatestStatus | null;
  const liveBadge = selfScanStatus.deriveBadgeState(liveData, undefined, publication);

  // No live publish yet → fall back to the last measured, committed result.
  const usingFallback = liveBadge.variant === "awaiting";
  const data: LatestStatus | null = usingFallback
    ? {
        gateStatus: selfScanFallback.gateStatus as "PASSED" | "BLOCKED",
        errorCount: selfScanFallback.errorCount,
        warningCount: selfScanFallback.warningCount,
        modulesPassedCount: selfScanFallback.modulesPassedCount,
        modulesTotalCount: selfScanFallback.modulesTotalCount,
        durationMs: selfScanFallback.durationMs ?? undefined,
        scannedAt: selfScanFallback.scannedAt,
        commitSha: selfScanFallback.commitSha,
      }
    : liveData;
  const measuredDate = usingFallback
    ? new Date(selfScanFallback.scannedAt).toISOString().slice(0, 10)
    : null;
  const badge = usingFallback
    ? (() => {
        const passed = data?.gateStatus === "PASSED";
        const metricLine =
          `${data?.modulesPassedCount}/${data?.modulesTotalCount} modules (${selfScanStatus.SELF_SCAN_SUITE_LABEL}) · ` +
          `${data?.errorCount} blocking errors · measured ${measuredDate}`;
        return {
          variant: (passed ? "passed" : "blocked") as "passed" | "blocked",
          labelText: passed ? "GREEN" : "BLOCKED",
          metricLine,
          commitShaShort: data?.commitSha ? data.commitSha.slice(0, 7) : null,
          ariaLabel: `Self-scan status: ${passed ? "GREEN" : "BLOCKED"} (last measured ${measuredDate}). ${metricLine}`,
        };
      })()
    : liveBadge;

  const isLive = !usingFallback;
  const neutral = badge.variant === "stale" || badge.variant === "unverified";
  // Green only for a pass of the live commit; a stale or unverified pass is neutral.
  const statusColor =
    badge.variant === "passed"
      ? "text-emerald-400"
      : badge.variant === "blocked"
      ? "text-rose-400"
      : "text-slate-400";
  const dotColor =
    badge.variant === "passed"
      ? "bg-emerald-400"
      : badge.variant === "blocked"
      ? "bg-rose-400"
      : "bg-slate-400";

  const passedCount = data?.modulesPassedCount;
  const totalCount = data?.modulesTotalCount;
  const errorCount = data?.errorCount;
  const warningCount = data?.warningCount;
  const durationSec =
    typeof data?.durationMs === "number" ? (data.durationMs / 1000).toFixed(1) : null;
  const ageMinutes = typeof data?.ageMinutes === "number" ? data.ageMinutes : null;

  return (
    <section id="self-scan" className="py-20 px-6 border-t border-border">
      <div className="mx-auto max-w-5xl">
        <div className="text-center mb-10">
          <span className="text-sm font-semibold text-accent uppercase tracking-wider">
            Don&apos;t trust us
          </span>
          <h2 className="text-3xl sm:text-4xl font-bold mt-4 mb-3 text-foreground">
            Trust the green.
          </h2>
          <p className="text-muted text-base max-w-2xl mx-auto">
            GateTest runs against itself on every push to main. If our own gate
            were red we&apos;d have no business asking you to use it.{" "}
            {isLive
              ? "Below is the live status panel — same shape you'll see on your repo."
              : `Below is the last measured result, from ${measuredDate} — the same panel you'll see on your repo. It goes live once CI publishes its next self-scan.`}
          </p>
        </div>

        <div
          className="rounded-2xl bg-panel text-panel-foreground shadow-2xl overflow-hidden"
          role="status"
          aria-live="polite"
          aria-label={badge.ariaLabel}
        >
          {/* Terminal-style header */}
          <div className="px-5 py-3 flex items-center gap-2 border-b border-panel-border">
            <span className="w-2.5 h-2.5 rounded-full bg-danger" />
            <span className="w-2.5 h-2.5 rounded-full bg-warning" />
            <span className="w-2.5 h-2.5 rounded-full bg-success" />
            <span className="ml-2 text-2xs text-panel-muted font-mono">
              crclabs-hq/gatetest &nbsp;&middot;&nbsp; main &nbsp;&middot;&nbsp; gate
              {badge.commitShaShort && (
                <>
                  &nbsp;&middot;&nbsp;
                  <span className="text-panel-foreground/60">{badge.commitShaShort}</span>
                </>
              )}
            </span>
            <span
              className={`ml-auto inline-flex items-center gap-1.5 text-2xs font-semibold ${
                isLive && !neutral ? "text-emerald-400" : "text-slate-400"
              }`}
            >
              <span className="relative flex h-1.5 w-1.5" aria-hidden="true">
                {isLive && !neutral && (
                  <span
                    className={`animate-ping absolute inline-flex h-full w-full rounded-full ${dotColor} opacity-75`}
                  />
                )}
                <span
                  className={`relative inline-flex rounded-full h-1.5 w-1.5 ${dotColor}`}
                />
              </span>
              {isLive ? (neutral ? "LAST SCAN" : "LIVE") : `MEASURED ${measuredDate}`}
            </span>
          </div>

          <div className="p-6 sm:p-8">
            {/* Status hero row */}
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-8 pb-6 border-b border-panel-border">
              <div>
                <div className="text-xs uppercase tracking-wider text-panel-muted font-semibold mb-2">
                  Our own gate
                </div>
                <div className="flex items-baseline gap-3 flex-wrap">
                  <span className={`text-4xl font-bold ${statusColor} tracking-tight`}>
                    {badge.labelText}
                  </span>
                  <span className="text-sm text-panel-muted font-mono">
                    {badge.metricLine
                      ? badge.metricLine
                      : "self-scan workflow runs on every push to main"}
                  </span>
                </div>
              </div>
              <Link
                href="https://github.com/crclabs-hq/GateTest/actions"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-panel-alt border border-panel-border text-sm text-panel-foreground/80 hover:text-panel-foreground hover:bg-white/10 hover:border-white/20 transition-colors"
              >
                View CI runs
                <span aria-hidden="true">&rarr;</span>
              </Link>
            </div>

            {/* Module sample grid — representative of what the gate runs */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-x-4 gap-y-2 text-sm font-mono">
              {[
                "syntax",
                "lint",
                "secrets",
                "codeQuality",
                "security",
                "ssrf",
                "tlsSecurity",
                "cookieSecurity",
                "accessibility",
                "performance",
                "ciSecurity",
                "dockerfile",
                "kubernetes",
                "dependencies",
                "redos",
                "money-float",
              ].map((mod) => (
                <div
                  key={mod}
                  className="flex items-center gap-2 py-1 text-panel-foreground/70"
                >
                  <span className="text-emerald-400" aria-hidden="true">&#10003;</span>
                  <span className="text-panel-foreground/85">{mod}</span>
                </div>
              ))}
              {typeof totalCount === "number" && totalCount > 16 && (
                <div className="flex items-center gap-2 py-1 col-span-2 sm:col-span-4 text-panel-muted text-xs italic">
                  ...{totalCount - 16} more modules in this scan
                </div>
              )}
            </div>

            {/* Bottom stats — live values when available, static labels otherwise */}
            <div className="mt-8 pt-6 border-t border-panel-border grid grid-cols-3 gap-4">
              <SelfStat
                label="Scan time"
                value={durationSec ? `${durationSec}s` : "—"}
              />
              <SelfStat
                label="Last run"
                value={
                  ageMinutes !== null
                    ? formatAge(ageMinutes)
                    : measuredDate ?? "Awaiting"
                }
              />
              <SelfStat label="Soft-fail policy" value="Never" />
            </div>

            {/* Stats footer — renders for live AND measured-fallback data */}
            {typeof errorCount === "number" && (
              <div className="mt-4 text-xs text-panel-muted font-mono">
                Errors: {errorCount} &middot; Warnings: {warningCount ?? 0} &middot;
                Modules passed: {passedCount}/{totalCount}
              </div>
            )}
          </div>
        </div>

        <p className="text-xs text-muted text-center mt-6">
          The self-scan workflow lives in{" "}
          <code className="font-mono text-accent">.github/workflows/ci.yml</code>.
          Bible Forbidden #24 means{" "}
          <code className="font-mono">continue-on-error: true</code> is banned
          on the gate step — so a red gate would block the commit, not just
          warn.
        </p>
      </div>
    </section>
  );
}

function SelfStat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-2xs uppercase tracking-wider text-panel-muted font-semibold">
        {label}
      </div>
      <div className="text-sm font-bold text-panel-foreground/90 tabular-nums mt-1 font-mono">
        {value}
      </div>
    </div>
  );
}

function formatAge(minutes: number): string {
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${Math.round(minutes)}m ago`;
  if (minutes < 60 * 24) return `${Math.round(minutes / 60)}h ago`;
  return `${Math.round(minutes / (60 * 24))}d ago`;
}

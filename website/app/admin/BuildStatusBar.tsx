"use client";

import { useLiveRefresh } from "./useLiveRefresh";
import { formatRelative } from "../lib/relative-time";
import { Mark, isMarkKind, type MarkKind } from "./_ui";

interface BuildStatus {
  deployedShortCommit: string;
  buildAgeSeconds: number | null;
  buildStale: boolean | null;
  /** lib/admin-build-status.ts deployRelation() — the readiness line's mark and words. */
  relation?: { mark: string; text: string };
  main: {
    status: "ahead" | "behind" | "identical" | "diverged" | "unknown";
    behindBy: number | null;
    checked: boolean;
  };
}

/** A build age in seconds, as of `now`, in the console's one relative-time form. */
function formatAge(seconds: number | null, now: number): string {
  if (seconds === null) return "at an unknown time";
  return formatRelative(now - seconds * 1000, now) ?? "at an unknown time";
}

/**
 * The relation to main, as the server words it (deployRelation). Stale means
 * deployed ≠ main, never age (admin PR #6): the age below is a fact, not a
 * verdict. An answer without a relation is cannot tell, never "up to date".
 */
function relationOf(status: BuildStatus): { mark: MarkKind; text: string } {
  const r = status.relation;
  if (r && isMarkKind(r.mark) && r.text) return { mark: r.mark, text: r.text };
  return { mark: "notrun", text: "vs main: cannot tell" };
}

/**
 * Top-bar fact strip — live deployed commit vs origin/main, deploy freshness.
 * Re-reads every 30s while the tab is visible; a failed refresh keeps the
 * last reading and marks it stale rather than blanking the bar.
 */
export function BuildStatusBar() {
  const live = useLiveRefresh<BuildStatus>("/api/admin/build-status");
  const status = live.data;

  if (!status && live.error) {
    return <div className="gt-admin-topbar-facts"><span className="gt-admin-fact"><span className="gt-admin-dot warn" /> build status not checked — {live.error}</span></div>;
  }
  if (!status) {
    return <div className="gt-admin-topbar-facts"><span className="gt-admin-fact">loading build status…</span></div>;
  }

  const relation = relationOf(status);

  return (
    <div className="gt-admin-topbar-facts">
      <span className="gt-admin-fact" title={`Deployed commit ${status.deployedShortCommit}`}>
        <span className="gt-admin-dot" /> <code>{status.deployedShortCommit}</code>
      </span>
      <span className="gt-admin-fact" data-mark={relation.mark} title="Stale means deployed ≠ main, never age">
        <Mark kind={relation.mark} /> {relation.text}
      </span>
      <span className="gt-admin-fact">deployed {formatAge(status.buildAgeSeconds, live.now)}</span>
      <span className="gt-admin-fact" title={live.error ?? "Re-read every 30s while this tab is visible"}>
        {live.error ? <span className="gt-admin-dot warn" /> : null}
        {live.error ? "stale · " : ""}checked {formatRelative(live.lastOkAt, live.now) ?? "never"}
      </span>
    </div>
  );
}

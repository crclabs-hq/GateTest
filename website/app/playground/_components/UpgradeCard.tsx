"use client";

import Link from "next/link";
import { SalesClosedNote, SalesGate } from "@/app/components/SalesGate";
import { HOSTED_FULL_SCAN_MODULES } from "@/app/lib/module-count";
import { SAMPLE_REPORT_LINK } from "@/app/lib/sample-report";
import { price } from "@/app/lib/product-catalog.ts";

const TARGET = "min-h-11 inline-flex items-center justify-center px-5 rounded-xl text-sm font-bold";

/**
 * What comes after a free result. Prices render only while sales are KNOWN to
 * be open (the one gate, components/SalesGate.tsx); paused or unreadable, the
 * card shows that sentence (the caller's paused message, else the gate's own
 * line) and the free action instead: scan another repository.
 * One primary action per state: Full Scan while open, the free scan otherwise.
 */
export function UpgradeCard({ repoUrl, upgradeNote, salesMessage }: { repoUrl: string; upgradeNote: string; salesMessage?: string }) {
  const repo = encodeURIComponent(repoUrl);
  const freeAction = (
    <a href="#playground-repo-url" className={`btn-cta ${TARGET}`}>Scan another repository</a>
  );
  return (
    <div className="card-highlight p-6 space-y-4" data-upgrade-card="">
      <div className="space-y-1">
        <p className="text-sm font-bold text-foreground">{upgradeNote}</p>
        <p className="text-xs text-muted">
          The full scan runs the {HOSTED_FULL_SCAN_MODULES}-module repository suite: N+1 queries, race conditions,
          money float bugs, TLS bypasses, secret rotation age, PR size enforcement and more.
        </p>
      </div>
      <SalesGate
        closed={
          <div className="space-y-3">
            {salesMessage ? <p role="status" className="text-sm text-foreground-secondary">{salesMessage}</p> : <SalesClosedNote />}
            {freeAction}
          </div>
        }
      >
        <div className="flex flex-wrap gap-3">
          <Link href={`/checkout?tier=full&repo=${repo}`} className={`btn-cta ${TARGET}`}>Full Scan — {price("full")}</Link>
          <Link href={`/checkout?tier=scan_fix&repo=${repo}`} className={`btn-secondary ${TARGET}`}>Scan + Fix — {price("scan_fix")}</Link>
          <Link href={`/checkout?tier=nuclear&repo=${repo}`} className={`btn-secondary ${TARGET}`}>Forensic — {price("nuclear")}</Link>
        </div>
        <p className="mt-3 text-xs text-muted">One-time payment · Never auto-renews · Results in minutes</p>
      </SalesGate>
      {SAMPLE_REPORT_LINK && (
        <p className="text-xs text-muted">
          Not sure what a full report looks like?{" "}
          <a href={SAMPLE_REPORT_LINK} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center underline hover:text-foreground transition-colors">
            See our own repository&apos;s current full-scan findings
          </a>
        </p>
      )}
    </div>
  );
}

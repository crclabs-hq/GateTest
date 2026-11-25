"use client";

import { HOSTED_FULL_SCAN_MODULES, HOSTED_QUICK_TIER_MODULES, TOTAL_MODULES } from "@/app/lib/module-count";
import { tierPrice } from "@/app/lib/format-price";
import { TIERS } from "@/app/lib/checkout-tiers";
import { SalesGate } from "@/app/components/SalesGate";

interface UpgradeCardsProps {
  tier: string;
  totalIssues: number;
  upgrading: boolean;
  onUpgrade: (tier: string) => void;
}

const CARD = "group p-5 rounded-lg border border-border bg-[var(--surface-solid)] hover:border-accent/40 hover:shadow-md transition-all text-left disabled:opacity-60";

/**
 * The upgrade offer for a scan-only tier. A paid prompt: it renders only while
 * the sales switch reads "open" (SalesGate is fail-closed), and every price and
 * module count is read from its one home (checkout-tiers, module-count). No
 * "most popular" or "recommended" label: nothing measures either.
 */
export function UpgradeCards({ tier, totalIssues, upgrading, onUpgrade }: UpgradeCardsProps) {
  const quick = tier === "quick";
  return (
    <SalesGate closed={null}>
      <div className="p-6 rounded-xl border-2 border-accent/30 bg-gradient-to-br from-accent/10 via-accent/5 to-transparent">
        <h2 className="font-bold text-foreground mb-2 text-xl">
          {totalIssues === 1 ? "Want this fixed automatically?" : `Want these ${totalIssues} issues fixed automatically?`}
        </h2>
        <p className="text-sm text-muted mb-5">
          Your <span className="font-semibold">{quick ? "Quick" : "Full"}</span> scan found them. On a fix plan the fix engine reads each finding it can fix, writes the fix, generates a regression test, then opens a pull request on your repo. Findings it cannot fix automatically are listed for manual review.
        </p>
        <div className={`grid grid-cols-1 ${quick ? "md:grid-cols-3" : "md:grid-cols-2"} gap-4`}>
          {quick && (
            <button type="button" onClick={() => onUpgrade("full")} disabled={upgrading} className={CARD}>
              <p className="font-bold text-foreground mb-1 text-base">{TIERS.full.name} &mdash; {tierPrice("full")}</p>
              <p className="text-xs text-muted leading-relaxed">The {HOSTED_FULL_SCAN_MODULES}-module repository suite (of the {TOTAL_MODULES}-module engine) instead of {HOSTED_QUICK_TIER_MODULES}. Same scan-only delivery, full coverage. You see every issue, then decide what to fix.</p>
            </button>
          )}
          <button type="button" onClick={() => onUpgrade("scan_fix")} disabled={upgrading} className={CARD}>
            <p className="font-bold text-foreground mb-1 text-base">
              {upgrading ? "Redirecting to checkout…" : `${TIERS.scan_fix.name} — ${tierPrice("scan_fix")}`}
            </p>
            <p className="text-xs text-muted leading-relaxed">
              Everything in Full <span className="font-semibold text-foreground">plus</span> the fix engine opens a PR for the findings it can fix, with regression tests and pair-review. Some findings need manual review and are not in the PR.
            </p>
          </button>
          <button type="button" onClick={() => onUpgrade("nuclear")} disabled={upgrading} className={CARD}>
            <p className="font-bold text-foreground mb-1 text-base">{TIERS.nuclear.name} &mdash; {tierPrice("nuclear")}</p>
            <p className="text-xs text-muted leading-relaxed">Scan + Fix + per-finding AI diagnosis + attack-chain correlation + board-ready CISO executive summary.</p>
          </button>
        </div>
        <p className="mt-5 text-xs text-muted text-center">Per-scan payment via Stripe &middot; one-time, no subscription</p>
      </div>
    </SalesGate>
  );
}

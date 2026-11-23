"use client";

import { HOSTED_FULL_SCAN_MODULES, HOSTED_QUICK_TIER_MODULES, TOTAL_MODULES } from "@/app/lib/module-count";

interface UpgradeCardsProps {
  scanResult: { totalIssues: number } | null;
  params: { tier: string };
  upgradingToFix: boolean;
  handleUpgradeToFix: (tier: string) => void;
}

/** The upgrade offer for Quick / Full customers (scan-only tiers), personalised with this scan's issue count. */
export function UpgradeCards({ scanResult, params, upgradingToFix, handleUpgradeToFix }: UpgradeCardsProps) {
  return (
  <div className="p-6 rounded-xl border-2 border-accent/30 bg-gradient-to-br from-accent/10 via-accent/5 to-transparent relative overflow-hidden">
    {/* Subtle glow accent */}
    <div aria-hidden="true" className="absolute -top-24 -right-24 w-64 h-64 bg-accent/10 rounded-full blur-3xl pointer-events-none" />
    <div className="relative">
      <h2 className="font-bold text-foreground mb-2 text-xl">
        {scanResult?.totalIssues === 1 ? "Want this fixed automatically?" : `Want these ${scanResult?.totalIssues} issues fixed automatically?`}
      </h2>
      <p className="text-sm text-muted mb-5">
        Your <span className="font-semibold">{params.tier === "quick" ? "Quick" : "Full"}</span> scan found them. Upgrade tiers and the fix engine reads each finding, writes the fix, generates a regression test, then opens a pull request on your repo.
      </p>
      <div className={`grid grid-cols-1 ${params.tier === "quick" ? "md:grid-cols-3" : "md:grid-cols-2"} gap-4`}>
        {params.tier === "quick" && (
          <button
            type="button"
            onClick={() => handleUpgradeToFix("full")}
            disabled={upgradingToFix}
            className="group p-5 rounded-lg border border-border bg-[var(--surface-solid)]hover:border-accent/40 hover:shadow-md transition-all text-left disabled:opacity-60"
          >
            <p className="text-xs uppercase tracking-wider text-muted/70 font-semibold mb-1">Step 1</p>
            <p className="font-bold text-foreground mb-1 text-base">Full Scan &mdash; $99</p>
            <p className="text-xs text-muted leading-relaxed">The {HOSTED_FULL_SCAN_MODULES}-module repository suite (of the {TOTAL_MODULES}-module engine) instead of {HOSTED_QUICK_TIER_MODULES}. Same scan-only delivery, full coverage. You see every issue, then decide what to fix.</p>
          </button>
        )}
        <button
          type="button"
          onClick={() => handleUpgradeToFix("scan_fix")}
          disabled={upgradingToFix}
          className="group relative p-5 rounded-lg border-2 border-accent bg-[var(--surface-solid)]hover:bg-accent/5 hover:shadow-lg transition-all text-left ring-2 ring-accent/20 disabled:opacity-60"
        >
          <div className="absolute -top-2.5 left-4 px-2 py-0.5 rounded-full bg-brand text-white text-2xs font-bold uppercase tracking-wider">
            Most popular
          </div>
          <p className="text-xs uppercase tracking-wider text-accent font-semibold mb-1 mt-1">Recommended for you</p>
          <p className="font-bold text-foreground mb-1 text-base">
            {upgradingToFix ? "Redirecting to checkout…" : "Scan + Fix — $199"}
          </p>
          <p className="text-xs text-muted leading-relaxed">
            Everything in Full <span className="font-semibold text-foreground">plus</span> the fix engine opens a PR with up to {scanResult?.totalIssues} fixes, regression tests, and pair-review. The auto-fix loop.
          </p>
        </button>
        <button
          type="button"
          onClick={() => handleUpgradeToFix("nuclear")}
          disabled={upgradingToFix}
          className="group p-5 rounded-lg border border-border bg-[var(--surface-solid)]hover:border-accent/40 hover:shadow-md transition-all text-left disabled:opacity-60"
        >
          <p className="text-xs uppercase tracking-wider text-muted/70 font-semibold mb-1">For CTOs</p>
          <p className="font-bold text-foreground mb-1 text-base">Forensic Scan &mdash; $399</p>
          <p className="text-xs text-muted leading-relaxed">Scan + Fix + per-finding AI diagnosis + attack-chain correlation + board-ready CISO executive summary.</p>
        </button>
      </div>
      <p className="mt-5 text-xs text-muted text-center">
        Per-scan payment via Stripe &middot; one-time, no subscription &middot; <span className="text-teal-700 font-medium">gets sharper with every scan</span>
      </p>
    </div>
  </div>
  );
}

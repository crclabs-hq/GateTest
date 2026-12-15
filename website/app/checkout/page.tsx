"use client";
// /checkout?tier=<tier>&repo=<url> — Stripe Checkout bridge. SalesGate comes FIRST:
// while paused this page shows no price, no form and makes no POST.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { TIERS } from "@/app/lib/checkout-tiers";
import { SalesClosedNote, SalesGate } from "@/app/components/SalesGate";
import { refHeaders } from "@/app/lib/adoption-client";
import { customerApiError } from "@/app/lib/api-error";
import ConsentClickwrap from "@/app/components/checkout/ConsentClickwrap";

const REPO_FREE_TIERS = new Set(["mcp"]);
const URL_TIERS = new Set(["web_scan", "wp_health"]);
const formatPrice = (cents: number, recurring?: boolean): string => `$${Math.round(cents / 100)}${recurring ? "/mo" : ""}`;
const noSubscribe = () => () => {};
const useTierFromUrl = (): string =>
  useSyncExternalStore(noSubscribe, () => (new URLSearchParams(window.location.search).get("tier") || "").trim(), () => "");

export default function CheckoutPage() {
  return (
    <div className="flex-1 flex items-center justify-center bg-[var(--v2-bg)] px-6 py-16 sm:py-24">
      <div className="v2-wrap-narrow max-w-md w-full text-center">
        <h1 className="sr-only">Checkout</h1>
        <SalesGate loading={<CheckingSales />} closed={<CheckoutClosed />}><CheckoutOpen /></SalesGate>
        <div className="mt-6">
          <Link href="/" className="text-sm text-[var(--v2-muted)] hover:text-[var(--v2-fg)]">&larr; Back to GateTest</Link>
        </div>
      </div>
    </div>
  );
}

function CheckingSales() {
  return <p role="status" className="text-sm text-[var(--v2-muted)]">Checking whether paid scans are on sale&hellip;</p>;
}

/** Paused or unreadable status: name the plan, show SalesClosedNote, and offer real free exits (no price). */
function CheckoutClosed() {
  const tier = useTierFromUrl();
  const tierInfo = tier ? TIERS[tier] : undefined;
  return (
    <>
      <h2 className="v2-h1 !text-2xl sm:!text-3xl mb-2">{tierInfo ? tierInfo.name : "Paid scans are not on sale"}</h2>
      {tierInfo && <p className="text-sm text-[var(--v2-muted)] mb-4">Not on sale right now.</p>}
      <SalesClosedNote className="justify-center text-left mb-8" />
      <Link href="/playground" className="v2-btn v2-btn-primary w-full justify-center">Run the free scan</Link>
      <div className="mt-8 text-left">
        <h3 className="text-sm font-semibold text-[var(--v2-fg)] mb-3">What still works</h3>
        <ul className="space-y-2 text-sm">
          <li><Link href="/scan/preview" className="text-[var(--v2-accent)] hover:underline">Preview a public repository</Link> <span className="text-[var(--v2-muted)]">free, in your browser</span></li>
          <li><Link href="/github/setup" className="text-[var(--v2-accent)] hover:underline">Install the GitHub App</Link> <span className="text-[var(--v2-muted)]">scans on every pull request</span></li>
          <li><Link href="/developers" className="text-[var(--v2-accent)] hover:underline">Run the CLI yourself</Link> <span className="text-[var(--v2-muted)]">the engine is free to run</span></li>
          <li><Link href="/pricing" className="text-[var(--v2-accent)] hover:underline">See what each plan includes</Link></li>
          <li><Link href="/support" className="text-[var(--v2-accent)] hover:underline">Ask a question</Link></li>
        </ul>
      </div>
    </>
  );
}

function CheckoutOpen() {
  const [tier, setTier] = useState<string>("");
  const [repoUrl, setRepoUrl] = useState<string>("");
  const [signInHref, setSignInHref] = useState<string>("/login?next=%2Fcheckout");
  const [phase, setPhase] = useState<"init" | "sign_in" | "consent" | "redirecting" | "form" | "error" | "paused">("init");
  const [error, setError] = useState<string>("");
  const started = useRef(false);

  async function startCheckout(t: string, target: string, consentReceiptId: string) {
    setPhase("redirecting");
    setError("");
    const body: Record<string, string> = { tier: t, consentReceiptId };
    if (target) {
      if (URL_TIERS.has(t)) body.url = target;
      else body.repoUrl = target;
    }
    try {
      const res = await fetch("/api/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...refHeaders() },
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => ({}))) as { checkoutUrl?: string; error?: string; code?: string };
      if (data.checkoutUrl) { window.location.href = data.checkoutUrl; return; }
      if (res.status === 401 || data.code === "sign_in_required") { setPhase("sign_in"); return; }
      if (data.code === "sales_paused") { setError(customerApiError(data, "")); setPhase("paused"); return; }
      setError(customerApiError(data, "Could not start checkout. Please try again."));
      setPhase("error");
    } catch {
      setError("Network error starting checkout. Please try again.");
      setPhase("error");
    }
  }

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const sp = new URLSearchParams(window.location.search);
    const t = (sp.get("tier") || "").trim();
    const repo = (sp.get("repo") || sp.get("repoUrl") || sp.get("url") || "").trim();
    setTier(t);
    setRepoUrl(repo);
    setSignInHref(`/login?next=${encodeURIComponent(`${window.location.pathname}${window.location.search}`)}`);
    if (!t || !TIERS[t]) { setError(t ? `Unknown tier "${t}".` : "No tier selected."); setPhase("error"); return; }
    if (TIERS[t].target === "account") {
      fetch("/api/auth/me?optional=1", { cache: "no-store" })
        .then((res) => { if (!res.ok) throw new Error("auth_probe_failed"); return res.json(); })
        .then((me: { authenticated?: boolean; login?: string }) => setPhase(me && me.login && me.authenticated !== false ? "consent" : "sign_in"))
        .catch(() => setPhase("consent"));
      return;
    }
    setPhase(repo || REPO_FREE_TIERS.has(t) ? "consent" : "form");
  }, []);

  const tierInfo = tier ? TIERS[tier] : undefined;
  const needsTargetInput = Boolean(tierInfo && !REPO_FREE_TIERS.has(tier) && tierInfo.target !== "account");

  return (
    <>
      {tierInfo && phase !== "paused" && (
        <>
          <h2 className="v2-h1 !text-2xl sm:!text-3xl mb-1">{tierInfo.name}</h2>
          <p className="text-lg font-semibold mb-2 v2-mono">{formatPrice(tierInfo.priceInCents, tierInfo.recurring)}</p>
          <p className="text-[var(--v2-muted)] text-sm mb-8">{tierInfo.description}</p>
        </>
      )}
      {phase === "redirecting" && (
        <div className="flex items-center justify-center gap-3">
          <div className="w-5 h-5 border-2 border-[var(--v2-accent)] border-t-transparent rounded-full animate-spin" />
          <span className="text-sm text-[var(--v2-muted)]">Taking you to secure checkout…</span>
        </div>
      )}
      {phase === "sign_in" && tierInfo && (
        <div>
          <p className="text-sm text-[var(--v2-muted)] mb-6 leading-relaxed">
            Sign in to your GateTest account to continue &mdash; this plan is recorded against your account.
          </p>
          <Link href={signInHref} className="v2-btn v2-btn-primary w-full justify-center">Sign in to continue</Link>
        </div>
      )}
      {/* GT-C.7: mandatory clickwrap; no Checkout Session is created without its logged receipt. */}
      {phase === "consent" && tierInfo && (
        <ConsentClickwrap
          target={{ tier, ...(repoUrl ? (URL_TIERS.has(tier) ? { url: repoUrl } : { repoUrl }) : {}) }}
          onConsent={(consentReceiptId) => startCheckout(tier, repoUrl, consentReceiptId)}
        />
      )}
      {phase === "form" && tierInfo && (
        <form onSubmit={(e) => { e.preventDefault(); if (repoUrl.trim()) setPhase("consent"); }}>
          <label htmlFor="repo-url" className="block text-sm text-[var(--v2-muted)] mb-2 text-left">
            {URL_TIERS.has(tier) ? "Which website should we scan?" : "Which repository should we scan?"}
          </label>
          <input
            id="repo-url" type="text" inputMode="url" required value={repoUrl}
            onChange={(e) => setRepoUrl(e.target.value)}
            placeholder={URL_TIERS.has(tier) ? "https://yoursite.com" : "https://github.com/owner/repo"}
            className="w-full px-4 py-3 rounded-[var(--v2-radius-sm)] border border-[var(--v2-line-strong)] bg-transparent text-sm mb-4 text-[var(--v2-fg)]"
          />
          <button type="submit" className="v2-btn v2-btn-primary w-full justify-center">Continue to checkout</button>
          <p className="mt-4 text-xs text-[var(--v2-muted)] leading-relaxed">
            By continuing you agree to the{" "}
            <Link href="/legal/terms" className="text-[var(--v2-accent)] hover:underline">Terms of Service</Link>,{" "}
            <Link href="/legal/privacy" className="text-[var(--v2-accent)] hover:underline">Privacy Policy</Link> and{" "}
            <Link href="/legal/refunds" className="text-[var(--v2-accent)] hover:underline">Refund Policy</Link>.
            Payment is taken securely by Stripe; card details never touch our servers.
          </p>
        </form>
      )}
      {phase === "paused" && (
        <div role="status">
          <p className="text-sm text-[var(--v2-fg)] mb-6 leading-relaxed">{error}</p>
          <Link href="/playground" className="v2-btn v2-btn-primary w-full justify-center">Run the free scan</Link>
        </div>
      )}
      {phase === "error" && (
        <div>
          <p className="text-sm text-[var(--v2-bad)] mb-6">{error}</p>
          {tierInfo ? (
            <div className="flex flex-col gap-3">
              {needsTargetInput && (
                <button type="button" onClick={() => setPhase("form")} className="v2-btn v2-btn-primary w-full justify-center">
                  {URL_TIERS.has(tier) ? "Edit website URL" : "Edit repository URL"}
                </button>
              )}
              <button type="button" onClick={() => setPhase("consent")} className={`${needsTargetInput ? "v2-btn" : "v2-btn v2-btn-primary"} w-full justify-center`}>
                Try again
              </button>
            </div>
          ) : (
            <Link href="/pricing" className="v2-btn v2-btn-primary w-full justify-center">See plans &amp; pricing</Link>
          )}
        </div>
      )}
    </>
  );
}

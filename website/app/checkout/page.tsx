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
import "./checkout.css";

const REPO_FREE_TIERS = new Set(["mcp"]);
const URL_TIERS = new Set(["web_scan", "wp_health"]);
const formatPrice = (cents: number, recurring?: boolean): string => `$${Math.round(cents / 100)}${recurring ? "/mo" : ""}`;
const noSubscribe = () => () => {};
const useTierFromUrl = (): string =>
  useSyncExternalStore(noSubscribe, () => (new URLSearchParams(window.location.search).get("tier") || "").trim(), () => "");

export default function CheckoutPage() {
  return (
    <div className="co-stage">
      <h1 className="sr-only">Checkout</h1>
      <SalesGate loading={<CheckingSales />} closed={<CheckoutClosed />}><CheckoutOpen /></SalesGate>
    </div>
  );
}

const Solo = ({ children }: { children: React.ReactNode }) => <div className="co-grid co-solo"><div className="co-plate">{children}</div></div>;

/** What happens after the button, per kind of purchase: the three ruled steps beside the plate. */
function NextSteps({ tier, recurring, account }: { tier: string; recurring?: boolean; account?: boolean }) {
  const deliver = URL_TIERS.has(tier) ? ["Your full report opens", "You return to the scan with every finding and its fix unlocked. No account needed."]
    : account ? ["It is on your account", "The plan or pack is active on your account as soon as Stripe confirms. Manage it from /account."]
    : recurring ? ["Your subscription starts", "Access is active as soon as Stripe confirms; the key or confirmation arrives by e-mail."]
    : ["Your scan starts", "The scan is queued the moment Stripe confirms and the report opens when it finishes."];
  const rows = [["Confirm", "Agree to the terms and tell us who is buying. We keep a receipt of it."],
    ["Pay with Stripe", "Card details are entered on Stripe and never reach our servers. Charged once, up front."], deliver];
  return <ol className="co-steps">{rows.map(([t, d], i) => <li key={t}><i>0{i + 1}</i><span><strong>{t}</strong>{d}</span></li>)}</ol>;
}

function CheckingSales() {
  return <Solo><p role="status" className="co-fine">Checking whether paid scans are on sale&hellip;</p></Solo>;
}

/** Paused or unreadable status: name the plan, show SalesClosedNote, and offer real free exits (no price). */
function CheckoutClosed() {
  const tier = useTierFromUrl();
  const tierInfo = tier ? TIERS[tier] : undefined;
  return (
    <Solo>
      <p className="co-eyebrow">Checkout</p>
      <h2 className="co-title !text-3xl sm:!text-4xl mb-3">{tierInfo ? tierInfo.name : "Paid scans are not on sale"}</h2>
      {tierInfo && <p className="co-fine !mt-0 mb-4">Not on sale right now.</p>}
      <SalesClosedNote className="text-left mb-2" />
      <Link href="/playground" className="v2-btn v2-btn-primary co-btn">Run the free scan</Link>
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
    </Solo>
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
  const summary = Boolean(tierInfo) && phase !== "paused";

  return (
    <div className={summary ? "co-grid" : "co-grid co-solo"}>
      {summary && tierInfo && (
        <div>
          <p className="co-eyebrow">Secure checkout</p>
          <h2 className="co-title">{tierInfo.name}</h2>
          <p className="co-price"><b>{formatPrice(tierInfo.priceInCents, tierInfo.recurring)}</b><span>{tierInfo.recurring ? "USD, billed monthly, cancel any time" : "USD, one payment, no subscription"}</span></p>
          <p className="co-desc">{tierInfo.description}</p>
          {repoUrl && <p className="co-fine">For <span className="v2-mono">{repoUrl}</span></p>}
          <NextSteps tier={tier} recurring={tierInfo.recurring} account={tierInfo.target === "account"} />
          <Link href="/" className="co-back">&larr; Back to GateTest</Link>
        </div>
      )}
      <div className="co-plate">
      {summary && <div className="co-plate-head"><h2>{phase === "sign_in" ? "Sign in first" : phase === "form" ? "What should we scan?" : phase === "error" ? "That did not go through" : "Before you pay"}</h2><span>Step {phase === "redirecting" ? 2 : 1} of 3</span></div>}
      {phase === "init" && <div className="flex items-center gap-3" role="status"><div className="co-spin animate-spin motion-reduce:animate-none" /><span className="co-fine !mt-0">Loading your order&hellip;</span></div>}
      {phase === "redirecting" && (
        <div className="flex items-center gap-3" role="status">
          <div className="co-spin animate-spin motion-reduce:animate-none" />
          <span className="co-fine !mt-0">Taking you to Stripe&rsquo;s secure payment page&hellip;</span>
        </div>
      )}
      {phase === "sign_in" && tierInfo && (
        <div>
          <p className="co-fine">
            Sign in to your GateTest account to continue &mdash; this plan is recorded against your account.
          </p>
          <Link href={signInHref} className="v2-btn v2-btn-primary co-btn">Sign in to continue</Link>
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
          <label htmlFor="repo-url" className="co-label">
            {URL_TIERS.has(tier) ? "Which website should we scan?" : "Which repository should we scan?"}
          </label>
          <input
            id="repo-url" type="text" inputMode="url" required value={repoUrl}
            onChange={(e) => setRepoUrl(e.target.value)}
            placeholder={URL_TIERS.has(tier) ? "https://yoursite.com" : "https://github.com/owner/repo"}
            className="co-field"
          />
          <button type="submit" className="v2-btn v2-btn-primary co-btn">Continue</button>
          <p className="co-fine">
            By continuing you agree to the{" "}
            <Link href="/legal/terms" >Terms of Service</Link>,{" "}
            <Link href="/legal/privacy" >Privacy Policy</Link> and{" "}
            <Link href="/legal/refunds" >Refund Policy</Link>.
            Payment is taken securely by Stripe; card details never touch our servers.
          </p>
        </form>
      )}
      {phase === "paused" && (
        <div role="status">
          <p className="co-fine">{error}</p>
          <Link href="/playground" className="v2-btn v2-btn-primary co-btn">Run the free scan</Link>
        </div>
      )}
      {phase === "error" && (
        <div>
          <p className="co-error" role="alert">{error}</p>
          {tierInfo ? (
            <div className="flex flex-col gap-3">
              {needsTargetInput && (
                <button type="button" onClick={() => setPhase("form")} className="v2-btn v2-btn-primary co-btn">
                  {URL_TIERS.has(tier) ? "Edit website URL" : "Edit repository URL"}
                </button>
              )}
              <button type="button" onClick={() => setPhase("consent")} className={`${needsTargetInput ? "v2-btn" : "v2-btn v2-btn-primary"} co-btn`}>
                Try again
              </button>
            </div>
          ) : (
            <Link href="/pricing" className="v2-btn v2-btn-primary co-btn">See plans &amp; pricing</Link>
          )}
        </div>
      )}
      {phase !== "redirecting" && phase !== "paused" && phase !== "init" && <p className="co-fine">Payment is taken by Stripe. Questions before you pay: <Link href="/support">ask us</Link>.</p>}
      </div>
    </div>
  );
}

"use client";

/**
 * Post-checkout landing.
 *
 * Two shapes of purchase land here and used to be treated as one:
 *   - ONE-TIME repo scans (quick / full / scan_fix / nuclear) → look up the
 *     session, then hand off to /scan/status which runs the scan.
 *   - SUBSCRIPTIONS (mcp / continuous) → there is no scan to start; the
 *     deliverable is an API key by email (MCP) or every-push scanning of the
 *     org (Continuous). Sending these to /scan/status rendered "No repository
 *     URL found / Scan failed" to a customer who had just paid (2026-08-18
 *     audit). They now get a confirmation that says what happens next.
 *
 * Nothing here is claimed from the URL. The link's session id is verified
 * server-side (/checkout/success/verify, a read of the Stripe session) before
 * any success copy; `?tier=` and `?kind=` are ignored. States: verifying,
 * paid (subscription confirmation, or hand-off to the scan), no session found,
 * unpaid, expired, and "not checked" (the lookup failed; retry offered).
 *
 * Forbidden #4: never sit at a pulse forever. Every branch reaches a
 * terminal state — hand-off, confirmation, or a plain statement with a way out.
 */

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { SUPPORT_EMAIL } from "@/app/lib/site-url";
import { StateGlyph } from "@/app/components/StateGlyph";

type Verdict = {
  state: string;
  mode?: string;
  tier?: string;
  product?: string;
  entitlement?: boolean;
  kind?: string;
  retryAfter?: number;
  scope?: string;
};

type State =
  | { kind: "verifying" }
  | { kind: "subscription"; tier: string; isAccount?: boolean }
  | { kind: "entitlement"; product?: string; tier?: string; purchaseKind?: string }
  | { kind: "handoff" }
  | { kind: "not_found" }
  | { kind: "unpaid" }
  | { kind: "expired" }
  | { kind: "not_checked" }
  | { kind: "wait"; seconds: number; scope: "client" | "global" };

const VERIFY_TIMEOUT_MS = 15_000;
const HANDOFF_TIMEOUT_MS = 15_000;
const ACCOUNT_TIERS = new Set(["starter", "growth", "scale", "agency_wp", "appsec_cloud", "sovereign_compliance"]);
const ENTITLEMENT_PRODUCTS = new Set(["pack", "org_plan", "cart"]);

/** Pure: what the visitor is told, from what the server verified. */
function stateFor(v: Verdict): State {
  if (v.state === "paid") {
    const isEntitlement = Boolean(
      v.entitlement ||
      (v.product && ENTITLEMENT_PRODUCTS.has(v.product)) ||
      (v.tier && ACCOUNT_TIERS.has(v.tier)),
    );
    if (v.mode === "subscription") {
      return { kind: "subscription", tier: v.tier || v.product || "subscription", isAccount: isEntitlement };
    }
    if (isEntitlement) {
      return { kind: "entitlement", product: v.product, tier: v.tier, purchaseKind: v.kind };
    }
    return { kind: "handoff" };
  }
  if (v.state === "unpaid") return { kind: "unpaid" };
  if (v.state === "expired") return { kind: "expired" };
  if (v.state === "not_found") return { kind: "not_found" };
  if (v.state === "rate_limited") return { kind: "wait", seconds: Math.min(60, Math.max(1, Math.ceil(Number(v.retryAfter) || 5))), scope: v.scope === "global" ? "global" : "client" };
  return { kind: "not_checked" };
}

function Frame({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex-1 bg-[var(--v2-bg)] flex items-center justify-center px-6 py-16 sm:py-24">
      <div className="v2-wrap-narrow max-w-lg text-center">{children}</div>
    </div>
  );
}

/** "Check again", disabled until `seconds` have passed. One timeout, no ticking, no polling. */
function RetryButton({ retry, seconds }: { retry: () => void; seconds?: number }) {
  const [locked, setLocked] = useState(Boolean(seconds));
  useEffect(() => {
    if (!seconds) return;
    const t = setTimeout(() => setLocked(false), seconds * 1000);
    return () => clearTimeout(t);
  }, [seconds]);
  return <button type="button" onClick={retry} disabled={locked} className="v2-btn v2-btn-primary disabled:opacity-50 disabled:cursor-not-allowed">Check again</button>;
}

function Notice({ title, children, retry, sessionId, waitSeconds }: { title: string; children: React.ReactNode; retry?: () => void; sessionId?: string | null; waitSeconds?: number }) {
  return (
    <Frame>
      <h1 className="text-base font-semibold text-foreground mb-3 flex justify-center" role="status">
        <StateGlyph state="notChecked" label={title} />
      </h1>
      <div className="text-[var(--v2-muted)] mb-6">{children}</div>
      <div className="flex flex-wrap gap-3 justify-center">
        {retry && <RetryButton retry={retry} seconds={waitSeconds} />}
        <a href={`mailto:${SUPPORT_EMAIL}?subject=Checkout%20link${sessionId ? `%20${encodeURIComponent(sessionId)}` : ""}`} className="v2-btn">Email support</a>
        <Link href="/" className="v2-btn">Back to GateTest</Link>
      </div>
    </Frame>
  );
}

export default function CheckoutSuccess() {
  const [state, setState] = useState<State>({ kind: "verifying" });
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("session_id");
    setSessionId(id);
    if (!id) {
      setState({ kind: "not_found" });
      return;
    }
    const ctl = new AbortController();
    const abort = setTimeout(() => ctl.abort(), VERIFY_TIMEOUT_MS);
    fetch(`/checkout/success/verify?session_id=${encodeURIComponent(id)}`, { signal: ctl.signal, cache: "no-store" })
      .then((res): Promise<Verdict> | Verdict => {
        if (res.status === 400) return { state: "not_found" }; // a malformed id: the link is wrong, not the check
        if (res.status === 429) return res.json().catch(() => ({ state: "rate_limited" })); // wait, then ask again
        return res.ok ? res.json() : { state: "not_checked" };
      })
      .then((v: Verdict) => setState(stateFor(v)))
      .catch(() => setState({ kind: "not_checked" }))
      .finally(() => clearTimeout(abort));
    return () => { ctl.abort(); clearTimeout(abort); };
  }, [attempt]);

  // A verified one-time repo-scan payment: hand off to the scan, which runs it.
  // Never hand off to /scan/status when there is no repoUrl (e.g. account/pack purchase).
  useEffect(() => {
    if (state.kind !== "handoff" || !sessionId) return;
    const target = (qs: string) => { window.location.href = `/scan/status?session_id=${encodeURIComponent(sessionId)}${qs}`; };
    const timer = setTimeout(() => target(""), HANDOFF_TIMEOUT_MS);
    fetch(`/api/scan/status?id=${encodeURIComponent(sessionId)}`)
      .then((res) => { if (!res.ok) throw new Error("status_http_error"); return res.json(); })
      .then((data) => {
        if (data && typeof data === "object" && !data.repoUrl) {
          clearTimeout(timer);
          setState({ kind: "entitlement" });
          return;
        }
        if (!data || typeof data !== "object") { target(""); return; }
        target(`&repo_url=${encodeURIComponent(data.repoUrl)}&tier=${encodeURIComponent(data.tier || "quick")}`);
      })
      .catch(() => target(""));
    return () => clearTimeout(timer);
  }, [state.kind, sessionId]);

  const retry = useCallback(() => { setState({ kind: "verifying" }); setAttempt((n) => n + 1); }, []);

  if (state.kind === "entitlement") {
    return (
      <Frame>
        <div className="w-12 h-12 rounded-full bg-[var(--v2-accent)]/10 border border-[var(--v2-accent)]/30 flex items-center justify-center mx-auto mb-4">
          <span className="text-[var(--v2-accent)] text-xl" aria-hidden="true">&#10003;</span>
        </div>
        <h1 className="v2-h1 !text-2xl sm:!text-3xl mb-3">
          {state.purchaseKind === "cart" ? "Your purchase is confirmed." : "Your access is unlocked."}
        </h1>
        <p className="text-[var(--v2-muted)] mb-6">
          Stripe confirmed your payment and your purchase is recorded against your GateTest account. Open your account to view active packs, credits, and receipts, or head to your dashboard.
          If anything looks missing after a minute, email <a className="underline" href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a> with your receipt.
        </p>
        <div className="flex flex-wrap gap-3 justify-center">
          <Link href="/account" className="v2-btn v2-btn-primary">Open your account</Link>
          <Link href="/dashboard" className="v2-btn">Go to dashboard</Link>
        </div>
      </Frame>
    );
  }

  if (state.kind === "subscription") {
    const isMcp = state.tier === "mcp";
    const isContinuous = state.tier === "continuous";
    return (
      <Frame>
        <div className="w-12 h-12 rounded-full bg-[var(--v2-accent)]/10 border border-[var(--v2-accent)]/30 flex items-center justify-center mx-auto mb-4">
          <span className="text-[var(--v2-accent)] text-xl" aria-hidden="true">&#10003;</span>
        </div>
        <h1 className="v2-h1 !text-2xl sm:!text-3xl mb-3">
          {isMcp ? "You're on GateTest MCP." : isContinuous ? "Continuous is live for your org." : "Your subscription is active."}
        </h1>
        {isMcp ? (
          <p className="text-[var(--v2-muted)] mb-6">
            Stripe confirmed your payment. Your <code>gtmcp_</code> API key is sent to the address you used at checkout, usually within a minute.
            Paste it as <code>GATETEST_API_KEY</code> and the hosted tools light up in your AI client. No email in five minutes?
            Write to <a className="underline" href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a> with your receipt and we&apos;ll resend it.
          </p>
        ) : isContinuous ? (
          <p className="text-[var(--v2-muted)] mb-6">
            Stripe confirmed your payment. Every push to any repository under your org is covered once the GateTest GitHub App is installed on it: unlimited deterministic scans, with AI review escalating pushes to the full suite while your monthly allowance lasts. Results post as commit statuses and PR comments.
            If the install does not complete for your organisation, email <a className="underline" href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a> with your receipt and we will connect your org by hand.
          </p>
        ) : (
          <p className="text-[var(--v2-muted)] mb-6">
            Stripe confirmed your payment and your subscription is recorded against your account. Open your account or dashboard to get started, manage billing any time, or email <a className="underline" href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>.
          </p>
        )}
        <div className="flex flex-wrap gap-3 justify-center">
          {isMcp && <a href="/mcp" className="v2-btn v2-btn-primary">Set up the hosted MCP tools</a>}
          {isContinuous && <a href="/github/setup" className="v2-btn v2-btn-primary">Install the GitHub App</a>}
          {!isMcp && !isContinuous && <Link href="/account" className="v2-btn v2-btn-primary">Open your account</Link>}
          {!isMcp && !isContinuous && <Link href="/dashboard" className="v2-btn">Go to dashboard</Link>}
          <a href="/billing" className="v2-btn">Manage billing</a>
        </div>
      </Frame>
    );
  }

  if (state.kind === "not_found")
    return (
      <Notice title="No payment found for this link">
        <p>We could not find a checkout for this link, so nothing here has been charged or started. Open the link in your Stripe receipt e-mail, or start again from pricing. If you were charged, write to us with the receipt.</p>
      </Notice>
    );
  if (state.kind === "unpaid")
    return (
      <Notice title="Payment not completed" sessionId={sessionId} retry={retry}>
        <p>Stripe has not marked this checkout as paid. Some payment methods take a few minutes to confirm; check again shortly. Nothing has been started.</p>
      </Notice>
    );
  if (state.kind === "expired")
    return (
      <Notice title="This checkout expired" sessionId={sessionId}>
        <p>The checkout session ended without a payment, so nothing was charged and nothing was started. <Link href="/pricing" className="underline">Start again from pricing</Link>.</p>
      </Notice>
    );
  if (state.kind === "not_checked")
    return (
      <Notice title="Payment not checked" sessionId={sessionId} retry={retry}>
        <p>We could not confirm this payment just now, so we are not telling you either way. Check again in a moment. If it keeps failing, write to us with your receipt and we will confirm it by hand.</p>
      </Notice>
    );
  if (state.kind === "wait")
    return (
      <Notice title="Payment not checked yet" sessionId={sessionId} retry={retry} waitSeconds={state.seconds}>
        <p>{state.scope === "global" ? "We are checking a lot of payments right now." : "We have had a lot of checks from your connection."} Check again in {state.seconds} second{state.seconds === 1 ? "" : "s"}; the button unlocks then. Waiting does not affect your payment. If you need it confirmed sooner, write to us with your receipt.</p>
      </Notice>
    );
  if (state.kind === "handoff")
    return (
      <Frame>
        <h1 className="v2-h1 !text-2xl sm:!text-3xl mb-2">Payment confirmed. Starting your scan...</h1>
        <p className="text-[var(--v2-muted)]">Connecting to your repository. This hands off within {HANDOFF_TIMEOUT_MS / 1000} seconds.</p>
      </Frame>
    );

  return (
    <Frame>
      <div className="w-12 h-12 rounded-full bg-[var(--v2-accent)]/10 border border-[var(--v2-accent)]/30 flex items-center justify-center mx-auto mb-4 animate-pulse">
        <span className="text-[var(--v2-accent)] text-xl" aria-hidden="true">&#9679;</span>
      </div>
      <h1 className="v2-h1 !text-2xl sm:!text-3xl mb-2" role="status">Confirming your payment with Stripe...</h1>
      <p className="text-[var(--v2-muted)]">This takes a few seconds.</p>
    </Frame>
  );
}

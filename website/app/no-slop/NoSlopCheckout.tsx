"use client";

/**
 * The No-Slop Gate buy box. The price renders only through <SalesGate>, so it
 * never shows while the sales switch is closed, loading or unreadable. The
 * owner is read from the repository URL the buyer pastes: one subscription
 * covers every repo under it.
 */

import { useState, useSyncExternalStore } from "react";
import { SalesGate } from "@/app/components/SalesGate";
import { refHeaders } from "@/app/lib/adoption-client";
import ConsentClickwrap from "@/app/components/checkout/ConsentClickwrap";
import { NO_SLOP_GATE_USD_PER_MONTH } from "@/app/lib/no-slop-gate-product";

const SUPPORT_EMAIL = "support@gatetest.io";
const noSubscribe = () => () => {};

/** The checkout result in the URL: "success", "cancelled" or "" (also "" on the server). */
function useCheckoutResult(): string {
  return useSyncExternalStore(
    noSubscribe,
    () => new URLSearchParams(window.location.search).get("checkout") || "",
    () => "",
  );
}

async function startCheckout(repoUrl: string, consentReceiptId: string): Promise<string> {
  try {
    const res = await fetch("/api/no-slop-gate/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...refHeaders() },
      body: JSON.stringify({ repoUrl, consentReceiptId }),
    });
    const data = (await res.json()) as { checkoutUrl?: string; error?: string };
    if (data.checkoutUrl) {
      window.location.href = data.checkoutUrl;
      return "";
    }
    return data.error || "Could not start checkout. Please try again.";
  } catch {
    return "Network error. Please try again.";
  }
}

function BuyBox() {
  const [repo, setRepo] = useState("");
  const [busy, setBusy] = useState(false);
  const [consenting, setConsenting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function go() {
    setError(null);
    const url = repo.trim();
    if (!(url.includes("github.com") || url.includes("merjax.com") || url.includes("gluecron.com"))) {
      setError("Enter a Merjax or GitHub repository URL in your org.");
      return;
    }
    setConsenting(true);
  }

  // GT-C.7: runs only after the clickwrap logged a consent receipt for this org.
  async function proceed(consentReceiptId: string) {
    setConsenting(false);
    setBusy(true);
    const err = await startCheckout(repo.trim(), consentReceiptId);
    if (err) {
      setError(err);
      setBusy(false);
    }
  }

  return (
    <div className="max-w-md">
      <p className="text-3xl font-semibold text-[var(--accent)] tracking-tight">
        ${NO_SLOP_GATE_USD_PER_MONTH}
        <span className="text-sm text-[var(--muted)] font-normal"> / month, per org</span>
      </p>
      <p className="text-sm text-[var(--muted)] mt-1 mb-4">
        Flat for the whole org: no seats, no per-repo billing. The key is emailed when checkout completes. Cancel anytime.
      </p>
      <label htmlFor="no-slop-repo" className="block text-sm font-semibold mb-1">A repository in your org</label>
      <input
        id="no-slop-repo"
        type="url"
        value={repo}
        onChange={(e) => setRepo(e.target.value)}
        placeholder="https://github.com/owner/repo"
        className="w-full mb-2 px-3 py-2.5 rounded-lg border border-[var(--border-strong)] text-sm bg-surface-solid text-[var(--foreground)] focus:outline-none focus:ring-2 focus:ring-[var(--accent)]/40"
      />
      {consenting && (
        <ConsentClickwrap target={{ tier: "no_slop_gate", repoUrl: repo.trim() }} onConsent={proceed} />
      )}
      {error && <p role="alert" className="text-[var(--danger)] text-xs mb-2">{error}</p>}
      <button
        type="button"
        onClick={go}
        disabled={busy || consenting}
        className="btn-cta inline-flex items-center gap-2 px-6 py-3 text-sm font-semibold rounded-xl cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
      >
        {busy ? "Starting..." : "Get the No-Slop Gate"}
      </button>
    </div>
  );
}

export default function NoSlopCheckout() {
  const result = useCheckoutResult();
  return (
    <div>
      {result === "success" && (
        <p role="status" className="mb-4 text-sm text-[var(--foreground)]">
          Payment received. Your <code>gtns_</code> key is being emailed to the address you used at checkout, usually within a minute.
          No email in five minutes? Write to <a className="underline" href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a> with your receipt.
        </p>
      )}
      {result === "cancelled" && (
        <p role="status" className="mb-4 text-sm text-[var(--muted)]">Checkout was cancelled. Nothing was charged.</p>
      )}
      <SalesGate>
        <BuyBox />
      </SalesGate>
    </div>
  );
}

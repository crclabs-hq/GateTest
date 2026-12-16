"use client";
import { useState } from "react";
import Link from "next/link";

/** Terms version the buyer accepts; keep equal to CURRENT_TERMS_VERSION in lib/consent-receipt.js. */
export const CLICKWRAP_TERMS_VERSION = "2026-12-10";
export type ConsentTarget = { tier: string; repoUrl?: string; url?: string };

/** Mandatory, unchecked-by-default clickwrap shown before checkout; logs consent and passes receipt id to caller. */
export default function ConsentClickwrap({ target, onConsent }: { target: ConsentTarget; onConsent: (receiptId: string) => void }) {
  const [terms, setTerms] = useState(false);
  const [waiver, setWaiver] = useState(false);
  const [trade, setTrade] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [signInHref, setSignInHref] = useState<string | null>(null);
  const ready = terms && waiver && (trade === "business" || trade === "consumer");

  async function submit() {
    if (!ready || busy) return;
    setBusy(true);
    setError("");
    setSignInHref(null);
    try {
      const res = await fetch("/api/checkout/consent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...target, termsAccepted: terms, businessInTrade: trade, immediateDeliveryWaiver: waiver, termsVersion: CLICKWRAP_TERMS_VERSION }),
      });
      const data = (await res.json().catch(() => ({}))) as { consentReceiptId?: string; code?: string };
      if (res.status === 401 || data.code === "sign_in_required") {
        const nextPath = typeof window !== "undefined" ? `${window.location.pathname}${window.location.search}` : "/checkout";
        setSignInHref(`/login?next=${encodeURIComponent(nextPath)}`);
        setError("Sign in to your GateTest account before continuing to payment.");
        return;
      }
      if (!res.ok || !data.consentReceiptId) throw new Error("consent_not_recorded");
      onConsent(data.consentReceiptId);
    } catch {
      // Authored sentence only: never render the server or network error text.
      setError("Consent could not be recorded. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <fieldset className="consent-clickwrap" aria-describedby="consent-error">
      <legend>Before you pay</legend>
      <label>
        <input type="checkbox" checked={terms} onChange={(e) => setTerms(e.target.checked)} required />
        <span>I agree to the <a href="/legal/terms" target="_blank" rel="noopener noreferrer">Terms of Service</a>,{" "}
        <a href="/legal/privacy" target="_blank" rel="noopener noreferrer">Privacy Policy</a> and{" "}
        <a href="/legal/refunds" target="_blank" rel="noopener noreferrer">Refund Policy</a>.</span>
      </label>
      <label>
        <input type="checkbox" checked={waiver} onChange={(e) => setWaiver(e.target.checked)} required />
        <span>I ask for delivery to start immediately (see the Refund Policy).</span>
      </label>
      <label className="co-select">
        Purchasing as
        <select className="co-field" value={trade} onChange={(e) => setTrade(e.target.value)} required>
          <option value="">Select</option>
          <option value="business">A business, in the course of trade</option>
          <option value="consumer">An individual, not in the course of trade</option>
        </select>
      </label>
      <button type="button" className="v2-btn v2-btn-primary co-btn" disabled={!ready || busy} onClick={submit}>{busy ? "Recording your consent\u2026" : "Continue to payment"}</button>
      <p id="consent-error" role="alert" className="co-error">
        {error}{signInHref && <>{" "}<Link href={signInHref} className="co-link">Sign in to continue</Link></>}
      </p>
    </fieldset>
  );
}

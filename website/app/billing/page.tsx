"use client";

// /billing — self-serve subscription management. Enter the email used at
// checkout and a secure Stripe billing-portal link (update card, invoices,
// change plan, cancel) is emailed to it. The link is emailed rather than
// shown here so only the inbox owner can open the portal.

import { useEffect, useState } from "react";
import Link from "next/link";
import { SUPPORT_EMAIL } from "@/app/lib/site-url";
import { customerApiError } from "@/app/lib/api-error";
import { PanelHead, PanelMessage, PanelShell, StateCard } from "@/app/components/panel/PanelParts";

export default function BillingPage() {
  const [email, setEmail] = useState("");
  const [phase, setPhase] = useState<"form" | "sending" | "sent" | "error">("form");
  const [message, setMessage] = useState("");

  // A signed-in visitor gets their account e-mail filled in (never overwriting
  // what they have already typed). Anonymous or unreachable: the field stays empty.
  useEffect(() => {
    let cancelled = false;
    fetch("/api/auth/me?optional=1", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((me: { authenticated?: boolean; email?: unknown } | null) => {
        if (cancelled || !me || me.authenticated === false || typeof me.email !== "string" || !me.email) return;
        const found = me.email;
        setEmail((cur) => cur || found);
      })
      .catch(() => { /* error-ok: prefill is a convenience; the form works without it */ });
    return () => { cancelled = true; };
  }, []);

  async function requestLink(e: React.FormEvent) {
    e.preventDefault();
    if (!email.trim()) return;
    setPhase("sending");
    setMessage("");
    try {
      const res = await fetch("/api/billing/portal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim() }),
      });
      const data = (await res.json()) as { ok?: boolean; message?: string; error?: string };
      if (res.ok && data.ok) {
        setMessage("Check your inbox for the manage-subscription link.");
        setPhase("sent");
      } else {
        setMessage(customerApiError(data, "Something went wrong. Please try again."));
        setPhase("error");
      }
    } catch {
      setMessage("Network error. Please try again.");
      setPhase("error");
    }
  }

  return (
    <PanelShell width="form">
      <PanelHead
        title="Manage your subscription"
        size="md"
        sub="Enter the email you used at checkout. We’ll send you a secure link to update your payment method, view invoices, change plan, or cancel."
      />

      {(phase === "form" || phase === "sending" || phase === "error") && (
        <div className="glass-card rp-card cp-form">
          <form onSubmit={requestLink}>
            <div>
              <label htmlFor="billing-email" className="rp-label">Email used at checkout</label>
              <input
                id="billing-email"
                type="email"
                required
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@company.com"
                className="rp-field"
              />
            </div>
            {phase === "error" && <PanelMessage tone="found" role="alert">{message}</PanelMessage>}
            <button type="submit" disabled={phase === "sending"} className="btn-primary rp-btn" aria-busy={phase === "sending"}>
              {phase === "sending" ? "Sending…" : "Email me a secure link"}
            </button>
          </form>
        </div>
      )}

      {phase === "sent" && (
        <StateCard
          kind="empty"
          markWord="Link sent"
          title="Check your inbox"
          actions={<button type="button" onClick={() => { setPhase("form"); setMessage(""); }} className="btn-secondary rp-btn">Use a different email</button>}
        >
          <p>{message}</p>
        </StateCard>
      )}

      <p className="cp-foot">
        Trouble managing your plan?{" "}
        <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>
        {" · "}
        <Link href="/pricing">Pricing</Link>
      </p>
    </PanelShell>
  );
}

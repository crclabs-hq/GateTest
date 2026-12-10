"use client";

import { useState } from "react";
import { customerApiError } from "@/app/lib/api-error";
import { PanelMessage } from "@/app/components/panel/PanelParts";

type Phase = "idle" | "working" | "done" | "error";
interface Status { phase: Phase; text: string }
const IDLE: Status = { phase: "idle", text: "" };

/** Pull the response's own error sentence; never print a raw status or server text. */
async function failureText(res: Response, fallback: string): Promise<string> {
  const body = await res.json().catch(() => null); // error-ok — a non-JSON body falls back to the page's own sentence
  return customerApiError(body, fallback);
}

/** Cancel action for /account: idle, working, done or error, said in words. */
export function AccountCancelAction() {
  const [cancel, setCancel] = useState<Status>(IDLE);
  const [confirming, setConfirming] = useState(false);

  async function cancelNow() {
    setConfirming(false);
    setCancel({ phase: "working", text: "Cancelling at the end of the billing period" });
    try {
      const res = await fetch("/api/account/cancel", { method: "POST", credentials: "same-origin" });
      const body = await res.json().catch(() => null); // error-ok — handled by the !res.ok branch below
      if (!res.ok || !body) { setCancel({ phase: "error", text: customerApiError(body, "Your subscription could not be cancelled. Nothing changed; try again.") }); return; }
      if (body.state === "none") { setCancel({ phase: "done", text: "No active subscription is attached to this account." }); return; }
      const subs = Array.isArray(body.subscriptions) ? body.subscriptions : [];
      const until = subs.map((s: { accessUntil?: string | null }) => s.accessUntil).find(Boolean);
      setCancel({
        phase: body.state === "cancelling" ? "done" : "error",
        text: body.state === "cancelling"
          ? `Cancelled. Your access continues${until ? ` until ${new Date(until).toLocaleDateString()}` : " to the end of the billing period"}.`
          : "Some subscriptions could not be cancelled. Nothing was changed for those; try again.",
      });
    } catch {
      setCancel({ phase: "error", text: "Your subscription could not be cancelled. Check your connection and try again." });
    }
  }

  return (
    <section className="glass-card rp-card cp-card" aria-labelledby="acct-cancel">
      <h2 id="acct-cancel">Cancel subscription</h2>
      <p className="d">Cancels at the end of the current billing period. You keep access until then.</p>
      <div className="cp-acts">
        {confirming ? (
          <>
            <button type="button" className="btn-primary rp-btn" onClick={cancelNow}>Confirm cancellation</button>
            <button type="button" className="btn-secondary rp-btn" onClick={() => setConfirming(false)}>Keep my subscription</button>
          </>
        ) : (
          <button type="button" className="btn-secondary rp-btn" disabled={cancel.phase === "working" || cancel.phase === "done"} onClick={() => setConfirming(true)}>Cancel subscription</button>
        )}
      </div>
      {cancel.phase !== "idle" && <PanelMessage role={cancel.phase === "error" ? "alert" : "status"}>{cancel.text}</PanelMessage>}
    </section>
  );
}

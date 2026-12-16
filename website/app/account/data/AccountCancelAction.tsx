"use client";

import { useState } from "react";
import { customerApiError } from "@/app/lib/api-error";
import { PanelMessage } from "@/app/components/panel/PanelParts";

type Phase = "idle" | "working" | "done" | "error";
interface Status { phase: Phase; text: string }
const IDLE: Status = { phase: "idle", text: "" };

export interface AccountCancelItem { product: string; productLabel: string; statusLabel: string; cancelAtPeriodEnd?: boolean; periodEndDate?: string | null }

/** Cancel action for /account: idle, working, done or error, said in words. */
export function AccountCancelAction({ subscriptions = [], statusState }: { subscriptions?: AccountCancelItem[]; statusState?: "ok" | "error" | "unverified" } = {}) {
  const [cancel, setCancel] = useState<Status>(IDLE);
  const [confirming, setConfirming] = useState(false);
  const [portals, setPortals] = useState<string[]>([]);

  async function cancelNow() {
    setConfirming(false);
    setCancel({ phase: "working", text: "Opening your secure billing portal" });
    try {
      const res = await fetch("/api/account/cancel", { method: "POST", credentials: "same-origin" });
      const body = await res.json().catch(() => null); // error-ok — handled by the !res.ok branch below
      if (!res.ok || !body) { setCancel({ phase: "error", text: customerApiError(body, "The billing portal could not be opened. Nothing changed; try again.") }); return; }
      if (body.state === "none") { setCancel({ phase: "done", text: "No active subscription is attached to this account." }); return; }
      const urls: string[] = Array.isArray(body.portals) ? body.portals.map((p: { url?: string }) => p.url).filter((u: unknown): u is string => typeof u === "string") : [];
      if (urls.length === 0) { setCancel({ phase: "error", text: "The billing portal could not be opened. Nothing changed; try again." }); return; }
      setPortals(urls);
      setCancel({ phase: "done", text: urls.length === 1 ? "Your billing portal is ready. Opening it now; cancel there." : "Your billing portals are ready. Open each subscription below to cancel it." });
      if (urls.length === 1) window.location.assign(urls[0]);
    } catch {
      setCancel({ phase: "error", text: "The billing portal could not be opened. Check your connection and try again." });
    }
  }

  return (
    <section className="glass-card rp-card cp-card p-6 space-y-4" aria-labelledby="acct-cancel">
      <div className="space-y-1.5">
        <h2 id="acct-cancel" className="text-lg font-semibold text-foreground m-0">Cancel subscription</h2>
        <p className="text-sm text-foreground-secondary leading-relaxed m-0">Opens the secure billing portal, where you cancel. Cancellations take effect at the end of the current billing period and you keep access until then.</p>
      </div>
      {statusState === "error" && <PanelMessage role="alert">Your current subscription dates could not be loaded. You can still open the billing portal below.</PanelMessage>}
      {subscriptions.length > 0 && (
        <ul className="cp-links divide-y divide-border" aria-label="Active subscriptions">
          {subscriptions.map((sub, i) => <li key={`${sub.product}-${i}`} className="py-3 flex flex-col gap-0.5"><b>{sub.productLabel}</b><span className="d">{sub.statusLabel}</span></li>)}
        </ul>
      )}
      <div className="cp-acts">
        {confirming ? (
          <>
            <button type="button" className="btn-primary rp-btn min-h-[44px]! w-full sm:w-auto" onClick={cancelNow}>Open billing portal</button>
            <button type="button" className="btn-secondary rp-btn min-h-[44px]! w-full sm:w-auto" onClick={() => setConfirming(false)}>Keep my subscription</button>
          </>
        ) : (
          <button type="button" className="btn-secondary rp-btn min-h-[44px]! w-full sm:w-auto" disabled={cancel.phase === "working"} onClick={() => setConfirming(true)}>Cancel subscription</button>
        )}
      </div>
      {cancel.phase !== "idle" && <PanelMessage role={cancel.phase === "error" ? "alert" : "status"}>{cancel.text}</PanelMessage>}
      {portals.length > 1 && (
        <div className="cp-acts">
          {portals.map((u, i) => <a key={u} className="btn-secondary rp-btn min-h-[44px]! w-full sm:w-auto" href={u}>Open billing portal {i + 1}</a>)}
        </div>
      )}
    </section>
  );
}

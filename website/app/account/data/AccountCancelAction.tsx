"use client";

import { useState } from "react";
import { customerApiError } from "@/app/lib/api-error";
import { PanelMessage } from "@/app/components/panel/PanelParts";

type Phase = "idle" | "working" | "done" | "error";
interface Status { phase: Phase; text: string }
const IDLE: Status = { phase: "idle", text: "" };

/** Cancel action for /account: idle, working, done or error, said in words. */
export function AccountCancelAction() {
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
    <section className="glass-card rp-card cp-card" aria-labelledby="acct-cancel">
      <h2 id="acct-cancel">Cancel subscription</h2>
      <p className="d">Opens the secure billing portal, where you cancel. Cancellations take effect at the end of the current billing period and you keep access until then.</p>
      <div className="cp-acts">
        {confirming ? (
          <>
            <button type="button" className="btn-primary rp-btn" onClick={cancelNow}>Open billing portal</button>
            <button type="button" className="btn-secondary rp-btn" onClick={() => setConfirming(false)}>Keep my subscription</button>
          </>
        ) : (
          <button type="button" className="btn-secondary rp-btn" disabled={cancel.phase === "working"} onClick={() => setConfirming(true)}>Cancel subscription</button>
        )}
      </div>
      {cancel.phase !== "idle" && <PanelMessage role={cancel.phase === "error" ? "alert" : "status"}>{cancel.text}</PanelMessage>}
      {portals.length > 1 && (
        <div className="cp-acts">
          {portals.map((u, i) => <a key={u} className="btn-secondary rp-btn" href={u}>Open billing portal {i + 1}</a>)}
        </div>
      )}
    </section>
  );
}

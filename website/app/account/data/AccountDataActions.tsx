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

/**
 * Export and cancel actions for /account. Each action is idle, working, done or error
 * and says so in words (a polite status region, an alert for an error).
 */
export function AccountDataActions() {
  const [exp, setExp] = useState<Status>(IDLE);
  const [cancel, setCancel] = useState<Status>(IDLE);
  const [confirming, setConfirming] = useState(false);

  async function download(format: "json" | "sarif" | "pdf") {
    setExp({ phase: "working", text: `Preparing your ${format.toUpperCase()} export` });
    try {
      const res = await fetch(`/api/account/export?format=${format}`, { credentials: "same-origin" });
      if (format === "pdf" && res.status === 501) {
        setExp({ phase: "error", text: "Not checked: PDF export is not available yet. Download the JSON or SARIF export instead." });
        return;
      }
      if (!res.ok) { setExp({ phase: "error", text: await failureText(res, "The export could not be prepared. Try again in a moment.") }); return; }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `gatetest-export.${format === "sarif" ? "sarif" : "json"}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setExp({ phase: "done", text: `Your ${format.toUpperCase()} export downloaded.` });
    } catch {
      setExp({ phase: "error", text: "The export could not be prepared. Check your connection and try again." });
    }
  }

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

  const busy = exp.phase === "working";
  return (
    <>
      <section className="glass-card rp-card cp-card" aria-labelledby="acct-export">
        <h2 id="acct-export">Export your data</h2>
        <p className="d">Every scan and finding this account holds. JSON is the full record; SARIF opens in any code-scanning viewer.</p>
        <div className="cp-acts">
          <button type="button" className="btn-secondary rp-btn" disabled={busy} onClick={() => download("json")}>Download JSON</button>
          <button type="button" className="btn-secondary rp-btn" disabled={busy} onClick={() => download("sarif")}>Download SARIF</button>
          <button type="button" className="btn-secondary rp-btn" disabled={busy} onClick={() => download("pdf")}>Download PDF</button>
        </div>
        {exp.phase !== "idle" && <PanelMessage role={exp.phase === "error" ? "alert" : "status"}>{exp.text}</PanelMessage>}
      </section>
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
    </>
  );
}

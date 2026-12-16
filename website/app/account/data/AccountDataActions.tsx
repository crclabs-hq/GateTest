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

/** Export action for /account: idle, working, done or error, said in words. */
export function AccountDataActions() {
  const [exp, setExp] = useState<Status>(IDLE);

  async function download(format: "json" | "sarif" | "pdf") {
    setExp({ phase: "working", text: `Preparing your ${format.toUpperCase()} export` });
    try {
      const res = await fetch(`/api/account/export?format=${format}`, { credentials: "same-origin" });
      if (!res.ok) { setExp({ phase: "error", text: await failureText(res, "The export could not be prepared. Try again in a moment.") }); return; }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `gatetest-export.${format}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setExp({ phase: "done", text: `Your ${format.toUpperCase()} export downloaded.` });
    } catch {
      setExp({ phase: "error", text: "The export could not be prepared. Check your connection and try again." });
    }
  }

  const busy = exp.phase === "working";
  return (
    <section className="glass-card rp-card cp-card p-6 space-y-4" aria-labelledby="acct-export">
      <div className="space-y-1.5">
        <h2 id="acct-export" className="text-lg font-semibold text-foreground m-0">Export your data</h2>
        <p className="text-sm text-foreground-secondary leading-relaxed m-0">Every scan and finding this account holds. JSON is the full record; SARIF opens in any code-scanning viewer; PDF is a readable summary.</p>
      </div>
      <div className="cp-acts">
        <button type="button" className="btn-secondary rp-btn min-h-[44px]! w-full sm:w-auto" disabled={busy} onClick={() => download("json")}>Download JSON</button>
        <button type="button" className="btn-secondary rp-btn min-h-[44px]! w-full sm:w-auto" disabled={busy} onClick={() => download("sarif")}>Download SARIF</button>
        <button type="button" className="btn-secondary rp-btn min-h-[44px]! w-full sm:w-auto" disabled={busy} onClick={() => download("pdf")}>Download PDF</button>
      </div>
      {exp.phase !== "idle" && <PanelMessage role={exp.phase === "error" ? "alert" : "status"}>{exp.text}</PanelMessage>}
    </section>
  );
}

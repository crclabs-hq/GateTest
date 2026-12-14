"use client";
import { useState } from "react";
type Props = { kind: "site"; domain: string } | { kind: "repo"; owner: string; repo: string };
export default function GradeRescanButton(props: Props) {
  const [state, setState] = useState<"idle" | "busy" | "queued" | "limited" | "error">("idle");
  const [note, setNote] = useState("");
  async function requestRescan() {
    setState("busy");
    setNote("");
    try {
      const payload = props.kind === "site" ? { kind: "site", domain: props.domain } : { kind: "repo", owner: props.owner, repo: props.repo };
      const res = await fetch("/api/grade/rescan", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      if (res.status === 202 || res.ok) { setState("queued"); setNote("Untrusted rescan queued. Refresh in a few minutes for updated results."); }
      else if (res.status === 429) { setState("limited"); setNote("A rescan was recently requested for this target. Please try again shortly."); }
      else { setState("error"); setNote("Rescan could not be queued right now."); }
    } catch { setState("error"); setNote("Network error while requesting a rescan."); }
  }
  return (
    <div className="mt-6 flex flex-col items-start gap-2">
      <button type="button" onClick={requestRescan} disabled={state === "busy" || state === "queued"} className="rounded-xl border px-4 py-2 text-sm font-semibold disabled:opacity-60" style={{ background: "var(--surface-solid)", borderColor: "var(--border-strong)", color: "var(--foreground)" }}>
        {state === "busy" ? "Requesting rescan..." : state === "queued" ? "Rescan queued" : "Request fresh rescan"}
      </button>
      {note && <p role="status" aria-live="polite" className="text-sm" style={{ color: "var(--muted)" }}>{note}</p>}
    </div>
  );
}

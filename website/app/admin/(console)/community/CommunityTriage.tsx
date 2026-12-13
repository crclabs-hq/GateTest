"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { withConsoleSession } from "@/app/lib/control/launch-shared";

export function CommunityTriage({ id, state, compact = false }: { id: number; state: string; compact?: boolean }) {
  const router = useRouter();
  const [replyOpen, setReplyOpen] = useState(!compact);
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  async function run(action: string, input: unknown, done: string) {
    setBusy(true);
    setNote(null);
    try {
      const res = await withConsoleSession(fetch, () =>
        fetch(`/api/control/actions/${action}`, {
          method: "POST", credentials: "same-origin",
          headers: { "content-type": "application/json" }, body: JSON.stringify({ input }),
        }),
      );
      if (typeof res === "string") return setNote(`Refused: ${res}`);
      if (res.ok) { setNote(done); setUrl(""); return router.refresh(); }
      const j = (await res.json().catch(() => ({}))) as { error?: string; reason?: string };
      setNote(`Refused: ${j.error ?? res.status}${j.reason ? `: ${j.reason}` : ""}`);
    } catch {
      setNote("Refused: network error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="mc-actions">
        <button type="button" className="mc-btn" disabled={busy || state === "read"}
          onClick={() => run("community.mark", { ids: [id], state: "read", expectedState: state }, "Marked read")}>
          Mark read
        </button>
        <button type="button" className="mc-btn" disabled={busy || state === "ignored"}
          onClick={() => run("community.mark", { ids: [id], state: "ignored", expectedState: state }, "Ignored")}>
          Ignore
        </button>
        {state !== "new" ? (
          <button type="button" className="mc-btn" disabled={busy}
            onClick={() => run("community.mark", { ids: [id], state: "new", expectedState: state }, "Marked new")}>
            Mark new
          </button>
        ) : null}
        {compact ? (
          <button type="button" className="mc-btn" disabled={busy} onClick={() => setReplyOpen((o) => !o)}>
            Replied
          </button>
        ) : null}
      </div>
      {replyOpen ? (
        <div className="mc-field">
          <input className="mc-input" type="url" value={url} onChange={(e) => setUrl(e.target.value)}
            placeholder="https://news.ycombinator.com/item?id=..." aria-label="Reply URL" />
          <button type="button" className="mc-btn" disabled={busy || !url.trim()}
            onClick={() => run("community.replied", { id, repliedUrl: url.trim(), expectedState: state }, "Reply recorded")}>
            Save reply URL
          </button>
        </div>
      ) : null}
      {note ? <p className="mc-note" role="status">{note}</p> : null}
    </div>
  );
}

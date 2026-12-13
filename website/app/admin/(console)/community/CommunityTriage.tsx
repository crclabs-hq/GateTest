"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { copyText } from "@/app/lib/clipboard";
import { stableStringify } from "@/app/lib/control/canonical";
import { COMMUNITY_DRAFT_ACTION, normalizeCommunityDraft, withConsoleSession } from "@/app/lib/control/launch-shared";
import type { CommunityDraft, SpendGuardSummary } from "@/app/lib/control/read/community";
import { ActionButton } from "../_ui/ActionButton";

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
    } catch { setNote("Refused: network error"); } finally { setBusy(false); }
  }

  return (
    <div>
      <div className="mc-actions">
        <button type="button" className="mc-btn" disabled={busy || state === "read"}
          onClick={() => run("community.mark", { ids: [id], state: "read", expectedState: state }, "Marked read")}>Mark read</button>
        <button type="button" className="mc-btn" disabled={busy || state === "ignored"}
          onClick={() => run("community.mark", { ids: [id], state: "ignored", expectedState: state }, "Ignored")}>Ignore</button>
        {state !== "new" ? (
          <button type="button" className="mc-btn" disabled={busy}
            onClick={() => run("community.mark", { ids: [id], state: "new", expectedState: state }, "Marked new")}>Mark new</button>
        ) : null}
        {compact ? <button type="button" className="mc-btn" disabled={busy} onClick={() => setReplyOpen((o) => !o)}>Replied</button> : null}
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

export function CommunityDraftPanel({
  mentionId, sourceUrl, drafts, spendGuard,
}: { mentionId: number; sourceUrl: string | null; drafts: CommunityDraft[]; spendGuard?: SpendGuardSummary }) {
  const router = useRouter();
  const [hint, setHint] = useState("");
  const [hashed, setHashed] = useState({ body: "", sha: "" });
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<number | null>(null);
  const input = normalizeCommunityDraft({ mentionId, hint });
  const canonical = input ? stableStringify(input) : "";
  const sha = hashed.body === canonical ? hashed.sha : "";

  useEffect(() => {
    if (!canonical) return undefined;
    let live = true;
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical))
      .then((b) => {
        const hex = Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");
        if (live) setHashed({ body: canonical, sha: hex });
      })
      .catch(() => { if (live) setHashed({ body: canonical, sha: "" }); });
    return () => { live = false; };
  }, [canonical]);

  async function queueDraft() {
    if (!input) return;
    setBusy(true);
    setNote(null);
    try {
      const res = await withConsoleSession(fetch, () =>
        fetch(`/api/control/actions/${COMMUNITY_DRAFT_ACTION}`, {
          method: "POST", credentials: "same-origin",
          headers: { "content-type": "application/json" }, body: JSON.stringify({ input }),
        }),
      );
      if (typeof res === "string") return setNote(`Refused: ${res}`);
      if (res.ok) { setHint(""); setNote("Draft queued (model: cheap tier)."); return router.refresh(); }
      const j = (await res.json().catch(() => ({}))) as { error?: string; reason?: string };
      setNote(`Refused: ${j.error ?? res.status}${j.reason ? `: ${j.reason}` : ""}`);
    } catch { setNote("Refused: network error"); } finally { setBusy(false); }
  }

  const blocked = !spendGuard || spendGuard.state === "not_checked";
  const blockedMsg = spendGuard?.label ?? "NOT CHECKED: spend guard unavailable";
  return (
    <section className="mc-tile" aria-label="Reply drafts">
      <h2 className="mc-tile-title">Draft a reply (never posted automatically)</h2>
      <p className="mc-note" role="status">
        model: cheap tier · Spend guard: {blockedMsg}
      </p>
      <div className="mc-field">
        <input className="mc-input" value={hint} maxLength={300} onChange={(e) => setHint(e.target.value)}
          placeholder="Optional hint (e.g. shorter, cite benchmark)" aria-label="Draft hint" />
        <ActionButton label="Draft a reply" action={COMMUNITY_DRAFT_ACTION} inputSha256={sha} role="operator" stepUp
          onRun={queueDraft}
          disabledReason={busy ? "Drafting in flight" : blocked ? blockedMsg : !sha ? "Preparing step-up" : undefined} />
      </div>
      {note ? <p className="mc-note" role="status">{note}</p> : null}
      {drafts.length === 0 ? <p className="mc-note">No saved drafts for this mention yet.</p> : drafts.map((d) => (
        <div key={d.id} className="mc-table-wrap">
          <p className="mc-note">model: {d.modelLabel} · {d.createdBy} · {d.createdAt ?? "saved"}</p>
          <p>{d.body}</p>
          <div className="mc-actions">
            <button type="button" className="mc-btn" onClick={async () => {
              const r = await copyText(d.body);
              setCopiedId(r.ok ? d.id : null);
            }}>{copiedId === d.id ? "Copied" : "Copy draft"}</button>
            {sourceUrl ? (
              <a className="mc-link-btn" href={sourceUrl} target="_blank" rel="noopener noreferrer nofollow">Open thread on source</a>
            ) : null}
          </div>
        </div>
      ))}
    </section>
  );
}

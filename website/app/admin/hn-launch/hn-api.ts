/**
 * HN-launch dashboard: the two same-origin calls and the draft merge, free of
 * React so each can be read on its own. A failed answer is returned as
 * `{ error }`; a thrown network error is caught by the caller, which shows
 * both as "Failed".
 */

import type { Draft, PollResponse } from "./hn-model";

type PollOut = { error: string; data?: undefined } | { error?: undefined; data: PollResponse };
type RegenOut = { error: string; draft?: undefined; model?: undefined } | { error?: undefined; draft: string; model: string | null };

/** Ask the poll route for new comments on a story, skipping the seen ids. */
export async function requestPoll(storyId: string, seen: Set<number>): Promise<PollOut> {
  const seenParam = Array.from(seen).join(",");
  const res = await fetch(
    `/api/admin/hn-launch/poll?storyId=${encodeURIComponent(storyId)}&seen=${encodeURIComponent(seenParam)}`,
    { credentials: "same-origin" }
  );
  const data: PollResponse = await res.json();
  if (!res.ok || data.error) return { error: data.message || data.error || `HTTP ${res.status}` };
  return { data };
}

/** New drafts on top of existing ones, deduped by commentId, newest first. */
export function mergeDrafts(prev: Draft[], incoming: Draft[]): Draft[] {
  const byId = new Map(prev.map((d) => [d.commentId, d]));
  for (const d of incoming) byId.set(d.commentId, d);
  return Array.from(byId.values()).sort((a, b) => (b.createdAtUnix || 0) - (a.createdAtUnix || 0));
}

/** Redraft one comment, optionally steered by the operator's hint. */
export async function requestRegenerate(draft: Draft, hint: string | undefined): Promise<RegenOut> {
  const body = {
    commentId: draft.commentId,
    commentText: draft.text,
    commentAuthor: draft.author,
    parentText: draft.parentText,
    parentAuthor: draft.parentAuthor,
    hint: hint || undefined,
  };
  const res = await fetch("/api/admin/hn-launch/draft", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok || data.error) return { error: data.message || data.error || `HTTP ${res.status}` };
  return { draft: data.draft, model: data.model };
}

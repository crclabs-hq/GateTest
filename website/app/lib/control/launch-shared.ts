/**
 * Shared client/server constants and validators for Community & Launch (ADR-015 A18 / ADR-038 Stage 5).
 * Imports nothing so client components can hash canonical inputs identically to server validation.
 */

export const SEO_ACTION = "launch.seo-submit";
export const COMMUNITY_DRAFT_ACTION = "community.draft";
export const SEO_KIND = "launch_seo_submit";
export const COMMUNITY_DRAFT_KIND = "community_draft";
export const LAUNCH_KINDS = [SEO_KIND];

export interface CommunityDraftInput { mentionId: number; hint?: string }

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const posInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;

/** An HN item id (1-16 digits), or an https://news.ycombinator.com/item?id= URL; anything else is not a story. */
export function storyIdOf(raw: unknown): number | null {
  if (posInt(raw)) return raw;
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (/^\d{1,16}$/.test(s)) {
    const n = Number(s);
    return posInt(n) ? n : null;
  }
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" || u.hostname !== "news.ycombinator.com" || u.pathname !== "/item") return null;
    const id = u.searchParams.get("id") ?? "";
    if (!/^\d{1,16}$/.test(id)) return null;
    const n = Number(id);
    return posInt(n) ? n : null;
  } catch { return null; }
}

/** Canonical community.draft input (mentionId + optional hint <= 300 chars) for step-up hashing & validation. */
export function normalizeCommunityDraft(raw: unknown): CommunityDraftInput | null {
  if (!isObj(raw) || !posInt(raw.mentionId)) return null;
  if (raw.hint === undefined) return { mentionId: raw.mentionId };
  if (typeof raw.hint !== "string" || raw.hint.length > 300) return null;
  const trimmed = raw.hint.trim();
  return trimmed ? { mentionId: raw.mentionId, hint: trimmed } : { mentionId: raw.mentionId };
}

interface Answer { status: number; ok: boolean; json(): Promise<unknown> }

/** Run one call as the console actor, bridging once via POST /api/control/session on 401. */
export async function withConsoleSession<R extends { status: number }>(
  bridgeFetch: (url: string, init: { method: string; credentials: "same-origin" }) => Promise<Answer>,
  call: () => Promise<R>,
): Promise<R | string> {
  const first = await call();
  if (first.status !== 401) return first;
  const minted = await bridgeFetch("/api/control/session", { method: "POST", credentials: "same-origin" });
  if (minted.ok) return call();
  const j = (await minted.json().catch(() => ({}))) as { error?: string; reason?: string };
  return `console sign-in refused (${j.error ?? minted.status})${j.reason ? `: ${j.reason}` : ""}`;
}

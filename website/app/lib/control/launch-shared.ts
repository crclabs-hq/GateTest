/**
 * What the launch page's browser code and its server share (ADR-015 A18). It imports nothing, so a
 * client component may import it by value: the action and job names and the input rules have one
 * home, here. The page normalises an input with these functions before it hashes it for step-up,
 * and the actions validate with the same functions, so both sides hash the same bytes.
 */

export const POLL_ACTION = "launch.poll";
export const DRAFT_ACTION = "launch.draft";
export const SEO_ACTION = "launch.seo-submit";
export const COMMUNITY_DRAFT_ACTION = "community.draft";
export const POLL_KIND = "launch_poll";
export const DRAFT_KIND = "launch_draft";
export const SEO_KIND = "launch_seo_submit";
export const COMMUNITY_DRAFT_KIND = "community_draft";
export const LAUNCH_KINDS = [POLL_KIND, DRAFT_KIND, SEO_KIND];

export const MAX_SEEN = 500;
const MAX_TEXT = 8000;
const MAX_NAME = 80;

export interface PollInput { storyId: number; seen: number[] }
export interface CommunityDraftInput { mentionId: number; hint?: string }
export interface DraftInput {
  commentId: number; commentText: string; commentAuthor: string;
  parentText?: string; parentAuthor?: string; hint?: string;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const posInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const text = (v: unknown, max: number): string | undefined => (typeof v === "string" && v.trim() !== "" && v.length <= max ? v : undefined);

/** An HN item id, or an HN item URL carrying `id=`; anything else is not a story. */
export function storyIdOf(raw: unknown): number | null {
  if (posInt(raw)) return raw;
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  const m = /^\d+$/.test(s) ? [s, s] : /[?&]id=(\d+)/.exec(s);
  const n = m ? Number(m[1]) : NaN;
  return posInt(n) ? n : null;
}

/** The poll input in its one canonical shape (idempotent), or null when it names no story. */
export function normalizePoll(raw: unknown): PollInput | null {
  if (!isObj(raw)) return null;
  const storyId = storyIdOf(raw.storyId ?? raw.story);
  if (storyId === null) return null;
  const seen = Array.isArray(raw.seen) ? raw.seen.filter(posInt) : [];
  return { storyId, seen: Array.from(new Set(seen)).sort((a, b) => a - b).slice(-MAX_SEEN) };
}

interface StoryJob { kind: string; state: string; storyId: number | null; result: unknown }

/**
 * What is known about the story named in the box: only jobs that polled THAT story count, so a
 * reading of the old thread is never shown as a reading of the new one. `poll` is its newest finished
 * poll and `latest` its newest poll of any state; both undefined means the thread is not read.
 */
export function pollsOfStory<J extends StoryJob>(jobs: J[], story: unknown): { latest?: J; poll?: J } {
  const id = storyIdOf(story);
  const mine = id === null ? [] : jobs.filter((j) => j.kind === POLL_KIND && j.storyId === id);
  return { latest: mine[0], poll: mine.find((j) => j.state === "done" && j.result) };
}

/** Whether the page may say "No new comments": this story's newest poll finished, nothing is showing, and no job is in flight. */
export function mayClaimNoNewComments(s: { latest?: StoryJob; poll?: StoryJob; visibleCount: number; busy: boolean }): boolean {
  return s.poll !== undefined && s.latest?.state === "done" && s.visibleCount === 0 && !s.busy;
}

/** The draft input in its one canonical shape (idempotent), or null when the comment is missing. */
export function normalizeDraft(raw: unknown): DraftInput | null {
  if (!isObj(raw) || !posInt(raw.commentId)) return null;
  const commentText = text(raw.commentText, MAX_TEXT);
  const commentAuthor = text(raw.commentAuthor, MAX_NAME);
  if (!commentText || !commentAuthor) return null;
  const out: DraftInput = { commentId: raw.commentId, commentText, commentAuthor };
  const parentText = text(raw.parentText, MAX_TEXT);
  const parentAuthor = text(raw.parentAuthor, MAX_NAME);
  const hint = text(raw.hint, 300);
  if (parentText) out.parentText = parentText;
  if (parentAuthor) out.parentAuthor = parentAuthor;
  if (hint) out.hint = hint.trim();
  return out;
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

/**
 * Run one call as the console actor. Every /api/control route needs the `gt_console` session, and the
 * legacy admin sign-in does not mint one; the only way across is the audited bridge, POST
 * /api/control/session (same-origin, rate limited, refused without CONTROL_AUDIT_KEY or a console role).
 * On a 401 this calls that bridge once and retries once. It never reads a cookie, never retries a 403,
 * and a refused bridge comes back as the server's own words (a string), never as data.
 */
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

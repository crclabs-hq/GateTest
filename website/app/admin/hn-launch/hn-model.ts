/**
 * HN-launch dashboard: the wire types and the browser-side seen set.
 * Persistence is client-side only (localStorage); an unreadable store is
 * "nothing seen yet" for this session, never an error.
 */

export interface Draft {
  commentId: number;
  author: string;
  authorProfileUrl: string;
  createdAtUnix: number | null;
  text: string;
  parentAuthor: string | null;
  parentText: string | null;
  hnReplyUrl: string;
  hnItemUrl: string;
  draft: string;
  model: string | null;
  error?: string;
}

export interface PollResponse {
  ok?: boolean;
  error?: string;
  message?: string;
  polledAt?: string;
  storyMeta?: {
    id: number;
    title: string | null;
    author: string | null;
    points: number | null;
    url: string | null;
    createdAtUnix: number | null;
  } | null;
  stats?: {
    totalCommentsInThread: number;
    freshSinceParam: number;
    drafted: number;
    overPerPollCap: number;
    voiceExamplesUsed: number;
  };
  drafts: Draft[];
}

const SEEN_KEY = "gatetest:hn-launch:seenIds";
const STORY_KEY = "gatetest:hn-launch:storyId";
export const POLL_INTERVAL_MS = 60_000;

export function loadSeen(): Set<number> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(SEEN_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) return new Set();
    return new Set(arr.filter((n): n is number => typeof n === "number"));
  } catch {
    return new Set();
  }
}

export function persistSeen(seen: Set<number>) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SEEN_KEY, JSON.stringify(Array.from(seen)));
  } catch { /* error-ok — localStorage quota or private mode — the seen-set lives in memory for this session */ }
}

export function loadStoryId(): string {
  if (typeof window === "undefined") return "";
  return window.localStorage.getItem(STORY_KEY) || "";
}

export function persistStoryId(value: string) {
  if (typeof window === "undefined") return;
  try { window.localStorage.setItem(STORY_KEY, value); } catch { /* error-ok — localStorage quota or private mode — the story id lives in memory for this session */ }
}

/**
 * What the screen knows about a thread before any poll of it has succeeded.
 * A story change returns to this, so nothing read from the OLD story can be
 * mistaken for a reading of the new one.
 */
export const UNREAD = {
  lastPolledAt: null as string | null,
  storyMeta: null as PollResponse["storyMeta"],
  stats: null as PollResponse["stats"] | null,
  error: null as string | null,
  drafts: [] as Draft[],
};

/** "No new comments" is a claim about a read that worked: a poll returned and nothing has failed since. */
export function readOk(lastPolledAt: string | null, error: string | null): boolean {
  return lastPolledAt !== null && error === null;
}

/** Whether the screen may say "No new comments to reply to": a thread is watched, was read, nothing is showing, and no poll is in flight. */
export function mayClaimNoNewComments(s: { visibleCount: number; storyId: string; lastPolledAt: string | null; error: string | null; polling: boolean }): boolean {
  return s.visibleCount === 0 && s.storyId !== "" && readOk(s.lastPolledAt, s.error) && !s.polling;
}


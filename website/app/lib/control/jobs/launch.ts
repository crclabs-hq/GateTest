/**
 * The launch job handlers (ADR-015 8.1, A18): `launch_poll`, `launch_draft`, `launch_seo_submit`. The
 * outside calls live here and nowhere else; the drafter keeps its own spend reservation and
 * injection guards, so a model call is still capped by the daily server ceiling. Each handler writes
 * only its own job's result, which the read model serves back without spending. Drafts are never posted.
 */

import path from "path";
import { isRecord } from "../contracts";
import { DRAFT_KIND, normalizeDraft, normalizePoll, POLL_KIND, SEO_KIND } from "../launch-shared";
import type { JobHandler } from "./registry";

/* eslint-disable @typescript-eslint/no-require-imports */
const watcher = require("@/app/lib/hn-reply-assistant/watcher.js") as {
  pollForNewComments: (a: { storyId: number; seenCommentIds?: Set<number> }) => Promise<{
    newComments: Array<{ id: number; author: string; text: string; parentAuthor: string | null; parentText: string | null; createdAtUnix: number | null }>;
    allCommentsCount: number; storyMeta: unknown; error?: string;
  }>;
  fetchAuthorRecentComments: (a: { author: string; limit?: number }) => Promise<Array<{ text: string }>>;
};
const { draftReply } = require("@/app/lib/hn-reply-assistant/drafter.js") as {
  draftReply: (a: {
    comment: { id: number; author: string; text: string; parentAuthor?: string | null; parentText?: string | null };
    voiceExamples?: Array<{ text: string }>; productContext?: Record<string, unknown>;
  }) => Promise<{ draft: string; model: string }>;
};
const { submitUrls, isValidKey } = require("@/app/lib/seo/indexnow.js") as {
  submitUrls: (a: { urls: string[]; key: string }) => Promise<unknown>;
  isValidKey: (key: string) => boolean;
};
const { pingAllEngines } = require("@/app/lib/seo/sitemap-ping.js") as { pingAllEngines: () => Promise<unknown> };
const { buildAllUrls } = require("@/app/lib/seo/all-urls.js") as { buildAllUrls: (a?: { modulesDataPath?: string }) => string[] };
/* eslint-enable @typescript-eslint/no-require-imports */

const HN_AUTHOR = "McCracken49";
const PER_POLL_CAP = 5;

async function voiceExamples(): Promise<Array<{ text: string }>> {
  try {
    return (await watcher.fetchAuthorRecentComments({ author: HN_AUTHOR, limit: 15 })).map((v) => ({ text: v.text }));
  } catch {
    return []; // error-ok: no voice examples is fine, the drafter falls back to its style rules
  }
}

const pollHandler: JobHandler = async (job) => {
  const input = normalizePoll(job.input);
  if (!input) throw new Error("the job input names no HN story");
  const polled = await watcher.pollForNewComments({ storyId: input.storyId, seenCommentIds: new Set(input.seen) });
  if (polled.error) throw new Error(`Hacker News did not answer: ${polled.error}`);
  const fresh = polled.newComments.filter((c) => c.author !== HN_AUTHOR);
  const batch = fresh.slice(0, PER_POLL_CAP);
  const voice = batch.length > 0 ? await voiceExamples() : [];
  const drafts = await Promise.all(batch.map(async (c) => {
    const base = {
      commentId: c.id, author: c.author, text: c.text, parentAuthor: c.parentAuthor, parentText: c.parentText,
      hnReplyUrl: `https://news.ycombinator.com/reply?id=${c.id}`,
    };
    try {
      const d = await draftReply({ comment: { id: c.id, author: c.author, text: c.text, parentAuthor: c.parentAuthor, parentText: c.parentText }, voiceExamples: voice, productContext: {} });
      return { ...base, draft: d.draft, model: d.model };
    } catch (err) {
      return { ...base, draft: "", model: null, error: err instanceof Error ? err.message : String(err) };
    }
  }));
  return {
    storyId: input.storyId, storyMeta: polled.storyMeta, polledAt: new Date().toISOString(), drafts,
    stats: { totalCommentsInThread: polled.allCommentsCount, drafted: drafts.length, overPerPollCap: fresh.length - batch.length, voiceExamplesUsed: voice.length },
  };
};

const draftHandler: JobHandler = async (job) => {
  const input = normalizeDraft(job.input);
  if (!input) throw new Error("the job input names no comment");
  const text = input.hint ? `${input.commentText}\n\n[OPERATOR HINT: ${input.hint}]` : input.commentText;
  const d = await draftReply({
    comment: { id: input.commentId, author: input.commentAuthor, text, parentAuthor: input.parentAuthor ?? null, parentText: input.parentText ?? null },
    voiceExamples: await voiceExamples(), productContext: {},
  });
  return { commentId: input.commentId, draft: d.draft, model: d.model, hint: input.hint ?? null };
};

const seoHandler: JobHandler = async (job) => {
  if (!isRecord(job.input)) throw new Error("the job input is missing");
  const key = process.env.INDEXNOW_KEY;
  if (!key || !isValidKey(key)) throw new Error("INDEXNOW_KEY is not configured (8 to 128 letters, digits or hyphens)");
  const urls = buildAllUrls({ modulesDataPath: path.resolve(process.cwd(), "website/app/components/howitworks/modules-data.ts") });
  const [indexNow, sitemapPings] = await Promise.all([submitUrls({ urls, key }), pingAllEngines()]);
  return { urlCount: urls.length, indexNow, sitemapPings };
};

export const handlers: Record<string, JobHandler> = { [POLL_KIND]: pollHandler, [DRAFT_KIND]: draftHandler, [SEO_KIND]: seoHandler };

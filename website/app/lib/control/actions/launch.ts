/**
 * `launch.poll`, `launch.draft`, `launch.seo-submit` (ADR-015 6.4, 8.1; package A18). Each stores ONE
 * `control_jobs` row for the worker tick and answers; the outside calls (Hacker News, the model, the
 * search engines) never run inside the request (jobs/launch.ts), and a GET never spends (read/launch.ts).
 * Poll and draft declare "spends" (the server key drafts the replies) so they need step-up; the
 * SEO submit calls fixed hosts with no credential and no spend, so it needs none. A repeatable
 * operator action: every run carries a nonce, so a second run is a second job, never the first one's result.
 */

import { randomUUID } from "node:crypto";
import { defineAction, notChecked, ok, type ActionSpec, type Validated } from "../contracts";
import {
  DRAFT_ACTION, DRAFT_KIND, normalizeDraft, normalizePoll, POLL_ACTION, POLL_KIND, SEO_ACTION, SEO_KIND,
  type DraftInput, type PollInput,
} from "../launch-shared";

const NO_KEY = "no server AI key is configured, so no reply would be drafted";

/** One job-queueing action: only the validator, the words and the key requirement differ. */
function queueing<I>(o: {
  name: string; kind: string; spends: boolean; needsKey: boolean;
  validate: (raw: unknown) => Validated<I>; blast: (i: I) => string; describe: (i: I) => string;
}): ActionSpec<unknown, unknown> {
  return defineAction<I, { keyed: boolean }>({
    name: o.name,
    rowExpectation: "not-applicable", // an INSERT of a job row
    role: "operator",
    stepUp: o.spends,
    effects: o.spends ? ["spends"] : [],
    validate: o.validate,
    async load() {
      const keyed = Boolean(process.env.ANTHROPIC_API_KEY);
      return o.needsKey && !keyed ? notChecked(`Not checked: ${NO_KEY}`) : ok({ keyed });
    },
    blastRadius: (i) => o.blast(i),
    apply(sql, input, _before, actor) {
      const key = `${o.kind}:${randomUUID()}`;
      const queued = sql`INSERT INTO control_jobs (kind, dedupe_key, actor, input, max_attempts)
        VALUES (${o.kind}, ${key}, ${actor.login}, ${JSON.stringify(input)}::jsonb, 1)`;
      return { queries: [queued], after: { kind: o.kind, dedupeKey: key } };
    },
    describe: o.describe,
  });
}

export const launchPoll = queueing<PollInput>({
  name: POLL_ACTION, kind: POLL_KIND, spends: true, needsKey: false,
  validate: (raw) => { const v = normalizePoll(raw); return v ? { ok: true, value: v } : { ok: false, reason: "story must be an HN item id or an HN item URL" }; },
  blast: (i) => `queues 1 job that reads HN item ${i.storyId} and drafts a reply to at most 5 new comments with the server key (daily spend ceiling applies); it never posts to HN`,
  describe: (i) => `poll HN item ${i.storyId}`,
});

export const launchDraft = queueing<DraftInput>({
  name: DRAFT_ACTION, kind: DRAFT_KIND, spends: true, needsKey: true,
  validate: (raw) => { const v = normalizeDraft(raw); return v ? { ok: true, value: v } : { ok: false, reason: "commentId, commentText and commentAuthor are required" }; },
  blast: (i) => `queues 1 job that drafts one reply to HN comment ${i.commentId} with the server key (daily spend ceiling applies); it never posts to HN`,
  describe: (i) => `draft a reply to HN comment ${i.commentId}`,
});

export const launchSeoSubmit = queueing<Record<string, never>>({
  name: SEO_ACTION, kind: SEO_KIND, spends: false, needsKey: false,
  validate: () => ({ ok: true, value: {} }),
  blast: () => "queues 1 job that submits our own sitemap URLs to IndexNow and pings the Bing and Yandex sitemap endpoints; fixed hosts, no credential of ours leaves, no spend",
  describe: () => "submit the sitemap to search engines",
});

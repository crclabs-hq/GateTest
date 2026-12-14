/**
 * `launch.seo-submit` (ADR-015 A18 / ADR-038 Stage 5, GT-C.40).
 * `launch.poll` is retired (replaced by `community_poll` thread-watch, GT-C.37) and
 * `launch.draft` is renamed to `community.draft` (`actions/community.ts`, GT-C.39).
 */
import { randomUUID } from "node:crypto";
import { defineAction, ok, type ActionSpec } from "../contracts";
import { SEO_ACTION, SEO_KIND } from "../launch-shared";

export const launchSeoSubmit: ActionSpec<unknown, unknown> = defineAction<Record<string, never>, { ready: true }>({
  name: SEO_ACTION,
  rowExpectation: "not-applicable",
  role: "operator",
  stepUp: false,
  effects: [],
  validate: () => ({ ok: true, value: {} }),
  async load() { return ok({ ready: true as const }); },
  blastRadius: () =>
    "queues 1 job that submits our own sitemap URLs to IndexNow and pings Bing and Yandex; fixed hosts, no credential leaves, no spend",
  apply(sql, input, _before, actor) {
    const key = `${SEO_KIND}:${randomUUID()}`;
    const queued = sql`
      INSERT INTO control_jobs (kind, dedupe_key, actor, input, max_attempts)
      VALUES (${SEO_KIND}, ${key}, ${actor.login}, ${JSON.stringify(input)}::jsonb, 1)
    `;
    return { queries: [queued], after: { kind: SEO_KIND, dedupeKey: key } };
  },
  describe: () => "submit the sitemap to search engines",
});

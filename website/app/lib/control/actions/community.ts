/** Community actions (ADR-038 §6, GT-C.38–39): `community.mark`, `community.replied`, `community.draft`. */
import { randomUUID } from "node:crypto";
import { defineAction, empty, expectRows, isRecord, logFailure, notChecked, ok, type Validated } from "../contracts";
import {
  COMMUNITY_DRAFT_ACTION, COMMUNITY_DRAFT_KIND, normalizeCommunityDraft, type CommunityDraftInput,
} from "../launch-shared";
import { ALLOWED_COMMUNITY_HOSTS, MENTION_STATES, safeExternalUrl, type MentionState } from "../read/community";

/* eslint-disable @typescript-eslint/no-require-imports */
const spendGuard = require("../../server-spend-guard.js") as {
  checkServerSpend: (a: { sql: unknown }) => Promise<{
    allowed: boolean; spentMicros: number; ceilingMicros: number | null; reason: string;
  }>;
  describeNotChecked: (r: unknown) => { message: string };
};
/* eslint-enable @typescript-eslint/no-require-imports */

export const MARK_STATES = ["new", "read", "ignored"] as const;
export type MarkState = (typeof MARK_STATES)[number];
export const MAX_BULK_IDS = 100;
export const REPLY_HOSTS = ALLOWED_COMMUNITY_HOSTS.hn;
const posInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const isState = (v: unknown): v is MentionState => typeof v === "string" && MENTION_STATES.includes(v as MentionState);
export const validateRepliedUrl = (raw: unknown): string | null => safeExternalUrl(raw, REPLY_HOSTS);

type Snap = { id: number; source: string; itemId: string; state: string; repliedUrl?: string | null };
type MarkInput = { ids: number[]; state: MarkState; expectedState?: MentionState };
type RepliedInput = { id: number; repliedUrl: string; expectedState?: MentionState };

function validateMark(raw: unknown): Validated<MarkInput> {
  if (!isRecord(raw) || typeof raw.state !== "string" || !MARK_STATES.includes(raw.state as MarkState)) {
    return { ok: false, reason: `state must be one of ${MARK_STATES.join(", ")}` };
  }
  const list = Array.isArray(raw.ids) ? raw.ids : raw.id !== undefined ? [raw.id] : null;
  if (!list || !list.length || list.length > MAX_BULK_IDS || !list.every(posInt)) {
    return { ok: false, reason: `ids must contain 1 to ${MAX_BULK_IDS} positive integer mention ids` };
  }
  if (raw.expectedState !== undefined && !isState(raw.expectedState)) return { ok: false, reason: "expectedState is invalid" };
  const ids = Array.from(new Set(list)).sort((a, b) => a - b);
  const base: MarkInput = { ids, state: raw.state as MarkState };
  return { ok: true, value: raw.expectedState ? { ...base, expectedState: raw.expectedState } : base };
}

function validateReplied(raw: unknown): Validated<RepliedInput> {
  if (!isRecord(raw) || !posInt(raw.id)) return { ok: false, reason: "id must be a positive integer mention id" };
  const url = validateRepliedUrl(raw.repliedUrl ?? raw.replied_url);
  if (!url) return { ok: false, reason: "repliedUrl must be an https://news.ycombinator.com URL" };
  if (raw.expectedState !== undefined && !isState(raw.expectedState)) return { ok: false, reason: "expectedState is invalid" };
  const base: RepliedInput = { id: raw.id, repliedUrl: url };
  return { ok: true, value: raw.expectedState ? { ...base, expectedState: raw.expectedState } : base };
}

export const communityMark = defineAction<MarkInput, Snap[]>({
  name: "community.mark", rowExpectation: "checked", role: "operator", stepUp: false, effects: [],
  validate: validateMark,
  async load(sql, input) {
    try {
      const rows = await sql`
        SELECT id, source, item_id, state FROM community_mentions
        WHERE id = ANY(${input.ids}::bigint[]) AND 'mention' = ANY(purposes)
      `;
      if (rows.length !== input.ids.length) return empty("one or more mentions were not found");
      if (input.expectedState && rows.some((r) => String(r.state) !== input.expectedState)) {
        return empty("mention state changed; reload and retry");
      }
      return ok(rows.map((r) => ({
        id: Number(r.id), source: String(r.source), itemId: String(r.item_id), state: String(r.state),
      })));
    } catch (err) { return notChecked(logFailure("community_mark_unreadable", err)); }
  },
  blastRadius: (i, b) =>
    `marks ${b.length} mention${b.length === 1 ? "" : "s"} as ${i.state}; writes community_mentions only and never posts externally`,
  apply(sql, input, before, actor) {
    const ids = before.map((b) => b.id);
    const states = before.map((b) => input.expectedState ?? b.state);
    const upd = expectRows(sql, { exactly: before.length })`
      UPDATE community_mentions AS m SET state = ${input.state}, state_by = ${actor.login}, state_at = NOW()
      FROM unnest(${ids}::bigint[], ${states}::text[]) AS g(id, expected_state)
      WHERE m.id = g.id AND m.state = g.expected_state AND 'mention' = ANY(m.purposes)
    `;
    return { queries: [upd], after: { ids: input.ids, state: input.state, stateBy: actor.login } };
  },
  describe: (i) => `mark ${i.ids.length} mention${i.ids.length === 1 ? "" : "s"} ${i.state}`,
});

export const communityReplied = defineAction<RepliedInput, Snap>({
  name: "community.replied", rowExpectation: "checked", role: "operator", stepUp: false, effects: [],
  validate: validateReplied,
  async load(sql, input) {
    try {
      const rows = await sql`
        SELECT id, source, item_id, state, replied_url FROM community_mentions
        WHERE id = ${input.id} AND 'mention' = ANY(purposes) LIMIT 1
      `;
      const r = rows[0];
      if (!r) return empty("mention not found");
      if (input.expectedState && String(r.state) !== input.expectedState) {
        return empty("mention state changed; reload and retry");
      }
      return ok({
        id: Number(r.id), source: String(r.source), itemId: String(r.item_id),
        state: String(r.state), repliedUrl: r.replied_url == null ? null : String(r.replied_url),
      });
    } catch (err) { return notChecked(logFailure("community_replied_unreadable", err)); }
  },
  blastRadius: (_i, b) => `records reply URL on mention ${b.source}/${b.itemId} and marks it replied; never posts externally`,
  apply(sql, input, before, actor) {
    const upd = expectRows(sql, { exactly: 1 })`
      UPDATE community_mentions SET state = 'replied', replied_url = ${input.repliedUrl}, state_by = ${actor.login}, state_at = NOW()
      WHERE id = ${input.id} AND 'mention' = ANY(purposes) AND state = ${before.state}
    `;
    const after = {
      id: before.id, source: before.source, itemId: before.itemId,
      state: "replied", repliedUrl: input.repliedUrl, stateBy: actor.login,
    };
    return { queries: [upd], after };
  },
  describe: (_i, b) => `record reply for ${b.source}/${b.itemId}`,
});

export const communityDraft = defineAction<CommunityDraftInput, { id: number; source: string; itemId: string }>({
  name: COMMUNITY_DRAFT_ACTION, rowExpectation: "not-applicable", role: "operator", stepUp: true, effects: ["spends"],
  validate: (raw) => {
    const v = normalizeCommunityDraft(raw);
    return v ? { ok: true, value: v } : { ok: false, reason: "mentionId must be a positive integer and hint <= 300 chars" };
  },
  async load(sql, input) {
    try {
      const rows = await sql`
        SELECT id, source, item_id FROM community_mentions
        WHERE id = ${input.mentionId} AND 'mention' = ANY(purposes) LIMIT 1
      `;
      const r = rows[0];
      if (!r) return empty("mention not found");
      if (!String(process.env.ANTHROPIC_API_KEY ?? "").trim()) return notChecked("Not checked: no server AI key is configured");
      const spend = await spendGuard.checkServerSpend({ sql });
      if (!spend.allowed) return notChecked(spendGuard.describeNotChecked(spend).message);
      return ok({ id: Number(r.id), source: String(r.source), itemId: String(r.item_id) });
    } catch (err) { return notChecked(logFailure("community_draft_load_failed", err)); }
  },
  blastRadius: (_i, b) =>
    `queues 1 job to draft a reply for ${b.source}/${b.itemId} (model: cheap tier, daily spend ceiling applies); never posts externally`,
  apply(sql, input, before, actor) {
    const dedupeKey = `${COMMUNITY_DRAFT_KIND}:${randomUUID()}`;
    const q = sql`
      INSERT INTO control_jobs (kind, dedupe_key, actor, input, max_attempts)
      VALUES (${COMMUNITY_DRAFT_KIND}, ${dedupeKey}, ${actor.login}, ${JSON.stringify(input)}::jsonb, 1)
    `;
    return { queries: [q], after: { kind: COMMUNITY_DRAFT_KIND, dedupeKey, mentionId: before.id } };
  },
  describe: (_i, b) => `draft a reply for ${b.source}/${b.itemId}`,
});

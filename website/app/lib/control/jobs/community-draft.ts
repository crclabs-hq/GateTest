/** Community reply draft job (ADR-038 §6, GT-C.39): delegates to canonical drafter (gateway + redactor + spend guard). */
import { errMessage, logFailure, type Row } from "../contracts";
import { COMMUNITY_DRAFT_KIND, normalizeCommunityDraft } from "../launch-shared";
import type { JobHandler, JobSql } from "./registry";

/* eslint-disable @typescript-eslint/no-require-imports */
const { draftReply, DRAFT_BANNER } = require("../../hn-reply-assistant/drafter.js") as {
  DRAFT_BANNER: string;
  draftReply: (a: Record<string, unknown>) => Promise<{ draft: string; model: string; costUsd?: number }>;
};
/* eslint-enable @typescript-eslint/no-require-imports */

export { DRAFT_BANNER };
export const MODEL_TIER_LABEL = "cheap tier";
export type CommunityDraftResult =
  | { state: "ok"; draftId: number; mentionId: number; body: string; modelLabel: string; costUsd: number }
  | { state: "not_checked"; reason: string };
export interface RunCommunityDraftOpts {
  apiKey?: string; isCustomerKey?: boolean; fetchImpl?: typeof fetch;
  callModelImpl?: (a: Record<string, unknown>) => Promise<unknown>;
  spendGuard?: Record<string, unknown>;
}

export async function runCommunityDraft(
  sql: JobSql, rawInput: unknown, actor: string, opts: RunCommunityDraftOpts = {},
): Promise<CommunityDraftResult> {
  const input = normalizeCommunityDraft(rawInput);
  if (!input) return { state: "not_checked", reason: "mentionId must be a positive integer" };
  let row: Row | undefined;
  let parent: Row | undefined;
  try {
    const found = await sql`
      SELECT id, source, item_id, parent_id, author, title, body_text FROM community_mentions
      WHERE id = ${input.mentionId} AND 'mention' = ANY(purposes) LIMIT 1
    `;
    row = found[0];
    if (!row) return { state: "not_checked", reason: "mention not found" };
    if (row.parent_id) {
      const pRows = await sql`
        SELECT author, body_text FROM community_mentions
        WHERE source = ${String(row.source)} AND item_id = ${String(row.parent_id)}
          AND 'mention' = ANY(purposes) LIMIT 1
      `;
      parent = pRows[0];
    }
  } catch (err) { return { state: "not_checked", reason: logFailure("community_draft_mention_unreadable", err) }; }

  const baseText = [row.title ? `Title: ${String(row.title)}` : "", String(row.body_text ?? "")].filter(Boolean).join("\n\n");
  if (!baseText.trim()) return { state: "not_checked", reason: "mention has no text to draft against" };
  const text = input.hint ? `${baseText}\n\n[OPERATOR HINT: ${input.hint}]` : baseText;
  let res: { draft: string; model: string; costUsd?: number };
  try {
    res = await draftReply({
      comment: {
        id: String(row.item_id), author: String(row.author ?? "unknown"), text,
        parentAuthor: parent ? String(parent.author ?? "unknown") : null,
        parentText: parent ? String(parent.body_text ?? "") : null,
      },
      sql, route: "community-draft", isCustomerKey: opts.isCustomerKey === true, apiKey: opts.apiKey,
      _fetchImpl: opts.fetchImpl, _callModel: opts.callModelImpl, _spendGuard: opts.spendGuard,
    });
  } catch (err) { return { state: "not_checked", reason: errMessage(err) }; }

  const costUsd = opts.isCustomerKey === true ? 0 : Number((res.costUsd ?? 0).toFixed(6));
  try {
    const ins = await sql`
      INSERT INTO community_drafts (mention_id, body, model, cost_usd, created_by)
      VALUES (${input.mentionId}, ${res.draft}, ${MODEL_TIER_LABEL}, ${costUsd}, ${actor || "operator"})
      RETURNING id
    `;
    return {
      state: "ok", draftId: Number(ins[0]?.id ?? 0), mentionId: input.mentionId,
      body: res.draft, modelLabel: MODEL_TIER_LABEL, costUsd,
    };
  } catch (err) { return { state: "not_checked", reason: logFailure("community_draft_insert_failed", err) }; }
}

export const communityDraftHandler: JobHandler = async (job, { sql }) => {
  try { return await runCommunityDraft(sql, job.input, job.actor); }
  catch (err) { return { state: "not_checked", reason: errMessage(err) }; }
};
export const handlers: Record<string, JobHandler> = { [COMMUNITY_DRAFT_KIND]: communityDraftHandler };

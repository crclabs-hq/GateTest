/** Community Mentions read model (ADR-038 Stages 3–4, GT-C.38–39). Read-only, never spends, three-state honest. */
import { empty, logFailure, notChecked, ok, type ReadResult, type Row, type Sql } from "../contracts";

/* eslint-disable @typescript-eslint/no-require-imports */
const spendGuard = require("../../server-spend-guard.js") as {
  checkServerSpend: (a: { sql: unknown; now?: Date }) => Promise<{
    allowed: boolean; spentMicros: number; ceilingMicros: number | null; reason: string;
  }>;
  describeNotChecked: (r: unknown) => { message: string };
};
/* eslint-enable @typescript-eslint/no-require-imports */

export const MENTION_STATES = ["new", "read", "replied", "ignored"] as const;
export type MentionState = (typeof MENTION_STATES)[number];
export const COLLECTOR_STALE_MS = 30 * 60 * 1000;
export const ALLOWED_COMMUNITY_HOSTS: Readonly<Record<string, ReadonlySet<string>>> = {
  hn: new Set(["news.ycombinator.com"]),
};

export type CommunityMention = {
  id: number; source: string; itemId: string; kind: "story" | "comment";
  url: string | null; threadId: string | null; parentId: string | null;
  author: string; title: string | null; bodyText: string; postedAt: string | null;
  points: number | null; matchedQueries: string[]; state: MentionState;
  stateBy: string | null; stateAt: string | null; repliedUrl: string | null;
};
export type CommunityDraft = {
  id: number; mentionId: number; body: string; modelLabel: string;
  costUsd: number; createdBy: string; createdAt: string | null;
};
export type SpendGuardSummary = {
  state: "ok" | "not_checked"; label: string; reason?: string;
  spentUsd: number; ceilingUsd: number | null;
};
export type CollectorHealth = {
  state: "ok" | "not_checked"; reason?: string;
  lastOkAt: string | null; lastError: string | null; sources: number;
};
export type MentionsFeedData = { items: CommunityMention[]; unread: number; collector: CollectorHealth };
export type ThreadData = {
  item: CommunityMention; parent: CommunityMention | null; related: CommunityMention[];
  drafts: CommunityDraft[]; spendGuard: SpendGuardSummary; collector: CollectorHealth;
};

export function safeExternalUrl(raw: unknown, hosts: ReadonlySet<string> = ALLOWED_COMMUNITY_HOSTS.hn): string | null {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s || s.length > 500 || /[\u0000-\u001f\u007f]/.test(s)) return null;
  try {
    const u = new URL(s);
    const okHost = u.protocol === "https:" && !u.username && !u.password && !u.port && hosts.has(u.hostname.toLowerCase());
    return okHost ? u.toString() : null;
  } catch { return null; }
}

const iso = (v: unknown): string | null => {
  if (v == null || v === "") return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
};
const pgArr = (v: unknown): string[] => Array.isArray(v) ? v.map(String)
  : typeof v === "string" && v.startsWith("{") && v.endsWith("}") ? v.slice(1, -1).split(",").filter(Boolean) : [];
const str = (v: unknown): string | null => (v == null ? null : String(v));

const mapRow = (r: Row): CommunityMention => {
  const source = String(r.source);
  const hosts = ALLOWED_COMMUNITY_HOSTS[source.toLowerCase()];
  const rawState = String(r.state);
  return {
    id: Number(r.id), source, itemId: String(r.item_id), kind: r.kind === "story" ? "story" : "comment",
    url: hosts ? safeExternalUrl(r.url, hosts) : null, threadId: str(r.thread_id), parentId: str(r.parent_id),
    author: str(r.author) ?? "unknown", title: str(r.title), bodyText: str(r.body_text) ?? "",
    postedAt: iso(r.posted_at), points: r.points == null ? null : Number(r.points),
    matchedQueries: pgArr(r.matched_queries),
    state: MENTION_STATES.includes(rawState as MentionState) ? (rawState as MentionState) : "new",
    stateBy: str(r.state_by), stateAt: iso(r.state_at),
    repliedUrl: hosts ? safeExternalUrl(r.replied_url, hosts) : null,
  };
};

const mapDraft = (r: Row): CommunityDraft => ({
  id: Number(r.id), mentionId: Number(r.mention_id), body: str(r.body) ?? "",
  modelLabel: "cheap tier", costUsd: Number(r.cost_usd ?? 0) || 0,
  createdBy: str(r.created_by) ?? "operator", createdAt: iso(r.created_at),
});

export async function readSpendGuardStatus(sql: Sql | null, now?: Date): Promise<SpendGuardSummary> {
  if (!sql) {
    return {
      state: "not_checked", label: "NOT CHECKED: database unavailable",
      reason: "database_unavailable", spentUsd: 0, ceilingUsd: null,
    };
  }
  try {
    const s = await spendGuard.checkServerSpend({ sql, now });
    const spentUsd = Number(((s.spentMicros || 0) / 1e6).toFixed(4));
    const ceilingUsd = s.ceilingMicros == null ? null : Number((s.ceilingMicros / 1e6).toFixed(2));
    if (s.allowed) {
      return { state: "ok", label: `$${spentUsd.toFixed(2)} / $${ceilingUsd?.toFixed(2) ?? "?"} daily ceiling`, spentUsd, ceilingUsd };
    }
    const reason = spendGuard.describeNotChecked(s).message;
    return { state: "not_checked", label: `NOT CHECKED: ${reason}`, reason, spentUsd, ceilingUsd };
  } catch (err) {
    const reason = logFailure("community_spend_guard_unreadable", err);
    return { state: "not_checked", label: `NOT CHECKED: ${reason}`, reason, spentUsd: 0, ceilingUsd: null };
  }
}

export function collectorHealth(rows: Row[], now: Date = new Date()): CollectorHealth {
  if (!rows.length) return { state: "not_checked", reason: "collector has not run yet", lastOkAt: null, lastError: null, sources: 0 };
  let newestMs = -1;
  let lastError: string | null = null;
  let problem: string | null = null;
  for (const r of rows) {
    const okIso = iso(r.last_ok_at);
    const okMs = okIso ? Date.parse(okIso) : -1;
    const err = typeof r.last_error === "string" && r.last_error.trim() ? r.last_error.trim().slice(0, 160) : null;
    if (okMs > newestMs) newestMs = okMs;
    if (err && !lastError) lastError = err;
    if (!problem) {
      if (err) problem = `collector error (${String(r.source || "unknown")}): ${err}`;
      else if (r.backfill_ceiling != null) problem = "page-cap, backlog remaining";
      else if (okMs < 0) problem = `no successful poll recorded for ${String(r.source || "unknown")}`;
      else if (now.getTime() - okMs > COLLECTOR_STALE_MS) problem = `collector stale since ${okIso}`;
    }
  }
  const lastOkAt = newestMs >= 0 ? new Date(newestMs).toISOString() : null;
  return problem
    ? { state: "not_checked", reason: problem, lastOkAt, lastError, sources: rows.length }
    : { state: "ok", lastOkAt, lastError: null, sources: rows.length };
}

const finish = <T extends { collector: CollectorHealth }>(data: T): ReadResult<T> =>
  data.collector.state === "not_checked" ? { state: "not_checked", reason: data.collector.reason, data } : ok(data);

export async function readLaunchThreadId(sql: Sql | null): Promise<ReadResult<string | null>> {
  if (!sql) return notChecked("database_unavailable");
  try {
    const rows = await sql`
      SELECT query FROM community_queries
      WHERE source = 'hn' AND kind = 'thread-watch' AND purpose = 'mention' AND enabled = TRUE
      ORDER BY updated_at DESC, id DESC LIMIT 1
    `;
    const q = rows[0]?.query != null ? String(rows[0].query).trim() : "";
    return /^\d{1,16}$/.test(q) ? ok(q) : empty("no launch thread-watch configured");
  } catch (err) { return notChecked(logFailure("community_launch_thread_unreadable", err)); }
}

export async function readCollectorStatus(sql: Sql | null, source?: string, now?: Date): Promise<CollectorHealth> {
  if (!sql) return { state: "not_checked", reason: "database_unavailable", lastOkAt: null, lastError: null, sources: 0 };
  const s = typeof source === "string" && source.trim() ? source.trim().slice(0, 40) : null;
  try {
    const rows = s
      ? await sql`SELECT source, last_ok_at, last_error, backfill_ceiling FROM community_collector_state WHERE source = ${s}`
      : await sql`SELECT source, last_ok_at, last_error, backfill_ceiling FROM community_collector_state`;
    return collectorHealth(rows, now);
  } catch (err) {
    return { state: "not_checked", reason: logFailure("community_collector_unreadable", err), lastOkAt: null, lastError: null, sources: 0 };
  }
}

export async function readMentions(
  sql: Sql | null,
  opts: { state?: string; source?: string; q?: string; threadId?: string; limit?: number; now?: Date } = {},
): Promise<ReadResult<MentionsFeedData>> {
  if (!sql) return notChecked("database_unavailable");
  const stateFilter = opts.state && MENTION_STATES.includes(opts.state as MentionState) ? opts.state : null;
  const srcFilter = typeof opts.source === "string" && opts.source.trim() ? opts.source.trim().slice(0, 40) : null;
  const rawThread = typeof opts.threadId === "string" ? opts.threadId.trim() : "";
  if (rawThread && !/^\d{1,16}$/.test(rawThread)) return empty("invalid thread id");
  const threadFilter = rawThread || null;
  const q = typeof opts.q === "string" ? opts.q.trim().slice(0, 120) : "";
  const qLike = q ? `%${q.replace(/[\\%_]/g, "\\$&")}%` : null;
  const qExact = q || null;
  const limit = Math.max(1, Math.min(Math.trunc(Number(opts.limit) || 50), 100));
  try {
    const [rows, unreadRows, stateRows] = await Promise.all([
      sql`
        SELECT id, source, item_id, kind, url, thread_id, parent_id, author, title, body_text,
               posted_at, points, matched_queries, state, state_by, state_at, replied_url
        FROM community_mentions
        WHERE 'mention' = ANY(purposes)
          AND (${stateFilter}::text IS NULL OR state = ${stateFilter})
          AND (${srcFilter}::text IS NULL OR source = ${srcFilter})
          AND (${threadFilter}::text IS NULL OR thread_id = ${threadFilter})
          AND (${qLike}::text IS NULL OR title ILIKE ${qLike} ESCAPE '\\' OR body_text ILIKE ${qLike} ESCAPE '\\'
               OR author ILIKE ${qLike} ESCAPE '\\' OR ${qExact}::text = ANY(matched_queries))
        ORDER BY posted_at DESC NULLS LAST, id DESC LIMIT ${limit}
      `,
      sql`SELECT COUNT(*)::int AS n FROM community_mentions WHERE state = 'new' AND 'mention' = ANY(purposes)`,
      srcFilter
        ? sql`SELECT source, last_ok_at, last_error, backfill_ceiling FROM community_collector_state WHERE source = ${srcFilter}`
        : sql`SELECT source, last_ok_at, last_error, backfill_ceiling FROM community_collector_state`,
    ]);
    return finish({ items: rows.map(mapRow), unread: Number(unreadRows[0]?.n ?? 0), collector: collectorHealth(stateRows, opts.now) });
  } catch (err) { return notChecked(logFailure("community_mentions_unreadable", err)); }
}

export async function readThread(
  sql: Sql | null, source: string, itemId: string, opts: { now?: Date } = {},
): Promise<ReadResult<ThreadData>> {
  if (!sql) return notChecked("database_unavailable");
  const s = typeof source === "string" ? source.trim() : "";
  const id = typeof itemId === "string" ? itemId.trim() : "";
  if (!s || s.length > 40 || !id || id.length > 64) return empty("invalid mention reference");
  try {
    const [found, stateRows] = await Promise.all([
      sql`
        SELECT id, source, item_id, kind, url, thread_id, parent_id, author, title, body_text,
               posted_at, points, matched_queries, state, state_by, state_at, replied_url
        FROM community_mentions WHERE source = ${s} AND item_id = ${id} AND 'mention' = ANY(purposes) LIMIT 1
      `,
      sql`SELECT source, last_ok_at, last_error, backfill_ceiling FROM community_collector_state WHERE source = ${s}`,
    ]);
    const collector = collectorHealth(stateRows, opts.now);
    if (!found[0]) {
      return collector.state === "not_checked"
        ? notChecked(collector.reason ?? "collector unavailable")
        : empty("mention not found");
    }
    const item = mapRow(found[0]);
    const [relRows, draftRows, spend] = await Promise.all([
      item.threadId
        ? sql`
            SELECT id, source, item_id, kind, url, thread_id, parent_id, author, title, body_text,
                   posted_at, points, matched_queries, state, state_by, state_at, replied_url
            FROM community_mentions
            WHERE source = ${s} AND thread_id = ${item.threadId} AND 'mention' = ANY(purposes)
            ORDER BY posted_at ASC NULLS LAST, id ASC LIMIT 200
          `
        : Promise.resolve([] as Row[]),
      sql`
        SELECT id, mention_id, body, model, cost_usd, created_by, created_at
        FROM community_drafts WHERE mention_id = ${item.id} ORDER BY created_at DESC, id DESC LIMIT 20
      `,
      readSpendGuardStatus(sql, opts.now),
    ]);
    const related = relRows.map(mapRow).filter((r) => r.itemId !== item.itemId);
    const parent =
      related.find((r) => item.parentId && r.itemId === item.parentId) ??
      related.find((r) => r.kind === "story") ?? null;
    return finish({ item, parent, related, drafts: draftRows.map(mapDraft), spendGuard: spend, collector });
  } catch (err) { return notChecked(logFailure("community_thread_unreadable", err)); }
}

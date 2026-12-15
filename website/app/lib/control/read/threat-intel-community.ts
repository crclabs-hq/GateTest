/**
 * ADR-038 Stage 6 / ADR-017 GT-TI.4 shared threat-intel reader.
 * Consumes `purpose = 'threat-intel'` rows from `community_mentions` (read-only,
 * never spends, three-state honest) and reads `community_queries` for Settings.
 */
import { logFailure, notChecked, ok, type ReadResult, type Row, type Sql } from "../contracts";

export const COLLECTOR_STALE_MS = 30 * 60 * 1000;
export const COMMUNITY_PURPOSES = ["mention", "threat-intel"] as const;
export type CommunityPurpose = (typeof COMMUNITY_PURPOSES)[number];
export const COMMUNITY_KINDS = ["search", "thread-watch"] as const;
export type CommunityQueryKind = (typeof COMMUNITY_KINDS)[number];
export const SUPPORTED_SOURCES = ["hn"] as const;

export type ThreatIntelCommunityItem = {
  id: number; source: string; itemId: string; kind: "story" | "comment";
  title: string | null; url: string | null; points: number | null;
  author: string; postedAt: string | null; matchedQueries: string[]; purposes: string[];
};
export type CommunityQueryRow = {
  id: number; source: string; kind: CommunityQueryKind; query: string;
  purpose: CommunityPurpose; enabled: boolean; updatedBy: string | null; updatedAt: string | null;
};
export type CollectorHealth = {
  state: "ok" | "not_checked"; reason?: string;
  lastOkAt: string | null; lastError: string | null; sources: number;
};
export type ThreatIntelFeedData = { items: ThreatIntelCommunityItem[]; collector: CollectorHealth };
export type CommunitySettingsData = { queries: CommunityQueryRow[]; collector: CollectorHealth };

const iso = (v: unknown): string | null => {
  if (v == null || v === "") return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
};
const pgArr = (v: unknown): string[] => Array.isArray(v) ? v.map(String)
  : typeof v === "string" && v.startsWith("{") && v.endsWith("}") ? v.slice(1, -1).split(",").filter(Boolean) : [];
const str = (v: unknown): string | null => (v == null ? null : String(v));

export function safePublicHttpsUrl(raw: unknown): string | null {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s || s.length > 500 || /[\u0000-\u001f\u007f]/.test(s)) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" || u.username || u.password) return null;
    return u.toString();
  } catch { return null; }
}

export function collectorHealth(rows: Row[], now: Date = new Date()): CollectorHealth {
  if (!rows.length) {
    return { state: "not_checked", reason: "no enabled collector scopes configured", lastOkAt: null, lastError: null, sources: 0 };
  }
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

const mapThreatItem = (r: Row): ThreatIntelCommunityItem => ({
  id: Number(r.id), source: String(r.source), itemId: String(r.item_id),
  kind: r.kind === "story" ? "story" : "comment", title: str(r.title),
  url: safePublicHttpsUrl(r.url), points: r.points == null ? null : Number(r.points),
  author: str(r.author) ?? "unknown", postedAt: iso(r.posted_at),
  matchedQueries: pgArr(r.matched_queries), purposes: pgArr(r.purposes),
});

const mapQuery = (r: Row): CommunityQueryRow => ({
  id: Number(r.id), source: String(r.source),
  kind: r.kind === "thread-watch" ? "thread-watch" : "search",
  query: String(r.query),
  purpose: r.purpose === "threat-intel" ? "threat-intel" : "mention",
  enabled: Boolean(r.enabled), updatedBy: str(r.updated_by), updatedAt: iso(r.updated_at),
});

const finish = <T extends { collector: CollectorHealth }>(data: T): ReadResult<T> =>
  data.collector.state === "not_checked" ? { state: "not_checked", reason: data.collector.reason, data } : ok(data);

export async function readThreatIntelCommunity(
  sql: Sql | null,
  opts: { source?: string; q?: string; sincePostedAt?: string; limit?: number; now?: Date } = {},
): Promise<ReadResult<ThreatIntelFeedData>> {
  if (!sql) return notChecked("database_unavailable");
  const srcFilter = typeof opts.source === "string" && opts.source.trim() ? opts.source.trim().slice(0, 40) : null;
  const q = typeof opts.q === "string" ? opts.q.trim().slice(0, 120) : "";
  const qLike = q ? `%${q.replace(/[\\%_]/g, "\\$&")}%` : null;
  const qExact = q || null;
  const rawSince = opts.sincePostedAt != null ? String(opts.sincePostedAt).trim() : "";
  const sinceIso = rawSince ? iso(rawSince) : null;
  if (rawSince && !sinceIso) return notChecked("invalid_since_posted_at");
  const limit = Math.max(1, Math.min(Math.trunc(Number(opts.limit) || 100), 200));
  try {
    const [rows, stateRows] = await Promise.all([
      sql`
        SELECT id, source, item_id, kind, title, url, points, author, posted_at, matched_queries, purposes
        FROM community_mentions
        WHERE 'threat-intel' = ANY(purposes)
          AND (${srcFilter}::text IS NULL OR source = ${srcFilter})
          AND (${sinceIso}::timestamptz IS NULL OR posted_at >= ${sinceIso}::timestamptz)
          AND (${qLike}::text IS NULL OR title ILIKE ${qLike} ESCAPE '\\' OR ${qExact}::text = ANY(matched_queries))
        ORDER BY posted_at DESC NULLS LAST, id DESC LIMIT ${limit}
      `,
      sql`
        SELECT q.source, s.last_ok_at, s.last_error, s.backfill_ceiling
        FROM community_queries q
        LEFT JOIN community_collector_state s
          ON s.source = q.source AND s.scope_key = (q.kind || ':' || q.query)
        WHERE q.enabled = TRUE AND q.purpose = 'threat-intel'
          AND (${srcFilter}::text IS NULL OR q.source = ${srcFilter})
      `,
    ]);
    return finish({ items: rows.map(mapThreatItem), collector: collectorHealth(stateRows, opts.now) });
  } catch (err) { return notChecked(logFailure("threat_intel_community_unreadable", err)); }
}

export async function readCommunityQueries(
  sql: Sql | null,
  opts: { source?: string; purpose?: CommunityPurpose; now?: Date } = {},
): Promise<ReadResult<CommunitySettingsData>> {
  if (!sql) return notChecked("database_unavailable");
  const srcFilter = typeof opts.source === "string" && opts.source.trim() ? opts.source.trim().slice(0, 40) : null;
  const purposeFilter = opts.purpose && COMMUNITY_PURPOSES.includes(opts.purpose) ? opts.purpose : null;
  try {
    const [rows, stateRows] = await Promise.all([
      sql`
        SELECT id, source, kind, query, purpose, enabled, updated_by, updated_at
        FROM community_queries
        WHERE (${srcFilter}::text IS NULL OR source = ${srcFilter})
          AND (${purposeFilter}::text IS NULL OR purpose = ${purposeFilter})
        ORDER BY purpose ASC, source ASC, kind ASC, query ASC
      `,
      sql`
        SELECT q.source, s.last_ok_at, s.last_error, s.backfill_ceiling
        FROM community_queries q
        LEFT JOIN community_collector_state s
          ON s.source = q.source AND s.scope_key = (q.kind || ':' || q.query)
        WHERE q.enabled = TRUE
          AND (${srcFilter}::text IS NULL OR q.source = ${srcFilter})
          AND (${purposeFilter}::text IS NULL OR q.purpose = ${purposeFilter})
      `,
    ]);
    return finish({ queries: rows.map(mapQuery), collector: collectorHealth(stateRows, opts.now) });
  } catch (err) { return notChecked(logFailure("community_queries_settings_unreadable", err)); }
}

/**
 * Community mentions collector job handler (ADR-038 §5.2–§5.4, GT-C.37):
 * polls enabled `search` and `thread-watch` queries via pinned sources, upserts
 * idempotently on `(source, item_id)` inside a DB transaction, enforces polite
 * rate limits and the 5-page cap `backfill_ceiling` resume rule, and advances
 * cursors / `last_ok_at` only after the upsert commits.
 */
import hnSourceModule from "../../community/sources/hn.js";
import { errMessage, isRecord, logFailure, type Row } from "../contracts";
import { HANDLER_MS } from "./limits";
import type { JobHandler, JobSql } from "./registry";

export type CommunityQueryKind = "search" | "thread-watch";
export type CommunityPurpose = "mention" | "threat-intel";
export interface CommunityMentionItem {
  source?: string; item_id: string; kind?: string; url?: string | null; thread_id?: string | null; parent_id?: string | null;
  author?: string | null; title?: string | null; body_text?: string | null; posted_at?: string | null; created_at_i?: number | null; points?: number | null;
}
export interface CommunitySourceResponse { state: "ok" | "not_checked"; items?: CommunityMentionItem[]; rawHits?: unknown[]; nbPages?: number | null; reason?: string; httpStatus?: number | null; queryUsed?: string }
export interface CommunitySource {
  name: string; hosts: readonly string[];
  fetchSince: (q: { kind: CommunityQueryKind; query: string }, cursor: number, opts?: { page?: number; hitsPerPage?: number; ceiling?: number; signal?: AbortSignal }) => Promise<CommunitySourceResponse>;
}
export interface NotCheckedEntry { source: string; scopeKey: string; kind: CommunityQueryKind; query: string; reason: string; partial?: boolean; httpStatus?: number | null }
export interface CommunityPollResult { state: "ok" | "not_checked"; fetched: number; inserted: number; updated: number; notChecked: NotCheckedEntry[]; partial: string[] }
export interface CommunityPollOptions {
  sources?: Record<string, CommunitySource>; sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal; sourceFilter?: string; pauseMs?: number; hitsPerPage?: number; maxPages?: number;
}
type TxSql = (strings: TemplateStringsArray, ...values: unknown[]) => PromiseLike<Row[]>;
type TransactionalJobSql = JobSql & { transaction?: (fn: (tx: TxSql) => ReadonlyArray<PromiseLike<Row[]>>) => Promise<Row[][]> };
interface Scope { source: string; kind: CommunityQueryKind; query: string; scopeKey: string; matchTag: string; purposes: string[] }
interface ScopeFailure { reason: string; httpStatus: number | null; backOff: boolean }
interface PersistPlan { mode: "complete" | "cap" | "saturated-cursor"; nextCursor: number; nextCeiling: number | null; wasDraining: boolean; errorReason: string | null }

const hnSource = hnSourceModule as unknown as CommunitySource;

export const COMMUNITY_POLL_KIND = "community_poll";
export const HITS_PER_PAGE = 50;
export const MAX_PAGES_PER_SCOPE = 5;
export const DEFAULT_PAUSE_MS = 1000;
export const POLL_BUDGET_MS = Math.max(1000, HANDLER_MS - 3_000);
export const PAGE_CAP_REASON = "page-cap, backlog remaining";

const DEFAULT_SOURCES: Record<string, CommunitySource> = { hn: hnSource };
export const scopeKeyOf = (kind: CommunityQueryKind, query: string): string => `${kind}:${query}`;
const matchTagOf = (kind: CommunityQueryKind, query: string): string => (kind === "thread-watch" ? `thread-watch:${query}` : query);
const ncEntry = (s: Scope, reason: string, extra: Partial<NotCheckedEntry> = {}): NotCheckedEntry =>
  ({ source: s.source, scopeKey: s.scopeKey, kind: s.kind, query: s.query, reason, ...extra });
const failResult = (source: string, reason: string): CommunityPollResult =>
  ({ state: "not_checked", fetched: 0, inserted: 0, updated: 0, partial: [], notChecked: [{ source, scopeKey: "*", kind: "search", query: "*", reason }] });

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(signal.reason || new Error("aborted"));
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(signal?.reason || new Error("aborted")); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function itemUnix(item: CommunityMentionItem): number | null {
  if (typeof item.created_at_i === "number" && Number.isFinite(item.created_at_i) && item.created_at_i >= 0) return Math.floor(item.created_at_i);
  const ms = typeof item.posted_at === "string" && item.posted_at.trim() ? Date.parse(item.posted_at) : NaN;
  return Number.isFinite(ms) && ms >= 0 ? Math.floor(ms / 1000) : null;
}

function itemPostedAt(item: CommunityMentionItem, ts: number | null): string | null {
  if (typeof item.posted_at === "string" && item.posted_at.trim() && Number.isFinite(Date.parse(item.posted_at))) return item.posted_at.trim();
  if (ts === null) return null;
  const d = new Date(ts * 1000);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

function classifyFailure(res: CommunitySourceResponse | null | undefined): ScopeFailure {
  const reason = (res && res.reason) || "source returned not_checked";
  const httpStatus = typeof res?.httpStatus === "number" && Number.isFinite(res.httpStatus) ? res.httpStatus : null;
  if (httpStatus !== null) return { reason, httpStatus, backOff: httpStatus === 429 || httpStatus >= 500 };
  const isLocalValidation = !res?.queryUsed && /^(invalid |query is required)/i.test(reason);
  return { reason, httpStatus: null, backOff: !isLocalValidation };
}

function planPersist(currentCursor: number, ceiling: number | null, newestSeen: number | null, oldestSeen: number | null, capped: boolean): PersistPlan {
  const nextCursor = Math.max(currentCursor, newestSeen ?? currentCursor);
  const wasDraining = ceiling !== null;
  if (!capped) return { mode: "complete", nextCursor, nextCeiling: null, wasDraining, errorReason: null };
  const stalled = oldestSeen !== null && ((ceiling !== null && oldestSeen >= ceiling) || (ceiling === null && newestSeen !== null && oldestSeen === newestSeen));
  if (!stalled) return { mode: "cap", nextCursor: currentCursor, nextCeiling: oldestSeen, wasDraining, errorReason: PAGE_CAP_REASON };
  if (oldestSeen > currentCursor) {
    const stepped = oldestSeen - 1;
    return { mode: "cap", nextCursor: currentCursor, nextCeiling: stepped, wasDraining, errorReason: `saturated second ${oldestSeen} exceeded per-run page cap; stepped backfill_ceiling to ${stepped}` };
  }
  return {
    mode: "saturated-cursor", nextCursor: Math.max(currentCursor + 1, nextCursor), nextCeiling: null, wasDraining,
    errorReason: `saturated second ${oldestSeen} at cursor exceeded per-run page cap; cleared backfill_ceiling`,
  };
}

function groupScopes(rows: Row[]): Scope[] {
  const byKey = new Map<string, Scope>();
  for (const r of rows) {
    const source = String(r.source || "").trim();
    const kind = (r.kind === "thread-watch" ? "thread-watch" : "search") as CommunityQueryKind;
    const query = String(r.query || "").trim();
    const purpose = String(r.purpose || "mention").trim();
    if (!source || !query) continue;
    const scopeKey = scopeKeyOf(kind, query);
    const existing = byKey.get(`${source}\0${scopeKey}`);
    if (existing) { if (!existing.purposes.includes(purpose)) existing.purposes.push(purpose); }
    else byKey.set(`${source}\0${scopeKey}`, { source, kind, query, scopeKey, matchTag: matchTagOf(kind, query), purposes: [purpose] });
  }
  for (const s of byKey.values()) s.purposes.sort();
  return [...byKey.values()];
}

async function recordFailure(sql: JobSql, source: string, scopeKey: string, reason: string): Promise<void> {
  try {
    await sql`INSERT INTO community_collector_state (source, scope_key, last_ok_at, last_attempt_at, last_error, cursor, backfill_ceiling)
      VALUES (${source}, ${scopeKey}, NULL, NOW(), ${reason.slice(0, 500)}, 0, NULL)
      ON CONFLICT (source, scope_key) DO UPDATE SET last_attempt_at = NOW(), last_error = EXCLUDED.last_error`;
  } catch (err) { logFailure("community_state_error_unrecorded", err); }
}

function buildPersistBatch(tx: TxSql, scope: Scope, items: CommunityMentionItem[], plan: PersistPlan): Array<PromiseLike<Row[]>> {
  const matchQueries = [scope.matchTag];
  const stmts: Array<PromiseLike<Row[]>> = items.map((item) => {
    const ts = itemUnix(item);
    const kind = item.kind === "story" ? "story" : "comment";
    const author = typeof item.author === "string" && item.author.trim() ? item.author.trim() : "unknown";
    const points = typeof item.points === "number" && Number.isFinite(item.points) ? Math.trunc(item.points) : null;
    return tx`INSERT INTO community_mentions (source, item_id, kind, url, thread_id, parent_id, author, title, body_text, posted_at, last_seen_at, points, matched_queries, purposes)
      VALUES (${scope.source}, ${item.item_id}, ${kind}, ${item.url ?? null}, ${item.thread_id ?? null}, ${item.parent_id ?? null}, ${author}, ${item.title ?? null}, ${item.body_text ?? ""}, ${itemPostedAt(item, ts)}::timestamptz, NOW(), ${points}::int, ${matchQueries}::text[], ${scope.purposes}::text[])
      ON CONFLICT (source, item_id) DO UPDATE SET
        last_seen_at = EXCLUDED.last_seen_at, points = COALESCE(EXCLUDED.points, community_mentions.points),
        purposes = (SELECT ARRAY(SELECT DISTINCT x FROM unnest(community_mentions.purposes || EXCLUDED.purposes) x ORDER BY x)),
        matched_queries = (SELECT ARRAY(SELECT DISTINCT x FROM unnest(community_mentions.matched_queries || EXCLUDED.matched_queries) x ORDER BY x))
      RETURNING (xmax = 0) AS inserted`;
  });
  if (plan.mode === "cap") {
    stmts.push(tx`INSERT INTO community_collector_state (source, scope_key, last_ok_at, last_attempt_at, last_error, cursor, backfill_ceiling)
      VALUES (${scope.source}, ${scope.scopeKey}, NULL, NOW(), ${plan.errorReason}, ${plan.nextCursor}::bigint, ${plan.nextCeiling}::bigint)
      ON CONFLICT (source, scope_key) DO UPDATE SET last_attempt_at = NOW(), last_error = EXCLUDED.last_error, backfill_ceiling = EXCLUDED.backfill_ceiling`);
  } else if (plan.mode === "saturated-cursor") {
    stmts.push(tx`INSERT INTO community_collector_state (source, scope_key, last_ok_at, last_attempt_at, last_error, cursor, backfill_ceiling)
      VALUES (${scope.source}, ${scope.scopeKey}, NULL, NOW(), ${plan.errorReason}, GREATEST(${plan.nextCursor}::bigint, CASE WHEN ${plan.wasDraining}::boolean THEN COALESCE((SELECT FLOOR(EXTRACT(EPOCH FROM MAX(posted_at)))::bigint FROM community_mentions WHERE source = ${scope.source} AND ${scope.matchTag} = ANY(matched_queries)), 0) ELSE 0 END), NULL)
      ON CONFLICT (source, scope_key) DO UPDATE SET last_attempt_at = NOW(), last_error = EXCLUDED.last_error, cursor = GREATEST(community_collector_state.cursor, EXCLUDED.cursor), backfill_ceiling = NULL`);
  } else {
    stmts.push(tx`INSERT INTO community_collector_state (source, scope_key, last_ok_at, last_attempt_at, last_error, cursor, backfill_ceiling)
      VALUES (${scope.source}, ${scope.scopeKey}, NOW(), NOW(), NULL, GREATEST(${plan.nextCursor}::bigint, CASE WHEN ${plan.wasDraining}::boolean THEN COALESCE((SELECT FLOOR(EXTRACT(EPOCH FROM MAX(posted_at)))::bigint FROM community_mentions WHERE source = ${scope.source} AND ${scope.matchTag} = ANY(matched_queries)), 0) ELSE 0 END), NULL)
      ON CONFLICT (source, scope_key) DO UPDATE SET last_ok_at = NOW(), last_attempt_at = NOW(), last_error = NULL, cursor = GREATEST(community_collector_state.cursor, EXCLUDED.cursor), backfill_ceiling = NULL`);
  }
  return stmts;
}

export async function runCommunityPoll(rawSql: JobSql, opts: CommunityPollOptions = {}): Promise<CommunityPollResult> {
  const sql = rawSql as TransactionalJobSql;
  if (typeof sql.transaction !== "function") return failResult(opts.sourceFilter ?? "*", "sql client lacks transaction support");
  const sources = opts.sources ?? DEFAULT_SOURCES;
  const sleep = opts.sleep ?? defaultSleep;
  const pauseMs = Math.max(DEFAULT_PAUSE_MS, Number.isFinite(opts.pauseMs) ? (opts.pauseMs as number) : DEFAULT_PAUSE_MS);
  const hitsPerPage = Math.max(1, Math.min(Math.trunc(Number.isFinite(opts.hitsPerPage) ? (opts.hitsPerPage as number) : HITS_PER_PAGE), 250));
  const maxPages = Math.max(1, Math.min(Math.trunc(Number.isFinite(opts.maxPages) ? (opts.maxPages as number) : MAX_PAGES_PER_SCOPE), MAX_PAGES_PER_SCOPE));
  const notChecked: NotCheckedEntry[] = []; const partial: string[] = [];
  let fetched = 0; let inserted = 0; let updated = 0;

  let queryRows: Row[];
  try {
    queryRows = opts.sourceFilter
      ? await sql`SELECT source, kind, query, purpose FROM community_queries WHERE enabled = TRUE AND source = ${opts.sourceFilter} ORDER BY source, kind, query, purpose`
      : await sql`SELECT source, kind, query, purpose FROM community_queries WHERE enabled = TRUE ORDER BY source, kind, query, purpose`;
  } catch (err) { return failResult(opts.sourceFilter ?? "*", logFailure("community_queries_unreadable", err)); }

  const backedOff = new Map<string, { reason: string; httpStatus: number | null }>();
  const reqCount = new Map<string, number>();

  for (const scope of groupScopes(queryRows)) {
    const prior = backedOff.get(scope.source);
    if (prior) { notChecked.push(ncEntry(scope, `source backed off: ${prior.reason}`, { httpStatus: prior.httpStatus })); continue; }
    const src = sources[scope.source];
    if (!src || typeof src.fetchSince !== "function") {
      const reason = `unsupported source: ${scope.source}`;
      await recordFailure(sql, scope.source, scope.scopeKey, reason);
      notChecked.push(ncEntry(scope, reason));
      continue;
    }

    let currentCursor = 0; let ceiling: number | null = null;
    try {
      const stateRows = await sql`SELECT cursor, backfill_ceiling FROM community_collector_state WHERE source = ${scope.source} AND scope_key = ${scope.scopeKey}`;
      if (stateRows[0]) { currentCursor = Number(stateRows[0].cursor) || 0; ceiling = stateRows[0].backfill_ceiling != null ? Number(stateRows[0].backfill_ceiling) : null; }
    } catch (err) { notChecked.push(ncEntry(scope, logFailure("community_state_unreadable", err))); continue; }

    const collected = new Map<string, CommunityMentionItem>();
    let scopeFetched = 0; let newestSeen: number | null = null; let oldestSeen: number | null = null;
    let capped = false; let failed: ScopeFailure | null = null;

    for (let page = 0; page < maxPages; page++) {
      if (opts.signal?.aborted) { failed = { reason: errMessage(opts.signal.reason || "aborted"), httpStatus: null, backOff: true }; break; }
      const prevReqs = reqCount.get(scope.source) ?? 0;
      if (prevReqs > 0) {
        try { await sleep(pauseMs, opts.signal); } catch (err) { failed = { reason: errMessage(err), httpStatus: null, backOff: true }; break; }
      }
      let res: CommunitySourceResponse;
      try { res = await src.fetchSince({ kind: scope.kind, query: scope.query }, currentCursor, { page, hitsPerPage, ceiling: ceiling ?? undefined, signal: opts.signal }); }
      catch (err) { reqCount.set(scope.source, prevReqs + 1); failed = { reason: errMessage(err), httpStatus: null, backOff: true }; break; }
      if (!res || res.state !== "ok" || !Array.isArray(res.items)) {
        failed = classifyFailure(res);
        if (failed.backOff || res?.queryUsed || res?.httpStatus != null) reqCount.set(scope.source, prevReqs + 1);
        break;
      }
      reqCount.set(scope.source, prevReqs + 1);
      scopeFetched += res.items.length;
      for (const item of res.items) {
        if (!item || typeof item.item_id !== "string" || !item.item_id.trim()) continue;
        collected.set(item.item_id, item);
        const ts = itemUnix(item);
        if (ts !== null) { if (newestSeen === null || ts > newestSeen) newestSeen = ts; if (oldestSeen === null || ts < oldestSeen) oldestSeen = ts; }
      }
      const rawCount = Array.isArray(res.rawHits) ? res.rawHits.length : res.items.length;
      if (!(rawCount >= hitsPerPage && (typeof res.nbPages === "number" ? page + 1 < res.nbPages : true))) break;
      if (page === maxPages - 1) capped = true;
    }

    if (failed) {
      if (failed.backOff) backedOff.set(scope.source, { reason: failed.reason, httpStatus: failed.httpStatus });
      await recordFailure(sql, scope.source, scope.scopeKey, failed.reason);
      notChecked.push(ncEntry(scope, failed.reason, { httpStatus: failed.httpStatus }));
      continue;
    }
    if (capped && oldestSeen === null) {
      await recordFailure(sql, scope.source, scope.scopeKey, "page-cap hit without item timestamps");
      notChecked.push(ncEntry(scope, "page-cap hit without item timestamps", { partial: true }));
      partial.push(scope.scopeKey);
      continue;
    }

    const items = [...collected.values()];
    const plan = planPersist(currentCursor, ceiling, newestSeen, oldestSeen, capped);
    try {
      const txResults = await sql.transaction((tx) => buildPersistBatch(tx, scope, items, plan));
      fetched += scopeFetched;
      for (let i = 0; i < items.length; i++) { if (txResults[i]?.[0]?.inserted === true) inserted += 1; else updated += 1; }
      if (plan.mode !== "complete") { partial.push(scope.scopeKey); notChecked.push(ncEntry(scope, plan.errorReason ?? PAGE_CAP_REASON, { partial: true })); }
    } catch (err) { notChecked.push(ncEntry(scope, logFailure("community_poll_tx_failed", err))); }
  }
  return { state: notChecked.length === 0 ? "ok" : "not_checked", fetched, inserted, updated, notChecked, partial };
}

export function createPollHandler(opts: { budgetMs?: number; poll?: typeof runCommunityPoll } = {}): JobHandler {
  const budgetMs = Number.isFinite(opts.budgetMs) && (opts.budgetMs as number) > 0 ? Math.trunc(opts.budgetMs as number) : POLL_BUDGET_MS;
  const poll = opts.poll ?? runCommunityPoll;
  return async function communityPollHandler(job, { sql }) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`community_poll budget exceeded (${budgetMs}ms)`)), budgetMs);
    if (typeof timer.unref === "function") timer.unref();
    try {
      const sourceFilter = isRecord(job.input) && typeof job.input.source === "string" && job.input.source.trim() ? job.input.source.trim() : undefined;
      return await poll(sql, { sourceFilter, signal: controller.signal });
    } finally { clearTimeout(timer); }
  };
}

export const communityPollHandler: JobHandler = createPollHandler();
export const handlers: Record<string, JobHandler> = { [COMMUNITY_POLL_KIND]: communityPollHandler };

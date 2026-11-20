/**
 * The control event outbox (ADR-008 section 2.1) and the SSE stream over it.
 *
 * Events are rows in control_events; the cursor is the row id. A stream reads
 * by cursor, lives at most 55 s and ends; the client reconnects with
 * Last-Event-ID and gets only newer events. No state is kept between requests
 * or between polls (no in-process fan-out, Forbidden #2).
 */

import {
  logFailure, empty, notChecked, ok, stableStringify,
  type ControlEvent, type Host, type Query, type ReadResult, type Row, type Sql,
} from "./contracts";

export const STREAM_MAX_MS = 55_000;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;

export interface NewEvent { kind: string; actor: string; host?: Host; data: unknown }

/** The outbox INSERT as a lazy query, to run in the same batch as the effect it reports. */
export function eventQuery(sql: Sql, ev: NewEvent): Query {
  return sql`INSERT INTO control_events (kind, actor, host, data) VALUES (${ev.kind}, ${ev.actor}, ${ev.host ?? null}, ${stableStringify(ev.data)}::jsonb)`;
}

export async function appendEvent(sql: Sql, ev: NewEvent): Promise<ReadResult<true>> {
  try {
    await eventQuery(sql, ev);
    return ok(true);
  } catch (err) {
    return notChecked(logFailure("event_not_written", err));
  }
}

/** How long an outbox row is kept. A stream client that was away longer resyncs from a read, not the outbox. */
export const EVENT_RETENTION_DAYS = 7;
const PURGE_BATCH = 5000;

/**
 * Delete events older than `days` (at most one batch per call, so the delete is bounded).
 * Returns how many rows went; `not_checked` when the table cannot be written.
 */
export async function purgeOlderThan(
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => PromiseLike<Row[]>,
  days: number = EVENT_RETENTION_DAYS,
): Promise<ReadResult<number>> {
  const d = Math.min(Math.max(Math.trunc(days) || EVENT_RETENTION_DAYS, 1), 365);
  try {
    const rows = await sql`DELETE FROM control_events WHERE id IN (
      SELECT id FROM control_events WHERE at < NOW() - make_interval(days => ${d}::int) ORDER BY id LIMIT ${PURGE_BATCH}) RETURNING id`;
    return ok(rows.length);
  } catch (err) {
    return notChecked(logFailure("events_not_purged", err));
  }
}

function toEvent(r: Row): ControlEvent {
  return { id: Number(r.id), at: new Date(String(r.at)).toISOString(), kind: String(r.kind), actor: String(r.actor), host: r.host === "gluecron" || r.host === "github" ? r.host : null, data: r.data };
}

/** Events with id greater than `cursor`, oldest first. `empty` is a checked "nothing newer". */
export async function readSince(sql: Sql, cursor: number, limit = DEFAULT_LIMIT): Promise<ReadResult<ControlEvent[]>> {
  const n = Math.min(Math.max(Math.trunc(limit) || DEFAULT_LIMIT, 1), MAX_LIMIT);
  const after = Number.isFinite(cursor) && cursor > 0 ? Math.trunc(cursor) : 0;
  try {
    const rows = await sql`SELECT id, at, kind, actor, host, data FROM control_events WHERE id > ${after} ORDER BY id ASC LIMIT ${n}`;
    return rows.length === 0 ? empty("no newer events") : ok(rows.map(toEvent));
  } catch (err) {
    return notChecked(logFailure("events_unreadable", err));
  }
}

/** Last-Event-ID header wins over ?cursor=; anything that is not a non-negative integer is 0. */
export function parseCursor(lastEventId: string | null, queryCursor: string | null): number {
  const raw = lastEventId ?? queryCursor ?? "";
  return /^\d{1,15}$/.test(raw.trim()) ? Number(raw.trim()) : 0;
}

export function frame(ev: ControlEvent): string {
  return `id: ${ev.id}\nevent: ${ev.kind}\ndata: ${JSON.stringify(ev)}\n\n`;
}

export interface StreamOptions {
  maxMs?: number;
  pollMs?: number;
  limit?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** One bounded SSE response body. Each pull is one poll by cursor; the closure holds only this connection's cursor. */
export function sseStream(sql: Sql, startCursor: number, o: StreamOptions = {}): ReadableStream<Uint8Array> {
  const { maxMs = STREAM_MAX_MS, pollMs = 1000, limit = DEFAULT_LIMIT, now = Date.now, sleep = realSleep } = o;
  const enc = new TextEncoder();
  const deadline = now() + maxMs;
  let cursor = startCursor;
  let closed = false;
  return new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(enc.encode("retry: 2000\n\n"));
    },
    async pull(ctrl) {
      if (closed || now() >= deadline) {
        ctrl.close();
        return;
      }
      const res = await readSince(sql, cursor, limit);
      if (res.state === "ok" && res.data) {
        for (const ev of res.data) {
          ctrl.enqueue(enc.encode(frame(ev)));
          cursor = ev.id;
        }
        return;
      }
      if (res.state === "not_checked") {
        ctrl.enqueue(enc.encode(`event: not_checked\ndata: ${JSON.stringify({ reason: res.reason })}\n\n`));
      } else {
        ctrl.enqueue(enc.encode(": keep-alive\n\n"));
      }
      await sleep(pollMs);
    },
    cancel() {
      closed = true;
    },
  });
}

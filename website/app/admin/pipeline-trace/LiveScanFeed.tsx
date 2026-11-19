"use client";

import { useState, useEffect, useRef } from "react";
import { Mark, StatusLabel, type MarkKind } from "../_ui";
import { reconnectDelayMs } from "./reconnect-backoff";
import { TracePanel } from "./TracePanel";

interface ScanEvent {
  id: string;
  repo_url: string | null;
  tier: string | null;
  status: string;
  score: number | null;
  duration_ms: number | null;
  created_at: string;
}

// What the header says is what is true: the stream is open, a reconnect is
// scheduled (and when), or we have stopped trying (and why).
type FeedStatus =
  | { kind: "connecting" }
  | { kind: "live" }
  | { kind: "reconnecting"; inSeconds: number; reason: string }
  | { kind: "disconnected"; reason: string };

const STREAM_URL = "/api/admin/pipeline-trace/stream";

// EventSource hides the HTTP status of a failed connect. Ask once with fetch
// so a 401 says "HTTP 401" instead of looping forever; the body is not read.
async function probeStream(): Promise<{ status: number; ok: boolean } | null> {
  const ctrl = new AbortController();
  try {
    const res = await fetch(STREAM_URL, { credentials: "same-origin", signal: ctrl.signal });
    return { status: res.status, ok: res.ok };
  } catch { /* error-ok — network failure; caller reports "network unreachable" */
    return null;
  } finally {
    ctrl.abort();
  }
}

// A scan's status is a mark and its own word: completed is the passed orb, a
// failed scan is a finding, a scan still moving is a hollow ring.
const STATUS_MARK: Record<string, MarkKind> = {
  completed: "pass",
  failed: "failed",
  running: "low",
  pending: "low",
};

// The stream's own state, as a mark and a word (shape plus word, never hue
// alone): live is the orb, a reconnect is a warning, a stopped feed is a
// finding, a feed still opening has not said anything yet.
const FEED_MARK: Record<FeedStatus["kind"], MarkKind> = {
  connecting: "notrun",
  live: "pass",
  reconnecting: "medium",
  disconnected: "failed",
};

// How close to the bottom still counts as "following the feed".
const FOLLOW_PX = 48;

function fmtTime(iso: string): string {
  return iso.slice(11, 19);
}

function fmtRepo(url: string | null): string {
  if (!url) return "—";
  return url.replace(/^https?:\/\/(www\.)?github\.com\//, "");
}

export function LiveScanFeed() {
  const [events, setEvents] = useState<ScanEvent[]>([]);
  const [feedStatus, setFeedStatus] = useState<FeedStatus>({ kind: "connecting" });
  // A server-sent `event: error` (e.g. "Database not configured") is shown in
  // the feed, not only logged to the console.
  const [serverError, setServerError] = useState<string | null>(null);
  const logRef = useRef<HTMLDivElement>(null);
  // True while the reader is at the bottom; scrolling up stops the feed pulling them back.
  const following = useRef(true);

  useEffect(() => {
    let es: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    let unmounted = false;

    const scheduleReconnect = (delayMs: number, reason: string) => {
      if (unmounted) return;
      clearTimeout(retryTimer);
      setFeedStatus({ kind: "reconnecting", inSeconds: Math.round(delayMs / 1000), reason });
      retryTimer = setTimeout(connect, delayMs);
    };

    const onConnectionLost = async () => {
      es?.close();
      es = null;
      if (unmounted) return;
      const probe = await probeStream();
      if (unmounted) return;
      if (probe && (probe.status === 401 || probe.status === 403)) {
        // Retrying cannot fix a refused credential — stop and say so.
        setFeedStatus({ kind: "disconnected", reason: `HTTP ${probe.status} — sign in again at /admin` });
        return;
      }
      const reason = probe === null
        ? "network unreachable"
        : probe.ok ? "connection dropped" : `HTTP ${probe.status}`;
      scheduleReconnect(reconnectDelayMs(failures), reason);
      failures++;
    };

    function connect() {
      if (unmounted) return;
      setFeedStatus({ kind: "connecting" });
      const source = new EventSource(STREAM_URL, { withCredentials: true });
      es = source;

      source.onopen = () => {
        failures = 0;
        setFeedStatus({ kind: "live" });
      };

      source.addEventListener("scan", (e: MessageEvent) => {
        try {
          const data = JSON.parse(e.data) as ScanEvent;
          setEvents((prev) => [...prev, data].slice(-50));
          setServerError(null);
        } catch { /* error-ok — ignore malformed SSE payloads */ }
      });

      // One listener for both meanings of "error": a server-sent `event: error`
      // carries data (shown in the UI); a connection failure carries none
      // (reconnect with backoff). es.onerror fires for BOTH, which is why the
      // old code marked the feed "disconnected" on every server message.
      source.addEventListener("error", (e: Event) => {
        const payload = (e as MessageEvent).data;
        if (typeof payload === "string" && payload) {
          let message = payload;
          try {
            message = (JSON.parse(payload) as { message?: string }).message || payload;
          } catch { /* error-ok — not JSON; show the raw payload */ }
          setServerError(message);
          return;
        }
        void onConnectionLost();
      });

      // The route ends every stream after 55s on purpose. Reconnect on the
      // first backoff step; this is routine, not a failure.
      source.addEventListener("close", () => {
        source.close();
        es = null;
        failures = 0;
        scheduleReconnect(reconnectDelayMs(0), "server closed the stream (55s limit)");
      });
    }

    connect();

    return () => {
      unmounted = true;
      clearTimeout(retryTimer);
      if (es) es.close();
    };
  }, []);

  // Follow new events inside the log only, never the page, and only while the
  // reader is already at the bottom. No smooth scrolling: under
  // prefers-reduced-motion that would be motion they asked not to get.
  useEffect(() => {
    const el = logRef.current;
    if (el && following.current) el.scrollTop = el.scrollHeight;
  }, [events]);

  const statusLabel =
    feedStatus.kind === "connecting" ? "connecting…"
    : feedStatus.kind === "live" ? "live"
    : feedStatus.kind === "reconnecting" ? `reconnecting in ${feedStatus.inSeconds}s — ${feedStatus.reason}`
    : `disconnected: ${feedStatus.reason}`;

  const feed = FEED_MARK[feedStatus.kind];

  return (
    <TracePanel
      title="Live engine feed"
      stamp={
        <span className="gt-feed-stamp">
          {/* The one live region for the connection: announces a change of state, never each event. */}
          <span role="status" aria-live="polite" aria-atomic="true">
            <StatusLabel kind={feed}>{statusLabel}</StatusLabel>
          </span>
          <span className="gt-feed-count">{events.length} events</span>
        </span>
      }
    >
      {serverError && (
        <p role="alert" className="gt-admin-callout">
          Server error: {serverError}
        </p>
      )}

      <div
        ref={logRef}
        role="log"
        aria-live="polite"
        aria-label="Live scan execution events"
        tabIndex={0}
        className="gt-feed-log"
        onScroll={(e) => {
          const el = e.currentTarget;
          following.current = el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_PX;
        }}
      >
        {events.length === 0 ? (
          <p className="gt-feed-empty">
            <Mark kind={feed} />
            <span>
              {feedStatus.kind === "disconnected"
                ? `Stream disconnected: ${feedStatus.reason}`
                : feedStatus.kind === "reconnecting"
                ? `Not receiving events — ${feedStatus.reason}; retrying in ${feedStatus.inSeconds}s.`
                : "Waiting for scan events…"}
            </span>
          </p>
        ) : (
          events.map((ev, i) => (
            <div key={`${ev.id}-${i}`} className="gt-feed-row">
              <span className="gt-feed-time">{fmtTime(ev.created_at)}</span>
              <span>
                <StatusLabel kind={STATUS_MARK[ev.status] ?? "low"}>{ev.status}</StatusLabel>
              </span>
              <span className="gt-feed-tier">{ev.tier ?? "—"}</span>
              <span className="gt-feed-repo">{fmtRepo(ev.repo_url)}</span>
              {ev.score != null && <span className="gt-feed-score">{ev.score}</span>}
            </div>
          ))
        )}
      </div>
    </TracePanel>
  );
}

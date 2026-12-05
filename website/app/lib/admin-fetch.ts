/**
 * adminFetch — the one way an admin panel reads an /api/admin/* endpoint
 * (docs/admin-audit/05-synthesis.md §2 "Three read states", §3).
 *
 * Every read ends in exactly one of three states, and a failure is never
 * allowed to look like an empty list, a zero or "healthy":
 *
 *   ok           2xx with a readable body that does not say it could not check
 *   cannot-tell  503 "not configured" (DATABASE_URL unset, ledger unreadable
 *                by design), or a 2xx body carrying `checked: false` /
 *                `notChecked: true` — the server answered, and its answer is
 *                that it could not decide
 *   failed       401/403, any other non-2xx (5xx included), a network error,
 *                no answer within the timeout (10 s), a 2xx body that is not
 *                JSON, or a 2xx body that says `ok: false`
 *
 * Defect this replaces (01-measure): raw `fetch()` calls that never looked
 * at `res.ok`, so a 500 rendered "No scans", "No customers", "✓ No issues".
 *
 * `classifyRead` is pure (no fetch, no DOM) so tests/admin-primitives.test.js
 * runs it on every branch; `adminFetch` only adds the transport around it.
 */

export const ADMIN_READ_TIMEOUT_MS = 10_000;

export type ReadFailureKind = "unauthorized" | "http" | "network" | "timeout" | "unreadable";

/** Where a read went and what came back — printed in every failed state. */
export interface ReadMeta {
  endpoint: string;
  method: string;
  /** HTTP status, or null when no response arrived (network, timeout). */
  status: number | null;
  /** Server-issued request id (`x-request-id` header or body), never invented here. */
  requestId: string | null;
  /** Epoch ms when the read finished. */
  at: number;
}

export type AdminRead<T> =
  | { state: "ok"; data: T; meta: ReadMeta }
  | { state: "cannot-tell"; reason: string; meta: ReadMeta }
  | { state: "failed"; kind: ReadFailureKind; message: string; meta: ReadMeta };

/** What a response looked like, before it is judged. `body` is `undefined` when it was not JSON. */
export interface RawResponse {
  status: number;
  body: unknown;
  /** Raw text was present but did not parse as JSON. */
  unparseable?: boolean;
  requestIdHeader?: string | null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The server's own words for why, from the fields admin routes use. */
export function bodyReason(body: unknown): string | null {
  if (!isRecord(body)) return null;
  for (const key of ["reason", "error", "message"] as const) {
    const v = body[key];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return null;
}

const NOT_CONFIGURED_RE = /\bnot[\s_-]?configured\b|\bunset\b|\bnot set\b/i;

/** A 503 that means "this deployment has no such store", not "the store broke". */
export function isNotConfigured(body: unknown): boolean {
  if (!isRecord(body)) return false;
  if (body.notChecked === true || body.checked === false) return true;
  const why = bodyReason(body);
  return why !== null && NOT_CONFIGURED_RE.test(why);
}

/** A 2xx body that says the server could not decide. */
function saysNotChecked(body: unknown): boolean {
  return isRecord(body) && (body.checked === false || body.notChecked === true);
}

function requestIdOf(raw: RawResponse): string | null {
  if (raw.requestIdHeader) return raw.requestIdHeader;
  if (isRecord(raw.body)) {
    const v = raw.body.requestId ?? raw.body.request_id;
    if (typeof v === "string" && v) return v;
  }
  return null;
}

/** Judge one response. Pure: the whole three-state contract lives here. */
export function classifyRead<T = unknown>(
  raw: RawResponse,
  req: { endpoint: string; method?: string; at: number },
): AdminRead<T> {
  const meta: ReadMeta = {
    endpoint: req.endpoint,
    method: (req.method || "GET").toUpperCase(),
    status: raw.status,
    requestId: requestIdOf(raw),
    at: req.at,
  };
  const why = bodyReason(raw.body);

  if (raw.status === 401) {
    return { state: "failed", kind: "unauthorized", message: "Signed out — this session is not an admin session", meta };
  }
  if (raw.status === 403) {
    return { state: "failed", kind: "unauthorized", message: `Refused${why ? ` — ${why}` : ""}`, meta };
  }
  if (raw.status === 503 && isNotConfigured(raw.body)) {
    return { state: "cannot-tell", reason: why || "not configured on this deployment", meta };
  }
  if (raw.status < 200 || raw.status > 299) {
    return { state: "failed", kind: "http", message: why || `HTTP ${raw.status}`, meta };
  }
  if (raw.unparseable) {
    return { state: "failed", kind: "unreadable", message: "The response was not JSON", meta };
  }
  if (saysNotChecked(raw.body)) {
    return { state: "cannot-tell", reason: why || "the server could not check", meta };
  }
  if (isRecord(raw.body) && raw.body.ok === false) {
    return { state: "failed", kind: "http", message: why || "The server reported a failure", meta };
  }
  return { state: "ok", data: raw.body as T, meta };
}

/**
 * The evidence line a failed or cannot-tell state prints:
 *   "GET /api/admin/x → 500 · request id req_8f2a"
 *   "GET /api/admin/x → no response · no request id returned"
 */
export function readLine(meta: ReadMeta): string {
  const status = meta.status === null ? "no response" : String(meta.status);
  const rid = meta.requestId ? `request id ${meta.requestId}` : "no request id returned";
  return `${meta.method} ${meta.endpoint} → ${status} · ${rid}`;
}

/** A read that never got a response. */
export function failedTransport<T = unknown>(
  kind: "network" | "timeout",
  req: { endpoint: string; method?: string; at: number; timeoutMs?: number },
  detail?: string,
): AdminRead<T> {
  const message =
    kind === "timeout"
      ? `No answer within ${Math.round((req.timeoutMs ?? ADMIN_READ_TIMEOUT_MS) / 100) / 10} s`
      : `Network error${detail ? ` — ${detail}` : ""}`;
  return {
    state: "failed",
    kind,
    message,
    meta: { endpoint: req.endpoint, method: (req.method || "GET").toUpperCase(), status: null, requestId: null, at: req.at },
  };
}

export interface AdminFetchOptions {
  method?: string;
  body?: unknown;
  timeoutMs?: number;
  /** Abort from the caller (unmount, superseded read). An aborted read resolves to null. */
  signal?: AbortSignal;
}

/**
 * Read an admin endpoint. Never throws: every outcome is an AdminRead, or
 * null when the caller itself aborted (nothing to show, nothing to judge).
 */
export async function adminFetch<T = unknown>(endpoint: string, opts: AdminFetchOptions = {}): Promise<AdminRead<T> | null> {
  const method = (opts.method || "GET").toUpperCase();
  const timeoutMs = opts.timeoutMs ?? ADMIN_READ_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onCallerAbort = () => controller.abort();
  opts.signal?.addEventListener("abort", onCallerAbort);

  try {
    const res = await fetch(endpoint, {
      method,
      credentials: "same-origin",
      cache: "no-store",
      signal: controller.signal,
      headers: opts.body === undefined ? undefined : { "content-type": "application/json" },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    const text = await res.text();
    let body: unknown = undefined;
    let unparseable = false;
    if (text.trim()) {
      try {
        body = JSON.parse(text);
      } catch {
        unparseable = true; // error-ok — judged below as "failed: unreadable", never as ok
      }
    }
    return classifyRead<T>(
      { status: res.status, body, unparseable, requestIdHeader: res.headers.get("x-request-id") },
      { endpoint, method, at: Date.now() },
    );
  } catch (err) {
    if (opts.signal?.aborted && !timedOut) return null;
    const req = { endpoint, method, at: Date.now(), timeoutMs };
    if (timedOut) return failedTransport<T>("timeout", req);
    return failedTransport<T>("network", req, err instanceof Error ? err.message : undefined);
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onCallerAbort);
  }
}

/** Parse a JSON response body into an object without discarding `res.status` on non-JSON error pages. */
export async function readJsonRecord(res: Response): Promise<Record<string, unknown>> {
  try {
    const d = await res.json();
    return d && typeof d === "object" ? (d as Record<string, unknown>) : {};
  } catch { /* error-ok — non-JSON body; the caller still reports res.status */
    return {};
  }
}

/** Format an HTTP failure as `"HTTP <status>: <server reason>"` for admin tab banners. */
export function httpFailure(res: Response, data: Record<string, unknown>): string {
  const reason = data.error || data.message || res.statusText || "no reason given";
  return `HTTP ${res.status}: ${String(reason)}`;
}

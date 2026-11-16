/**
 * Per-IP rate limiter for GateTest's hot API endpoints.
 *
 * Architecture: an in-process Map (token bucket, rolling window) is the
 * per-instance floor, and `dbBackedFn` (createFixedWindowCounter: Postgres)
 * is the cross-instance count. A limiter WITHOUT `dbBackedFn` is per-process
 * and breaks Forbidden #2 (the control plane is horizontally scaled), so no
 * website route builds one directly: routes take theirs from
 * website/app/lib/db-rate-limit.js `dbLimiter`, and
 * tests/limiter-db-backed.test.js fails on a route that does not.
 * `failMode` ("open" | "closed") says what a failing store means.
 *
 * Pure JS, CommonJS, Node stdlib only — testable with `node --test`
 * without any transform. Style matches surgical-fix.js.
 *
 * Four exports:
 *   1. RateLimiter   — class (windowMs, maxRequests, dbBackedFn?)
 *   2. rateLimitResponse — standard 429 shape
 *   3. createLimiter — factory + guard function for Next.js routes
 *   4. PRESETS       — pre-configured limits for each route type
 *
 * The bucket key is lib/client-ip.js clientKey() — the one definition of the
 * client (the IPv4 address, or the IPv6 /64). (Until 2026-10-25 this file carried its own reader that
 * took the FIRST forwarded-for entry, which the client writes; a new
 * spoofed value per request was a new bucket.)
 */

"use strict";

const { clientKey } = require("./client-ip");

// ─── 1. RateLimiter ──────────────────────────────────────────────────────────

/** How long a fail-closed denial tells the client to wait (capped by the window). */
const FAIL_CLOSED_RETRY_MS = 5_000;

/**
 * Token-bucket rate limiter backed by an in-process Map.
 *
 * @param {object} opts
 * @param {number} opts.windowMs      Rolling window length in milliseconds.
 * @param {number} opts.maxRequests   Maximum requests allowed per window.
 * @param {Function} [opts.dbBackedFn] Optional async (key, windowMs) =>
 *   Promise<{ count: number, ttl: number }> that returns the TOTAL count
 *   across all Vercel instances. When supplied the in-process count and
 *   the DB count are merged (max wins) so a single-instance burst that
 *   hasn't propagated to the DB yet is still caught immediately.
 * @param {Function} [opts.onDbError] Optional (err) => void, called when
 *   `dbBackedFn` throws. The limiter then FAILS OPEN to the in-process count
 *   (a dead store must not block every visitor), and says so: the result
 *   carries `degraded: true` and `dbError`, and this hook lets the caller log
 *   it. A degraded limit is per-instance, never presented as a cross-instance one.
 * @param {"open"|"closed"} [opts.failMode] What a FAILING store means. "open"
 *   (default) is the paragraph above. "closed" is for routes where an
 *   unmetered request costs money or sends mail (our paid-API key, outbound
 *   e-mail): a store that throws DENIES the request (`allowed: false`,
 *   `failedClosed: true`, `degraded: true`) and the guard answers 503, not
 *   429 — the client was not over a limit, the limiter could not count.
 *   One exception: an error with `notConfigured: true` (no database exists to
 *   fail — a local or preview deployment) always falls back per-instance and
 *   says `degraded`, because "closed" there would mean the route can never run.
 *   "closed" without a `dbBackedFn` is refused at construction: it would
 *   promise a guarantee nothing enforces.
 * @param {Function} [opts.now]       Clock override for tests (default Date.now).
 */
class RateLimiter {
  constructor({ windowMs, maxRequests, dbBackedFn, onDbError, failMode, now } = {}) {
    if (!windowMs || windowMs <= 0) throw new Error("windowMs must be a positive number");
    if (!maxRequests || maxRequests <= 0) throw new Error("maxRequests must be a positive number");

    this.windowMs = windowMs;
    this.maxRequests = maxRequests;
    this.dbBackedFn = dbBackedFn || null;
    this.onDbError = typeof onDbError === "function" ? onDbError : null;
    if (failMode !== undefined && failMode !== "open" && failMode !== "closed") {
      throw new Error('failMode must be "open" or "closed"');
    }
    this.failMode = failMode || "open";
    if (this.failMode === "closed" && !this.dbBackedFn) {
      throw new Error('failMode "closed" needs a dbBackedFn: without a store there is nothing to fail');
    }
    this._now = now || (() => Date.now());

    // key → { count: number, windowStart: number }
    this._store = new Map();

    // Prune expired entries every windowMs to avoid unbounded Map growth
    // under sustained traffic (many distinct IPs). Skip in test environments
    // where `now` is injected and real timers are undesirable.
    if (!now) {
      this._pruneTimer = setInterval(() => this._prune(), windowMs);
      // Unref so the timer doesn't keep the Node process alive
      if (this._pruneTimer.unref) this._pruneTimer.unref();
    }
  }

  /**
   * Check whether `key` is within the rate limit.
   *
   * @param {string} key   Typically a client IP address.
   * @returns {Promise<{ allowed: boolean, remaining: number, resetMs: number, source: "memory"|"db"|"merged", degraded?: true, failedClosed?: true, dbError?: string }>}
   */
  async check(key) {
    const now = this._now();
    const { windowMs, maxRequests } = this;

    // ── In-process bucket ───────────────────────────────────────────────────
    let entry = this._store.get(key);
    if (!entry || now - entry.windowStart >= windowMs) {
      // Window expired (or first request) — reset
      entry = { count: 0, windowStart: now };
    }
    entry.count += 1;
    this._store.set(key, entry);

    const memCount = entry.count;
    const memResetMs = Math.max(0, windowMs - (now - entry.windowStart));

    // Fast path: in-process says blocked — no DB call needed
    if (!this.dbBackedFn) {
      const remaining = Math.max(0, maxRequests - memCount);
      return {
        allowed: memCount <= maxRequests,
        remaining,
        resetMs: memResetMs,
        source: "memory",
      };
    }

    // ── DB-backed path (cross-instance) ─────────────────────────────────────
    let dbCount = 0;
    let dbTtl = windowMs;
    try {
      const dbResult = await this.dbBackedFn(key, windowMs);
      dbCount = (dbResult && typeof dbResult.count === "number") ? dbResult.count : 0;
      dbTtl = (dbResult && typeof dbResult.ttl === "number") ? dbResult.ttl : windowMs;
    } catch (err) {
      // DB unavailable — fall back to in-process only rather than blocking all
      // traffic (fail open), and say so: the caller's hook and the result's
      // `degraded` flag both carry it, so this is never a silent downgrade.
      const dbError = err && err.message ? String(err.message) : String(err);
      if (this.onDbError) {
        try { this.onDbError(err); } catch { /* a logging hook must not break the limit */ }
      }
      if (this.failMode === "closed" && !(err && err.notConfigured)) {
        return {
          allowed: false,
          remaining: 0,
          resetMs: Math.min(windowMs, FAIL_CLOSED_RETRY_MS),
          source: "memory",
          degraded: true,
          failedClosed: true,
          dbError,
        };
      }
      const remaining = Math.max(0, maxRequests - memCount);
      return {
        allowed: memCount <= maxRequests,
        remaining,
        resetMs: memResetMs,
        source: "memory",
        degraded: true,
        dbError,
      };
    }

    // Merge: the higher of the two counts wins
    const mergedCount = Math.max(memCount, dbCount);
    const mergedResetMs = dbCount > memCount ? dbTtl : memResetMs;
    const remaining = Math.max(0, maxRequests - mergedCount);

    return {
      allowed: mergedCount <= maxRequests,
      remaining,
      resetMs: mergedResetMs,
      source: "merged",
    };
  }

  /**
   * Remove entries whose window has fully elapsed to prevent Map growth.
   */
  _prune() {
    const now = this._now();
    for (const [key, entry] of this._store.entries()) {
      if (now - entry.windowStart >= this.windowMs) {
        this._store.delete(key);
      }
    }
  }

  /**
   * Stop the background prune timer (useful in tests / teardown).
   */
  destroy() {
    if (this._pruneTimer) clearInterval(this._pruneTimer);
  }
}

// ─── 1b. createFixedWindowCounter ────────────────────────────────────────────

/**
 * A `dbBackedFn` that counts across instances: one parameterised upsert per
 * request into a small shared table, a fixed window, nothing held in memory.
 *
 *   rate_limit_windows(
 *     bucket     TEXT    -- "<namespace>:<client key>"
 *     expires_ms BIGINT  -- end of the window this row counts (epoch ms)
 *     hits       INTEGER -- requests seen in it, across every instance
 *     PRIMARY KEY (bucket, expires_ms)
 *   )
 *
 * The count returned INCLUDES the request in flight (the upsert increments
 * then reads back), which is what RateLimiter.check() compares to
 * `maxRequests`. Fixed windows allow up to 2x the limit across a boundary;
 * that is the price of one statement and no read-modify-write race.
 *
 * A store failure THROWS (never returns a made-up count): the limiter turns
 * that into its documented fail-open-to-memory path with `degraded: true`.
 *
 * Expired rows are removed by the first request a client makes in a new
 * window (`hits === 1`), so the table stays bounded to roughly the live
 * window, with no separate cron.
 *
 * The table and its index are owned by website/migrations/schema (ADR-003);
 * this function runs NO DDL. `assertSchema` (the website passes
 * migrate/require-schema's, see website/app/lib/db-rate-limit.js) is awaited
 * after `getSql()` and before the first statement; a database behind the
 * baseline makes it throw `schema_not_checked`, which the limiter treats like
 * any failing store: fail-open limiters degrade to the in-process count
 * (`degraded: true`), fail-closed ones deny with 503. It is injected, not
 * required here, because this file ships in the npm package (lib/) where
 * website/ does not exist; with no `assertSchema` the first statement fails
 * on a missing table and takes the same path.
 *
 * @param {object} opts
 * @param {() => Function} opts.getSql  Returns the Neon tagged-template `sql`;
 *   throws when persistence is unavailable (e.g. no DATABASE_URL).
 * @param {string} opts.namespace       Keeps routes' counters apart.
 * @param {Function} [opts.now]         Clock override for tests.
 * @param {() => Promise<void>} [opts.assertSchema] Resolves when the schema is current,
 *   throws (code `schema_not_checked`) otherwise.
 * @returns {(key: string, windowMs: number) => Promise<{ count: number, ttl: number }>}
 */
function createFixedWindowCounter({ getSql, namespace, now, assertSchema } = {}) {
  if (typeof getSql !== "function") throw new Error("getSql must be a function");
  if (!namespace || typeof namespace !== "string") throw new Error("namespace must be a non-empty string");
  const clock = now || (() => Date.now());

  return async function fixedWindowCount(key, windowMs) {
    const sql = getSql();
    if (typeof sql !== "function") throw new Error("persistence unavailable");
    if (typeof assertSchema === "function") await assertSchema();
    const t = clock();
    const expiresMs = (Math.floor(t / windowMs) + 1) * windowMs;
    const bucket = `${namespace}:${key}`;
    const rows = await sql`INSERT INTO rate_limit_windows (bucket, expires_ms, hits)
      VALUES (${bucket}, ${expiresMs}, 1)
      ON CONFLICT (bucket, expires_ms) DO UPDATE SET hits = rate_limit_windows.hits + 1
      RETURNING hits::int AS hits`;
    const hits = rows && rows[0] ? Number(rows[0].hits) : NaN;
    if (!Number.isFinite(hits) || hits < 1) throw new Error("rate-limit store returned no count");
    if (hits === 1) {
      await sql`DELETE FROM rate_limit_windows WHERE expires_ms < ${t}`;
    }
    return { count: hits, ttl: Math.max(0, expiresMs - t) };
  };
}

// ─── 2. rateLimitResponse ────────────────────────────────────────────────────

/**
 * Build the standard 429 response payload from a RateLimiter.check() result.
 *
 * @param {{ remaining: number, resetMs: number }} result  check() return value
 * @param {number} maxRequests  The limiter's maxRequests for the Limit header
 * @returns {{ status: number, body: object, headers: object }}
 */
function rateLimitResponse(result, maxRequests) {
  if (result.failedClosed) return storeUnavailableResponse(result);
  const retryAfterSecs = Math.ceil(result.resetMs / 1000);
  const resetEpoch = Math.floor((Date.now() + result.resetMs) / 1000);

  return {
    status: 429,
    body: {
      error: "Too many requests",
      retryAfter: retryAfterSecs,
    },
    headers: {
      "Retry-After": String(retryAfterSecs),
      "X-RateLimit-Limit": String(maxRequests),
      "X-RateLimit-Remaining": String(result.remaining),
      "X-RateLimit-Reset": String(resetEpoch),
    },
  };
}

/**
 * The 503 a fail-closed limiter answers when its store cannot count. Not a 429:
 * the client is not over any limit, and a client library that backs off on 429
 * should not read an outage as "you sent too many".
 *
 * @param {{ resetMs: number }} result
 * @returns {{ status: number, body: object, headers: object }}
 */
function storeUnavailableResponse(result) {
  const retryAfterSecs = Math.max(1, Math.ceil(result.resetMs / 1000));
  return {
    status: 503,
    body: {
      error: "Rate limiting is temporarily unavailable. Try again in a few seconds.",
      retryAfter: retryAfterSecs,
    },
    headers: { "Retry-After": String(retryAfterSecs) },
  };
}

// ─── 3. createLimiter ────────────────────────────────────────────────────────

/**
 * Convenience factory: creates a RateLimiter and returns it alongside a
 * `guard(req)` function shaped for Next.js route handlers.
 *
 * Usage in a route:
 *   const { guard } = createLimiter({ windowMs: 60_000, maxRequests: 10 });
 *   // inside POST(req):
 *   const limit = await guard(req);
 *   if (!limit.allowed) {
 *     return NextResponse.json(limit.body, { status: 429, headers: limit.headers });
 *   }
 *
 * @param {object} opts  Same as RateLimiter constructor (windowMs, maxRequests, dbBackedFn, onDbError, failMode, now)
 * @returns {{ limiter: RateLimiter, guard: (req: object) => Promise<{ allowed: boolean, body?: object, headers?: object }> }}
 */
function createLimiter(opts) {
  const limiter = new RateLimiter(opts);
  const maxRequests = opts.maxRequests;

  async function guard(req) {
    const ip = clientKey(req);
    const result = await limiter.check(ip);
    if (result.allowed) {
      return { allowed: true, remaining: result.remaining, resetMs: result.resetMs };
    }
    const resp = rateLimitResponse(result, maxRequests);
    return { allowed: false, body: resp.body, headers: resp.headers, status: resp.status };
  }

  return { limiter, guard };
}

// ─── 4. PRESETS ──────────────────────────────────────────────────────────────

/**
 * Pre-configured rate-limit settings for each hot route.
 *
 * These are configuration objects, not live limiter instances. Each route
 * creates its own singleton limiter from these presets (module-level const)
 * so the state persists across requests within the same Vercel function
 * instance.
 *
 * Tuning rationale:
 *   checkout  — 5/min: each checkout creates a Stripe PaymentIntent (cost).
 *               An HN visitor refreshing 6 times in a minute is the outlier;
 *               a real customer never needs more than 1-2.
 *   scanRun   — 3/min: each scan runs up to 90 modules and makes multiple
 *               Gluecron / GitHub API calls. 3 is generous for legitimate use.
 *   scanFix   — 3/min: each fix call to Anthropic costs real $. 3/min/IP is
 *               already more than any human could usefully consume.
 *   publicApi — 30/min: covers authenticated v1 API consumers; the API-key
 *               layer adds per-key hourly limits on top.
 */
const PRESETS = {
  checkout: { windowMs: 60_000, maxRequests: 5 },
  scanRun: { windowMs: 60_000, maxRequests: 3 },
  scanFix: { windowMs: 60_000, maxRequests: 3 },
  publicApi: { windowMs: 60_000, maxRequests: 30 },
  // chat: 10 messages per minute per IP. Enough for a real conversation,
  // tight enough to bound Anthropic spend if abused.
  chat: { windowMs: 60_000, maxRequests: 10 },
  // dashboard: 20/min — read-only email-keyed scan history lookup. Generous
  // for a real customer checking their results but blocks enumeration at scale.
  dashboard: { windowMs: 60_000, maxRequests: 20 },
  // dismiss: 20/min — customer feedback. A real reviewer dismissing findings
  // one-by-one on a large scan rarely exceeds 20/min. Keeps feedback-poisoning
  // bots out while leaving headroom for legitimate bulk-dismiss UX.
  dismiss: { windowMs: 60_000, maxRequests: 20 },
  // telemetry: 20/min — anonymized scan-findings ingest. A CLI/MCP machine
  // POSTs at most one batch (up to 200 records) per scan, so the request rate
  // tracks the scan rate — never bursty. 20/min is generous headroom while
  // still blocking a flood, and keeps publicApi the most permissive preset.
  telemetry: { windowMs: 60_000, maxRequests: 20 },
  // notify: 5/min — "email me when it launches" signups. A human signs up
  // once; 5/min per IP allows typo-retries while blocking list-stuffing bots.
  notify: { windowMs: 60_000, maxRequests: 5 },
  // webScan: 3/min — /api/web/scan and /api/wp/scan are free, unauthenticated,
  // no-signup URL scanners that each spin up a full CLI-engine workspace and
  // dispatch a headless-browser job — at least as expensive as scanRun, but
  // previously had no rate limit at all. Same shape as scanRun.
  webScan: { windowMs: 60_000, maxRequests: 3 },
  // freeSuite: 1 per 10 s — the free, unauthenticated free-suite surfaces
  // (/api/playground/scan, its /stream sibling, /api/scan/preview). Each run
  // makes a temp workspace, writes up to 60 files, spawns git six times and
  // runs the engine for up to 50 s. The preview carried this limit as a
  // private Map; /playground moved onto the engine on 2026-10-15 with no
  // limit at all (onboarding PR 12 review). One definition, every route.
  freeSuite: { windowMs: 10_000, maxRequests: 1 },
  // feedback: 10/min — the one-question prompt under a scan result and the
  // per-finding "Wrong?" link. A reviewer flagging findings one by one on a
  // noisy scan stays under it; a bot cannot flood feedback_events or the
  // GitHub issues the escalation opens. The route layers the Postgres count
  // of this IP's rows on top via dbBackedFn (feedback-store.countRecentByIp),
  // so the limit holds across instances, not only inside one warm process.
  feedback: { windowMs: 60_000, maxRequests: 10 },
  // billingPortal: 3/min — each request can trigger an outbound email and a
  // Stripe API call. A real customer needs exactly one; 3 allows typo retries
  // while blocking email-bombing someone else's inbox via our sender.
  billingPortal: { windowMs: 60_000, maxRequests: 3 },
};

// ─── Exports ─────────────────────────────────────────────────────────────────

module.exports = {
  RateLimiter,
  createFixedWindowCounter,
  rateLimitResponse,
  storeUnavailableResponse,
  createLimiter,
  PRESETS,
};

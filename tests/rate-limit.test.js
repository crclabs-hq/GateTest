"use strict";

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");

const {
  RateLimiter,
  rateLimitResponse,
  createLimiter,
  PRESETS,
} = require("../lib/rate-limit");

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Build a fake clock that starts at `base` and can be advanced by calling t.advance(ms). */
function fakeClock(base = 1_000_000) {
  let now = base;
  return {
    fn: () => now,
    advance: (ms) => { now += ms; },
    set: (abs) => { now = abs; },
  };
}

/** Build a minimal request-like object with the given headers. */
function makeReq(headers = {}) {
  return {
    headers: {
      get(name) {
        return headers[name.toLowerCase()] || null;
      },
    },
  };
}

// ─── RateLimiter — basic bucket behaviour ────────────────────────────────────

describe("RateLimiter — basic bucket behaviour", () => {
  test("first maxRequests calls are all allowed", async () => {
    const clock = fakeClock();
    const limiter = new RateLimiter({ windowMs: 1000, maxRequests: 3, now: clock.fn });

    const r1 = await limiter.check("a");
    const r2 = await limiter.check("a");
    const r3 = await limiter.check("a");

    assert.equal(r1.allowed, true, "1st call allowed");
    assert.equal(r2.allowed, true, "2nd call allowed");
    assert.equal(r3.allowed, true, "3rd call allowed");
  });

  test("the (maxRequests+1)th call within the window is blocked", async () => {
    const clock = fakeClock();
    const limiter = new RateLimiter({ windowMs: 1000, maxRequests: 3, now: clock.fn });

    await limiter.check("a");
    await limiter.check("a");
    await limiter.check("a");
    const r4 = await limiter.check("a"); // 4th → blocked

    assert.equal(r4.allowed, false, "4th call blocked");
    assert.equal(r4.remaining, 0, "remaining is 0 when blocked");
  });

  test("window reset allows requests again after windowMs elapses", async () => {
    const clock = fakeClock();
    const limiter = new RateLimiter({ windowMs: 1000, maxRequests: 3, now: clock.fn });

    await limiter.check("a");
    await limiter.check("a");
    await limiter.check("a");
    const blocked = await limiter.check("a");
    assert.equal(blocked.allowed, false, "blocked before reset");

    // Advance past the window boundary
    clock.advance(1001);

    const afterReset = await limiter.check("a");
    assert.equal(afterReset.allowed, true, "allowed after window reset");
  });

  test("different keys do not interfere with each other", async () => {
    const clock = fakeClock();
    const limiter = new RateLimiter({ windowMs: 1000, maxRequests: 2, now: clock.fn });

    // Exhaust key "x"
    await limiter.check("x");
    await limiter.check("x");
    const xBlocked = await limiter.check("x");
    assert.equal(xBlocked.allowed, false, "x is blocked");

    // Key "y" is completely unaffected
    const y1 = await limiter.check("y");
    assert.equal(y1.allowed, true, "y is still allowed");
  });

  test("remaining decrements correctly", async () => {
    const clock = fakeClock();
    const limiter = new RateLimiter({ windowMs: 1000, maxRequests: 5, now: clock.fn });

    const r1 = await limiter.check("b");
    assert.equal(r1.remaining, 4, "remaining after 1st call");

    const r2 = await limiter.check("b");
    assert.equal(r2.remaining, 3, "remaining after 2nd call");

    const r3 = await limiter.check("b");
    assert.equal(r3.remaining, 2, "remaining after 3rd call");
  });

  test("resetMs is positive while blocked, approximately 0 at reset boundary", async () => {
    const clock = fakeClock();
    const limiter = new RateLimiter({ windowMs: 1000, maxRequests: 1, now: clock.fn });

    const r1 = await limiter.check("c");
    assert.equal(r1.allowed, true);

    const r2 = await limiter.check("c"); // blocked
    assert.equal(r2.allowed, false);
    assert.ok(r2.resetMs > 0, "resetMs > 0 while blocked");

    // Advance to just before the window end
    clock.advance(999);
    const r3 = await limiter.check("c"); // still blocked, still in same window
    assert.equal(r3.allowed, false);
    assert.ok(r3.resetMs <= 2, "resetMs is tiny right before window expires");
  });
});

// The client-IP extraction this file used to test moved to lib/client-ip.js
// (tests/client-ip.test.js) on 2026-10-25: it trusted the first
// X-Forwarded-For entry, which the client writes.

// ─── rateLimitResponse ───────────────────────────────────────────────────────

describe("rateLimitResponse", () => {
  test("returns the correct HTTP 429 shape", () => {
    const result = { remaining: 0, resetMs: 45_000 };
    const resp = rateLimitResponse(result, 10);

    assert.equal(resp.status, 429);
    assert.equal(resp.body.error, "Too many requests");
    assert.equal(resp.body.retryAfter, 45); // ceil(45000 / 1000)

    assert.equal(resp.headers["Retry-After"], "45");
    assert.equal(resp.headers["X-RateLimit-Limit"], "10");
    assert.equal(resp.headers["X-RateLimit-Remaining"], "0");

    // X-RateLimit-Reset must be a Unix epoch (10 digits)
    const reset = Number(resp.headers["X-RateLimit-Reset"]);
    assert.ok(reset > 1_000_000_000, "reset is a Unix epoch");
    assert.ok(reset < 10_000_000_000, "reset is a reasonable Unix epoch");
  });

  test("retryAfter rounds UP via Math.ceil", () => {
    const result = { remaining: 0, resetMs: 1 }; // 1ms → 1s (ceil)
    const resp = rateLimitResponse(result, 5);
    assert.equal(resp.body.retryAfter, 1);
    assert.equal(resp.headers["Retry-After"], "1");
  });
});

// ─── createLimiter ───────────────────────────────────────────────────────────

describe("createLimiter", () => {
  test("guard returns allowed:true with correct shape when under limit", async () => {
    const clock = fakeClock();
    const { guard } = createLimiter({ windowMs: 60_000, maxRequests: 5, now: clock.fn });
    const req = makeReq({ "x-forwarded-for": "1.2.3.4" });

    const result = await guard(req);
    assert.equal(result.allowed, true);
    assert.equal(typeof result.remaining, "number");
    assert.ok(result.remaining >= 0);
  });

  test("guard returns allowed:false with body+headers when limit exceeded", async () => {
    const clock = fakeClock();
    const { guard } = createLimiter({ windowMs: 60_000, maxRequests: 2, now: clock.fn });
    const req = makeReq({ "x-forwarded-for": "1.2.3.4" });

    await guard(req);
    await guard(req);
    const blocked = await guard(req); // 3rd → blocked

    assert.equal(blocked.allowed, false);
    assert.equal(blocked.status, 429);
    assert.ok(blocked.body && blocked.body.error === "Too many requests");
    assert.ok(blocked.headers && blocked.headers["Retry-After"]);
    assert.ok(blocked.headers["X-RateLimit-Limit"] === "2");
  });

  // 2026-10-25: the guard keyed on the FIRST X-Forwarded-For entry, which the
  // client writes, so a new spoofed value per request was a new bucket. The
  // key is now lib/client-ip.js clientIp(): the entry our one proxy appended.
  test("CONTROL PAIR — a spoofed leftmost X-Forwarded-For does not mint a new bucket; another real client still has its own", async () => {
    const clock = fakeClock();
    const { guard } = createLimiter({ windowMs: 60_000, maxRequests: 2, now: clock.fn });
    const viaProxy = (spoof, peer) => makeReq({ "x-forwarded-for": spoof ? `${spoof}, ${peer}` : peer });

    assert.equal((await guard(viaProxy("1.1.1.1", "203.0.113.7"))).allowed, true);
    assert.equal((await guard(viaProxy("2.2.2.2", "203.0.113.7"))).allowed, true);
    const third = await guard(viaProxy("3.3.3.3", "203.0.113.7"));
    assert.equal(third.allowed, false, "rotating the spoofed entry must not reset the limit");
    assert.equal(third.status, 429);

    const other = await guard(viaProxy("203.0.113.7", "198.51.100.9"));
    assert.equal(other.allowed, true, "naming the limited client must not charge another client's request to it");
  });

  // Review N2: one IPv6 subscriber holds a whole /64; keying on the /128 let
  // a single client rotate into a fresh bucket per request.
  test("CONTROL PAIR — rotating IPv6 addresses inside one /64 shares a bucket; another /64 does not", async () => {
    const clock = fakeClock();
    const { guard } = createLimiter({ windowMs: 60_000, maxRequests: 2, now: clock.fn });
    const from = (addr) => makeReq({ "x-forwarded-for": addr });

    assert.equal((await guard(from("2001:db8:5:5::1"))).allowed, true);
    assert.equal((await guard(from("2001:db8:5:5::2"))).allowed, true);
    assert.equal((await guard(from("2001:db8:5:5:ffff::3"))).allowed, false, "a third address in the same /64 is the same client");
    assert.equal((await guard(from("2001:db8:5:6::1"))).allowed, true, "control: the next /64 is a different client");
  });
});

// ─── PRESETS sanity ──────────────────────────────────────────────────────────

describe("PRESETS", () => {
  test("all five presets exist with valid positive fields", () => {
    const required = ["checkout", "scanRun", "scanFix", "publicApi", "webScan"];
    for (const key of required) {
      assert.ok(PRESETS[key], `${key} preset missing`);
      assert.ok(PRESETS[key].windowMs > 0, `${key}.windowMs must be positive`);
      assert.ok(PRESETS[key].maxRequests > 0, `${key}.maxRequests must be positive`);
    }
  });

  test("scanRun and scanFix are the most restrictive (protect Anthropic budget)", () => {
    // scanRun and scanFix are the costliest routes (Anthropic + GitHub API calls).
    // Both are capped at 3/min — lower than checkout (5/min) or publicApi (30/min).
    assert.ok(
      PRESETS.scanRun.maxRequests <= PRESETS.checkout.maxRequests,
      "scanRun should be <= checkout"
    );
    assert.ok(
      PRESETS.scanFix.maxRequests <= PRESETS.checkout.maxRequests,
      "scanFix should be <= checkout"
    );
  });

  test("webScan is as restrictive as scanRun (free, unauthenticated, at least as expensive per request — was completely unrated before 2026-07-20)", () => {
    assert.equal(
      PRESETS.webScan.maxRequests,
      PRESETS.scanRun.maxRequests,
      "webScan (/api/web/scan, /api/wp/scan) spins up a full CLI-engine workspace + headless-browser dispatch, same cost class as scanRun"
    );
  });

  test("publicApi is the most permissive", () => {
    const all = Object.values(PRESETS).map((p) => p.maxRequests);
    assert.equal(
      Math.max(...all),
      PRESETS.publicApi.maxRequests,
      "publicApi should have the highest maxRequests"
    );
  });
});

// ─── Cross-instance counting (createFixedWindowCounter) ──────────────────────

const { createFixedWindowCounter } = require("../lib/rate-limit");

/** One fake shared database: the upsert, the DDL and the prune, keyed like the real table. */
function fakeSharedDb() {
  const rows = new Map(); // "bucket|expires_ms" -> hits
  const calls = { ddl: 0, upsert: 0, prune: 0 };
  const sql = async (strings, ...values) => {
    const text = strings.join("?");
    if (/^\s*CREATE /i.test(text)) { calls.ddl += 1; return []; }
    if (/^\s*INSERT INTO rate_limit_windows/i.test(text)) {
      calls.upsert += 1;
      const k = `${values[0]}|${values[1]}`;
      rows.set(k, (rows.get(k) || 0) + 1);
      return [{ hits: rows.get(k) }];
    }
    if (/^\s*DELETE FROM rate_limit_windows/i.test(text)) {
      calls.prune += 1;
      for (const k of [...rows.keys()]) if (Number(k.split("|")[1]) < values[0]) rows.delete(k);
      return [];
    }
    throw new Error(`unexpected sql: ${text}`);
  };
  return { sql, rows, calls };
}

/** A limiter as one process would build it: its own memory Map, the shared db. */
function instance(db, clock, extra = {}) {
  return new RateLimiter({
    windowMs: 60_000,
    maxRequests: 10,
    now: clock.fn,
    dbBackedFn: createFixedWindowCounter({ getSql: () => db.sql, namespace: "t", now: clock.fn }),
    ...extra,
  });
}

describe("createFixedWindowCounter: the limit holds across instances", () => {
  test("two instances sharing one database, 6 requests each, together exceed 10 and are refused", async () => {
    const clock = fakeClock(1_000_000);
    const db = fakeSharedDb();
    const a = instance(db, clock);
    const b = instance(db, clock);
    const verdicts = [];
    for (let i = 0; i < 6; i++) {
      verdicts.push((await a.check("203.0.113.9")).allowed);
      verdicts.push((await b.check("203.0.113.9")).allowed);
    }
    assert.equal(verdicts.filter(Boolean).length, 10, "exactly the limit is admitted across both");
    assert.equal(verdicts.filter((v) => !v).length, 2, "the 11th and 12th are refused, though neither instance alone passed 6");
    assert.equal((await a.check("203.0.113.9")).source, "merged");
  });

  test("control: the same two instances WITHOUT the shared store admit 12 (the defect this closes)", async () => {
    const clock = fakeClock(1_000_000);
    const a = new RateLimiter({ windowMs: 60_000, maxRequests: 10, now: clock.fn });
    const b = new RateLimiter({ windowMs: 60_000, maxRequests: 10, now: clock.fn });
    let allowed = 0;
    for (let i = 0; i < 6; i++) {
      if ((await a.check("203.0.113.9")).allowed) allowed += 1;
      if ((await b.check("203.0.113.9")).allowed) allowed += 1;
    }
    assert.equal(allowed, 12);
  });

  test("control: a single process under the limit passes, and another client has its own bucket", async () => {
    const clock = fakeClock(1_000_000);
    const db = fakeSharedDb();
    const a = instance(db, clock);
    for (let i = 0; i < 10; i++) assert.equal((await a.check("203.0.113.9")).allowed, true, `request ${i + 1}`);
    assert.equal((await a.check("203.0.113.9")).allowed, false, "the 11th is refused");
    assert.equal((await a.check("203.0.113.10")).allowed, true, "another client is unaffected");
  });

  test("a new window starts a new count and prunes the expired rows", async () => {
    const clock = fakeClock(1_000_000);
    const db = fakeSharedDb();
    const a = instance(db, clock);
    for (let i = 0; i < 11; i++) await a.check("203.0.113.9");
    assert.equal((await a.check("203.0.113.9")).allowed, false);
    clock.advance(60_000);
    assert.equal((await a.check("203.0.113.9")).allowed, true, "fresh window");
    assert.equal([...db.rows.keys()].length, 1, "the expired window's row was removed");
  });

  test("the counter runs NO DDL (the migration runner owns the table); a schema that is not current throws and runs zero statements", async () => {
    const clock = fakeClock(1_000_000);
    const db = fakeSharedDb();
    const a = instance(db, clock);
    for (let i = 0; i < 4; i++) await a.check("k");
    assert.equal(db.calls.ddl, 0, "no CREATE TABLE / CREATE INDEX from the counter");
    let current = false;
    const asked = [];
    const gated = createFixedWindowCounter({
      getSql: () => db.sql,
      namespace: "t2",
      now: clock.fn,
      assertSchema: async () => { asked.push(1); if (!current) throw Object.assign(new Error("schema not checked: schema at 0, needs 1"), { code: "schema_not_checked" }); },
    });
    const upsertsBefore = db.calls.upsert;
    await assert.rejects(() => gated("k", 60_000), /schema not checked/);
    assert.equal(db.calls.upsert, upsertsBefore, "a schema that is behind: zero statements against rate_limit_windows");
    current = true;
    assert.equal((await gated("k", 60_000)).count, 1, "CONTROL: once the schema is current the next call counts");
    assert.equal(asked.length, 2, "the schema is asked before every count, never skipped");
  });
});

describe("createFixedWindowCounter: a store failure is documented and never silent", () => {
  test("a throwing store fails OPEN to the per-instance count, flags the result degraded, and calls the hook", async () => {
    const clock = fakeClock(1_000_000);
    const seen = [];
    const down = new RateLimiter({
      windowMs: 60_000,
      maxRequests: 3,
      now: clock.fn,
      dbBackedFn: createFixedWindowCounter({ getSql: () => { throw new Error("persistence unavailable"); }, namespace: "t" }),
      onDbError: (err) => seen.push(err.message),
    });
    const first = await down.check("k");
    assert.equal(first.allowed, true, "fail open: a dead store does not block visitors");
    assert.equal(first.degraded, true);
    assert.equal(first.dbError, "persistence unavailable");
    assert.deepEqual(seen, ["persistence unavailable"], "the failure reached the caller's hook");
    await down.check("k");
    await down.check("k");
    assert.equal((await down.check("k")).allowed, false, "the per-instance limit still applies while degraded");
  });

  test("a store that returns no count is an error, not a zero", async () => {
    const empty = createFixedWindowCounter({ getSql: () => async () => [], namespace: "t" });
    await assert.rejects(() => empty("k", 60_000), /no count/);
  });

  test("control: a healthy store is not degraded, and a throwing hook cannot break the limit", async () => {
    const clock = fakeClock(1_000_000);
    const db = fakeSharedDb();
    const ok = await instance(db, clock).check("k");
    assert.equal(ok.degraded, undefined);
    const hooked = instance(db, clock, {
      dbBackedFn: async () => { throw new Error("x"); },
      onDbError: () => { throw new Error("logger broke"); },
    });
    assert.equal((await hooked.check("k2")).allowed, true);
  });

  test("createFixedWindowCounter rejects bad configuration", () => {
    assert.throws(() => createFixedWindowCounter({ namespace: "t" }), /getSql/);
    assert.throws(() => createFixedWindowCounter({ getSql: () => null }), /namespace/);
  });
});

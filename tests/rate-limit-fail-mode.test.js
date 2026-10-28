"use strict";

// failMode: what a FAILING counter store means (GT-D.1 follow-up, 2026-10-27).
// "open" (the default) admits on the per-instance count and says `degraded`;
// "closed" is for routes where an unmetered request spends our paid-API key or
// sends mail: a store failure denies with 503. Every claim has its control.

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");

const {
  RateLimiter,
  createLimiter,
  createFixedWindowCounter,
  storeUnavailableResponse,
} = require("../lib/rate-limit");

function fakeClock(base = 1_000_000) {
  const now = base;
  return { fn: () => now };
}

function makeReq(headers = {}) {
  return { headers: { get: (name) => headers[name.toLowerCase()] || null } };
}

/** One fake shared database that understands the counter's upsert. */
function fakeSharedDb() {
  const rows = new Map();
  return async (strings, ...values) => {
    const text = strings.join("?");
    if (/^\s*INSERT INTO rate_limit_windows/i.test(text)) {
      const k = `${values[0]}|${values[1]}`;
      rows.set(k, (rows.get(k) || 0) + 1);
      return [{ hits: rows.get(k) }];
    }
    return [];
  };
}

const down = () => { throw new Error("connection reset"); };

describe("failMode: open is the default, closed denies on a store failure", () => {
  test("CONTROL: failMode open (and the default) admits under the per-instance limit and flags degraded", async () => {
    for (const extra of [{}, { failMode: "open" }]) {
      const rl = new RateLimiter({ windowMs: 60_000, maxRequests: 2, now: fakeClock().fn, dbBackedFn: down, ...extra });
      const r = await rl.check("k");
      assert.equal(r.allowed, true);
      assert.equal(r.degraded, true);
      assert.equal(r.failedClosed, undefined);
    }
  });

  test("failMode closed denies the very first request when the store throws, says so, and calls the hook", async () => {
    const seen = [];
    const rl = new RateLimiter({
      windowMs: 60_000, maxRequests: 100, now: fakeClock().fn, dbBackedFn: down, failMode: "closed",
      onDbError: (e) => seen.push(e.message),
    });
    const r = await rl.check("k");
    assert.equal(r.allowed, false);
    assert.equal(r.degraded, true);
    assert.equal(r.failedClosed, true);
    assert.equal(r.dbError, "connection reset");
    assert.deepEqual(seen, ["connection reset"]);
    assert.ok(r.resetMs > 0 && r.resetMs <= 5_000, "the retry hint is short and capped");
  });

  test("CONTROL: failMode closed over a HEALTHY store counts like open; over the limit is a refusal that is not an outage", async () => {
    const clock = fakeClock();
    const sql = fakeSharedDb();
    const rl = new RateLimiter({
      windowMs: 60_000, maxRequests: 2, now: clock.fn, failMode: "closed",
      dbBackedFn: createFixedWindowCounter({ getSql: () => sql, namespace: "t", now: clock.fn }),
    });
    assert.equal((await rl.check("k")).allowed, true);
    assert.equal((await rl.check("k")).allowed, true);
    const third = await rl.check("k");
    assert.equal(third.allowed, false);
    assert.equal(third.failedClosed, undefined);
    assert.equal(third.degraded, undefined);
  });

  test("a store that is not configured (no database exists) falls back per instance even when closed, and says degraded", async () => {
    const noDb = () => { const e = new Error("persistence unavailable"); e.notConfigured = true; throw e; };
    const rl = new RateLimiter({ windowMs: 60_000, maxRequests: 1, now: fakeClock().fn, dbBackedFn: noDb, failMode: "closed" });
    const first = await rl.check("k");
    assert.equal(first.allowed, true);
    assert.equal(first.degraded, true);
    assert.equal((await rl.check("k")).allowed, false, "the per-instance limit still applies");
  });

  test("the guard answers 503 with Retry-After for a fail-closed denial, 429 for a real limit", async () => {
    const closed = createLimiter({ windowMs: 60_000, maxRequests: 5, dbBackedFn: down, failMode: "closed" });
    const denied = await closed.guard(makeReq({ "x-forwarded-for": "9.9.9.9" }));
    assert.equal(denied.allowed, false);
    assert.equal(denied.status, 503);
    assert.match(denied.body.error, /temporarily unavailable/);
    assert.equal(denied.headers["Retry-After"], String(denied.body.retryAfter));

    const open = createLimiter({ windowMs: 60_000, maxRequests: 1, dbBackedFn: down });
    await open.guard(makeReq({ "x-forwarded-for": "9.9.9.9" }));
    const over = await open.guard(makeReq({ "x-forwarded-for": "9.9.9.9" }));
    assert.equal(over.status, 429);
    assert.equal(storeUnavailableResponse({ resetMs: 100 }).status, 503);
  });

  test("configuration: closed without a store is refused; an unknown mode is refused", () => {
    assert.throws(() => new RateLimiter({ windowMs: 1000, maxRequests: 1, failMode: "closed" }), /needs a dbBackedFn/);
    assert.throws(() => new RateLimiter({ windowMs: 1000, maxRequests: 1, dbBackedFn: down, failMode: "shut" }), /failMode/);
  });
});

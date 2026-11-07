"use strict";

// GT-F.85 — /api/status says when the rate limiters are degraded.
//
// The DB-backed limiters (website/app/lib/db-rate-limit.js, PR 7306) count in
// Postgres only when DATABASE_URL is set. With it empty every limiter counts in
// its own process: N instances admit N times the limit and a restart resets it.
// The limiter result carries `degraded: true`, but /api/status said nothing, so
// an operator reading a green "ready" could not see the limits had gone
// per-instance. The route now carries `rate_limiter: { state, degraded, note }`
// with three states, from one definition (`limiterPosture`) that the limiter
// module owns:
//   per_instance  DATABASE_URL empty        -> degraded: true
//   shared        DATABASE_URL set, store answered -> degraded: false
//   not_checked   DATABASE_URL set, store silent   -> degraded: false, not claimed
//
// Control pair: the empty case and the set case sit side by side, each asserted
// against the REAL limiter's own behaviour (no stub), so the field cannot say
// "shared" while the limiter is counting per instance.

const { test, describe, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const { dbLimiter, limiterPosture } = require("../website/app/lib/db-rate-limit.js");
const ledger = require("./helpers/schema-ledger");

beforeEach(() => ledger.at(1));
afterEach(() => ledger.reset());

const route = fs.readFileSync(path.join(ROOT, "website/app/api/status/route.ts"), "utf8");
const REAL_URL = "postgresql://gt_user:s3cr3t-pw@db.internal.example:5432/gatetest";

describe("GT-F.85: limiterPosture is three-state and honest", () => {
  test("DATABASE_URL empty: per_instance, degraded, and it says so", () => {
    for (const env of [{}, { DATABASE_URL: "" }, { DATABASE_URL: "   " }]) {
      const p = limiterPosture({ env, storeReachable: false });
      assert.equal(p.state, "per_instance");
      assert.equal(p.degraded, true);
      assert.match(p.note, /per instance/);
    }
  });

  test("CONTROL: DATABASE_URL set and the store answered: shared, not degraded", () => {
    const p = limiterPosture({ env: { DATABASE_URL: REAL_URL }, storeReachable: true });
    assert.equal(p.state, "shared");
    assert.equal(p.degraded, false);
    assert.doesNotMatch(p.note, /per instance/);
  });

  test("DATABASE_URL set but the store did not answer: not_checked, never shared", () => {
    for (const storeReachable of [false, null, undefined]) {
      const p = limiterPosture({ env: { DATABASE_URL: REAL_URL }, storeReachable });
      assert.equal(p.state, "not_checked");
      assert.equal(p.degraded, false);
      assert.match(p.note, /^not checked/);
    }
  });

  test("an empty DATABASE_URL is per_instance even when a caller claims the store is reachable", () => {
    assert.equal(limiterPosture({ env: {}, storeReachable: true }).state, "per_instance");
  });

  test("no secret, host or credential ever appears in the field", () => {
    for (const storeReachable of [true, false, null]) {
      const out = JSON.stringify(limiterPosture({ env: { DATABASE_URL: REAL_URL }, storeReachable }));
      for (const leak of ["gt_user", "s3cr3t-pw", "db.internal.example", "postgresql", "DATABASE_URL"]) {
        assert.ok(!out.includes(leak), `leaked ${leak}: ${out}`);
      }
    }
  });
});

describe("GT-F.85: the field agrees with what the real limiter does", () => {
  test("DATABASE_URL empty: the limiter reports degraded and so does the posture", async () => {
    const saved = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    const warn = console.warn;
    console.warn = () => {};
    try {
      const l = dbLimiter({ namespace: "posture-empty", preset: { windowMs: 60_000, maxRequests: 5 } });
      assert.equal((await l.limiter.check("9.9.9.1")).degraded, true);
      assert.equal(limiterPosture({ env: process.env, storeReachable: false }).degraded, true);
    } finally {
      console.warn = warn;
      if (saved !== undefined) process.env.DATABASE_URL = saved;
    }
  });

  test("CONTROL: a store that answers is not degraded in the limiter, and the posture is shared", async () => {
    const sql = async () => [{ hits: 1 }];
    const l = dbLimiter({ namespace: "posture-set", preset: { windowMs: 60_000, maxRequests: 5 }, getSql: () => sql });
    const r = await l.limiter.check("9.9.9.2");
    assert.notEqual(r.degraded, true, `a working store must not read degraded (got ${JSON.stringify(r)})`);
    assert.equal(limiterPosture({ env: { DATABASE_URL: REAL_URL }, storeReachable: true }).degraded, false);
  });
});

describe("GT-F.85: /api/status wires the field into the operator body only", () => {
  test("the route imports limiterPosture and returns rate_limiter from the probe result", () => {
    assert.match(route, /require\("@\/app\/lib\/db-rate-limit"\)/);
    assert.match(route, /rate_limiter:\s*limiterPosture\(\{\s*env: process\.env,\s*storeReachable\s*\}\)/);
    assert.match(route, /storeReachable = true;/);
  });

  test("storeReachable starts false: a failed or timed-out probe can never read as shared", () => {
    assert.match(route, /let storeReachable = false;/);
    const set = route.indexOf("storeReachable = true;");
    const probe = route.indexOf("queueStore.getQueueStats(getDb())");
    const caught = route.indexOf("} catch (err) {", probe);
    assert.ok(probe !== -1 && set > probe && set < caught, "storeReachable is set only after the probe resolves");
  });

  test("the unauthenticated body does not carry it (no reconnaissance)", () => {
    const authedSplit = route.indexOf("Everything below is the authenticated");
    assert.ok(authedSplit > 0);
    assert.ok(!route.slice(0, authedSplit).includes("rate_limiter"));
    assert.ok(route.slice(authedSplit).includes("rate_limiter"));
  });
});

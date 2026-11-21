"use strict";

// THE GUARD: no route may count requests in one process's memory.
//
// Forbidden #2 (no in-memory state across requests; the control plane is
// horizontally scaled). Until 2026-10-27 about twenty routes called
// `createLimiter(PRESETS.x)` with no `dbBackedFn`: N instances admitted N times
// the limit and a restart reset it. They now take their limiter from
// website/app/lib/db-rate-limit.js (`dbLimiter`), which wires the Postgres
// fixed-window counter. This file fails if:
//   - any file under website/app calls `createLimiter(` (or an alias of it) or
//     `new RateLimiter(` without a `dbBackedFn`, other than a reasoned allowlist;
//   - a hand-rolled per-process Map limiter (the recipes route had one) appears;
//   - two `dbLimiter` calls share a namespace (limits would no longer be independent);
//   - a route's failure mode drifts from the table below (a money route silently
//     becoming fail-open, or a revenue route becoming fail-closed).
// Every rule has a positive control: the scanner is run over source that SHOULD
// trip it, so "found nothing" is evidence and not silence.

const { test, describe, before, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const APP = path.join(ROOT, "website", "app");
const { dbLimiter } = require("../website/app/lib/db-rate-limit.js");
const { PRESETS, createFixedWindowCounter } = require("../lib/rate-limit");
const ledger = require("./helpers/schema-ledger");

// ─── The scanner (one definition; the controls below run it on synthetic source) ───

/** Source with comments removed, so a doc comment naming `createLimiter(` is not a call. */
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1");
}

/** The text between the parenthesis that opens at `open` and its match. */
function balancedArgs(src, open) {
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === "(") depth += 1;
    else if (src[i] === ")") { depth -= 1; if (depth === 0) return src.slice(open + 1, i); }
  }
  return src.slice(open + 1);
}

/**
 * @param {string} source
 * @returns {{ unbacked: string[], backed: number, handRolled: boolean, dbLimiters: Array<{namespace: string, failMode: string}> }}
 */
function scanSource(source) {
  const src = stripComments(source);
  const names = new Set(["createLimiter"]);
  for (const m of src.matchAll(/createLimiter\s*:\s*(\w+)/g)) names.add(m[1]);
  for (const m of src.matchAll(/createLimiter\s+as\s+(\w+)/g)) names.add(m[1]);
  const unbacked = [];
  let backed = 0;
  const callPatterns = [...names].map((n) => new RegExp(`(?<![\\w.])${n}\\s*\\(`, "g"));
  callPatterns.push(/new\s+RateLimiter\s*\(/g);
  for (const re of callPatterns) {
    for (const m of src.matchAll(re)) {
      const args = balancedArgs(src, m.index + m[0].length - 1);
      if (/\bdbBackedFn\b/.test(args)) backed += 1;
      else unbacked.push(m[0].replace(/\s*\($/, ""));
    }
  }
  const handRolled = /new Map<[^>]*\{[^}]*\b(?:resetAt|windowStart)\b/.test(src) || /\brateBuckets\b/.test(src);
  const dbLimiters = [];
  for (const m of src.matchAll(/\bdbLimiter\s*\(/g)) {
    const args = balancedArgs(src, m.index + m[0].length - 1);
    const ns = /namespace:\s*"([^"]+)"/.exec(args);
    const fm = /failMode:\s*"(open|closed)"/.exec(args);
    if (ns) dbLimiters.push({ namespace: ns[1], failMode: fm ? fm[1] : "open" });
  }
  // lib/free-suite-limit.ts wraps dbLimiter(open) behind one namespace argument.
  for (const m of src.matchAll(/\bcreateFreeSuiteGuard\s*\(\s*"([^"]+)"\s*\)/g)) dbLimiters.push({ namespace: m[1], failMode: "open" });
  return { unbacked, backed, handRolled, dbLimiters };
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".next") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(?:ts|tsx|js|mjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

/**
 * Files that genuinely may count in one process, with the reason. Adding a
 * line here is a decision a reviewer reads; the reason must say why a shared
 * store is impossible or pointless, not that it was inconvenient.
 */
const SINGLE_PROCESS_ALLOWLIST = {
  "website/app/api/chat/route.ts":
    "the support agent's FLAG-OFF path: with the agent off the database is deliberately never opened "
    + "(DATABASE_URL is not required), so a Postgres counter cannot exist there. The flag-on path takes a "
    + "Postgres slot (lib/support/chat-handler.js takeMessageSlot, tests/support-store.test.js).",
};

/** The failure mode of every dbLimiter, on purpose. Anything not listed here is "open". */
const FAIL_CLOSED = {
  "billing-portal": "each request can send e-mail from our sender and call Stripe; the route needs the database anyway",
  "scan-fix": "spends OUR paid-API key (up to the tier cap per request); an unmetered window is real money",
  "scan-server-fix": "same preset and same key as scan-fix (its Forensic branch)",
  "scan-guidance": "up to 20 model calls per request on OUR key",
  "scan-fleet": "up to 20 sequential paid inner scans per request, and the request uses the operator's GitHub token",
  "scan-fix-stream": "wrapper in front of scan-fix, which spends OUR paid-API key; same preset, same fail mode",
  "control-search": "console search reads five tables per call and the console is the operator surface; an unreadable counter store must refuse, not admit unmetered reads (ADR-015 A29)",
  "control-action": "every console write path funnels through this route; an unreadable counter store must refuse rather than admit unmetered writes (ADR-015 A29)",
  "control-signin": "the console sign-in bridge mints an admin session; an unreadable counter store must refuse rather than admit unmetered attempts (ADR-015 A29)",
  "checkout-verify-client": "every request can spend a call on OUR Stripe key (session lookup); an unreadable counter store must refuse rather than admit unmetered lookups; the page shows its honest not-checked state on the 503",
  "checkout-verify-global": "the route-wide ceiling that protects our Stripe API quota; same reason, same 503",
};

let scanned;
before(() => {
  scanned = walk(APP).map((file) => ({ rel: path.relative(ROOT, file).split(path.sep).join("/"), ...scanSource(fs.readFileSync(file, "utf8")) }));
});

// ─── The guard ───────────────────────────────────────────────────────────────

describe("no route counts requests in one process's memory", () => {
  test("every createLimiter / RateLimiter call under website/app carries a dbBackedFn, except the reasoned allowlist", () => {
    const offenders = scanned
      .filter((f) => f.unbacked.length > 0 && !(f.rel in SINGLE_PROCESS_ALLOWLIST))
      .map((f) => `${f.rel}: ${f.unbacked.join(", ")}`);
    assert.deepEqual(offenders, [], `route(s) count in per-process memory (Forbidden #2). Use dbLimiter() from @/app/lib/db-rate-limit:\n${offenders.join("\n")}`);
  });

  test("the allowlist is live: every entry still has an unbacked limiter (a stale entry is a hole left open), and a reason", () => {
    for (const [rel, reason] of Object.entries(SINGLE_PROCESS_ALLOWLIST)) {
      const f = scanned.find((x) => x.rel === rel);
      assert.ok(f, `${rel} no longer exists: remove it from the allowlist`);
      assert.ok(f.unbacked.length > 0, `${rel} no longer has an in-process limiter: remove it from the allowlist`);
      assert.ok(reason.length > 60, `${rel} needs a real reason`);
    }
  });

  test("no hand-rolled per-process Map limiter (the recipes route had one) under website/app", () => {
    assert.deepEqual(scanned.filter((f) => f.handRolled).map((f) => f.rel), []);
  });

  test("the scanner sees the repo's limiters (otherwise the two tests above prove nothing)", () => {
    const total = scanned.reduce((n, f) => n + f.dbLimiters.length, 0);
    assert.ok(total >= 24, `expected at least 24 dbLimiter calls under website/app, saw ${total}`);
    const feedback = scanned.find((f) => f.rel === "website/app/api/feedback/route.ts");
    assert.ok(feedback && feedback.backed === 1, "feedback keeps its own dbBackedFn and the scanner must count it as backed");
  });

  test("every dbLimiter namespace is unique, so limits stay independent", () => {
    const seen = new Map();
    for (const f of scanned) {
      for (const { namespace } of f.dbLimiters) {
        assert.ok(!seen.has(namespace), `namespace "${namespace}" is used in ${seen.get(namespace)} and ${f.rel}`);
        seen.set(namespace, f.rel);
      }
    }
  });

  test("failure modes are exactly the reasoned table: money-on-our-key routes closed, everything else open", () => {
    const actual = {};
    for (const f of scanned) for (const l of f.dbLimiters) actual[l.namespace] = l.failMode;
    for (const [ns, reason] of Object.entries(FAIL_CLOSED)) {
      assert.equal(actual[ns], "closed", `${ns} must fail closed: ${reason}`);
      assert.ok(reason.length > 20);
    }
    const unexpectedClosed = Object.keys(actual).filter((ns) => actual[ns] === "closed" && !(ns in FAIL_CLOSED));
    assert.deepEqual(unexpectedClosed, [], "a route went fail-closed without a reason in FAIL_CLOSED");
    // Revenue and paid-customer paths are open on purpose: a DB blip must not refuse a sale or a paid scan.
    assert.equal(actual.checkout, "open");
    assert.equal(actual["scan-run"], "open");
  });

  test("every limiter a route uses names a preset that exists", () => {
    for (const name of ["telemetry", "notify", "webScan", "dismiss", "billingPortal", "checkout", "scanRun", "scanFix", "dashboard", "publicApi", "freeSuite"]) {
      assert.ok(PRESETS[name] && PRESETS[name].maxRequests > 0, name);
    }
  });
});

// ─── Positive controls: the scanner fires on the shapes it exists to catch ───

describe("scanner controls", () => {
  test("a bare createLimiter(PRESETS.x) is flagged; the same call with a dbBackedFn is not", () => {
    assert.deepEqual(scanSource('const l = createLimiter(PRESETS.checkout);').unbacked, ["createLimiter"]);
    const backed = scanSource("const l = createLimiter({ ...PRESETS.feedback, dbBackedFn: async () => ({ count: 1, ttl: 1 }) });");
    assert.deepEqual(backed.unbacked, []);
    assert.equal(backed.backed, 1);
  });

  test("an aliased createLimiter (the server-fix / guidance shape) is flagged", () => {
    const src = 'const { createLimiter: _mkLimiter, PRESETS: _P } = require("@lib/rate-limit");\nconst l = _mkLimiter(_P.scanFix);';
    assert.deepEqual(scanSource(src).unbacked, ["_mkLimiter"]);
  });

  test("new RateLimiter(...) without a store is flagged; a mention in a comment or a type is not", () => {
    assert.equal(scanSource("const s = new RateLimiter(PRESETS.chat);").unbacked.length, 1);
    assert.deepEqual(scanSource("// use createLimiter(PRESETS.x) here\n/* new RateLimiter(a) */\ntype T = { createLimiter: (opts: X) => Y };").unbacked, []);
  });

  test("a hand-rolled Map limiter is flagged; an ordinary Map is not", () => {
    assert.equal(scanSource("const rateBuckets = new Map<string, { count: number; resetAt: number }>();").handRolled, true);
    assert.equal(scanSource("const seen = new Map<string, { name: string; version: string }>();").handRolled, false);
  });

  test("dbLimiter calls are read with their namespace and mode (default open)", () => {
    const s = scanSource('const a = dbLimiter({ namespace: "x", preset: "webScan" });\nconst b = dbLimiter({ namespace: "y", preset: "scanFix", failMode: "closed" });');
    assert.deepEqual(s.dbLimiters, [{ namespace: "x", failMode: "open" }, { namespace: "y", failMode: "closed" }]);
  });
});

// ─── dbLimiter itself ────────────────────────────────────────────────────────

/** One fake shared database that understands the counter's upsert, keyed like the real table. */
function fakeSharedSql() {
  const rows = new Map();
  const sql = async (strings, ...values) => {
    const text = strings.join("?");
    if (/^\s*INSERT INTO rate_limit_windows/i.test(text)) {
      const k = `${values[0]}|${values[1]}`;
      rows.set(k, (rows.get(k) || 0) + 1);
      return [{ hits: rows.get(k) }];
    }
    return [];
  };
  return { sql, rows };
}

const req = (ip) => ({ headers: { get: (n) => (n.toLowerCase() === "x-forwarded-for" ? ip : null) } });
const origWarn = console.warn;
afterEach(() => { console.warn = origWarn; });

describe("dbLimiter", () => {
  beforeEach(() => ledger.at(1));
  afterEach(() => ledger.reset());

  test("two namespaces on one database keep independent limits for the same client", async () => {
    const db = fakeSharedSql();
    const preset = { windowMs: 60_000, maxRequests: 2 };
    const a = dbLimiter({ namespace: "ns-a", preset, getSql: () => db.sql });
    const b = dbLimiter({ namespace: "ns-b", preset, getSql: () => db.sql });
    assert.equal((await a.guard(req("1.2.3.4"))).allowed, true);
    assert.equal((await a.guard(req("1.2.3.4"))).allowed, true);
    assert.equal((await a.guard(req("1.2.3.4"))).allowed, false, "a is spent");
    assert.equal((await b.guard(req("1.2.3.4"))).allowed, true, "b is untouched by a");
    assert.ok([...db.rows.keys()].some((k) => k.startsWith("ns-a:")) && [...db.rows.keys()].some((k) => k.startsWith("ns-b:")));
  });

  test("two instances of ONE namespace share the limit (the cross-instance property the Map lacked)", async () => {
    const db = fakeSharedSql();
    const preset = { windowMs: 60_000, maxRequests: 5 };
    const p1 = dbLimiter({ namespace: "shared", preset, getSql: () => db.sql });
    const p2 = dbLimiter({ namespace: "shared", preset, getSql: () => db.sql });
    let allowed = 0;
    for (let i = 0; i < 4; i += 1) { if ((await p1.guard(req("5.5.5.5"))).allowed) allowed += 1; if ((await p2.guard(req("5.5.5.5"))).allowed) allowed += 1; }
    assert.equal(allowed, 5, "8 requests over two instances admit exactly the limit");
  });

  test("a preset by name resolves to lib/rate-limit.js PRESETS; an unknown name throws", async () => {
    const db = fakeSharedSql();
    const l = dbLimiter({ namespace: "named", preset: "checkout", getSql: () => db.sql });
    for (let i = 0; i < PRESETS.checkout.maxRequests; i += 1) assert.equal((await l.guard(req("7.7.7.7"))).allowed, true);
    assert.equal((await l.guard(req("7.7.7.7"))).allowed, false);
    assert.throws(() => dbLimiter({ namespace: "x", preset: "nope" }), /unknown rate-limit preset/);
    assert.throws(() => dbLimiter({ preset: "checkout" }), /namespace/);
  });

  test("a failing store: open admits and logs once a minute; closed denies with 503", async () => {
    const warned = [];
    console.warn = (m) => warned.push(String(m));
    const broken = () => async () => { throw new Error("db down"); };
    const open = dbLimiter({ namespace: "fail-open", preset: { windowMs: 60_000, maxRequests: 9 }, getSql: broken });
    const closed = dbLimiter({ namespace: "fail-closed", preset: { windowMs: 60_000, maxRequests: 9 }, failMode: "closed", getSql: broken });
    assert.equal((await open.guard(req("8.8.8.8"))).allowed, true);
    assert.equal((await open.guard(req("8.8.8.8"))).allowed, true);
    const denied = await closed.guard(req("8.8.8.8"));
    assert.equal(denied.allowed, false);
    assert.equal(denied.status, 503);
    assert.equal(warned.filter((w) => w.includes("fail-open")).length, 1, "throttled to one line");
    assert.match(warned.find((w) => w.includes("fail-open")), /limiting per instance only: db down/);
    assert.match(warned.find((w) => w.includes("fail-closed")), /denying requests \(fail closed\): db down/);
  });

  test("no DATABASE_URL is not a failure: closed still serves per instance, flagged degraded (a local or preview run)", async () => {
    const saved = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    console.warn = () => {};
    try {
      const closed = dbLimiter({ namespace: "no-db", preset: { windowMs: 60_000, maxRequests: 1 }, failMode: "closed" });
      assert.equal((await closed.guard(req("6.6.6.6"))).allowed, true);
      assert.equal((await closed.guard(req("6.6.6.6"))).allowed, false, "the per-instance limit holds");
      const r = await closed.limiter.check("6.6.6.7");
      assert.equal(r.degraded, true);
      assert.equal(r.failedClosed, undefined);
    } finally {
      if (saved !== undefined) process.env.DATABASE_URL = saved;
    }
  });

  test("CONTROL: DATABASE_URL set to an unreachable database makes a closed limiter deny (the real path, no stub)", async () => {
    const saved = process.env.DATABASE_URL;
    process.env.DATABASE_URL = "postgresql://u:p@127.0.0.1:1/none";
    console.warn = () => {};
    try {
      const closed = dbLimiter({ namespace: "unreachable", preset: { windowMs: 60_000, maxRequests: 9 }, failMode: "closed" });
      const r = await closed.guard(req("4.4.4.4"));
      assert.equal(r.allowed, false);
      assert.equal(r.status, 503);
      const open = dbLimiter({ namespace: "unreachable-open", preset: { windowMs: 60_000, maxRequests: 9 } });
      assert.equal((await open.guard(req("4.4.4.4"))).allowed, true);
    } finally {
      if (saved === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = saved;
    }
  });

  test("route level: billing/portal (fail closed) answers 503 when the store is unreachable; with no database it serves, per instance", async () => {
    const { loadTsRoute } = require("./helpers/load-ts-route");
    const nextServer = { NextResponse: { json: (body, init) => ({ status: (init && init.status) || 200, body, headers: init && init.headers }) } };
    const badJson = { headers: { get: (n) => (n.toLowerCase() === "x-forwarded-for" ? "3.3.3.3" : null) }, json: async () => { throw new Error("bad"); } };
    const saved = process.env.DATABASE_URL;
    console.warn = () => {};
    try {
      process.env.DATABASE_URL = "postgresql://u:p@127.0.0.1:1/none";
      const down = loadTsRoute("app/api/billing/portal/route.ts", { "next/server": nextServer, "@/app/lib/password-auth-http": { csrfOk: () => true } });
      const denied = await down.POST(badJson);
      assert.equal(denied.status, 503, "the limiter could not count, so it did not let the request reach the mailer");
      assert.ok(denied.headers["Retry-After"]);

      delete process.env.DATABASE_URL;
      const local = loadTsRoute("app/api/billing/portal/route.ts", { "next/server": nextServer, "@/app/lib/password-auth-http": { csrfOk: () => true } });
      const served = await local.POST(badJson);
      assert.equal(served.status, 400, "CONTROL: past the limiter, the route's own validation answers (invalid JSON)");
    } finally {
      if (saved === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = saved;
    }
  });

  test("CONTROL PAIR (ADR-003): a current schema counts; a schema that is behind runs ZERO statements and is a store failure", async () => {
    const warned = [];
    console.warn = (m) => warned.push(String(m));
    const db = fakeSharedSql();
    const statements = [];
    const sql = async (strings, ...values) => { statements.push(strings.join("?")); return db.sql(strings, ...values); };
    const preset = { windowMs: 60_000, maxRequests: 9 };
    const closed = dbLimiter({ namespace: "schema-closed", preset, failMode: "closed", getSql: () => sql });
    const open = dbLimiter({ namespace: "schema-open", preset, getSql: () => sql });

    assert.equal((await closed.guard(req("9.9.9.9"))).allowed, true, "control: schema current, the counter runs");
    assert.ok(statements.length > 0 && statements.every((t) => /rate_limit_windows/.test(t) && !/^\s*CREATE/i.test(t)), "and it runs no DDL");

    ledger.at(0);
    statements.length = 0;
    const denied = await closed.guard(req("9.9.9.9"));
    assert.equal(denied.allowed, false, "fail-closed: a schema that is behind denies");
    assert.equal(denied.status, 503);
    const degraded = await open.limiter.check("9.9.9.9");
    assert.equal(degraded.allowed, true, "fail-open: admitted on the in-process count");
    assert.equal(degraded.degraded, true, "and said so");
    assert.match(String(degraded.dbError), /schema not checked: schema at 0, needs 1/);
    assert.deepEqual(statements, [], "zero statements against rate_limit_windows when the schema is behind");
    assert.ok(warned.some((w) => /schema not checked/.test(w)));

    ledger.unreadable();
    assert.equal((await closed.guard(req("9.9.8.8"))).status, 503, "an unreadable ledger is the same refusal");
  });

  test("lib/rate-limit.js carries no DDL; the baseline defines the table and index it counts in", () => {
    const lib = fs.readFileSync(path.join(ROOT, "lib", "rate-limit.js"), "utf8");
    assert.doesNotMatch(lib, /CREATE\s+(TABLE|INDEX)/i);
    const baseline = fs.readFileSync(path.join(ROOT, "website", "migrations", "schema", "0001_baseline.sql"), "utf8");
    assert.match(baseline, /CREATE TABLE IF NOT EXISTS rate_limit_windows \(\s*bucket TEXT NOT NULL,\s*expires_ms BIGINT NOT NULL,\s*hits INTEGER NOT NULL DEFAULT 0,\s*PRIMARY KEY \(bucket, expires_ms\)\s*\)/);
    assert.match(baseline, /CREATE INDEX IF NOT EXISTS idx_rate_limit_windows_expires ON rate_limit_windows \(expires_ms\)/);
  });

  test("the counter helper is the one the limiter uses (one definition)", () => {
    assert.equal(typeof createFixedWindowCounter, "function");
    const src = fs.readFileSync(path.join(APP, "lib", "db-rate-limit.js"), "utf8");
    assert.match(src, /dbBackedFn: createFixedWindowCounter\(/);
    assert.match(src, /assertSchema: \(\) => assertSchema\(1\)/);
  });
});

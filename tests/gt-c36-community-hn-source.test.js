"use strict";

/**
 * GT-C.36 (ADR-038 Stage 1) control-pair tests:
 * shared HN Algolia source, interface contract, trainer reuse, and migration 0035.
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const hnSource = require("../website/app/lib/community/sources/hn.js");
const contract = require("../website/app/lib/community/sources/contract.js");
const trainer = require("../website/app/lib/trainers/hacker-news-monitor.js");
const migrateCore = require("../website/app/lib/control/migrate-core.js");

const REPO_ROOT = path.resolve(__dirname, "..");
const UNIFIED_MIGRATION = "0029_control_schema_unified.sql";
const MIGRATION_FILE = path.join(REPO_ROOT, "website", "migrations", "schema", UNIFIED_MIGRATION);
const LEGACY_MIGRATIONS_DIR = path.join(REPO_ROOT, "website", "migrations");
const TRAINER_FILE = path.join(REPO_ROOT, "website", "app", "lib", "trainers", "hacker-news-monitor.js");

const REAL_ALGOLIA_FIXTURE = {
  hits: [
    {
      objectID: "42901234", author: "dev_alice", story_id: 42900000, parent_id: 42900100,
      comment_text: '<p>We tried <a href="https://gatetest.io">GateTest</a> on our repo &amp; liked it.</p>',
      story_title: "Show HN: GateTest &quot;zero-noise&quot; gate",
      created_at: "2026-12-10T14:22:01.000Z", created_at_i: 1796912521, points: null,
      _tags: ["comment", "author_dev_alice", "story_42900000"],
    },
    {
      objectID: "42900000", author: "founder_bob", url: "https://gatetest.io", points: 84, num_comments: 31,
      title: "Show HN: GateTest — static analysis gate", story_text: "<p>Built a fast scanner for CI.</p>",
      created_at: "2026-12-10T12:00:00.000Z", created_at_i: 1796904000,
      _tags: ["story", "author_founder_bob", "story_42900000", "show_hn"],
    },
  ],
  nbHits: 2, page: 0, nbPages: 1, hitsPerPage: 50,
};

describe("GT-C.36: community source interface contract", () => {
  it("POSITIVE: hn source satisfies the Community source interface", () => {
    assert.equal(contract.isCommunitySource(hnSource), true);
    assert.equal(hnSource.name, "hn");
    assert.deepEqual([...hnSource.hosts], ["hn.algolia.com"]);
    assert.equal(typeof hnSource.fetchSince, "function");
  });

  it("NEGATIVE control: incomplete or hostless modules fail isCommunitySource", () => {
    assert.equal(contract.isCommunitySource(null), false);
    assert.equal(contract.isCommunitySource({ name: "hn", hosts: [], fetchSince: () => {} }), false);
    assert.equal(contract.isCommunitySource({ name: "hn", hosts: ["hn.algolia.com"] }), false);
    assert.equal(contract.isCommunitySource({ name: "", hosts: ["hn.algolia.com"], fetchSince: () => {} }), false);
  });
});

describe("GT-C.36: HN Algolia source three-state contract (control pairs)", () => {
  it("POSITIVE control: real Algolia fixture yields normalised mention items and inclusive cursor params", async () => {
    const seen = [];
    const res = await hnSource.fetchSince("gatetest", 1796900000, {
      ceiling: 1796920000,
      fetch: async (url, init) => {
        seen.push({ url, init });
        return { ok: true, status: 200, json: async () => REAL_ALGOLIA_FIXTURE };
      },
    });
    assert.equal(res.state, "ok");
    assert.equal(res.status, "ok");
    assert.equal(res.marker, null);
    assert.equal(res.items.length, 2);

    const [comment, story] = res.items;
    assert.deepEqual(comment, {
      source: "hn", item_id: "42901234", kind: "comment",
      url: "https://news.ycombinator.com/item?id=42901234",
      thread_id: "42900000", parent_id: "42900100", author: "dev_alice",
      title: 'Show HN: GateTest "zero-noise" gate',
      body_text: "We tried GateTest on our repo & liked it.",
      posted_at: "2026-12-10T14:22:01.000Z", created_at_i: 1796912521, points: null, num_comments: null,
    });
    assert.equal(story.kind, "story");
    assert.equal(story.item_id, "42900000");
    assert.equal(story.thread_id, "42900000");
    assert.equal(story.parent_id, null);
    assert.equal(story.url, "https://gatetest.io");
    assert.equal(story.body_text, "Built a fast scanner for CI.");
    assert.equal(story.points, 84);

    assert.equal(seen.length, 1);
    const reqUrl = new URL(seen[0].url);
    assert.equal(reqUrl.hostname, "hn.algolia.com");
    assert.equal(reqUrl.pathname, "/api/v1/search_by_date");
    assert.equal(reqUrl.searchParams.get("query"), "gatetest");
    assert.equal(reqUrl.searchParams.get("tags"), "(story,comment)");
    assert.equal(reqUrl.searchParams.get("typoTolerance"), "false");
    assert.equal(reqUrl.searchParams.get("hitsPerPage"), "50");
    assert.equal(reqUrl.searchParams.get("numericFilters"), "created_at_i>=1796900000,created_at_i<=1796920000");
    assert.match(seen[0].init.headers["user-agent"], /^GateTest\/1\.0 \(\+https:\/\//);
  });

  it("POSITIVE: thread-watch query uses tags=story_<id> and rejects non-numeric ids", async () => {
    let requested = null;
    const ok = await hnSource.fetchSince({ kind: "thread-watch", query: "42900000" }, 1796900000, {
      fetch: async (url) => { requested = new URL(url); return { ok: true, status: 200, json: async () => ({ hits: [REAL_ALGOLIA_FIXTURE.hits[0]] }) }; },
    });
    assert.equal(ok.status, "ok");
    assert.equal(requested.searchParams.get("tags"), "story_42900000");
    assert.equal(requested.searchParams.get("query"), null);

    let called = false;
    const bad = await hnSource.fetchSince({ kind: "thread-watch", query: "42900000;DROP" }, 0, {
      fetch: async () => { called = true; return { ok: true, status: 200, json: async () => ({ hits: [] }) }; },
    });
    assert.equal(bad.status, "not_checked");
    assert.equal(bad.items, undefined);
    assert.equal(called, false);
  });

  it("POSITIVE control: valid empty page yields 0 items with well-formed-empty marker", async () => {
    const res = await hnSource.fetchSince("gatetest", 1796912521, {
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ hits: [], nbHits: 0, page: 0, nbPages: 0 }) }),
    });
    assert.equal(res.state, "ok");
    assert.equal(res.status, "ok");
    assert.deepEqual(res.items, []);
    assert.equal(res.marker, "well-formed-empty");
  });

  it("NEGATIVE controls: unreachable host, 429, 500, 302, malformed JSON, missing hits, and abort return not_checked (never [])", async () => {
    const ac = new AbortController();
    ac.abort(new Error("operator cancelled"));
    const cases = [
      ["unreachable host", { fetch: async () => { throw new Error("getaddrinfo ENOTFOUND hn.algolia.com"); } }, /ENOTFOUND/],
      ["429 rate-limited", { fetch: async () => ({ ok: false, status: 429 }) }, /429/],
      ["500 server error", { fetch: async () => ({ ok: false, status: 500 }) }, /500/],
      ["302 redirect", { fetch: async () => ({ ok: false, status: 302, headers: new Headers({ location: "https://evil.example/" }) }) }, /302/],
      ["malformed JSON", { fetch: async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError("Unexpected token <"); } }) }, /malformed JSON/],
      ["missing hits", { fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }) }, /missing hits array/],
      ["aborted signal", { signal: ac.signal, fetch: async (_u, init) => { if (init.signal?.aborted) throw new Error("aborted"); return { ok: true, status: 200, json: async () => ({ hits: [] }) }; } }, /abort/i],
    ];
    for (const [label, opts, expectedRe] of cases) {
      const res = await hnSource.fetchSince("gatetest", 0, opts);
      assert.equal(res.state, "not_checked", `${label}: state`);
      assert.equal(res.status, "not_checked", `${label}: status`);
      assert.equal(res.items, undefined, `${label}: must never return []`);
      assert.match(res.reason, expectedRe, `${label}: reason`);
    }
  });

  it("SSRF controls: non-allowlisted hosts, non-default ports, http scheme, and private/mesh DNS answers are refused without calling fetch", async () => {
    let fetchCalls = 0;
    const spyFetch = async () => { fetchCalls += 1; return { ok: true, status: 200, json: async () => ({ hits: [] }) }; };

    for (const badBase of [
      "https://evil.example/api/v1/search_by_date",
      "http://hn.algolia.com/api/v1/search_by_date",
      "https://hn.algolia.com:8443/api/v1/search_by_date",
      "https://127.0.0.1/api/v1/search_by_date",
      "https://user:pass@hn.algolia.com/api/v1/search_by_date",
    ]) {
      const r = await hnSource.fetchSince("gatetest", 0, { baseUrl: badBase, fetch: spyFetch });
      assert.equal(r.status, "not_checked", badBase);
      assert.equal(r.items, undefined, badBase);
    }
    for (const privateIp of ["127.0.0.1", "10.77.0.5", "169.254.169.254"]) {
      const r = await hnSource.fetchSince("gatetest", 0, {
        fetch: spyFetch,
        dnsAdapter: { lookup: async () => [{ address: privateIp, family: 4 }] },
      });
      assert.equal(r.status, "not_checked", privateIp);
      assert.equal(r.items, undefined, privateIp);
      assert.match(r.reason, /resolves-to-private-address|refused/);
    }
    assert.equal(fetchCalls, 0, "refused targets must never reach fetch");

    // Positive control: explicit default port :443 and uppercase hosts allowlist entry are accepted.
    assert.equal(contract.assertAllowedSourceUrl("https://hn.algolia.com:443/api/v1/search_by_date", ["HN.ALGOLIA.COM"]).ok, true);
    const defaultPort = await hnSource.fetchSince("gatetest", 0, {
      baseUrl: "https://hn.algolia.com:443/api/v1/search_by_date",
      fetch: spyFetch,
    });
    assert.equal(defaultPort.status, "ok");
    assert.equal(fetchCalls, 1);
  });

  it("BODY-BOUND & STREAM controls: oversized body -> not_checked, within-limit -> ok, non-OK cancels body, body abort reports abort", async () => {
    const payload = JSON.stringify({ hits: [REAL_ALGOLIA_FIXTURE.hits[0]] });
    const enc = new TextEncoder();
    const makeStreamRes = (text, extraHeaders = {}) => {
      let cancelled = false;
      const chunks = [enc.encode(text.slice(0, 20)), enc.encode(text.slice(20, 45)), enc.encode(text.slice(45))];
      let idx = 0;
      const body = new ReadableStream({
        pull(ctrl) {
          if (idx < chunks.length) ctrl.enqueue(chunks[idx++]);
          else ctrl.close();
        },
        cancel() { cancelled = true; },
      });
      return { res: { ok: true, status: 200, headers: new Headers(extraHeaders), body, bodyUsed: false }, isCancelled: () => cancelled };
    };

    // Streaming overflow -> not_checked + stream cancelled
    const overStream = makeStreamRes(payload);
    const rOver = await hnSource.fetchSince("gatetest", 0, { maxResponseBytes: 32, fetch: async () => overStream.res });
    assert.equal(rOver.status, "not_checked");
    assert.equal(rOver.items, undefined);
    assert.match(rOver.reason, /exceeded 32 bytes/);
    assert.equal(overStream.isCancelled(), true);

    // Content-Length overflow -> not_checked + body cancelled
    const overCl = makeStreamRes(payload, { "content-length": "9999999" });
    const rCl = await hnSource.fetchSince("gatetest", 0, { maxResponseBytes: 64, fetch: async () => overCl.res });
    assert.equal(rCl.status, "not_checked");
    assert.match(rCl.reason, /content-length/);
    assert.equal(overCl.isCancelled(), true);

    // Positive control: same stream within limit -> ok
    const okStream = makeStreamRes(payload);
    const rOk = await hnSource.fetchSince("gatetest", 0, { maxResponseBytes: payload.length + 16, fetch: async () => okStream.res });
    assert.equal(rOk.status, "ok");
    assert.equal(rOk.items.length, 1);

    // Mock without .body stream still enforces maxResponseBytes
    const rMockOver = await hnSource.fetchSince("gatetest", 0, {
      maxResponseBytes: 16,
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ hits: [REAL_ALGOLIA_FIXTURE.hits[0]] }) }),
    });
    assert.equal(rMockOver.status, "not_checked");
    assert.match(rMockOver.reason, /exceeded 16 bytes/);

    // Non-OK response cancels unread body
    let errBodyCancelled = false;
    const rErr = await hnSource.fetchSince("gatetest", 0, {
      fetch: async () => ({ ok: false, status: 503, bodyUsed: false, body: { cancel: async () => { errBodyCancelled = true; } } }),
    });
    assert.equal(rErr.status, "not_checked");
    assert.equal(errBodyCancelled, true);

    // Abort during body read reports abort/timeout, NOT malformed JSON
    const ac = new AbortController();
    const rBodyAbort = await hnSource.fetchSince("gatetest", 0, {
      signal: ac.signal,
      fetch: async () => ({
        ok: true, status: 200,
        json: async () => { ac.abort(new Error("body read timed out")); throw new Error("aborted"); },
      }),
    });
    assert.equal(rBodyAbort.status, "not_checked");
    assert.match(rBodyAbort.reason, /timed out|abort/i);
    assert.doesNotMatch(rBodyAbort.reason, /malformed JSON/);
  });

  it("HYGIENE controls: unsafe hit.url schemes sanitised, missing objectID filtered, invalid timeoutMs guarded, out-of-range created_at_i safe", async () => {
    const jsHit = hnSource.normaliseMention({ objectID: "55", url: "javascript:alert(1)", comment_text: "hi" });
    assert.equal(jsHit.url, "https://news.ycombinator.com/item?id=55");
    const dataHit = hnSource.normaliseMention({ objectID: "56", url: "data:text/html,<script>alert(1)</script>", comment_text: "hi" });
    assert.equal(dataHit.url, "https://news.ycombinator.com/item?id=56");
    const noIdJs = hnSource.normaliseMention({ url: "javascript:alert(1)", comment_text: "hi" });
    assert.equal(noIdJs.url, null);
    const okHttps = hnSource.normaliseMention({ objectID: "57", url: "https://gatetest.io/docs", title: "Docs" });
    assert.equal(okHttps.url, "https://gatetest.io/docs");

    // Out-of-range created_at_i does not throw RangeError
    const badDate = hnSource.normaliseMention({ objectID: "58", created_at_i: 1e20, comment_text: "future" });
    assert.equal(badDate.posted_at, null);
    const validDate = hnSource.normaliseMention({ objectID: "59", created_at_i: 1796904000, comment_text: "now" });
    assert.equal(validDate.posted_at, "2026-12-10T12:00:00.000Z");

    // Hits lacking objectID are filtered out in searchAlgolia
    const filtered = await hnSource.fetchSince("gatetest", 0, {
      fetch: async () => ({
        ok: true, status: 200,
        json: async () => ({ hits: [{ author: "ghost", comment_text: "no id" }, REAL_ALGOLIA_FIXTURE.hits[0]] }),
      }),
    });
    assert.equal(filtered.status, "ok");
    assert.equal(filtered.items.length, 1);
    assert.equal(filtered.items[0].item_id, "42901234");

    // Invalid timeoutMs (0 / NaN / -5) falls back to DEFAULT_TIMEOUT_MS (still arms timer);
    // positive short timeoutMs actively aborts a stalled fetch.
    const origSetTimeout = globalThis.setTimeout;
    const seenDelays = [];
    globalThis.setTimeout = (fn, ms, ...args) => { seenDelays.push(ms); return origSetTimeout(fn, ms, ...args); };
    try {
      for (const badTimeout of [0, -5, Number.NaN]) {
        const r = await hnSource.fetchSince("gatetest", 0, {
          timeoutMs: badTimeout,
          fetch: async () => ({ ok: true, status: 200, json: async () => ({ hits: [] }) }),
        });
        assert.equal(r.status, "ok");
      }
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
    assert.deepEqual(seenDelays, [hnSource.DEFAULT_TIMEOUT_MS, hnSource.DEFAULT_TIMEOUT_MS, hnSource.DEFAULT_TIMEOUT_MS]);
    const rTimeout = await hnSource.fetchSince("gatetest", 0, {
      timeoutMs: 15,
      fetch: (_u, init) => new Promise((_res, rej) => {
        init.signal.addEventListener("abort", () => rej(init.signal.reason || new Error("aborted")), { once: true });
      }),
    });
    assert.equal(rTimeout.status, "not_checked");
    assert.match(rTimeout.reason, /timeout after 15ms/);
  });

  it("SECURITY control pair: hostile comment HTML strips to plain text while plain text stays unchanged", () => {
    const hostile = hnSource.normaliseMention({
      objectID: "99", author: "mallory",
      comment_text: '<p><script>alert(1)</script><img src=x onerror=alert(2)><a href="javascript:alert(3)">click</a></p>',
    });
    assert.equal(hostile.body_text.includes("<script"), false);
    assert.equal(hostile.body_text.includes("<img"), false);
    assert.equal(hostile.body_text.includes("javascript:"), false);
    assert.equal(hostile.body_text.includes("onerror"), false);

    const plain = hnSource.normaliseMention({ objectID: "100", author: "alice", comment_text: "Plain comment about GateTest." });
    assert.equal(plain.body_text, "Plain comment about GateTest.");
  });
});

describe("GT-C.36: Doctrine 4 one-definition reuse and migration 0035", () => {
  it("hacker-news-monitor.js imports community/sources/hn.js with no duplicated Algolia client or HTML stripper", () => {
    const src = fs.readFileSync(TRAINER_FILE, "utf8");
    assert.match(src, /require\(["']\.\.\/community\/sources\/hn["']\)/);
    assert.doesNotMatch(src, /hn\.algolia\.com/);
    assert.doesNotMatch(src, /HTML_ENTITIES/);
    assert.equal(trainer.stripHtml, hnSource.stripHtml);
    assert.equal(trainer.hitText, hnSource.hitText);
  });

  it("0029_control_schema_unified.sql defines all four ADR-038 tables, UNIQUE (source, item_id), and applies cleanly", async () => {
    assert.equal(fs.existsSync(MIGRATION_FILE), true);
    const sql = fs.readFileSync(MIGRATION_FILE, "utf8");
    const stmts = migrateCore.statementsOf(sql);
    const communityStmts = stmts.filter((s) => /\bcommunity_(?:mentions|drafts|queries|collector_state)\b/.test(s));
    assert.ok(communityStmts.length >= 8, `expected >= 8 community DDL statements, got ${communityStmts.length}`);
    for (const s of communityStmts) assert.match(s, /IF NOT EXISTS/, `non-idempotent statement: ${s.slice(0, 60)}`);
    for (const table of ["community_mentions", "community_drafts", "community_queries", "community_collector_state"]) {
      assert.equal(sql.includes(`CREATE TABLE IF NOT EXISTS ${table} (`), true, table);
    }
    assert.match(sql, /UNIQUE\s*\(\s*source\s*,\s*item_id\s*\)/i);
    assert.match(sql, /REFERENCES\s+community_mentions\s*\(\s*id\s*\)/i);
    assert.match(sql, /backfill_ceiling/i);

    const listed = migrateCore.listFiles(path.dirname(MIGRATION_FILE));
    assert.equal(listed.ok, true);
    assert.ok(listed.files.some((f) => f.name === UNIFIED_MIGRATION));
    const listedLegacy = migrateCore.listFiles(LEGACY_MIGRATIONS_DIR);
    assert.equal(listedLegacy.ok, true);
    assert.ok(listedLegacy.files.some((f) => f.name === UNIFIED_MIGRATION));

    const adapter = { async query() { return []; }, async transaction() {} };
    const res = await migrateCore.apply(adapter, path.dirname(MIGRATION_FILE));
    assert.equal(res.status, "applied");
    assert.ok(res.applied.includes(UNIFIED_MIGRATION));
  });
});

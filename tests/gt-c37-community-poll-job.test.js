"use strict";

/** GT-C.37 (ADR-038 Stage 2) unit + real PostgreSQL 16 control-pair tests for community_poll. */

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { loadControl, WEB } = require("./control-harness");
const { startLocalPg } = require("./helpers/pg-local");
const hnSource = require("../website/app/lib/community/sources/hn.js");

const community = loadControl("app/lib/control/jobs/community.ts");
const registry = loadControl("app/lib/control/jobs/registry.ts");
const jobs = loadControl("app/lib/control/stores/jobs.ts");
const migrate = loadControl("app/lib/control/migrate.ts");

const makeHit = (id, ts, extra = {}) => ({
  objectID: String(id), author: extra.author || "dev_user", story_id: extra.story_id ?? 42900000,
  parent_id: extra.parent_id ?? 42900000, comment_text: extra.comment_text ?? `<p>Mention #${id} about GateTest.</p>`,
  story_title: extra.story_title ?? "Show HN: GateTest", created_at: new Date(ts * 1000).toISOString(),
  created_at_i: ts, points: extra.points ?? null, _tags: extra._tags ?? ["comment", `story_${extra.story_id ?? 42900000}`],
  ...extra.raw,
});

function makeAlgoliaFetch(dataset, opts = {}) {
  const requests = [];
  const fn = async (rawUrl, init) => {
    const u = new URL(rawUrl); requests.push({ url: u, headers: init?.headers || {} });
    if (opts.onRequest) { const ov = await opts.onRequest(u, requests.length); if (ov) return ov; }
    const q = (u.searchParams.get("query") || "").toLowerCase();
    const tags = u.searchParams.get("tags") || "";
    const hitsPerPage = Number(u.searchParams.get("hitsPerPage") || 50);
    const page = Number(u.searchParams.get("page") || 0);
    let minTs = null; let maxTs = null;
    for (const part of (u.searchParams.get("numericFilters") || "").split(",").filter(Boolean)) {
      const ge = /^created_at_i>=(\d+)$/.exec(part); const le = /^created_at_i<=(\d+)$/.exec(part);
      if (ge) minTs = Number(ge[1]); if (le) maxTs = Number(le[1]);
    }
    const sm = /^story_(\d+)$/.exec(tags);
    const filtered = dataset.filter((h) => (minTs === null || h.created_at_i >= minTs)
      && (maxTs === null || h.created_at_i <= maxTs)
      && (sm ? (Number(h.story_id) === Number(sm[1]) || Number(h.objectID) === Number(sm[1]))
        : (!q || `${h.comment_text || ""} ${h.story_text || ""} ${h.title || ""} ${h.story_title || ""}`.toLowerCase().includes(q))))
      .sort((a, b) => (b.created_at_i - a.created_at_i) || (Number(b.objectID) - Number(a.objectID)));
    const nbHits = filtered.length;
    const slice = filtered.slice(page * hitsPerPage, (page + 1) * hitsPerPage);
    return { ok: true, status: 200, json: async () => ({ hits: slice, nbHits, page, nbPages: nbHits === 0 ? 0 : Math.ceil(nbHits / hitsPerPage), hitsPerPage }) };
  };
  return { fetch: fn, requests };
}

const makeHnSource = (fetchFn) => ({
  name: hnSource.name, hosts: hnSource.hosts,
  fetchSince: (spec, cursor, opts = {}) => hnSource.fetchSince(spec, cursor, { ...opts, fetch: fetchFn }),
});

const parsePgArray = (val) => (Array.isArray(val) ? val : (typeof val === "string" && val.startsWith("{") && val.length > 2
  ? val.slice(1, -1).split(",").map((s) => s.replace(/^"|"$/g, "")) : []));

describe("GT-C.37: community_poll registry and contract guards", () => {
  it("registers community_poll in jobs/registry.ts and enqueueJob accepts it", async () => {
    assert.equal(registry.isRegisteredKind("community_poll"), true);
    assert.equal(typeof registry.allHandlers().community_poll, "function");
    assert.equal(registry.OWNERS.community.community_poll.name, "communityPollHandler");
    const calls = [];
    const sql = (strings, ...values) => { calls.push({ text: strings.join("?"), values }); return Promise.resolve([{ id: 77, fresh: true }]); };
    const enq = await jobs.enqueueJob(sql, { kind: "community_poll", dedupeKey: "hn:2026-12-12T00:00", actor: "timer" });
    assert.equal(enq.state, "ok");
    assert.deepEqual(enq.data, { id: 77, duplicate: false });
    assert.equal(calls.length, 1);
  });

  it("refuses non-transactional sql, clamps pause >= 1000ms, sends botUserAgent, and respects AbortSignal", async () => {
    const bare = await community.runCommunityPoll(() => Promise.resolve([]));
    assert.equal(bare.state, "not_checked"); assert.match(bare.notChecked[0].reason, /transaction/);
    const sleeps = [];
    const mockSql = (s) => Promise.resolve(/FROM community_queries/.test(s.join("?"))
      ? [{ source: "hn", kind: "search", query: "gatetest", purpose: "mention" }, { source: "hn", kind: "search", query: "gatetest.io", purpose: "mention" }] : []);
    mockSql.transaction = async (fn) => Promise.all(fn(() => Promise.resolve([{ inserted: true }])));
    const alg = makeAlgoliaFetch([makeHit(1, 1796910001)]);
    const res = await community.runCommunityPoll(mockSql, { sources: { hn: makeHnSource(alg.fetch) }, sleep: async (ms) => { sleeps.push(ms); }, pauseMs: 50 });
    assert.deepEqual([res.state, alg.requests.length, sleeps], ["ok", 2, [1000]]);
    assert.match(alg.requests[0].headers["user-agent"], /^GateTest\/1\.0 \(\+https:\/\//);
    const ac = new AbortController(); ac.abort(new Error("cancelled"));
    const ab = await community.runCommunityPoll(mockSql, { sources: { hn: makeHnSource(alg.fetch) }, sleep: async () => {}, signal: ac.signal });
    assert.equal(ab.state, "not_checked"); assert.match(ab.notChecked[0].reason, /cancelled/);
  });
});

const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# gt-c37-community-poll-job (pg): ${skip}\n`);
const pgSuite = !skip ? describe : (name) => (process.env.GATETEST_REQUIRE_PG === "1"
  ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); }) : it(name, { skip }, () => {}));

function neonLike(pgInst) {
  const lazy = (strings, values) => ({ exec: () => pgInst.sql(strings, ...values), then: (a, b) => pgInst.sql(strings, ...values).then(a, b) });
  const sql = (strings, ...values) => lazy(strings, values);
  sql.query = (text) => lazy(Object.assign([text], { raw: [text] }), []);
  sql.transaction = async (list) => { const out = []; for (const q of list) out.push(await q.exec()); return out; };
  return sql;
}

pgSuite("GT-C.37: community_poll on real PostgreSQL 16 (all 7 ADR-038 Stage 2 requirements)", () => {
  const { sql } = pg;
  const reset = () => sql`TRUNCATE community_drafts, community_mentions, community_queries, community_collector_state RESTART IDENTITY CASCADE`;
  after(() => { pg.stop(); });
  before(async () => {
    const m = await migrate.ensureMigrated(neonLike(pg), { dir: path.join(WEB, "migrations") });
    assert.equal(m.state, "ok", m.reason);
    assert.ok(m.applied.includes("0035_community_mentions.sql"));
  });

  it("1. Duplicate run inserts once (UNIQUE source+item_id), zero duplicates", async () => {
    await reset();
    await sql`INSERT INTO community_queries (source, kind, query, purpose, enabled) VALUES ('hn', 'search', 'gatetest', 'mention', TRUE)`;
    const sources = { hn: makeHnSource(makeAlgoliaFetch([makeHit(42901001, 1796910100, { points: 10 }), makeHit(42901002, 1796910200, { points: 25 })]).fetch) };
    const r1 = await community.runCommunityPoll(sql, { sources, sleep: async () => {} });
    assert.deepEqual([r1.state, r1.fetched, r1.inserted, r1.updated], ["ok", 2, 2, 0]);
    await sql`UPDATE community_collector_state SET cursor = 0 WHERE source = 'hn'`;
    const r2 = await community.runCommunityPoll(sql, { sources, sleep: async () => {} });
    assert.deepEqual([r2.state, r2.fetched, r2.inserted, r2.updated], ["ok", 2, 0, 2]);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM community_mentions`)[0].n, 2);
  });

  it("2. CONTROL PAIR: watched-story reply NOT naming GateTest is missed by search-only and captured by thread-watch", async () => {
    await reset();
    const dataset = [
      makeHit(42900000, 1796911000, { story_id: 42900000, parent_id: null, comment_text: null, raw: { title: "Show HN: GateTest", story_text: "<p>GateTest launch.</p>", url: "https://gatetest.io", _tags: ["story", "story_42900000"] } }),
      makeHit(42905555, 1796911050, { story_id: 42900000, parent_id: 42900000, story_title: "Launch thread", comment_text: "<p>Never says the brand name.</p>" }),
    ];
    await sql`INSERT INTO community_queries (source, kind, query, purpose, enabled) VALUES ('hn', 'search', 'gatetest', 'mention', TRUE)`;
    assert.equal((await community.runCommunityPoll(sql, { sources: { hn: makeHnSource(makeAlgoliaFetch(dataset).fetch) }, sleep: async () => {} })).state, "ok");
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM community_mentions WHERE item_id = '42905555'`)[0].n, 0);

    await sql`INSERT INTO community_queries (source, kind, query, purpose, enabled) VALUES ('hn', 'thread-watch', '42900000', 'mention', TRUE)`;
    const watchAlg = makeAlgoliaFetch(dataset);
    assert.equal((await community.runCommunityPoll(sql, { sources: { hn: makeHnSource(watchAlg.fetch) }, sleep: async () => {} })).state, "ok");
    const req = watchAlg.requests.find((r) => r.url.searchParams.get("tags") === "story_42900000");
    assert.ok(req && req.url.searchParams.get("query") === null);
    const cap = (await sql`SELECT thread_id, body_text, matched_queries FROM community_mentions WHERE item_id = '42905555'`)[0];
    assert.deepEqual([String(cap.thread_id), parsePgArray(cap.matched_queries)], ["42900000", ["thread-watch:42900000"]]);
    assert.match(cap.body_text, /Never says the brand name/);
  });

  it("3. 300-item page-cap fixture (with same-second boundary items) drains over 2 runs via backfill_ceiling", async () => {
    await reset();
    await sql`INSERT INTO community_queries (source, kind, query, purpose, enabled) VALUES ('hn', 'search', 'gatetest', 'mention', TRUE)`;
    const prevOk = "2026-12-01T00:00:00.000Z"; const startCursor = 1796900000;
    await sql`INSERT INTO community_collector_state (source, scope_key, last_ok_at, last_attempt_at, cursor) VALUES ('hn', 'search:gatetest', ${prevOk}::timestamptz, ${prevOk}::timestamptz, ${startCursor}::bigint)`;
    const dataset = Array.from({ length: 300 }, (_, idx) => { const i = idx + 1; return makeHit(500000 + i, (i >= 49 && i <= 52) ? 1796900051 : startCursor + i); });

    const sleeps = []; const alg1 = makeAlgoliaFetch(dataset);
    const run1 = await community.runCommunityPoll(sql, { sources: { hn: makeHnSource(alg1.fetch) }, sleep: async (ms) => { sleeps.push(ms); } });
    assert.deepEqual([run1.state, run1.inserted, alg1.requests.length], ["not_checked", 250, 5]);
    assert.deepEqual(run1.partial, ["search:gatetest"]);
    assert.deepEqual(sleeps, [1000, 1000, 1000, 1000]);
    const st1 = (await sql`SELECT cursor, backfill_ceiling, last_ok_at, last_error FROM community_collector_state WHERE scope_key = 'search:gatetest'`)[0];
    assert.deepEqual([Number(st1.cursor), Number(st1.backfill_ceiling), new Date(st1.last_ok_at).toISOString(), st1.last_error], [startCursor, 1796900051, prevOk, community.PAGE_CAP_REASON]);

    const alg2 = makeAlgoliaFetch(dataset);
    const run2 = await community.runCommunityPoll(sql, { sources: { hn: makeHnSource(alg2.fetch) }, sleep: async () => {} });
    assert.deepEqual([run2.state, run2.partial.length, run2.notChecked.length], ["ok", 0, 0]);
    assert.equal(alg2.requests[0].url.searchParams.get("numericFilters"), `created_at_i>=${startCursor},created_at_i<=1796900051`);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM community_mentions`)[0].n, 300);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM community_mentions WHERE item_id IN ('500049','500050','500051','500052')`)[0].n, 4);
    const st2 = (await sql`SELECT cursor, backfill_ceiling, last_ok_at, last_error FROM community_collector_state WHERE scope_key = 'search:gatetest'`)[0];
    assert.deepEqual([Number(st2.cursor), st2.backfill_ceiling, st2.last_error], [1796900300, null, null]);
    assert.ok(new Date(st2.last_ok_at).getTime() > new Date(prevOk).getTime());
  });

  it("4. Same-second items (created_at_i === cursor) survive >= cursor boundary", async () => {
    await reset();
    await sql`INSERT INTO community_queries (source, kind, query, purpose, enabled) VALUES ('hn', 'search', 'gatetest', 'mention', TRUE)`;
    const ts = 1796912521; const dataset = [makeHit(600001, ts)];
    assert.equal((await community.runCommunityPoll(sql, { sources: { hn: makeHnSource(makeAlgoliaFetch(dataset).fetch) }, sleep: async () => {} })).inserted, 1);
    dataset.push(makeHit(600002, ts));
    const alg2 = makeAlgoliaFetch(dataset);
    const r2 = await community.runCommunityPoll(sql, { sources: { hn: makeHnSource(alg2.fetch) }, sleep: async () => {} });
    assert.equal(alg2.requests[0].url.searchParams.get("numericFilters"), `created_at_i>=${ts}`);
    assert.deepEqual([r2.state, r2.inserted, r2.updated], ["ok", 1, 1]);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM community_mentions`)[0].n, 2);
  });

  it("5. Multi-purpose re-upsert unions purposes & matched_queries AND preserves triage state", async () => {
    await reset();
    await sql`INSERT INTO community_queries (source, kind, query, purpose, enabled) VALUES ('hn', 'search', 'gatetest', 'mention', TRUE)`;
    const dataset = [makeHit(700001, 1796913000, { comment_text: "<p>GateTest static analysis</p>", points: 42 })];
    await community.runCommunityPoll(sql, { sources: { hn: makeHnSource(makeAlgoliaFetch(dataset).fetch) }, sleep: async () => {} });
    const triagedAt = "2026-12-10T18:30:00.000Z"; const repliedUrl = "https://news.ycombinator.com/item?id=700999";
    await sql`UPDATE community_mentions SET state = 'replied', state_by = 'craig', state_at = ${triagedAt}::timestamptz, replied_url = ${repliedUrl} WHERE item_id = '700001'`;
    await sql`INSERT INTO community_queries (source, kind, query, purpose, enabled) VALUES ('hn', 'search', 'static analysis', 'threat-intel', TRUE)`;
    dataset[0].points = null;
    await community.runCommunityPoll(sql, { sources: { hn: makeHnSource(makeAlgoliaFetch(dataset).fetch) }, sleep: async () => {} });
    const row = (await sql`SELECT points, purposes, matched_queries, state, state_by, state_at, replied_url FROM community_mentions WHERE item_id = '700001'`)[0];
    assert.deepEqual([row.points, row.state, row.state_by, new Date(row.state_at).toISOString(), row.replied_url], [42, "replied", "craig", triagedAt, repliedUrl]);
    assert.deepEqual(parsePgArray(row.purposes), ["mention", "threat-intel"]);
    assert.deepEqual(parsePgArray(row.matched_queries), ["gatetest", "static analysis"]);
    dataset[0].points = 99;
    await sql`UPDATE community_collector_state SET cursor = 0`;
    await community.runCommunityPoll(sql, { sources: { hn: makeHnSource(makeAlgoliaFetch(dataset).fetch) }, sleep: async () => {} });
    assert.equal((await sql`SELECT points FROM community_mentions WHERE item_id = '700001'`)[0].points, 99);
  });

  it("6. 429 and 5xx back off for remainder of run, leave last_ok_at & cursor unchanged, return not_checked", async () => {
    for (const status of [429, 503]) {
      await reset();
      await sql`INSERT INTO community_queries (source, kind, query, purpose, enabled) VALUES ('hn','search','gatetest','mention',TRUE),('hn','search','gatetest.io','mention',TRUE),('hn','thread-watch','42900000','mention',TRUE)`;
      const prevOk = "2026-12-09T12:00:00.000Z";
      await sql`INSERT INTO community_collector_state (source, scope_key, last_ok_at, last_attempt_at, cursor) VALUES ('hn', 'search:gatetest', ${prevOk}::timestamptz, ${prevOk}::timestamptz, 1796910000)`;
      const alg = makeAlgoliaFetch([], { onRequest: async () => ({ ok: false, status }) });
      const res = await community.runCommunityPoll(sql, { sources: { hn: makeHnSource(alg.fetch) }, sleep: async () => {} });
      assert.deepEqual([res.state, alg.requests.length, res.notChecked.length, res.notChecked[0].httpStatus], ["not_checked", 1, 3, status]);
      const st = (await sql`SELECT cursor, last_ok_at, last_error FROM community_collector_state WHERE scope_key = 'search:gatetest'`)[0];
      assert.deepEqual([Number(st.cursor), new Date(st.last_ok_at).toISOString()], [1796910000, prevOk]);
      assert.match(st.last_error, new RegExp(String(status)));
    }
  });

  it("7. Transaction rollback leaves cursor & last_ok_at unchanged (CONTROL: succeeds once trigger removed) + real pg Pool parity", async () => {
    await reset();
    await sql`INSERT INTO community_queries (source, kind, query, purpose, enabled) VALUES ('hn', 'search', 'gatetest', 'mention', TRUE)`;
    const prevOk = "2026-12-09T12:00:00.000Z";
    await sql`INSERT INTO community_collector_state (source, scope_key, last_ok_at, last_attempt_at, cursor) VALUES ('hn', 'search:gatetest', ${prevOk}::timestamptz, ${prevOk}::timestamptz, 1796910000)`;
    await sql`CREATE OR REPLACE FUNCTION gt_test_fail_poison() RETURNS trigger AS $$ BEGIN IF NEW.item_id = '800002' THEN RAISE EXCEPTION 'simulated_tx_rollback'; END IF; RETURN NEW; END; $$ LANGUAGE plpgsql`;
    await sql`CREATE TRIGGER gt_test_poison_trig BEFORE INSERT ON community_mentions FOR EACH ROW EXECUTE FUNCTION gt_test_fail_poison()`;
    const dataset = [makeHit(800001, 1796915001), makeHit(800002, 1796915002)];
    try {
      const failed = await community.runCommunityPoll(sql, { sources: { hn: makeHnSource(makeAlgoliaFetch(dataset).fetch) }, sleep: async () => {} });
      assert.deepEqual([failed.state, failed.inserted], ["not_checked", 0]);
      assert.equal((await sql`SELECT COUNT(*)::int AS n FROM community_mentions`)[0].n, 0);
      const st = (await sql`SELECT cursor, last_ok_at FROM community_collector_state WHERE scope_key = 'search:gatetest'`)[0];
      assert.deepEqual([Number(st.cursor), new Date(st.last_ok_at).toISOString()], [1796910000, prevOk]);
    } finally {
      await sql`DROP TRIGGER IF EXISTS gt_test_poison_trig ON community_mentions`;
      await sql`DROP FUNCTION IF EXISTS gt_test_fail_poison()`;
    }
    const { createSql, closePools } = require("../website/app/lib/db-driver.js");
    const poolSql = createSql(pg.url);
    try {
      const ok = await community.runCommunityPoll(poolSql, { sources: { hn: makeHnSource(makeAlgoliaFetch(dataset).fetch) }, sleep: async () => {} });
      assert.deepEqual([ok.state, ok.inserted], ["ok", 2]);
      const st = (await poolSql`SELECT cursor, last_ok_at FROM community_collector_state WHERE scope_key = 'search:gatetest'`)[0];
      assert.equal(Number(st.cursor), 1796915002);
      assert.ok(new Date(st.last_ok_at).getTime() > new Date(prevOk).getTime());
    } finally { await closePools(); }
  });
});

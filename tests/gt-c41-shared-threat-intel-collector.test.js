'use strict';

/**
 * ADR-038 Stage 6 (GT-C.41): Shared ADR-017 threat-intel collector + reader + community.query-edit.
 * Proves on real PostgreSQL 16 + real hn.js with a counting fake HTTP transport:
 *  1. Shared scope across both purposes (`mention` + `threat-intel`) issues ONE fetch per host per run.
 *  2. An item matching both purposes converges to ONE row (`UNIQUE (source, item_id)`) with unioned purposes.
 *  3. Pure `threat-intel` security items appear in `readThreatIntelCommunity` and NEVER leak into Mentions (`'mention' = ANY(purposes)`).
 *  4. Pure `mention` items NEVER leak into `readThreatIntelCommunity`.
 *  5. Three-state honesty (`not_checked` on stale/errored/missing collector or DB errors).
 *  6. `community.query-edit` action validation, authz, atomic expectRows, and audit hash chain.
 *  7. ADR-017 GT-TI.4 row documents the shared Community collector interface.
 */

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startLocalPg } = require('./helpers/pg-local');
const { createSql, closePools } = require('../website/app/lib/db-driver');
const { loadControl, KEY, ROOT, WEB } = require('./control-harness');

const hnSource = require(path.join(WEB, 'app/lib/community/sources/hn.js'));
const pollMod = loadControl('app/lib/control/jobs/community.ts');
const tiRead = loadControl('app/lib/control/read/threat-intel-community.ts');
const actions = loadControl('app/lib/control/actions.ts');
const actionRegistry = loadControl('app/lib/control/actions/registry.ts');
const audit = loadControl('app/lib/control/audit.ts');
const migrate = loadControl('app/lib/control/migrate.ts');

const env = { CONTROL_AUDIT_KEY: KEY };
const T0 = new Date('2026-12-13T05:00:00Z');
const actor = (role = 'operator') => ({ login: 'craig', role, sessionId: 's'.repeat(64), ip: '203.0.113.11', ua: 'UA-6' });

describe('GT-C.41 static contracts, validation, and ADR-017 GT-TI.4 sync', () => {
  it('registers community.query-edit cleanly and updates ADR-017 GT-TI.4 note', () => {
    assert.deepEqual(actionRegistry.registryProblems(actionRegistry.ACTIONS), []);
    const spec = actionRegistry.findAction('community.query-edit');
    assert.ok(spec, 'community.query-edit must be registered');
    assert.equal(spec.role, 'operator');
    assert.equal(spec.stepUp, false);
    assert.deepEqual([...spec.effects], []);
    assert.equal(spec.rowExpectation, 'checked');

    const adr17 = fs.readFileSync(path.join(ROOT, 'docs/plans/ADR-017-threat-intel-flywheel.md'), 'utf8');
    const ti4Line = adr17.split('\n').find((l) => l.includes('**GT-TI.4**'));
    assert.ok(ti4Line, 'GT-TI.4 row must exist in ADR-017');
    assert.match(ti4Line, /shared Community source interface/i);
    assert.match(ti4Line, /threat-intel-community\.ts/);
  });

  it('refuses invalid inputs and viewer role before querying DB; rejects unsafe URLs in safePublicHttpsUrl', async () => {
    const noopSql = () => { throw new Error('must not query on invalid input'); };
    const viewer = await actions.executeAction('community.query-edit', { op: 'upsert', source: 'hn', kind: 'search', query: 'cve', purpose: 'threat-intel' }, actor('viewer'), { sql: noopSql, now: T0, env });
    assert.deepEqual([viewer.ok, viewer.status, viewer.error], [false, 403, 'forbidden']);

    for (const bad of [
      { op: 'drop' },
      { op: 'upsert', source: 'reddit', kind: 'search', query: 'cve', purpose: 'threat-intel' },
      { op: 'upsert', source: 'hn', kind: 'thread-watch', query: 'not-a-number', purpose: 'mention' },
      { op: 'upsert', source: 'hn', kind: 'search', query: '', purpose: 'mention' },
      { op: 'upsert', source: 'hn', kind: 'search', query: 'cve', purpose: 'marketing' },
      { op: 'toggle', id: -1, enabled: true },
      { op: 'delete', id: 'abc' },
    ]) {
      const r = await actions.executeAction('community.query-edit', bad, actor('operator'), { sql: noopSql, now: T0, env });
      assert.deepEqual([r.ok, r.status, r.error], [false, 400, 'invalid_input'], JSON.stringify(bad));
    }

    for (const badUrl of ['javascript:alert(1)', 'http://example.com/a', 'https://u:p@example.com/a', 'data:text/html,x', '']) {
      assert.equal(tiRead.safePublicHttpsUrl(badUrl), null, badUrl);
    }
    assert.equal(tiRead.safePublicHttpsUrl('https://nvd.nist.gov/vuln/detail/CVE-2026-1234'), 'https://nvd.nist.gov/vuln/detail/CVE-2026-1234');
  });

  it('readThreatIntelCommunity & readCommunityQueries fail closed when sql is null, throws, or sincePostedAt is malformed', async () => {
    assert.deepEqual(await tiRead.readThreatIntelCommunity(null), { state: 'not_checked', reason: 'database_unavailable' });
    assert.deepEqual(await tiRead.readCommunityQueries(null), { state: 'not_checked', reason: 'database_unavailable' });
    const boomSql = () => { throw new Error('SECRET_DSN_LEAK'); };
    const badSince = await tiRead.readThreatIntelCommunity(boomSql, { sincePostedAt: 'not-a-date' });
    assert.deepEqual(badSince, { state: 'not_checked', reason: 'invalid_since_posted_at' });
    const r1 = await tiRead.readThreatIntelCommunity(boomSql);
    assert.deepEqual([r1.state, r1.reason], ['not_checked', 'threat_intel_community_unreadable']);
    assert.ok(!JSON.stringify(r1).includes('SECRET_DSN_LEAK'));
    const r2 = await tiRead.readCommunityQueries(boomSql);
    assert.deepEqual([r2.state, r2.reason], ['not_checked', 'community_queries_settings_unreadable']);
    assert.ok(!JSON.stringify(r2).includes('SECRET_DSN_LEAK'));
  });
});

// ---- Real PostgreSQL 16 + Real hn.js + Counting Fake HTTP Transport ----
const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# gt-c41-shared-threat-intel-collector (PG16): ${skip}\n`);
const required = process.env.GATETEST_REQUIRE_PG === '1';
const pgSuite = !skip
  ? describe
  : (name) => (required ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); }) : it(name, { skip }, () => {}));

pgSuite('GT-C.41 real PostgreSQL 16 + shared single-fetch fake-transport proofs', () => {
  const prevDbUrl = process.env.DATABASE_URL;
  const prevDriver = process.env.GATETEST_DB_DRIVER;
  let sql = null;
  after(async () => {
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = prevDbUrl;
    if (prevDriver === undefined) delete process.env.GATETEST_DB_DRIVER; else process.env.GATETEST_DB_DRIVER = prevDriver;
    await closePools().catch(() => {});
    if (!skip) pg.stop();
  });

  const makeTransportSource = (handler) => {
    const calls = [];
    const fakeFetch = async (url) => {
      const u = new URL(String(url));
      calls.push({ host: u.hostname, query: u.searchParams.get('query'), url: String(url) });
      const hits = handler(u.searchParams.get('query'));
      return { ok: true, status: 200, text: async () => JSON.stringify({ hits, page: 0, nbPages: 1, nbHits: hits.length }) };
    };
    const source = {
      name: hnSource.name,
      hosts: hnSource.hosts,
      fetchSince: (q, cursor, opts = {}) => hnSource.fetchSince(q, cursor, { ...opts, fetch: fakeFetch }),
    };
    return { source, calls };
  };

  it('migrates 0035_community_mentions and verifies single-fetch across both purposes on shared scope', async () => {
    process.env.DATABASE_URL = pg.url;
    process.env.GATETEST_DB_DRIVER = 'pg';
    sql = createSql(pg.url);
    const m = await migrate.ensureMigrated(sql, { dir: path.join(WEB, 'migrations') });
    assert.equal(m.state, 'ok', m.reason);

    // Seed TWO community_queries rows for the SAME query ('gatetest') with BOTH purposes ('mention' + 'threat-intel')
    for (const purpose of ['mention', 'threat-intel']) {
      const r = await actions.executeAction(
        'community.query-edit',
        { op: 'upsert', source: 'hn', kind: 'search', query: 'gatetest', purpose, enabled: true },
        actor('operator'),
        { sql, now: T0, env },
      );
      assert.equal(r.ok, true, JSON.stringify(r));
    }

    const sharedHit = {
      objectID: '44001001',
      title: 'GateTest security advisory on npm supply-chain attack',
      url: 'https://nvd.nist.gov/vuln/detail/CVE-2026-9999',
      author: 'sec_researcher',
      points: 180,
      created_at: '2026-12-13T04:50:00Z',
      created_at_i: 1797137400,
      _tags: ['story'],
    };
    const { source, calls } = makeTransportSource(() => [sharedHit]);

    const res = await pollMod.runCommunityPoll(sql, { sources: { hn: source }, sleep: async () => {}, pauseMs: 1000 });
    assert.equal(res.state, 'ok', JSON.stringify(res));
    assert.equal(calls.length, 1, 'ONE network fetch per host/scope serves both mention and threat-intel purposes');
    assert.equal(calls[0].host, 'hn.algolia.com');
    assert.equal(res.inserted, 1);

    const rows = await sql`SELECT item_id, purposes, matched_queries FROM community_mentions WHERE source = 'hn' AND item_id = '44001001'`;
    assert.equal(rows.length, 1, 'item matching both purposes is stored as ONE row');
    assert.deepEqual([...rows[0].purposes].sort(), ['mention', 'threat-intel']);
  });

  it('strict isolation: security-only rows feed ADR-017 reader and NEVER leak into Mentions; mention-only rows NEVER leak into ADR-017', async () => {
    // Add one pure threat-intel query ('cve-2026') and one pure mention query ('gatetest.io')
    for (const [query, purpose] of [['cve-2026', 'threat-intel'], ['gatetest.io', 'mention']]) {
      const r = await actions.executeAction(
        'community.query-edit',
        { op: 'upsert', source: 'hn', kind: 'search', query, purpose, enabled: true },
        actor('operator'),
        { sql, now: T0, env },
      );
      assert.equal(r.ok, true, JSON.stringify(r));
    }
    // Disable the shared 'gatetest' rows via toggle so this run exercises distinct queries cleanly
    const settingsBefore = await tiRead.readCommunityQueries(sql, { now: T0 });
    for (const q of settingsBefore.data.queries.filter((r) => r.query === 'gatetest')) {
      const tog = await actions.executeAction('community.query-edit', { op: 'toggle', id: q.id, enabled: false }, actor('operator'), { sql, now: T0, env });
      assert.equal(tog.ok, true, JSON.stringify(tog));
    }

    const { source } = makeTransportSource((q) => {
      if (q === 'cve-2026') {
        return [
          {
            objectID: '44002001', title: 'Critical CVE-2026-4242 in OpenSSL',
            url: 'https://openssl.org/advisory/CVE-2026-4242', author: 'secops', points: 420,
            created_at: '2026-12-13T04:55:00Z', created_at_i: 1797137700, _tags: ['story'],
          },
          {
            objectID: '44003001', title: 'GateTest.io finds CVE-2026-4242 in wild',
            url: 'https://news.ycombinator.com/item?id=44003001', author: 'dev1', points: 95,
            created_at: '2026-12-13T04:56:00Z', created_at_i: 1797137760, _tags: ['story'],
          },
        ];
      }
      if (q === 'gatetest.io') {
        return [
          {
            objectID: '44003001', title: 'GateTest.io finds CVE-2026-4242 in wild',
            url: 'https://news.ycombinator.com/item?id=44003001', author: 'dev1', points: 95,
            created_at: '2026-12-13T04:56:00Z', created_at_i: 1797137760, _tags: ['story'],
          },
          {
            objectID: '44004001', title: 'Tried gatetest.io on our monorepo',
            url: 'https://news.ycombinator.com/item?id=44004001', author: 'alice', points: 44,
            created_at: '2026-12-13T04:57:00Z', created_at_i: 1797137820, _tags: ['story'],
          },
        ];
      }
      return [];
    });

    const poll = await pollMod.runCommunityPoll(sql, { sources: { hn: source }, sleep: async () => {}, pauseMs: 1000 });
    assert.equal(poll.state, 'ok', JSON.stringify(poll));

    // Item 44003001 matched BOTH separate queries -> strictly 1 row with unioned purposes & matched_queries!
    const both = await sql`SELECT item_id, purposes, matched_queries FROM community_mentions WHERE item_id = '44003001'`;
    assert.equal(both.length, 1);
    assert.deepEqual([...both[0].purposes].sort(), ['mention', 'threat-intel']);
    assert.deepEqual([...both[0].matched_queries].sort(), ['cve-2026', 'gatetest.io']);

    // Threat-intel reader sees 44001001, 44002001, 44003001 — NEVER mention-only 44004001!
    const tiFeed = await tiRead.readThreatIntelCommunity(sql, { now: new Date() });
    assert.equal(tiFeed.state, 'ok', JSON.stringify(tiFeed));
    const tiIds = tiFeed.data.items.map((i) => i.itemId).sort();
    assert.deepEqual(tiIds, ['44001001', '44002001', '44003001']);
    assert.equal(tiIds.includes('44004001'), false, 'mention-only item must never leak into threat-intel feed');

    // Mentions feed query sees 44001001, 44003001, 44004001 — NEVER security-only 44002001!
    const mentionRows = await sql`SELECT item_id FROM community_mentions WHERE 'mention' = ANY(purposes) ORDER BY item_id`;
    const mentionIds = mentionRows.map((r) => String(r.item_id));
    assert.deepEqual(mentionIds, ['44001001', '44003001', '44004001']);
    assert.equal(mentionIds.includes('44002001'), false, 'security-only item must never leak into Mentions feed');

    // Stale collector honesty: future `now` (> 30 min past last_ok_at) -> not_checked
    const stale = await tiRead.readThreatIntelCommunity(sql, { now: new Date(Date.now() + 3600_000) });
    assert.equal(stale.state, 'not_checked');
    assert.match(stale.reason, /collector stale/);

    // Audit v1 control pairs for scoped collector health:
    // 1. Disabled stale query ('gatetest' was disabled above) made 2h stale & errored does NOT poison active threat-intel reader!
    await sql`
      UPDATE community_collector_state SET last_ok_at = NOW() - INTERVAL '2 hours', last_error = 'old error'
      WHERE source = 'hn' AND scope_key = 'search:gatetest'
    `;
    const activeStillOk = await tiRead.readThreatIntelCommunity(sql, { now: new Date() });
    assert.equal(activeStillOk.state, 'ok', 'disabled query stale/error must not poison active threat-intel health');

    // 2. Active threat-intel scope with last_error or backfill_ceiling -> not_checked
    await sql`UPDATE community_collector_state SET last_error = 'HTTP 429' WHERE source = 'hn' AND scope_key = 'search:cve-2026'`;
    assert.equal((await tiRead.readThreatIntelCommunity(sql, { now: new Date() })).state, 'not_checked');
    await sql`UPDATE community_collector_state SET last_error = NULL, backfill_ceiling = 1797137000 WHERE source = 'hn' AND scope_key = 'search:cve-2026'`;
    assert.match((await tiRead.readThreatIntelCommunity(sql, { now: new Date() })).reason, /page-cap/);
    await sql`UPDATE community_collector_state SET backfill_ceiling = NULL WHERE source = 'hn' AND scope_key = 'search:cve-2026'`;
    assert.equal((await tiRead.readThreatIntelCommunity(sql, { now: new Date() })).state, 'ok');

    // 3. Fresh mention-only scope NEVER masks an unpolled enabled threat-intel query -> not_checked!
    const addUnpolled = await actions.executeAction(
      'community.query-edit',
      { op: 'upsert', source: 'hn', kind: 'search', query: 'zero-day', purpose: 'threat-intel', enabled: true },
      actor('operator'), { sql, now: T0, env },
    );
    assert.equal(addUnpolled.ok, true);
    const unpolledTi = await tiRead.readThreatIntelCommunity(sql, { now: new Date() });
    assert.equal(unpolledTi.state, 'not_checked');
    assert.match(unpolledTi.reason, /no successful poll recorded/);

    // 4. Positive control: valid numeric thread-watch upsert succeeds
    const tw = await actions.executeAction(
      'community.query-edit',
      { op: 'upsert', source: 'hn', kind: 'thread-watch', query: '44001001', purpose: 'mention', enabled: true },
      actor('operator'), { sql, now: T0, env },
    );
    assert.equal(tw.ok, true, JSON.stringify(tw));

    // 5. Nonexistent id on toggle/delete -> 404 not_found
    for (const op of [{ op: 'toggle', id: 999999, enabled: false }, { op: 'delete', id: 999999 }]) {
      const nf = await actions.executeAction('community.query-edit', op, actor('operator'), { sql, now: T0, env });
      assert.deepEqual([nf.ok, nf.status, nf.error], [false, 404, 'not_found']);
    }

    // 6. Concurrent race on toggle & delete -> 409 nothing_changed, 0 audit rows added
    const countAudit = async () => Number((await sql`SELECT count(*) AS n FROM control_audit`)[0].n);
    const targetRow = (await sql`SELECT id, enabled FROM community_queries WHERE query = 'zero-day' LIMIT 1`)[0];
    const targetId = Number(targetRow.id);
    const aBeforeToggleRace = await countAudit();
    const racingToggleSql = (...args) => sql(...args);
    Object.assign(racingToggleSql, sql);
    racingToggleSql.transaction = async (list) => {
      await sql`UPDATE community_queries SET enabled = ${!targetRow.enabled} WHERE id = ${targetId}`;
      return sql.transaction(list);
    };
    const raceToggle = await actions.executeAction(
      'community.query-edit', { op: 'toggle', id: targetId, enabled: false },
      actor('operator'), { sql: racingToggleSql, now: T0, env },
    );
    assert.deepEqual([raceToggle.ok, raceToggle.status, raceToggle.error], [false, 409, 'nothing_changed']);
    assert.equal(await countAudit(), aBeforeToggleRace, 'rolled-back toggle race writes 0 audit rows');

    const aBeforeDelRace = await countAudit();
    const racingDelSql = (...args) => sql(...args);
    Object.assign(racingDelSql, sql);
    racingDelSql.transaction = async (list) => {
      await sql`DELETE FROM community_queries WHERE id = ${targetId}`;
      return sql.transaction(list);
    };
    const raceDel = await actions.executeAction(
      'community.query-edit', { op: 'delete', id: targetId },
      actor('operator'), { sql: racingDelSql, now: T0, env },
    );
    assert.deepEqual([raceDel.ok, raceDel.status, raceDel.error], [false, 409, 'nothing_changed']);
    assert.equal(await countAudit(), aBeforeDelRace, 'rolled-back delete race writes 0 audit rows');

    // 7. Delete one existing query cleanly + verify full audit hash chain
    const delTarget = settingsBefore.data.queries[0];
    const del = await actions.executeAction('community.query-edit', { op: 'delete', id: delTarget.id }, actor('operator'), { sql, now: T0, env });
    assert.equal(del.ok, true, JSON.stringify(del));
    const verified = await audit.verify(sql, {}, env);
    assert.equal(verified.state, 'ok');
    assert.equal(verified.data.broken, undefined);
  });
});

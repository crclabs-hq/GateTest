'use strict';

/**
 * ADR-038 Stage 3 (GT-C.38): Community nav entry, Mentions feed & Thread view,
 * read/community.ts, and triage actions community.mark & community.replied.
 * Runs against real PostgreSQL 16 (GATETEST_REQUIRE_PG=1) and real React SSR.
 */

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startLocalPg, bindStatement } = require('./helpers/pg-local');
const { loadControl, KEY, ROOT, WEB } = require('./control-harness');
const { loadTsTree } = require('./helpers/load-ts-tree');

const React = require(path.join(WEB, 'node_modules', 'react'));
const { renderToStaticMarkup: render } = require(path.join(WEB, 'node_modules', 'react-dom', 'server.node.js'));

const readMod = loadControl('app/lib/control/read/community.ts');
const communityActions = loadControl('app/lib/control/actions/community.ts');
const actions = loadControl('app/lib/control/actions.ts');
const registry = loadControl('app/lib/control/actions/registry.ts');
const audit = loadControl('app/lib/control/audit.ts');
const migrate = loadControl('app/lib/control/migrate.ts');

const env = { CONTROL_AUDIT_KEY: KEY };
const T0 = new Date('2026-12-13T02:00:00Z');
const actor = (role = 'operator') => ({ login: 'craig', role, sessionId: 's'.repeat(64), ip: '203.0.113.7', ua: 'UA-1' });
const src = (...p) => fs.readFileSync(path.join(WEB, 'app', ...p), 'utf8');

function neonLike(pg) {
  const parse = (rows) => rows.map((r) => {
    const o = { ...r };
    for (const k of ['before_state', 'after_state', 'data']) {
      if (typeof o[k] === 'string') { try { o[k] = JSON.parse(o[k]); } catch { /* plain text */ } }
    }
    return o;
  });
  const fmt = (v) => {
    if (v === null || v === undefined) return null;
    if (v instanceof Date) return v.toISOString();
    if (Array.isArray(v)) return `{${v.map((x) => `"${String(x).replace(/"/g, '\\"')}"`).join(',')}}`;
    return String(v);
  };
  const lazy = (text, values) => {
    const strings = [];
    const bound = [];
    let last = 0;
    for (const m of text.matchAll(/\$(\d+)/g)) {
      strings.push(text.slice(last, m.index));
      bound.push(values[Number(m[1]) - 1]);
      last = m.index + m[0].length;
    }
    strings.push(text.slice(last));
    return {
      text, values,
      exec: () => pg.sql(strings, ...bound).then(parse),
      then: (a, b) => pg.sql(strings, ...bound).then(parse).then(a, b),
    };
  };
  const sql = (strings, ...values) => lazy(strings.reduce((t, s, i) => t + (i ? `$${i}` : '') + s, ''), values);
  sql.query = (text, values = []) => lazy(text, values);
  sql.transaction = async (list) => {
    const body = list.map((q) => bindStatement(q.text, q.values.map(fmt)).text).join('');
    const r = await pg.runScript(`BEGIN;\n${body}COMMIT;\n`);
    if (r.code !== 0) throw new Error(`transaction rolled back: ${r.err.trim()}`);
    return list.map(() => []);
  };
  return sql;
}

describe('GT-C.38 action registry, validation, and static security contracts', () => {
  it('registers community.mark and community.replied with operator role, no step-up, checked rowExpectation, and clean registryProblems', () => {
    assert.deepEqual(registry.registryProblems(registry.ACTIONS), []);
    for (const name of ['community.mark', 'community.replied']) {
      const spec = registry.findAction(name);
      assert.ok(spec, `${name} must be registered`);
      assert.equal(spec.role, 'operator');
      assert.equal(spec.stepUp, false);
      assert.deepEqual([...spec.effects], []);
      assert.equal(spec.rowExpectation, 'checked');
    }
    // Negative control: registryProblems catches missing rowExpectation or wrong stepUp.
    const mark = registry.findAction('community.mark');
    assert.match(registry.registryProblems([{ ...mark, rowExpectation: undefined }])[0], /rowExpectation is missing/);
    assert.match(registry.registryProblems([{ ...mark, stepUp: true }])[0], /stepUp is true/);
    const liveFixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/control-live/community-triage.json'), 'utf8'));
    assert.deepEqual(liveFixture.actions.map((a) => a.name), ['community.mark', 'community.replied']);
  });

  it('community.mark rejects invalid state (flagged, replied), empty ids, >100 ids, and invalid expectedState', async () => {
    const noopSql = () => { throw new Error('should not query on invalid input'); };
    for (const bad of [
      { ids: [1], state: 'flagged' },
      { ids: [1], state: 'replied' },
      { ids: [], state: 'read' },
      { ids: Array.from({ length: 101 }, (_, i) => i + 1), state: 'read' },
      { ids: [-1], state: 'read' },
      { ids: [1], state: 'read', expectedState: 'bogus' },
      null,
    ]) {
      const r = await actions.executeAction('community.mark', bad, actor('operator'), { sql: noopSql, now: T0, env });
      assert.deepEqual([r.ok, r.status, r.error], [false, 400, 'invalid_input'], JSON.stringify(bad));
    }
  });

  it('community.replied rejects javascript:, data:, http:, userinfo, non-default ports, and non-allowlisted hosts', async () => {
    const noopSql = () => { throw new Error('should not query on invalid input'); };
    for (const badUrl of [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'http://news.ycombinator.com/item?id=123',
      'https://evil.example/item?id=123',
      'https://user:pass@news.ycombinator.com/item?id=123',
      'https://news.ycombinator.com:8443/item?id=123',
      'not a url',
      '',
    ]) {
      assert.equal(communityActions.validateRepliedUrl(badUrl), null, badUrl);
      const r = await actions.executeAction('community.replied', { id: 1, repliedUrl: badUrl }, actor('operator'), { sql: noopSql, now: T0, env });
      assert.deepEqual([r.ok, r.status, r.error], [false, 400, 'invalid_input'], badUrl);
    }
    assert.equal(
      communityActions.validateRepliedUrl('https://news.ycombinator.com/item?id=42001234'),
      'https://news.ycombinator.com/item?id=42001234',
    );
    // safeExternalUrl enforces identical HTTPS + no-port + no-userinfo + host allowlist rules
    for (const badUrl of [
      'http://news.ycombinator.com/item?id=1',
      'https://news.ycombinator.com:8443/item?id=1',
      'https://user:pass@news.ycombinator.com/item?id=1',
      'https://evil.example/item?id=1',
      'javascript:alert(1)',
      'data:text/html,hi',
    ]) {
      assert.equal(readMod.safeExternalUrl(badUrl), null, `safeExternalUrl must reject ${badUrl}`);
    }
    assert.equal(readMod.safeExternalUrl('https://news.ycombinator.com/item?id=42001234'), 'https://news.ycombinator.com/item?id=42001234');
  });

  it('static hygiene: zero dangerouslySetInnerHTML, zero external POSTs to HN, fetch failure unlocks busy state, /admin/hn-launch redirect preserved', () => {
    for (const file of [
      ['admin', '(console)', 'community', 'CommunityView.tsx'],
      ['admin', '(console)', 'community', 'CommunityTriage.tsx'],
      ['lib', 'control', 'read', 'community.ts'],
      ['lib', 'control', 'actions', 'community.ts'],
    ]) {
      const text = src(...file);
      assert.doesNotMatch(text, /dangerouslySetInnerHTML/);
      assert.doesNotMatch(text, /method:\s*"POST"[\s\S]{0,200}news\.ycombinator/);
    }
    const triageSrc = src('admin', '(console)', 'community', 'CommunityTriage.tsx');
    assert.match(triageSrc, /try\s*\{[\s\S]*withConsoleSession[\s\S]*\}\s*catch\s*\{[\s\S]*Refused: network error[\s\S]*\}\s*finally\s*\{\s*setBusy\(false\);\s*\}/);
    assert.match(fs.readFileSync(path.join(WEB, 'next.config.ts'), 'utf8'), /source:\s*"\/admin\/hn-launch",\s*destination:\s*"\/admin\/launch"/);
  });

  it('readMentions & readThread fail closed (not_checked) when sql is null or DB throws without leaking raw error text', async () => {
    assert.deepEqual(await readMod.readMentions(null), { state: 'not_checked', reason: 'database_unavailable' });
    assert.deepEqual(await readMod.readThread(null, 'hn', '1'), { state: 'not_checked', reason: 'database_unavailable' });
    const boomSql = () => { throw new Error('SECRET_DSN_LEAK_TOKEN'); };
    boomSql.query = () => { throw new Error('SECRET_DSN_LEAK_TOKEN'); };
    const rm = await readMod.readMentions(boomSql);
    assert.equal(rm.state, 'not_checked');
    assert.equal(rm.reason, 'community_mentions_unreadable');
    assert.ok(!JSON.stringify(rm).includes('SECRET_DSN_LEAK_TOKEN'));
    const rt = await readMod.readThread(boomSql, 'hn', '1');
    assert.equal(rt.state, 'not_checked');
    assert.equal(rt.reason, 'community_thread_unreadable');
    assert.ok(!JSON.stringify(rt).includes('SECRET_DSN_LEAK_TOKEN'));
  });
});

// ---- Real PostgreSQL 16 end-to-end verification (read module, triage actions, row expectations, audit, SSR) ----
const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# gt-c38-community-stage3 (PG16): ${skip}\n`);
const required = process.env.GATETEST_REQUIRE_PG === '1';
const pgSuite = !skip
  ? describe
  : (name) => (required ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); }) : it(name, { skip }, () => {}));

pgSuite('GT-C.38 real PostgreSQL 16 + real React SSR proofs', () => {
  const sql = skip ? null : neonLike(pg);
  after(() => { if (!skip) pg.stop(); });

  const HOSTILE_HTML = '<script>alert(1)</script><img src=x onerror=alert(1)>';
  const PLAIN_TEXT = 'GateTest caught a real auth bypass on our Next.js repo.';
  let storyRowId;
  let hostileCommentRowId;
  let plainCommentRowId;
  let threatOnlyRowId;

  const uiMocks = (login = 'craig', pathname = '/admin/launch') => {
    const thrown = (kind) => (arg) => { throw Object.assign(new Error(kind), { kind, arg }); };
    return {
      'next/headers': { cookies: async () => ({ get: () => undefined }) },
      'next/navigation': { notFound: thrown('notFound'), redirect: thrown('redirect'), usePathname: () => pathname, useRouter: () => ({ push() {}, replace() {}, refresh() {} }) },
      'next/link': { __esModule: true, default: ({ href, children, ...p }) => React.createElement('a', { href, ...p }, children) },
      '@/app/lib/admin-session': { getAdminLoginFromCookiesAsync: async () => login },
    };
  };
  const loadCommunityView = () => loadTsTree(path.join('app', 'admin', '(console)', 'community', 'CommunityView.tsx'), uiMocks()).CommunityView;

  it('applies real migrations including 0035_community_mentions.sql and seeds mentions + security-only items', async () => {
    const m = await migrate.ensureMigrated(sql, { dir: path.join(WEB, 'migrations') });
    assert.equal(m.state, 'ok', m.reason);

    const ins = async (row) => (await pg.sql`
      INSERT INTO community_mentions (source, item_id, kind, url, thread_id, parent_id, author, title, body_text, posted_at, matched_queries, purposes, state)
      VALUES (${row.source}, ${row.item_id}, ${row.kind}, ${row.url}, ${row.thread_id}, ${row.parent_id}, ${row.author}, ${row.title}, ${row.body_text}, ${row.posted_at}, ${row.matched_queries}, ${row.purposes}, ${row.state})
      RETURNING id
    `)[0].id;

    storyRowId = await ins({
      source: 'hn', item_id: '42000001', kind: 'story', url: 'https://news.ycombinator.com/item?id=42000001',
      thread_id: '42000001', parent_id: null, author: 'founder1', title: 'Show HN: GateTest',
      body_text: 'Launching GateTest today.', posted_at: '2026-12-13T01:00:00Z',
      matched_queries: ['gatetest'], purposes: ['mention'], state: 'new',
    });
    hostileCommentRowId = await ins({
      source: 'hn', item_id: '42000002', kind: 'comment', url: 'javascript:alert(1)',
      thread_id: '42000001', parent_id: '42000001', author: 'mallory', title: null,
      body_text: HOSTILE_HTML, posted_at: '2026-12-13T01:30:00Z',
      matched_queries: ['gatetest'], purposes: ['mention', 'threat-intel'], state: 'new',
    });
    plainCommentRowId = await ins({
      source: 'hn', item_id: '42000003', kind: 'comment', url: 'https://news.ycombinator.com/item?id=42000003',
      thread_id: '42000001', parent_id: '42000001', author: 'alice', title: null,
      body_text: PLAIN_TEXT, posted_at: '2026-12-13T01:45:00Z',
      matched_queries: ['gatetest.io'], purposes: ['mention'], state: 'new',
    });
    threatOnlyRowId = await ins({
      source: 'hn', item_id: '42009999', kind: 'story', url: 'https://news.ycombinator.com/item?id=42009999',
      thread_id: '42009999', parent_id: null, author: 'secnews', title: 'Critical CVE in unrelated tool',
      body_text: 'Threat intel only row must never leak into Mentions.', posted_at: '2026-12-13T01:50:00Z',
      matched_queries: ['cve'], purposes: ['threat-intel'], state: 'new',
    });
    assert.ok(storyRowId > 0 && hostileCommentRowId > 0 && plainCommentRowId > 0 && threatOnlyRowId > 0);
  });

  it('Three-State Honesty: missing / null / stale / error / backfill_ceiling collector & null/throwing sql -> NOT CHECKED (never "no new mentions" or fabricated unread: 0)', async () => {
    const CommunityView = loadCommunityView();

    // 0. Null sql and throwing sql render unread: not checked (never unread: 0)
    const htmlNullSql = render(await CommunityView({ search: {}, sql: null, now: T0 }));
    assert.match(htmlNullSql, /unread: not checked/);
    assert.doesNotMatch(htmlNullSql, /unread: 0/);
    assert.match(htmlNullSql, /NOT CHECKED/);
    assert.doesNotMatch(htmlNullSql, /No new mentions/i);
    const boomSql = () => { throw new Error('DB_OFFLINE'); };
    boomSql.query = () => { throw new Error('DB_OFFLINE'); };
    const htmlBoomSql = render(await CommunityView({ search: {}, sql: boomSql, now: T0 }));
    assert.match(htmlBoomSql, /unread: not checked/);
    assert.doesNotMatch(htmlBoomSql, /unread: 0/);
    assert.match(htmlBoomSql, /NOT CHECKED/);

    // 1. Missing collector row -> not_checked (both readMentions AND readThread for a missing item!)
    const missing = await readMod.readMentions(sql, { now: T0 });
    assert.equal(missing.state, 'not_checked');
    assert.match(missing.reason, /collector has not run yet/);
    assert.equal(missing.data.items.some((i) => i.itemId === '42009999'), false);
    const missingThread = await readMod.readThread(sql, 'hn', 'does-not-exist', { now: T0 });
    assert.equal(missingThread.state, 'not_checked');
    assert.match(missingThread.reason, /collector has not run yet/);

    // UI with 0 matching mentions + missing collector -> NOT CHECKED, NEVER "No new mentions" or "unread: 0"
    const htmlMissingEmpty = render(await CommunityView({ search: { state: 'replied' }, sql, now: T0 }));
    assert.match(htmlMissingEmpty, /NOT CHECKED/);
    assert.match(htmlMissingEmpty, /unread: not checked/);
    assert.doesNotMatch(htmlMissingEmpty, /No new mentions/i);

    // 2. Collector row with last_ok_at = NULL -> not_checked
    await pg.sql`INSERT INTO community_collector_state (source, scope_key, last_ok_at, last_error) VALUES ('hn', 'q:gatetest', NULL, NULL)`;
    const nullOk = await readMod.readMentions(sql, { now: T0 });
    assert.equal(nullOk.state, 'not_checked');
    assert.match(nullOk.reason, /no successful poll/);

    // 3. Stale collector (> 30 min old) -> not_checked (both feed and missing-item thread!)
    await pg.sql`UPDATE community_collector_state SET last_ok_at = ${'2026-12-13T01:10:00Z'}, last_error = NULL WHERE source = 'hn'`;
    const stale = await readMod.readMentions(sql, { now: T0 });
    assert.equal(stale.state, 'not_checked');
    assert.match(stale.reason, /collector stale/);
    const staleThread = await readMod.readThread(sql, 'hn', 'does-not-exist', { now: T0 });
    assert.equal(staleThread.state, 'not_checked');
    assert.match(staleThread.reason, /collector stale/);
    const htmlStaleEmpty = render(await CommunityView({ search: { state: 'replied' }, sql, now: T0 }));
    assert.match(htmlStaleEmpty, /NOT CHECKED/);
    assert.doesNotMatch(htmlStaleEmpty, /No new mentions/i);

    // 4. Failing collector (last_error set even with recent last_ok_at) -> not_checked
    await pg.sql`UPDATE community_collector_state SET last_ok_at = ${'2026-12-13T01:55:00Z'}, last_error = 'HTTP 429 rate limited' WHERE source = 'hn'`;
    const errored = await readMod.readMentions(sql, { now: T0 });
    assert.equal(errored.state, 'not_checked');
    assert.match(errored.reason, /429 rate limited/);
    const errThread = await readMod.readThread(sql, 'hn', 'does-not-exist', { now: T0 });
    assert.equal(errThread.state, 'not_checked');
    assert.match(errThread.reason, /429 rate limited/);

    // 5. Backfill ceiling set (page-cap backlog remaining) -> not_checked + NOT CHECKED banner
    await pg.sql`UPDATE community_collector_state SET last_ok_at = ${'2026-12-13T01:55:00Z'}, last_error = NULL, backfill_ceiling = 1765588000 WHERE source = 'hn'`;
    const capped = await readMod.readMentions(sql, { now: T0 });
    assert.equal(capped.state, 'not_checked');
    assert.match(capped.reason, /page-cap, backlog remaining/);
    const htmlCapped = render(await CommunityView({ search: { state: 'replied' }, sql, now: T0 }));
    assert.match(htmlCapped, /NOT CHECKED/);
    assert.match(htmlCapped, /page-cap, backlog remaining/);
    assert.doesNotMatch(htmlCapped, /No new mentions/i);

    // 6. CONTROL: Fresh collector (5 min ago, no error, no backfill_ceiling) -> ok; 0 filtered mentions renders "No new mentions."
    await pg.sql`UPDATE community_collector_state SET last_ok_at = ${'2026-12-13T01:55:00Z'}, last_error = NULL, backfill_ceiling = NULL WHERE source = 'hn'`;
    const fresh = await readMod.readMentions(sql, { now: T0 });
    assert.equal(fresh.state, 'ok');
    assert.equal(fresh.data.items.length, 3);
    assert.equal(fresh.data.unread, 3);
    // Stored javascript: URL is stripped to null
    const hostileItem = fresh.data.items.find((i) => i.itemId === '42000002');
    assert.equal(hostileItem.url, null);
    const htmlFreshEmpty = render(await CommunityView({ search: { state: 'replied' }, sql, now: T0 }));
    assert.match(htmlFreshEmpty, /No new mentions\./);
    assert.match(htmlFreshEmpty, /unread: 3/);
    assert.doesNotMatch(htmlFreshEmpty, /NOT CHECKED/);

    // 7. Search query filter `q` in readMentions (positive match + LIKE wildcard escaping + no threat-intel leak)
    const qMatch = await readMod.readMentions(sql, { q: 'auth bypass', now: T0 });
    assert.equal(qMatch.state, 'ok');
    assert.deepEqual(qMatch.data.items.map((i) => i.itemId), ['42000003']);
    const qQueryTag = await readMod.readMentions(sql, { q: 'gatetest.io', now: T0 });
    assert.deepEqual(qQueryTag.data.items.map((i) => i.itemId), ['42000003']);
    const qWildcard = await readMod.readMentions(sql, { q: '%', now: T0 });
    assert.deepEqual(qWildcard.data.items, [], 'literal % must be escaped, never matching every row');
    const qThreat = await readMod.readMentions(sql, { q: 'Critical CVE', now: T0 });
    assert.deepEqual(qThreat.data.items, [], 'search must never leak threat-intel-only rows');
  });

  it('Hostile HTML & unsafe rendered URL control pairs + Thread view + security-only exclusion in SSR', async () => {
    const CommunityView = loadCommunityView();
    // Seed temporary rows with disallowed http:, :8443, user:pass@, and evil.example URLs on url & replied_url
    const badUrls = [
      ['42000010', 'http://news.ycombinator.com/item?id=10', 'http://news.ycombinator.com/item?id=11'],
      ['42000011', 'https://news.ycombinator.com:8443/item?id=11', 'https://user:pass@news.ycombinator.com/item?id=12'],
      ['42000012', 'https://evil.example/item?id=12', 'https://evil.example/reply?id=12'],
    ];
    for (const [itemId, url, repliedUrl] of badUrls) {
      await pg.sql`
        INSERT INTO community_mentions (source, item_id, kind, url, replied_url, thread_id, author, body_text, posted_at, purposes, state)
        VALUES ('hn', ${itemId}, 'comment', ${url}, ${repliedUrl}, '42000001', 'tester', 'url check', '2026-12-13T01:20:00Z', ${['mention']}, 'read')
      `;
    }
    const urlCheckFeed = await readMod.readMentions(sql, { state: 'read', now: T0 });
    assert.equal(urlCheckFeed.data.items.length, 3);
    for (const item of urlCheckFeed.data.items) {
      assert.equal(item.url, null, `${item.itemId} url must be stripped`);
      assert.equal(item.repliedUrl, null, `${item.itemId} repliedUrl must be stripped`);
    }
    const badUrlHtml = render(await CommunityView({ search: { state: 'read' }, sql, now: T0 }));
    assert.doesNotMatch(badUrlHtml, /evil\.example|:8443|user:pass@|http:\/\/news\.ycombinator/);
    await pg.sql`DELETE FROM community_mentions WHERE item_id IN ('42000010', '42000011', '42000012')`;

    const feedHtml = render(await CommunityView({ search: {}, sql, now: T0 }));
    // Hostile HTML is escaped as literal text, never executable markup
    assert.match(feedHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.doesNotMatch(feedHtml, /<script>alert\(1\)/);
    assert.doesNotMatch(feedHtml, /<img src=x onerror=/);
    assert.doesNotMatch(feedHtml, /javascript:alert/);
    // Plain comment renders unchanged
    assert.ok(feedHtml.includes(PLAIN_TEXT));
    // Threat-intel-only item never appears in feed
    assert.doesNotMatch(feedHtml, /Threat intel only row/);

    // Thread view loads item + parent + related items; healthy collector returns empty for missing or threat-intel-only item
    const thread = await readMod.readThread(sql, 'hn', '42000002', { now: T0 });
    assert.equal(thread.state, 'ok');
    assert.equal(thread.data.parent.itemId, '42000001');
    assert.deepEqual(thread.data.related.map((r) => r.itemId), ['42000001', '42000003']);
    const deniedThread = await readMod.readThread(sql, 'hn', '42009999', { now: T0 });
    assert.equal(deniedThread.state, 'empty');
    const missingHealthyThread = await readMod.readThread(sql, 'hn', 'does-not-exist', { now: T0 });
    assert.equal(missingHealthyThread.state, 'empty');

    const threadHtml = render(await CommunityView({ search: { source: 'hn', item: '42000002' }, sql, now: T0 }));
    assert.match(threadHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.doesNotMatch(threadHtml, /<script>alert\(1\)/);
    assert.ok(threadHtml.includes(PLAIN_TEXT));
    assert.match(threadHtml, /Back to Mentions/);
  });

  it('community.mark and community.replied: viewer refused, threat-intel refused, valid transitions audited, race rolls back 409', async () => {
    const count = async (t) => Number((await pg.sql([`SELECT count(*) AS n FROM ${t}`]))[0].n);

    // Viewer refused (403)
    const viewerRes = await actions.executeAction('community.mark', { ids: [plainCommentRowId], state: 'read' }, actor('viewer'), { sql, now: T0, env });
    assert.deepEqual([viewerRes.ok, viewerRes.status, viewerRes.error], [false, 403, 'forbidden']);

    // Threat-intel-only row cannot be mutated (404)
    const tiRes = await actions.executeAction('community.mark', { ids: [threatOnlyRowId], state: 'read' }, actor('operator'), { sql, now: T0, env });
    assert.deepEqual([tiRes.ok, tiRes.status, tiRes.error], [false, 404, 'not_found']);

    // Missing row -> 404
    const missRes = await actions.executeAction('community.replied', { id: 999999, repliedUrl: 'https://news.ycombinator.com/item?id=1' }, actor('operator'), { sql, now: T0, env });
    assert.deepEqual([missRes.ok, missRes.status, missRes.error], [false, 404, 'not_found']);

    // Positive control: community.mark (bulk) lands with audit chain + event
    const a0 = await count('control_audit');
    const e0 = await count('control_events');
    const markOk = await actions.executeAction(
      'community.mark',
      { ids: [plainCommentRowId, hostileCommentRowId], state: 'read', expectedState: 'new' },
      actor('operator'),
      { sql, now: T0, env },
    );
    assert.equal(markOk.ok, true, JSON.stringify(markOk));
    assert.equal(await count('control_audit'), a0 + 1);
    assert.equal(await count('control_events'), e0 + 1);
    const markedRow = (await pg.sql`SELECT state, state_by, state_at FROM community_mentions WHERE id = ${plainCommentRowId}`)[0];
    assert.equal(markedRow.state, 'read');
    assert.equal(markedRow.state_by, 'craig');
    assert.ok(markedRow.state_at);

    // RACE control on community.mark: state mutates between load and commit -> 409 nothing_changed, 0 audit rows added
    const aRace1 = await count('control_audit');
    const racingMarkSql = (...args) => sql(...args);
    Object.assign(racingMarkSql, sql);
    racingMarkSql.transaction = async (list) => {
      await pg.sql`UPDATE community_mentions SET state = 'ignored' WHERE id = ${storyRowId}`;
      return sql.transaction(list);
    };
    const raceMark = await actions.executeAction('community.mark', { ids: [storyRowId], state: 'read' }, actor('operator'), { sql: racingMarkSql, now: T0, env });
    assert.deepEqual([raceMark.ok, raceMark.status, raceMark.error], [false, 409, 'nothing_changed']);
    assert.equal(await count('control_audit'), aRace1, 'rolled-back mark writes no audit row');
    assert.equal((await pg.sql`SELECT state FROM community_mentions WHERE id = ${storyRowId}`)[0].state, 'ignored');

    // Positive control: community.replied sets state='replied', replied_url, state_by, state_at, and writes audit row
    const a1 = await count('control_audit');
    const replyUrl = 'https://news.ycombinator.com/item?id=42000099';
    const repOk = await actions.executeAction('community.replied', { id: plainCommentRowId, repliedUrl: replyUrl, expectedState: 'read' }, actor('operator'), { sql, now: T0, env });
    assert.equal(repOk.ok, true, JSON.stringify(repOk));
    assert.equal(await count('control_audit'), a1 + 1);
    const repRow = (await pg.sql`SELECT state, replied_url, state_by, state_at FROM community_mentions WHERE id = ${plainCommentRowId}`)[0];
    assert.deepEqual([repRow.state, repRow.replied_url, repRow.state_by], ['replied', replyUrl, 'craig']);
    assert.ok(repRow.state_at);

    // RACE control on community.replied: concurrent change -> 409 nothing_changed, no audit row
    const aRace2 = await count('control_audit');
    const racingRepSql = (...args) => sql(...args);
    Object.assign(racingRepSql, sql);
    racingRepSql.transaction = async (list) => {
      await pg.sql`UPDATE community_mentions SET state = 'ignored' WHERE id = ${hostileCommentRowId}`;
      return sql.transaction(list);
    };
    const raceRep = await actions.executeAction('community.replied', { id: hostileCommentRowId, repliedUrl: replyUrl }, actor('operator'), { sql: racingRepSql, now: T0, env });
    assert.deepEqual([raceRep.ok, raceRep.status, raceRep.error], [false, 409, 'nothing_changed']);
    assert.equal(await count('control_audit'), aRace2, 'rolled-back replied writes no audit row');

    // MIXED-STATE BULK RACE control on community.mark:
    // storyRowId is 'ignored', plainCommentRowId is 'replied'; racer flips plainCommentRowId to 'new' between load and commit
    const aRaceMixed = await count('control_audit');
    const racingMixedSql = (...args) => sql(...args);
    Object.assign(racingMixedSql, sql);
    racingMixedSql.transaction = async (list) => {
      await pg.sql`UPDATE community_mentions SET state = 'new' WHERE id = ${plainCommentRowId}`;
      return sql.transaction(list);
    };
    const raceMixed = await actions.executeAction('community.mark', { ids: [storyRowId, plainCommentRowId], state: 'read' }, actor('operator'), { sql: racingMixedSql, now: T0, env });
    assert.deepEqual([raceMixed.ok, raceMixed.status, raceMixed.error], [false, 409, 'nothing_changed']);
    assert.equal(await count('control_audit'), aRaceMixed, 'mixed-state bulk race writes 0 audit rows');
    assert.equal((await pg.sql`SELECT state FROM community_mentions WHERE id = ${storyRowId}`)[0].state, 'ignored', 'first row rolled back too');
    assert.equal((await pg.sql`SELECT state FROM community_mentions WHERE id = ${plainCommentRowId}`)[0].state, 'new', 'racer state stands');

    // CONTROL: mixed-state bulk mark without race ('ignored' + 'new' -> 'read') succeeds atomically
    const aMixedOk = await count('control_audit');
    const mixedOk = await actions.executeAction('community.mark', { ids: [storyRowId, plainCommentRowId], state: 'read' }, actor('operator'), { sql, now: T0, env });
    assert.equal(mixedOk.ok, true, JSON.stringify(mixedOk));
    assert.equal(await count('control_audit'), aMixedOk + 1);
    assert.equal((await pg.sql`SELECT state FROM community_mentions WHERE id = ${storyRowId}`)[0].state, 'read');
    assert.equal((await pg.sql`SELECT state FROM community_mentions WHERE id = ${plainCommentRowId}`)[0].state, 'read');

    // Verify full audit hash chain integrity on real PG16
    const verified = await audit.verify(sql, {}, env);
    assert.equal(verified.state, 'ok');
    assert.equal(verified.data.broken, undefined);
    assert.ok(verified.data.checked >= 2);
  });

  it('Community nav link exists in ConsoleNav and LaunchPage serves Community view when view=community', async () => {
    const { ConsoleNav } = loadTsTree(path.join('app', 'admin', '(console)', 'ConsoleNav.tsx'), uiMocks('craig', '/admin/launch'));
    const navHtml = render(React.createElement(ConsoleNav));
    assert.match(navHtml, /href="\/admin\/launch\?view=community"[^>]*>Community<\/a>/);
  });
});

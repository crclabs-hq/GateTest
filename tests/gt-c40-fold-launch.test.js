'use strict';

/**
 * ADR-038 Stage 5 (GT-C.40): Fold /admin/launch into Community as a saved view.
 * Real PG16 + real React SSR control pair:
 *  - A reply on the watched launch story (thread_id = '43210000') that NEVER names GateTest
 *    APPEARS in the /admin/launch saved view.
 *  - A mention from a different thread (thread_id = '99999999') is EXCLUDED from the Launch
 *    saved view and APPEARS in the full Community Mentions feed (?view=community).
 *  - ADR-015 A18 action table updated in the same PR.
 */

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startLocalPg } = require('./helpers/pg-local');
const { createSql, closePools } = require('../website/app/lib/db-driver');
const { loadControl, ROOT, WEB } = require('./control-harness');
const { loadTsTree } = require('./helpers/load-ts-tree');

const React = require(path.join(WEB, 'node_modules', 'react'));
const { renderToStaticMarkup: render } = require(path.join(WEB, 'node_modules', 'react-dom', 'server.node.js'));

const readMod = loadControl('app/lib/control/read/community.ts');
const migrate = loadControl('app/lib/control/migrate.ts');
const T0 = new Date('2026-12-13T05:30:00Z');

describe('GT-C.40 ADR-015 A18 doc sync', () => {
  it('updates ADR-015 action table and revision note for launch.poll retirement and launch.draft -> community.draft rename', () => {
    const adr15 = fs.readFileSync(path.join(ROOT, 'docs/plans/ADR-015-admin-and-onboarding-rebuild.md'), 'utf8');
    assert.match(adr15, /Revision 9, 2026-12-13.*GT-C\.40/);
    assert.match(adr15, /\| `community\.draft` \(renamed from `launch\.draft`; `launch\.poll` retired/);
  });
});

const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# gt-c40-fold-launch (PG16): ${skip}\n`);
const required = process.env.GATETEST_REQUIRE_PG === '1';
const pgSuite = !skip
  ? describe
  : (name) => (required ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); }) : it(name, { skip }, () => {}));

pgSuite('GT-C.40 real PG16 + SSR launch saved-view control pair', () => {
  const prevDbUrl = process.env.DATABASE_URL;
  const prevDriver = process.env.GATETEST_DB_DRIVER;
  let sql = null;
  after(async () => {
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = prevDbUrl;
    if (prevDriver === undefined) delete process.env.GATETEST_DB_DRIVER; else process.env.GATETEST_DB_DRIVER = prevDriver;
    await closePools().catch(() => {});
    if (!skip) pg.stop();
  });

  const uiMocks = () => {
    const thrown = (kind) => (arg) => { throw Object.assign(new Error(kind), { kind, arg }); };
    return {
      'next/headers': { cookies: async () => ({ get: () => undefined }) },
      'next/navigation': { notFound: thrown('notFound'), redirect: thrown('redirect'), usePathname: () => '/admin/launch', useRouter: () => ({ push() {}, replace() {}, refresh() {} }) },
      'next/link': { __esModule: true, default: ({ href, children, ...p }) => React.createElement('a', { href, ...p }, children) },
      '@/app/lib/admin-session': { getAdminLoginFromCookiesAsync: async () => 'craig' },
    };
  };

  it('Launch saved view includes a launch-thread reply that never names GateTest and excludes other threads (control: full Community shows both)', async () => {
    process.env.DATABASE_URL = pg.url;
    process.env.GATETEST_DB_DRIVER = 'pg';
    sql = createSql(pg.url);
    const m = await migrate.ensureMigrated(sql, { dir: path.join(WEB, 'migrations') });
    assert.equal(m.state, 'ok', m.reason);

    // Seed active thread-watch for launch story 43210000 + fresh collector state
    await sql`
      INSERT INTO community_queries (source, kind, query, purpose, enabled)
      VALUES ('hn', 'thread-watch', '43210000', 'mention', TRUE)
    `;
    await sql`
      INSERT INTO community_collector_state (source, scope_key, last_ok_at, last_error)
      VALUES ('hn', 'thread-watch:43210000', '2026-12-13T05:25:00Z', NULL)
    `;

    // 1. Reply on launch thread 43210000 that NEVER mentions the word GateTest
    const UNNAMED_REPLY = 'How does your AST analysis handle monorepo workspaces with pnpm?';
    // 2. Mention on an unrelated thread 99999999
    const OTHER_THREAD_TEXT = 'GateTest worked great on our Rails repo in thread 99999999.';
    await sql`
      INSERT INTO community_mentions (source, item_id, kind, url, thread_id, parent_id, author, body_text, posted_at, matched_queries, purposes, state)
      VALUES
        ('hn', '43210055', 'comment', 'https://news.ycombinator.com/item?id=43210055', '43210000', '43210000', 'curious_dev',
         ${UNNAMED_REPLY}, '2026-12-13T05:20:00Z', ${['thread-watch:43210000']}, ${['mention']}, 'new'),
        ('hn', '99999901', 'comment', 'https://news.ycombinator.com/item?id=99999901', '99999999', '99999999', 'other_dev',
         ${OTHER_THREAD_TEXT}, '2026-12-13T05:22:00Z', ${['gatetest']}, ${['mention']}, 'new')
    `;

    assert.equal(await readMod.readLaunchThreadId(sql), '43210000');

    // Launch saved view: includes unnamed launch-thread reply, excludes unrelated thread 99999999
    const { CommunityView } = loadTsTree(path.join('app', 'admin', '(console)', 'community', 'CommunityView.tsx'), uiMocks());
    const launchHtml = render(await CommunityView({ search: {}, savedView: 'launch', sql, now: T0 }));
    assert.match(launchHtml, /<h1[^>]*>Launch<\/h1>/);
    assert.match(launchHtml, /thread 43210000/);
    assert.ok(launchHtml.includes(UNNAMED_REPLY), 'launch-thread reply that never names GateTest MUST appear in Launch saved view');
    assert.ok(!launchHtml.includes(OTHER_THREAD_TEXT), 'unrelated thread mention MUST be excluded from Launch saved view');
    assert.match(launchHtml, /Submit sitemap to search engines/);

    // Control: full Community feed (?view=community) shows BOTH items
    const allHtml = render(await CommunityView({ search: { view: 'community' }, sql, now: T0 }));
    assert.match(allHtml, /<h1[^>]*>Community<\/h1>/);
    assert.ok(allHtml.includes(UNNAMED_REPLY));
    assert.ok(allHtml.includes(OTHER_THREAD_TEXT));
  });
});

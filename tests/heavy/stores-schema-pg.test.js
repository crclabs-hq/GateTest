// =============================================================================
// STORES THAT STOPPED CREATING TABLES, ON A REAL POSTGRESQL (ADR-003 stage 3, batches 1 to 3b)
// =============================================================================
// (a) on a database built ONLY by the migration runner, each converted store performs
//     its core write and read, and issues no DDL of its own
// (b) on an EMPTY database (no migrations, no ledger) every store reports
//     schema_not_checked ("schema at 0, needs 1") and creates nothing
// When no PostgreSQL 16+ is installed the suite says NOT CHECKED, never a pass;
// GATETEST_REQUIRE_PG=1 turns that into a failure.
// =============================================================================

'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { startLocalPg } = require('../helpers/pg-local');
const { CONVERTED_STORES } = require('../helpers/ddl-extract');
const { runMigrations } = require('../../website/app/lib/migrate/runner');
const { fromUrl } = require('../../website/app/lib/migrate/adapter');
const gate = require('../../website/app/lib/migrate/require-schema');
const { createSql, closePools } = require('../../website/app/lib/db-driver');

const LIB = path.join(__dirname, '..', '..', 'website', 'app', 'lib');
const lib = (name) => require(path.join(LIB, name));
const MIGRATIONS = path.join(__dirname, '..', '..', 'website', 'migrations', 'schema');
const ENV = { ...process.env, GATETEST_DB_DRIVER: 'pg' };
const DDL = /\b(?:CREATE|ALTER|DROP)\s+(?:UNIQUE\s+)?(?:TABLE|INDEX)\b/i;

const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# stores-schema-pg: ${skip}\n`);
const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip
  ? describe
  : (name) => (required
    ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); })
    : it(name, { skip }, () => {}));

/** A tagged-template sql over database `db` that records every statement it is asked to run. */
function spied(db) {
  const real = createSql(pg.urlFor(db), {}, ENV);
  const texts = [];
  const sql = (strings, ...values) => { texts.push(strings.join('?')); return real(strings, ...values); };
  sql.query = (text, params) => { texts.push(text); return real.query(text, params); };
  sql.texts = texts;
  return sql;
}

/** A TypeScript store that reads its connection from lib/db.ts, loaded with `sql` in its place. */
const tsLib = (rel, sql) => require('../control-harness').loadControl(rel, { 'lib/db.ts': { getDb: () => sql } });

/**
 * A three-state store answers {ok:false} instead of throwing. A not-checked answer becomes the
 * same SchemaNotCheckedError a throwing store raises, so (b) judges every store one way; any
 * other failure fails the test.
 */
function okOrNotChecked(r, okKey = 'ok') {
  const reason = r && (r.reason || r.state || r.error);
  if (r && r[okKey] === false && /schema[ -]not[ -]checked|not_checked/.test(String(reason))) throw new gate.SchemaNotCheckedError(String(reason));
  assert.equal(r && r[okKey], true, `store answered ${JSON.stringify(r)}`);
  return r;
}

/** Converted files with no STORES entry, and where they are proven instead. */
const COVERED_ELSEWHERE = {
  'website/app/api/recipes/route.ts': 'a route, not a store: its table is fix-recipe-store.js\'s (entry below); tests/recipes-route-schema.test.js',
  // Batch 3b: each of these has its own migrate-first heavy test that proves both checks below,
  // (a) on a runner-built database and (b) not checked with zero statements on an empty one.
  'website/app/lib/usage-ledger.js': 'tests/heavy/usage-ledger-pg.test.js',
  'website/app/lib/secrets/store-pg.js': 'tests/heavy/secrets-store-pg.test.js',
  'website/app/lib/admin-session-store.ts': 'tests/heavy/admin-session-store-pg.test.js',
  'lib/rate-limit.js': 'tests/heavy/limiter-namespaces-real-postgres.test.js (a repo-root lib, not under website/app/lib)',
  'website/app/api/web/scan/runtime-callback/route.ts': 'a route, not a store: it shaped scan_queue (scan-queue-store.js entry below); tests/scan-queue-routes-schema.test.js',
  'website/app/api/db/init/route.ts': 'a route, not a store: delegates schema init to runMigrations (ADR-003 stage 4, PR #11539); proven below and in tests/bundle-w2-estate-dbinit-forensic.test.js',
  'website/app/lib/control/migrate-core.js': 'migration bridge, not a store: delegates to website/app/lib/migrate/runner.js (GT-4.3 unified schema_migrations); proven in tests/heavy/console-migrate-pg.test.js',
};

/** Each converted store (keyed by its path under website/app/lib): a core write, then a read that must see it. */
const STORES = {
  'notify-store.js': async (sql) => {
    const s = lib('notify-store');
    await s.addSignup(sql, { email: 'Reader@Example.com', topic: 'pentest' });
    assert.deepEqual((await s.listSignups(sql, 'pentest')).map((r) => r.email), ['reader@example.com']);
    assert.deepEqual(await s.removeSignup(sql, { email: 'reader@example.com', topic: 'pentest' }), { ok: true, removed: true });
  },
  'maintenance-runs.js': async (sql) => {
    const s = lib('maintenance-runs');
    assert.equal(await s.claimRun(sql, 'job-a'), true);
    await s.finishRun(sql, 'job-a', { status: 'ok', detail: { n: 1 } });
    assert.equal(await s.claimRun(sql, 'job-a'), false, 'ok within the day is not due');
    const [row] = await sql`SELECT last_status FROM maintenance_runs WHERE job = 'job-a'`;
    assert.equal(row.last_status, 'ok');
  },
  'fixes-store.js': async (sql) => {
    const s = lib('fixes-store');
    // listFixes / getFixStats serve PUBLIC repositories only (privacy follow-up): a repo is public when its newest
    // scan states so. fx/pub has a public scan (the positive); fx/priv has a private scan and fx/unk none (the controls).
    const scans = lib('scan-history-store');
    const scan = (repo, visibility) => scans.saveScanResult({ sql, repoUrl: `https://github.com/${repo}`, tier: 'quick', totalIssues: 0, totalModules: 1, visibility, visibilityObservedAt: new Date().toISOString() });
    await scan('fx/pub', 'public');
    await scan('fx/priv', 'private');
    for (const repoName of ['fx/pub', 'fx/priv', 'fx/unk']) await s.recordFix({ sql, repoName, prUrl: `https://example.test/${repoName}/pull/1`, errorsFixed: 2, modulesFired: ['lint'] });
    const listed = await s.listFixes({ sql });
    assert.equal(listed.fixes.length, 1, 'only the public repository\'s fix is listed');
    assert.equal(listed.pagination.total, 1);
    assert.equal((await s.getFixStats({ sql })).total_fixes, 1);
    assert.equal((await s.getFixStats({ sql })).unique_repos, 1);
  },
  'fix-registry-store.js': async (sql) => {
    const s = lib('fix-registry-store');
    await s.recordFix(sql, { repoName: 'o/r', prUrl: 'https://example.test/pull/2', modulesFired: ['lint'] });
    assert.equal((await s.listPublicFixes(sql)).length, 1);
    assert.equal(Number(await s.countPublicFixes(sql)), 1);
    await s.optOutRepo(sql, 'o/r');
    assert.equal(Number(await s.countPublicFixes(sql)), 0, 'an opted-out repo leaves the public count');
  },
  'dissent-store.js': async (sql) => {
    const s = lib('dissent-store');
    await s.ensureDissentTable(sql);
    await s.recordDissent({ sql, repoUrl: 'https://github.com/o/r', module: 'lint', patternHash: 'p1', kind: s.DISSENT_KINDS.FALSE_POSITIVE, reviewer: 'alice' });
    assert.equal((await s.aggregateDissentByModulePattern({ sql }))[0].dissent_count, 1);
    assert.equal((await s.listDissentForRepo({ sql, repoUrl: 'https://github.com/o/r' })).length, 1);
  },
  'module-confidence.js': async (sql) => {
    const s = lib('module-confidence');
    await s.ensureModuleConfidenceTable(sql);
    await s.upsertModuleConfidence({ sql, module: 'lint', patternHash: 'p1', score: 0.42, dissentCount: 3 });
    const got = await s.getConfidenceScore({ sql, module: 'lint', patternHash: 'p1' });
    assert.equal(Number(got.score), 0.42);
  },
  'suppression-command.js': async (sql) => {
    const s = lib('suppression-command');
    assert.equal(await s.recordSuppression(sql, { repository: 'o/r', rule: 'security:x', actor: 'a', prNumber: 3 }), true);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM rule_suppressions`)[0].n, 1);
  },
  'fix-recipe-store.js': async (sql) => {
    const s = lib('fix-recipe-store');
    const args = { sql, module: 'lint', issue: 'unused variable x', filePath: 'a.js' };
    await s.recordRecipe({ ...args, beforeContent: 'var x = 1;\n', afterContent: '\n', confidenceDelta: 0.4 });
    assert.ok(await s.lookupRecipe(args), 'the recorded recipe is found');
    assert.equal(Number((await s.getRecipeStats(sql)).total_recipes), 1);
  },
  // ---- batch 2 ----
  'adoption-events.js': async (sql) => {
    const s = lib('adoption-events');
    okOrNotChecked(await s.recordAdoptionEvent({ event: 'playground', channel: 'cli' }, { sql }), 'recorded');
    const w = await s.weeklyAdoption({}, { sql });
    if (w.state === 'not_checked') throw new gate.SchemaNotCheckedError(w.reason);
    assert.ok(w.weeks.some((x) => x.channels.cli && x.channels.cli.playground >= 1));
  },
  'marketplace-purchase-store.js': async (sql) => {
    const s = lib('marketplace-purchase-store');
    const payload = { action: 'purchased', marketplace_purchase: { account: { login: 'a', type: 'Organization', id: 1 }, plan: { name: 'p', id: 2 }, on_free_trial: false } };
    assert.equal((await s.recordPurchaseEvent(sql, { deliveryId: 'd-1', payload })).inserted, true);
    assert.equal((await s.summarize(sql)).counts.purchased, 1);
  },
  'scan-telemetry-store.ts': async (sql) => {
    const s = tsLib('app/lib/scan-telemetry-store.ts', sql);
    process.env.DATABASE_URL ||= 'postgres://set-for-the-store-guard';
    assert.ok(Array.isArray(okOrNotChecked(await s.readRuleNoiseRows({ days: 7 })).rows));
  },
  'mcp-subscription-store.js': async (sql) => {
    const s = lib('mcp-subscription-store');
    const apiKey = s.generateApiKey();
    await s.upsertMcpSubscription(sql, { stripeSubscriptionId: 'sub_m', apiKey, status: 'active', customerEmail: 'a@b.co' });
    assert.equal((await s.findByApiKey(sql, apiKey)).status, 'active');
  },
  'no-slop-gate-store.js': async (sql) => {
    const s = lib('no-slop-gate-store');
    const apiKey = s.generateApiKey();
    await s.upsertSubscription(sql, { stripeSubscriptionId: 'sub_n', ownerScope: 'acme', apiKey });
    assert.equal((await s.findActiveByKey(sql, apiKey)).ownerScope, 'github.com/acme');
  },
  'installation-store.js': async (sql) => {
    const s = lib('installation-store');
    await s.ensureInstallationsTable(sql);
    await s.persistInstallation({ installationId: '77', accountLogin: 'acme', sql });
    assert.equal((await s.resolveInstallationForOwner({ owner: 'acme', sql })).installationId, '77');
  },
  'scan-fingerprint-store.js': async (sql) => {
    const s = lib('scan-fingerprint-store');
    await s.ensureScanFingerprintTable(sql);
    await s.insertFingerprint({ sql, repoUrl: 'https://x/y', tier: 'quick', fingerprintSignature: 'sig1' });
    assert.equal((await s.findSimilarFingerprints({ sql, fingerprintSignature: 'sig1' })).length, 1);
  },
  'feedback-store.js': async (sql) => {
    const s = lib('feedback-store');
    const id = await s.recordFeedback(sql, { surface: 'web', rating: 'up', ip: '203.0.113.9' });
    assert.ok((await s.listRecentFeedback(sql, 10)).some((r) => String(r.id) === String(id)));
  },
  'noise-dismissals.js': async (sql) => {
    const s = lib('noise-dismissals');
    await s.ensureOwnerColumn(sql); // the entry point handleDismissals asks before any read or write
    const id = await s.insertDismissal(sql, { scanId: 's1', rule: 'security:eval', ownerHash: 'h1' });
    assert.ok(id);
    const [row] = await sql`SELECT owner_hash FROM finding_dismissals WHERE id = ${id}`;
    assert.equal(row.owner_hash, 'h1');
  },
  'release-notifier.js': async (sql) => {
    const s = lib('release-notifier');
    const before = await s.selectRecipients({ sql });
    await sql`INSERT INTO customers (id, email, release_emails_opt_in) VALUES ('c-release', 'release@example.com', TRUE)`;
    assert.deepEqual((await s.selectRecipients({ sql })).filter((e) => !before.includes(e)), ['release@example.com']);
  },
  'scan-history-store.js': async (sql) => {
    const s = lib('scan-history-store');
    await s.saveScanResult({ sql, repoUrl: 'https://github.com/o/r', tier: 'quick', totalIssues: 1, totalModules: 1, modules: [{ name: 'lint', status: 'passed', issues: 1 }] });
    assert.equal((await s.getRepoHistory(sql, 'https://github.com/o/r')).length, 1);
  },
  'medic/store.js': async (sql) => {
    const s = lib('medic/store');
    await s.ensureMedicTables(sql); // the entry point the sweep and /api/medic/status ask first
    await s.recordCaseVerdict(sql, { caseId: 'queue:drain', status: 'fail', reason: 'stuck' });
    assert.equal((await s.readBoard(sql))[0].caseId, 'queue:drain');
    assert.ok(await s.openRun(sql));
  },
  'external-integrations-store.js': async (sql) => {
    process.env.INTEGRATIONS_SECRET ||= 'test-secret-with-at-least-32-characters-long';
    const s = lib('external-integrations-store');
    const repoUrl = 'https://github.com/o/r';
    await s.ensureExternalIntegrationsTable(sql); // the entry point its routes ask first
    await s.connectIntegration({ sql, repoUrl, vendor: 'sentry', orgId: 'org', accessToken: 'tok-1' });
    assert.equal((await s.getIntegrationCredentials({ sql, repoUrl, vendor: 'sentry' })).accessToken, 'tok-1');
    assert.equal((await s.listConnectedVendors({ sql, repoUrl })).length, 1);
  },
  'customer-memory.ts': async (sql) => {
    const m = tsLib('app/lib/customer-memory.ts', sql);
    await m.ensureMemoryTable();
    await m.setValue('a@x.test', 'repo:o/r', 'k', { v: 1 });
    assert.deepEqual((await m.getValue('a@x.test', 'repo:o/r', 'k')).value, { v: 1 });
  },
  'finding-feedback-store.ts': async (sql) => {
    process.env.DATABASE_URL ||= 'postgres://set-for-the-store-guard';
    const f = tsLib('app/lib/finding-feedback-store.ts', sql);
    okOrNotChecked(await f.recordDismissal({ rule: 'sec:eval', scanId: 's1', reason: 'intended' }));
    assert.equal((await f.statsByRule()).find((x) => x.rule === 'sec:eval').totalDismissals, 1);
  },
  // ---- batch 3a ----
  'support/store.js': async (sql) => {
    const s = lib('support/store');
    await s.ensureSupportSchema(sql);
    const id = await s.createConversation(sql, { channel: 'web', now: new Date() });
    await s.appendMessage(sql, { conversationId: id, role: 'user', content: 'hello' });
    assert.equal((await s.historyOf(sql, id)).length, 1);
  },
  'support/inbound.js': async (sql) => {
    await lib('support/store').ensureSupportSchema(sql); // the ledger question; inbound itself answers 503 on a database behind
    const inbound = lib('support/inbound');
    const allow = { check: async () => ({ allowed: true }) };
    const r = await inbound.handleInbound({ rawBody: JSON.stringify({ from: 'a@example.com', subject: 's', text: 't' }), authorization: 'Bearer k', env: { [inbound.INBOUND_ENABLED_ENV]: '1', [inbound.INBOUND_SECRET_ENV]: 'k' }, getSql: () => sql, limiters: { sender: allow, global: allow } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
  },
  'heal/store.js': async (sql) => {
    const s = lib('heal/store');
    await s.ensureHealLogTable(sql);
    const { id } = await s.observeSentryIssue(sql, { sentryIssueId: 'i-1', repoName: 'o/r', errorType: 'TypeError', file: 'a.ts' });
    assert.ok(id);
  },
  'audit-log-store.js': async (sql) => {
    const s = lib('audit-log-store');
    await s.ensureAuditTable(sql);
    assert.deepEqual(await s.listEvents(sql), []);
  },
  'continuous-subscription-store.js': async (sql) => {
    const s = lib('continuous-subscription-store');
    await s.upsertSubscription(sql, { stripeSubscriptionId: 'sub_c', stripeCustomerId: 'cus_c', repoUrl: 'https://github.com/acme/app', status: 'active' });
    assert.equal((await s.findActiveByRepo(sql, 'https://github.com/acme/other')).stripe_subscription_id, 'sub_c', 'org-flat: another repo of the same owner is covered');
  },
  'ops-app/schema.js': async (sql) => {
    await lib('ops-app/schema').ensureSchema(sql);
    // ops-app/schema.js owns only the schema question; its tables are written by ops-app/http.ts.
    await sql`INSERT INTO ops_app_audit (action, outcome) VALUES ('probe', 'ok')`;
    assert.equal((await sql`SELECT outcome FROM ops_app_audit WHERE action = 'probe'`)[0].outcome, 'ok');
  },
  'scan-queue-store.js': async (sql) => {
    const s = lib('scan-queue-store');
    await s.ensureScanQueueTable(sql, { concurrency: 2 });
    const q = await s.enqueueScan({ eventId: 'e1', repository: 'o/r', sha: 'a'.repeat(40), sql });
    assert.equal(q.duplicate, false);
    const out = await s.claimNextJobOutcome(sql, { concurrency: 2 });
    assert.equal(out.job.event_id, 'e1');
    assert.equal((await s.getScanByEventId('e1', sql)).status, 'running');
  },
  'password-auth-store.js': async (sql) => {
    const s = lib('password-auth-store').createStore(sql);
    const c = await s.ensureCustomer('pw-fixture@example.com');
    assert.equal((await s.findCustomerByEmail('pw-fixture@example.com')).id, c.id);
  },
  'admin-lockout.ts': async (sql) => {
    // The lockout answers checked:false instead of throwing (it must refuse a login, not crash it);
    // that answer is turned into the throw both checks expect.
    const prev = process.env.DATABASE_URL;
    process.env.DATABASE_URL = prev || 'postgres://fixture-not-real/x'; // gluecron:allow-secret fixture URL; the sql passed in is the real database
    try {
      const l = tsLib('app/lib/admin-lockout.ts', sql);
      const r = await l.recordFailure('203.0.113.9', 'fixture-ua');
      if (r.checked === false) throw Object.assign(new Error(`schema-not-checked: ${r.unchecked}`), { code: r.unchecked === 'schema_not_checked' ? 'schema_not_checked' : 'unavailable' });
      assert.equal(r.failedCount, 1);
      const c = await l.checkLockout('203.0.113.9');
      assert.equal(c.checked, true);
      assert.equal(c.failedCount, 1);
    } finally {
      if (prev === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = prev;
    }
  },
  'admin-github-profiles.ts': async (sql) => {
    const p = tsLib('app/lib/admin-github-profiles.ts', sql);
    okOrNotChecked(await p.addGitHubProfile('ops', 'ghp_fixture_not_real', 'octo', ['acme']));
    const list = await p.listGitHubProfiles();
    assert.equal(list.ok, true, JSON.stringify(list));
    assert.equal(list.profiles[0].github_login, 'octo');
  },
  'admin-platforms.ts': async (sql) => {
    const p = tsLib('app/lib/admin-platforms.ts', sql);
    okOrNotChecked(await p.addAdminPlatform('acme', 'https://acme.example'));
    assert.deepEqual((await p.listAdminPlatforms()).map((x) => x.github_org), ['acme']);
  },
};

suite('converted stores on a real PostgreSQL', () => {
  after(async () => { gate.useAdapterForTests(null); await closePools(); pg.stop(); });

  it('the test covers exactly the converted stores', () => {
    const files = Object.keys(CONVERTED_STORES).filter((f) => !COVERED_ELSEWHERE[f]);
    const names = files.map((f) => path.relative('website/app/lib', f)).sort();
    assert.deepEqual(Object.keys(STORES).sort(), names);
    assert.deepEqual(Object.keys(COVERED_ELSEWHERE).filter((f) => !CONVERTED_STORES[f]), [], 'a COVERED_ELSEWHERE entry that is not a converted store');
  });

  it('(a) on a database built only by the runner, every store writes and reads with no DDL of its own', async () => {
    assert.equal((await pg.runScript('CREATE DATABASE stores_ok;')).code, 0);
    const adapter = fromUrl(pg.urlFor('stores_ok'), ENV);
    assert.equal((await runMigrations(adapter, MIGRATIONS)).status, 'applied');
    gate.useAdapterForTests(adapter);
    for (const [file, run] of Object.entries(STORES)) {
      const sql = spied('stores_ok');
      await run(sql);
      assert.ok(sql.texts.length > 0, `${file} ran statements`);
      assert.deepEqual(sql.texts.filter((t) => DDL.test(t)), [], `${file} issued DDL`);
    }
  });

  it('(b) on an empty database with no migrations every store is not checked and creates nothing', async () => {
    assert.equal((await pg.runScript('CREATE DATABASE stores_empty;')).code, 0);
    gate.useAdapterForTests(fromUrl(pg.urlFor('stores_empty'), ENV));
    for (const [file, run] of Object.entries(STORES)) {
      const sql = spied('stores_empty');
      await assert.rejects(() => run(sql), (e) => e.code === 'schema_not_checked' && /schema at 0, needs 1|schema-not-checked/.test(e.message), `${file} must be not checked`);
      assert.deepEqual(sql.texts, [], `${file} sent no statement to a database it could not vouch for`);
    }
    const tables = await createSql(pg.urlFor('stores_empty'), {}, ENV).query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'", []);
    assert.deepEqual(tables, [], 'nothing was created');
  });

  it('(c) POST /api/db/init delegates to runMigrations on a real PostgreSQL with zero inline DDL and idempotent re-run', async () => {
    assert.equal((await pg.runScript('CREATE DATABASE db_init_ok;')).code, 0);
    const dbInitSql = createSql(pg.urlFor('db_init_ok'), {}, ENV);
    gate.useAdapterForTests(fromUrl(pg.urlFor('db_init_ok'), ENV));
    const routeMod = require('../control-harness').loadControl('app/api/db/init/route.ts', {
      'lib/admin-guard.ts': { requireAdminRouteAsync: async () => null },
      'lib/db.ts': { getDb: () => dbInitSql },
    });
    const r1 = await routeMod.POST({ headers: new Headers() });
    assert.equal(r1.status, 200);
    const b1 = r1.body;
    assert.equal(b1.ok, true);
    assert.equal(b1.status, 'applied');
    assert.ok(Array.isArray(b1.applied) && b1.applied.length > 0);
    const r2 = await routeMod.POST({ headers: new Headers() });
    assert.equal(r2.status, 200);
    const b2 = r2.body;
    assert.equal(b2.ok, true);
    assert.equal(b2.status, 'current');
  });
});

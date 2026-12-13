'use strict';

/**
 * GT-S.28 / GT-C.6: Canonical hosted paid-pack entitlement reader + hosted scan /
 * license-verify / account-catalog / /packs integration tests against REAL PostgreSQL 16.
 *
 * Control pairs:
 *   1. Entitled account (M&A bundle: tech-dd-license + mergers-dataroom) -> both
 *      pack:tech-dd-license and pack:mergers-dataroom resolve as entitled.
 *   2. Unpaid account / different tenant scope -> NOT CHECKED (zero cross-tenant leak).
 *   3. Revoked (`status='revoked'`) and lapsed (`status='revoked', revoked_reason='lapsed'`)
 *      entitlements -> immediately denied (NOT CHECKED); restoring only restores lapsed.
 *   4. Unknown/non-catalog pack id in account_entitlements -> strictly ignored (canonical
 *      PAID_PACKS filter across reader, /api/v1/license/verify, and /account catalog).
 *   5. DB error or null/invalid sql -> fails CLOSED (`status: 'not_checked'`, never grants).
 *   6. Hosted scan worker (`runWorkerTick`) propagates fail-closed packEntitlements into
 *      `runScan` readOptions and `entitlementMeta` records three-state status honestly.
 *   7. /packs derives checkout/waitlist/contact links from canonical product-catalog.ts
 *      and links entitled/existing accounts to /account (the GT-C.8 customer catalog).
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startLocalPg } = require('./helpers/pg-local');
const {
  PAID_PACK_IDS,
  filterCanonicalPackIds,
  accountScopeForRepo,
  resolveHostedPackEntitlements,
  checkHostedPackEntitlement,
} = require('../website/app/lib/pack-entitlement-reader');
const { entitlementMeta, packEntitlementMeta } = require('../website/app/lib/licensed-entitlement');
const { authenticateLicenseKey } = require('../website/app/lib/license-verify');
const { loadAccountCatalog } = require('../website/app/lib/account-catalog-load');
const { runWorkerTick } = require('../website/app/lib/scan-worker');
const { syncPackAccess } = require('../website/app/lib/pack-lapse');
const entitlementsStore = require('../website/app/lib/account-entitlements-store');
const ful = require('../src/core/account-entitlements');
const { PAID_PACKS } = require('../src/core/paid-packs');
const catalog = require('../website/app/lib/product-catalog.ts');
const mcpStore = require('../website/app/lib/mcp-subscription-store');
const ledger = require('./helpers/schema-ledger');

const ROOT = path.join(__dirname, '..');
const MIGRATIONS = [
  'website/migrations/schema/0001_baseline.sql',
  'website/migrations/schema/0004_stripe_event_ledger.sql',
  'website/migrations/schema/0011_mcp_key_hash.sql',
  'website/migrations/schema/0024_account_entitlements.sql',
  'website/migrations/schema/0025_account_audit_credits.sql',
  'website/migrations/schema/0026_pack_purchase_guards.sql',
  'website/migrations/schema/0027_entitlement_revoked_reason.sql',
  'website/migrations/schema/0028_entitlement_customer.sql',
];
const quiet = { error() {} };
const mcpKey = () => `gtmcp_${'b'.repeat(64)}`;

let pg;
let sql;

before(async () => {
  ledger.at(28);
  pg = startLocalPg();
  if (!pg.available) return;
  sql = pg.sql;
  for (const rel of MIGRATIONS) {
    const raw = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const text = raw.split('--#').map((s) => s.trim()).filter(Boolean).map((s) => (s.endsWith(';') ? s : `${s};`)).join('\n');
    const r = await pg.runScript(text);
    if (r.code !== 0) throw new Error(`${rel}: ${r.err}`);
  }
});

after(() => {
  ledger.reset();
  if (pg && pg.available) pg.stop();
});

const skipNoPg = (t) => {
  if (pg && pg.available) return false;
  if (process.env.GATETEST_REQUIRE_PG === '1') throw new Error(`PostgreSQL required: ${pg && pg.reason}`);
  t.skip(`NOT CHECKED: ${pg && pg.reason}`);
  return true;
};

describe('pack-entitlement-reader canonical registry and fail-closed pure controls', () => {
  it('derives PAID_PACK_IDS directly from src/core/paid-packs.js PAID_PACKS', () => {
    assert.deepEqual([...PAID_PACK_IDS], Object.keys(PAID_PACKS));
    assert.deepEqual(filterCanonicalPackIds(['tech-dd-license', 'bogus-pack', 'toString', 'tech-dd-license', 'mergers-dataroom', null]), [
      'mergers-dataroom',
      'tech-dd-license',
    ]);
  });

  it('derives canonical org scope from hosted repo host + owner/repo', () => {
    assert.equal(accountScopeForRepo('github.com', 'Acme/Widget'), 'github.com/acme');
    assert.equal(accountScopeForRepo('merjax.com', 'org-1/repo'), 'merjax.com/org-1');
    assert.equal(accountScopeForRepo('github.com', 'not-a-repo'), null);
    assert.equal(accountScopeForRepo('github.com', '../evil/repo'), null);
  });

  it('fails closed to not_checked on null/invalid sql or missing scope (never grants)', async () => {
    for (const badSql of [null, undefined, {}, 'not-a-fn']) {
      const res = await resolveHostedPackEntitlements(badSql, 'github.com/acme', { log: quiet });
      assert.equal(res.status, 'not_checked');
      assert.deepEqual(res.entitlements, []);
      assert.deepEqual(res.packIds, []);
      assert.match(res.reason, /not checked:.*unavailable/);

      const chk = await checkHostedPackEntitlement(badSql, 'github.com/acme', 'tech-dd-license', { log: quiet });
      assert.equal(chk.status, 'not_checked');
      assert.equal(chk.entitled, false);
      assert.match(chk.message, /^NOT CHECKED:.*pack:tech-dd-license/);
    }

    const badScope = await resolveHostedPackEntitlements(async () => [{ pack_id: 'tech-dd-license' }], '../etc', { log: quiet });
    assert.equal(badScope.status, 'not_checked');
    assert.deepEqual(badScope.entitlements, []);
    assert.match(badScope.reason, /account scope missing or invalid/);
  });

  it('fails closed to not_checked when sql throws (never silently grants)', async () => {
    const boomSql = async () => { throw new Error('connection refused'); };
    const res = await resolveHostedPackEntitlements(boomSql, 'github.com/acme', { log: quiet });
    assert.equal(res.status, 'not_checked');
    assert.deepEqual(res.entitlements, []);
    assert.match(res.reason, /not checked:.*unavailable/);

    const chk = await checkHostedPackEntitlement(boomSql, 'github.com/acme', 'tech-dd-license', { log: quiet });
    assert.equal(chk.status, 'not_checked');
    assert.equal(chk.entitled, false);
    assert.match(chk.message, /^NOT CHECKED:.*pack:tech-dd-license/);
  });

  it('entitlementMeta carries three-state packEntitlements without breaking existing callers', () => {
    assert.deepEqual(Object.keys(entitlementMeta('full', ['noSlop'])).sort(), ['licensedModules', 'licensedNotChecked']);
    assert.deepEqual(packEntitlementMeta({ status: 'ok', entitlements: ['pack:tech-dd-license'] }), {
      packEntitlements: ['pack:tech-dd-license'],
      packEntitlementsStatus: 'ok',
    });
    const failed = entitlementMeta('full', ['noSlop'], {
      packEntitlements: { status: 'not_checked', entitlements: ['pack:should-never-leak'], reason: 'not checked: entitlement store unavailable' },
    });
    assert.deepEqual(failed.packEntitlements, []);
    assert.equal(failed.packEntitlementsStatus, 'not_checked');
    assert.match(failed.packEntitlementsReason, /not checked/);
  });
});

describe('hosted paid-pack entitlement reader (real PostgreSQL 16)', () => {
  it('entitled M&A bundle account resolves both tech-dd-license and mergers-dataroom; unpaid/other tenant gets NOT CHECKED', async (t) => {
    if (skipNoPg(t)) return;
    const scope = 'github.com/ma-buyer';
    const other = 'github.com/unpaid-tenant';
    const r = await ful.fulfilPackCheckout({
      session: { id: 'cs_s28_ma', subscription: null, metadata: { product: 'pack', sku: 'ma-bundle', account: scope } },
      sql, catalog, env: {}, log: quiet,
    });
    assert.equal(r.status, 200);

    // Positive control: entitled account holds both M&A packs.
    const resolved = await resolveHostedPackEntitlements(sql, scope, { log: quiet });
    assert.equal(resolved.status, 'ok');
    assert.deepEqual(resolved.packIds, ['mergers-dataroom', 'tech-dd-license']);
    assert.deepEqual(resolved.entitlements, ['pack:mergers-dataroom', 'pack:tech-dd-license']);
    assert.equal(resolved.reason, null);

    for (const id of ['tech-dd-license', 'mergers-dataroom']) {
      const chk = await checkHostedPackEntitlement(sql, scope, id, { log: quiet });
      assert.equal(chk.status, 'entitled');
      assert.equal(chk.entitled, true);
      assert.equal(chk.entitlement, `pack:${id}`);
    }

    // Negative control: unpurchased pack on the same account is NOT CHECKED.
    const otherPack = await checkHostedPackEntitlement(sql, scope, 'wordpress-agency', { log: quiet });
    assert.equal(otherPack.status, 'not_checked');
    assert.equal(otherPack.entitled, false);
    assert.match(otherPack.message, /^NOT CHECKED:.*pack:wordpress-agency/);

    // Negative control: different tenant sees zero packs and gets NOT CHECKED (zero cross-tenant leak).
    const stranger = await resolveHostedPackEntitlements(sql, other, { log: quiet });
    assert.equal(stranger.status, 'ok');
    assert.deepEqual(stranger.entitlements, []);
    const strangerChk = await checkHostedPackEntitlement(sql, other, 'tech-dd-license', { log: quiet });
    assert.equal(strangerChk.status, 'not_checked');
    assert.equal(strangerChk.entitled, false);
    assert.match(strangerChk.reason, /does not hold an active entitlement/);
  });

  it('revoked and lapsed rows are immediately denied (NOT CHECKED), while unaffected subscriptions stay entitled', async (t) => {
    if (skipNoPg(t)) return;
    const scope = 'github.com/lifecycle-org';
    await ful.fulfilPackCheckout({
      session: { id: 'cs_s28_rev', subscription: 'sub_s28_rev', metadata: { product: 'pack', sku: 'agency-wp', account: scope } },
      sql, catalog, env: {}, log: quiet,
    });
    await ful.fulfilPackCheckout({
      session: { id: 'cs_s28_lapse', subscription: 'sub_s28_lapse', metadata: { product: 'pack', sku: 'appsec-cloud', account: scope } },
      sql, catalog, env: {}, log: quiet,
    });
    assert.equal((await checkHostedPackEntitlement(sql, scope, 'wordpress-agency', { log: quiet })).entitled, true);
    assert.equal((await checkHostedPackEntitlement(sql, scope, 'polyglot-appsec', { log: quiet })).entitled, true);

    // 1. Final cancellation revokes agency-wp.
    await entitlementsStore.revokeBySubscription(sql, 'sub_s28_rev');
    const revokedChk = await checkHostedPackEntitlement(sql, scope, 'wordpress-agency', { log: quiet });
    assert.equal(revokedChk.status, 'not_checked');
    assert.equal(revokedChk.entitled, false);
    assert.equal((await checkHostedPackEntitlement(sql, scope, 'polyglot-appsec', { log: quiet })).entitled, true, 'other subscription remains active');

    // 2. Lapse (`status='revoked', revoked_reason='lapsed'`) immediately denies appsec-cloud.
    await sql`INSERT INTO stripe_subscription_lifecycle (stripe_subscription_id, status, last_event_at) VALUES ('sub_s28_lapse', 'unpaid', 1700000000) ON CONFLICT (stripe_subscription_id) DO UPDATE SET status = 'unpaid', last_event_at = 1700000000`;
    assert.equal(await syncPackAccess({ subscriptionId: 'sub_s28_lapse', rawStatus: 'unpaid', sql, log: quiet }), true);
    const lapsedChk = await checkHostedPackEntitlement(sql, scope, 'polyglot-appsec', { log: quiet });
    assert.equal(lapsedChk.status, 'not_checked');
    assert.equal(lapsedChk.entitled, false);
    const lapsedRow = (await sql`SELECT status, revoked_reason FROM account_entitlements WHERE stripe_subscription_id = 'sub_s28_lapse' AND pack_id = 'polyglot-appsec'`)[0];
    assert.equal(lapsedRow.status, 'revoked');
    assert.equal(lapsedRow.revoked_reason, 'lapsed');

    // 3. Control: restoring a lapsed subscription restores access cleanly, while the cancelled subscription stays revoked.
    await sql`UPDATE stripe_subscription_lifecycle SET status = 'active', last_event_at = 1700000100 WHERE stripe_subscription_id = 'sub_s28_lapse'`;
    assert.equal(await syncPackAccess({ subscriptionId: 'sub_s28_lapse', rawStatus: 'active', sql, log: quiet }), true);
    assert.equal((await checkHostedPackEntitlement(sql, scope, 'polyglot-appsec', { log: quiet })).entitled, true);
    assert.equal((await checkHostedPackEntitlement(sql, scope, 'wordpress-agency', { log: quiet })).entitled, false);
  });

  it('unknown/non-catalog pack id in DB is ignored by reader, /api/v1/license/verify, and /account catalog', async (t) => {
    if (skipNoPg(t)) return;
    const email = 'filter-check@example.com';
    await entitlementsStore.grantEntitlement(sql, { accountScope: email, packId: 'tech-dd-license', sourceSku: 'tech-dd-license', stripeSessionId: 'cs_s28_valid' });
    await entitlementsStore.grantEntitlement(sql, { accountScope: email, packId: 'unknown-legacy-pack', sourceSku: 'legacy', stripeSessionId: 'cs_s28_bogus' });

    const res = await resolveHostedPackEntitlements(sql, email, { log: quiet });
    assert.equal(res.status, 'ok');
    assert.deepEqual(res.packIds, ['tech-dd-license']);
    assert.deepEqual(res.entitlements, ['pack:tech-dd-license']);

    const unknownChk = await checkHostedPackEntitlement(sql, email, 'unknown-legacy-pack', { log: quiet });
    assert.equal(unknownChk.status, 'not_checked');
    assert.equal(unknownChk.entitled, false);
    assert.match(unknownChk.reason, /unknown audit pack/);

    // /api/v1/license/verify uses the SAME canonical reader: unknown pack id never leaks out.
    const key = mcpKey();
    await mcpStore.upsertMcpSubscription(sql, { stripeSubscriptionId: 'sub_s28_filter', apiKey: key, status: 'active', customerEmail: email });
    const verified = await authenticateLicenseKey(sql, key);
    assert.equal(verified.status, 200);
    assert.deepEqual(verified.body.entitlements, ['pack:tech-dd-license']);

    // /account catalog loader also filters cleanly.
    const view = await loadAccountCatalog(email, { sql, log: quiet });
    assert.equal(view.state, 'ok');
    const ownedIds = view.groups.flatMap((g) => g.items).filter((i) => i.owned).map((i) => i.id);
    assert.deepEqual(ownedIds, ['tech-dd-license']);
  });

  it('runWorkerTick resolves hosted pack entitlements from account_entitlements into runScan readOptions (control pair)', async (t) => {
    if (skipNoPg(t)) return;
    const makeQueue = (repository) => ({
      reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
      claimNextJob: async () => ({
        id: 41, event_id: `evt-${repository}`, repository, sha: 'a'.repeat(40), ref: 'refs/heads/main',
        pull_request_number: 2, attempts: 1, host: 'github', metadata: { repoVisibility: 'private' },
      }),
      markDone: async () => ({ updated: true, stale: false }),
      markFailed: async () => ({ updated: true, stale: false }),
      markNotChecked: async () => ({ updated: true, stale: false }),
    });
    const okResult = { status: 'complete', modules: [], totalModules: 0, completedModules: 0, totalIssues: 0, totalFixed: 0, duration: 1 };

    // Positive control: github.com/ma-buyer holds M&A bundle entitlements.
    const entitledCalls = [];
    await runWorkerTick({
      sql, queueStore: makeQueue('ma-buyer/target-repo'),
      runScan: async (_u, _t, opts) => { entitledCalls.push(opts); return okResult; },
      sendCallback: async () => ({}),
    });
    assert.equal(entitledCalls[0].packEntitlements.status, 'ok');
    assert.deepEqual(entitledCalls[0].packEntitlements.entitlements, ['pack:mergers-dataroom', 'pack:tech-dd-license']);

    // Negative control: unpaid org gets empty entitlements.
    const unpaidCalls = [];
    await runWorkerTick({
      sql, queueStore: makeQueue('unpaid-tenant/target-repo'),
      runScan: async (_u, _t, opts) => { unpaidCalls.push(opts); return okResult; },
      sendCallback: async () => ({}),
    });
    assert.equal(unpaidCalls[0].packEntitlements.status, 'ok');
    assert.deepEqual(unpaidCalls[0].packEntitlements.entitlements, []);

    // Fail-closed control: DB outage on account_entitlements records status='not_checked' with zero entitlements.
    const failingSql = new Proxy(sql, {
      apply: (target, thisArg, args) => (String(args[0] && args[0][0]).includes('account_entitlements')
        ? Promise.reject(new Error('pg unavailable'))
        : Reflect.apply(target, thisArg, args)),
    });
    const errorCalls = [];
    await runWorkerTick({
      sql: failingSql, queueStore: makeQueue('ma-buyer/target-repo'),
      runScan: async (_u, _t, opts) => { errorCalls.push(opts); return okResult; },
      sendCallback: async () => ({}),
    });
    assert.equal(errorCalls[0].packEntitlements.status, 'not_checked');
    assert.deepEqual(errorCalls[0].packEntitlements.entitlements, []);
  });
});

describe('/packs catalog integration links cleanly to /account without dead-end checkout URLs', () => {
  it('routes checkout-enabled SKUs to /account, links existing pack holders to /account, and never emits 404 /account/catalog or /checkout?sku=', () => {
    const page = fs.readFileSync(path.join(ROOT, 'website/app/packs/page.tsx'), 'utf8');
    const plate = fs.readFileSync(path.join(ROOT, 'website/app/packs/PackPlate.tsx'), 'utf8');
    assert.match(page, /sale === "checkout"[\s\S]*href: "\/account"/);
    assert.match(plate, /href="\/account"/);
    assert.doesNotMatch(page, /\/account\/catalog|\/checkout\?sku=/);
    assert.doesNotMatch(plate, /\/account\/catalog|\/checkout\?sku=/);
  });
});

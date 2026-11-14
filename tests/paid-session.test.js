'use strict';

/**
 * A paid checkout session is bound to what it was bought for (paid-session.js), a
 * customer's repository credential is never the server's own token
 * (customer-repo-credential.ts), and the paid full web/WordPress report is unlocked
 * only by the matching tier for the matching site (full-report-auth-core.js).
 * Pure library tests; the routes are driven in tests/paid-session-routes.test.js and
 * the atomic claim on a real PostgreSQL in tests/heavy/paid-session-claims-pg.test.js.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { decidePaidSession, canonicalRepo, canonicalSiteHost } = require('../website/app/lib/paid-session.js');
const claims = require('../website/app/lib/paid-session-claims.js');
const { resolveFullReportAccess } = require('../website/app/lib/full-report-auth-core.js');
const ledger = require('./helpers/schema-ledger');
const { installTsRequire } = require('./helpers/route-harness');

const paid = (over = {}) => ({ paid: true, tier: 'scan_fix', repoUrl: 'https://github.com/Acme/Widgets', ...over });

describe('decidePaidSession: repository', () => {
  it('allows the repository the session was bought for, however it is written', () => {
    for (const asked of ['https://github.com/Acme/Widgets', 'https://github.com/acme/widgets.git', 'github.com/ACME/widgets/', 'https://GitHub.com/acme/widgets/tree/main']) {
      const d = decidePaidSession({ capability: 'fix', session: paid(), target: { repoUrl: asked } });
      assert.equal(d.ok, true, asked);
      assert.equal(d.targetKey, 'github.com/acme/widgets');
    }
  });

  it('refuses a session for repository A on repository B (control: the same session passes on A)', () => {
    const on = (repoUrl) => decidePaidSession({ capability: 'fix', session: paid(), target: { repoUrl } });
    assert.equal(on('https://github.com/acme/widgets').ok, true);
    assert.deepEqual([on('https://github.com/acme/other').reason, on('https://github.com/mallory/widgets').reason], ['target_mismatch', 'target_mismatch']);
  });

  it('compares whole segments: a prefix, a suffix, another host or a URL that merely contains it is refused', () => {
    const asked = (repoUrl) => decidePaidSession({ capability: 'fix', session: paid(), target: { repoUrl } }).reason;
    assert.equal(asked('https://github.com/acme/widgets-evil'), 'target_mismatch');
    assert.equal(asked('https://github.com/acme/widget'), 'target_mismatch');
    assert.equal(asked('https://gluecron.com/acme/widgets'), 'target_mismatch');
    assert.equal(asked('https://evil.example/github.com/acme/widgets'), 'target_mismatch');
    assert.equal(asked('https://github.com.evil.example/acme/widgets'), 'target_mismatch');
  });

  it('refuses a session whose metadata does not say what it was bought for (missing is not "any")', () => {
    for (const bad of [{ repoUrl: undefined }, { repoUrl: '' }, { repoUrl: 'not a url at all' }, { tier: undefined }, { tier: '' }]) {
      const d = decidePaidSession({ capability: 'fix', session: paid(bad), target: { repoUrl: 'https://github.com/acme/widgets' } });
      assert.equal(d.ok, false, JSON.stringify(bad));
      assert.equal(d.reason, 'metadata_missing');
    }
  });

  it('a schemeless address is bound like a full one, and a schemeless address on the other host is still refused', () => {
    const on = (repoUrl) => decidePaidSession({ capability: 'fix', session: paid({ repoUrl: 'github.com/Acme/Widgets' }), target: { repoUrl } });
    assert.equal(on('https://github.com/acme/widgets').ok, true);
    assert.equal(on('github.com/acme/widgets').ok, true);
    assert.equal(on('gluecron.com/acme/widgets').reason, 'target_mismatch');
    assert.equal(on('git@github.com:acme/widgets').reason, 'target_invalid');
  });

  it('refuses an unpaid session and an unreadable request target', () => {
    assert.equal(decidePaidSession({ capability: 'fix', session: paid({ paid: false }), target: { repoUrl: 'https://github.com/acme/widgets' } }).reason, 'not_paid');
    assert.equal(decidePaidSession({ capability: 'fix', session: paid(), target: { repoUrl: '' } }).reason, 'target_invalid');
  });
});

describe('decidePaidSession: tier', () => {
  const go = (capability, tier) => decidePaidSession({ capability, session: paid({ tier }), target: { repoUrl: 'https://github.com/acme/widgets' } });

  it('fix needs Scan+Fix or Forensic; Quick, Full, a URL tier and a subscription tier are refused', () => {
    assert.equal(go('fix', 'scan_fix').ok, true);
    assert.equal(go('fix', 'nuclear').ok, true);
    for (const t of ['quick', 'full', 'web_scan', 'wp_health', 'continuous', 'mcp', 'bogus']) assert.equal(go('fix', t).reason, 'tier_not_entitled', t);
  });

  it('scan accepts the four repository tiers and refuses the URL tiers', () => {
    for (const t of ['quick', 'full', 'scan_fix', 'nuclear']) assert.equal(go('scan', t).ok, true, t);
    for (const t of ['web_scan', 'wp_health', 'continuous']) assert.equal(go('scan', t).reason, 'tier_not_entitled', t);
  });

  it('an unknown capability is refused, never allowed', () => {
    assert.equal(go('everything', 'nuclear').reason, 'unknown_capability');
  });
});

describe('canonicalisation helpers', () => {
  it('canonicalRepo: exact host, lower-cased owner and name', () => {
    assert.deepEqual(canonicalRepo('HTTPS://GitHub.com/Foo/Bar.git'), { host: 'github.com', owner: 'foo', name: 'bar', key: 'github.com/foo/bar' });
    assert.equal(canonicalRepo('https://github.com/foo'), null);
    assert.equal(canonicalRepo(''), null);
  });
  it('canonicalSiteHost: exact host, scheme and path ignored, non-sites refused', () => {
    assert.equal(canonicalSiteHost('https://Example.com/a/b'), 'example.com');
    assert.equal(canonicalSiteHost('example.com'), 'example.com');
    assert.equal(canonicalSiteHost('http://localhost'), null);
    assert.equal(canonicalSiteHost('ftp://example.com'), null);
  });
});

describe('claims: three-state, never a silent go-ahead', () => {
  beforeEach(() => ledger.at(1));
  afterEach(() => ledger.reset());
  const noSql = async () => { throw new Error('must not run a statement when the schema is behind'); };

  it('schema behind (migration 0003 not applied): not_checked, zero statements', async () => {
    const r = await claims.claim(noSql, { sessionId: 'cs_1', kind: 'fix', targetKey: 'github.com/a/b' });
    assert.equal(r.state, 'not_checked');
    assert.equal(await claims.complete(noSql, { sessionId: 'cs_1', kind: 'fix' }), false);
    assert.equal(await claims.release(noSql, { sessionId: 'cs_1', kind: 'fix' }), false);
  });

  it('a malformed request is refused before any statement, whatever the schema says (control: schema current)', async () => {
    ledger.at(3);
    assert.deepEqual(await claims.claim(noSql, { sessionId: '', kind: 'fix', targetKey: 'x' }), { state: 'refused', reason: 'bad_request' });
    assert.deepEqual(await claims.claim(noSql, { sessionId: 'cs', kind: 'bogus', targetKey: 'x' }), { state: 'refused', reason: 'bad_request' });
    let ran = 0;
    const sql = async () => { ran += 1; return [{ attempts: 1 }]; };
    assert.equal((await claims.claim(sql, { sessionId: 'cs', kind: 'fix', targetKey: 'x' })).state, 'won');
    assert.equal(ran, 1);
  });
});

describe('full report: the matching tier for the matching site', () => {
  const session = (over = {}) => ({ payment_status: 'paid', metadata: { tier: 'web_scan', target_url: 'https://example.com' }, ...over });
  const ask = (capability, s, url) => resolveFullReportAccess({
    isAdmin: false, sessionId: 'cs_x', stripeSecretKey: 'sk_test_x', fetchStripeSession: async () => s, capability, url,
  });

  it('the website tier unlocks the website report for its own site (control)', async () => {
    assert.equal(await ask('full_report_web', session(), 'https://example.com'), true);
    assert.equal(await ask('full_report_web', session(), 'http://EXAMPLE.com/some/page'), true);
    assert.equal(await ask('full_report_wp', session({ metadata: { tier: 'wp_health', target_url: 'https://wp.example.org' } }), 'https://wp.example.org'), true);
  });

  it('a paid Quick or subscription session does not unlock it', async () => {
    for (const tier of ['quick', 'full', 'scan_fix', 'continuous', 'mcp']) {
      assert.equal(await ask('full_report_web', session({ metadata: { tier, target_url: 'https://example.com' } }), 'https://example.com'), false, tier);
    }
  });

  it('a different site does not unlock it, and neither does the other report tier', async () => {
    assert.equal(await ask('full_report_web', session(), 'https://other.example'), false);
    assert.equal(await ask('full_report_web', session(), 'https://example.com.evil.example'), false);
    assert.equal(await ask('full_report_wp', session(), 'https://example.com'), false);
  });

  it('missing metadata, unpaid, or no stated report fails closed', async () => {
    assert.equal(await ask('full_report_web', { payment_status: 'paid' }, 'https://example.com'), false);
    assert.equal(await ask('full_report_web', session({ payment_status: 'unpaid' }), 'https://example.com'), false);
    assert.equal(await ask(undefined, session(), 'https://example.com'), false);
    assert.equal(await ask('full_report_web', session(), undefined), false);
  });
});

describe('customer repository credential: never the server token', () => {
  let resolveCustomerRepoCredential;
  beforeEach(() => {
    installTsRequire();
    ({ resolveCustomerRepoCredential } = require(path.join(__dirname, '..', 'website', 'app', 'lib', 'customer-repo-credential.ts')));
  });
  const target = { owner: 'acme', repo: 'widgets', repoUrl: 'https://github.com/acme/widgets' };
  const deps = (over = {}) => {
    const seen = { installation: 0 };
    return {
      seen,
      readSession: async () => ({ email: 'a@b.co', emailVerified: true, oauthToken: 'gho_customer' }),
      ownsRepo: async () => ({ state: 'owned', via: 'host-permission' }),
      installationToken: async () => { seen.installation += 1; return 'ghs_install'; },
      ...over,
    };
  };

  it('a signed-in customer with push access uses their own OAuth token (control)', async () => {
    assert.deepEqual(await resolveCustomerRepoCredential(target, deps()), { ok: true, token: 'gho_customer', source: 'customer-session' });
  });

  it('a customer linked to an installation on the repository uses the installation token', async () => {
    const d = deps({ ownsRepo: async () => ({ state: 'owned', via: 'installation' }) });
    assert.deepEqual(await resolveCustomerRepoCredential(target, d), { ok: true, token: 'ghs_install', source: 'app-installation' });
  });

  it('refuses with 403 and says what to do when there is no proving credential', async () => {
    const env = process.env.GITHUB_TOKEN; process.env.GITHUB_TOKEN = 'ghp_server_env_token_that_must_not_be_used';
    try {
      const results = [
        await resolveCustomerRepoCredential(target, deps({ readSession: async () => null })),
        await resolveCustomerRepoCredential(target, deps({ readSession: async () => ({ email: 'a@b.co', emailVerified: false, oauthToken: 'gho_x' }) })),
        await resolveCustomerRepoCredential(target, deps({ ownsRepo: async () => ({ state: 'not_owned' }) })),
        await resolveCustomerRepoCredential(target, deps({ ownsRepo: async () => ({ state: 'owned', via: 'installation' }), installationToken: async () => null })),
      ];
      for (const r of results) {
        assert.equal(r.ok, false);
        assert.equal(r.status, 403);
        assert.match(`${r.error} ${r.hint}`, /sign in|install/i);
        assert.doesNotMatch(JSON.stringify(r), /ghp_server_env_token|claude|anthropic/i);
      }
    } finally {
      if (env === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = env;
    }
  });

  it('another git host is a fixed 403 with its own reason, not a retry-later 503, and it asks nothing', async () => {
    let asked = 0;
    const d = deps({ ownsRepo: async () => { asked += 1; return { state: 'not_checked' }; } });
    const r = await resolveCustomerRepoCredential({ owner: 'acme', repo: 'widgets', repoUrl: 'https://gluecron.com/acme/widgets' }, d);
    assert.deepEqual([r.ok, r.status, r.reason], [false, 403, 'host_not_supported']);
    assert.match(r.error, /not available yet for repositories on this git host/);
    assert.equal(asked, 0);
    assert.equal((await resolveCustomerRepoCredential(target, deps({ readSession: async () => null }))).reason, 'no_proving_credential');
  });

  it('ownership that cannot be checked is 503, not a guess', async () => {
    assert.equal((await resolveCustomerRepoCredential(target, deps({ ownsRepo: async () => ({ state: 'not_checked' }) }))).status, 503);
    assert.equal((await resolveCustomerRepoCredential(target, deps({ ownsRepo: async () => { throw new Error('db down'); } }))).status, 503);
  });
});

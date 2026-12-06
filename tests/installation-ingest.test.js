// GT-F.66: the webhook resolves the GitHub App installation from the store when
// the payload lacks it. Control pair: payload wins; store fills the gap; neither
// is an explicit not_checked outcome (never a silent success).
const { describe, it } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const path = require('path');

const lib = path.resolve(__dirname, '..', 'website', 'app', 'lib');
const { processGitHubEvent } = require(path.join(lib, 'github-events.js'));
const { resolveWebhookInstallation } = require(path.join(lib, 'installation-store.js'));

const SECRET = 'test-gh-webhook-secret-0123456789abcdef';
const DELIVERY = '11111111-2222-3333-4444-555555555555';

function fakeSql(rows, { throws = null } = {}) {
  const calls = [];
  const sql = async (strings, ...values) => {
    calls.push({ text: strings.join('?'), values });
    if (throws) throw throws;
    return rows;
  };
  sql.calls = calls;
  // The installation store's own reads: the dead-repo guard also queries sql before the queue (its own table).
  sql.installationCalls = () => calls.filter((c) => /FROM installations/.test(c.text));
  return sql;
}

async function ingest(extra, sql) {
  const rawBody = JSON.stringify({
    ref: 'refs/heads/main',
    after: 'a'.repeat(40),
    repository: { full_name: 'Alice/webapp' },
    ...extra,
  });
  const sig = 'sha256=' + crypto.createHmac('sha256', SECRET).update(rawBody).digest('hex');
  return processGitHubEvent({
    rawBody,
    eventType: 'push',
    delivery: DELIVERY,
    signatureHeader: sig,
    env: { GITHUB_WEBHOOK_SECRET: SECRET },
    sql,
    queueStore: {
      getQueueDepth: async () => 0,
      enqueueScan: async () => ({ duplicate: false, id: 1 }),
    },
  });
}

describe('webhook installation resolution (GT-F.66)', () => {
  it('payload without installation + store row: resolved from the store', async () => {
    const sql = fakeSql([{ installation_id: '777' }]);
    const r = await ingest({}, sql);
    assert.strictEqual(r.status, 202);
    assert.deepStrictEqual(r.body.installation, { id: '777', source: 'store_customer_login' });
    assert.ok(sql.installationCalls()[0].values.includes('Alice'), 'looked up by the repository owner');
  });

  it('payload without installation + no store row: explicit not_checked', async () => {
    const r = await ingest({}, fakeSql([]));
    assert.strictEqual(r.status, 202);
    assert.strictEqual(r.body.installation.id, null);
    assert.strictEqual(r.body.installation.source, 'not_checked');
    assert.match(r.body.installation.reason, /no installation/);
  });

  it('unreadable store: not_checked with a fixed reason (no error text), not "no installation"', async () => {
    const r = await ingest({}, fakeSql([], { throws: new Error('relation does not exist') }));
    assert.strictEqual(r.body.installation.source, 'not_checked');
    assert.strictEqual(r.body.installation.reason, 'installation store unreadable');
    assert.ok(!JSON.stringify(r.body).includes('relation does not exist'), 'no error text in the body');
  });

  it('payload with installation: the payload id wins and the store is not read', async () => {
    const sql = fakeSql([{ installation_id: '777' }]);
    const r = await ingest({ installation: { id: 4242 } }, sql);
    assert.deepStrictEqual(r.body.installation, { id: '4242', source: 'payload' });
    assert.strictEqual(sql.installationCalls().length, 0);
  });

  it('a store hit is labelled store_customer_login, never plain "store"', async () => {
    const r = await resolveWebhookInstallation({
      payload: {}, owner: 'alice', sql: fakeSql([{ installation_id: '9' }]),
    });
    assert.strictEqual(r.source, 'store_customer_login');
    assert.strictEqual(r.installationId, '9');
  });

  it('resolveWebhookInstallation: no owner is not_checked', async () => {
    const r = await resolveWebhookInstallation({ payload: {}, owner: '', sql: fakeSql([]) });
    assert.strictEqual(r.source, 'not_checked');
  });
});

describe('account_login trust (GT-F.66 follow-up)', () => {
  it('matching account_login: trusted source, case-insensitive', async () => {
    const r = await ingest({}, fakeSql([{ installation_id: '901', account_login: 'alice' }]));
    assert.deepStrictEqual(r.body.installation, { id: '901', source: 'store_account_login' });
  });

  it('mismatched account_login is never trusted (hint label, not the trusted one)', async () => {
    const r = await ingest({}, fakeSql([{ installation_id: '902', account_login: 'mallory' }]));
    assert.strictEqual(r.body.installation.source, 'store_customer_login');
  });

  it('null account_login: hint label unchanged', async () => {
    const r = await ingest({}, fakeSql([{ installation_id: '903', account_login: null }]));
    assert.deepStrictEqual(r.body.installation, { id: '903', source: 'store_customer_login' });
  });

  it('unreadable store: still not_checked with the fixed reason', async () => {
    const r = await ingest({}, fakeSql([], { throws: new Error('boom secret') }));
    assert.strictEqual(r.body.installation.reason, 'installation store unreadable');
    assert.ok(!JSON.stringify(r.body).includes('boom secret'));
  });

  it('SQL is parameterised and excludes rows whose account_login names someone else', async () => {
    const sql = fakeSql([]);
    await resolveWebhookInstallation({ payload: {}, owner: 'Alice', sql });
    const q = sql.calls[0];
    assert.ok(q.values.includes('Alice'));
    assert.ok(!q.text.includes('Alice'));
    assert.match(q.text, /account_login IS NULL AND LOWER\(customer_login\)/);
  });
});

describe('installation inspector yields account.login (GT-F.66 writer)', () => {
  const adoptionRef = require(path.join(lib, 'adoption-ref.js'));
  const gh = (status, data) => ({ createAppJwt: () => 'x', githubApi: async () => ({ status, data }) });

  it('verified install returns account.login; the bare verifier is unchanged', async () => {
    const ok = await adoptionRef.makeInstallationInspector(gh(200, { id: 777, account: { login: 'acme' } }))('777');
    assert.deepStrictEqual(ok, { verdict: 'verified', accountLogin: 'acme' });
    assert.strictEqual(await adoptionRef.makeInstallationVerifier(gh(200, { id: 777, account: { login: 'acme' } }))('777'), 'verified');
    assert.deepStrictEqual(await adoptionRef.makeInstallationInspector(gh(200, { id: 777 }))('777'), { verdict: 'verified', accountLogin: null });
  });

  it('every failure stores null (control)', async () => {
    assert.deepStrictEqual(await adoptionRef.makeInstallationInspector(gh(404, { account: { login: 'x' } }))('777'), { verdict: 'not_verified', accountLogin: null });
    assert.deepStrictEqual(await adoptionRef.makeInstallationInspector(gh(500, {}))('777'), { verdict: 'not_checked', accountLogin: null });
    const boom = { createAppJwt: () => { throw new Error('no key'); }, githubApi: async () => ({ status: 200, data: { id: 777, account: { login: 'acme' } } }) };
    assert.deepStrictEqual(await adoptionRef.makeInstallationInspector(boom)('777'), { verdict: 'not_checked', accountLogin: null });
  });
});

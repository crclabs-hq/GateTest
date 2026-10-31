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
    assert.ok(sql.calls[0].values.includes('Alice'), 'looked up by the repository owner');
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
    assert.strictEqual(sql.calls.length, 0);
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

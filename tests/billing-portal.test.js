'use strict';
/**
 * Billing portal — self-serve subscription management (Craig-authorized
 * 2026-07-25). Covers the lib (email validation, cross-store customer
 * lookup, Stripe portal-session creation, the full email-link flow) and
 * the route's enumeration-safety contract (source-text).
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const Portal = require('../website/app/lib/billing-portal');
const ledger = require('./helpers/schema-ledger');

// The subscription stores' tables come from the migration runner (ADR-003): they ask the ledger.
beforeEach(() => ledger.at(11)); // mcp_subscriptions key columns are migration 0011
afterEach(() => ledger.reset());

/** Fake Neon tagged-template sql — same recorder pattern as the store tests. */
function fakeSql(results = []) {
  const queries = [];
  let i = 0;
  const sql = (strings, ...values) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    queries.push({ text, values });
    if (/^(CREATE TABLE|CREATE INDEX|ALTER TABLE)/i.test(text)) {
      return Promise.resolve([]);
    }
    const result = i < results.length ? results[i] : [];
    i += 1;
    return Promise.resolve(result);
  };
  sql.queries = queries;
  return sql;
}

describe('billing-portal — isValidEmail', () => {
  it('accepts normal emails, rejects garbage', () => {
    assert.ok(Portal.isValidEmail('craig@example.com'));
    assert.ok(Portal.isValidEmail('  padded@example.com  '));
    assert.ok(!Portal.isValidEmail('not-an-email'));
    assert.ok(!Portal.isValidEmail('a@b'));
    assert.ok(!Portal.isValidEmail(''));
    assert.ok(!Portal.isValidEmail(null));
    assert.ok(!Portal.isValidEmail('x'.repeat(250) + '@a.com'));
  });
});

describe('billing-portal — findStripeCustomersByEmail', () => {
  it('collects customers from ALL stores, deduped, lowercased lookup', async () => {
    const sql = fakeSql([
      [{ stripe_customer_id: 'cus_A', status: 'active' }],
      [{ stripe_customer_id: 'cus_A', status: 'active' }, { stripe_customer_id: 'cus_B', status: 'past_due' }],
      [],
      [{ stripe_customer_id: 'cus_B', status: 'active' }, { stripe_customer_id: 'cus_C', status: 'active' }],
    ]);
    const customers = await Portal.findStripeCustomersByEmail(sql, 'Craig@Example.COM');
    assert.deepStrictEqual(customers.map((c) => c.customerId), ['cus_A', 'cus_B', 'cus_C']);
    assert.deepStrictEqual(customers.map((c) => c.source), ['continuous', 'mcp', 'account-entitlements']);
    const dataQueries = sql.queries.filter((q) => q.text.startsWith('SELECT'));
    assert.strictEqual(dataQueries.length, 4);
    for (const q of dataQueries) {
      assert.match(q.text, /LOWER\((customer_)?email\)/);
      assert.ok(q.values.includes('craig@example.com'), 'email must be lowercased before the query');
    }
  });

  it('finds a No-Slop Gate subscriber so they can reach the portal and cancel (control: a customer with no row gets none)', async () => {
    const sql = fakeSql([
      [],
      [],
      [{ stripe_subscription_id: 'sub_n', stripe_customer_id: 'cus_N', owner_scope: 'github.com/acme', status: 'active', key_prefix: 'gtns_ab12', key_last4: 'wxyz', cancelled_at: null }],
    ]);
    const found = await Portal.findStripeCustomersByEmail(sql, 'Dev@Acme.example');
    assert.deepStrictEqual(found, [{ customerId: 'cus_N', source: 'no-slop-gate', status: 'active' }]);
    const q = sql.queries.find((x) => /no_slop_gate_subscriptions/.test(x.text) && x.text.startsWith('SELECT'));
    assert.ok(q.values.includes('dev@acme.example'), 'email lowercased before the query');
    assert.deepStrictEqual(await Portal.findStripeCustomersByEmail(fakeSql([[], [], []]), 'nobody@acme.example'), []);
  });

  it('a No-Slop Gate row with no Stripe customer is skipped, and a canceled one is still offered (invoices)', async () => {
    const row = (id, status) => ({ stripe_subscription_id: 's', stripe_customer_id: id, owner_scope: 'github.com/a', status, key_prefix: 'gtns_aaaa', key_last4: 'bbbb', cancelled_at: null });
    const sql = fakeSql([[], [], [row(null, 'active'), row('cus_C', 'canceled')]]);
    const found = await Portal.findStripeCustomersByEmail(sql, 'x@y.example');
    assert.deepStrictEqual(found.map((c) => [c.customerId, c.status]), [['cus_C', 'canceled']]);
  });

  it('the portal e-mail labels the No-Slop Gate link (control: the Continuous link keeps its label)', async () => {
    // Answer the transport with a recorder, then load a fresh digest-mailer against it.
    const transportPath = require.resolve('../website/app/lib/mail-transport');
    const mailerPath = require.resolve('../website/app/lib/digest-mailer');
    const sent = [];
    const savedTransport = require.cache[transportPath];
    const savedMailer = require.cache[mailerPath];
    require.cache[transportPath] = { id: transportPath, filename: transportPath, loaded: true, children: [], paths: [],
      exports: { mailConfigured: () => true, deliver: async (m) => { sent.push(m); return { ok: true, id: 'x' }; } } };
    delete require.cache[mailerPath];
    try {
      const mailer = require('../website/app/lib/digest-mailer');
      const out = await mailer.sendBillingPortalEmail({ to: 'dev@acme.example', links: [
        { url: 'https://billing.stripe.example/p/1', source: 'no-slop-gate' },
        { url: 'https://billing.stripe.example/p/2', source: 'continuous' },
      ] });
      assert.strictEqual(out.ok, true);
      assert.strictEqual(sent.length, 1);
      assert.match(sent[0].html, /Manage No-Slop Gate subscription/);
      assert.match(sent[0].html, /Manage Continuous \(\$49\/mo\) subscription/);
      assert.match(sent[0].text, /No-Slop Gate/);
    } finally {
      if (savedTransport) require.cache[transportPath] = savedTransport; else delete require.cache[transportPath];
      if (savedMailer) require.cache[mailerPath] = savedMailer; else delete require.cache[mailerPath];
    }
  });

  it('returns [] for an invalid email without touching the database', async () => {
    const sql = fakeSql();
    const customers = await Portal.findStripeCustomersByEmail(sql, 'nope');
    assert.deepStrictEqual(customers, []);
    assert.strictEqual(sql.queries.length, 0);
  });
});

describe('billing-portal — createPortalSession', () => {
  it('POSTs to /v1/billing_portal/sessions and returns the url', async () => {
    const calls = [];
    const stripeStub = async (method, p, body) => {
      calls.push({ method, path: p, body });
      return { url: 'https://billing.stripe.com/p/session_x' };
    };
    const { url } = await Portal.createPortalSession('cus_A', 'https://gatetest.io/billing', stripeStub);
    assert.strictEqual(url, 'https://billing.stripe.com/p/session_x');
    assert.strictEqual(calls[0].method, 'POST');
    assert.strictEqual(calls[0].path, '/v1/billing_portal/sessions');
    const params = new URLSearchParams(calls[0].body);
    assert.strictEqual(params.get('customer'), 'cus_A');
    assert.strictEqual(params.get('return_url'), 'https://gatetest.io/billing');
  });

  it('rejects when Stripe returns no url', async () => {
    await assert.rejects(
      () => Portal.createPortalSession('cus_A', 'https://gatetest.io/billing', async () => ({})),
      /missing url/
    );
  });
});

describe('billing-portal — requestPortalLink flow', () => {
  it('no match → {matched:0, sent:false} and no Stripe call, no email', async () => {
    const sql = fakeSql([[], []]);
    let stripeCalls = 0, emails = 0;
    const result = await Portal.requestPortalLink('nobody@example.com', {
      sql,
      stripeRequestFn: async () => { stripeCalls += 1; return {}; },
      sendEmailFn: async () => { emails += 1; return { ok: true }; },
      baseUrl: 'https://gatetest.io',
    });
    assert.deepStrictEqual(result, { matched: 0, sent: false, failed: 0, failures: [] });
    assert.strictEqual(stripeCalls, 0);
    assert.strictEqual(emails, 0);
  });

  it('match → creates portal session and EMAILS the link (never returns it)', async () => {
    const sql = fakeSql([[{ stripe_customer_id: 'cus_A', status: 'active' }], []]);
    const sentEmails = [];
    const result = await Portal.requestPortalLink('craig@example.com', {
      sql,
      stripeRequestFn: async () => ({ url: 'https://billing.stripe.com/p/s1' }),
      sendEmailFn: async (opts) => { sentEmails.push(opts); return { ok: true }; },
      baseUrl: 'https://gatetest.io',
    });
    assert.strictEqual(result.matched, 1);
    assert.strictEqual(result.sent, true);
    assert.strictEqual(sentEmails.length, 1);
    assert.strictEqual(sentEmails[0].to, 'craig@example.com');
    assert.strictEqual(sentEmails[0].links[0].url, 'https://billing.stripe.com/p/s1');
    assert.ok(!('links' in result) && !('url' in result), 'portal URL must never be in the flow result');
  });

  it('caps portal sessions per request', async () => {
    const many = Array.from({ length: 10 }, (_, i) => ({ stripe_customer_id: `cus_${i}`, status: 'active' }));
    const sql = fakeSql([many, []]);
    let stripeCalls = 0;
    await Portal.requestPortalLink('craig@example.com', {
      sql,
      stripeRequestFn: async () => { stripeCalls += 1; return { url: `https://billing.stripe.com/p/s${stripeCalls}` }; },
      sendEmailFn: async () => ({ ok: true }),
      baseUrl: 'https://gatetest.io',
    });
    assert.strictEqual(stripeCalls, Portal.MAX_PORTAL_SESSIONS_PER_REQUEST);
  });

  it('one failing Stripe customer does not block the rest', async () => {
    const sql = fakeSql([
      [{ stripe_customer_id: 'cus_bad', status: 'active' }, { stripe_customer_id: 'cus_good', status: 'active' }],
      [],
    ]);
    const sentEmails = [];
    const result = await Portal.requestPortalLink('craig@example.com', {
      sql,
      stripeRequestFn: async (m, p, body) => {
        if (String(body).includes('cus_bad')) throw new Error('No such customer');
        return { url: 'https://billing.stripe.com/p/good' };
      },
      sendEmailFn: async (opts) => { sentEmails.push(opts); return { ok: true }; },
      baseUrl: 'https://gatetest.io',
    });
    assert.strictEqual(result.sent, true);
    assert.strictEqual(sentEmails[0].links.length, 1);
  });

  // Regression: the per-customer catch used to log-and-eat. A customer with
  // two subscriptions whose second portal session failed got a one-link
  // email and NOTHING recorded the omission, so the operator never knew the
  // email was incomplete. Flagged by GateTest's own errorSwallow module.
  it('partial failure is REPORTED, not swallowed — failed/failures reach the caller', async () => {
    const sql = fakeSql([
      [{ stripe_customer_id: 'cus_bad', status: 'active' }, { stripe_customer_id: 'cus_good', status: 'active' }],
      [],
    ]);
    const result = await Portal.requestPortalLink('craig@example.com', {
      sql,
      stripeRequestFn: async (m, p, body) => {
        if (String(body).includes('cus_bad')) throw new Error('No such customer');
        return { url: 'https://billing.stripe.com/p/good' };
      },
      sendEmailFn: async () => ({ ok: true }),
      baseUrl: 'https://gatetest.io',
    });
    assert.strictEqual(result.sent, true, 'the good link still ships');
    assert.strictEqual(result.failed, 1, 'the failure count is surfaced');
    assert.strictEqual(result.failures.length, 1);
    assert.match(result.failures[0].error, /No such customer/);
    assert.match(result.error, /1 portal session\(s\) failed/);
  });

  it('total failure still reports every failure reason', async () => {
    const sql = fakeSql([[{ stripe_customer_id: 'cus_bad', status: 'active' }], []]);
    let emails = 0;
    const result = await Portal.requestPortalLink('craig@example.com', {
      sql,
      stripeRequestFn: async () => { throw new Error('Stripe down'); },
      sendEmailFn: async () => { emails += 1; return { ok: true }; },
      baseUrl: 'https://gatetest.io',
    });
    assert.strictEqual(result.sent, false);
    assert.strictEqual(result.failed, 1);
    assert.match(result.failures[0].error, /Stripe down/);
    assert.strictEqual(result.error, 'no portal session created');
    assert.strictEqual(emails, 0, 'no email when there is nothing to send');
  });

  it('clean run reports zero failures', async () => {
    const sql = fakeSql([[{ stripe_customer_id: 'cus_A', status: 'active' }], []]);
    const result = await Portal.requestPortalLink('craig@example.com', {
      sql,
      stripeRequestFn: async () => ({ url: 'https://billing.stripe.com/p/s1' }),
      sendEmailFn: async () => ({ ok: true }),
      baseUrl: 'https://gatetest.io',
    });
    assert.strictEqual(result.failed, 0);
    assert.deepStrictEqual(result.failures, []);
    assert.strictEqual(result.error, undefined, 'no spurious error on a clean run');
  });
});

describe('billing-portal — route enumeration-safety contract (source text)', () => {
  const routeSrc = fs.readFileSync(
    path.join(__dirname, '../website/app/api/billing/portal/route.ts'), 'utf8');

  it('response is generic regardless of match (no subscription-existence oracle)', () => {
    assert.match(routeSrc, /GENERIC_RESPONSE/);
    // The generic response must be the only 200-path return.
    const okReturns = routeSrc.match(/NextResponse\.json\(GENERIC_RESPONSE\)/g) || [];
    assert.ok(okReturns.length >= 1);
    assert.ok(!/NextResponse\.json\(\{[^}]*matched/.test(routeSrc), 'match count must never reach the response');
  });

  it('is rate-limited with the billingPortal preset', () => {
    assert.match(routeSrc, /dbLimiter\(\{ namespace: "billing-portal", preset: "billingPortal", failMode: "closed" \}\)/);
  });

  it('never puts the portal url in the HTTP response', () => {
    assert.ok(!/portalUrl|session\.url|links/.test(routeSrc.replace(/links: Array<\{ url: string; source: string \}>/g, '')),
      'portal links must travel by email only');
  });

  it('billingPortal preset exists in lib/rate-limit.js', () => {
    const rl = fs.readFileSync(path.join(__dirname, '../lib/rate-limit.js'), 'utf8');
    assert.match(rl, /billingPortal:\s*\{\s*windowMs:\s*60_000,\s*maxRequests:\s*3\s*\}/);
  });
});

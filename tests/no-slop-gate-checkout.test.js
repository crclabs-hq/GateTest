'use strict';

// =============================================================================
// No-Slop Gate checkout, key e-mail and pricing card (ADR-011, PR B).
// Control pairs: every refusal has the accepted request beside it; the price
// constant is proven to be the ONE place the number is typed.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadTsRoute } = require('./helpers/load-ts-route');
const product = require('../website/app/lib/no-slop-gate-product');
const checkout = require('../website/app/lib/no-slop-gate-checkout');
const mailer = require('../website/app/lib/no-slop-gate-mailer');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
// GT-C.7: the consent gate has its own control pair in tests/checkout-consent-receipt.test.js.
const PASS = async (_sql, a) => a.createSession({});
const OPEN = { STRIPE_SECRET_KEY: 'sk_test_fixture', GATETEST_SALES_PAUSED: '0' };

describe('the price constant', () => {
  it('is 49 dollars a month, and the checkout and the e-mail read it', () => {
    assert.equal(product.NO_SLOP_GATE_USD_PER_MONTH, 49);
    const params = new URLSearchParams(checkout.buildCheckoutParams({ ownerScope: 'github.com/acme', email: null }));
    assert.equal(params.get('line_items[0][price_data][unit_amount]'), String(product.NO_SLOP_GATE_USD_PER_MONTH * 100));
    assert.ok(mailer.buildNoSlopKeyEmail({ apiKey: 'k', owner: 'github.com/acme' }).text.includes(`$${product.NO_SLOP_GATE_USD_PER_MONTH}/mo per org`));
  });

  it('is typed nowhere else: one definition across website/app, lib/ and src/, and no second price file', () => {
    const files = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name === 'node_modules' || e.name === '.next') continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (/\.(js|cjs|mjs|ts|tsx)$/.test(e.name)) files.push(full);
      }
    };
    for (const d of ['website/app', 'lib', 'src']) walk(path.join(ROOT, d));
    assert.ok(files.length > 500, `control: the walk saw the tree (${files.length} files)`);
    const defs = [];
    const typed = [];
    for (const f of files) {
      const rel = path.relative(ROOT, f).split(path.sep).join('/');
      files.length && read(rel).split(/\r?\n/).forEach((line, n) => {
        if (/NO_SLOP_GATE_USD_PER_MONTH\s*=\s*\d/.test(line)) defs.push(`${rel}:${n + 1}`);
        // A line that names the No-Slop Gate and states the price as a literal.
        if (/no[- ]?slop/i.test(line) && /\$\s?49\b|\b4900\b|\b49\/mo/.test(line)) typed.push(`${rel}:${n + 1}`);
      });
    }
    assert.deepEqual(defs, ['website/app/lib/no-slop-gate-product.js:' + defs[0].split(':')[1]], 'exactly one definition, in no-slop-gate-product.js');
    assert.deepEqual(typed, [], 'a No-Slop line types the price');
    assert.ok(!fs.existsSync(path.join(ROOT, 'website/app/lib/no-slop-gate-price.js')), 'the second price file is gone');
    // controls: the scan shape fires on the real typed form, and the one home does type it
    assert.match('NO_SLOP_GATE_USD_PER_MONTH = 49;', /NO_SLOP_GATE_USD_PER_MONTH\s*=\s*\d/);
    assert.ok(/no[- ]?slop/i.test('No-Slop Gate: $49/mo') && /\$\s?49\b/.test('No-Slop Gate: $49/mo'));
  });
});

describe('createNoSlopCheckoutSession', () => {
  const ok = { owner: 'acme', email: 'dev@acme.example' };

  it('creates a subscription session: inline recurring price, 4900 cents, USD, metadata, no repo requirement', async () => {
    const calls = [];
    const out = await checkout.createNoSlopCheckoutSession(ok, {
      createWithConsent: PASS, env: OPEN, baseUrl: 'https://gatetest.example',
      stripeRequest: async (method, p, body) => { calls.push({ method, p, body: new URLSearchParams(body) }); return { id: 'cs_test_1', url: 'https://checkout.stripe.example/cs_test_1' }; },
    });
    assert.equal(out.status, 200);
    assert.deepEqual(out.body, { checkoutUrl: 'https://checkout.stripe.example/cs_test_1', sessionId: 'cs_test_1' });
    assert.equal(calls.length, 1);
    assert.deepEqual([calls[0].method, calls[0].p], ['POST', '/v1/checkout/sessions']);
    const f = calls[0].body;
    assert.equal(f.get('mode'), 'subscription');
    assert.equal(f.get('line_items[0][price_data][unit_amount]'), '4900');
    assert.equal(f.get('line_items[0][price_data][currency]'), 'usd');
    assert.equal(f.get('line_items[0][price_data][recurring][interval]'), 'month');
    assert.equal(f.get('line_items[0][price_data][product_data][name]'), 'GateTest No-Slop Gate');
    assert.equal(f.get('metadata[product]'), 'no-slop-gate');
    assert.equal(f.get('metadata[owner]'), 'github.com/acme');
    assert.equal(f.get('metadata[email]'), 'dev@acme.example');
    assert.equal(f.get('subscription_data[metadata][product]'), 'no-slop-gate');
    assert.equal(f.get('customer_email'), 'dev@acme.example');
    assert.equal(f.has('payment_method_types[0]'), false, 'the removed parameter is never sent: Stripe refuses it and takes payment methods from the dashboard');
    assert.match(f.get('success_url'), /^https:\/\/gatetest\.example\/no-slop\?checkout=success/);
    assert.equal(f.has('payment_intent_data[metadata][tier]'), false, 'subscription mode forbids payment_intent_data');
  });

  it('a repo URL is accepted and reduced to its owner', async () => {
    let seen;
    await checkout.createNoSlopCheckoutSession({ repoUrl: 'https://github.com/Acme/widgets.git' }, {
      createWithConsent: PASS, env: OPEN, stripeRequest: async (m, p, body) => { seen = new URLSearchParams(body); return { id: 'cs', url: 'u' }; },
    });
    assert.equal(seen.get('metadata[owner]'), 'github.com/acme');
    assert.equal(seen.has('customer_email'), false, 'no e-mail given: Stripe collects it');
  });

  for (const [name, body] of [
    ['no owner', {}],
    ['a foreign host', { repoUrl: 'https://evil.example/acme/x' }],
    ['an owner with shell characters', { owner: 'acme; rm' }],
    ['a bad e-mail', { owner: 'acme', email: 'not-an-email' }],
    ['an array body', []],
  ]) {
    it(`400 on ${name}; Stripe is never called`, async () => {
      let called = 0;
      const out = await checkout.createNoSlopCheckoutSession(body, { createWithConsent: PASS, env: OPEN, stripeRequest: async () => { called += 1; return { id: 'x', url: 'y' }; } });
      assert.equal(out.status, 400);
      assert.equal(called, 0);
    });
  }

  it('sales paused: 503 before the body or Stripe is read; the same request is accepted once open', async () => {
    let called = 0;
    const stripeRequest = async () => { called += 1; return { id: 'x', url: 'y' }; };
    const paused = await checkout.createNoSlopCheckoutSession(ok, { createWithConsent: PASS, env: { ...OPEN, GATETEST_SALES_PAUSED: '1' }, stripeRequest });
    assert.equal(paused.status, 503);
    assert.equal(paused.body.code, 'sales_paused');
    assert.equal(called, 0);
    assert.equal((await checkout.createNoSlopCheckoutSession(ok, { createWithConsent: PASS, env: OPEN, stripeRequest })).status, 200);
  });

  it('no Stripe key: 503; a Stripe failure is 500 and leaks no internals', async () => {
    assert.equal((await checkout.createNoSlopCheckoutSession(ok, { env: { GATETEST_SALES_PAUSED: '0' } })).status, 503);
    const out = await checkout.createNoSlopCheckoutSession(ok, { createWithConsent: PASS, env: OPEN, stripeRequest: async () => { throw new Error('stripe says secret sk_live_zzz'); } });
    assert.equal(out.status, 500);
    assert.ok(!JSON.stringify(out.body).includes('sk_live'));
  });
});

describe('POST /api/no-slop-gate/checkout (route)', () => {
  function route(rl = { allowed: true }, create) {
    const state = { created: 0 };
    const mocks = {
      'next/server': { NextResponse: { json: (body, init = {}) => ({ body, status: init.status ?? 200, headers: init.headers || {} }) } },
      '@/app/lib/db': { getDb: () => ({}) },
      '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => rl }) },
      '@/app/lib/sales-pause': require('../website/app/lib/sales-pause'),
      '@/app/lib/no-slop-gate-checkout': { createNoSlopCheckoutSession: create || (async () => { state.created += 1; return { status: 200, body: { checkoutUrl: 'u', sessionId: 's' } }; }) },
    };
    return { state, mod: loadTsRoute('app/api/no-slop-gate/checkout/route.ts', mocks) };
  }
  const req = (body) => ({ headers: new Headers(), json: async () => { if (body === undefined) throw new Error('bad'); return body; } });
  const withPause = async (value, fn) => {
    const prev = process.env.GATETEST_SALES_PAUSED;
    process.env.GATETEST_SALES_PAUSED = value;
    try { return await fn(); } finally { if (prev === undefined) delete process.env.GATETEST_SALES_PAUSED; else process.env.GATETEST_SALES_PAUSED = prev; }
  };

  it('open sales: 200 with the checkout URL', async () => {
    await withPause('0', async () => {
      const { state, mod } = route();
      const res = await mod.POST(req({ owner: 'acme' }));
      assert.equal(res.status, 200);
      assert.equal(state.created, 1);
    });
  });

  it('paused sales: 503 and nothing is created (control: the open case above creates one)', async () => {
    await withPause('1', async () => {
      const { state, mod } = route();
      const res = await mod.POST(req({ owner: 'acme' }));
      assert.equal(res.status, 503);
      assert.equal(state.created, 0);
    });
  });

  it('rate limited: the limiter answer is returned and nothing is created; bad JSON is 400', async () => {
    await withPause('0', async () => {
      const { state, mod } = route({ allowed: false, status: 429, body: { error: 'Too many requests' }, headers: { 'Retry-After': '9' } });
      const res = await mod.POST(req({ owner: 'acme' }));
      assert.equal(res.status, 429);
      assert.equal(state.created, 0);
      assert.equal((await route().mod.POST(req(undefined))).status, 400);
    });
  });
});

describe('the key e-mail', () => {
  const key = `gtns_${'ab'.repeat(32)}`;

  it('carries the key once, the env usage for CLI / Action / MCP, and the CI line', () => {
    const { subject, html, text } = mailer.buildNoSlopKeyEmail({ apiKey: key, owner: 'github.com/acme' });
    assert.match(subject, /No-Slop Gate/);
    for (const body of [html, text]) {
      assert.ok(body.includes(key));
      assert.ok(body.includes('GATETEST_API_KEY'));
      assert.ok(body.includes('gatetest --suite no-slop --diff'));
      assert.match(body, /GitHub Action/);
      assert.match(body, /MCP server/);
      assert.ok(body.includes('github.com/acme'));
    }
  });

  it('escapes the owner (an attacker-chosen name cannot inject markup)', () => {
    const { html } = mailer.buildNoSlopKeyEmail({ apiKey: key, owner: '<img src=x onerror=alert(1)>' });
    assert.ok(!html.includes('<img src=x'));
  });

  it('names no AI vendor or model (vendor-neutral copy)', () => {
    const { html, text } = mailer.buildNoSlopKeyEmail({ apiKey: key, owner: 'github.com/acme' });
    assert.doesNotMatch(html + text, /claude|anthropic|openai|gpt|sonnet|opus|fable/i);
  });

  it('sends through the transport: ok sends once; unconfigured and missing fields are refused', async () => {
    const sent = [];
    const deliverFn = async (m) => { sent.push(m); return { ok: true, id: 'm1' }; };
    const good = await mailer.sendNoSlopKeyEmail({ to: 'dev@acme.example', apiKey: key, owner: 'github.com/acme' }, { deliverFn, configured: () => true });
    assert.equal(good.ok, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, 'dev@acme.example');
    assert.equal((await mailer.sendNoSlopKeyEmail({ to: 'a@b.c', apiKey: key }, { deliverFn, configured: () => false })).ok, false);
    assert.equal((await mailer.sendNoSlopKeyEmail({ apiKey: key }, { deliverFn, configured: () => true })).ok, false);
    assert.equal(sent.length, 1, 'control: only the good request sent');
  });
});

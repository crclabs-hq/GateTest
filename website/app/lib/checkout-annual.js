/**
 * Annual prepay (GT-C.11): every monthly catalog SKU gets a yearly interval at 10x monthly (two months
 * free), derived from product-catalog.ts, never typed. Also the tax-aware Stripe Checkout payload:
 * automatic tax, tax-id collection, customer name/address sync, and invoice creation for one-time sales.
 * Sales stay closed unless GATETEST_SALES_PAUSED is exactly "0" (Boss Rule 1). No Stripe SDK: form-encoded
 * fetch through an injected fetchImpl, like stripe-checkout.js.
 */

const { ALL_SKUS } = require('./product-catalog.ts');
const { salesPaused, salesPausedBody } = require('./sales-pause');
const { resolveSiteUrl } = require('./site-url');

/** Months billed per year on prepay: 12 minus two free. */
const ANNUAL_MONTHS_BILLED = 10;

/** Annual interval for one monthly SKU, or null when the SKU is not monthly. */
function annualOf(s) {
  if (!s || s.interval !== 'month') return null;
  return {
    id: `${s.id}-annual`, baseId: s.id, name: `${s.name} (annual)`, interval: 'year',
    priceCents: s.priceCents * ANNUAL_MONTHS_BILLED,
    monthlyCents: s.priceCents, savedCents: s.priceCents * (12 - ANNUAL_MONTHS_BILLED),
    from: Boolean(s.from), sale: s.sale,
    stripeLookupKey: s.stripeLookupKey ? `${s.stripeLookupKey}_annual` : undefined,
  };
}

/** Every annual interval, derived from the catalog. */
function annualSkus() {
  return ALL_SKUS.map(annualOf).filter(Boolean);
}

/**
 * @param {{ skuId: string, annual?: boolean, repoUrl?: string, customerId?: string, customerEmail?: string, baseUrl: string }} a
 * @returns {{ ok: true, params: URLSearchParams, mode: string, amountCents: number } | { ok: false, status: number, error: string }}
 */
function buildTaxAwareCheckoutParams(a) {
  const base = ALL_SKUS.find((s) => s.id === a.skuId);
  if (!base) return { ok: false, status: 400, error: `Unknown SKU: ${a.skuId}` };
  if (base.sale !== 'checkout') return { ok: false, status: 400, error: `${base.name} is not sold through checkout (${base.sale})` };
  const annual = a.annual ? annualOf(base) : null;
  if (a.annual && !annual) return { ok: false, status: 400, error: `${base.name} has no annual interval` };
  const recurring = base.interval === 'month';
  const amountCents = annual ? annual.priceCents : base.priceCents;
  const p = new URLSearchParams({ mode: recurring ? 'subscription' : 'payment' });
  p.set('line_items[0][price_data][currency]', 'usd');
  p.set('line_items[0][price_data][unit_amount]', String(amountCents));
  p.set('line_items[0][price_data][product_data][name]', `GateTest ${annual ? annual.name : base.name}`);
  if (recurring) p.set('line_items[0][price_data][recurring][interval]', annual ? 'year' : 'month');
  p.set('line_items[0][quantity]', '1');
  p.set('automatic_tax[enabled]', 'true');
  p.set('tax_id_collection[enabled]', 'true');
  if (a.customerId) {
    // Stripe accepts customer_update only with an existing customer; it lets tax-id collection and
    // automatic tax write the business name and address back to that customer.
    p.set('customer', a.customerId);
    p.set('customer_update[name]', 'auto');
    p.set('customer_update[address]', 'auto');
  } else {
    p.set('billing_address_collection', 'required');
    if (a.customerEmail) p.set('customer_email', a.customerEmail);
  }
  if (!recurring) p.set('invoice_creation[enabled]', 'true');
  p.set('metadata[sku]', base.id);
  p.set('metadata[interval]', annual ? 'year' : recurring ? 'month' : 'once');
  if (a.repoUrl) p.set('metadata[repo_url]', a.repoUrl);
  p.set('success_url', `${a.baseUrl}/checkout/success?session_id={CHECKOUT_SESSION_ID}`);
  p.set('cancel_url', `${a.baseUrl}/checkout/cancel`);
  return { ok: true, params: p, mode: recurring ? 'subscription' : 'payment', amountCents };
}

/** Create the session. Same result shape as stripe-checkout.js createCheckoutSession. */
async function createTaxAwareCheckoutSession({ input, env, fetchImpl }) {
  if (salesPaused(env)) return { ok: false, status: 503, ...salesPausedBody() };
  const secret = env.STRIPE_SECRET_KEY;
  if (!secret) return { ok: false, status: 503, error: 'Payments not configured yet' };
  const built = buildTaxAwareCheckoutParams({ ...(input || {}), baseUrl: resolveSiteUrl(env) });
  if (!built.ok) return built;
  let body;
  let response;
  try {
    response = await fetchImpl('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: built.params.toString(),
    });
    body = await response.json();
  } catch (err) {
    return { ok: false, status: 500, error: err instanceof Error ? err.message : 'Unknown error' };
  }
  if (body && typeof body === 'object' && body.error) {
    return { ok: false, status: 400, error: typeof body.error.message === 'string' ? body.error.message : 'Stripe API error' };
  }
  if (!response.ok) return { ok: false, status: 500, error: `Stripe HTTP ${response.status}` };
  return { ok: true, checkoutUrl: body.url, sessionId: body.id };
}

module.exports = { ANNUAL_MONTHS_BILLED, annualOf, annualSkus, buildTaxAwareCheckoutParams, createTaxAwareCheckoutSession };

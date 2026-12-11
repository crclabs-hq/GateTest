/**
 * Annual prepay (GT-C.11): every monthly catalog SKU gets a yearly interval at 10x monthly (two months
 * free), derived from product-catalog.ts, never typed. Also the tax-aware Stripe Checkout payload:
 * automatic tax, tax-id collection, customer name/address sync, and invoice creation for one-time sales.
 * Pure: builds the form body only. It never calls Stripe, so it is not a Checkout Session creator; a
 * caller that POSTs it must go through the sales-pause gate (lib/sales-pause.js, Boss Rule 1).
 */

const { ALL_SKUS } = require('./product-catalog.ts');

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

module.exports = { ANNUAL_MONTHS_BILLED, annualOf, annualSkus, buildTaxAwareCheckoutParams };

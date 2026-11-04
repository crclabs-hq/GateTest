'use strict';
/**
 * The No-Slop Gate as a product: its price, names and key shape, in ONE place
 * (ADR-011, Craig 2026-11-04: $49/mo per org, org-flat, key-gated).
 *
 * Zero dependencies on purpose: the pricing card (a client component), the
 * checkout builder, the key e-mail and the tests all import these values, so
 * the number is typed exactly once. Changing the price is Boss Rule 3.
 */

/** Dollars per month, per org. The only place this number is typed. */
const NO_SLOP_GATE_USD_PER_MONTH = 49;

/** Stripe `metadata.product` on the checkout session and the subscription. */
const NO_SLOP_GATE_PRODUCT = 'no-slop-gate';

/** The product name on the Stripe receipt and in the e-mail. */
const NO_SLOP_GATE_NAME = 'GateTest No-Slop Gate';

/**
 * The entitlement a gtns_ key carries in the verify response. Mirrors
 * LICENSED_MODULES.noSlop in the engine (src/core/licensed-modules.js, ADR-011
 * PR A): the engine asks for this exact string.
 */
const NO_SLOP_ENTITLEMENT = 'no-slop';

/** gtns_ + 64 hex characters = 69 characters: the same 256-bit random part as gtmcp_ (6 + 64 = 70). */
const NO_SLOP_KEY_PREFIX = 'gtns_';
const NO_SLOP_KEY_LENGTH = 69;

/** Hosts a subscription scope may name (the hosts GateTest scans from). */
const NO_SLOP_OWNER_HOSTS = Object.freeze(['github.com', 'gluecron.com']);

/** What the card and the e-mail list. Facts about the module, not copy. */
const NO_SLOP_GATE_CHECKS = Object.freeze([
  'Stubs and fake successes',
  'Dead wires and TODO markers',
  'Arbitrary CSS values, slop gradients and emoji icons',
  'Filler copy and missing states',
  'Unexplained dependencies',
  'A pre-merge banned-line gate on added lines only',
]);

module.exports = {
  NO_SLOP_GATE_USD_PER_MONTH,
  NO_SLOP_GATE_PRODUCT,
  NO_SLOP_GATE_NAME,
  NO_SLOP_ENTITLEMENT,
  NO_SLOP_KEY_PREFIX,
  NO_SLOP_KEY_LENGTH,
  NO_SLOP_OWNER_HOSTS,
  NO_SLOP_GATE_CHECKS,
};

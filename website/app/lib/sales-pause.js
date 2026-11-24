'use strict';

/**
 * Sales pause — the ONE switch that stops GateTest from taking money.
 *
 * Craig, 2026-10-01: "we havent built the scan & repair tool properly yet …
 * build the switch and pause sales." Until the paid tiers do everything the
 * site says they do, no customer can be charged.
 *
 * Fail-closed on purpose: sales are paused unless GATETEST_SALES_PAUSED is
 * exactly "0". A missing variable, a typo or a blank line can never reopen
 * checkout by accident — reopening is a deliberate act (set it to 0 in the
 * admin secrets panel or the server env file, then restart).
 *
 * Enforced on the server in POST /api/checkout — the only place a Stripe
 * Checkout Session is created — so every buy button, the /checkout page and
 * the WordPress plugin's link all stop at the same line. The pages read
 * GET /api/sales-status only to SAY it is paused instead of offering a
 * button that would refuse.
 */

/**
 * THE sentence that says the state. Every surface that says "not on sale"
 * (the banner and prompts, the checkout refusal, the MCP and playground
 * lines via /api/sales-status, the public status headline) starts from this
 * one, so two pages can never tell the same state two ways ("Paid scans are
 * paused" beside "Paid plans are not on sale yet", walk 2026-11-22).
 */
const SALES_PAUSED_LEAD = 'Paid plans are not on sale yet';

const SALES_PAUSED_MESSAGE =
  `${SALES_PAUSED_LEAD} — we are finishing them before we take anyone\'s money. ` +
  'The free scan works today. Email support@gatetest.io and we will tell you when paid plans open.';

/**
 * The one line a paid prompt shows in place of a price while sales are
 * paused (docs/onboarding-audit/05-synthesis.md §3 Paid). Rendered by
 * components/SalesGate.tsx; never a "$", "Unlock", "See pricing" or
 * "Sign in to fix" beside it.
 */
const SALES_PAUSED_LINE = `${SALES_PAUSED_LEAD}. The free scan, App and CLI keep working.`;

/**
 * The "cannot tell" twin: the page could not read GET /api/sales-status, so
 * it offers nothing paid rather than guess that sales are open.
 */
const SALES_UNKNOWN_LINE =
  'Could not check whether paid scans are on sale, so none are offered here. The free scan, App and CLI keep working.';

/**
 * The open-state twin of SALES_PAUSED_MESSAGE, for a surface that has to
 * state the sales status either way (the support agent's runtime fact,
 * lib/support/facts.js) rather than only when it is paused.
 */
const SALES_OPEN_LINE = 'Paid plans are on sale.';

/** @param {Record<string, string | undefined>} [env] */
function salesPaused(env = process.env) {
  // off-by-default: 2026-11-19 paid checkout is closed until exactly 0: prices and Stripe are Craig's (class d)
  return String(env.GATETEST_SALES_PAUSED == null ? '' : env.GATETEST_SALES_PAUSED).trim() !== '0';
}

/** The body POST /api/checkout answers with (HTTP 503) while sales are paused. */
function salesPausedBody() {
  return { error: SALES_PAUSED_MESSAGE, code: 'sales_paused' };
}

/** The decorative mark beside a closed line: slashed circle (unavailable, paused), dashed ring (cannot tell). Shape plus word, never colour. */
const SALES_GLYPH = { paused: '\u2298', unknown: '\u25CC' };

module.exports = { SALES_GLYPH, salesPaused, salesPausedBody, SALES_PAUSED_LEAD, SALES_PAUSED_MESSAGE, SALES_PAUSED_LINE, SALES_UNKNOWN_LINE, SALES_OPEN_LINE };

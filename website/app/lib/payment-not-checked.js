'use strict';

/**
 * The ONE wording and the ONE HTTP shape for "we could not confirm your payment
 * just now" (three-state doctrine: not checked is not "unpaid"). The checkout
 * success page says the same first two sentences; tests/full-report-access-state.test.js
 * keeps them identical. Public copy: never names the payment provider.
 */

const PAYMENT_NOT_CHECKED_TITLE = 'Payment not checked';
const PAYMENT_NOT_CHECKED_BODY =
  'We could not confirm this payment just now, so we are not telling you either way. ' +
  'Check again in a moment. This does not affect your payment. ' +
  'If it keeps failing, write to us with your receipt and we will confirm it by hand.';

/** The JSON body of the 503 an API route sends; carries no paid content. */
function paymentNotCheckedBody() {
  return { state: 'not_checked', error: PAYMENT_NOT_CHECKED_BODY };
}

const PAYMENT_NOT_CHECKED_HEADERS = Object.freeze({ 'Cache-Control': 'no-store', 'Retry-After': '5' });

module.exports = { PAYMENT_NOT_CHECKED_TITLE, PAYMENT_NOT_CHECKED_BODY, PAYMENT_NOT_CHECKED_HEADERS, paymentNotCheckedBody };

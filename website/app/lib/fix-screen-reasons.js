'use strict';

/**
 * The one customer-facing sentence for a fix the credential screen refused (fix-path-screening.js writes it, not-checked-copy.js
 * lets it through the fix-error allowlist). The oracle rule: a customer must not learn WHICH check fired, so the wording never varies.
 * Pure, no requires: the browser bundle imports not-checked-copy.js.
 */
const NOT_APPLIED = 'not applied: the generated change contained what looks like a credential';

module.exports = { NOT_APPLIED };

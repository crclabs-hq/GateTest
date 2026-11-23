'use strict';

/**
 * The /legal index: one entry per policy route. The summaries are each page's
 * own metadata description, and tests/legal-index.test.js fails when a policy
 * route has no entry, an entry has no route, or a summary drifts from the page
 * (one definition, drift-checked: Doctrine #4).
 */
const LEGAL_DOCUMENTS = [
  { slug: 'terms', title: 'Terms of Service', summary: 'The agreement that governs your use of the GateTest scanning service, CLI, GitHub App, Merjax integration, and MCP server.' },
  { slug: 'privacy', title: 'Privacy Policy', summary: 'What GateTest collects when it scans your code, which providers see it, how long it is kept, and the rights you have over it.' },
  { slug: 'cookies', title: 'Cookie Policy', summary: 'Every cookie and browser-storage key GateTest sets, what each is for, how long it lasts, and how to control it.' },
  { slug: 'dpa', title: 'Data Processing Addendum', summary: 'The terms on which GateTest processes personal data as your processor when it scans your code, with the security measures we run set out in Annex II.' },
  { slug: 'sub-processors', title: 'Sub-processors', summary: "Every third party that processes customer data on GateTest's behalf, what each receives, where it is, and how to be notified of changes." },
  { slug: 'acceptable-use', title: 'Acceptable Use Policy', summary: 'GateTest acceptable use policy — what you may and may not do with the service.' },
  { slug: 'refunds', title: 'Refund Policy', summary: 'GateTest refund and cancellation policy.' },
];

module.exports = { LEGAL_DOCUMENTS };

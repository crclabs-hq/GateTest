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
  { slug: 'sla', title: 'Service Level Agreement', summary: 'What GateTest measures about its own availability, what counts as an outage, and the service credit a subscription earns for one.' },
  { slug: 'dmca', title: 'DMCA / Copyright', summary: 'How to report content on GateTest that you believe infringes your copyright, and how to answer a report made against you.' },
  { slug: 'do-not-sell', title: 'Do Not Sell or Share', summary: 'GateTest does not sell or share personal information. What that means, and how to make a request anyway.' },
  { slug: 'california-notice', title: 'California Notice', summary: 'The notice at collection and the privacy rights of California residents under the CCPA and CPRA.' },
  { slug: 'children', title: "Children's Privacy", summary: 'GateTest is a developer tool for adults. What we do about personal data from children.' },
  { slug: 'security', title: 'Security & Disclosure', summary: 'How to report a security vulnerability in GateTest, what is in scope, and the safe harbour for good-faith research.' },
  { slug: 'ai-transparency', title: 'AI Transparency', summary: 'Where GateTest uses AI and where it does not, what is sent to the AI provider, how long it is kept, and how to keep your code out of it.' },
  { slug: 'accessibility', title: 'Accessibility', summary: 'The accessibility standard GateTest builds its website towards, known limitations, and how to report a barrier.' },
];

module.exports = { LEGAL_DOCUMENTS };

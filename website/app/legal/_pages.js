/**
 * The legal policy set: the ONE list of GateTest's policy documents.
 *
 * The document rail on every policy (`components/legal/LegalDocument.tsx`),
 * the site footer, the sitemap (`lib/seo/static-routes.js`) and the IndexNow
 * list (`lib/seo/all-urls.js`) all read this list, so a policy cannot exist
 * without being linked, or be linked without existing.
 *
 * A page whose `requires` names facts that `_facts.js` does not hold yet is
 * GATED: it is left out of every list here and its route answers 404, so a
 * visitor never meets a legal notice with holes in it. It opens by itself in
 * the commit that records the facts. tests/legal-policy-set.test.js holds
 * all of this.
 *
 * Plain CommonJS for the same reason as `_facts.js`.
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports -- CommonJS on purpose, like _facts.js (which the lint config exempts by name)
const F = require('./_facts');

/**
 * @typedef {Object} LegalPage
 * @property {string} slug
 * @property {string} href
 * @property {string} label
 * @property {'Terms'|'Privacy'|'Trust'} group
 * @property {string[]} [requires] COMPANY keys the page cannot be published without
 */

/** @type {LegalPage[]} */
const LEGAL_PAGES = [
  { slug: 'terms', label: 'Terms of Service', group: 'Terms' },
  { slug: 'acceptable-use', label: 'Acceptable Use Policy', group: 'Terms' },
  { slug: 'sla', label: 'Service Level Agreement', group: 'Terms' },
  { slug: 'refunds', label: 'Refund Policy', group: 'Terms' },
  { slug: 'dmca', label: 'DMCA / Copyright', group: 'Terms' },

  { slug: 'privacy', label: 'Privacy Policy', group: 'Privacy' },
  { slug: 'cookies', label: 'Cookie Policy', group: 'Privacy' },
  { slug: 'dpa', label: 'Data Processing Addendum', group: 'Privacy' },
  { slug: 'sub-processors', label: 'Sub-processors', group: 'Privacy' },
  { slug: 'do-not-sell', label: 'Do Not Sell or Share', group: 'Privacy' },
  { slug: 'california-notice', label: 'California Notice', group: 'Privacy' },
  { slug: 'children', label: "Children's Privacy", group: 'Privacy' },

  { slug: 'security', label: 'Security & Disclosure', group: 'Trust' },
  { slug: 'ai-transparency', label: 'AI Transparency', group: 'Trust' },
  { slug: 'accessibility', label: 'Accessibility', group: 'Trust' },
  { slug: 'compliance', label: 'Corporate Compliance', group: 'Trust', requires: [...F.COMPANY_REQUIRED, 'complianceStatementApproved'] },
  { slug: 'impressum', label: 'Impressum / Legal Notice', group: 'Trust', requires: F.COMPANY_REQUIRED },
].map((p) => ({ ...p, href: `/legal/${p.slug}` }));

const LEGAL_GROUPS = ['Terms', 'Privacy', 'Trust'];

function find(slug) {
  const page = LEGAL_PAGES.find((p) => p.slug === slug);
  if (!page) throw new Error(`legal pages: "${slug}" is not in LEGAL_PAGES`);
  return page;
}

/** The facts a page still waits for; empty when it can be published. */
function missingFacts(slug, company = F.COMPANY) {
  return (find(slug).requires || []).filter((k) => !company[k] || !String(company[k]).trim());
}

/** True when the page may be linked, listed and served. */
function isPublished(slug, company = F.COMPANY) {
  return missingFacts(slug, company).length === 0;
}

/** The policies a visitor can reach today, in rail order. */
function publishedLegalPages(company = F.COMPANY) {
  return LEGAL_PAGES.filter((p) => isPublished(p.slug, company));
}

/** The routes held back, for the sitemap's exclusion list. */
function gatedLegalRoutes(company = F.COMPANY) {
  return LEGAL_PAGES.filter((p) => !isPublished(p.slug, company)).map((p) => p.href);
}

module.exports = { LEGAL_PAGES, LEGAL_GROUPS, missingFacts, isPublished, publishedLegalPages, gatedLegalRoutes };

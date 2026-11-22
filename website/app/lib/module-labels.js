'use strict';

/**
 * The customer's name for an engine module on the website scan result: ONE definition (Doctrine #4).
 * The engine's camelCase ids (webHeaders, consoleErrors) are internal; a page prints these. A module not
 * listed is humanised from its id ("someNewCheck" -> "Some new check"), never printed as the raw id.
 * The suite behind the web scan is `suites.web` in src/core/config.js; tests/module-labels.test.js
 * fails when a module of that suite has no entry here.
 */
const MODULE_LABELS = Object.freeze({
  memory: 'Scan memory',
  webHeaders: 'Security headers',
  tlsSecurity: 'TLS configuration',
  cookieSecurity: 'Cookies',
  accessibility: 'Accessibility',
  seo: 'SEO',
  performance: 'Performance audit',
  liveCrawler: 'Live page crawl',
  links: 'Links',
  runtimeErrors: 'Browser errors',
  explorer: 'Interaction exploration',
  visualRegression: 'Visual regression',
  interactiveElements: 'Interactive elements',
  apiHealth: 'API health',
  performanceBudget: 'Performance budget',
  mobileRendering: 'Mobile rendering',
  formTesting: 'Form testing',
  consoleErrors: 'Console errors',
  designSystemCompliance: 'Design consistency',
  crossBrowser: 'Cross-browser',
});

/** @param {unknown} id @returns {string} */
function moduleLabel(id) {
  const key = typeof id === 'string' ? id : '';
  if (Object.prototype.hasOwnProperty.call(MODULE_LABELS, key)) return MODULE_LABELS[key];
  const spaced = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[-_]+/g, ' ').trim().toLowerCase();
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : 'Check';
}

module.exports = { MODULE_LABELS, moduleLabel };

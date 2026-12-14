'use strict';

/**
 * The README badge's embed strings, in ONE place.
 *
 * The badge page (/badge) and the playground result both print a snippet a
 * visitor pastes into a README we can never edit. Until 2026-11-22 they
 * disagreed: the Markdown said `/badge/owner/repo.svg`, the HTML snippet and
 * the playground said `/badge/owner/repo`, and the badge linked to
 * `/playground?ref=badge`, `/?ref=badge` and `/score/<repo>?ref=badge` on three pages.
 * The image path always carries `.svg` (the route strips it); the link always
 * lands on that repository's score page (/score/owner/repo).
 *
 * Plain CJS (like public-facts.js) so tests can require() it.
 */

const { siteUrl, badgeUrl } = require('./site-url');
const { withRef } = require('./attribution');

const BADGE_LINK_PATH = '/score';
const GRADE_PAGE_LINK_PATH = '/r';
const GRADE_PAGES_FLAG = 'GATETEST_GRADE_PAGES_ENABLED';
// off-by-default: 2026-11-22 GT-D.8 dark grade pages; see docs/ops/FEATURE-SWITCHES.md (class c)
const isGradePagesEnabled = (env) => (env && typeof env === 'object' ? env : (typeof process !== 'undefined' && process.env ? process.env : {}))[GRADE_PAGES_FLAG] === '1';

/** The image URL for `owner/repo`. */
function badgeImageUrl(ownerRepo) { return badgeUrl(`/badge/${ownerRepo}.svg`); }

/** The link target for `owner/repo`, attributed to the badge channel. */
function badgeLinkTarget(ownerRepo, env) {
  if (isGradePagesEnabled(env)) return withRef(siteUrl(`${GRADE_PAGE_LINK_PATH}/${ownerRepo}`), 'badge');
  return withRef(siteUrl(`${BADGE_LINK_PATH}/${ownerRepo}`), 'badge');
}

/** Markdown embed. `alt` defaults to the product name. */
function badgeMarkdown(ownerRepo, alt = 'GateTest', env) {
  return `[![${alt}](${badgeImageUrl(ownerRepo)})](${badgeLinkTarget(ownerRepo, env)})`;
}

/** HTML embed. */
function badgeHtml(ownerRepo, env) {
  return `<a href="${badgeLinkTarget(ownerRepo, env)}"><img src="${badgeImageUrl(ownerRepo)}" alt="GateTest"></a>`;
}

/** reStructuredText embed. */
function badgeRst(ownerRepo, env) {
  return `.. image:: ${badgeImageUrl(ownerRepo)}\n   :target: ${badgeLinkTarget(ownerRepo, env)}\n   :alt: GateTest`;
}

module.exports = { BADGE_LINK_PATH, GRADE_PAGE_LINK_PATH, isGradePagesEnabled, badgeImageUrl, badgeLinkTarget, badgeMarkdown, badgeHtml, badgeRst };

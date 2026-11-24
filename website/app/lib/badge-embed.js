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

/** Where a click on the badge goes: that repository's score page (the free-scan result already linked there). */
const BADGE_LINK_PATH = '/score';

/** The image URL for `owner/repo`. */
function badgeImageUrl(ownerRepo) {
  return badgeUrl(`/badge/${ownerRepo}.svg`);
}

/** The link target for `owner/repo`, attributed to the badge channel. */
function badgeLinkTarget(ownerRepo) {
  return withRef(siteUrl(`${BADGE_LINK_PATH}/${ownerRepo}`), 'badge');
}

/** Markdown embed. `alt` defaults to the product name. */
function badgeMarkdown(ownerRepo, alt = 'GateTest') {
  return `[![${alt}](${badgeImageUrl(ownerRepo)})](${badgeLinkTarget(ownerRepo)})`;
}

/** HTML embed. */
function badgeHtml(ownerRepo) {
  return `<a href="${badgeLinkTarget(ownerRepo)}"><img src="${badgeImageUrl(ownerRepo)}" alt="GateTest"></a>`;
}

/** reStructuredText embed. */
function badgeRst(ownerRepo) {
  return `.. image:: ${badgeImageUrl(ownerRepo)}\n   :target: ${badgeLinkTarget(ownerRepo)}\n   :alt: GateTest`;
}

module.exports = { BADGE_LINK_PATH, badgeImageUrl, badgeLinkTarget, badgeMarkdown, badgeHtml, badgeRst };

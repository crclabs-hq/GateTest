'use strict';
/**
 * The free-for-public-repositories entitlement, in words (GT-D.7, decision
 * D-AL, Craig 2026-10-27: "Yes, free for public repos"). The pricing page
 * renders this sentence; tests/free-public-pr-comments.test.js holds the
 * Marketplace listing and the CLAUDE.md pricing table to the same facts.
 *
 * It describes behaviour the code in lib/public-pr-comment.js implements and
 * says nothing about price: no other tier, plan or amount changes with it.
 * Plain CommonJS, no dependencies.
 */

/** One sentence for the pricing page. */
const FREE_PUBLIC_REPOS_LINE =
  'Public repositories are free on every pull request, through the GitHub App and the GitHub Action: one comment per pull request, updated in place, listing only the findings in lines the change touched, and no comment at all when the change is clean. Private repositories are unchanged.';

module.exports = { FREE_PUBLIC_REPOS_LINE };

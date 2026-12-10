'use strict';

/**
 * GT-C.26: embeddable status snippets for a public repo's verdict badge.
 * One generator for markdown, HTML and iframe so the docs and the UI never hand-write them.
 * The URLs point at the visibility-gated verdict endpoint, so a private or unknown repo
 * embeds as the neutral "not public" badge, never a score.
 */

const { siteUrl } = require('./site-url');

const NAME = /^[A-Za-z0-9_.-]+$/;

/** Endpoint URLs for owner/repo, or null when the name is not a plain owner/repo. */
function badgeUrls(owner, repo, base = siteUrl()) {
  if (!NAME.test(owner || '') || !NAME.test(repo || '')) return null;
  const path = `${base}/api/badge/verdict/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  return { svg: `${path}.svg`, json: path, page: `${base}/badge` };
}

/** { markdown, html, iframe } for owner/repo, or null for an invalid name. */
function badgeSnippets(owner, repo, base) {
  const u = badgeUrls(owner, repo, base);
  if (!u) return null;
  const alt = 'GateTest verdict';
  return {
    markdown: `[![${alt}](${u.svg})](${u.page})`,
    html: `<a href="${u.page}"><img src="${u.svg}" alt="${alt}" height="20"></a>`,
    iframe: `<iframe src="${u.svg}" title="${alt}" width="170" height="20" frameborder="0" loading="lazy"></iframe>`,
  };
}

module.exports = { badgeUrls, badgeSnippets };

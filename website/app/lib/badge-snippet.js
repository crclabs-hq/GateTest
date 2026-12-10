'use strict';

/** GT-C.26: the one generator of embed snippets (markdown, HTML, iframe) for the visibility-gated verdict badge. */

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

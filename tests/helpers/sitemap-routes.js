'use strict';

/**
 * The sitemap's fixed-path pages as one newline-joined string, so a test can
 * `assert.match(listedRoutes(), /^\/changelog$/m)`. The list is the one the
 * sitemap itself emits (website/app/lib/seo/static-routes.js).
 */
const path = require('node:path');

const APP = path.join(__dirname, '..', '..', 'website', 'app');
const { sitemapStaticRoutes } = require(path.join(APP, 'lib', 'seo', 'static-routes.js'));

function listedRoutes() {
  return sitemapStaticRoutes(APP).join('\n');
}

/** A regexp matching exactly one listed route, e.g. routeRe('/compare/snyk'). */
function routeRe(route) {
  return new RegExp(`^${route.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}$`, 'm');
}

module.exports = { listedRoutes, routeRe };

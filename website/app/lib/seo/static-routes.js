'use strict';

/**
 * The ONE definition of "which static pages the site lists for search".
 *
 * The sitemap (app/sitemap.ts) and the IndexNow submission list
 * (lib/seo/all-urls.js) both ask this module, so they cannot disagree, and a
 * new public page is listed the day it is created instead of the day someone
 * remembers. Dynamic routes ([slug]) are expanded from their catalogues in
 * sitemap.ts; this module covers the pages with a fixed path.
 *
 * A page is either listed or named in SITEMAP_EXCLUDE with a reason.
 * tests/sitemap-routes.test.js fails for a page that is neither, and for an
 * exclusion whose page no longer exists.
 */

const fs = require('node:fs');
const path = require('node:path');

/**
 * Routes kept out of the sitemap. A key ending in `/*` excludes the whole
 * subtree. Every entry says why: auth-gated, flow-only, not a working
 * feature (noindex), or deliberately unlisted.
 */
const SITEMAP_EXCLUDE = {
  '/account/*': 'auth-gated account settings',
  '/admin/*': 'operator console behind auth; robots disallows it',
  '/billing': 'auth-gated subscription management',
  '/dashboard/*': 'auth-gated; redirects to /login; robots disallows it',
  '/checkout': 'checkout flow, not content; robots disallows it',
  '/checkout/cancel': 'checkout flow step',
  '/checkout/success': 'checkout flow step',
  '/connect/gluecron': 'permanent redirect to /connect/merjax (the host was renamed)',
  '/connect/merjax': 'not available yet; marked noindex',
  '/fixes': 'no fixes recorded yet; marked noindex',
  '/testing': 'auto-fix cycle log with no merged fix yet; marked noindex',
  '/github/installed': 'post-install landing, reached from the App flow only',
  '/login/*': 'sign-in flow',
  '/pipeline-trace': 'operator-console product page with no inbound links',
  '/triage': 'operator-console product page with no inbound links',
  '/scan/preview': 'scan result flow',
  '/scan/status': 'transient scan page; robots disallows it',
};

const PAGE_FILE = /^page\.(tsx|ts|jsx|js)$/;

function findAppDir(cwd) {
  const candidates = [
    path.join(cwd, 'app'),
    path.join(cwd, 'website', 'app'),
    path.resolve(__dirname, '..', '..'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'layout.tsx'))) return c;
  }
  throw new Error(`static-routes: cannot find the Next app directory (looked in ${candidates.join(', ')})`);
}

/** Every fixed-path page under the app directory, as routes like "/compare/snyk" ("/" for home). */
function discoverStaticRoutes(appDir = findAppDir(process.cwd())) {
  const routes = [];
  (function walk(dir, segs) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const n = entry.name;
        if (n === 'node_modules' || (segs.length === 0 && n === 'api') || n.startsWith('_') || n.startsWith('@')) continue;
        if (n.startsWith('[')) continue; // dynamic: expanded from its catalogue
        // Route groups "(x)" do not appear in the URL.
        walk(path.join(dir, n), /^\(.*\)$/.test(n) ? segs : [...segs, n]);
      } else if (PAGE_FILE.test(entry.name)) {
        routes.push('/' + segs.join('/'));
      }
    }
  })(appDir, []);
  return [...new Set(routes)].sort();
}

/**
 * Policy pages held back until their facts exist (app/legal/_pages.js): the
 * route answers 404, so it is not listed. Computed, not typed, so a page
 * lists itself in the commit that records its facts.
 */
function gatedRoutes() {
  return require('../../legal/_pages').gatedLegalRoutes();
}

function isExcluded(route) {
  if (gatedRoutes().includes(route)) return true;
  return Object.keys(SITEMAP_EXCLUDE).some((k) =>
    k.endsWith('/*') ? route === k.slice(0, -2) || route.startsWith(k.slice(0, -1)) : route === k);
}

/** The fixed-path pages the sitemap lists. */
function sitemapStaticRoutes(appDir) {
  return discoverStaticRoutes(appDir).filter((r) => !isExcluded(r));
}

module.exports = { SITEMAP_EXCLUDE, discoverStaticRoutes, sitemapStaticRoutes, isExcluded };

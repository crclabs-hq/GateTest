'use strict';

/**
 * Is the scanned site WordPress? Decides what a WordPress scan may say (Doctrine 1 and 6): "no exposed xmlrpc.php"
 * on a site that is not WordPress is not a clean WordPress result, it is NOT CHECKED. Pure: no I/O.
 */

const { pageProblem } = require('./page-content-assess');

/** The checks that mean nothing on a site that is not WordPress. The rest (malware, PHP end-of-life, exposed files) judge any site. */
const WP_ONLY_MODULES = Object.freeze([
  'wpVersionLeak', 'wpXmlrpcExposed', 'wpPluginCveCheck', 'wpUserEnumerate',
  'wpAdminProtection', 'wpThemeAbandonment', 'wpBackupValidation',
]);

const NOT_WORDPRESS_REASON = 'this does not look like a WordPress site, so the WordPress-specific checks were not run';

/** WordPress's own marks in a page: asset paths, the REST API link, the generator tag. */
const HOME_MARKS = /\\?\/wp-(?:content|includes)\\?\/|\\?\/wp-json\\?\/|https:\\?\/\\?\/api\.w\.org\\?\/|name=["']generator["'][^>]{0,80}WordPress/i;

/** A probe that saw WordPress itself says so (`wordpressProof`); a WordPress probe's finding is verified from content, so it too is proof of WordPress whatever the home page shows. */
function probeProof(results) {
  return results.some((r) => r && Array.isArray(r.checks) && r.checks.some((c) => c && (c.wordpressProof === true || (c.passed === false && !c.notChecked
    && (WP_ONLY_MODULES.includes(r.module || r.name) || /^wp-exposed-files:found:(?:readme\.html|wp-config|wp-content)/.test(String(c.name)))))));
}

/**
 * Is the site known NOT to be WordPress? True only when its home page was read, answered normally and carries no
 * WordPress mark, and no probe proved WordPress. A page that was not read is unknown: false, the modules speak for themselves.
 * @param {{status?: number, html?: string, headers?: unknown}|null|undefined} livePage
 * @param {Array<object>} results per-module results
 */
function isNotWordPress(livePage, results) {
  if (typeof livePage?.html !== 'string' || pageProblem(livePage)) return false;
  const h = livePage.headers;
  const link = h && typeof h.get === 'function' ? h.get('link') || '' : '';
  return !HOME_MARKS.test(livePage.html) && !HOME_MARKS.test(String(link)) && !probeProof(results || []);
}

module.exports = { WP_ONLY_MODULES, NOT_WORDPRESS_REASON, isNotWordPress };

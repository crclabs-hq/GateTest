/**
 * WordPress — PHP version + EOL detection.
 *
 * Painkiller #6 from docs/wp-painkillers-v1.md: "PHP version forced
 * upgrade by host → site goes white-screen." Hosts force PHP version
 * upgrades on a schedule; if your theme + plugins aren't PHP-8.x
 * compatible, the upgrade breaks the site. Customers who know their
 * PHP version is at end-of-life can plan the upgrade. Customers who
 * don't know get caught flat-footed.
 *
 * Detection strategy:
 *
 *   1. X-Powered-By header — PHP/X.Y.Z is the canonical signal. Many
 *      hosts strip this (Cloudflare, WP Engine) but Apache + nginx with
 *      default PHP-FPM config emit it.
 *
 *   2. Error-page fingerprint — visit a non-existent path or a path
 *      that triggers a PHP fatal; PHP's default error page leaks the
 *      version in the footer.
 *
 *   3. WordPress dashboard fingerprint — feed/?feed=atom emits
 *      generator info that occasionally includes PHP version on older
 *      installs.
 *
 *   4. /readme.html fingerprint — WordPress core's readme.html
 *      sometimes mentions the PHP requirement which gives a lower bound.
 *
 * Support dates live in PHP_BRANCHES below (published by php.net); the
 * status of a branch is DERIVED from today's date, never stored. A branch
 * newer than the table is reported NOT CHECKED, not as a pass.
 *
 * Module ID: 99 (WordPress family).
 * Pre-authorisation: Craig 2026-05-13 — WordPress side product Boss Rule D.
 */

const BaseModule = require('./base-module');
const { failureDetails } = require('../core/diagnostic');
const { guardedFetch } = require('../core/guarded-fetch');
const { readBoundedText } = require('../core/bounded-body');

// Published PHP branch dates, ISO yyyy-mm-dd. activeEnd = end of active
// (bug-fix) support, securityEnd = end of life (last security release).
// Sources, read 2026-11-13:
//   8.2-8.5   https://www.php.net/supported-versions.php
//   security end for 8.1 and older: https://www.php.net/eol.php
//   release and active-support dates: https://endoflife.date/api/php.json
//     (which mirrors php.net; php.net lists them only for supported branches)
const PHP_TABLE_CHECKED_ON = '2026-11-13';
const PHP_BRANCHES = {
  '4.0': { released: '2000-05-22', activeEnd: '2001-06-23', securityEnd: '2001-06-23' },
  '4.1': { released: '2001-12-10', activeEnd: '2002-03-12', securityEnd: '2002-03-12' },
  '4.2': { released: '2002-04-22', activeEnd: '2002-09-06', securityEnd: '2002-09-06' },
  '4.3': { released: '2002-12-27', activeEnd: '2005-03-31', securityEnd: '2005-03-31' },
  '4.4': { released: '2005-07-11', activeEnd: '2007-12-31', securityEnd: '2008-08-07' },
  '5.0': { released: '2004-07-13', activeEnd: '2005-09-05', securityEnd: '2005-09-05' },
  '5.1': { released: '2005-11-24', activeEnd: '2006-08-24', securityEnd: '2006-08-24' },
  '5.2': { released: '2006-11-02', activeEnd: '2008-11-02', securityEnd: '2011-01-06' },
  '5.3': { released: '2009-06-30', activeEnd: '2011-06-30', securityEnd: '2014-08-14' },
  '5.4': { released: '2012-03-01', activeEnd: '2014-09-14', securityEnd: '2015-09-14' },
  '5.5': { released: '2013-06-20', activeEnd: '2015-07-10', securityEnd: '2016-07-21' },
  '5.6': { released: '2014-08-28', activeEnd: '2017-01-19', securityEnd: '2018-12-31' },
  '7.0': { released: '2015-12-03', activeEnd: '2018-01-04', securityEnd: '2019-01-10' },
  '7.1': { released: '2016-12-01', activeEnd: '2018-12-01', securityEnd: '2019-12-01' },
  '7.2': { released: '2017-11-30', activeEnd: '2019-11-30', securityEnd: '2020-11-30' },
  '7.3': { released: '2018-12-06', activeEnd: '2020-12-06', securityEnd: '2021-12-06' },
  '7.4': { released: '2019-11-28', activeEnd: '2021-11-28', securityEnd: '2022-11-28' },
  '8.0': { released: '2020-11-26', activeEnd: '2022-11-26', securityEnd: '2023-11-26' },
  '8.1': { released: '2021-11-25', activeEnd: '2023-11-25', securityEnd: '2025-12-31' },
  '8.2': { released: '2022-12-08', activeEnd: '2024-12-31', securityEnd: '2026-12-31' },
  '8.3': { released: '2023-11-23', activeEnd: '2025-12-31', securityEnd: '2027-12-31' },
  '8.4': { released: '2024-11-21', activeEnd: '2026-12-31', securityEnd: '2028-12-31' },
  '8.5': { released: '2025-11-20', activeEnd: '2027-12-31', securityEnd: '2029-12-31' },
};

function isoDay(now) {
  const d = now instanceof Date ? now : new Date(now);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

function branchOrder(a, b) {
  const [am, an] = a.split('.').map(Number);
  const [bm, bn] = b.split('.').map(Number);
  return am - bm || an - bn;
}

/**
 * Support status of a branch on a given day, derived from the dates.
 * Returns 'active' | 'security-only' | 'eol' | 'not-checked' (branch not in
 * the table, e.g. newer than it, or an unreadable clock). The end dates are
 * inclusive: on the last day a branch still has the older status.
 */
function phpStatus(branch, now) {
  const e = PHP_BRANCHES[branch];
  const today = isoDay(now);
  if (!e || !today) return 'not-checked';
  if (today <= e.activeEnd) return 'active';
  if (today <= e.securityEnd) return 'security-only';
  return 'eol';
}

/** Newest released branch that is still in active support on `now`, or null. */
function recommendedBranch(now) {
  const today = isoDay(now);
  const ok = Object.keys(PHP_BRANCHES)
    .filter((b) => today && PHP_BRANCHES[b].released <= today && phpStatus(b, now) === 'active')
    .sort(branchOrder);
  return ok.length ? ok[ok.length - 1] : null;
}

class WpPhpVersionEolModule extends BaseModule {
  constructor() {
    super(
      'wpPhpVersionEol',
      'WordPress — detects the running PHP version and flags it if end-of-life (no security patches)'
    );
  }

  async run(result, config) {
    const moduleConfig = (config && config.wpPhpVersionEol) || {};
    const url = moduleConfig.url
      || (config && config.targetUrl)
      || (config && config.wpUrl);
    if (!url) {
      result.addCheck('wp-php-eol:no-url', true, {
        severity: 'info',
        notChecked: true,
        message: 'wpPhpVersionEol: NOT CHECKED, no URL provided (WP-URL mode only)',
      });
      return;
    }
    const normalised = this._normaliseBaseUrl(url);
    if (!normalised) {
      result.addCheck('wp-php-eol:bad-url', false, {
        severity: 'error',
        message: `wpPhpVersionEol: cannot parse URL "${url}"`,
      });
      return;
    }

    // Bound. Extracting the method bare loses `this`, so any `this._x()` inside
    // it throws — and every probe's catch turns that into a passed check, so
    // the module reports a clean site having never completed a request.
    // wpVersionLeak shipped exactly that (2026-09-02). The other WP modules
    // survived only because their _defaultFetch happened not to call `this`.
    const fetchFn = moduleConfig.fetchFn || this._defaultFetch.bind(this);
    const timeoutMs = Math.max(1000, Math.min(moduleConfig.timeoutMs || 8000, 30000));

    // 1. X-Powered-By header on homepage
    let version = null;
    let source = null;
    try {
      const res = await fetchFn(`${normalised}/`, { method: 'GET', timeoutMs });
      const poweredBy = (res.headers && (res.headers['x-powered-by'] || res.headers['X-Powered-By'])) || '';
      const m = String(poweredBy).match(/PHP\/(\d+\.\d+(?:\.\d+)?)/i);
      if (m) {
        version = m[1];
        source = 'X-Powered-By header';
      }
    } catch (err) {
      result.addCheck('wp-php-eol:homepage-error', true, {
        severity: 'info',
        notChecked: true,
        ...failureDetails('Could not fetch the homepage.', err),
      });
    }

    // 2. Error page fingerprint
    if (!version) {
      try {
        const probe = `gatetest-probe-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const res = await fetchFn(`${normalised}/${probe}.php`, { method: 'GET', timeoutMs });
        // PHP's default error page sometimes includes "PHP/X.Y.Z" footer
        const m = (res.body || '').match(/PHP\/(\d+\.\d+(?:\.\d+)?)/);
        if (m) {
          version = m[1];
          source = 'error-page footer';
        } else {
          // Apache server-version footer sometimes carries it too
          const poweredBy = (res.headers && res.headers['x-powered-by']) || '';
          const m2 = String(poweredBy).match(/PHP\/(\d+\.\d+(?:\.\d+)?)/i);
          if (m2) {
            version = m2[1];
            source = 'X-Powered-By on error page';
          }
        }
      } catch {
        // error-ok — Per-probe failure is OK; just means we can't detect via this path
      }
    }

    if (!version) {
      result.addCheck('wp-php-eol:not-detected', true, {
        severity: 'info',
        notChecked: true,
        message: 'wpPhpVersionEol: NOT CHECKED. The PHP version could not be read from headers or the error-page fingerprint, so no support verdict is given. Site is likely behind a CDN that strips X-Powered-By (Cloudflare, WP Engine, etc.). Check your hosting control panel.',
      });
      return;
    }

    // Strip patch component for status lookup (8.1.27 -> 8.1)
    const majorMinor = version.split('.').slice(0, 2).join('.');
    const now = moduleConfig.now !== undefined ? moduleConfig.now : new Date();
    const status = phpStatus(majorMinor, now);
    const entry = PHP_BRANCHES[majorMinor];
    const rec = recommendedBranch(now);
    const recText = rec ? `PHP ${rec} (actively supported until ${PHP_BRANCHES[rec].activeEnd})` : 'a currently supported PHP branch (see https://www.php.net/supported-versions.php)';
    const tableNote = `(php.net dates, table checked ${PHP_TABLE_CHECKED_ON})`;

    if (status === 'eol') {
      const monthsSinceEol = this._monthsBetween(entry.securityEnd, new Date(isoDay(now)));
      result.addCheck(`wp-php-eol:eol:${majorMinor}`, false, {
        severity: 'error',
        message:
          `Server is running PHP ${version} (detected via ${source}). This branch reached end-of-life on ${entry.securityEnd} ${tableNote}, ` +
          `${monthsSinceEol > 0 ? `${monthsSinceEol} months ago` : 'recently'}. No security patches. ` +
          `Your site is exposed to every PHP CVE published since the EOL date. ` +
          `Fix: contact your host and ask to upgrade to ${recText}. Before upgrading, run WordPress's "Site Health" page ` +
          `(Tools -> Site Health -> Info -> Server) to flag plugins / themes that aren't compatible. ` +
          `The version comes from a response header the host controls, so confirm it in your hosting panel.`,
      });
    } else if (status === 'security-only') {
      result.addCheck(`wp-php-eol:security-only:${majorMinor}`, false, {
        severity: 'warning',
        message:
          `Server is running PHP ${version} (detected via ${source}). This branch is in security-fix-only mode ${tableNote}: ` +
          `active support ended ${entry.activeEnd}, end of life is ${entry.securityEnd}. ` +
          `Plan an upgrade to ${recText} before ${entry.securityEnd}.`,
      });
    } else if (status === 'active') {
      result.addCheck(`wp-php-eol:active:${majorMinor}`, true, {
        severity: 'info',
        evidence: true,
        message:
          `Server is running PHP ${version} (detected via ${source}). This branch is in active support until ${entry.activeEnd}, security patches until ${entry.securityEnd} ${tableNote}.`,
      });
    } else {
      const newest = Object.keys(PHP_BRANCHES).sort(branchOrder).pop();
      result.addCheck(`wp-php-eol:not-checked:${version}`, true, {
        severity: 'info',
        notChecked: true,
        message:
          `wpPhpVersionEol: NOT CHECKED. PHP ${version} is not in this module's support table (checked ${PHP_TABLE_CHECKED_ON}; newest branch ${newest}), ` +
          `so no support verdict is given. It may be newer than the table; verify on https://www.php.net/supported-versions.php`,
      });
    }
  }

  _monthsBetween(isoDate, now) {
    try {
      const then = new Date(isoDate);
      const diffMs = now.getTime() - then.getTime();
      return Math.round(diffMs / (1000 * 60 * 60 * 24 * 30.4375));
    } catch {
      return 0;
    }
  }

  _normaliseBaseUrl(input) {
    if (!input || typeof input !== 'string') return null;
    let raw = input.trim();
    if (!raw) return null;
    if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;
    try {
      const u = new URL(raw);
      return `${u.protocol}//${u.host}`;
    } catch {
      return null;
    }
  }

  async _defaultFetch(url, opts) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), opts.timeoutMs || 8000);
    try {
      // A hosted scan (our box, a stranger's URL) re-validates every redirect hop
      // (src/core/guarded-fetch.js); only the CLI on the operator's own machine (hosted === false) does not.
      const { response: res } = await guardedFetch(url, {
        method: opts.method || 'GET',
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; GateTest-WP-Scanner/1.0)' },
        signal: ac.signal,
      }, this._egress());
      const headersObj = {};
      res.headers.forEach((v, k) => { headersObj[k.toLowerCase()] = v; });
      // A body that cannot be read in full throws (bounded-body.js): the probe is then reported not checked, never judged on a partial page.
      const body = await readBoundedText(res, { maxBytes: 32 * 1024, signal: ac.signal });
      return {
        status: res.status,
        headers: headersObj,
        body,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

module.exports = WpPhpVersionEolModule;
module.exports.PHP_BRANCHES = PHP_BRANCHES;
module.exports.phpStatus = phpStatus;
module.exports.recommendedBranch = recommendedBranch;

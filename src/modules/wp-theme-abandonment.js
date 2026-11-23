/**
 * WordPress — Active theme + abandonment detection.
 *
 * Painkiller #10 from docs/wp-painkillers-v1.md, theme variant: active
 * theme not updated in 18+ months is a security + compatibility risk.
 * Themes can carry the same XSS / authentication / RCE vulnerabilities
 * that plugins do, with the added problem that switching themes is
 * a much bigger UX risk than swapping a plugin.
 *
 * Detection strategy:
 *
 *   1. Active theme slug from homepage:
 *      WordPress emits `wp-content/themes/<slug>/style.css?ver=X` in
 *      the <head>. The slug is reliable; the version is best-effort.
 *
 *   2. Cross-reference against KNOWN_BAD_THEMES, a list of entries each
 *      confirmed against a public record. That list is EMPTY today: the
 *      previous entries attached CVE ids that belong to other products on the
 *      public record (CVE-2024-1234 is Exclusive Addons for Elementor,
 *      CVE-2024-3506 is Milestone XProtect, CVE-2024-5615 is the Open Graph
 *      plugin, CVE-2024-9080 a Student Record System, CVE-2024-9100
 *      ManageEngine Analytics Plus, CVE-2024-3340 Colibri Page Builder; all
 *      read 2026-11-13) and the "deprecated" and last-release claims had no
 *      source. Every detected theme is therefore reported NOT CHECKED.
 *
 *   3. The report names the detected theme so the customer can verify it.
 *
 * Module ID: 100 (WordPress family).
 * Pre-authorisation: Craig 2026-05-13 — WordPress side product Boss Rule D.
 */

const BaseModule = require('./base-module');
const { failureDetails } = require('../core/diagnostic');
const { guardedFetch } = require('../core/guarded-fetch');
const { readBoundedText } = require('../core/bounded-body');

// Verified theme advisories. An entry belongs here only when its product,
// affected range and id were confirmed against the public record; each needs
// `slug`, `status` ('cve' | 'abandoned' | 'deprecated'), `reason` naming the id
// and the affected range, `source`, `checkedOn`, optional `lastReleaseDate`
// and `suggestedReplacement`. Empty on 2026-11-13: see the header.
const KNOWN_BAD_THEMES = [];

// Match the canonical theme-asset URL pattern
const THEME_URL_REGEX = /\/wp-content\/themes\/([a-z0-9-]+)\/style\.css(?:\?ver=([0-9.]+))?/i;
// Fallback — sometimes themes load assets from a non-style.css path
const THEME_URL_FALLBACK_REGEX = /\/wp-content\/themes\/([a-z0-9-]+)\//gi;

class WpThemeAbandonmentModule extends BaseModule {
  constructor() {
    super(
      'wpThemeAbandonment',
      'WordPress — detects the active theme; reports it as not checked unless a verified advisory list is supplied'
    );
  }

  async run(result, config) {
    const moduleConfig = (config && config.wpThemeAbandonment) || {};
    const url = moduleConfig.url
      || (config && config.targetUrl)
      || (config && config.wpUrl);
    if (!url) {
      result.addCheck('wp-theme:no-url', true, {
        severity: 'info',
        notChecked: true,
        message: 'wpThemeAbandonment: NOT CHECKED, no URL provided (WP-URL mode only)',
      });
      return;
    }
    const normalised = this._normaliseBaseUrl(url);
    if (!normalised) {
      result.addCheck('wp-theme:bad-url', false, {
        severity: 'error',
        message: `wpThemeAbandonment: cannot parse URL "${url}"`,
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
    const badList = Array.isArray(moduleConfig.knownBadThemes) ? moduleConfig.knownBadThemes : KNOWN_BAD_THEMES;

    // Fetch homepage
    let html;
    try {
      const res = await fetchFn(`${normalised}/`, { timeoutMs });
      if (res.status < 200 || res.status >= 300 || typeof res.body !== 'string') {
        result.addCheck('wp-theme:fetch-failed', true, {
          severity: 'info',
          notChecked: true,
          message: `Could not fetch homepage (status ${res.status}) — theme detection skipped (NOT CHECKED)`,
        });
        return;
      }
      html = res.body;
    } catch (err) {
      result.addCheck('wp-theme:fetch-error', true, {
        severity: 'info',
        notChecked: true,
        ...failureDetails('Homepage fetch failed. Theme detection skipped.', err),
      });
      return;
    }

    // Detect theme
    let slug = null;
    let version = null;
    const m = html.match(THEME_URL_REGEX);
    if (m) {
      slug = m[1];
      version = m[2] || null;
    } else {
      THEME_URL_FALLBACK_REGEX.lastIndex = 0;
      const fm = THEME_URL_FALLBACK_REGEX.exec(html);
      if (fm) slug = fm[1];
    }

    if (!slug) {
      result.addCheck('wp-theme:not-detected', true, {
        severity: 'info',
        notChecked: true,
        message: 'wpThemeAbandonment: NOT CHECKED. Could not detect active theme from homepage HTML. Site may use a heavy caching layer or block theme-path references.',
      });
      return;
    }

    // Cross-reference against KNOWN_BAD_THEMES
    const badEntry = badList.find((b) => b.slug === slug);
    if (badEntry) {
      const severity = badEntry.status === 'cve' ? 'error' : 'warning';
      const verLabel = version ? ` (detected v${version})` : '';
      const replaceHint = badEntry.suggestedReplacement
        ? ` Consider switching to ${badEntry.suggestedReplacement}.`
        : '';
      result.addCheck(`wp-theme:${badEntry.status}:${slug}`, false, {
        severity,
        message:
          `Active theme "${slug}"${verLabel}: ${badEntry.reason}` +
          (badEntry.lastReleaseDate ? ` Last known release: ${badEntry.lastReleaseDate}.` : '') +
          replaceHint,
      });
    } else {
      result.addCheck(`wp-theme:detected:${slug}`, true, {
        severity: 'info',
        notChecked: true,
        message:
          `wpThemeAbandonment: NOT CHECKED. Detected active theme "${slug}"${version ? ` v${version} (from a ?ver= query string, not always the theme version)` : ''}, ` +
          `but this module has no verified advisory data for it (${badList.length} verified theme entr${badList.length === 1 ? 'y' : 'ies'}), ` +
          `so this is not a "no known vulnerabilities" result. ` +
          `Check the theme on wordpress.org or the vendor's support page for its latest version and any active CVEs.`,
      });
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

  async _defaultFetch(url, { timeoutMs }) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      // A hosted scan (our box, a stranger's URL) re-validates every redirect hop
      // (src/core/guarded-fetch.js); only the CLI on the operator's own machine (hosted === false) does not.
      const { response: res } = await guardedFetch(url, {
        method: 'GET',
        signal: ac.signal,
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; GateTest-WP-Scanner/1.0)' },
      }, this._egress());
      const text = await readBoundedText(res, { maxBytes: 64 * 1024, signal: ac.signal });
      return { status: res.status, body: text };
    } finally {
      clearTimeout(timer);
    }
  }
}

module.exports = WpThemeAbandonmentModule;
module.exports.KNOWN_BAD_THEMES = KNOWN_BAD_THEMES;
module.exports.THEME_URL_REGEX = THEME_URL_REGEX;

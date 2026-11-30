/**
 * WordPress — User-enumeration / username-leak detector.
 *
 * Painkiller #5 (brute-force enabler) from docs/wp-painkillers-v1.md.
 * When an attacker knows your admin username, brute-forcing the password
 * is HALF as much work. Most WordPress installs leak usernames through
 * multiple default-on paths:
 *
 *   1. `/?author=1` redirect: visiting this URL on a default WP install
 *      redirects to /author/<username>/ — leaking the username.
 *
 *   2. `/wp-json/wp/v2/users`: the REST API endpoint returns a JSON array
 *      of all users with their `slug` and `name` fields. On many sites
 *      this is publicly readable without authentication.
 *
 *   3. `/author/admin/`: if a user with slug "admin" exists, this URL
 *      returns 200 and you've confirmed `admin` is a valid username.
 *
 *   4. Author RSS feeds: `/author/<slug>/feed/` mirrors the author URL
 *      check; sometimes accessible even when the author page itself
 *      is blocked.
 *
 * Each leak is independently fixable via a plugin or a 3-line snippet
 * in functions.php. Module reports any that succeed.
 *
 * Module ID: 97 (WordPress family).
 * Pre-authorisation: Craig 2026-05-13 — WordPress side product Boss Rule D.
 */

const BaseModule = require('./base-module');
const { failureDetails } = require('../core/diagnostic');
const { guardedFetch } = require('../core/guarded-fetch');
const { readBoundedText } = require('../core/bounded-body');
const crypto = require('crypto');
const { blockedReason, addNotChecked, refusedReason } = require('./wp-probe-judge');

/** Is `body` (for /author/<slug>/) the same page as the control, once each page's own slug is removed? */
function sameModuloSlug(body, slug, baseline) {
  const strip = (t, sl) => t.toLowerCase().split(sl.toLowerCase()).join('');
  const x = strip(body, slug);
  const y = strip(baseline.body, baseline.slug);
  return x === y || Math.abs(x.length - y.length) <= Math.max(32, y.length * 0.05);
}

class WpUserEnumerateModule extends BaseModule {
  constructor() {
    super(
      'wpUserEnumerate',
      'WordPress — checks if usernames can be enumerated via /?author=1, /wp-json/wp/v2/users, or /author/admin/'
    );
  }

  async run(result, config) {
    const moduleConfig = (config && config.wpUserEnumerate) || {};
    const url = moduleConfig.url
      || this._liveTargetUrl(config);
    if (!url) {
      addNotChecked(result, 'wp-user-enum:no-url',
        'wpUserEnumerate: NOT CHECKED — no site URL was provided (this module probes a live WordPress site, not a checkout).');
      return;
    }
    const normalised = this._normaliseBaseUrl(url);
    if (!normalised) {
      result.addCheck('wp-user-enum:bad-url', false, {
        severity: 'error',
        message: `wpUserEnumerate: cannot parse URL "${url}"`,
      });
      return;
    }

    // Bound (not extracted bare): a bare method reference loses `this`, every
    // probe then throws and each catch emits a passed check (wpVersionLeak,
    // 2026-09-02).
    const fetchFn = moduleConfig.fetchFn || this._defaultFetch.bind(this);
    const timeoutMs = Math.max(1000, Math.min(moduleConfig.timeoutMs || 8000, 30000));
    // "We looked and found nothing" and "we could not look" are different
    // answers; `st` counts the probes that could not complete (error, timeout,
    // 429, bot-protection challenge) so the summary can tell them apart.
    const st = { total: 0, errors: 0, fetchFn, timeoutMs, base: normalised, result };

    // A catch-all site answers 200 to /author/<anything>/: learn that first.
    const slug0 = `gt-${crypto.randomBytes(5).toString('hex')}`;
    const baseRes = await this._try(st, `/author/${slug0}/`, {}, 'baseline-probe-error');
    const baseline = baseRes && baseRes.status >= 200 && baseRes.status < 300
      ? { body: String(baseRes.body || ''), slug: slug0 } : null;

    // A site that refuses that impossible address refuses everything: "nothing leaked" is then not a verdict.
    st.refused = baseRes ? refusedReason(baseRes) : null;

    const author = await this._authorRedirect(st);
    await this._restApi(st);
    const found = await this._commonUsernames(st, baseline, moduleConfig);
    this._summarise(st, author, found);
  }

  /** One probe: the response, or null when it could not complete (counted in st). */
  async _try(st, pathAndQuery, opts, errName) {
    st.total += 1;
    let res;
    try {
      res = await st.fetchFn(`${st.base}${pathAndQuery}`, { timeoutMs: st.timeoutMs, ...opts });
    } catch (err) {
      st.errors += 1;
      st.result.addCheck(`wp-user-enum:${errName}`, true, {
        severity: 'info', ...failureDetails(`Could not probe ${pathAndQuery}.`, err),
      });
      return null;
    }
    const blocked = blockedReason(res, false);
    if (blocked) {
      st.errors += 1;
      st.result.addCheck(`wp-user-enum:${errName}`, true, {
        severity: 'info', message: `Could not judge ${pathAndQuery}: ${blocked}`,
      });
      return null;
    }
    return res;
  }

  /** Vector 1: /?author=1 redirect (or an author slug in the body that a control request does not share). */
  async _authorRedirect(st) {
    const res = await this._try(st, '/?author=1', { redirect: 'manual' }, 'author-probe-error');
    if (!res) return null;
    let username = null;
    if (res.status >= 300 && res.status < 400 && res.location) {
      const m = res.location.match(/\/author\/([^/?#]+)/i);
      if (m) username = decodeURIComponent(m[1]);
    } else if (res.status === 200 && typeof res.body === 'string') {
      // Some setups don't redirect but include the author slug in the body. A
      // homepage byline link is not a leak: the same slug must be absent from
      // a control request for an author id that cannot exist.
      const m = res.body.match(/\/author\/([a-z0-9._-]+)\/?/i);
      if (m && !(await this._bodyHasSlug(st, m[1]))) username = m[1];
    }
    if (username) {
      st.result.addCheck('wp-user-enum:author-redirect', false, {
        severity: 'error',
        message:
          `/?author=1 leaks the admin username "${username}". ` +
          `Attackers now know half of your admin credential. ` +
          `Fix: install a security plugin (Wordfence, iThemes Security) that blocks ` +
          `author archives, OR add this to functions.php: ` +
          `add_action('template_redirect', function() { if (isset($_GET['author'])) wp_redirect(home_url(), 301); });`,
      });
    }
    return username;
  }

  async _bodyHasSlug(st, slug) {
    let control;
    try { control = await st.fetchFn(`${st.base}/?author=99999991`, { timeoutMs: st.timeoutMs }); } catch { return false; }
    return typeof control.body === 'string' && control.body.toLowerCase().includes(`/author/${slug.toLowerCase()}`);
  }

  /** Vector 2: /wp-json/wp/v2/users REST API. */
  async _restApi(st) {
    const res = await this._try(st, '/wp-json/wp/v2/users', {}, 'rest-probe-error');
    if (!res || typeof res.body !== 'string') return;
    let users = null;
    try { users = JSON.parse(res.body); } catch { /* error-ok — not JSON (a catch-all HTML page lands here) */ }
    if (users && !Array.isArray(users) && /^rest_/.test(String(users.code))) {
      st.result.addCheck('wp-user-enum:rest-answered', true, { severity: 'info', wordpressProof: true, message: 'The WordPress REST API answered and refused the user list.' });
    }
    if (res.status < 200 || res.status >= 300 || !Array.isArray(users) || users.length === 0) return;
    const slugs = users.map((u) => (u && (u.slug || u.name))).filter((s) => typeof s === 'string').slice(0, 10);
    st.result.addCheck('wp-user-enum:rest-api', false, {
      severity: 'error',
      message:
        `/wp-json/wp/v2/users is publicly readable. ` +
        `${users.length} username(s) exposed: ${slugs.join(', ')}${users.length > slugs.length ? ', ...' : ''}. ` +
        `Fix: install a security plugin that blocks unauthenticated REST API access, ` +
        `OR add to functions.php: ` +
        `add_filter('rest_endpoints', function($endpoints) { unset($endpoints['/wp/v2/users']); unset($endpoints['/wp/v2/users/(?P<id>[\\\\d]+)']); return $endpoints; });`,
    });
  }

  /** Vector 3: /author/<common>/ exists. On a catch-all site a 200 confirms nothing unless it differs from the control. */
  async _commonUsernames(st, baseline, moduleConfig) {
    const names = Array.isArray(moduleConfig.commonUsernames)
      ? moduleConfig.commonUsernames : ['admin', 'administrator', 'webmaster'];
    const found = [];
    for (const name of names) {
      const res = await this._try(st, `/author/${encodeURIComponent(name)}/`, {}, 'author-name-probe-error');
      if (!res || res.status < 200 || res.status >= 300) continue;
      if (baseline && sameModuloSlug(String(res.body || ''), name, baseline)) continue;
      found.push(name);
    }
    if (found.length > 0) {
      st.result.addCheck('wp-user-enum:common-usernames', false, {
        severity: 'warning',
        message:
          `Common username(s) confirmed via /author/<slug>/ probes: ${found.join(', ')}. ` +
          `Attackers can target these accounts directly. ` +
          `Fix: rename these users in WordPress admin → Users (delete and recreate, or use a username-change plugin), ` +
          `OR block author archives entirely.`,
      });
    }
    return found;
  }

  _summarise(st, author, found) {
    const restLeak = st.result.checks.some((c) => c.name === 'wp-user-enum:rest-api');
    const allLeaks = (author ? 1 : 0) + (found.length > 0 ? 1 : 0) + (restLeak ? 1 : 0);
    // A CLEAN BILL OF HEALTH REQUIRES HAVING LOOKED (measured 2026-09-04: an
    // unreachable host got "no username leaks detected ... Good.").
    if (allLeaks > 0) {
      st.result.addCheck('wp-user-enum:summary', true, { severity: 'info', evidence: true,
        message: `wpUserEnumerate: ${allLeaks} username-leak vector(s) active. `
          + 'Lock these down to make brute-force attacks materially harder.' });
    } else if (st.errors >= st.total) {
      addNotChecked(st.result, 'wp-user-enum:summary', `wpUserEnumerate: NOT CHECKED — all ${st.total} probes failed to complete. `
        + 'This is not a clean result; the site could not be reached or blocked the scanner.');
    } else if (st.refused) {
      addNotChecked(st.result, 'wp-user-enum:summary', `wpUserEnumerate: NOT CHECKED — ${st.refused}. This is not a clean result.`);
    } else if (st.errors > 0) {
      st.result.addCheck('wp-user-enum:summary', true, { severity: 'info', evidence: true,
        message: `wpUserEnumerate: no username leaks found in the ${st.total - st.errors} of `
          + `${st.total} probes that completed. ${st.errors} probe(s) failed, so this is a partial result.` });
    } else {
      st.result.addCheck('wp-user-enum:summary', true, { severity: 'info', evidence: true,
        message: 'wpUserEnumerate: no username leaks detected via the 3 known vectors. Good.' });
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
      const init = {
        method: 'GET',
        signal: ac.signal,
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; GateTest-WP-Scanner/1.0)' },
      };
      // `manual` answers with the 3xx itself and never follows it. Following one is
      // re-validated hop by hop on a hosted scan (src/core/guarded-fetch.js).
      const res = opts.redirect === 'manual'
        ? (await guardedFetch(url, init, { ...this._egress(), follow: false })).response
        : (await guardedFetch(url, init, this._egress())).response;
      // A body that cannot be read in full throws (bounded-body.js): the probe is then reported not checked, never judged on a partial page.
      const body = await readBoundedText(res, { maxBytes: 32 * 1024, signal: ac.signal });
      return {
        status: res.status,
        location: res.headers.get('location') || null,
        mitigated: res.headers.get('cf-mitigated') || '',
        body,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

module.exports = WpUserEnumerateModule;

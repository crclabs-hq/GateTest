/**
 * WordPress — Admin / login-page protection check.
 *
 * Painkiller #5 from docs/wp-painkillers-v1.md: "Brute-force spam on
 * /wp-admin." Every WordPress site on the public internet sees attempted
 * brute-force logins within minutes of going live. The protection layer
 * — rate limiting, WAF, 2FA, hardened cookie — is what determines whether
 * those attempts succeed or just generate log noise.
 *
 * This module probes the two attack surfaces and reports the
 * observable hardening signals:
 *
 *   1. /wp-login.php reachability:
 *      - Status 200 from an unauthenticated GET → reachable (default WP)
 *      - Status 403 / 401 / 444 / 503 → likely behind a WAF or .htaccess block
 *
 *   2. /wp-admin/ behaviour:
 *      - Status 302 redirect to /wp-login.php → default WP behaviour
 *      - Status 403 / 404 → custom protection in place
 *
 *   3. Login response shape — POST a single intentionally-bad credential
 *      and observe:
 *      - 200 with "Lost your password?" link → no rate-limit / WAF
 *      - 429 / 503 / longer-than-1s response time → some throttling
 *      - 403 / 444 / cf-ray header on body → Cloudflare / WAF
 *
 *   4. Cookie signature — does the login page set hardened cookies?
 *      Inspects Set-Cookie headers for HttpOnly + Secure on the
 *      wordpress_test_cookie or wp-settings-time-* prefix.
 *
 *   5. 2FA hints — presence of common 2FA-plugin marker strings in
 *      the login HTML (wp-2fa, two-factor, miniorange-2-factor,
 *      wordfence-ls-container).
 *
 * Module ID: 98 (WordPress family).
 * Pre-authorisation: Craig 2026-05-13 — WordPress side product Boss Rule D.
 */

const BaseModule = require('./base-module');
const { failureDetails } = require('../core/diagnostic');
const { guardedFetch } = require('../core/guarded-fetch');
const { readBoundedText } = require('../core/bounded-body');
const { blockedReason, addNotChecked, learnBaseline, untestableReason, addWpEvidence, CATCH_ALL_REASON } = require('./wp-probe-judge');

/** A real WordPress login form in the body: the only thing that proves /wp-login.php is WordPress's and not a catch-all page. */
const LOGIN_FORM = /id=["']loginform["']|name=["']log["'][^>]*>[\s\S]*name=["']pwd["']/i;

// Cookies that carry authentication or session state. wordpress_test_cookie is
// set by WordPress core on every login page, without HttpOnly, by design (it
// only proves the browser accepts cookies), so it says nothing about hardening.
const AUTH_COOKIE_RE = /^(wordpress_logged_in_|wordpress_sec_|wordpress_[0-9a-f]{20,}|wp-settings-)/i;

/** Split a Set-Cookie header (array, or a joined string) into cookies. */
function splitCookies(header) {
  const list = Array.isArray(header) ? header : String(header || '').split(/,(?=\s*[A-Za-z0-9_.%-]+=)/);
  return list.map((c) => String(c).trim()).filter(Boolean);
}

/** The authentication / session cookies among them: { name, httpOnly, secure }. */
function authCookies(header) {
  return splitCookies(header)
    .map((c) => ({ name: c.split('=')[0].trim(), httpOnly: /;\s*httponly/i.test(c), secure: /;\s*secure/i.test(c) }))
    .filter((c) => AUTH_COOKIE_RE.test(c.name));
}

const TWOFA_MARKERS = [
  'wp-2fa',
  'two-factor',
  'miniorange-2-factor',
  'wordfence-ls-container',
  'wfls-',
  'duo_universal',
  'wp-google-authenticator',
];

// A CAPTCHA widget on the login form throttles scripted guessing, so it counts
// as a hardening marker (like a WAF header) when it is seen from outside.
const CAPTCHA_MARKERS = ['g-recaptcha', 'grecaptcha', 'recaptcha/api', 'h-captcha', 'hcaptcha.com', 'cf-turnstile', 'challenges.cloudflare.com/turnstile'];

const WAF_HEADERS = [
  // Cloudflare
  'cf-ray',
  'cf-cache-status',
  // Sucuri
  'x-sucuri-id',
  'x-sucuri-cache',
  // AWS WAF
  'x-amzn-waf',
  // Wordfence (sometimes adds this header)
  'x-wordfence-waf',
  // Wordfence cookie marker
];

class WpAdminProtectionModule extends BaseModule {
  constructor() {
    super(
      'wpAdminProtection',
      'WordPress — checks /wp-admin and /wp-login.php for rate limit / WAF / 2FA / cookie hardening (the layer that decides whether brute-force succeeds)'
    );
  }

  async run(result, config) {
    const moduleConfig = (config && config.wpAdminProtection) || {};
    const url = moduleConfig.url
      || (config && config.targetUrl)
      || (config && config.wpUrl);
    if (!url) {
      addNotChecked(result, 'wp-admin-protection:no-url',
        'wpAdminProtection: NOT CHECKED — no site URL was provided (this module probes a live WordPress site, not a checkout).');
      return;
    }
    const normalised = this._normaliseBaseUrl(url);
    if (!normalised) {
      result.addCheck('wp-admin-protection:bad-url', false, {
        severity: 'error',
        message: `wpAdminProtection: cannot parse URL "${url}"`,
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

    // Control probe: what does this site answer for an address that cannot exist? A site that refuses, redirects or
    // answers 200 to EVERYTHING cannot be judged by what /wp-login.php and /wp-admin/ answer (found 2026-11-22: an
    // SPA that returns 200 for every path read as "/wp-admin/ returned 200 without authentication").
    const baseline = await learnBaseline(
      (u, o) => fetchFn(u, { method: 'GET', timeoutMs: o.timeoutMs, redirect: 'manual' }),
      normalised, timeoutMs,
    );
    const untestable = untestableReason(baseline);
    if (untestable && !baseline.soft) {
      addNotChecked(result, 'wp-admin-protection:summary', `wpAdminProtection: NOT CHECKED — ${untestable}. This is not a clean result.`, baseline.diagnostic);
      return;
    }

    // 1. /wp-login.php reachability
    // A probe that never completed leaves loginStatus/adminStatus at 0, which
    // reads exactly like "nothing to report" downstream. Tracked so the
    // summary can distinguish the two.
    let loginProbeFailed = false;
    let adminProbeFailed = false;
    let loginStatus = 0;
    let loginBody = '';
    let loginHeaders = {};
    let loginCookies = '';
    try {
      const res = await fetchFn(`${normalised}/wp-login.php`, { method: 'GET', timeoutMs });
      const blocked = blockedReason(res, false);
      if (blocked) throw new Error(blocked);
      loginStatus = res.status;
      loginBody = res.body || '';
      loginHeaders = res.headers || {};
      loginCookies = res.headers && (res.headers['set-cookie'] || '') || '';
    } catch (err) {
      loginProbeFailed = true;
      result.addCheck('wp-admin-protection:login-probe-error', true, {
        severity: 'info',
        ...failureDetails('Could not probe /wp-login.php.', err),
      });
    }

    const loginIsWordPress = loginStatus >= 200 && loginStatus < 300 && LOGIN_FORM.test(loginBody);
    if (loginIsWordPress) addWpEvidence(result, 'login-form');
    // A catch-all (200 everywhere) answers /wp-login.php too: only a real login form in the body makes it WordPress's.
    if (baseline.soft && !loginIsWordPress) {
      addNotChecked(result, 'wp-admin-protection:summary', `wpAdminProtection: NOT CHECKED — ${CATCH_ALL_REASON}. This is not a clean result.`);
      return;
    }

    if (loginStatus >= 200 && loginStatus < 300) {
      // Reachable — check for hardening signals
      const wafDetected = WAF_HEADERS.some((h) => loginHeaders[h.toLowerCase()]);
      const twofaDetected = TWOFA_MARKERS.some((m) => loginBody.includes(m));
      const captchaDetected = CAPTCHA_MARKERS.some((m) => loginBody.includes(m));
      // Judge only auth/session cookies. An unauthenticated GET of the login
      // page sets none of them, so there is then nothing to judge.
      const cookies = authCookies(loginCookies);
      const httpOnly = cookies.every((c) => c.httpOnly);
      const secure = cookies.every((c) => c.secure);

      if (!wafDetected && !twofaDetected && !captchaDetected) {
        // Absence of an externally visible marker is not evidence of absence:
        // server-side rate limiting, fail2ban, IP allow-lists and WAFs that add
        // no header are all invisible from outside. A warning, never an error.
        result.addCheck('wp-admin-protection:login-unhardened', false, {
          severity: 'warning',
          message:
            `/wp-login.php returned 200 and no WAF header (Cloudflare cf-ray / Sucuri / etc.) or 2FA plugin marker was detected from outside. ` +
            `Protection that adds no visible marker (server-side rate limiting, fail2ban, an IP allow-list) cannot be seen from outside, so this is not proof that none exists. ` +
            `If none exists, brute-force credential attacks have no layer in front of WordPress's own slow auth. ` +
            `Fix priorities (any one helps): (1) put Cloudflare in front and enable the WAF, (2) install Wordfence and turn on its login security, (3) install a 2FA plugin (WP 2FA, miniOrange, Duo).`,
        });
      } else if (!twofaDetected) {
        result.addCheck('wp-admin-protection:no-2fa-detected', false, {
          severity: 'warning',
          message:
            `/wp-login.php shows a protection layer (${wafDetected ? 'WAF' : 'login CAPTCHA'}, good) but no 2FA marker detected. ` +
            `A WAF rate-limits attackers; 2FA stops them entirely if they get a correct password. ` +
            `Add a 2FA plugin for defence-in-depth.`,
        });
      }
      if (!httpOnly) {
        result.addCheck('wp-admin-protection:cookie-not-httponly', false, {
          severity: 'warning',
          message:
            `Auth/session cookies (${cookies.filter((c) => !c.httpOnly).map((c) => c.name).join(', ')}) missing HttpOnly flag — a stored XSS payload anywhere on the site could read the session cookie. ` +
            `Fix: ensure session_cookie_httponly is on, or install a security plugin that enforces HttpOnly.`,
        });
      }
      if (!secure && normalised.startsWith('https:')) {
        result.addCheck('wp-admin-protection:cookie-not-secure', false, {
          severity: 'warning',
          message:
            `Auth/session cookies (${cookies.filter((c) => !c.secure).map((c) => c.name).join(', ')}) missing Secure flag on an HTTPS site — cookies could leak over HTTP if any mixed-content path exists. ` +
            `Fix: install Really Simple SSL or set FORCE_SSL_ADMIN = true in wp-config.php.`,
        });
      }
    } else if (loginStatus >= 400 && loginStatus < 500 && !baseline.statuses.includes(loginStatus)) {
      // Only when the login page answers differently from an address that does not exist: the same 404 or 405 is just "absent".
      result.addCheck('wp-admin-protection:login-blocked', true, {
        severity: 'info',
        message:
          `/wp-login.php returns ${loginStatus} — login page is hidden / blocked from the open internet. ` +
          `This is excellent: brute-force attackers can't even reach the form. ` +
          `(If you intended to allow login, you'll need to whitelist your IP / use a VPN.)`,
      });
    }

    // 2. /wp-admin/ behaviour
    let adminStatus = 0;
    try {
      const res = await fetchFn(`${normalised}/wp-admin/`, { method: 'GET', timeoutMs, redirect: 'manual' });
      const blocked = blockedReason(res, false);
      if (blocked) throw new Error(blocked);
      adminStatus = res.status;
    } catch (err) {
      adminProbeFailed = true;
      result.addCheck('wp-admin-protection:admin-probe-error', true, {
        severity: 'info',
        ...failureDetails('Could not probe /wp-admin/.', err),
      });
    }
    if (adminStatus >= 200 && adminStatus < 300 && !baseline.soft) {
      // 200 on /wp-admin without auth is extremely unusual — almost always means the customer is logged in via session leakage, or wp-admin has no auth gate
      result.addCheck('wp-admin-protection:admin-200', false, {
        severity: 'error',
        message:
          `/wp-admin/ returned ${adminStatus} without authentication. ` +
          `This is unusual: WordPress normally redirects unauthenticated /wp-admin requests to /wp-login.php. ` +
          `Possible cause: site is in a misconfigured state (maintenance mode, dev environment exposed, recently restored from broken backup). ` +
          `Verify immediately.`,
      });
    }

    // 3. Login response shape — POST a deliberately-bad credential
    if (moduleConfig.probeLoginResponse !== false && loginStatus >= 200 && loginStatus < 300) {
      try {
        const res = await fetchFn(`${normalised}/wp-login.php`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'log=gatetest-probe-not-a-real-user&pwd=intentionally-bad&wp-submit=Log+In',
          timeoutMs,
        });
        const wafBlock = res.status === 403 || res.status === 444 || res.status === 503 || res.status === 429;
        if (wafBlock) {
          result.addCheck('wp-admin-protection:bad-cred-blocked', true, {
            severity: 'info',
            message:
              `Login attempt with bad credentials returned ${res.status} — WAF / rate-limit blocked it before WordPress even processed the attempt. Good.`,
          });
        } else if (res.status >= 200 && res.status < 300 && !/Lost your password/.test(res.body || '')) {
          // Got back something that's not the standard "wrong username" page — possibly a custom plugin
          result.addCheck('wp-admin-protection:bad-cred-custom', true, {
            severity: 'info',
            message:
              `Login attempt with bad credentials returned ${res.status} with a non-standard response — likely behind a custom security plugin.`,
          });
        }
      } catch {
        // error-ok — the POST probe is best-effort; the GET evidence above stands
      }
    }

    // "0 HARDENING GAPS" IS A RESULT ONLY IF WE REACHED THE SITE.
    //
    // Measured 2026-09-04 against an unreachable host, this read
    // "wpAdminProtection: login=0, admin=0, 0 hardening gap(s) found." — the
    // same sentence a genuinely hardened site gets, over two probes that threw.
    const gaps = result.checks.filter(
      (c) => c.name.startsWith('wp-admin-protection:') && c.passed === false
    ).length;
    let summary;
    if (loginProbeFailed && adminProbeFailed) {
      addNotChecked(result, 'wp-admin-protection:summary', 'wpAdminProtection: NOT CHECKED — both the /wp-login.php and /wp-admin/ probes '
        + 'failed to complete. This is not a clean result; the site could not be reached or blocked the scanner.');
      return;
    } else if (loginProbeFailed || adminProbeFailed) {
      summary = `wpAdminProtection: login=${loginStatus}, admin=${adminStatus}, ${gaps} hardening `
        + `gap(s) found — partial result, the ${loginProbeFailed ? '/wp-login.php' : '/wp-admin/'} `
        + 'probe failed to complete.';
    } else {
      summary = `wpAdminProtection: login=${loginStatus}, admin=${adminStatus}, ${gaps} hardening gap(s) found.`;
    }
    result.addCheck('wp-admin-protection:summary', true, { severity: 'info', message: summary });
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
        method: opts.method || 'GET',
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; GateTest-WP-Scanner/1.0)',
          ...(opts.headers || {}),
        },
        body: opts.body,
        signal: ac.signal,
      };
      // `manual` answers with the 3xx itself and never follows it. Following one is
      // re-validated hop by hop on a hosted scan (src/core/guarded-fetch.js).
      const res = opts.redirect === 'manual'
        ? (await guardedFetch(url, init, { ...this._egress(), follow: false })).response
        : (await guardedFetch(url, init, this._egress())).response;
      const headersObj = {};
      res.headers.forEach((v, k) => { headersObj[k.toLowerCase()] = v; });
      // forEach keeps only the last Set-Cookie; the auth cookie may not be it.
      const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
      if (setCookies.length > 0) headersObj['set-cookie'] = setCookies;
      // A body that cannot be read in full throws (bounded-body.js): the probe is then reported not checked, never judged on a partial page.
      const body = await readBoundedText(res, { maxBytes: 64 * 1024, signal: ac.signal });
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

module.exports = WpAdminProtectionModule;
module.exports.TWOFA_MARKERS = TWOFA_MARKERS;
module.exports.WAF_HEADERS = WAF_HEADERS;
module.exports.CAPTCHA_MARKERS = CAPTCHA_MARKERS;

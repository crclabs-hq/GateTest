/**
 * WordPress — XML-RPC endpoint exposure detector.
 *
 * /xmlrpc.php is one of the most-attacked endpoints on the entire WP
 * ecosystem. It enables:
 *
 *   - Brute-force amplification: wp.getUsersBlogs lets an attacker test
 *     hundreds of credentials per request, bypassing per-request limits.
 *   - DDoS amplification: pingback.ping lets an attacker tell your server
 *     to ping a target — turning your site into a DDoS reflector.
 *   - Authentication bypass: stacked method calls can bypass some auth
 *     plugins that only check /wp-login.php.
 *
 * 99% of modern WordPress sites don't NEED xmlrpc.php — it's a legacy
 * interface for desktop publishing clients. The recommendation is to
 * disable it via .htaccess, a security plugin, or a one-line filter.
 *
 * Detection: probe /xmlrpc.php with two requests:
 *   1. GET — a working endpoint returns the famous string
 *      "XML-RPC server accepts POST requests only."
 *   2. POST with a system.listMethods body — a working endpoint returns
 *      a SOAP-style XML response listing all available methods.
 *
 * Either signal confirms the endpoint is live. Both signals together
 * is high-confidence.
 *
 * Module ID: 94 (WordPress family).
 * Pre-authorisation: Craig 2026-05-13 — WordPress side product Boss Rule D.
 */

const { guardedFetch } = require('../core/guarded-fetch');
const { failureDetails } = require('../core/diagnostic');
const { readBoundedText } = require('../core/bounded-body');
const BaseModule = require('./base-module');
const { blockedReason, addNotChecked, refusalReason } = require('./wp-probe-judge');

const GET_FINGERPRINT = /XML-RPC server accepts POST requests only/i;
const POST_FINGERPRINT = /<methodResponse>|<methodCall>|<param>/i;
const PINGBACK_AVAILABLE_REGEX = /<value>\s*<string>\s*pingback\.ping\s*<\/string>/i;

class WpXmlrpcExposedModule extends BaseModule {
  constructor() {
    super(
      'wpXmlrpcExposed',
      'WordPress — checks if /xmlrpc.php is exposed (brute-force amplification + DDoS reflector + auth-bypass surface)'
    );
  }

  async run(result, config) {
    const moduleConfig = (config && config.wpXmlrpcExposed) || {};
    const url = moduleConfig.url
      || this._liveTargetUrl(config);
    if (!url) {
      addNotChecked(result, 'wp-xmlrpc:no-url',
        'wpXmlrpcExposed: NOT CHECKED — no site URL was provided (this module probes a live WordPress site, not a checkout).');
      return;
    }

    const normalised = this._normaliseBaseUrl(url);
    if (!normalised) {
      result.addCheck('wp-xmlrpc:bad-url', false, {
        severity: 'error',
        message: `wpXmlrpcExposed: cannot parse URL "${url}"`,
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
    const xmlrpcUrl = `${normalised}/xmlrpc.php`;

    // GET probe
    // A probe that never completed tells us nothing about xmlrpc.php. Tracked
    // so the summary can say so instead of reading the absence of a
    // fingerprint as evidence of hardening.
    let getFailed = false;
    let postFailed = false;
    let getSignal = false;
    let getStatus = 0;
    let answered = false; // WordPress's own XML-RPC answer, at any status: proof of WordPress, not an exposure
    try {
      const res = await fetchFn(xmlrpcUrl, { method: 'GET', timeoutMs });
      const blocked = blockedReason(res, false);
      if (blocked) throw new Error(blocked);
      getStatus = res.status;
      answered = answered || GET_FINGERPRINT.test(String(res.body || ''));
      if (res.status >= 200 && res.status < 300 && typeof res.body === 'string') {
        getSignal = GET_FINGERPRINT.test(res.body);
      }
    } catch (err) {
      getFailed = true;
      result.addCheck('wp-xmlrpc:get-error', true, {
        severity: 'info',
        ...failureDetails(`GET ${xmlrpcUrl} failed.`, err),
      });
    }

    // POST probe — system.listMethods is the cheapest meaningful call
    let postSignal = false;
    let pingbackAvailable = false;
    let postStatus = 0;
    try {
      const body = '<?xml version="1.0"?><methodCall><methodName>system.listMethods</methodName><params/></methodCall>';
      const res = await fetchFn(xmlrpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/xml' },
        body,
        timeoutMs,
      });
      const blocked = blockedReason(res, false);
      if (blocked) throw new Error(blocked);
      postStatus = res.status;
      answered = answered || /<methodResponse>/i.test(String(res.body || ''));
      if (res.status >= 200 && res.status < 300 && typeof res.body === 'string') {
        postSignal = POST_FINGERPRINT.test(res.body);
        pingbackAvailable = PINGBACK_AVAILABLE_REGEX.test(res.body);
      }
    } catch (err) {
      postFailed = true;
      result.addCheck('wp-xmlrpc:post-error', true, {
        severity: 'info',
        ...failureDetails(`POST ${xmlrpcUrl} failed.`, err),
      });
    }

    const exposed = getSignal || postSignal;
    if (answered) result.addCheck('wp-xmlrpc:answered', true, { severity: 'info', wordpressProof: true, message: '/xmlrpc.php answered as WordPress.' });
    if (!exposed) {
      // "DISABLED OR BLOCKED" IS A FINDING; A FAILED PROBE IS NOT.
      //
      // Measured 2026-09-04 against an unreachable host, this module reported
      // "/xmlrpc.php appears to be disabled or blocked (GET=0, POST=0). Good."
      // Both probes had thrown — GET=0/POST=0 is the tell, and it rendered as
      // reassurance. An owner reading that would not re-check a live DDoS
      // reflector.
      if (getFailed && postFailed) {
        result.addCheck('wp-xmlrpc:not-checked', true, {
          severity: 'info',
          notChecked: true,
          message:
            'wpXmlrpcExposed: NOT CHECKED — both the GET and POST probes failed to complete '
            + `(${xmlrpcUrl} could not be reached). This is not a clean result; xmlrpc.php may `
            + 'still be exposed.',
        });
        return;
      }
      const refused = await refusalReason(fetchFn, normalised, timeoutMs);
      if (refused) {
        addNotChecked(result, 'wp-xmlrpc:not-checked', `wpXmlrpcExposed: NOT CHECKED — ${refused}. This is not a clean result.`);
        return;
      }
      const partial = getFailed || postFailed
        ? ` One of the two probes failed (${getFailed ? 'GET' : 'POST'}), so this is a partial result.`
        : '';
      result.addCheck('wp-xmlrpc:not-exposed', true, {
        severity: 'info',
        message: `wpXmlrpcExposed: /xmlrpc.php appears to be disabled or blocked (GET=${getStatus}, POST=${postStatus}).${partial || ' Good.'}`,
      });
      return;
    }

    // Severity is error when pingback is available (DDoS reflector),
    // warning otherwise (still a brute-force amplifier).
    if (pingbackAvailable) {
      result.addCheck('wp-xmlrpc:pingback-available', false, {
        severity: 'error',
        message:
          `${xmlrpcUrl} is exposed AND pingback.ping is enabled. ` +
          `Your site can be weaponised as a DDoS reflector against third parties. ` +
          `Fix immediately: add to .htaccess "<Files xmlrpc.php> Require all denied </Files>" ` +
          `or disable pingbacks via "add_filter('xmlrpc_methods', function($m){unset($m['pingback.ping']);return $m;});".`,
      });
    } else {
      result.addCheck('wp-xmlrpc:exposed', false, {
        severity: 'warning',
        message:
          `${xmlrpcUrl} is exposed (XML-RPC active). Used for brute-force amplification — ` +
          `an attacker can test many credentials per request. ` +
          `Recommendation: disable via .htaccess unless you actively use desktop publishing or Jetpack.`,
      });
    }

    result.addCheck('wp-xmlrpc:summary', true, {
      severity: 'info',
      message: `wpXmlrpcExposed: GET-fingerprint=${getSignal}, POST-fingerprint=${postSignal}, pingback-available=${pingbackAvailable}`,
    });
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
      // The first hop is validated too (src/core/guarded-fetch.js); a redirect is returned, never followed.
      const { response: res } = await guardedFetch(url, {
        method: opts.method || 'GET',
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; GateTest-WP-Scanner/1.0)',
          ...(opts.headers || {}),
        },
        body: opts.body,
        signal: ac.signal,
      }, { ...this._egress(), follow: false });
      // A body that cannot be read in full throws (bounded-body.js): the probe is then reported not checked, never judged on a partial page.
      const body = await readBoundedText(res, { maxBytes: 32 * 1024, signal: ac.signal });
      return { status: res.status, body, mitigated: res.headers.get('cf-mitigated') || '' };
    } finally {
      clearTimeout(timer);
    }
  }
}

module.exports = WpXmlrpcExposedModule;
module.exports.GET_FINGERPRINT = GET_FINGERPRINT;
module.exports.POST_FINGERPRINT = POST_FINGERPRINT;
module.exports.PINGBACK_AVAILABLE_REGEX = PINGBACK_AVAILABLE_REGEX;

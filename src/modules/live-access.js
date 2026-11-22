'use strict';

/**
 * One definition (Doctrine 4) of "the site would not let this scanner look" for the live
 * browser modules (Doctrine 1 and 6: never a pass for work not done, never a defect the
 * site does not have).
 *
 * THE RULE. A site the customer asked us to check that is DOWN or ERRORING is a finding or,
 * where the module never had one, NOT CHECKED with the reason; it is never a pass.
 * NOT CHECKED without a "down" reading is reserved for: no URL given, no browser/tool, and
 * being refused by bot protection, which is a 429, or a 403/503 that carries a challenge
 * SIGNAL, or an interstitial title on a 4xx/5xx. The `server` header alone is NOT a signal
 * (a CDN-fronted site returning its own 403 is a finding). The title never counts on a 2xx.
 *
 * WHAT EACH MODULE REPORTS FOR A START URL THAT FAILS  (pinned by one table-driven test,
 * tests/not-checked-live-table.test.js, against a real local server and browser):
 *
 *   case                    runtimeErrors   explorer        mobile/perf/visual   consoleErrors      formTesting, designSystem   interactive   chaos
 *   500 / plain 403 /       finding         finding         measured as on main  finding (the      NOT CHECKED "the start      NOT CHECKED   judged by its
 *   CDN 403 no signal /     (initial-       (http-error)    (no verdict on the   console errors     page did not load (HTTP    + unreachable tests
 *   503                     status)                         error page)          main recorded)     500)" (main was silent)     warning
 *   connection refused,     finding         finding         warning (page-       NOT CHECKED "the   NOT CHECKED "the start     NOT CHECKED   judged by its
 *   DNS, TLS, timeout       (navigation)    (page-error)    errors / could not   start page did     page did not load          + page-errors tests
 *                                                           measure / capture)   not load (<err>)"  (<error class>)"           warning
 *   429, or 403/503 with    NOT CHECKED     NOT CHECKED     NOT CHECKED          NOT CHECKED        NOT CHECKED                NOT CHECKED   NOT CHECKED
 *   a challenge signal      (refused)       (refused)       (refused)            (refused)          (refused)                  (refused)     (refused)
 *   200 titled "Access      judged normally in every module
 *   Denied Policy - Docs"
 *
 * Not a module: the registry loads only names listed in BUILT_IN_MODULES.
 */

const CHALLENGE_TITLE = /^\s*(just a moment|attention required|access denied|verify you are human|are you a robot|ddos protection)/i;
// A cookie a vendor sets only while it is challenging the visitor.
const CHALLENGE_COOKIE = /(?:^|[\s;,])(?:__cf_chl_[a-z_]*|cf_chl_[a-z_]*|datadome|__ddg_challenge|_px[a-z0-9]*captcha)=/i;

function headerValue(headers, name) {
  const h = headers || {};
  for (const k of Object.keys(h)) if (k.toLowerCase() === name) return String(h[k]);
  return '';
}

/** A vendor challenge SIGNAL in the response headers. The `server` header is deliberately not one. */
function hasChallengeSignal(headers) {
  if (headerValue(headers, 'cf-mitigated').toLowerCase() === 'challenge') return true;
  const waf = headerValue(headers, 'x-amzn-waf-action').toLowerCase();
  if (waf === 'challenge' || waf === 'captcha') return true;
  if (/captcha-delivery|geo\.captcha/i.test(headerValue(headers, 'x-datadome')) || /^captcha$/i.test(headerValue(headers, 'x-px-block'))) return true;
  return CHALLENGE_COOKIE.test(headerValue(headers, 'set-cookie'));
}

/**
 * @param {{status?:number|null, headers?:object, title?:string}} page
 * @returns {string|null} why bot protection refused the scan, or null (served, or simply down / erroring)
 */
function accessBlock(page) {
  const p = page || {};
  const status = typeof p.status === 'number' ? p.status : null;
  if (status === 429) return 'the site rate-limited the scan (HTTP 429)';
  if ((status === 403 || status === 503) && hasChallengeSignal(p.headers)) {
    return `the site answered a scanner with a bot challenge (HTTP ${status})`;
  }
  if (status !== null && status >= 400 && CHALLENGE_TITLE.test(String(p.title || ''))) {
    return `the site answered a scanner with a bot challenge page (HTTP ${status})`;
  }
  return null;
}

/** The page title, or '' when the page cannot say (closed, mid-navigation): it only recognises a challenge page. */
async function pageTitle(page) {
  try {
    return String(await page.title());
  } catch {
    return ''; // error-ok: the title is only a hint for challenge-page detection
  }
}

/** Plain-English reason for a navigation that threw (DNS, refused, TLS, timeout). */
function unreachableReason(url, message) {
  return `${url} could not be loaded (${String(message || 'unknown error').split(/\r?\n/)[0].slice(0, 200)}) — nothing was inspected`;
}

/**
 * The reason a module that never had a finding for it says NOT CHECKED when the start page
 * did not load: "the start page did not load (HTTP 500)" or just "the start page did not load" (the error text is the caller's diagnostic).
 * @param {{refused?:string|null, status?:number|null, error?:string|null}} start
 */
function startPageNotLoaded(start) {
  const s = start || {};
  if (s.refused) return `the start page did not load (${s.refused})`;
  if (typeof s.status === 'number') return `the start page did not load (HTTP ${s.status})`;
  // The raw navigation error is the caller's `diagnostic` (src/core/diagnostic.js), never this sentence.
  return 'the start page did not load';
}

module.exports = { accessBlock, hasChallengeSignal, unreachableReason, startPageNotLoaded, pageTitle };

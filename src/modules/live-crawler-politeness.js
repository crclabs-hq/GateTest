'use strict';

/**
 * What the crawler may request at all — the one definition (doctrine #4), shared by both engines.
 *
 *   robots.txt Disallow   a page the site disallows for GateTest is NOT fetched. It is counted and
 *                         reported ("N pages not fetched (robots.txt Disallow)"): not checked, never clean.
 *   sensitive auth URLs   password reset, forgot-password, magic-link, 2FA/OTP, verify-email,
 *                         unsubscribe, logout and delete-account are never requested (a GET can sign the
 *                         owner out, send an e-mail to a stranger or burn a one-time token), and neither is
 *                         any link that requires POST. The owner's own authenticated run may opt in to the
 *                         pattern table with `allowSensitiveAuth`; a POST-only link is never fetched.
 *   Crawl-delay           robots.txt asks for N seconds between requests; honoured up to a cap, and reported.
 */

const { isAllowed, crawlDelaySeconds } = require('../core/robots-txt');
const { UA_PRODUCT } = require('./live-crawler-indexability');

// Matched against the lower-cased path, `_` folded to `-`, as `/seg/seg`. Whole segments only
// (doctrine #5): `/forgot-password` fires, `/blog/forgot-password-ux` and `/login` do not.
const SEG = '(?:^|/)';
const END = '(?=/|$)';
const SENSITIVE_AUTH_PATTERNS = Object.freeze([
  { id: 'password-reset', re: new RegExp(`${SEG}(?:forgot(?:ten)?(?:-?password)?|password-?(?:reset|recovery|forgot)|reset-?(?:your-?)?password|recover-?password|new-?password)${END}|${SEG}password/(?:reset|new|edit|forgot)${END}`) },
  { id: 'magic-link', re: new RegExp(`${SEG}(?:magic-?(?:link|login)|passwordless|email-?login|login-?link|sign-?in-?link)${END}|${SEG}(?:login|signin|auth)/(?:magic|email|token)${END}`) },
  { id: 'two-factor-otp', re: new RegExp(`${SEG}(?:2fa|two-?factor|two-?step|mfa|otp|totp|webauthn|verify-?(?:code|otp|2fa))${END}`) },
  { id: 'verify-email', re: new RegExp(`${SEG}(?:verify|verify-?email|email-?verif\\w*|confirm-?email|confirmation)${END}|${SEG}email/verify${END}`) },
  { id: 'unsubscribe', re: new RegExp(`${SEG}(?:un-?subscribe|opt-?out)${END}`) },
  { id: 'logout', re: new RegExp(`${SEG}(?:log-?out|sign-?out|log-?off|sign-?off)${END}`) },
  { id: 'delete-account', re: new RegExp(`${SEG}(?:delete-?(?:my-?)?account|close-?account|deactivate(?:-?account)?|remove-?account)${END}|${SEG}account/delete${END}|${SEG}settings/(?:delete|danger)${END}`) },
]);
const SENSITIVE_QUERY_ACTIONS = /^(?:log-?out|sign-?out|delete-?account|unsubscribe)$/;

// A link the page marks as non-GET: Rails UJS `data-method`, Turbo `data-turbo-method`, htmx `hx-post|put|patch|delete`.
const NON_GET_ATTR = /\b(?:data-(?:turbo-)?method\s*=\s*["']?(?:post|put|patch|delete)\b|hx-(?:post|put|patch|delete)\s*=)/i;

/** Which sensitive-auth pattern a URL matches, or null. */
function sensitiveAuthId(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  let path;
  try { path = decodeURIComponent(u.pathname); } catch { path = u.pathname; }
  path = path.toLowerCase().replace(/_/g, '-');
  for (const { id, re } of SENSITIVE_AUTH_PATTERNS) if (re.test(path)) return id;
  const action = (u.searchParams.get('action') || '').toLowerCase().replace(/_/g, '-');
  return SENSITIVE_QUERY_ACTIONS.test(action) ? 'query-action' : null;
}

/** Absolute URLs of the `<a href>` links on a page that require a non-GET request. */
function postOnlyHrefs(html, pageUrl) {
  const out = new Set();
  for (const m of String(html || '').matchAll(/<a\b[^>]*>/gi)) {
    if (!NON_GET_ATTR.test(m[0])) continue;
    const href = /\bhref\s*=\s*["']([^"'#]+)/i.exec(m[0]);
    if (!href) continue;
    try { out.add(new URL(href[1].trim(), pageUrl).href); } catch { /* error-ok — malformed href, nothing to skip */ }
  }
  return out;
}

const CRAWL_DELAY_MAX_MS = 10000;

/** The delay a robots.txt Crawl-delay asks for, and what we apply (capped). Null when it asks for none. */
function crawlDelayFor(robots) {
  const secs = robots ? crawlDelaySeconds(robots, UA_PRODUCT) : null;
  if (secs === null || secs <= 0) return null;
  const requestedMs = Math.round(secs * 1000);
  return { requestedSeconds: secs, appliedMs: Math.min(requestedMs, CRAWL_DELAY_MAX_MS), capped: requestedMs > CRAWL_DELAY_MAX_MS };
}

/**
 * One crawl's request policy. `check(url)` is asked before every request: null means go ahead,
 * otherwise `{ reason: 'robots' | 'sensitive', id? }` and the skip is already recorded.
 */
function createPolicy({ baseUrl, robots = null, allowSensitiveAuth = false }) {
  let origin = '';
  try { origin = new URL(baseUrl).origin; } catch { /* error-ok — no origin: robots never applies */ }
  const robotsSkipped = [];
  const sensitiveSkipped = [];
  const postOnly = new Set();
  const seen = new Set();
  let sensitiveFetchedByOptIn = 0;

  function record(list, entry) {
    const key = `${entry.reason}|${entry.url}`;
    if (seen.has(key)) return;
    seen.add(key);
    list.push(entry);
  }

  return {
    robotsSkipped, sensitiveSkipped,
    crawlDelay: crawlDelayFor(robots),
    allowSensitiveAuth: !!allowSensitiveAuth,
    get sensitiveFetchedByOptIn() { return sensitiveFetchedByOptIn; },
    markPostOnly(urls) { for (const u of urls) postOnly.add(u); },
    check(url, { kind = 'page' } = {}) {
      if (postOnly.has(url)) { record(sensitiveSkipped, { url, kind, reason: 'requires-post' }); return { reason: 'sensitive', id: 'requires-post' }; }
      const id = sensitiveAuthId(url);
      if (id) {
        if (!allowSensitiveAuth) { record(sensitiveSkipped, { url, kind, reason: id }); return { reason: 'sensitive', id }; }
        if (!seen.has(`opt-in|${url}`)) { seen.add(`opt-in|${url}`); sensitiveFetchedByOptIn += 1; }
      }
      // robots.txt speaks for its own origin only; a link to another site is judged by that site.
      if (robots && origin && url.startsWith(origin) && !isAllowed(robots, UA_PRODUCT, url)) {
        record(robotsSkipped, { url, kind, reason: 'robots-disallow' });
        return { reason: 'robots' };
      }
      return null;
    },
    /** The `politeness` block for the report and the JSON. */
    summary() {
      return {
        robotsSkippedPages: robotsSkipped.filter((s) => s.kind === 'page').length,
        robotsSkipped: robotsSkipped.slice(0, 100),
        sensitiveAuthSkipped: sensitiveSkipped.length,
        sensitiveAuthSkippedUrls: sensitiveSkipped.slice(0, 100),
        sensitiveAuthOptIn: !!allowSensitiveAuth,
        sensitiveAuthFetchedByOptIn: sensitiveFetchedByOptIn,
        crawlDelay: this.crawlDelay,
      };
    },
  };
}

module.exports = { createPolicy, sensitiveAuthId, postOnlyHrefs, crawlDelayFor, SENSITIVE_AUTH_PATTERNS, CRAWL_DELAY_MAX_MS };

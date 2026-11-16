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

// Unambiguous: matched against the lower-cased path, `_` folded to `-`, as `/seg/seg`. Whole segments only
// (doctrine #5): `/forgot-password` fires, `/blog/forgot-password-ux` and `/login` do not.
const SEG = '(?:^|/)';
const END = '(?=/|$)';
const AUTHISH = '(?:auth|account|accounts|user|users|session|sessions|login|signin|settings|security)';
const SENSITIVE_AUTH_PATTERNS = Object.freeze([
  { id: 'password-reset', re: new RegExp(`${SEG}(?:forgot(?:ten)?(?:-?password)?|password-?(?:resets?|recovery|forgot)|reset-?(?:your-?)?password|recover-?password|new-?password)${END}|${SEG}password/(?:resets?|new|edit|forgot)${END}|^/reset/[^/]+|${SEG}${AUTHISH}/reset/[^/]+`) },
  { id: 'magic-link', re: new RegExp(`${SEG}(?:magic-?(?:link|login)|passwordless|email-?login|login-?link|sign-?in-?link)${END}|${SEG}(?:login|signin|auth)/(?:magic|email|token)${END}`) },
  { id: 'two-factor-otp', re: new RegExp(`${SEG}verify-?(?:code|otp|2fa)${END}`) },
  { id: 'verify-email', re: new RegExp(`${SEG}(?:verify-?email|email-?verif\\w*|confirm-?email)${END}|${SEG}email/verify${END}`) },
  { id: 'unsubscribe', re: new RegExp(`${SEG}(?:un-?subscribe|opt-?out)${END}`) },
  { id: 'logout', re: new RegExp(`${SEG}(?:log-?out|sign-?out|log-?off|sign-?off)${END}|${SEG}sessions?/(?:destroy|delete)${END}`) },
  { id: 'delete-account', re: new RegExp(`${SEG}(?:delete-?(?:my-?)?account|close-?account|deactivate(?:-?account)?|remove-?account)${END}|${SEG}account/delete${END}|${SEG}settings/(?:delete|danger)${END}`) },
]);

// Ambiguous as a bare final segment (`/blog/verify`, `/docs/otp` are articles): sensitive only at the site root,
// under an auth-ish parent segment, or with a token in the query.
const AMBIGUOUS_SEGMENTS = new Map([
  ['2fa', 'two-factor-otp'], ['two-factor', 'two-factor-otp'], ['two-step', 'two-factor-otp'], ['mfa', 'two-factor-otp'],
  ['otp', 'two-factor-otp'], ['totp', 'two-factor-otp'], ['webauthn', 'two-factor-otp'],
  ['verify', 'verify-email'], ['confirm', 'verify-email'], ['confirmation', 'verify-email'],
]);
const AUTHISH_PARENT = new RegExp(`^${AUTHISH}$`);
const TOKEN_PARAM = /^(?:.*[-_])?(?:token|otp|code)$/i;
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
  const segments = path.split('/').filter(Boolean);
  const hasToken = [...u.searchParams.keys()].some((k) => TOKEN_PARAM.test(k));
  for (let i = 0; i < segments.length; i += 1) {
    const id = AMBIGUOUS_SEGMENTS.get(segments[i]);
    if (id && (i === 0 || AUTHISH_PARENT.test(segments[i - 1]) || hasToken)) return id;
  }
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
 * A robots skip entry's `reason` is 'robots-disallow', or 'rule-too-long' / 'path-too-long' when a
 * wildcard rule could not be evaluated (fail closed).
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
      if (robots && origin && url.startsWith(origin)) {
        // `budget.reason` is set when a rule could not be evaluated ('rule-too-long' | 'path-too-long'):
        // the URL is not fetched and the report says why, never a silent fetch.
        const budget = { steps: 0, capped: false, reason: null };
        if (!isAllowed(robots, UA_PRODUCT, url, budget)) {
          record(robotsSkipped, { url, kind, reason: budget.reason || 'robots-disallow' });
          return { reason: 'robots' };
        }
      }
      return null;
    },
    /** The `politeness` block for the report and the JSON. Pages, assets and links are counted apart. */
    summary() {
      const robots = countByKind(robotsSkipped);
      const sensitive = countByKind(sensitiveSkipped);
      return {
        robotsSkippedPages: robots.pages, robotsSkippedAssets: robots.assets, robotsSkippedLinks: robots.links,
        robotsSkipped: robotsSkipped.slice(0, 100),
        sensitiveAuthSkipped: sensitiveSkipped.length,
        sensitiveAuthSkippedPages: sensitive.pages, sensitiveAuthSkippedAssets: sensitive.assets, sensitiveAuthSkippedLinks: sensitive.links,
        sensitiveAuthSkippedUrls: sensitiveSkipped.slice(0, 100),
        sensitiveAuthOptIn: !!allowSensitiveAuth,
        sensitiveAuthFetchedByOptIn: sensitiveFetchedByOptIn,
        crawlDelay: this.crawlDelay,
      };
    },
  };
}

/** Pages are `page` entries only; assets are images / scripts / stylesheets; links are external links. */
function countByKind(list) {
  const out = { pages: 0, assets: 0, links: 0 };
  for (const e of list) {
    if (e.kind === 'page') out.pages += 1;
    else if (e.kind === 'external-link') out.links += 1;
    else out.assets += 1;
  }
  return out;
}

module.exports = { createPolicy, countByKind, sensitiveAuthId, postOnlyHrefs, crawlDelayFor, SENSITIVE_AUTH_PATTERNS, CRAWL_DELAY_MAX_MS };

'use strict';

/**
 * Is a crawled page one search engines may index? The SEO checks that only
 * matter for an indexable page (missing canonical, duplicate titles, missing
 * meta description) are skipped on a page that is not: a canonical claims
 * "this is the indexable version", which contradicts noindex, and a site that
 * disallows /login in robots.txt is right to call the finding a false positive.
 * One definition, shared by both crawl engines.
 *
 * Non-indexable when ANY of: a `<meta name="robots|googlebot|gatetest">`
 * carrying noindex (or `none`); an `X-Robots-Tag` response header carrying
 * noindex (or `none`) for no bot, googlebot or gatetest; robots.txt disallows
 * the page's path for GateTest or `*`.
 */

const { parseRobots, isAllowed } = require('../core/robots-txt');
const { diagnosticText } = require('../core/diagnostic');
const { fetchPage, stripNonNavigableRegions } = require('./live-crawler-http-helpers');

const BOT_NAMES = new Set(['robots', 'googlebot', 'gatetest']);
const UA_PRODUCT = 'GateTest';

function hasNoindex(directives) {
  return directives.some((d) => d === 'noindex' || d === 'none');
}

function metaRobotsDirectives(html) {
  const out = [];
  // Only a real tag counts: a `<meta>` inside a comment, <script>, <style>, <template>
  // or <noscript> is text, not an instruction to search engines.
  const live = stripNonNavigableRegions(String(html || '')).replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, '');
  for (const m of live.matchAll(/<meta\b([^>]*)>/gi)) {
    const attrs = {};
    for (const a of m[1].matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
      attrs[a[1].toLowerCase()] = a[2] ?? a[3] ?? a[4] ?? '';
    }
    if (!BOT_NAMES.has((attrs.name || '').trim().toLowerCase())) continue;
    for (const d of (attrs.content || '').toLowerCase().split(',')) out.push(d.trim());
  }
  return out;
}

/** X-Robots-Tag: `noindex`, or `googlebot: noindex, otherbot: nofollow` (a bot name scopes what follows). */
function headerRobotsDirectives(headers) {
  const raw = headers && (headers['x-robots-tag'] ?? headers['X-Robots-Tag']);
  if (raw === undefined || raw === null) return [];
  const out = [];
  let scope = null;
  for (const part of (Array.isArray(raw) ? raw.join(',') : String(raw)).toLowerCase().split(',')) {
    const m = /^\s*([a-z0-9_-]+)\s*:\s*(.*)$/.exec(part);
    let directive = part.trim();
    if (m && m[1] !== 'unavailable_after') { scope = m[1]; directive = m[2].trim(); }
    if (scope === null || BOT_NAMES.has(scope)) out.push(directive);
  }
  return out;
}

/**
 * @param {{url: string, body?: string, headers?: object, robots?: object|null}} page
 *   `url` is the page AS IT IS (the final URL after redirects), `robots` a parsed robots.txt or null.
 * @returns {{indexable: boolean, reasons: string[]}}
 */
function classifyIndexability({ url, body, headers, robots }) {
  const reasons = [];
  if (hasNoindex(metaRobotsDirectives(body))) reasons.push('meta-noindex');
  if (hasNoindex(headerRobotsDirectives(headers))) reasons.push('x-robots-tag');
  if (robots && !isAllowed(robots, UA_PRODUCT, url)) reasons.push('robots-disallowed');
  return { indexable: reasons.length === 0, reasons };
}

/**
 * Fetch and parse the site's robots.txt — ONCE per crawl. Three states, never a quiet default:
 * `fetched` (rules apply), `absent` (404/410: RFC 9309 says everything is allowed) and
 * `not-checked` (any other answer or a failed request: no rule could be applied, said so).
 * @returns {Promise<{state: 'fetched'|'absent'|'not-checked', robots: object|null, reason?: string}>}
 */
async function loadRobots(baseUrl, { timeout, headers, guard, meter }) {
  let robotsUrl;
  try { robotsUrl = new URL('/robots.txt', baseUrl).href; } catch { return { state: 'not-checked', robots: null, reason: 'invalid base URL' }; }
  try {
    const res = await fetchPage(robotsUrl, timeout, headers, guard, meter);
    if (res.status >= 200 && res.status < 300 && !res.rateLimited && !res.offSiteRedirect) {
      return { state: 'fetched', robots: parseRobots(res.body) };
    }
    if (res.status === 404 || res.status === 410) return { state: 'absent', robots: null };
    return { state: 'not-checked', robots: null, reason: `HTTP ${res.status}` };
  } catch (err) {
    return { state: 'not-checked', robots: null, reason: 'request failed', diagnostic: diagnosticText(err) };
  }
}

module.exports = { loadRobots, classifyIndexability, metaRobotsDirectives, headerRobotsDirectives, UA_PRODUCT };

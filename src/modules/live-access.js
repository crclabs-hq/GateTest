'use strict';

/**
 * One definition (Doctrine 4) of "the site would not let this scanner look":
 * the live browser modules (runtimeErrors, consoleErrors, explorer, ...) use it
 * to file a refused or unreachable page as NOT CHECKED, never as clean and
 * never as a defect of the page (Doctrine 1 and 6).
 *
 * Not a module: the registry loads only names listed in BUILT_IN_MODULES.
 */

const { isBotChallenge } = require('./live-crawler-http-helpers');

const CHALLENGE_TITLE = /^\s*(just a moment|attention required|access denied|verify you are human|are you a robot|ddos protection)/i;

/**
 * A site that is DOWN is a finding, not a skip: connection refused or reset, DNS and
 * TLS failures, timeouts, any 5xx and any ordinary 4xx (a plain 403 included) stay what
 * the module reported before. NOT CHECKED is only for being refused by bot protection:
 * a 429, or a 403/503 that carries a challenge signal (cf-mitigated: challenge, a known
 * WAF/CDN header or server), or an interstitial title on a 4xx/5xx response. The title
 * never counts on a 2xx page: "Access Denied Policy - Our Docs" is a normal document.
 *
 * @param {{status?:number|null, headers?:object, title?:string}} page
 * @returns {string|null} why the page was refused, or null when it was served or is simply broken
 */
function accessBlock(page) {
  const p = page || {};
  const status = typeof p.status === 'number' ? p.status : null;
  if (status === 429) return 'the site rate-limited the scan (HTTP 429)';
  if (isBotChallenge({ status, headers: p.headers || {} })) return `the site answered a scanner with a bot challenge (HTTP ${status})`;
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

module.exports = { accessBlock, unreachableReason, pageTitle };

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
 * @param {{status?:number|null, headers?:object, title?:string}} page
 * @returns {string|null} why the page was refused, or null when it was served
 */
function accessBlock(page) {
  const p = page || {};
  const status = typeof p.status === 'number' ? p.status : null;
  if (status === 429) return 'the site rate-limited the scan (HTTP 429)';
  if (status === 403) return 'the site refused the scan (HTTP 403)';
  if (isBotChallenge({ status, headers: p.headers || {} })) return `the site answered a scanner with a bot challenge (HTTP ${status})`;
  if (CHALLENGE_TITLE.test(String(p.title || ''))) return 'the site answered a scanner with a bot challenge page';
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
  return `${url} could not be loaded (${String(message || 'unknown error').split('\n')[0].slice(0, 200)}) — nothing was inspected`;
}

module.exports = { accessBlock, unreachableReason, pageTitle };

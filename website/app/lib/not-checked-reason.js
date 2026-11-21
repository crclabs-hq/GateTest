'use strict';

/**
 * What a customer reads when a check did not run — ONE definition (Doctrine #4).
 *
 * An engine module that cannot run says why in its own words, and those words
 * are written for an operator: an absolute path on our server, the name of the
 * browser-automation tool, the shell command that installs it. The hosted scan
 * printed all of that to the customer, ten times on one page (walk of
 * 2026-11-21). This is the one place that turns a raw reason into a sentence a
 * customer can read: it never carries a path, a tool name or a command, and
 * the raw text goes to the server log instead.
 *
 * Pure apart from the log line; safe to import in the browser bundle (no Node
 * built-ins), so a result restored from an older link is redacted on display
 * as well as on the server.
 */

/** The one sentence for every check that needs a browser the server could not start. */
const BROWSER_NOT_RUN = 'These checks need a browser and were not run on this scan.';
/** A file-scanning module has nothing to read on a website scan. */
const NEEDS_SOURCE = 'This check reads a project\'s source files and does not apply to a website scan.';
/** Anything else we cannot safely repeat. */
const GENERIC = 'This check could not run on this scan.';

// A browser that is missing, would not launch, or a tool that drives one.
const BROWSER = /(browser|chromium|chrome|firefox|webkit|headless|playwright|puppeteer|ms-playwright|executable doesn't exist)/i;
// Paths, install commands and tool names must never reach a customer.
const LEAK = /(\/(?:var|opt|usr|home|tmp|etc|root|srv|mnt|private)\/|[A-Za-z]:\\|\bnpx?\b|\bnpm\b|\byarn\b|\bpnpm\b|playwright|puppeteer|node_modules|\.cache|\bsudo\b|stack trace|\bat \S+ \(|\bnode:)/i;
const HOSTED_FILES = /hosted scans never execute anything from the scanned repository/i;

/**
 * @param {unknown} raw  the module's own message
 * @returns {string} a sentence safe to show a customer, never empty
 */
function customerSafeReason(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return 'not checked';
  if (BROWSER.test(text)) return BROWSER_NOT_RUN;
  if (HOSTED_FILES.test(text)) return NEEDS_SOURCE;
  if (LEAK.test(text) || text.length > 240) return GENERIC;
  return text;
}

/**
 * Server side: the customer sentence, with the raw reason kept in the log only
 * whenever it was changed (that is where an operator reads the real cause).
 */
function redactModuleReason(raw, moduleName) {
  const safe = customerSafeReason(raw);
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (text && safe !== text) console.warn(`[not-checked] ${moduleName || 'module'}: ${text.slice(0, 400)}`);
  return safe;
}

/**
 * Group not-checked entries by their sentence, so "no browser" is said once
 * with its modules listed, not once per module.
 *
 * @param {Array<{module: string, reason?: string}>} entries
 * @returns {Array<{reason: string, modules: string[]}>}
 */
function groupNotChecked(entries) {
  const order = [];
  const byReason = new Map();
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e || !e.module) continue;
    const reason = customerSafeReason(e.reason);
    if (!byReason.has(reason)) { byReason.set(reason, []); order.push(reason); }
    byReason.get(reason).push(e.module);
  }
  return order.map((reason) => ({ reason, modules: byReason.get(reason) }));
}

module.exports = { BROWSER_NOT_RUN, NEEDS_SOURCE, GENERIC, customerSafeReason, redactModuleReason, groupNotChecked };

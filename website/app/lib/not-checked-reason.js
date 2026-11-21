'use strict';

/**
 * What a customer reads when a check did not run — ONE definition (Doctrine #4).
 *
 * An ALLOW-LIST, not a filter. A raw reason is an engine or runtime error written
 * for an operator: server paths, internal hostnames and addresses, connection
 * strings, tokens, environment variable names, stack frames. The first version of
 * this file removed the shapes it knew (paths, tool names) and let everything else
 * through; a reviewer's fuzz of 30 strings showed hostnames, IPs, `postgres://`
 * URLs, bearer tokens and env names all passing verbatim.
 *
 * Now the raw text is only ever INPUT to `classifyReason`, which picks one CODE
 * from a closed list. The sentence a customer reads is built from the code and,
 * where a code carries one, a validated fact: an HTTP status integer or a number
 * of seconds. Free text never reaches the output. A reason that fits no code
 * reads GENERIC. The raw text goes to the server log only, secret-scrubbed.
 *
 * Pure apart from the log line (`redactModuleReason`); safe in the browser bundle.
 */

const CODES = Object.freeze([
  'no_reason', 'browser_missing', 'not_applicable_to_website', 'not_run_hosted', 'time_budget',
  'not_html', 'dns_not_found', 'tls_failed', 'timed_out', 'site_refused', 'http_error', 'page_not_fetched', 'internal',
]);

/** Closed set of customer sentences. Every function takes only validated facts. */
const SENTENCES = Object.freeze({
  no_reason: () => 'not checked',
  browser_missing: () => 'These checks need a browser and were not run on this scan.',
  not_applicable_to_website: () => 'This check reads a project\'s source code and does not apply to a website scan.',
  not_html: () => 'This address answers with data, not a web page, so this check does not apply.',
  not_run_hosted: () => 'This check needs a tool that hosted scans do not run. It runs with the free command-line scan.',
  time_budget: (f) => (f.seconds ? `The scan ran out of time (${f.seconds} s) before this check ran.` : 'The scan ran out of time before this check ran.'),
  dns_not_found: () => 'The site\'s address could not be found, so this check could not read it.',
  tls_failed: () => 'A secure connection to the site could not be established, so this check could not read it.',
  timed_out: (f) => (f.seconds ? `The site did not answer within ${f.seconds} s, so this check could not finish.` : 'The site did not answer in time, so this check could not finish.'),
  site_refused: (f) => (f.status ? `The site refused the request (HTTP ${f.status}); it may be blocking scanners.` : 'The site refused or dropped the connection, so this check could not read it.'),
  http_error: (f) => `A request during this check failed with HTTP ${f.status}.`,
  page_not_fetched: () => 'The page could not be fetched, so this check had nothing to read.',
  internal: () => 'This check could not run on this scan.',
});

/** The sentence for a code nothing else fits, and for the browser case (exported for tests and callers). */
const GENERIC = SENTENCES.internal({});
const BROWSER_NOT_RUN = SENTENCES.browser_missing({});

const STATUS = /\b(?:HTTP|status(?: code)?|returned|answered|got|code)\s*:?\s*([1-5]\d\d)\b/i;
const DURATION_MS = /\b(\d{3,7})\s*ms\b/i;
const DURATION_S = /\b(\d{1,4})\s*(?:s|sec|seconds)\b/i;

function statusFact(text) {
  const m = STATUS.exec(text);
  const n = m ? Number(m[1]) : 0;
  return n >= 400 && n <= 599 ? n : 0;
}

function secondsFact(text) {
  const ms = DURATION_MS.exec(text);
  const s = DURATION_S.exec(text);
  const n = ms ? Math.round(Number(ms[1]) / 1000) : s ? Number(s[1]) : 0;
  return n >= 1 && n <= 3600 ? n : 0;
}

// Text that names OUR side, not the customer's: an address literal, credentials in a URL, an internal
// suffix, a secret-shaped env name, a box or platform name. Such a reason is never described as the
// site's fault; it is internal.
const OUR_SIDE = /(?:\d{1,3}\.){3}\d{1,3}|:\/\/[^\s/@]+:[^\s/@]*@|\.internal\b|\.local\b|\blocalhost\b|\b[A-Z][A-Z0-9]*_[A-Z0-9_]*(?:URL|KEY|TOKEN|SECRET|PASSWORD)\b|tallrig|gatetest-\d|merjax|gluecron|vapron/;

const FIRST_PARTY = new Set(['browser_missing', 'not_run_hosted', 'not_applicable_to_website', 'time_budget', 'not_html']);

// Order matters: the most specific, least ambiguous causes first.
const RULES = [
  ['browser_missing', /executable doesn't exist|browser launch failed|browsertype\.launch|chromium binaries|playwright not available|playwright install|no browser installed|runtime checks \(real-browser/i],
  ['not_run_hosted', /hosted scans never execute/i],
  ['not_applicable_to_website', /reads source code|reads a project|source files|no source files|file scanner|not a live url|nothing to read|resolves link targets against files/i],
  ['not_html', /JSON API host|HTML checks do not apply/i],
  ['time_budget', /budget exhausted/i],
  ['dns_not_found', /ENOTFOUND|EAI_AGAIN|getaddrinfo|dns lookup/i],
  ['tls_failed', /certificate|CERT_|UNABLE_TO_VERIFY|self[- ]signed|\bSSL\b|tls handshake|DEPTH_ZERO/i],
  ['timed_out', /timed? ?out|timeout|ETIMEDOUT|ESOCKETTIMEDOUT|did not answer/i],
  ['site_refused', /ECONNREFUSED|ECONNRESET|socket hang up|forbidden|refused|blocked|\b(?:401|403|429)\b/i],
  ['page_not_fetched', /page .{0,24}(?:could not|was not|not) (?:be )?(?:fetched|read|loaded)|no page was fetched|could not be fetched|no live page was fetched|returned no HTML body|did not load any page/i],
];

/**
 * Read a raw reason and pick ONE code, plus the facts that code may carry.
 * The raw text is never part of the result.
 * @param {unknown} raw
 * @returns {{code: string, status?: number, seconds?: number}}
 */
function classifyReason(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return { code: 'no_reason' };
  for (const [code, re] of RULES) {
    if (!re.test(text)) continue;
    // Only causes with no customer-supplied fact may name our side (a browser path, a hosted-mode phrase).
    if (!FIRST_PARTY.has(code) && OUR_SIDE.test(text)) return { code: 'internal' };
    if (code === 'site_refused') {
      const status = statusFact(text);
      return status ? { code, status } : { code };
    }
    if (code === 'timed_out' || code === 'time_budget') return { code, seconds: secondsFact(text) };
    return { code };
  }
  const status = OUR_SIDE.test(text) ? 0 : statusFact(text);
  return status ? { code: 'http_error', status } : { code: 'internal' };
}

/**
 * The patterns every sentence above matches, built from the sentences themselves so the list cannot drift.
 * A reason that is already one of them is a redacted reason: passing it through again (the card redacts
 * again on display) must give the same sentence, never the generic one.
 */
const CLOSED_PATTERNS = Object.values(SENTENCES).map((fn) => {
  const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Sentinels stand in for the validated facts, so any status or seconds value matches, and nothing else does.
  const withFacts = esc(fn({ status: 777, seconds: 888 })).replace('777', '[45]\\d\\d').replace('888', '\\d{1,4}');
  return new RegExp(`^(?:${esc(fn({}))}|${withFacts})$`);
});

function isClosedSentence(text) {
  return typeof text === 'string' && CLOSED_PATTERNS.some((re) => re.test(text.trim()));
}

/** The customer sentence for a raw reason. Never free text from the input; never empty. */
function customerSafeReason(raw) {
  if (isClosedSentence(raw)) return raw.trim();
  const c = classifyReason(raw);
  return SENTENCES[c.code](c);
}

/** Secret-scrub then bound a raw reason before it is logged (the log is not a safe place for a token either). */
function scrubForLog(text) {
  return String(text)
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s/@]+:[^\s/@]+@/gi, '[redacted-credentials]@')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk|pk|rk|ghp|gho|ghs|glc|gtmcp|xox[abps])[-_][A-Za-z0-9_-]{8,}/g, '[redacted-token]')
    .replace(/\b([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|URL))\s*=\s*\S+/g, '$1=[redacted]')
    .slice(0, 400);
}

/**
 * Server side: the customer sentence, with the raw reason (scrubbed) in the log only.
 * @param {unknown} raw
 * @param {string} [moduleName]
 */
function redactModuleReason(raw, moduleName) {
  const sentence = customerSafeReason(raw);
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (text) console.warn(`[not-checked] ${String(moduleName || 'module').slice(0, 60)}: ${scrubForLog(text)}`);
  return sentence;
}

/**
 * Anything an error can say, for a response or event: the generic sentence, with the
 * error (scrubbed) logged. For the catch blocks of the scan routes.
 * @param {unknown} err
 * @param {string} where  a fixed label, e.g. 'web-scan'
 */
function safeErrorMessage(err, where) {
  const text = err instanceof Error ? err.message : String(err);
  console.warn(`[${String(where).slice(0, 40)}] failed: ${scrubForLog(text)}`);
  return 'The scan could not be completed. Please try again; if it keeps happening, email support@gatetest.io.';
}

/**
 * Group not-checked entries by their sentence, so "no browser" is said once
 * with its modules listed, not once per module.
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

module.exports = { CODES, SENTENCES, isClosedSentence, GENERIC, BROWSER_NOT_RUN, classifyReason, customerSafeReason, redactModuleReason, safeErrorMessage, scrubForLog, groupNotChecked };

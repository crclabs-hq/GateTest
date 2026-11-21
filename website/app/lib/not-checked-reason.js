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
  'not_html', 'spa_shell', 'not_wordpress', 'catch_all', 'redirect_all', 'no_plugins', 'no_php_version', 'no_theme', 'dns_not_found', 'tls_failed', 'timed_out', 'site_refused', 'http_error', 'page_not_fetched', 'internal',
]);

/** Closed set of customer sentences. Every function takes only validated facts. */
const SENTENCES = Object.freeze({
  no_reason: () => 'not checked',
  browser_missing: () => 'These checks need a browser and were not run on this scan.',
  not_applicable_to_website: () => 'This check reads a project\'s source code and does not apply to a website scan.',
  not_html: () => 'This address answers with data, not a web page, so this check does not apply.',
  spa_shell: () => 'This page is built in the browser, so there was no server-rendered content for this check to audit.',
  not_wordpress: () => 'This does not look like a WordPress site, so the WordPress-specific checks were not run.',
  no_plugins: () => 'No plugin files were visible on this site, so there was nothing to check.',
  no_php_version: () => 'The site does not reveal its PHP version, so no support verdict is given.',
  no_theme: () => 'No theme was detected on this site, so there was nothing to check.',
  catch_all: () => 'This site answers every address the same way, so this check cannot tell whether the page it looks for exists.',
  redirect_all: () => 'This site redirects every address, so this check could not look at the pages it needs.',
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

const FIRST_PARTY = new Set(['browser_missing', 'not_run_hosted', 'not_applicable_to_website', 'time_budget', 'not_html', 'spa_shell', 'catch_all', 'redirect_all', 'no_plugins', 'no_php_version', 'no_theme']);

// Order matters: the most specific, least ambiguous causes first.
const RULES = [
  ['browser_missing', /executable doesn't exist|browser launch failed|browsertype\.launch|chromium binaries|playwright not available|playwright install|no browser installed|runtime checks \(real-browser/i],
  ['not_run_hosted', /hosted scans never execute/i],
  ['not_applicable_to_website', /reads source code|reads a project|source files|no source files|file scanner|not a live url|nothing to read|resolves link targets against files/i],
  ['not_html', /JSON API host|HTML checks do not apply|does not look like an HTML page|API \/ GraphQL endpoint/i],
  ['spa_shell', /client-rendered SPA shell/i],
  ['catch_all', /answers every address the same way/i],
  ['redirect_all', /every path answers with a redirect/i],
  ['no_plugins', /No plugin assets detected/i],
  ['no_php_version', /PHP version could not be read/i],
  ['no_theme', /detect active theme/i],
  ['time_budget', /budget exhausted/i],
  ['dns_not_found', /ENOTFOUND|EAI_AGAIN|getaddrinfo|dns lookup/i],
  ['tls_failed', /certificate|CERT_|UNABLE_TO_VERIFY|self[- ]signed|\bSSL\b|tls handshake|DEPTH_ZERO/i],
  ['timed_out', /timed? ?out|timeout|ETIMEDOUT|ESOCKETTIMEDOUT|did not answer/i],
  ['site_refused', /ECONNREFUSED|ECONNRESET|socket hang up|forbidden|refused|blocked|\b(?:401|403|405|429)\b/i],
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
  // Already a closed sentence: its own code (redaction is idempotent, and a caller may classify what was already redacted).
  const closed = CLOSED_BY_CODE.find(([, re]) => re.test(text));
  if (closed) return { code: closed[0] };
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
const CLOSED_BY_CODE = Object.entries(SENTENCES).map(([code, fn]) => {
  const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Sentinels stand in for the validated facts, so any status or seconds value matches, and nothing else does.
  const withFacts = esc(fn({ status: 777, seconds: 888 })).replace('777', '[45]\\d\\d').replace('888', '\\d{1,4}');
  return [code, new RegExp(`^(?:${esc(fn({}))}|${withFacts})$`)];
});
const CLOSED_PATTERNS = CLOSED_BY_CODE.map(([, re]) => re);

function isClosedSentence(text) {
  return typeof text === 'string' && CLOSED_PATTERNS.some((re) => re.test(text.trim()));
}

/** The customer sentence for a raw reason. Never free text from the input; never empty. */
function customerSafeReason(raw) {
  if (isClosedSentence(raw)) return raw.trim();
  const c = classifyReason(raw);
  return SENTENCES[c.code](c);
}

// ── the log record: a CLOSED record, never a filtered copy of the raw text ─────────────────────────
// A denylist of secret shapes always lags (api_key=, JWTs, github_pat_, npm_, AKIA, whsec_, ?access_token=, ...).
// So nothing from the raw text is copied except words from a fixed vocabulary and small numbers; every other
// word becomes a dot. What an operator needs (the code, the error's name and errno code, the shape of the
// message) survives; whatever a secret, host, path or address was is not recoverable from the log line.

const LOG_VOCAB = new Set(`a an and at by can cannot could did does doesn exist exceeded expired failed failure fetch find for from
get got has have hang in install installed invalid is it launch launched load loaded missing module no not of on open out
page property protocol read reading refused reset response request returned scan site socket status target the then timed
timeout to token undefined unexpected unable verify wait waiting was were with error type null object function json
position connect connection certificate chain first self signed lookup address browser executable binaries chromium
permission denied directory file such budget exhausted after check module`.split(/\s+/));
const LOG_ERRNO = new Set(['ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ESOCKETTIMEDOUT', 'EAI_AGAIN', 'EACCES', 'ENOENT', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'EPERM', 'EMFILE', 'ERR_SOCKET_TIMEOUT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'CERT_HAS_EXPIRED']);

/** Keep only fixed-vocabulary words and numbers under 6 digits; everything else is `\u00b7`. */
function reduceForLog(text) {
  const src = String(text).slice(0, 600);
  const out = [];
  for (const m of src.matchAll(/[A-Za-z0-9_]+/g)) {
    const w = m[0];
    // A number inside a dotted sequence is part of an address or version, not a small number.
    const dotted = src[m.index - 1] === '.' || src[m.index + w.length] === '.';
    const lower = w.toLowerCase();
    const keep = LOG_VOCAB.has(lower) ? lower : /^\d{1,5}$/.test(w) && !dotted ? w : LOG_ERRNO.has(w) ? w : '\u00b7';
    if (keep !== '\u00b7' || out[out.length - 1] !== '\u00b7') out.push(keep);
  }
  return out.join(' ').slice(0, 300);
}

const label = (v) => (typeof v === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(v) ? v : '\u00b7');

/**
 * One closed log line: where, which module, the reason code, the error's own `name` and errno `code`
 * (both only when they look like names), and the reduced message.
 * @param {{where: string, module?: string, code: string, err?: unknown, text?: string}} r
 */
function logRecord({ where, module: mod, code, err, text }) {
  const e = err && typeof err === 'object' ? err : {};
  const name = label(e.name);
  const errno = typeof e.code === 'string' && LOG_ERRNO.has(e.code) ? e.code : '\u00b7';
  const msg = reduceForLog(text !== undefined ? text : e.message !== undefined ? e.message : err);
  console.warn(`[${label(where)}] module=${label(mod)} code=${label(code)} name=${name} errno=${errno} msg=${msg}`);
}

/**
 * Server side: the customer sentence, with the raw reason reduced to a closed record in the log only.
 * @param {unknown} raw
 * @param {string} [moduleName]
 */
function redactModuleReason(raw, moduleName) {
  if (isClosedSentence(raw)) return raw.trim(); // already redacted: nothing raw to log
  const c = classifyReason(raw);
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (text) logRecord({ where: 'not-checked', module: moduleName, code: c.code, text });
  return SENTENCES[c.code](c);
}

/**
 * Anything an error can say, for a response or event: the generic sentence, with a closed record in the log.
 * @param {unknown} err
 * @param {string} where  a fixed label, e.g. 'web-scan'
 */
function safeErrorMessage(err, where) {
  const msg = err instanceof Error ? err.message : String(err);
  logRecord({ where, code: classifyReason(msg).code, err: err instanceof Error ? err : { message: msg } });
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

module.exports = { CODES, SENTENCES, isClosedSentence, GENERIC, BROWSER_NOT_RUN, classifyReason, customerSafeReason, redactModuleReason, safeErrorMessage, logRecord, reduceForLog, groupNotChecked };

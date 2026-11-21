'use strict';

/**
 * page-content-coverage: did the scanner inspect the page's MAIN CONTENT?
 *
 * The hosted URL scan fetches raw HTML once (no JavaScript). A client-rendered
 * viewer (an empty mount, a "Loading..." main, a page whose content is one
 * iframe filled by script) therefore hands the modules an empty shell, and a
 * shell has nothing to fail: 96/100 (A) for a page nobody looked at. This is
 * the "reports success while doing nothing" class (Doctrine 1, 6).
 *
 * One home for the decision. Three-state answer:
 *   inspected: true   the content was in the fetched HTML (or was inlined from
 *                     a srcdoc / same-origin static iframe by resolvePageContent)
 *   inspected: false  it was not reachable without running JavaScript; `reason`
 *                     says why and `kind` names the shape
 *
 * No JavaScript is run here: rendering belongs on the platform worker (the
 * control plane runs no long work inside a request).
 */

const { guardedFetch } = require('./guarded-fetch');
const { assessPageContent, bodyOf, DOMINANT_TEXT_MAX } = require('./page-content-assess');

const MAX_IFRAMES = 3;
const IFRAME_FETCH_TIMEOUT_MS = 5000;
const IFRAME_BODY_CAP = 1024 * 1024;

/**
 * Why an iframe fetch failed, from a closed set. The guard's own `reason` can carry the address a
 * name resolved to; a hosted scan must not repeat it. Protocol and redirect refusals say so, any other
 * refusal is "blocked", and anything that is not a guard refusal is "error".
 */
function closedFetchReason(err) {
  const r = err && typeof err.reason === 'string' ? err.reason : '';
  if (r === 'unsupported-protocol' || r === 'too-many-redirects') return r;
  return r ? 'blocked' : 'error';
}

function notInspected(kind, reason) {
  return { inspected: false, kind, reason };
}

function sameOrigin(a, b) {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false; // error-ok: an unparseable URL is not same-origin
  }
}

/** Read the body in chunks and stop past the cap: an oversize body is not inspected, never buffered whole. */
async function readCapped(response, label) {
  const reader = response.body && typeof response.body.getReader === 'function' ? response.body.getReader() : null;
  if (!reader) {
    const text = await response.text();
    return text.length > IFRAME_BODY_CAP ? notInspected('iframe-too-large', `iframe ${label} is larger than ${IFRAME_BODY_CAP} bytes and was not inspected`) : { html: text };
  }
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > IFRAME_BODY_CAP) {
      await reader.cancel().catch(() => {}); // error-ok: aborting an oversize body
      return notInspected('iframe-too-large', `iframe ${label} is larger than ${IFRAME_BODY_CAP} bytes and was not inspected`);
    }
    chunks.push(Buffer.from(value));
  }
  return { html: Buffer.concat(chunks).toString('utf8') };
}

/** Release a response whose body is not going to be read: an unread body holds its socket until GC. */
async function discardBody(response) {
  try {
    if (response && response.body && typeof response.body.cancel === 'function') await response.body.cancel();
  } catch {
    // error-ok: releasing an unread body is best effort; the verdict is already decided
  }
}

async function fetchIframeHtml(src, pageUrl, opts) {
  let abs;
  try {
    abs = new URL(src, pageUrl);
  } catch {
    return notInspected('iframe-unreachable', `iframe src "${src.slice(0, 80)}" is not a valid URL`); // error-ok: reported as not inspected
  }
  if (abs.protocol !== 'http:' && abs.protocol !== 'https:') {
    return notInspected('iframe-js-loaded', `iframe src "${abs.protocol}" is not a fetchable page; its content is set by JavaScript`);
  }
  if (!sameOrigin(abs.href, pageUrl)) {
    return notInspected('iframe-cross-origin', `iframe content is served from another origin (${abs.host}) and was not inspected`);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs || IFRAME_FETCH_TIMEOUT_MS);
  try {
    const got = await guardedFetch(
      abs.href,
      { signal: controller.signal, headers: { 'User-Agent': 'GateTest/1.0 Web Scanner (gatetest.io)' } },
      { fetchImpl: opts.fetchImpl, allowPrivateNetwork: opts.allowPrivateNetwork === true, dnsAdapter: opts.dnsAdapter, validate: opts.validate },
    );
    // A redirect can leave the origin the check above approved: judge the URL the answer came from.
    if (!sameOrigin(got.url, pageUrl)) {
      await discardBody(got.response);
      return notInspected('iframe-cross-origin', `iframe redirected to another origin (${new URL(got.url).host}) and was not inspected`);
    }
    const type = String(got.response.headers.get('content-type') || '');
    if (got.response.status !== 200 || !/html/i.test(type)) {
      await discardBody(got.response);
      return notInspected('iframe-unreachable', `iframe ${abs.pathname} answered ${got.response.status} ${type || 'without a content type'}, not an HTML page`);
    }
    return await readCapped(got.response, abs.pathname);
  } catch (err) {
    return notInspected('iframe-unreachable', `iframe ${abs.pathname} could not be fetched (${closedFetchReason(err)})`);
  } finally {
    clearTimeout(timer);
  }
}

function innerBody(html) {
  return bodyOf(String(html)).replace(/<script\b[\s\S]*?<\/script>/gi, '');
}

async function loadFrame(frame, pageUrl, opts) {
  if (frame.srcdoc !== null && frame.srcdoc !== '') return { html: frame.srcdoc };
  if (frame.src) return fetchIframeHtml(frame.src, pageUrl, opts);
  return notInspected('iframe-js-loaded', 'the page content is an iframe with no src or srcdoc; it is filled in by JavaScript and was not inspected');
}

/**
 * Resolve what can be resolved WITHOUT running script: srcdoc iframes and
 * same-origin static `<iframe src>` (guarded fetch, size and time caps, at
 * most MAX_IFRAMES, depth 1) are inlined into the HTML the modules read.
 * Anything else makes the coverage not-inspected, with the reason.
 *
 * @param {{ url: string, html: string }} livePage
 * @param {{ timeoutMs?: number, fetchImpl?: Function, allowPrivateNetwork?: boolean }} [opts]
 * @returns {Promise<{ livePage: object, coverage: { inspected: boolean, kind: string|null, reason: string|null, inlinedIframes: number } }>}
 */
async function resolvePageContent(livePage, opts = {}) {
  const a = assessPageContent(livePage.html);
  if (!a.dominantIframe) {
    return { livePage, coverage: { inspected: a.inspected, kind: a.kind, reason: a.reason, inlinedIframes: 0 } };
  }
  let html = livePage.html;
  let inlined = 0;
  let failure = null;
  for (const frame of a.iframes.slice(0, MAX_IFRAMES)) {
    const got = await loadFrame(frame, livePage.url, opts);
    if (got.html === undefined) {
      failure = failure || got;
      continue;
    }
    const inner = assessPageContent(got.html);
    if (!inner.inspected) {
      failure = failure || notInspected(inner.kind, `iframe content: ${inner.reason}`);
      continue;
    }
    if (!html.includes(frame.raw)) {
      failure = failure || notInspected('iframe-unreachable', 'an iframe could not be located in the page markup to inline its content');
      continue;
    }
    html = html.replace(frame.raw, () => `<div data-gatetest-inlined-iframe="1">${innerBody(got.html)}</div>`);
    inlined += 1;
  }
  if (a.iframes.length > MAX_IFRAMES && !failure) {
    failure = notInspected('iframe-limit', `the page has ${a.iframes.length} iframes; only the first ${MAX_IFRAMES} were inspected`);
  }
  const coverage = failure ? { ...failure, inlinedIframes: inlined } : { inspected: true, kind: null, reason: null, inlinedIframes: inlined };
  return { livePage: { ...livePage, html }, coverage };
}

module.exports = { assessPageContent, resolvePageContent, MAX_IFRAMES, DOMINANT_TEXT_MAX };

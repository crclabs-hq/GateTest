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

const MAX_IFRAMES = 3;
const IFRAME_FETCH_TIMEOUT_MS = 5000;
const IFRAME_BODY_CAP = 1024 * 1024;
/** Text outside the iframe(s) below this many chars means the iframe IS the page. */
const DOMINANT_TEXT_MAX = 200;
/** A <main> that says only "Loading..." (and little else) is a placeholder. */
const LOADING_TEXT_MAX = 120;
const LOADING_RE = /^\s*(loading|please wait|fetching|initiali[sz]ing|one moment|just a moment)\b/i;
const MOUNT_IDS = '(?:root|app|__next|___gatsby|__nuxt|svelte|q-app)';
const EMPTY_MOUNT_RE = new RegExp(`<(div|main|section)\\b[^>]*\\bid=["']${MOUNT_IDS}["'][^>]*>\\s*</\\1>`, 'i');

const ATTRS = `(?:[^>"']|"[^"]*"|'[^']*')*`;
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(s) {
  return String(s).replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));/gi, (m, hex, dec, name) => {
    if (hex) return String.fromCodePoint(parseInt(hex, 16));
    if (dec) return String.fromCodePoint(parseInt(dec, 10));
    const key = name.toLowerCase();
    return Object.prototype.hasOwnProperty.call(ENTITIES, key) ? ENTITIES[key] : m;
  });
}

function stripInert(html) {
  return String(html || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, ' ');
}

function visibleText(html) {
  return decodeEntities(String(html).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function attr(attrs, name) {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(attrs);
  return m ? decodeEntities(m[1] !== undefined ? m[1] : m[2]) : null;
}

/** Every <iframe> in the document, in order, with the raw text span to replace. */
function findIframes(html) {
  const out = [];
  // Attribute values may hold a raw '>' (srcdoc often does), so quoted runs are skipped whole.
  const re = new RegExp(`<iframe\\b(${ATTRS})>[\\s\\S]*?</iframe\\s*>|<iframe\\b(${ATTRS})/>`, 'gi');
  let m;
  while ((m = re.exec(html)) !== null) {
    const attrs = m[1] !== undefined ? m[1] : m[2] || '';
    out.push({ raw: m[0], src: attr(attrs, 'src'), srcdoc: attr(attrs, 'srcdoc') });
  }
  return out;
}

function bodyOf(html) {
  const m = /<body\b[^>]*>([\s\S]*)<\/body\s*>/i.exec(html);
  return m ? m[1] : html;
}

function mainTextOutsideIframes(inert) {
  const noFrames = inert.replace(new RegExp(`<iframe\\b${ATTRS}>[\\s\\S]*?</iframe\\s*>`, 'gi'), ' ');
  const main = /<main\b[^>]*>([\s\S]*?)<\/main\s*>/i.exec(noFrames);
  return visibleText(main ? main[1] : bodyOf(noFrames));
}

function shellVerdict(kind, reason, base) {
  return { ...base, inspected: false, kind, reason };
}

/**
 * Synchronous, pure: what does THIS html let a scan see?
 * @param {string} html
 * @returns {{ inspected: boolean, kind: string|null, reason: string|null, iframes: Array<{src:string|null, srcdoc:string|null, raw:string}>, dominantIframe: boolean }}
 */
function assessPageContent(html) {
  const inert = stripInert(html);
  const iframes = findIframes(inert);
  const hasScript = /<script\b/i.test(String(html || ''));
  const base = { inspected: true, kind: null, reason: null, iframes, dominantIframe: false };

  if (iframes.length > 0 && mainTextOutsideIframes(inert).length < DOMINANT_TEXT_MAX) {
    return { ...base, dominantIframe: true };
  }
  if (EMPTY_MOUNT_RE.test(inert) && hasScript) {
    return shellVerdict('client-rendered-shell', 'the page is an empty JavaScript mount point; its content is rendered by script and was not inspected', base);
  }
  const main = /<main\b[^>]*>([\s\S]*?)<\/main\s*>/i.exec(inert);
  if (main && hasScript) {
    const t = visibleText(main[1]);
    if (t.length === 0 || (t.length < LOADING_TEXT_MAX && LOADING_RE.test(t))) {
      return shellVerdict('client-rendered-shell', `the page's main content is a loading placeholder ("${t.slice(0, 40)}") filled in by JavaScript; the real content was not inspected`, base);
    }
  }
  if (!main && hasScript && iframes.length === 0 && visibleText(bodyOf(inert)).length < 40) {
    return shellVerdict('client-rendered-shell', 'the page has almost no visible text and loads scripts; its content is rendered by JavaScript and was not inspected', base);
  }
  return base;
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
      return notInspected('iframe-cross-origin', `iframe redirected to another origin (${new URL(got.url).host}) and was not inspected`);
    }
    const type = String(got.response.headers.get('content-type') || '');
    if (got.response.status !== 200 || !/html/i.test(type)) {
      return notInspected('iframe-unreachable', `iframe ${abs.pathname} answered ${got.response.status} ${type || 'without a content type'}, not an HTML page`);
    }
    return await readCapped(got.response, abs.pathname);
  } catch (err) {
    return notInspected('iframe-unreachable', `iframe ${abs.pathname} could not be fetched (${err && err.reason ? err.reason : 'error'})`);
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

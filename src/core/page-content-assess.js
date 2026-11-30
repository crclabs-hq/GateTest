'use strict';

const { replaceSpans, commentKind, tagKind, firstElement, stripElementSpans } = require('./html-extract');

/**
 * page-content-assess: the PURE half of page-content-coverage. No Node
 * built-ins, no network: this file is reachable from client components (the
 * site grade card imports site-grade.js), so it must bundle for the browser.
 * The fetching half (iframe resolution, guarded-fetch) lives in
 * page-content-coverage.js and imports this.
 *
 * Decides, from fetched HTML alone, whether the page's main content was
 * inspectable: inspected true / false with a reason and kind.
 */

/** Text outside the iframe(s) below this many chars means the iframe IS the page. */
const DOMINANT_TEXT_MAX = 200;
/** A <main> that says only "Loading..." (and little else) is a loading screen. */
const LOADING_TEXT_MAX = 120;
const LOADING_RE = /^\s*(loading|please wait|fetching|initiali[sz]ing|one moment|just a moment)\b/i;
const MOUNT_IDS = '(?:root|app|__next|___gatsby|__nuxt|svelte|q-app)';
const MOUNT_ID_RE = new RegExp(`\\bid=["']${MOUNT_IDS}["']`, 'gi');

/**
 * `<(div|main|section)\b[^>]*\bid=["'](mount)["'][^>]*>\s*</\1>` (case-insensitive) as one
 * forward pass: the regex re-scanned to the end of the page from every `<div ` that had no
 * `>`, or whose `>` came before any mount id (measured: 20,000 `<main ` openers, 1.2 s, 63x
 * for 8x input). The attributes end at the next `>`; the id must sit inside them.
 */
function hasEmptyMount(text) {
  const openRe = /<(div|main|section)\b/gi;
  let gt = -2;
  let idAt = -2;
  const checked = {};
  const closers = {};
  for (const n of ['div', 'main', 'section']) closers[n] = new RegExp(`\\s*<\\/${n}>`, 'iy');
  for (let m = openRe.exec(text); m; m = openRe.exec(text)) {
    const from = m.index + m[0].length;
    if (gt !== -1 && gt < from) gt = text.indexOf('>', from);
    if (gt === -1) return false; // no `>` left: no opener can complete
    if (idAt !== -1 && idAt < from) {
      MOUNT_ID_RE.lastIndex = from;
      const im = MOUNT_ID_RE.exec(text);
      idAt = im ? im.index : -1;
    }
    if (idAt === -1) return false; // no mount id left
    const name = m[1].toLowerCase();
    if (idAt >= gt || checked[name] === gt) continue;
    checked[name] = gt;
    const closeRe = closers[name];
    closeRe.lastIndex = gt + 1;
    if (closeRe.test(text)) return true;
  }
  return false;
}

/**
 * The `>` that ends a quote-aware attribute run (`(?:[^>"']|"[^"]*"|'[^']*')*` then `>`)
 * starting at `from`, or -1 (an unbalanced quote, or no `>`). Memoised per special character, so
 * N openers cost O(N + length) however many quotes sit between them.
 */
function attrsEndFinder(text) {
  const memo = new Map();
  const special = /[>"']/g;
  let lo = -1;
  let hi = -1; // first special at or after any position in [lo, hi]; Infinity: none
  const nextSpecial = (p) => {
    if (lo !== -1 && p >= lo && p <= hi) return hi;
    special.lastIndex = p;
    const m = special.exec(text);
    lo = p;
    hi = m ? m.index : Infinity;
    return hi;
  };
  return (from) => {
    const path = [];
    let result = -1;
    for (let p = from; ;) {
      const s = nextSpecial(p);
      if (s === Infinity) break;
      if (memo.has(s)) { result = memo.get(s); break; }
      path.push(s);
      if (text[s] === '>') { result = s; break; }
      const close = text.indexOf(text[s], s + 1);
      if (close === -1) break;
      p = close + 1;
    }
    for (const s of path) memo.set(s, result);
    return result;
  };
}

/** Every match of the global `re` in `text` as `{index, end}`, in order (one pass). */
function closerIndex(text, re) {
  const out = [];
  for (let m = re.exec(text); m; m = re.exec(text)) out.push({ index: m.index, end: m.index + m[0].length });
  return out;
}

/** First entry of `closers` (sorted by index) starting at or after `from`, or null (binary search). */
function firstAtOrAfter(closers, from) {
  let lo = 0;
  let hi = closers.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (closers[mid].index < from) lo = mid + 1; else hi = mid;
  }
  return lo < closers.length ? closers[lo] : null;
}

/**
 * `<iframe\b(ATTRS)>[\s\S]*?</iframe\s*>` and, with `selfClosing`, `|<iframe\b(ATTRS)/>`:
 * a span `{start, end, attrsStart, attrsEnd}`. Attribute values may hold a raw `>` (srcdoc
 * often does), so quoted runs are skipped whole; the attribute run is deterministic, so the
 * `>` that ends it is the only candidate and the closer search is cached across openers.
 */
function iframeKind(selfClosing) {
  const openRe = /<iframe\b/gi;
  const st = { text: null, find: null, closers: null };
  return (text, pos) => {
    if (st.text !== text) Object.assign(st, { text, find: attrsEndFinder(text), closers: closerIndex(text, /<\/iframe\s*>/gi) });
    openRe.lastIndex = pos;
    for (let m = openRe.exec(text); m; m = openRe.exec(text)) {
      const from = m.index + m[0].length;
      const g = st.find(from); // not monotone across openers (a quoted run can hide an earlier `>`)
      if (g === -1) continue;
      const close = firstAtOrAfter(st.closers, g + 1);
      if (close) return { start: m.index, end: close.end, attrsStart: from, attrsEnd: g };
      if (selfClosing && g - 1 >= from && text[g - 1] === '/') return { start: m.index, end: g + 1, attrsStart: from, attrsEnd: g - 1 };
    }
    return null;
  };
}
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
  // Sequential passes, each linear (html-extract.js `replaceSpans`).
  let out = replaceSpans(html || '', [commentKind], () => ' ');
  for (const name of ['script', 'style', 'noscript', 'svg']) {
    out = stripElementSpans(out, [name], { closer: 'plain', needsGt: false }, () => ' ');
  }
  return out;
}

function visibleText(html) {
  return decodeEntities(replaceSpans(String(html), [tagKind(0)], () => ' ')).replace(/\s+/g, ' ').trim();
}

function attr(attrs, name) {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(attrs);
  return m ? decodeEntities(m[1] !== undefined ? m[1] : m[2]) : null;
}

/** Every <iframe> in the document, in order, with the raw text span to replace. */
function findIframes(html) {
  const out = [];
  replaceSpans(html, [iframeKind(true)], (raw, span) => {
    const attrs = html.slice(span.attrsStart, span.attrsEnd);
    out.push({ raw, src: attr(attrs, 'src'), srcdoc: attr(attrs, 'srcdoc') });
    return '';
  });
  return out;
}

function bodyOf(html) {
  // `<body\b[^>]*>([\s\S]*)<\/body\s*>`: the first opener, the LAST closer after it.
  const text = String(html);
  const open = firstElement(text, ['body']);
  if (!open) return html;
  const closeRe = /<\/body\s*>/gi;
  let last = null;
  for (let cm = closeRe.exec(text); cm; cm = closeRe.exec(text)) last = cm;
  return last && last.index >= open.end ? text.slice(open.end, last.index) : html;
}

function mainTextOutsideIframes(inert) {
  const noFrames = replaceSpans(inert, [iframeKind(false)], () => ' ');
  const main = firstElement(noFrames, ['main'], { closer: 'ws' });
  return visibleText(main ? noFrames.slice(main.innerStart, main.innerEnd) : bodyOf(noFrames));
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
  if (hasEmptyMount(inert) && hasScript) {
    return shellVerdict('client-rendered-shell', 'the page is an empty JavaScript mount point; its content is rendered by script and was not inspected', base);
  }
  const main = firstElement(inert, ['main'], { closer: 'ws' });
  if (main && hasScript) {
    const t = visibleText(inert.slice(main.innerStart, main.innerEnd));
    if (t.length === 0 || (t.length < LOADING_TEXT_MAX && LOADING_RE.test(t))) {
      return shellVerdict('client-rendered-shell', `the page's main content is a loading screen ("${t.slice(0, 40)}") filled in by JavaScript; the real content was not inspected`, base);
    }
  }
  if (!main && hasScript && iframes.length === 0 && visibleText(bodyOf(inert)).length < 40) {
    return shellVerdict('client-rendered-shell', 'the page has almost no visible text and loads scripts; its content is rendered by JavaScript and was not inspected', base);
  }
  return base;
}

/** The coverage kind of a page that was not read at all: no score or grade can stand for it. */
const UNREACHABLE = 'unreachable';

// A challenge answered 2xx: in a SHORT page, BOTH a challenge title AND a challenge-only marker (an article that quotes one, or
// Cloudflare's script on an ordinary page, is a page). Imperva and SiteGround: a page with no text of its own, only the challenge.
const CHALLENGE_TITLE_RE = /<title[^>]*>\s*(just a moment|attention required|checking your browser|please wait[^<]*|one more step|security check|are you (a )?human\??|verify you are human|access denied|request blocked|you have been blocked)[^<]*<\/title>/i;
const CHALLENGE_MARKER_RE = /cf[-_]chl|challenge-platform\/[^"']*orchestrate|_Incapsula_Resource|Checking your browser before accessing|Pardon Our Interruption/i;
const CHALLENGE_ONLY_RE = /_Incapsula_Resource|\.well-known\/sgcaptcha\//i;
const CHALLENGE_MAX_BYTES = 16 * 1024;

/** Is this 2xx answer a bot-protection challenge, not the page? @param {{status?: number, html?: string, headers?: any}} page */
function isChallengePage(page) {
  const html = String(page.html || '');
  if (!(page.status >= 200 && page.status < 300)) return false;
  const h = page.headers || {};
  if (String((typeof h.get === 'function' ? h.get('cf-mitigated') : h['cf-mitigated']) || '').toLowerCase() === 'challenge') return true;
  if (html.length >= CHALLENGE_MAX_BYTES) return false;
  if (CHALLENGE_TITLE_RE.test(html) && CHALLENGE_MARKER_RE.test(html)) return true;
  if (!CHALLENGE_ONLY_RE.test(html)) return false;
  const inert = stripInert(html);
  return !hasEmptyMount(inert) && /^(?:Request unsuccessful\. Incapsula|$)/i.test(visibleText(bodyOf(inert)).trim());
}

/** Why the fetched page cannot stand for the site, or null when it can. */
function pageProblem(livePage) {
  if (!livePage) return 'the page could not be fetched';
  if (typeof livePage.status === 'number' && (livePage.status >= 400 || isChallengePage(livePage))) {
    return `the page answered HTTP ${livePage.status} (blocked or an error page), so it does not describe the site`;
  }
  return null;
}

/** The coverage of a page that was not read, or null when it was. */
function unreachableCoverage(livePage) {
  const reason = pageProblem(livePage);
  return reason ? { inspected: false, kind: UNREACHABLE, reason, inlinedIframes: 0 } : null;
}

/** The top-level not-checked entry for a page whose content was not read (empty when it was, or when nobody judged it). */
function contentNotChecked(coverage) {
  if (!coverage || coverage.inspected !== false) return [];
  const reason = coverage.kind === UNREACHABLE ? coverage.reason : `page content loaded by JavaScript/iframe was not inspected: ${coverage.reason}`;
  return [{ module: 'page-content', reason }];
}

module.exports = { assessPageContent, bodyOf, DOMINANT_TEXT_MAX, UNREACHABLE, isChallengePage, pageProblem, unreachableCoverage, contentNotChecked };

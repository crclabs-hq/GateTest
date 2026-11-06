'use strict';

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
      return shellVerdict('client-rendered-shell', `the page's main content is a loading screen ("${t.slice(0, 40)}") filled in by JavaScript; the real content was not inspected`, base);
    }
  }
  if (!main && hasScript && iframes.length === 0 && visibleText(bodyOf(inert)).length < 40) {
    return shellVerdict('client-rendered-shell', 'the page has almost no visible text and loads scripts; its content is rendered by JavaScript and was not inspected', base);
  }
  return base;
}

module.exports = { assessPageContent, bodyOf, DOMINANT_TEXT_MAX };

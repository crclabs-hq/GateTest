'use strict';

// One definition of "what is this page's <title>" and "what is this page's
// meta description" — read from raw HTML text (source files, or a fetched
// page body). Both accept attributes in any order, extra attributes in
// between the ones being matched, and whitespace/newlines inside the tag or
// around the captured text. Case-insensitive throughout.
//
// #641 / #653: a bare `/<title>([^<]*)<\/title>/i` (or an order-sensitive
// `<meta name="description" content="...">` pattern) requires an
// attribute-free tag written in exactly one attribute order. Framework-
// rendered pages commonly emit `<title data-sm="...">` or
// `<title lang="en">`, and a meta tag can carry `id`/`data-*` attributes
// between `name` and `content` — none of that changes what the browser (or a
// search engine) treats as the page's title/description, so none of it
// should change what this scanner sees. `src/modules/live-crawler-http-helpers.js`
// (extractTitle, #641/#646) was the first fix for this bug class; this module
// is the one home for it, imported by the crawler, `src/modules/seo.js` and
// (duplicated, see `website/app/lib/html-extract.ts`) the website's quick
// URL scan.

// ---------------------------------------------------------------------------
// Linear markup scans. `<!--[\s\S]*?-->`, `<[^>]+>` and
// `<tag\b[^>]*>[\s\S]*?</tag>` restart from EVERY opener when the closer is
// missing, so a fetched page of N unterminated openers costs O(N^2) (40,000
// `<table` openers: 3.9 s; 1 MB of them: over 90 s). Each scan below finds an
// opener, then its closer with one indexOf / one cached global regex, and a
// kind with no closer left is finished for good (no later opener can have one
// either): the input is read a constant number of times. An opener with no
// closer is NOT a match and stays as text, exactly as the regex left it, and
// terminated input gives the identical result (tests/html-scan-linear-remaining.test.js,
// which holds each replaced regex as its oracle).
//
// These mirror the helpers in src/core/scan-scope.js (PR #10030) but keep the
// exact `[^>]*>` opener (so `<script x="</script>">` is not closed inside its
// own attribute) and capture the inner span; this file has no requires so the
// browser-bundled page-content-assess.js can import it. Fold the two once
// scan-scope.js exports `replaceSpans`.
// ---------------------------------------------------------------------------

/** Replace every leftmost span among `kinds` ((text,pos) => {start,end}|null) with `fn(spanText, span)` (default: delete). */
function replaceSpans(text, kinds, fn) {
  const s = String(text == null ? '' : text);
  const found = kinds.map(() => undefined);
  let pos = 0;
  let copied = 0;
  let out = '';
  for (;;) {
    let best = null;
    for (let k = 0; k < kinds.length; k++) {
      if (found[k] === null) continue;
      if (found[k] === undefined || found[k].start < pos) found[k] = kinds[k](s, pos);
      if (found[k] && (!best || found[k].start < best.start)) best = found[k];
    }
    if (!best) break;
    out += s.slice(copied, best.start) + (fn ? fn(s.slice(best.start, best.end), best) : '');
    copied = pos = best.end;
  }
  return copied === 0 ? s : out + s.slice(copied);
}

/** A literal `open` ... `close` span, no nesting (`<!-- -->`, `{# #}`). */
function delimitedKind(open, close) {
  return (text, pos) => {
    const start = text.indexOf(open, pos);
    if (start === -1) return null;
    const end = text.indexOf(close, start + open.length);
    return end === -1 ? null : { start, end: end + close.length };
  };
}

/** `<!--[\s\S]*?-->` */
const commentKind = delimitedKind('<!--', '-->');

/** `<[^>]*>` (`minInner` 0) or `<[^>]+>` (`minInner` 1): `<>` is a tag only for the first. */
function tagKind(minInner) {
  return (text, pos) => {
    let start = pos;
    for (;;) {
      start = text.indexOf('<', start);
      if (start === -1) return null;
      const end = text.indexOf('>', start + 1);
      if (end === -1) return null;
      if (end - start - 1 >= minInner) return { start, end: end + 1 };
      start += 1;
    }
  };
}

/**
 * `<(a|b)\b[^>]*>` (no `closer`), `<(a|b)\b[^>]*>[\s\S]*?</\1>` (`closer: 'plain'`) or
 * `...</\1\s*>` (`closer: 'ws'`), case-insensitive, lazily to the first closer. With
 * `needsGt: false` the opener is just `<(a|b)\b` (`<script\b[\s\S]*?</script>`).
 * The span also carries `innerStart`/`innerEnd`/`name` (lower case).
 */
function elementKind(names, { closer, needsGt = true } = {}) {
  const openRe = new RegExp(`<(${names.join('|')})\\b`, 'gi');
  const closeRes = {};
  const cached = {};
  const dead = {};
  let gtAt = -2;
  for (const n of names) closeRes[n] = new RegExp(`<\\/${n}${closer === 'ws' ? '\\s*' : ''}>`, 'gi');
  const gtFrom = (text, from) => {
    if (gtAt === -1 || gtAt >= from) return gtAt;
    gtAt = text.indexOf('>', from);
    return gtAt;
  };
  return (text, pos) => {
    openRe.lastIndex = pos;
    for (let m = openRe.exec(text); m; m = openRe.exec(text)) {
      const name = m[1].toLowerCase();
      let from = m.index + m[0].length;
      if (needsGt || !closer) {
        const gt = gtFrom(text, from);
        if (gt === -1) return null; // no `>` left: no opener can complete
        from = gt + 1;
      }
      if (!closer) return { start: m.index, end: from, innerStart: from, innerEnd: from, name };
      if (dead[name]) continue;
      let c = cached[name];
      if (!c || c.index < from) {
        closeRes[name].lastIndex = from;
        const cm = closeRes[name].exec(text);
        if (!cm) { dead[name] = true; continue; }
        c = cached[name] = { index: cm.index, end: cm.index + cm[0].length };
      }
      return { start: m.index, end: c.end, innerStart: from, innerEnd: c.index, name };
    }
    return null;
  };
}

/** An opener RegExp / closer RegExp pair, e.g. `{% comment %}` ... `{% endcomment %}`; both are global. */
function patternPairKind(openRe, closeRe) {
  let cached = null;
  let dead = false;
  return (text, pos) => {
    if (dead) return null;
    openRe.lastIndex = pos;
    const m = openRe.exec(text);
    if (!m) return null;
    const from = m.index + m[0].length;
    if (!cached || cached.index < from) {
      closeRe.lastIndex = from;
      const cm = closeRe.exec(text);
      if (!cm) { dead = true; return null; }
      cached = { index: cm.index, end: cm.index + cm[0].length };
    }
    return { start: m.index, end: cached.end, innerStart: from, innerEnd: cached.index };
  };
}

/** First match of an `elementKind` in `text`, or null. */
function firstElement(text, names, options) {
  return elementKind(names, options)(String(text), 0);
}

/** Strip every `<name ...>...</name>` (see `elementKind`), replacing each with `fill(span)` (default removed). */
function stripElementSpans(text, names, options, fill) {
  return replaceSpans(text, [elementKind(names, options)], fill);
}

// A <title> nested inside an inline <svg> (e.g. `<svg><title>Icon</title></svg>`,
// used for SVG accessibility text) is never the document's own title — strip
// svg regions before matching so one is never mistaken for the other.
function stripSvgRegions(html) {
  return stripElementSpans(html, ['svg'], { closer: 'plain' });
}

// `[^>]*` (not `.*`) so attributes are matched without needing a `dotAll`
// flag, and `[\s\S]*?` (not `[^<]*`) so the captured text can itself span
// multiple lines without breaking on an embedded newline-adjacent `<`.
// Returns the RAW (untrimmed) text of the first non-svg <title> tag, or
// `undefined` if no such tag exists at all. Separate from `extractTitle()`
// so a caller that must distinguish "no <title> tag" from "a <title> tag
// that is empty/whitespace-only" (two different findings in `seo.js`) can.
function matchTitleTag(html) {
  const t = stripSvgRegions(html);
  const m = firstElement(t, ['title'], { closer: 'plain' });
  return m ? t.slice(m.innerStart, m.innerEnd) : undefined;
}

// Returns the trimmed title text, or `null` if there is no non-empty
// <title> — either no tag at all, or a tag whose content is blank. This is
// the crawler's original contract (`live-crawler-http-helpers.js`, #641):
// both cases are reported as "missing" and callers that don't need the
// finer distinction can treat `null` as one thing.
function extractTitle(html) {
  const raw = matchTitleTag(html);
  const text = raw === undefined ? '' : raw.trim();
  return text.length > 0 ? text : null;
}

// Matches a <meta name="description" content="..."> tag regardless of
// attribute order (`content` before `name`) or any other attribute sitting
// between the two (`<meta name="description" lang="en" content="...">`).
// Scoped to one <meta ...> tag at a time so a `name=` on one tag can never
// pair with a `content=` on another. Returns the RAW (untrimmed) content
// value, or `undefined` if no matching tag exists.
function matchMetaDescriptionTag(html) {
  const text = String(html);
  const nextMeta = elementKind(['meta']);
  for (let m = nextMeta(text, 0); m; m = nextMeta(text, m.end)) {
    const tag = text.slice(m.start, m.end);
    const nameMatch = tag.match(/\bname\s*=\s*["']\s*description\s*["']/i);
    if (!nameMatch) continue;
    const contentMatch = tag.match(/\bcontent\s*=\s*["']([\s\S]*?)["']/i);
    if (!contentMatch) continue;
    return contentMatch[1];
  }
  return undefined;
}

// Returns the trimmed meta description text, or `null` if no
// `<meta name="description" content="...">` tag is present. A tag present
// with an empty `content=""` returns `''` (not `null`) — present-but-empty
// is a different finding from missing, same distinction as `matchTitleTag`.
function extractMetaDescription(html) {
  const raw = matchMetaDescriptionTag(html);
  return raw === undefined ? null : raw.trim();
}

// What a visitor can READ on the page: script/style/template/noscript bodies,
// comments and inline SVG removed, tags dropped, whitespace collapsed. A
// framework's serialized payload (Next.js embeds its not-found component's
// "This page could not be found" in a <script> on every page) is not text
// anyone sees, and judging it as page content reported 52 healthy pages on
// gatetest.io as 404s (2026-10-03).
function stripInvisibleRegions(html) {
  const kinds = [commentKind, elementKind(['script', 'style', 'template', 'noscript'], { closer: 'plain' })];
  return replaceSpans(html, kinds, () => ' ');
}

function extractVisibleText(html) {
  return replaceSpans(stripSvgRegions(stripInvisibleRegions(String(html || ''))), [tagKind(1)], () => ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The visible text of the page's <h1> and <h2> headings, in order. */
function extractTopHeadings(html) {
  const out = [];
  const body = stripInvisibleRegions(String(html || ''));
  const nextHeading = elementKind(['h1', 'h2'], { closer: 'plain' });
  for (let m = nextHeading(body, 0); m; m = nextHeading(body, m.end)) {
    const text = extractVisibleText(body.slice(m.innerStart, m.innerEnd));
    if (text) out.push(text);
  }
  return out;
}

module.exports = {
  replaceSpans,
  delimitedKind,
  commentKind,
  tagKind,
  elementKind,
  patternPairKind,
  firstElement,
  stripElementSpans,
  extractVisibleText,
  extractTopHeadings,
  extractTitle,
  extractMetaDescription,
  matchTitleTag,
  matchMetaDescriptionTag,
};

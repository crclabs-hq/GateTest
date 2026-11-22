'use strict';
/**
 * Pure scanners behind the noSlop module, UI half (rules 4 to 9); the code half
 * is no-slop-code.js and the walk is no-slop.js. Each scanner takes a file's raw
 * and masked text and returns `[{ rule, offset, severity, message, fix }]`.
 * The mask is `jsxMask` for .jsx / .tsx and `htmlMask` for .html / .vue /
 * .svelte. A "text node" is the run between a tag's closing `>` and the next
 * `<`, outside braces; that `>` must be code in the mask, so a tag inside a
 * string, template or comment, and an attribute value, is never a text node.
 */
const { matchClose } = require('./forensic-stub-scan');
const { maskSource } = require('../core/source-strip');
const { scanMultipleH1 } = require('./no-slop-h1');
const { arbitraryClasses } = require('./no-slop-tailwind');
const { replaceSpans, commentKind, elementKind } = require('../core/html-extract');

const blank = (s) => s.replace(/[^\n\r]/g, ' ');
// Markup mask: HTML comments and script / style bodies become spaces.
function htmlMask(content) {
  const noComments = replaceSpans(content, [commentKind], blank);
  const body = (all, span) => noComments.slice(span.start, span.innerStart)
    + blank(noComments.slice(span.innerStart, span.innerEnd)) + noComments.slice(span.innerEnd, span.end);
  return replaceSpans(noComments, [elementKind(['script', 'style'], { closer: 'plain' })], body);
}

/**
 * maskSource for .jsx / .tsx with JSX tag closers protected: the stripper reads
 * `/` after `<` or `}` as a regex literal, so `</li>)}</ul>` blanked everything
 * between the slashes (found 2026-11-04). `</x>` and `/>` are swapped for
 * same-width stand-ins before masking and back after.
 */
function jsxMask(content, rel) {
  const guarded = content.replace(/<\/(?=[A-Za-z>])|\/>/g, (m) => (m === '/>' ? '_>' : '<_'));
  return maskSource(guarded, rel).replace(/<_(?=[A-Za-z>])|_>/g, (m) => (m === '_>' ? '/>' : '</'));
}

// ── text nodes ───────────────────────────────────────────────────────
// The tag whose `>` is at `gt`: `{ name, closing, attrs }`, or null when it is not a tag.
function tagBefore(raw, masked, gt) {
  if (masked[gt] !== '>' || raw[gt - 1] === '=' || raw[gt - 1] === '-') return null;
  if (masked[gt - 1] === '<') return { name: '', closing: false, attrs: '' };
  let depth = 0;
  for (let i = gt - 1; i >= 0 && gt - i < 4000; i -= 1) {
    const c = masked[i];
    if (c === '}') depth += 1;
    else if (c === '{') { if (depth === 0) return null; depth -= 1; }
    else if (depth === 0 && (c === ';' || c === '>')) return null;
    else if (depth === 0 && c === '<') {
      const m = /^<(\/?)([A-Za-z][\w.:-]*)/.exec(masked.slice(i, i + 80));
      if (!m) return null;
      return { name: m[2], closing: m[1] === '/' || raw[gt - 1] === '/', attrs: raw.slice(i, gt) };
    }
  }
  return null;
}

const TEXT_RE = />([^<>{}]+)(?=<)/g;

function textNodes(raw, masked) {
  const nodes = [];
  TEXT_RE.lastIndex = 0;
  for (let m = TEXT_RE.exec(raw); m; m = TEXT_RE.exec(raw)) {
    const tag = tagBefore(raw, masked, m.index);
    if (tag && m[1].trim()) nodes.push({ text: m[1], offset: m.index + 1, tag });
  }
  return nodes;
}

// ── rule 6: emoji-icon ──
const ICON_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'button', 'a', 'li', 'span', 'div', 'p', 'label', 'td', 'th']);
const ANY_EMOJI_RE = /\p{Extended_Pictographic}/u;
// Extended_Pictographic also holds (c), (R), (TM) and text symbols: a character
// is an emoji only when it is emoji-presentation or followed by U+FE0F.
function isEmojiAt(s, i) {
  const ch = String.fromCodePoint(s.codePointAt(i));
  return ANY_EMOJI_RE.test(ch) && (/\p{Emoji_Presentation}/u.test(ch) || s[i + ch.length] === '️');
}

function hasEmoji(s) {
  for (let i = 0; i < s.length; i += String.fromCodePoint(s.codePointAt(i)).length) {
    if (isEmojiAt(s, i)) return true;
  }
  return false;
}

// The text is nothing but emoji (with joiners, selectors, skin tones, spaces).
function onlyEmoji(s) {
  const rest = s.replace(/[\s\u200D\uFE0F]|\p{Emoji_Modifier}/gu, '');
  return rest.length > 0 && /^\p{Extended_Pictographic}+$/u.test(rest) && hasEmoji(s);
}

function isDeliberateEmoji(tag) {
  return !tag.closing && /\brole\s*=\s*["'{`]*img\b/.test(tag.attrs) && /\baria-label\b/.test(tag.attrs);
}

function scanEmojiIcon(nodes) {
  const hits = [];
  for (const { text, offset, tag } of nodes) {
    if (!ANY_EMOJI_RE.test(text) || isDeliberateEmoji(tag)) continue;
    const lead = text.length - text.trimStart().length;
    const trimmed = text.trim();
    const inIcon = !tag.closing && ICON_TAGS.has(tag.name) && isEmojiAt(trimmed, 0);
    if (!inIcon && !onlyEmoji(trimmed)) continue;
    const shown = [...trimmed][0];
    hits.push({
      rule: 'emoji-icon',
      offset: offset + lead,
      severity: 'warning',
      message: `Emoji "${shown}" used as an icon${tag.name ? ` in <${tag.name}>` : ''}`,
      fix: 'Use an icon component from the design system, or mark a deliberate emoji role="img" with an aria-label.',
    });
  }
  return hits;
}

const FILLER_RE = /\b(?:unlock\s+the\s+power\s+of|revolutioni[sz]e\s+your|supercharge\s+your|takes?\s+[^\n]{0,30}?\bto\s+the\s+next\s+level|unleash\s+(?:the|your)|game[-\s]chang(?:er|ing)|seamlessly\s+integrate|elevate\s+your|empower\s+your)\b/i;

function scanFillerCopy(nodes) {
  const hits = [];
  for (const { text, offset } of nodes) {
    const m = FILLER_RE.exec(text);
    if (!m) continue;
    hits.push({
      rule: 'filler-copy',
      offset: offset + m.index,
      severity: 'warning',
      message: `Filler marketing phrase "${m[0].replace(/\s+/g, ' ')}" in page copy`,
      fix: 'Say what the product concretely does, with a number or a named capability.',
    });
  }
  return hits;
}

const CLASS_ATTR_RE = /(?<![\w$-])(?:className|class)\s*=\s*/g;
const LITERAL_RE = /(["'`])((?:\\.|(?!\1)[^\\])*)\1/g;

// The string pieces of one class attribute: `[{ text, offset }]`.
function classPieces(raw, masked, valueStart) {
  const c = masked[valueStart];
  if (c === '"' || c === "'") {
    const end = raw.indexOf(c, valueStart + 1);
    return end < 0 ? [] : [{ text: raw.slice(valueStart + 1, end), offset: valueStart + 1 }];
  }
  if (c !== '{') return [];
  const close = matchClose(masked, valueStart);
  if (close < 0) return [];
  const inner = raw.slice(valueStart + 1, close);
  return [...inner.matchAll(LITERAL_RE)].map((m) => ({ text: m[2], offset: valueStart + 2 + m.index }));
}

const PURPLE = /(?<![\w-])from-(purple|violet|indigo|fuchsia)-\d+/;
const BLUE = /(?<![\w-])to-(blue|cyan|sky|indigo)-\d+/;
const FROM_BLUE = /(?<![\w-])from-(blue|cyan|sky)-\d+/;
const TO_PURPLE = /(?<![\w-])to-(purple|violet|indigo|fuchsia)-\d+/;
const BLUR = /(?<![\w-])backdrop-blur(?:-\w+)?(?![\w-])/;
const TRANSLUCENT_BG = /(?<![\w-])bg-[\w-]+\/\d+(?![\w-])/;

// Why this class string reads as a generated-UI default, or null.
function slopStyle(text) {
  const from = PURPLE.exec(text);
  const to = BLUE.exec(text);
  if (from && to && from[1] !== to[1]) return 'purple-to-blue gradient';
  if (FROM_BLUE.test(text) && TO_PURPLE.test(text)) return 'blue-to-purple gradient';
  if (BLUR.test(text) && TRANSLUCENT_BG.test(text)) return 'glassmorphism (backdrop-blur over a translucent background)';
  return null;
}

function scanClassStrings(raw, masked, { tailwind, tokens }) {
  const hits = [];
  CLASS_ATTR_RE.lastIndex = 0;
  for (let m = CLASS_ATTR_RE.exec(masked); m; m = CLASS_ATTR_RE.exec(masked)) {
    const pieces = classPieces(raw, masked, m.index + m[0].length);
    if (pieces.length === 0) continue;
    const style = slopStyle(pieces.map((p) => p.text).join(' '));
    if (style) {
      hits.push({
        rule: 'slop-gradient',
        offset: m.index,
        severity: 'warning',
        message: `Generated-UI default: ${style}`,
        fix: 'Take the colour from the design tokens; a gradient between two shades of one hue reads as deliberate.',
      });
    }
    if (!tailwind) continue;
    for (const p of pieces) {
      for (const a of arbitraryClasses(p, tokens)) {
        hits.push({
          rule: 'arbitrary-value',
          offset: a.offset,
          severity: 'warning',
          message: a.use
            ? `Tailwind arbitrary value "${a.cls}" is on the spacing/colour scale: use ${a.use}`
            : `Tailwind arbitrary value "${a.cls}" is off the spacing/colour scale: use the nearest step or add a token`,
          fix: a.use ? `Replace ${a.cls} with ${a.use}.` : 'Use the nearest scale step (p-4, text-slate-600) or add a token to the Tailwind theme.',
        });
      }
    }
  }
  return hits;
}

// ── rule 9: missing-state ────────────────────────────────────────────
const HOOK_RE = /\buse[A-Z]\w*\s*[<(]/;
const JSX_RE = /<\/[A-Za-z][\w.]*\s*>|\/>/;
const LOAD_CALL_RE = /\buse(?:SWR|Query|InfiniteQuery)\s*\(|\baxios\s*\.\s*(?:get|request)\b/;
const FETCH_CALL_RE = /\bfetch\s*\(/g;
// fetch(input, init) is a wrapper forwarding its caller's request, not a load.
const FORWARDED_FETCH_RE = /^\(\s*[A-Za-z_$][\w$]*\s*,\s*[A-Za-z_$][\w$]*\s*\)$/;
const MUTATING_METHOD_RE = /\bmethod\s*:\s*["'`](?!GET["'`])/i;
// Lifecycle words count: phase / connecting / retry / running / busy / in_progress / reading / fetching are loading; a `fail(` call is error; unavailable / fallback / cannot_tell / degraded are error.
const LOADING_RE = /loading|reading|fetching|pending|isFetching|skeleton|spinner|suspense|phase|connecting|reconnecting|retry|running|busy|in[_-]?progress/i;
const ERROR_RE = /error|isError|failed|\bfail\s*\(|reject|unavailable|fallback|cannot[_-]?tell|degraded/i;

/** Offset of the first `fetch(` that reads (a write is not a load), or -1. */
function firstReadingFetch(masked, raw) {
  FETCH_CALL_RE.lastIndex = 0;
  for (let m = FETCH_CALL_RE.exec(masked); m; m = FETCH_CALL_RE.exec(masked)) {
    const open = m.index + m[0].length - 1;
    const close = matchClose(masked, open);
    const args = raw.slice(open, close < 0 ? open + 400 : close + 1);
    if (!FORWARDED_FETCH_RE.test(args) && !MUTATING_METHOD_RE.test(args)) return m.index;
  }
  return -1;
}

function firstLoadOffset(masked, raw) {
  const direct = masked.search(LOAD_CALL_RE);
  if (direct >= 0) return direct;
  const reading = firstReadingFetch(masked, raw);
  if (reading >= 0) return reading;
  const effect = masked.search(/\buseEffect\s*\(/);
  const then = effect < 0 ? -1 : masked.slice(effect).search(/\.then\s*\(/);
  return then < 0 ? -1 : effect + then;
}

/** The text a state can be named in: code, JSX text and string literals (a `"loading"` phase), never comments. */
function stateText(raw, masked) {
  const strings = [...raw.matchAll(LITERAL_RE)].filter((m) => masked[m.index] === m[1]).map((m) => m[2]);
  return `${masked}\n${strings.join('\n')}`;
}

/** A client component that loads data but never handles loading and / or error. */
function scanMissingState(raw, masked, routeStates) {
  if (routeStates || !HOOK_RE.test(masked) || !JSX_RE.test(masked)) return [];
  const offset = firstLoadOffset(masked, raw);
  if (offset < 0) return [];
  const text = stateText(raw, masked);
  const missing = [];
  if (!LOADING_RE.test(text)) missing.push('loading');
  if (!ERROR_RE.test(text)) missing.push('error');
  if (missing.length === 0) return [];
  return [{
    rule: 'missing-state',
    offset,
    severity: 'warning',
    message: `Client component fetches data but never handles its ${missing.join(' and ')} state (this rule reads one file at a time: state handled by a hook in another file is not seen)`,
    fix: 'Name the state where it is rendered: a loading and an error branch in this file, or loading.tsx and error.tsx for the route.',
  }];
}

const TEXT_SCAN_RE = /\p{Extended_Pictographic}|unlock|revolution|supercharge|next\s+level|unleash|game[-\s]chang|seamless|elevate|empower/iu;
const needsTextScan = (content) => TEXT_SCAN_RE.test(content); // prefilter for text nodes
module.exports = {
  needsTextScan,
  htmlMask,
  jsxMask,
  textNodes,
  scanEmojiIcon,
  scanFillerCopy,
  scanMultipleH1,
  scanClassStrings,
  scanMissingState,
  slopStyle,
};

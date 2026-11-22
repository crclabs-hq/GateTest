'use strict';
/**
 * noSlop:banned-line, the WORD half: is a marker word on an added line a stub,
 * or the subject of the code? (Split from no-slop-diff.js, which owns the gate.)
 *
 * The default is FIRE. A word is quiet only when the line itself carries
 * positive evidence that it is a term; the evidence is never the path or the
 * file name. Every exemption below has a firing twin in
 * tests/no-slop-banned-word-term.test.js.
 *
 *   markers TODO / FIXME / HACK / XXX (code files; markup files fire as before)
 *     regex literal ................. quiet (a rule definition)
 *     a delimited list of 3+ DISTINCT markers with only delimiters between
 *       them (`A/B/C/D`, `A, B, C and D`, `A|B|C`), in a comment or a string
 *                                     quiet (a marker screen, a rule sentence)
 *     a string that is a word list ... quiet: 4+ lowercase tokens, no sentence
 *                                     punctuation, holding 2+ distinct marker words
 *     one marker as a string element . quiet when the marker is the whole string
 *                                     and sits in a run of 2+ other single-word
 *                                     strings that an array bracket opens on this
 *                                     line or that fills the line (a continued
 *                                     list). A call argument is never a list.
 *     a mask ........................ quiet: the triple-x word joined by - # * or an
 *                                     ellipsis to its mask (`sk-xxx...`, `xxx-xxxx`)
 *     a regex source string ......... quiet (a string written /marker/)
 *     everything else ............... FIRES: any comment, any string, code
 *   the stand-in word (the one the rule is named for)
 *     regex literal ................. quiet
 *     code: an identifier, prop, property, attribute, a compared or enum value
 *                                     quiet; JSX / HTML text fires
 *     string ........................ fires when it is a label (the word begins
 *                                     or ends it), stand-in copy (the word beside
 *                                     text, copy, content, data, image, title,
 *                                     description, name, value), a stand-in asset
 *                                     (`/placeholder.png`, via.placeholder.com),
 *                                     a whole value that is returned, assigned or
 *                                     defaulted, or the value of a content key
 *                                     (alt, title, label, text, children...).
 *                                     Quiet: prose that mentions the word, the
 *                                     value of a key named for the word, a compared
 *                                     or enum value (`=== "..."`, `kind: "..."`)
 *     comment ....................... fires on stand-in evidence: the word opens
 *                                     the comment or is the whole comment; it sits
 *                                     beside copy / data / text / content / value /
 *                                     image / handler / page / screen / response /
 *                                     stats / implementation / code / logic; it
 *                                     follows using, use(s), return(s), for, as a;
 *                                     mock, fake, dummy, sample, stand-in or
 *                                     temporary is in the comment; the word alone in parentheses;
 *                                     "this is" + the word; replace this
 *                                     word; a quoted whole value.
 *                                     Quiet: a comment that only describes
 *                                     placeholders ("the placeholder is shown
 *                                     until load")
 *
 * Every judgement reads a bounded window around the match and the line's
 * string / comment map is built once per line, so the pass is linear in the
 * line (a minified megabyte is not walked once per match).
 */

// Regex literals, not built strings: this file must pass its own gate.
const MARK = '(?:TODO|FIXME|XXX|HACK)';
const MARKER_WORD_RE = new RegExp(`(?<![\\w$])${MARK}(?![\\w$])`, 'gi');
const MARKER_RUN_RE = new RegExp(`(?<![\\w$])${MARK}(?![\\w$])(?:\\s*(?:,\\s*(?:(?:and|or)\\s+)?|[/|&]|\\s(?:and|or)\\s)\\s*${MARK}(?![\\w$]))+`, 'gi');
const COMMENT_OPEN_RE = /(?:\/\/+|\/\*+|<!--|^\s*\*+|(?:^|\s)#)\s*(?:\([^)]*\))?\s*$/;
const PLACEHOLDER_RE = /(?<![\w$.:-])placeholder(?![\w$=:/(-])/gi;
const ASSET_RE = /(?<![\w$])placeholder\.(?:png|jpe?g|svg|gif|webp|avif|ico)\b|\bvia\.placeholder\.com|\bplacehold(?:er)?\.(?:co|it|com)\b/i;
const WORD = ['place', 'holder'].join('');
const COPY = '(?:copy|text|content|data|image|title|description|name|values?|here)';
const STAND_IN_STRING_RE = new RegExp(`${WORD}\\s+${COPY}\\b|\\b(?:${COPY.slice(3, -1)})\\s+${WORD}\\b`, 'i');
const WINDOW = 160;
const MARKER_NAMES = new Set(['todo', 'fixme', 'xxx', 'hack', 'tbd']);
const CONTENT_KEYS = new Set(['alt', 'title', 'label', 'aria-label', 'text', 'children', 'content', 'name', 'description', 'body', 'heading', 'caption', 'message', 'subtitle', 'summary']);

// A comment that says the code is, or uses, a stand-in. Anything else is prose about the word.
const STUB_COMMENT_RES = [
  /\b(?:this|that|it|these|here)\s+(?:is|are|will\s+be|should\s+be|stays?)\s+(?:(?:just|only|a|an|temporary|temp)\s+)*placeholder/i,
  /\b(?:temporary|temp|dummy|fake|stub|interim|mock|sample|stand-in|standin)\b[^.]{0,40}\bplaceholder|\bplaceholder\b[^.]{0,40}\b(?:mock|fake|dummy|sample|stand-in|temporary)\b/i,
  new RegExp(`\\bplaceholder\\s+(?:${COPY.slice(3, -1)}|handler|page|screen|response|stats|implementation|impl\\w*|code|logic|for\\s+(?:now|later|the\\s+real|real|a\\s+real|future)|until|only)\\b`, 'i'),
  /\b(?:using|use|uses|return|returns|returning|for|as\s+an?)\s+(?:an?\s+|the\s+)?placeholder\b/i,
  /\(placeholder\)/i,
  /\b(?:replace|swap\s+out|fill\s+in)\b[^.]{0,24}\bplaceholder/i,
  /\bplaceholder\b[^.]{0,20}\b(?:replace|swap)\b/i,
  /\b(?:copy|text|content|data|values?|image|handler|page|screen|response|stats)\s+placeholder\b/i,
  /placeholder\b[^.]{0,24}\bto\s+be\s+(?:replaced|filled|done|swapped)/i,
  /(?<![\w$])(["'`])placeholder\1/i,
  /^\s*(?:an?\s+|the\s+)?placeholder[\s.!:]*(?:\*\/|-->)?\s*$/i,
];

const STRING_VALUE_CONTEXT_RE = /(?:\breturn|=>|\|\||\?\?|(?<=\s)=(?![=>]))\s*$/;
const isQuote = (c) => c === '"' || c === "'" || c === '`';
const isWord = (c) => {
  if (c === undefined) return false;
  const k = c.charCodeAt(0);
  return (k >= 48 && k <= 57) || (k >= 65 && k <= 90) || (k >= 97 && k <= 122) || k === 95 || k === 45;
};

/** Text of the line before the match, when only a comment opener (and a `(tag)`) precedes it. */
const leadsComment = (raw, index) => COMMENT_OPEN_RE.test(raw.slice(Math.max(0, index - WINDOW), index));

/**
 * `literalKindAt` (src/core/source-strip.js) answered per match walks the line
 * prefix each time: quadratic on a minified line. This builds the same answer
 * from per-column prefix counts, once per line, on first use.
 */
function makeKindAt(rawLines, maskedLines, i) {
  const raw = rawLines[i] || '';
  const masked = maskedLines[i] || '';
  let built = null;
  let prev;
  const build = () => {
    const n = masked.length;
    const q = [new Int32Array(n + 1), new Int32Array(n + 1), new Int32Array(n + 1)];
    const lastNs = new Uint16Array(n + 1);
    let firstNs = n;
    for (let j = 0; j < n; j += 1) {
      const c = masked[j];
      for (let k = 0; k < 3; k += 1) q[k][j + 1] = q[k][j] + (c === '"\'`'[k] ? 1 : 0);
      lastNs[j + 1] = /\s/.test(c) ? lastNs[j] : c.charCodeAt(0);
      if (firstNs === n && !/\s/.test(c)) firstNs = j;
    }
    return { q, lastNs, firstNs };
  };
  const decide = (odd, last) => (odd ? 'string' : last === 47 ? 'regex' : 'comment');
  const previous = () => {
    if (prev !== undefined) return prev;
    prev = 'comment';
    for (let k = i - 1; k >= 0; k -= 1) {
      const line = maskedLines[k] || '';
      if (!line.trim()) continue;
      const odd = ['"', "'", '`'].some((ch) => line.split(ch).length % 2 === 0);
      prev = decide(odd, line.trimEnd().charCodeAt(line.trimEnd().length - 1));
      break;
    }
    return prev;
  };
  return (col) => {
    if (col < 0 || col >= raw.length || masked[col] === raw[col]) return 'code';
    built = built || build();
    if (built.firstNs >= col) return previous();
    return decide(built.q.some((a) => a[col] % 2 === 1), built.lastNs[col]);
  };
}

/** The string literal's boundaries around the match: { opens, closes, whole, before }. */
function stringEdges(raw, m) {
  const end = m.index + m[0].length;
  const head = raw.slice(Math.max(0, m.index - WINDOW), m.index).replace(/[<[(]\s*$/, '');
  const tail = raw.slice(end, end + WINDOW).replace(/^\s*[>\])]/, '');
  const opens = isQuote(head[head.length - 1] || '');
  const closes = isQuote(tail.replace(/^[\s.!:…]+/, '')[0] || '');
  return { opens, closes, whole: opens && closes, before: opens ? head.slice(0, -1) : '' };
}

/** Is the match inside a delimited run of 3+ distinct markers (and nothing else between them)? */
function inMarkerRun(raw, m) {
  const from = Math.max(0, m.index - WINDOW);
  const text = raw.slice(from, m.index + m[0].length + WINDOW);
  const at = m.index - from;
  for (const run of text.matchAll(MARKER_RUN_RE)) {
    if (run.index > at) break;
    if (at >= run.index + run[0].length) continue;
    const words = new Set((run[0].match(MARKER_WORD_RE) || []).map((w) => w.toLowerCase()));
    if (words.size >= 3) return true;
  }
  return false;
}

/** The text of the string literal that holds the match, or null when it is not closed within the bound. */
function stringContent(raw, m) {
  const from = Math.max(0, m.index - 600);
  const head = raw.slice(from, m.index);
  const q = Math.max(head.lastIndexOf('"'), head.lastIndexOf("'"), head.lastIndexOf('`'));
  if (q < 0) return null;
  const rest = raw.slice(m.index, m.index + 600);
  const end = rest.indexOf(head[q]);
  return end < 0 ? null : head.slice(q + 1) + rest.slice(0, end);
}

/** A string whose whole content is a list of lowercase words that holds 2+ distinct marker words. */
function isWordList(raw, m) {
  const content = stringContent(raw, m);
  if (content === null || /[.!?;:A-Z]/.test(content)) return false;
  const tokens = content.split(/[\s,]+/).filter(Boolean);
  if (tokens.length < 4 || !tokens.every((t) => /^[a-z0-9_'-]+$/.test(t))) return false;
  return new Set(tokens.filter((t) => MARKER_NAMES.has(t))).size >= 2;
}

/** Strings, scanned outward from the match, that are single words; { count, pre/after }. */
function wordStringsLeft(head) {
  let pos = head.length;
  let count = 0;
  for (;;) { // the run is walked to its start: what opens it decides the list
    let p = pos;
    while (p > 0 && /\s/.test(head[p - 1])) p -= 1;
    if (head[p - 1] !== ',') break;
    p -= 1;
    while (p > 0 && /\s/.test(head[p - 1])) p -= 1;
    const close = head[p - 1];
    if (!(close === '"' || close === "'")) break;
    let s = p - 2;
    while (s >= 0 && isWord(head[s])) s -= 1;
    if (head[s] !== close) break;
    count += 1;
    pos = s;
  }
  return { count, rest: head.slice(0, pos) };
}

function wordStringsRight(tail) {
  let pos = 0;
  let count = 0;
  while (count < 2) {
    let p = pos;
    while (/\s/.test(tail[p] || '')) p += 1;
    if (tail[p] !== ',') break;
    p += 1;
    while (/\s/.test(tail[p] || '')) p += 1;
    const open = tail[p];
    if (!(open === '"' || open === "'")) break;
    let s = p + 1;
    while (isWord(tail[s])) s += 1;
    if (tail[s] !== open) break;
    count += 1;
    pos = s + 1;
  }
  return count;
}

/** The whole string is one marker, one of 3+ single-word strings in an array literal or a continued list. */
function isListElement(raw, m, e) {
  if (!e.whole) return false;
  const head = raw.slice(Math.max(0, m.index - WINDOW), m.index - 1);
  const tail = raw.slice(m.index + m[0].length + 1, m.index + m[0].length + 1 + WINDOW);
  const left = wordStringsLeft(head);
  const others = left.count + wordStringsRight(tail);
  if (others < 2) return false;
  const rest = left.rest.trimEnd();
  const opensArray = rest.endsWith('[') && !/[\w$)\]]\s*\[$/.test(rest);
  const fillsLine = rest === '' && m.index - 1 < WINDOW;
  return opensArray || fillsLine;
}

/** The triple-x marker joined to a mask: a dash, a hash, a star or an ellipsis touches it. */
function isMask(raw, m) {
  if (!/^x{3}$/i.test(m[0])) return false;
  return /[-#*…]/.test(raw[m.index - 1] || '') || /[-#*…]/.test(raw[m.index + 3] || '')
    || raw.startsWith('...', m.index + 3) || raw.slice(Math.max(0, m.index - 3), m.index) === '...';
}

/** A string that is regex source: the marker between two slashes inside the quotes. */
function isRegexSource(raw, m) {
  const head = raw.slice(Math.max(0, m.index - WINDOW), m.index);
  const tail = raw.slice(m.index + m[0].length, m.index + m[0].length + WINDOW);
  return /["'`]\/[^"'`]*$/.test(head) && /^[^"'`]*\/[a-z]*["'`]/.test(tail);
}

/**
 * Is this marker match (a MARKER_WORD_RE match) an unfinished-work marker?
 * `kind` is 'code' | 'comment' | 'string' | 'regex' from the line's kind map.
 * Sanctioned forms and kebab-case parts are the caller's.
 */
function markerIsStub(raw, m, kind) {
  if (kind === 'regex') return false;
  if (kind !== 'comment' && kind !== 'string') return true;
  if (inMarkerRun(raw, m)) return false;
  if (kind === 'comment') return true;
  if (isMask(raw, m) || isRegexSource(raw, m)) return false;
  const e = stringEdges(raw, m);
  return !(isListElement(raw, m, e) || (!e.whole && isWordList(raw, m)));
}

/** The comment text around a stand-in word: from the comment opener on this line to the window end. */
const OPEN_RE = /(?:\/\/+|\/\*+|<!--|^\s*\*+|(?:^|\s)#)/;
function commentText(raw, index, open) {
  const from = Math.max(open.at >= 0 && open.at < index ? open.at + open.len : 0, index - WINDOW);
  return raw.slice(from, index + WINDOW);
}

function placeholderInComment(raw, m, open) {
  if (leadsComment(raw, m.index)) return true;
  return STUB_COMMENT_RES.some((re) => re.test(commentText(raw, m.index, open)));
}

/** The key an attribute or property value sits under: `alt="x"`, `{ title: "x" }`. */
function keyBefore(before) {
  const k = /([\w-]+)\s*[:=]\s*$/.exec(before.slice(-60));
  return k ? k[1].toLowerCase() : '';
}

function placeholderInString(raw, m) {
  const e = stringEdges(raw, m);
  const around = raw.slice(Math.max(0, m.index - WINDOW), m.index + m[0].length + WINDOW);
  if (ASSET_RE.test(raw.slice(Math.max(0, m.index - 12), m.index + m[0].length + 8))) return true;
  if (e.whole) {
    const key = keyBefore(e.before);
    if (key === 'placeholder') return false;
    return STRING_VALUE_CONTEXT_RE.test(e.before) || CONTENT_KEYS.has(key);
  }
  if (e.opens || e.closes) return true; // a label: the word begins or ends the string
  const standIn = STAND_IN_STRING_RE;
  const near = /placeholder[\s\S]{0,40}/i.exec(around);
  return Boolean(near) && standIn.test(around.slice(Math.max(0, around.search(/placeholder/i) - 20), around.search(/placeholder/i) + 40));
}

/** In code the word is an identifier, a property or an attribute, unless it is a JSX / HTML text node. */
function placeholderInCode(raw, m) {
  if (raw.length < WINDOW && /^\s*placeholder[\s.!]*$/i.test(raw)) return true; // a bare line of JSX text
  const before = raw.slice(Math.max(0, m.index - WINDOW), m.index);
  const after = raw.slice(m.index + m[0].length, m.index + m[0].length + WINDOW);
  return /(?<!=)>[^<>{}]*$/.test(before) && (/^[^<>{}]*</.test(after) || /^\s*$/.test(after));
}

/** Every stand-in word match on the line that is a stub, as the matched text (one names the line). */
function placeholderStubs(raw, kindAt, isCode) {
  const out = [];
  let open = null; // the line's first comment opener, found once
  for (const m of raw.matchAll(PLACEHOLDER_RE)) {
    if (!isCode) { out.push(m[0]); continue; }
    const kind = kindAt(m.index);
    if (kind === 'comment' && !open) { const o = OPEN_RE.exec(raw); open = { at: o ? o.index : -1, len: o ? o[0].length : 0 }; }
    const stub = kind === 'comment' ? placeholderInComment(raw, m, open)
      : kind === 'string' ? placeholderInString(raw, m)
        : kind === 'code' && placeholderInCode(raw, m);
    if (stub) { out.push(m[0]); break; }
  }
  return out;
}

/** Stand-in assets a quiet-word rule must not hide: `/placeholder.png` is matched by PLACEHOLDER_RE only after a dot. */
function placeholderAssets(raw, kindAt) {
  const out = [];
  for (const m of raw.matchAll(new RegExp(ASSET_RE.source, 'gi'))) {
    if (kindAt(m.index) === 'string') { out.push(m[0]); break; }
  }
  return out;
}

module.exports = { markerIsStub, placeholderStubs, placeholderAssets, makeKindAt };

'use strict';
/**
 * noSlop:banned-line, the WORD half: is a marker word on an added line a stub,
 * or the subject of the code? (Split from no-slop-diff.js, which owns the gate.)
 *
 * Craig 2026-11-04: an added line may not carry an unfinished-work marker. The
 * word is also what a placeholder detector, a marker screen, a mask pattern or
 * a doc comment is ABOUT, and six open PRs were red on exactly that. The call
 * is made from the line's own evidence, never the path or the file name:
 *
 *   markers TODO / FIXME / HACK / XXX
 *     regex literal ................. term (a rule definition)
 *     comment ....................... stub, unless the comment lists markers as data
 *                                     (3+ markers, or 2 markers not leading the comment)
 *     string ........................ stub only when the string BEGINS with the marker
 *                                     (a to-do label, or the triple-x word as a value); a marker
 *                                     inside prose, a mask (`sk-xxx`) or a word list
 *                                     (a list of dummy words) is a term
 *     code, markup .................. unchanged: stub
 *   the stand-in word (placeholder)
 *     regex literal ................. term
 *     code .......................... an identifier, a property, an attribute: term;
 *                                     JSX / HTML text (`<p>placeholder</p>`) is a stub
 *     string ........................ stub when it is a label (the word begins or ends
 *                                     the string) or a whole value that is returned,
 *                                     assigned or defaulted; prose that mentions the
 *                                     word, a compared or listed value: term
 *     comment ....................... stub only when the comment says the code itself
 *                                     is a stand-in (a comment that opens with the word,
 *                                     "this is the word", "replace this word" phrasings);
 *                                     a comment describing placeholders is a term
 *     markup text ................... unchanged: stub
 */

// Regex literals, not built strings: this file must pass its own gate.
const MARKER_WORD_RE = /(?<![\w$])(?:TODO|FIXME|XXX|HACK)(?![\w$])/gi;
const MARKER_LIST_RE = /(?<![\w$])(?:TODO|FIXME|XXX|HACK)(?![\w$])\s*(?:[,|/]|\bor\b|\band\b)\s*(?:TODO|FIXME|XXX|HACK)(?![\w$])/i;
const COMMENT_OPEN_RE = /(?:\/\/+|\/\*+|<!--|^\s*\*+|(?:^|\s)#)\s*(?:\([^)]*\))?\s*$/;
const PLACEHOLDER_RE = /(?<![\w$.:-])placeholder(?![\w$=:/(-])/gi;

// A comment that says the code itself is a stand-in.
const STUB_COMMENT_RES = [
  /^placeholder\b/i, // the word opens the comment (tested on the text before the match)
  /\b(?:this|that|it|these|here)\s+(?:is|are|will\s+be|should\s+be|stays?)\s+(?:(?:just|only|a|an|temporary|temp)\s+)*placeholder/i,
  /\b(?:just|only|temporary|temp|dummy|fake|stub|interim)\s+(?:an?\s+)?placeholder/i,
  /placeholder\s+(?:implementation|impl\w*|code|logic|for\s+(?:now|later|the\s+real|real|a\s+real|future)|until|only)\b/i,
  /\b(?:replace|swap\s+out|fill\s+in)\b[^.]{0,24}\bplaceholder/i,
  /placeholder\b[^.]{0,24}\bto\s+be\s+(?:replaced|filled|done|swapped)/i,
  /(?<![\w$])(["'`])placeholder\1/i, // a quoted whole value written in a comment
];

const STRING_VALUE_CONTEXT_RE = /(?:\breturn|=>|\|\||\?\?|(?<=\s)=(?![=>]))\s*$/;
const LIST_CONTEXT_RE = /[,[]\s*$/;
// A line can be a minified megabyte: every judgement reads a bounded window around the match.
const WINDOW = 200;
const isQuote = (c) => c === '"' || c === "'" || c === '`';

/** Text of the line before the match, when only a comment opener (and a `(tag)`) precedes it. */
const leadsComment = (raw, index) => COMMENT_OPEN_RE.test(raw.slice(Math.max(0, index - WINDOW), index));

/** The string literal's boundaries around the match: { opens, closes, whole, before }. */
function stringEdges(raw, m) {
  const end = m.index + m[0].length;
  const head = raw.slice(Math.max(0, m.index - WINDOW), m.index).replace(/[<[(]\s*$/, '');
  const tail = raw.slice(end, end + WINDOW).replace(/^\s*[>\])]/, '');
  const opens = isQuote(head[head.length - 1] || '');
  const closes = isQuote(tail.replace(/^[\s.!:…]+/, '')[0] || '');
  const before = opens ? head.slice(0, -1) : '';
  return { opens, closes, whole: opens && closes, before };
}

/** Is this marker word, found in a comment, a list of markers given as data? */
function isMarkerList(raw, m) {
  const around = raw.slice(Math.max(0, m.index - 40), m.index + m[0].length + 40);
  const count = (around.match(MARKER_WORD_RE) || []).length;
  if (count >= 3) return true;
  return count === 2 && MARKER_LIST_RE.test(around) && !leadsComment(raw, m.index);
}

/** A marker word in a string: a stub only when the string begins with it and is not a listed word. */
function stringMarkerIsStub(raw, m) {
  const e = stringEdges(raw, m);
  if (!e.opens) return false;
  return !(e.whole && LIST_CONTEXT_RE.test(e.before));
}

/**
 * Is this marker match (a MARKER_WORD_RE match) an unfinished-work marker?
 * `kind` is 'code' | 'comment' | 'string' | 'regex' from literalKindAt; markup
 * text passes 'code'. Sanctioned forms and kebab-case parts are the caller's.
 */
function markerIsStub(raw, m, kind) {
  if (kind === 'regex') return false;
  if (kind === 'comment') return !isMarkerList(raw, m);
  if (kind === 'string') return stringMarkerIsStub(raw, m);
  return true;
}

/** The comment text a stand-in word sits in: from the comment opener on this line to the end. */
function commentText(raw, index) {
  const from = Math.max(0, index - WINDOW);
  const text = raw.slice(from, index + WINDOW);
  const open = /(?:\/\/+|\/\*+|<!--|^\s*\*+|(?:^|\s)#)/.exec(text);
  return open && open.index < index - from ? text.slice(open.index + open[0].length) : text;
}

function placeholderInComment(raw, m) {
  if (leadsComment(raw, m.index)) return true;
  const text = commentText(raw, m.index);
  return STUB_COMMENT_RES.slice(1).some((re) => re.test(text));
}

function placeholderInString(raw, m) {
  const e = stringEdges(raw, m);
  if (!e.opens && !e.closes) return false; // prose that mentions the word
  if (e.whole) return STRING_VALUE_CONTEXT_RE.test(e.before); // a returned, assigned or defaulted value
  return true; // a label: the word begins or ends the string
}

/** In code the word is an identifier, a property or an attribute, unless it is a JSX / HTML text node. */
function placeholderInCode(raw, m) {
  if (raw.length < WINDOW && /^\s*placeholder[\s.!]*$/i.test(raw)) return true; // a bare line of JSX text
  const before = raw.slice(Math.max(0, m.index - WINDOW), m.index);
  const after = raw.slice(m.index + m[0].length, m.index + m[0].length + WINDOW);
  return /(?<!=)>[^<>{}]*$/.test(before) && (/^[^<>{}]*</.test(after) || /^\s*$/.test(after));
}

/** Every stand-in word match on the line that is a stub, as the matched text. */
function placeholderStubs(raw, kindAt, isCode) {
  const out = [];
  for (const m of raw.matchAll(PLACEHOLDER_RE)) {
    if (!isCode) { out.push(m[0]); continue; }
    const kind = kindAt(m.index);
    const stub = kind === 'comment' ? placeholderInComment(raw, m)
      : kind === 'string' ? placeholderInString(raw, m)
        : kind === 'code' && placeholderInCode(raw, m);
    if (stub) { out.push(m[0]); break; } // one label names the line; a minified megabyte is not walked to the end
  }
  return out;
}

module.exports = { markerIsStub, placeholderStubs };

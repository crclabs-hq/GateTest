'use strict';
/**
 * A documented no-op: an exported function whose body is empty but whose own
 * comment, inside the body or directly above the declaration, says the
 * emptiness is deliberate and gives a reason. The evidence is the author's
 * comment, never the path or the repo. Mirrors banned-line's "a catch with a
 * 10+ character reason is quiet".
 */

const MIN_REASON = 10;
const DELIBERATE_RE = /\b(?:no[-\s]?op|noop|intentional(?:ly)?|deliberate(?:ly)?|on purpose|nothing (?:to|needs|left)|need(?:s)? no|no longer|kept for|compat(?:ible|ibility)?|backwards?|by design|placeholder for|(?:does|do) nothing)\b/i;
// A to-do style note is the opposite of a reason.
const UNFINISHED_RE = /\b(?:TODO|FIXME|XXX|HACK)\b|\bimplement(?:ed)?\s+(?:me|later|this|it)\b|\bnot\s+(?:yet\s+)?implemented\b/i;

/** The words of a comment, markers removed. */
function commentWords(text) {
  return text
    .replace(/\/\*+|\*+\//g, ' ')
    .replace(/^\s*(?:\/\/+|\*+)/gm, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The comment lines directly above `offset` (no blank line between), as one string. */
function commentAbove(raw, offset) {
  const lines = raw.slice(0, offset).split(/\r?\n/);
  lines.pop(); // the partial line the declaration starts on
  const out = [];
  let inBlock = false;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const t = lines[i].trim();
    if (inBlock) {
      out.unshift(t);
      if (t.startsWith('/*')) inBlock = false;
    } else if (t.startsWith('//')) out.unshift(t);
    else if (t.endsWith('*/')) {
      out.unshift(t);
      inBlock = !t.includes('/*');
    } else break;
  }
  return out.join('\n');
}

function isReason(text) {
  const words = commentWords(text);
  return words.length >= MIN_REASON && DELIBERATE_RE.test(words) && !UNFINISHED_RE.test(words);
}

/**
 * Every parameter is named with a leading underscore, the convention for "this
 * input is deliberately unused": `assertIs<T>(_arg: T)`, `(_schema, _ctx) => {}`.
 * The signature itself says the function ignores what it is given.
 */
function ignoresEveryParam(paramText) {
  let depth = 0;
  const params = [];
  let cur = '';
  for (const c of paramText) {
    if ('(<[{'.includes(c)) depth += 1;
    else if (')>]}'.includes(c)) depth -= 1;
    if (c === ',' && depth === 0) { params.push(cur); cur = ''; } else cur += c;
  }
  params.push(cur);
  const named = params.map((p) => p.trim()).filter(Boolean);
  return named.length > 0 && named.every((p) => /^(?:\.\.\.)?_\w*\??\s*(?::|=|$)/.test(p));
}

/** True when the empty body `raw[open+1 .. close]` or the comment above `declOffset` is a reason for the emptiness. */
function isDocumentedNoop(raw, declOffset, open, close) {
  return isReason(raw.slice(open + 1, close)) || isReason(commentAbove(raw, declOffset));
}

module.exports = { isDocumentedNoop, isReason, ignoresEveryParam };


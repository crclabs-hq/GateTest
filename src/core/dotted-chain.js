'use strict';

/**
 * `a.b.c = a.b.c + 1` and `a.b.c++` without the restart cost (Doctrine #4: one definition, imported).
 *
 * The regex form was `(?<![\w$])\$*(ID(?:\.IDS)*)\.IDS<tail>`: every identifier of a dotted chain is a start, and each start
 * re-reads the chain to its end, so 64 KB of `a.b.c.` took four seconds and 256 KB over a minute. The start that fires is load-bearing
 * (`a.b.c = b.c + 1` fires from `b`), so no start may be dropped; instead each maximal chain is found once and the starts inside it are
 * answered from the chain's end.
 *
 * Why that is exact. A start is a `[\w$]+` run (the lookbehind) whose text after its leading `$`s begins with a letter or `_`. The
 * chain from any start ends where the dotted segments end, so every start of a chain shares the end, and every segment is maximal (a
 * shorter one would be followed by a `[\w$]` character, never `.`, whitespace or an operator). The last segment is the regex's `\2`
 * and the rest of the chain is `\1`. For `a.b.c = <rhs> +`, `\1\.\2` must be the chain text from the start, followed by whitespace or
 * an operator, so it is exactly the `[\w$.]` run that begins the right-hand side: one possible start per chain, found by length.
 *
 * Both functions return `[full, chain, last?]` with `.index` like the regex did (`chain` is `\1`, `last` is `\2`), or null.
 */
const SELF_ASSIGN_HEAD = /\s*=\s*/y;
const DOTTED_RUN = /[\w$.]*/y;
const BINARY_OP = /\s*[-+*]/y;
const UPDATE_OP = /\s*(?:[-+*]=|\+\+|--)/y;

const isDigit = (c) => c >= 48 && c <= 57;
const isLetter = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;

/** The maximal dotted chains of `text`, in order: `{ runs: [[start, end], ...], end }`. A segment may start with `$`, never a digit. */
function* dottedChains(text) {
  const runRe = /[\w$]+/g;
  let cur = null;
  let m;
  while ((m = runRe.exec(text)) !== null) {
    const s = m.index;
    const e = s + m[0].length;
    if (cur && s === cur.end + 1 && text.charCodeAt(s - 1) === 46 && !isDigit(text.charCodeAt(s))) {
      cur.runs.push([s, e]);
      cur.end = e;
      continue;
    }
    if (cur) yield cur;
    cur = { runs: [[s, e]], end: e };
  }
  if (cur) yield cur;
}

/** Where `\1` begins for a start at run `[s, e)`: after its `$`s, on a letter or `_`; -1 when the run cannot start a match. */
function chainStartOf(text, s) {
  let q = s;
  while (text.charCodeAt(q) === 36) q++;
  return isLetter(text.charCodeAt(q)) ? q : -1;
}

const sticky = (re, at, text) => { re.lastIndex = at; return re.exec(text); };

/** `a.b.n = a.b.n + 1`: a dotted target assigned from itself with an arithmetic operator. */
function execSelfAssign(text) {
  for (const c of dottedChains(text)) {
    const last = c.runs.length - 1;
    if (last < 1 || !sticky(SELF_ASSIGN_HEAD, c.end, text)) continue;
    const x = SELF_ASSIGN_HEAD.lastIndex;
    const rhs = sticky(DOTTED_RUN, x, text)[0];
    const q = c.end - rhs.length;
    for (let j = 0; j < last; j++) {
      if (chainStartOf(text, c.runs[j][0]) !== q || text.slice(q, c.end) !== rhs) continue;
      const op = sticky(BINARY_OP, x + rhs.length, text);
      if (!op) break;
      const out = [text.slice(c.runs[j][0], x + rhs.length + op[0].length), text.slice(q, c.runs[last][0] - 1), text.slice(c.runs[last][0], c.end)];
      out.index = c.runs[j][0];
      return out;
    }
  }
  return null;
}

/** `a.b.n += 1` / `a.b.n++`: a dotted target updated in place. The first start of a chain is the match. */
function execUpdateInPlace(text) {
  for (const c of dottedChains(text)) {
    const last = c.runs.length - 1;
    if (last < 1) continue;
    const op = sticky(UPDATE_OP, c.end, text);
    if (!op) continue;
    for (let j = 0; j < last; j++) {
      const q = chainStartOf(text, c.runs[j][0]);
      if (q === -1) continue;
      const out = [text.slice(c.runs[j][0], c.end + op[0].length), text.slice(q, c.runs[last][0] - 1)];
      out.index = c.runs[j][0];
      return out;
    }
  }
  return null;
}

module.exports = { execSelfAssign, execUpdateInPlace, dottedChains };

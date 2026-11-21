'use strict';

/**
 * `\b([\w$]+)<tail>` without the restart cost (Doctrine #4: one definition, imported).
 *
 * The regex form read `[\w$]+` from EVERY position of a long identifier, because `$` is not a word character for
 * `\b`: 64 KB of `$token$` or `a$b` took seconds and 1 MB minutes. Here each `[\w$]+` run is read once, the first `\b`
 * inside it is the start, and the tail is tried once at the run's end. Same match, same `index`, same capture.
 *
 * `tail` must begin with whitespace or a character outside `[\w$]` (`\s*\.`, `\s*=`), so it can only begin at a run's end;
 * every caller's tail does. Returns `[full, ident]` with `.index`, or null. `from` starts the search there, as `lastIndex` does for a
 * `g` regex; the `\b` before it still reads the character before `from`.
 *
 * A tail's own capture groups follow `ident` in the result, as they do in the regex.
 */
const sticky = new WeakMap();
const isWord = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;

function execIdentBefore(text, tail, from = 0) {
  let re = sticky.get(tail);
  if (!re) { re = new RegExp(tail.source, 'y'); sticky.set(tail, re); }
  const runs = /[\w$]+/g;
  runs.lastIndex = from;
  let run;
  while ((run = runs.exec(text)) !== null) {
    const e = runs.lastIndex;
    let p = run.index;
    while (p < e && (p > 0 && isWord(text.charCodeAt(p - 1))) === isWord(text.charCodeAt(p))) p++;
    if (p >= e) continue;
    re.lastIndex = e;
    const t = re.exec(text);
    if (!t) continue;
    const out = [text.slice(p, e + t[0].length), text.slice(p, e), ...t.slice(1)];
    out.index = p;
    return out;
  }
  return null;
}

/**
 * The matches of an alternation `A|B|C` read as `g` regex does, when some arms are `\b([\w$]+)<tail>` (read with
 * `execIdentBefore`) and so cannot stay in one regex. `finders` are the arms in order, each `(from) => match | null` with `.index`;
 * the leftmost match wins and the first arm wins a tie. Each arm is searched again only once a match has passed its cached hit, so
 * the whole scan is one pass per arm. Yields `[armIndex, match]`.
 */
function* leftmostMatches(finders) {
  const next = finders.map(() => undefined);
  let from = 0;
  for (;;) {
    let best = -1;
    for (let k = 0; k < finders.length; k++) {
      if (next[k] === undefined || (next[k] !== null && next[k].index < from)) next[k] = finders[k](from);
      if (next[k] && (best < 0 || next[k].index < next[best].index)) best = k;
    }
    if (best < 0) return;
    yield [best, next[best]];
    from = next[best].index + next[best][0].length;
  }
}

module.exports = { execIdentBefore, leftmostMatches };

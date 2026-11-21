'use strict';

/**
 * `\b([\w$]+)<tail>` without the restart cost (Doctrine #4: one definition, imported).
 *
 * The regex form read `[\w$]+` from EVERY position of a long identifier, because `$` is not a word character for
 * `\b`: 64 KB of `$token$` or `a$b` took seconds and 1 MB minutes. Here each `[\w$]+` run is read once, the first `\b`
 * inside it is the start, and the tail is tried once at the run's end. Same match, same `index`, same capture.
 *
 * `tail` must begin with whitespace or a character outside `[\w$]` (`\s*\.`, `\s*=`), so it can only begin at a run's end;
 * every caller's tail does. Returns `[full, ident]` with `.index`, or null.
 */
const sticky = new WeakMap();
const isWord = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;

function execIdentBefore(text, tail) {
  let re = sticky.get(tail);
  if (!re) { re = new RegExp(tail.source, 'y'); sticky.set(tail, re); }
  const runs = /[\w$]+/g;
  let run;
  while ((run = runs.exec(text)) !== null) {
    const e = runs.lastIndex;
    let p = run.index;
    while (p < e && (p > 0 && isWord(text.charCodeAt(p - 1))) === isWord(text.charCodeAt(p))) p++;
    if (p >= e) continue;
    re.lastIndex = e;
    const t = re.exec(text);
    if (!t) continue;
    const out = [text.slice(p, e + t[0].length), text.slice(p, e)];
    out.index = p;
    return out;
  }
  return null;
}

module.exports = { execIdentBefore };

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
const compiledCache = new WeakMap();
const isWord = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
const isIdent = (c) => isWord(c) || c === 36;
const isSpace = (c) => c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11
  || (c >= 160 && /\s/.test(String.fromCharCode(c)));

function hasTopLevelAlt(tailBody) {
  let depth = 0;
  let inClass = false;
  for (let i = 0; i < tailBody.length; i += 1) {
    const ch = tailBody[i];
    if (ch === '\\') { i += 1; continue; }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') inClass = true;
    else if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (ch === '|' && depth === 0) return true;
  }
  return false;
}

function compiledTail(tail) {
  if (!(tail instanceof RegExp)) throw new TypeError('execIdentBefore: tail must be a RegExp');
  let entry = compiledCache.get(tail);
  if (!entry) {
    const tailBody = tail.source;
    const baseMods = tail.flags.replace(/[gy]/g, '');
    const stripWs = tailBody.startsWith('\\s*') && tailBody[3] !== '?' && !hasTopLevelAlt(tailBody);
    entry = {
      core: new RegExp(stripWs ? tailBody.slice(3) : tailBody, `${baseMods}g`),
      stripWs,
      sticky: new RegExp(tailBody, `${baseMods}y`),
    };
    compiledCache.set(tail, entry);
  }
  return entry;
}

function execIdentBefore(text, tail, from = 0) {
  const { core, stripWs, sticky } = compiledTail(tail);
  const startFrom = from > 0 ? from : 0;
  if (startFrom >= text.length) return null;
  core.lastIndex = startFrom + 1;
  let t;
  while ((t = core.exec(text)) !== null) {
    const k = t.index;
    let e = k;
    if (stripWs) {
      while (e > startFrom && isSpace(text.charCodeAt(e - 1))) e -= 1;
    }
    if (e > startFrom && isIdent(text.charCodeAt(e - 1))) {
      if (e < text.length && isIdent(text.charCodeAt(e))) {
        let next = e + 1;
        while (next < text.length && isIdent(text.charCodeAt(next))) next += 1;
        core.lastIndex = next;
        continue;
      }
      let start = e;
      while (start > startFrom && isIdent(text.charCodeAt(start - 1))) start -= 1;
      let p = start;
      while (p < e && (p > 0 && isWord(text.charCodeAt(p - 1))) === isWord(text.charCodeAt(p))) p += 1;
      if (p < e) {
        sticky.lastIndex = e;
        const st = sticky.exec(text);
        if (st) {
          const out = [text.slice(p, e + st[0].length), text.slice(p, e), ...st.slice(1)];
          out.index = p;
          return out;
        }
      }
    }
    core.lastIndex = k + 1;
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

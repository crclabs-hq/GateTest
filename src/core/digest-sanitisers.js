'use strict';
/**
 * ONE definition of "this value went through a cryptographic digest", for the
 * taint engine (Doctrine 4).
 *
 * jarvis-platform src/lib/tts.js: the cache file name is
 *   createHash('sha256').update(VOICE_ID + '|' + text).digest('hex') + '.mp3'
 * and `text` is request input. `readFileSync(cached)` was reported as a
 * file-read of tainted data. The input is only ever an INPUT TO THE HASH; what
 * reaches the path is the digest.
 *
 * Why a digest is safe in a PATH, and only there: an attacker who controls the
 * hashed text cannot choose the digest (preimage resistance), so no `..`, no
 * chosen separator, no chosen file name can come out. That is a property of
 * file-system paths (the sink wants a name, not a language). It does not carry
 * to SQL, shell or HTML, where a different escaping contract applies, so the
 * engine consults PATH_SINKS before using any of this.
 *
 * `digest()` with no encoding returns a Buffer. fs accepts a Buffer as a path
 * and the bytes are still not attacker-chosen, so every `.digest(...)` form
 * counts: the argument is the encoding, not the reason it is safe.
 *
 * What is NOT sanitised: the hash of the value joined to the raw value
 * (`digest(x) + x`) - blanking the digest chain leaves `x` in the expression,
 * so the raw value is still seen. Only a chain whose whole expression is the
 * digest is blanked; `.update(...)` arguments disappear with it.
 */

// The sink names (cross-file-taint.js SINKS) where a digest is a safe value.
const PATH_SINKS = new Set(['file-read', 'file-write', 'path-join']);

const CHAIN_START_RE = /(?<![\w$])(?:[\w$]+\s*\.\s*)?(?:createHash|createHmac)\s*\(/g;

// Index just past the `)` matching the `(` at `open`, or -1.
function closeParen(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')' && --depth === 0) return i + 1;
  }
  return -1;
}

// End of `createHash(...)(.update(...))*.digest(...)` starting at `m`, or -1
// when the chain does not finish in `.digest(`.
function chainEnd(text, m) {
  let at = closeParen(text, m.index + m[0].length - 1);
  while (at !== -1) {
    const next = /^\s*\.\s*(update|digest)\s*\(/.exec(text.slice(at));
    if (!next) return -1;
    at = closeParen(text, at + next[0].length - 1);
    if (next[1] === 'digest') return at;
  }
  return -1;
}

// `fn(...)` calls to a function the file proved returns only a digest.
function blankCalls(text, digestFns) {
  if (!digestFns || digestFns.size === 0) return text;
  let out = text;
  for (const name of digestFns) {
    const re = new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$')}\\s*\\(`, 'g');
    let m;
    while ((m = re.exec(out))) {
      const end = closeParen(out, m.index + m[0].length - 1);
      if (end === -1) break;
      out = out.slice(0, m.index) + '0'.repeat(Math.max(1, end - m.index)) + out.slice(end);
      re.lastIndex = m.index + 1;
    }
  }
  return out;
}

/**
 * `text` with every digest chain (and every call to a digest-only function in
 * `digestFns`) replaced by a same-length literal, so a reference check on the
 * result sees only what is NOT behind a digest.
 */
function blankDigests(text, digestFns) {
  let out = blankCalls(String(text || ''), digestFns);
  CHAIN_START_RE.lastIndex = 0;
  let m;
  while ((m = CHAIN_START_RE.exec(out))) {
    const end = chainEnd(out, m);
    if (end === -1) continue;
    out = out.slice(0, m.index) + '0'.repeat(end - m.index) + out.slice(end);
    CHAIN_START_RE.lastIndex = m.index + 1;
  }
  return out;
}

const hasChain = (text) => blankDigests(text) !== text;

/**
 * Names of functions in one file whose every `return` is a digest-only value:
 * each return holds a digest chain and, once the chains are blanked, mentions
 * none of the function's parameters. Single-line `return` and single-line
 * arrow bodies only; anything else is not proved and is left out (the value
 * then stays tainted, the safe side). `masked` is the shared string-masked
 * source, one entry per line.
 */
function digestOnlyFunctions(masked) {
  const out = new Set();
  const fnRe = /^\s*(?:export\s+)?(?:async\s+)?function\s+([\w$]+)\s*\(([^)]*)\)/;
  const arrowRe = /^\s*(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s*)?\(([^)]*)\)\s*=>\s*(.+)$/;
  const paramsOf = (s) => s.split(',').map((p) => p.trim().split(/[=:]/)[0].trim().replace(/^\.\.\./, '')).filter((p) => /^[A-Za-z_$][\w$]*$/.test(p));
  const refsAny = (text, params) => params.some((p) => new RegExp(`(?<![\\w$.])${p.replace(/\$/g, '\\$')}(?![\\w$])`).test(text));
  const judge = (name, params, returns) => {
    if (returns.length > 0 && params.length > 0 && returns.every((r) => hasChain(r) && !refsAny(blankDigests(r), params))) out.add(name);
  };
  for (let i = 0; i < masked.length; i += 1) {
    const arrow = arrowRe.exec(masked[i]);
    if (arrow && !/\{\s*$/.test(arrow[3].trim())) { judge(arrow[1], paramsOf(arrow[2]), [arrow[3].replace(/;\s*$/, '')]); continue; }
    const fn = fnRe.exec(masked[i]);
    if (!fn) continue;
    const returns = [];
    let depth = 0;
    let opened = false;
    let j = i;
    for (; j < masked.length; j += 1) {
      const ret = /^\s*return\s+(.+?);?\s*$/.exec(masked[j]);
      if (j > i && ret) returns.push(ret[1]);
      else if (j > i && /^\s*return\b/.test(masked[j])) returns.push('MULTILINE_RETURN');
      for (const ch of masked[j]) {
        if (ch === '{') { depth += 1; opened = true; } else if (ch === '}') depth -= 1;
      }
      if (opened && depth <= 0) break;
    }
    judge(fn[1], paramsOf(fn[2]), returns);
  }
  return out;
}

module.exports = { PATH_SINKS, blankDigests, digestOnlyFunctions };

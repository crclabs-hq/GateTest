'use strict';
/**
 * ONE definition of "this value went through a cryptographic digest", for the
 * taint engine (Doctrine 4).
 *
 * jarvis-platform src/lib/tts.js: the cache file name is
 *   createHash('sha256').update(VOICE_ID + text).digest('hex') + '.mp3'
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
 * POSITIVE PROOF ONLY. createHash/createHmac must be visibly imported from
 * crypto / node:crypto and not shadowed; a name is path-safe only when it is a
 * `const` whose right-hand side is a digest (or is built only from such names);
 * a function is digest-only only when EVERY return in it is read to the end of
 * its expression and holds a digest and nothing the caller passed in. Anything
 * unsure stays tainted.
 *
 * What is NOT sanitised: the hash of the value joined to the raw value
 * (`digest(x) + x`): blanking the digest chain leaves `x` in the expression,
 * so the raw value is still seen. Only a whole chain is blanked; its
 * `.update(...)` arguments disappear with it.
 */

// The sink names (cross-file-taint.js SINKS) where a digest is a safe value.
const PATH_SINKS = new Set(['file-read', 'file-write', 'path-join']);
const FNS = ['createHash', 'createHmac'];
const CRYPTO_MOD = String.raw`['"](?:node:)?crypto['"]`;
const esc = (n) => n.replace(/\$/g, '\\$');

// Index just past the `)` matching the `(` at `open`, or -1.
function closeParen(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')' && --depth === 0) return i + 1;
  }
  return -1;
}

/**
 * What the file proves about the digest API: `bare` = createHash/createHmac
 * imported by name from crypto, `ns` = names bound to the whole crypto module.
 * A local declaration or parameter of the same name removes it. `raw` is the
 * file text (import specifiers are strings, which the masked text blanks);
 * `masked` is the string-masked text, used for declarations. `fns` is filled by
 * digestOnlyFunctions.
 */
function digestApi(raw, masked) {
  const bare = new Set();
  const ns = new Set();
  const named = (list) => list.split(',').map((t) => t.trim()).filter((t) => FNS.includes(t));
  for (const m of raw.matchAll(new RegExp(String.raw`import\s*\{([^}]*)\}\s*from\s*${CRYPTO_MOD}`, 'g'))) named(m[1]).forEach((n) => bare.add(n));
  for (const m of raw.matchAll(new RegExp(String.raw`(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\(\s*${CRYPTO_MOD}\s*\)`, 'g'))) named(m[1]).forEach((n) => bare.add(n));
  for (const m of raw.matchAll(new RegExp(String.raw`import\s+(?:\*\s+as\s+)?([\w$]+)\s+from\s*${CRYPTO_MOD}`, 'g'))) ns.add(m[1]);
  for (const m of raw.matchAll(new RegExp(String.raw`(?:const|let|var)\s+([\w$]+)\s*=\s*require\(\s*${CRYPTO_MOD}\s*\)`, 'g'))) ns.add(m[1]);
  for (const name of [...bare, ...ns]) {
    const n = esc(name);
    const shadow = new RegExp(String.raw`\b(?:function|class)\s+${n}\b|\b(?:const|let|var)\s+${n}\b|[(,]\s*${n}\s*[,)=:]`);
    if (shadow.test(masked)) { bare.delete(name); ns.delete(name); }
  }
  return { bare, ns, fns: new Set() };
}

function chainRe(api) {
  const alts = [];
  if (api.bare.size) alts.push(String.raw`(?<![\w$.])(?:${[...api.bare].map(esc).join('|')})`);
  if (api.ns.size) alts.push(String.raw`(?<![\w$.])(?:${[...api.ns].map(esc).join('|')})\s*\.\s*(?:createHash|createHmac)`);
  return alts.length ? new RegExp(String.raw`(?:${alts.join('|')})\s*\(`, 'g') : null;
}

// End of `createHash(...)(.update(...))*.digest(...)` starting at `m`, or -1.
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

function blankCalls(text, fns) {
  let out = text;
  for (const name of fns) {
    const re = new RegExp(`(?<![\\w$.])${esc(name)}\\s*\\(`, 'g');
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
 * `api.fns`) replaced by a same-length literal, so a reference check on the
 * result sees only what is NOT behind a digest. No `api`: nothing is blanked.
 */
function blankDigests(text, api) {
  let out = String(text || '');
  if (!api) return out;
  if (api.fns.size) out = blankCalls(out, api.fns);
  const re = chainRe(api);
  if (!re) return out;
  let m;
  while ((m = re.exec(out))) {
    const end = chainEnd(out, m);
    if (end === -1) continue;
    out = out.slice(0, m.index) + '0'.repeat(end - m.index) + out.slice(end);
    re.lastIndex = m.index + 1;
  }
  return out;
}

const hasDigest = (text, api) => blankDigests(text, api) !== text;

// End of the expression that starts at `start`: a `;` or an unbalanced closer
// at depth 0, else the end of the text (ASI then pulls following code in,
// which can only make the check stricter).
function exprEnd(text, start) {
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    const c = text[i];
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') { if (--depth < 0) return i; }
    else if (c === ';' && depth === 0) return i;
  }
  return text.length;
}

const CONTROL = new Set(['if', 'for', 'while', 'switch', 'catch', 'with']);
// A nested callable: a function, an arrow, a class, a method or getter body
// (a `{` after `)` that is not a control statement), `this`, `arguments`.
function hasNestedCallable(body) {
  if (/\bfunction\b|=>|\bclass\b|\barguments\b|\bthis\b/.test(body)) return true;
  for (let i = 0; i < body.length; i += 1) {
    if (body[i] !== '{') continue;
    let k = i - 1;
    while (k >= 0 && /\s/.test(body[k])) k -= 1;
    if (body[k] !== ')') continue;
    let depth = 0;
    let o = k;
    for (; o >= 0; o -= 1) {
      if (body[o] === ')') depth += 1;
      else if (body[o] === '(' && --depth === 0) break;
    }
    const word = /([\w$]+)\s*$/.exec(body.slice(0, Math.max(o, 0)));
    if (!word || !CONTROL.has(word[1])) return true;
  }
  return false;
}

function paramNames(list) {
  if (/[{}[\]]|\.\.\./.test(list)) return null; // destructured or rest: not proved
  return list.split(',').map((p) => p.trim().split(/[=:]/)[0].trim()).filter(Boolean);
}

/**
 * Judge one callable body. Every `return` is read to the end of its expression
 * (across lines) and must hold a digest and, once the digest is blanked,
 * mention no parameter and no local. Nested callables, destructuring
 * declarations, `this` and `arguments` make the function not digest-only.
 */
function judgeBody(body, params, api) {
  if (!params || hasNestedCallable(body) || /\b(?:const|let|var)\s*[{[]/.test(body)) return false;
  const locals = [...body.matchAll(/\b(?:const|let|var)\s+([\w$]+)/g)].map((m) => m[1]);
  const names = params.concat(locals);
  const returns = [];
  const re = /(?<![\w$.])return(?![\w$])/g;
  let m;
  while ((m = re.exec(body))) returns.push(body.slice(m.index + m[0].length, exprEnd(body, m.index + m[0].length)));
  const refs = (t) => names.some((n) => new RegExp(`(?<![\\w$.])${esc(n)}(?![\\w$])`).test(t));
  return returns.length > 0 && returns.every((r) => hasDigest(r, api) && !refs(blankDigests(r, api)));
}

/**
 * Fills `api.fns` with the names of functions in one file whose every
 * `return` is digest-only: declarations (`function f(a) { ... }`) and
 * single-expression arrows (`const f = (a) => expr`).
 */
function digestOnlyFunctions(masked, api) {
  const text = masked.join('\n');
  const found = [];
  const fnRe = /(?<![\w$.])function\s+([\w$]+)\s*\(/g;
  let m;
  while ((m = fnRe.exec(text))) {
    const close = closeParen(text, m.index + m[0].length - 1);
    const open = close === -1 ? -1 : text.indexOf('{', close);
    if (open === -1 || text.slice(close, open).includes(';')) continue;
    found.push([m[1], paramNames(text.slice(m.index + m[0].length, close - 1)), text.slice(open + 1, exprEnd(text, open + 1))]);
  }
  const arrowRe = /(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s*)?\(([^()]*)\)\s*=>\s*(?!\{)/g;
  while ((m = arrowRe.exec(text))) {
    const start = m.index + m[0].length;
    found.push([m[1], paramNames(m[2]), `return ${text.slice(start, exprEnd(text, start))}`]);
  }
  // A name defined twice (two scopes) is only digest-only if every definition is.
  const verdict = new Map();
  for (const [name, params, body] of found) verdict.set(name, (verdict.get(name) ?? true) && judgeBody(body, params, api));
  for (const [name, ok] of verdict) if (ok) api.fns.add(name);
  return api;
}

module.exports = { PATH_SINKS, blankDigests, digestApi, digestOnlyFunctions };

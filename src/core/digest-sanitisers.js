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
const { countBindings } = require('./binding-scopes');

const FNS = ['createHash', 'createHmac'];
const PATH_FNS = ['join', 'resolve'];
const CRYPTO_MOD = String.raw`['"](?:node:)?crypto['"]`;
const PATH_MOD = String.raw`['"](?:node:)?path(?:/posix)?['"]`;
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

// Names a file imports from `mod`: `named` (wanted members, by their own name)
// and `ns` (bound to the whole module).
function importsFrom(raw, mod, wanted) {
  const named = new Set();
  const ns = new Set();
  const pick = (list) => list.split(',').map((t) => t.trim()).filter((t) => wanted.includes(t));
  for (const m of raw.matchAll(new RegExp(String.raw`import\s*\{([^}]*)\}\s*from\s*${mod}`, 'g'))) pick(m[1]).forEach((n) => named.add(n));
  for (const m of raw.matchAll(new RegExp(String.raw`(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\(\s*${mod}\s*\)`, 'g'))) pick(m[1]).forEach((n) => named.add(n));
  for (const m of raw.matchAll(new RegExp(String.raw`import\s+(?:\*\s+as\s+)?([\w$]+)\s+from\s*${mod}`, 'g'))) ns.add(m[1]);
  for (const m of raw.matchAll(new RegExp(String.raw`(?:const|let|var)\s+([\w$]+)\s*=\s*require\(\s*${mod}\s*\)`, 'g'))) ns.add(m[1]);
  return { named, ns };
}

// `masked` with every import statement and require-declaration blanked, so the
// import's OWN declaration is not mistaken for a rebinding of its name. A
// `const NAME = require(` is only blanked when the file shows as many crypto/path
// requires as masked ones (a require of anything else cannot be told apart in
// masked text, so an extra one is left in and counts as a rebinding).
function withoutImports(masked, raw, names) {
  const blank = (m) => m.replace(/[^\n]/g, ' ');
  let out = masked.replace(/\bimport\b[^;]*?\bfrom\b/g, blank).replace(/(?:const|let|var)\s*\{[^}]*\}\s*=\s*require\s*\(/g, blank);
  for (const name of names) {
    const decl = new RegExp(String.raw`(?:const|let|var)\s+${esc(name)}\s*=\s*require\s*\(`, 'g');
    const rawN = (raw.match(new RegExp(String.raw`(?:const|let|var)\s+${esc(name)}\s*=\s*require\(\s*(?:${CRYPTO_MOD}|${PATH_MOD})\s*\)`, 'g')) || []).length;
    if ((out.match(decl) || []).length === rawN) out = out.replace(decl, blank);
  }
  return out;
}

/**
 * What the file proves about its imports. `bare` / `ns`: createHash/createHmac
 * imported by name from crypto / names bound to the whole crypto module.
 * `pathFns` / `pathNs`: join/resolve from path, and path itself (the one call
 * a digest-only return may wrap a digest in). A name that is also declared,
 * written or passed as a parameter anywhere else is dropped. `raw` is the file
 * text (import specifiers are strings, which the masked text blanks); `masked`
 * is the string-masked text. `fns` is filled by digestOnlyFunctions.
 */
function digestApi(raw, masked) {
  const crypto = importsFrom(raw, CRYPTO_MOD, FNS);
  const path = importsFrom(raw, PATH_MOD, PATH_FNS);
  const all = [...crypto.named, ...crypto.ns, ...path.named, ...path.ns];
  const text = withoutImports(masked, raw, all);
  const free = (set) => new Set([...set].filter((name) => {
    const b = countBindings(text, name);
    return b.declarations === 0 && b.others === 0;
  }));
  return { bare: free(crypto.named), ns: free(crypto.ns), pathFns: free(path.named), pathNs: free(path.ns), fns: new Set(), pure: new Set() };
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
 * Is `expr` INERT: once digest chains and calls to digest-only functions are
 * blanked, nothing is left but literals, operators, `process.env.X`, path
 * join/resolve calls and zero-argument calls to functions already proved inert
 * (`api.pure`)? No parameter, local or free variable may remain: any of them
 * could carry request input into the value.
 */
function isInert(expr, api) {
  let out = blankDigests(expr, api).replace(/process\s*\.\s*env\s*(?:\.\s*[\w$]+|\[\s*\])/g, '0');
  const pathCall = [...api.pathFns].map(esc);
  if (pathCall.length) out = out.replace(new RegExp(String.raw`(?<![\w$.])(?:${pathCall.join('|')})\s*\(`, 'g'), '0(');
  const ns = [...api.pathNs].map(esc);
  if (ns.length) out = out.replace(new RegExp(String.raw`(?<![\w$.])(?:${ns.join('|')})\s*\.\s*(?:join|resolve)\s*\(`, 'g'), '0(');
  for (const name of api.pure) out = out.replace(new RegExp(String.raw`(?<![\w$.])${esc(name)}\s*\(\s*\)`, 'g'), '0');
  out = out.replace(/\b0[xXbBoO][\da-fA-F]+\b|\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|\b(?:true|false|null)\b/g, '0');
  return !/[A-Za-z_$]/.test(out);
}

// Every `return` expression in `body`, each read to its end across lines.
function returnsOf(body) {
  const out = [];
  const re = /(?<![\w$.])return(?![\w$])/g;
  let m;
  while ((m = re.exec(body))) out.push(body.slice(m.index + m[0].length, exprEnd(body, m.index + m[0].length)));
  return out;
}

const unsafeBody = (body, params) => !params || hasNestedCallable(body) || /\b(?:const|let|var)\s*[{[]/.test(body);

/** digest-only: every return holds a digest and is otherwise inert. */
function judgeDigest(body, params, api) {
  if (unsafeBody(body, params)) return false;
  const returns = returnsOf(body);
  return returns.length > 0 && returns.every((r) => hasDigest(r, api) && isInert(r, api));
}

/** pure: takes nothing, and every return is inert (a constant or an env read). */
function judgePure(body, params, api) {
  if (unsafeBody(body, params) || params.length > 0) return false;
  const returns = returnsOf(body);
  return returns.length > 0 && returns.every((r) => isInert(r, api));
}

/**
 * Fills `api.pure` and `api.fns` with the names of functions in one file that
 * are inert / digest-only: declarations (`function f(a) { ... }`) and
 * single-expression arrows (`const f = (a) => expr`). A name qualifies only if
 * it has exactly ONE binding in the whole file and is never written again, so
 * a later `f = ...`, a parameter named `f` or a second definition disqualifies.
 */
function digestOnlyFunctions(masked, api) {
  const text = typeof masked === 'string' ? masked : masked.join('\n');
  if (!text.includes('digest') || (!text.includes('createHash') && !text.includes('createHmac'))) return api;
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
  const sole = (name) => { const b = countBindings(text, name); return b.declarations === 1 && b.others === 0; };
  const candidates = found.filter(([name, params, body]) => !unsafeBody(body, params) && /\breturn\b/.test(body) && sole(name));
  for (let pass = 0; pass < 3; pass += 1) {
    for (const [name, params, body] of candidates) if (judgePure(body, params, api)) api.pure.add(name);
  }
  for (const [name, params, body] of candidates) if (judgeDigest(body, params, api)) api.fns.add(name);
  return api;
}

module.exports = { PATH_SINKS, blankDigests, digestApi, digestOnlyFunctions };

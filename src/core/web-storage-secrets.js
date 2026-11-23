'use strict';
/**
 * Credentials persisted in web storage (CWE-922, CWE-312) — ONE definition
 * (Doctrine §4), used by the dataIntegrity module.
 *
 * A refresh/access token, JWT or session id written to `localStorage` or
 * `sessionStorage` is readable by any script on the page: one XSS bug and the
 * session is stolen (AlecRae apps/web/lib/auth-token.ts: the refresh token
 * went to localStorage). An httpOnly cookie is the fix.
 *
 * Three answers per write, never a guess:
 *   fires        a key or a value that names a credential, no proof it is not
 *   quiet        both the key and the value are decided and neither is a
 *                credential (theme, `tokenExpiresAt` with a timestamp value,
 *                a CSRF header name), or the value is PROVEN public
 *   not checked  the key cannot be read (imported constant, computed) and the
 *                value says nothing either way
 *
 * Every exemption is read from the write's OWN key and value text, never a
 * file-wide or name-only heuristic: `tokenExpiresAt` is quiet only while its
 * value is not itself a token, and a `publishable` NAME proves nothing — only
 * a `pk_…` literal or an env var the framework inlines into the public bundle
 * does.
 */
const { maskSource } = require('./source-strip');

const STORES = '(?:(?:window|globalThis|self)\\s*\\.\\s*)?(?:localStorage|sessionStorage)';
// A wrapper: a receiver named like a storage object, or an alias bound to one.
// Secure stores (Keychain, SecureStore, EncryptedStorage) are not web storage.
const WRAPPER_NAME_RE = /^\w*[sS]torage$/;
const SECURE_NAME_RE = /secure|keychain|keystore|encrypted|async/i;

const SECRET_WORDS = new Set(['token', 'tokens', 'jwt', 'bearer', 'password', 'passwd', 'secret', 'sid', 'credential', 'credentials']);
const QUALIFIERS = new Set(['expires', 'expiry', 'expiration', 'expired', 'exp', 'ttl', 'ts', 'timestamp', 'time', 'header', 'headers', 'name', 'type', 'url', 'endpoint', 'csrf', 'xsrf', 'count', 'length', 'len', 'issued', 'status', 'has', 'is', 'present', 'valid', 'version']);

/** Words of an identifier or key: camelCase, snake, kebab, dotted, colon. */
function words(name) {
  return String(name || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

function secretWords(ws) {
  if (ws.some((w) => SECRET_WORDS.has(w))) return true;
  const has = (w) => ws.includes(w);
  return (has('session') && (has('id') || has('key'))) || (has('api') && has('key'));
}

/** 'secret' | 'plain' (names a non-credential) | 'unknown' (no signal). */
function classifyName(name) {
  const ws = words(name);
  if (ws.length === 0) return 'unknown';
  if (ws.some((w) => QUALIFIERS.has(w))) return 'plain';
  return secretWords(ws) ? 'secret' : 'unknown';
}

/** Split `a, b, c` at depth 0, quotes respected. Returns [] when unbalanced. */
function splitArgs(text) {
  const out = [];
  let depth = 0; let quote = null; let from = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quote) { if (c === '\\') i += 1; else if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'" || c === '`') quote = c;
    else if ('([{'.includes(c)) depth += 1;
    else if (')]}'.includes(c)) { depth -= 1; if (depth < 0) { out.push(text.slice(from, i)); return out.map((s) => s.trim()); } }
    else if (c === ',' && depth === 0) { out.push(text.slice(from, i)); from = i + 1; }
  }
  return [];
}

function literalOf(expr) {
  const m = /^(['"`])((?:\\.|(?!\1)[^\\$])*)\1$/.exec(expr.trim());
  return m ? m[2] : null;
}

/** `const NAME = "literal"` in the same file, else null. */
function constantValue(text, id) {
  const re = new RegExp('\\b(?:const|let|var)\\s+' + id.replace(/\$/g, '\\$') + '\\s*(?::\\s*[\\w.<>]+\\s*)?=\\s*([\'"`][^\'"`\\n]*[\'"`])');
  const m = re.exec(text);
  return m ? literalOf(m[1]) : null;
}

/** The storage key: literal, same-file constant, or null (cannot be read). */
function resolveKey(expr, text) {
  const lit = literalOf(expr);
  if (lit !== null) return lit;
  const id = /^[A-Za-z_$][\w$]*$/.exec(expr.trim());
  return id ? constantValue(text, id[0]) : null;
}

/** Literal text of a key built at run time: template quasis, string operands
 *  of `+`, and `.concat('…')` arguments. Interpolated names are not read. */
function keyFragments(expr) {
  const e = expr.trim();
  if (e.startsWith('`')) {
    return e.slice(1, e.endsWith('`') ? -1 : undefined).split(/\$\{[^}]*\}/).filter((q) => /[A-Za-z]/.test(q));
  }
  const frags = [];
  const operands = [];
  let depth = 0; let quote = null; let from = 0;
  for (let i = 0; i < e.length; i += 1) {
    const c = e[i];
    if (quote) { if (c === '\\') i += 1; else if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'" || c === '`') quote = c;
    else if ('([{'.includes(c)) depth += 1;
    else if (')]}'.includes(c)) depth -= 1;
    else if (c === '+' && depth === 0) { operands.push(e.slice(from, i)); from = i + 1; }
  }
  operands.push(e.slice(from));
  for (const o of operands) {
    const lit = literalOf(o);
    if (lit !== null) frags.push(lit);
    const cc = /\.concat\s*\((.*)\)\s*$/.exec(o);
    if (cc) for (const a of splitArgs(cc[1] + ')')) { const l = literalOf(a); if (l !== null) frags.push(l); }
  }
  return frags.filter((q) => /[A-Za-z]/.test(q));
}

const PUBLIC_LITERAL_RE = /^(?:pk_(?:live|test)_|pub_)/;
const PUBLIC_ENV_RE = /^(?:process\.env\.NEXT_PUBLIC_|import\.meta\.env\.VITE_|process\.env\.REACT_APP_|process\.env\.EXPO_PUBLIC_)/;

/** The value is PROVEN public by its own text: a publishable literal, a
 *  same-file constant holding one, or an env var inlined into the bundle. */
function provenPublic(expr, text) {
  const e = expr.trim();
  const lit = literalOf(e) ?? (/^[A-Za-z_$][\w$]*$/.test(e) ? constantValue(text, e) : null);
  return (lit !== null && PUBLIC_LITERAL_RE.test(lit)) || PUBLIC_ENV_RE.test(e);
}

/** 'secret' | 'plain' | 'opaque' for the stored value expression. */
function classifyValue(expr) {
  const e = expr.trim();
  // A flag or a number is no credential. Any other string is a literal value of
  // unknown meaning: under a credential-named key it is still a stored token
  // (a mock one, in a real app file), so it stays 'opaque', not 'plain'.
  const lit = literalOf(e);
  if (/^(?:-?\d[\d.]*|true|false|null|undefined)$/.test(e) || (lit !== null && /^(?:|true|false|1|0|null|-?\d+)$/.test(lit))) return 'plain';
  if (lit !== null) return 'opaque';
  const names = [];
  const props = /(?:^|[{,]\s*)([A-Za-z_$][\w$]*)\s*(?::|(?=[,}]))/g;
  let m;
  while ((m = props.exec(e)) !== null) names.push(m[1]);
  const path = /^[A-Za-z_$][\w$.?![\]'"]*$/.test(e) ? e.replace(/[?![\]'"]/g, '').split('.').slice(-1)[0] : null;
  if (path) names.push(path);
  const kinds = names.map(classifyName);
  if (kinds.includes('secret')) return 'secret';
  return kinds.includes('plain') && path ? 'plain' : 'opaque';
}

/** Is `recv` web storage, judged against names bound in this file? */
function isStorageReceiver(recv, aliases, strict) {
  const r = recv.replace(/\s+/g, '');
  if (/(?:^|\.)localforage$/i.test(r)) return true;
  if (new RegExp('^' + STORES.replace(/\\s\*/g, '') + '$').test(r)) return true;
  const last = r.split('.').pop();
  if (SECURE_NAME_RE.test(last)) return false;
  return aliases.has(last) || (!strict && WRAPPER_NAME_RE.test(last));
}

function storageAliases(masked) {
  const set = new Set();
  const re = new RegExp('(?<![\\w$])\\$*([A-Za-z_][\\w$]*)\\s*=\\s*(?:[^;\\n]*\\?\\s*)?' + STORES + '\\b', 'g');
  let m;
  while ((m = re.exec(masked)) !== null) set.add(m[1]);
  const lf = /(?<![\w$])\$*([A-Za-z_][\w$]*)\s*=\s*localforage\s*\.\s*createInstance\b/gi;
  while ((m = lf.exec(masked)) !== null) set.add(m[1]);
  return set;
}

function lineCol(text, idx) {
  const before = text.slice(0, idx);
  const line = before.split(/\r?\n/).length;
  return { line, column: idx - before.lastIndexOf('\n') };
}

function decide(keyExpr, valueExpr, text) {
  const key = resolveKey(keyExpr, text);
  // A CSRF/XSRF token is not a session credential (it sits in the DOM and page
  // JS echoes it into a header on purpose); the key's OWN text says which it is.
  if (words(key === null ? keyExpr : key).some((w) => w === 'csrf' || w === 'xsrf')) return { verdict: 'quiet', key };
  // A key built at run time is judged by its literal fragments: `${p}_token`
  // names a credential whatever the prefix is; `${p}_theme` names a preference.
  const frags = key === null ? keyFragments(keyExpr) : [];
  let keyKind = key === null ? 'unreadable' : classifyName(key);
  if (frags.length > 0) keyKind = classifyName(frags.join(' ')) === 'secret' ? 'secret' : 'plain';
  const valKind = classifyValue(valueExpr);
  if (provenPublic(valueExpr, text)) return { verdict: 'quiet', key };
  if (valKind === 'secret') return { verdict: 'fires', key };
  if (keyKind === 'secret' && valKind !== 'plain') return { verdict: 'fires', key };
  if (keyKind === 'unreadable' && valKind === 'opaque') return { verdict: 'not-checked', key };
  return { verdict: 'quiet', key };
}

function storeLabel(recv) {
  if (/session/i.test(recv)) return 'sessionStorage';
  if (/localforage/i.test(recv)) return 'localforage (IndexedDB)';
  if (recv === 'idb-keyval') return 'IndexedDB (idb-keyval)';
  return 'localStorage';
}

/** `{ a: v, 'b': w, c }` -> [[keyExpr, valueExpr], …] (shorthand: key = value = name). */
function objectEntries(body) {
  return splitArgs(body + ')').map((e) => {
    const m = /^(?:(['"`])([^'"`]+)\1|([A-Za-z_$][\w$]*))\s*(?::\s*([\s\S]+))?$/.exec(e);
    if (!m) return null;
    const name = m[2] ?? m[3];
    return [JSON.stringify(name), m[4] ?? name];
  }).filter(Boolean);
}

/** `[[k, v], [k2, v2]]` -> [[keyExpr, valueExpr], …]. */
function arrayPairs(body) {
  return splitArgs(body + ')').map((e) => {
    const inner = /^\[([\s\S]*)\]$/.exec(e.trim());
    const kv = inner ? splitArgs(inner[1] + ')') : [];
    return kv.length >= 2 ? [kv[0], kv[1]] : null;
  }).filter(Boolean);
}

/** idb-keyval bindings, only when the file imports the package. */
function idbKeyvalNames(text) {
  const names = { set: new Set(), setMany: new Set(), ns: new Set() };
  const re = /import\s+([^;]*?)\s+from\s+['"]idb-keyval['"]/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const ns = /\*\s+as\s+([\w$]+)/.exec(m[1]);
    if (ns) names.ns.add(ns[1]);
    for (const [, orig, local] of m[1].matchAll(/\b(setMany|set)\b(?:\s+as\s+([\w$]+))?/g)) names[orig].add(local || orig);
  }
  return names;
}

/**
 * Every write of a credential-looking value to web storage (localStorage,
 * sessionStorage, localforage, idb-keyval) in one file. Raw IndexedDB
 * `objectStore.put/add` is not judged: the key path lives in the store schema.
 * @returns {{writes: Array<{line:number,column:number,store:string,key:string|null}>, notChecked: number[]}} lines it could not decide
 */
function findWebStorageSecretWrites(text, rel) {
  const masked = maskSource(text, rel || 'x.js');
  const aliases = storageAliases(masked);
  const writes = [];
  const notChecked = [];
  const judge = (idx, store, keyExpr, valueExpr) => {
    const d = decide(keyExpr, valueExpr, text);
    if (d.verdict === 'not-checked') notChecked.push(lineCol(text, idx).line);
    else if (d.verdict === 'fires') writes.push({ ...lineCol(text, idx), store, key: d.key });
  };
  const record = (idx, recv, keyExpr, valueExpr, strict) => {
    if (isStorageReceiver(recv, aliases, strict)) judge(idx, storeLabel(recv), keyExpr, valueExpr);
  };
  const argsAt = (re) => splitArgs(text.slice(re.lastIndex, re.lastIndex + 4000));
  let m;
  const call = /([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*\.\s*(setItems?)\s*\(/g;
  while ((m = call.exec(masked)) !== null) {
    const args = argsAt(call);
    if (m[2] === 'setItem' && args.length >= 2) record(m.index, m[1], args[0], args[1]);
    const obj = m[2] === 'setItems' && /^\{([\s\S]*)\}$/.exec((args[0] || '').trim());
    if (obj && /localforage/i.test(m[1])) for (const [k, v] of objectEntries(obj[1])) judge(m.index, storeLabel(m[1]), k, v);
  }
  const idb = idbKeyvalNames(text);
  const bare = [...idb.set, ...idb.setMany].map((n) => n.replace(/\$/g, '\\$'));
  const nsAlt = [...idb.ns].map((n) => n.replace(/\$/g, '\\$'));
  const idbCall = bare.length + nsAlt.length
    ? new RegExp('(?:(?<![\\w$.])(' + (bare.join('|') || '(?!)') + ')|\\b(?:' + (nsAlt.join('|') || '(?!)') + ')\\s*\\.\\s*(set|setMany))\\s*\\(', 'g')
    : null;
  while (idbCall && (m = idbCall.exec(masked)) !== null) {
    const fn = m[1] || m[2];
    const many = idb.setMany.has(fn) || fn === 'setMany';
    const args = argsAt(idbCall);
    if (!many && args.length >= 2) judge(m.index, 'IndexedDB (idb-keyval)', args[0], args[1]);
    const arr = many && /^\[([\s\S]*)\]$/.exec((args[0] || '').trim());
    if (arr) for (const [k, v] of arrayPairs(arr[1])) judge(m.index, 'IndexedDB (idb-keyval)', k, v);
  }
  const assign = /([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*(?:\[\s*([^\]\n]+?)\s*\]|\.\s*([A-Za-z_$][\w$]*))\s*=(?![=>])\s*([^;\n]+)/g;
  while ((m = assign.exec(masked)) !== null) {
    const keyExpr = m[2] !== undefined ? text.slice(m.index + m[0].indexOf(m[2]), m.index + m[0].indexOf(m[2]) + m[2].length) : JSON.stringify(m[3]);
    const valueExpr = text.slice(m.index + m[0].length - m[4].length, m.index + m[0].length);
    record(m.index, m[1], keyExpr, valueExpr, true);
  }
  return { writes, notChecked };
}

module.exports = { findWebStorageSecretWrites, classifyName, classifyValue, provenPublic, words };

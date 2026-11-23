/**
 * Record identifiers that merely contain a credential word.
 *
 * `tokenId`, `token_id`, `apiTokenId` name the PRIMARY KEY of a credential row
 * (an `api_tokens.id` UUID), not the credential. Writing one into an audit row
 * or a log line says which token acted and discloses nothing that can be
 * presented. Names are judged by SEGMENTS (camelCase, snake_case words) and
 * only the LAST word decides: `id` or `uuid` makes a name a row id.
 *
 *   tokenId, token_id, apiTokenId, refreshTokenId, TOKEN_ID, secretId   row ids
 *   idToken, id_token (an OIDC ID token IS a credential)                NOT
 *   tokenIdSecret, tokenValue, rawToken, token, tokenHash, tokenid      NOT
 *
 * A name alone is not evidence, so a `key: value` pair is exempt only when the
 * VALUE is a row id too: a member chain whose last segment is a row id and
 * whose other words are clean. A word is a BEARER word when presenting what it
 * names grants access (password, session, cookie, bearer, credential, oauth,
 * access, jwt, authorization) or when it is not a stored row at all (env,
 * headers). The rule for a value chain (`req.session.id`, `process.env.X_ID`):
 *   - a non-final segment holding a bearer word, `token` or `secret` breaks it
 *     (`auth.bearer.id`, `auth.token.id`, `process.env.TOKEN_ID` fire); a plain
 *     root like `auth`, `ctx`, `row`, `record`, `req.body` stays clean, so the
 *     reported `auth.tokenId` is quiet;
 *   - the last segment may carry `token` / `secret` before its `id`
 *     (`auth.tokenId`, `row.secretId`) but not a bearer word
 *     (`req.sessionID`, `user.passwordResetId`, `x.accessTokenId` fire).
 * A request-supplied body / query / params id is still an id and stays quiet;
 * `cookies` and `headers` are bearer-bearing and fire.
 * Shorthand `{ tokenId }` and a bare `tokenId` argument have no visible value,
 * so they are judged by the name alone and stay quiet. A spread of an object
 * whose name says credential (`...auth`, `...creds`, `...session`) serializes
 * its secrets and fires on its own evidence; `...row` does not.
 *
 * Linear by construction: one forward pass splits the text at brackets and
 * commas (strings skipped as atoms), then each item is parsed by index with no
 * backtracking. No regex here touches an unbounded whitespace run.
 */
'use strict';

const WORD_RE = /[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g;
const BEARER = new Set(['password', 'passwd', 'pwd', 'session', 'cookie', 'cookies', 'bearer', 'credential', 'credentials', 'cred', 'creds', 'oauth', 'access', 'jwt', 'authorization', 'env', 'headers', 'header']);
const SECRETISH = new Set(['token', 'secret']);
// Headers and env are not here: `[...response.headers]` is a log line, not a credential dump
// (hackathon-starter controllers/api.js:275, measured).
const SPREAD_CRED = new Set([...[...BEARER].filter((x) => x !== 'env' && x !== 'headers' && x !== 'header'), 'token', 'secret', 'auth']);
const SENSITIVE_WORD_RE = /password|secret|token/i;

const isIdStart = (c) => /[A-Za-z_$]/.test(c);
const isIdPart = (c) => /[\w$]/.test(c);
const isSpace = (c) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v';

function words(name) {
  return (String(name).match(WORD_RE) || []).map((w) => w.toLowerCase());
}

/** True when `name`'s last word is `id` or `uuid`. */
function isRowIdName(name) {
  const w = words(name);
  const last = w[w.length - 1];
  return last === 'id' || last === 'uuid';
}

/** A row-id name that carries no bearer word before its `id` (`passwordResetId`, `sessionID` do). */
function isCleanRowIdName(name) {
  const w = words(name);
  return isRowIdName(name) && !w.slice(0, -1).some((x) => BEARER.has(x));
}

/** `a.b?.c` pieces, or null when the text is not exactly one member chain. */
function parseChain(text) {
  const segs = [];
  let i = 0;
  const n = text.length;
  for (;;) {
    while (i < n && isSpace(text[i])) i += 1;
    if (i >= n || !isIdStart(text[i])) return null;
    const s = i;
    while (i < n && isIdPart(text[i])) i += 1;
    segs.push(text.slice(s, i));
    while (i < n && isSpace(text[i])) i += 1;
    if (i >= n) return segs;
    if (text[i] === '?' && text[i + 1] === '.') i += 2;
    else if (text[i] === '.') i += 1;
    else return null;
  }
}

/** A chain that is a row id by the rule in the header comment. */
function isRowIdChainSegs(segs) {
  if (!segs || !isCleanRowIdName(segs[segs.length - 1])) return false;
  return !segs.slice(0, -1).some((s) => words(s).some((x) => BEARER.has(x) || SECRETISH.has(x)));
}

/**
 * `auth.tokenId ?? null`: a trailing fallback to the literal null or undefined adds no
 * value of its own, so the row id left of it is what is judged. Only the LAST `??` / `||`
 * is read and only a bare null / undefined tail is dropped, so `a ?? b.token` and
 * `a ?? null ?? b` keep their whole text and are judged as the chain they are (not one).
 */
function withoutAbsentFallback(text) {
  const at = Math.max(text.lastIndexOf('??'), text.lastIndexOf('||'));
  if (at < 0) return text;
  const tail = text.slice(at + 2).trim();
  return tail === 'null' || tail === 'undefined' ? text.slice(0, at) : text;
}

function isRowIdChain(text) {
  return isRowIdChainSegs(parseChain(withoutAbsentFallback(text)));
}

function isUuidLiteral(v) {
  if (v.length !== 38 || v[0] !== v[37] || !'\'"`'.includes(v[0])) return false;
  return /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(v.slice(1, 37));
}

/** `{key, value}` of a `key: value` item, or null. Value is trimmed. */
function splitPair(item) {
  let i = 0;
  const n = item.length;
  while (i < n && isSpace(item[i])) i += 1;
  let key;
  if (item[i] === '"' || item[i] === "'" || item[i] === '`') {
    const q = item[i];
    const e = item.indexOf(q, i + 1);
    if (e < 0) return null;
    key = item.slice(i + 1, e);
    i = e + 1;
  } else {
    const s = i;
    while (i < n && isIdPart(item[i])) i += 1;
    key = item.slice(s, i);
  }
  while (i < n && isSpace(item[i])) i += 1;
  if (!key || item[i] !== ':') return null;
  return { key, value: item.slice(i + 1).trim() };
}

/** True when this item is a credential-free row id and can be left out. */
function itemIsRowId(raw) {
  const item = raw.trim();
  if (!item) return false;
  if (item.startsWith('...')) return false;
  const pair = splitPair(item);
  if (pair) {
    if (!isCleanRowIdName(pair.key)) return false;
    return isUuidLiteral(pair.value) || isRowIdChain(pair.value);
  }
  const segs = parseChain(withoutAbsentFallback(item));
  return !!segs && isRowIdChainSegs(segs);
}

/** Does this item spread an object whose name says credential? */
function itemSpreadsCredential(raw) {
  const item = raw.trim();
  if (!item.startsWith('...')) return false;
  const segs = parseChain(item.slice(3));
  return !!segs && segs.some((s) => words(s).some((x) => SPREAD_CRED.has(x)));
}

/** Split at brackets and commas; strings are atoms. One forward pass. */
function items(text) {
  const out = [];
  let start = 0;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === '"' || c === "'" || c === '`') {
      i += 1;
      while (i < n && text[i] !== c) i += text[i] === '\\' ? 2 : 1;
      i += 1;
    } else if (c === '{' || c === '}' || c === '[' || c === ']' || c === '(' || c === ')' || c === ',') {
      out.push(text.slice(start, i));
      i += 1;
      start = i;
    } else i += 1;
  }
  out.push(text.slice(start));
  return out;
}

/** `args` with every row-id item left out; what remains is judged for credential words. */
function withoutRowIds(args) {
  return items(String(args)).filter((it) => !itemIsRowId(it)).join(' ');
}

/** The rule's question: does this call's argument text name a credential? */
function namesCredential(args) {
  const parts = items(String(args));
  return parts.some((it) => itemSpreadsCredential(it))
    || SENSITIVE_WORD_RE.test(parts.filter((it) => !itemIsRowId(it)).join(' '));
}

module.exports = { isRowIdName, isRowIdChain, withoutRowIds, namesCredential };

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
const SENSITIVE_WORD_RE = /password|secret|token|api[_-]?key/i;
const LEGACY_SENSITIVE_RE = /password|secret|token/i;
const API_KEY_WORD_RE = /api[_-]?key/i;
const SAFE_TRANSFORM_WORDS = new Set([
  'boolean', 'mask', 'masked', 'redact', 'redacted', 'sanitize', 'sanitized',
  'obfuscate', 'censor', 'scrub', 'anonymize', 'anonymise',
  'hash', 'hashed', 'digest', 'fingerprint', 'truncate', 'elide',
]);
const API_KEY_BOOL_PREFIX = new Set([
  'has', 'is', 'with', 'without', 'require', 'requires', 'need', 'needs',
  'use', 'uses', 'using', 'allow', 'allows', 'enable', 'enabled', 'disable', 'disabled',
  'missing', 'valid', 'invalid', 'check', 'verify', 'no', 'show', 'hide',
]);
const API_KEY_META_SUFFIX = new Set([
  'configured', 'present', 'exists', 'set', 'enabled', 'disabled', 'required', 'optional',
  'valid', 'invalid', 'missing', 'provided', 'available', 'active', 'revoked', 'expired',
  'verified', 'empty', 'ok', 'ready', 'loaded', 'found', 'matched',
  'prefix', 'suffix', 'last', 'last4', 'hint', 'preview', 'masked', 'redacted',
  'fingerprint', 'hash', 'hashed', 'digest', 'sha', 'sha256', 'sha512', 'checksum',
  'count', 'length', 'len', 'size', 'name', 'label', 'title', 'description',
  'type', 'kind', 'scope', 'scopes', 'role', 'roles', 'status', 'state', 'mode',
  'source', 'provider', 'header', 'param', 'query', 'field', 'var',
  'created', 'updated', 'expires', 'rotated', 'used', 'at', 'date', 'time', 'age', 'ttl',
  'version', 'index', 'tier', 'plan', 'owner', 'error', 'err', 'msg', 'message', 'reason', 'code',
]);
const REDACTED_LITERAL_RE = /^(?:\[?redacted\]?|<redacted>|\*+|x{3,}|\[?masked\]?|<masked>|\[?hidden\]?|<hidden>|\[?omitted\]?|<omitted>|\*{2,}.{0,8}|.{0,8}\*{3,})$/i;

function isIdStartCode(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
}
function isIdPartCode(code) {
  return isIdStartCode(code) || (code >= 48 && code <= 57);
}
function isSpaceCode(code) {
  return code === 32 || (code >= 9 && code <= 13);
}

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
    while (i < n && isSpaceCode(text.charCodeAt(i))) i += 1;
    if (i >= n || !isIdStartCode(text.charCodeAt(i))) return null;
    const s = i;
    while (i < n && isIdPartCode(text.charCodeAt(i))) i += 1;
    segs.push(text.slice(s, i));
    while (i < n && isSpaceCode(text.charCodeAt(i))) i += 1;
    if (i >= n) return segs;
    const ch = text.charCodeAt(i);
    if (ch === 63 && text.charCodeAt(i + 1) === 46) i += 2;
    else if (ch === 46) i += 1;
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
  while (i < n && isSpaceCode(item.charCodeAt(i))) i += 1;
  let key;
  const c0 = item.charCodeAt(i);
  if (c0 === 34 || c0 === 39 || c0 === 96) {
    const e = item.indexOf(item[i], i + 1);
    if (e < 0) return null;
    key = item.slice(i + 1, e);
    i = e + 1;
  } else {
    const s = i;
    while (i < n && isIdPartCode(item.charCodeAt(i))) i += 1;
    key = item.slice(s, i);
  }
  while (i < n && isSpaceCode(item.charCodeAt(i))) i += 1;
  if (!key || item.charCodeAt(i) !== 58) return null;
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

function isSafeTransformName(name) {
  const w = words(name);
  for (let i = 0; i < w.length; i += 1) {
    if (SAFE_TRANSFORM_WORDS.has(w[i])) return true;
    if (w[i] === 'sha' && (w[i + 1] === '256' || w[i + 1] === '512' || w[i + 1] === '1')) return true;
    if (w[i] === 'md' && w[i + 1] === '5') return true;
  }
  return false;
}

function isPlainStringLiteral(v) {
  if (v.length < 2) return false;
  const q = v.charCodeAt(0);
  if ((q !== 34 && q !== 39 && q !== 96) || v.charCodeAt(v.length - 1) !== q) return false;
  for (let i = 1; i < v.length - 1; i += 1) {
    const ch = v.charCodeAt(i);
    if (ch === 92) { i += 1; continue; }
    if (ch === q) return false;
    if (q === 96 && ch === 36 && v.charCodeAt(i + 1) === 123) return false;
  }
  return true;
}

/** True when an identifier names non-secret apiKey metadata or a boolean flag
 *  (`hasApiKey`, `apiKeyPrefix`, `apiKeyHash`, `apiKeyConfigured`, `apiKeyLast4`).
 *  Row ids (`apiKeyId`) stay with `itemIsRowId` so their value rules stay strict. */
function isSafeApiKeyMetaName(name) {
  const w = words(name);
  if (!w.length || w.some((x) => BEARER.has(x) || SECRETISH.has(x))) return false;
  let apiIdx = -1;
  let endIdx = -1;
  for (let i = 0; i < w.length; i += 1) {
    if (w[i] === 'apikey') { apiIdx = i; endIdx = i; break; }
    if (w[i] === 'api' && w[i + 1] === 'key') { apiIdx = i; endIdx = i + 1; break; }
  }
  if (apiIdx < 0) return false;
  const after = w.slice(endIdx + 1);
  if (after.length === 0) {
    return apiIdx > 0 && API_KEY_BOOL_PREFIX.has(w[apiIdx - 1]);
  }
  const last = after[after.length - 1];
  if (API_KEY_META_SUFFIX.has(last)) return true;
  if (after.length >= 2) {
    const prev = after[after.length - 2];
    if ((prev === 'last' && last === '4') || (prev === 'sha' && (last === '256' || last === '512')) || (prev === 'md' && last === '5')) return true;
  }
  return false;
}

/** A member chain ending in safe apiKey metadata or `.length`, with no bearer/secretish prefix. */
function isSafeApiKeyMetaChain(text) {
  const segs = parseChain(withoutAbsentFallback(text));
  if (!segs) return false;
  const last = segs[segs.length - 1];
  if (segs.slice(0, -1).some((s) => words(s).some((x) => BEARER.has(x) || SECRETISH.has(x)))) return false;
  return last === 'length' || isSafeApiKeyMetaName(last);
}

/** Matching `)` index for a safe transform call starting at `openIdx`, or -1 if callee is not safe. */
function safeCallClose(text, start, openIdx) {
  let k = openIdx - 1;
  while (k >= start && isSpaceCode(text.charCodeAt(k))) k -= 1;
  const endId = k + 1;
  while (k >= start && isIdPartCode(text.charCodeAt(k))) k -= 1;
  const callee = text.slice(k + 1, endId);
  if (!callee || !isSafeTransformName(callee)) return -1;
  const n = text.length;
  let depth = 1;
  let j = openIdx + 1;
  while (j < n && depth > 0) {
    const ch = text.charCodeAt(j);
    if (ch === 34 || ch === 39 || ch === 96) {
      j += 1;
      while (j < n) {
        const c = text.charCodeAt(j);
        if (c === ch) break;
        j += c === 92 ? 2 : 1;
      }
    } else if (ch === 40) {
      depth += 1;
    } else if (ch === 41) {
      depth -= 1;
      if (depth === 0) return j;
    }
    j += 1;
  }
  return n;
}

/** True when `rawVal` is a single call to a safe masking/redacting/hashing/boolean function. */
function isSafeTransformCall(rawVal) {
  const v = rawVal.trim();
  const open = v.indexOf('(');
  if (open <= 0 || v.charCodeAt(v.length - 1) !== 41) return false;
  if (!parseChain(v.slice(0, open))) return false;
  return safeCallClose(v, 0, open) === v.length - 1;
}

/** True when `rawVal` is provably safe to serialize under an apiKey field (redacted, masked, boolean, absent). */
function isSafeApiKeyValue(rawVal, depth = 0) {
  const v = withoutAbsentFallback(rawVal).trim();
  if (!v) return false;
  if (v === 'null' || v === 'undefined' || v === 'true' || v === 'false') return true;
  if (/^-?\d+(?:\.\d+)?$/.test(v)) return true;
  if (isPlainStringLiteral(v)) {
    const inner = v.slice(1, -1).trim();
    return inner === '' || (inner.length <= 64 && REDACTED_LITERAL_RE.test(inner));
  }
  if (v.charCodeAt(0) === 33) {
    let i = 0;
    while (i < v.length && v.charCodeAt(i) === 33) i += 1;
    return !!parseChain(v.slice(i));
  }
  if (isSafeTransformCall(v)) return true;
  if (/^typeof\s+/.test(v)) {
    const m = /^typeof\s+([A-Za-z_$][\w$.?]*)\s*[!=]==?\s*['"][a-z]+['"]$/.exec(v);
    if (m && parseChain(m[1])) return true;
  }
  const cmp = /^([A-Za-z_$][\w$.?]*)\s*(?:===?|!==?)\s*(null|undefined|''|""|true|false)$/.exec(v);
  if (cmp && parseChain(cmp[1])) return true;
  const lenCmp = /^([A-Za-z_$][\w$.?]*)\.length\s*(?:>=?|<=?|===?|!==?)\s*\d+$/.exec(v);
  if (lenCmp && parseChain(lenCmp[1])) return true;
  if (depth === 0) {
    let pDepth = 0;
    let qIdx = -1;
    let cIdx = -1;
    for (let i = 0; i < v.length; i += 1) {
      const ch = v.charCodeAt(i);
      if (ch === 34 || ch === 39 || ch === 96) {
        i += 1;
        while (i < v.length) {
          const c = v.charCodeAt(i);
          if (c === ch) break;
          i += c === 92 ? 2 : 1;
        }
      } else if (ch === 40 || ch === 91 || ch === 123) pDepth += 1;
      else if (ch === 41 || ch === 93 || ch === 125) pDepth -= 1;
      else if (pDepth === 0 && ch === 63 && v.charCodeAt(i + 1) !== 46 && v.charCodeAt(i + 1) !== 63 && qIdx < 0) qIdx = i;
      else if (pDepth === 0 && ch === 58 && qIdx >= 0 && cIdx < 0) { cIdx = i; break; }
    }
    if (qIdx > 0 && cIdx > qIdx) {
      return isSafeApiKeyValue(v.slice(qIdx + 1, cIdx), 1) && isSafeApiKeyValue(v.slice(cIdx + 1), 1);
    }
  }
  return false;
}

/** True when a non-legacy item touching `apiKey` is a quiet neighbour (safe metadata, redacted, masked, boolean, prose). */
function itemIsSafeApiKey(raw) {
  const item = raw.trim();
  if (!item || item.startsWith('...')) return false;
  const pair = splitPair(item);
  if (pair) {
    if (LEGACY_SENSITIVE_RE.test(pair.key)) return false;
    if (API_KEY_WORD_RE.test(pair.key)) {
      if (isSafeApiKeyMetaName(pair.key)) {
        if (LEGACY_SENSITIVE_RE.test(pair.value)) return false;
        if (isSafeApiKeyValue(pair.value) || isPlainStringLiteral(pair.value)) return true;
        if (API_KEY_WORD_RE.test(pair.value)) return isSafeApiKeyMetaChain(pair.value) || isRowIdChain(pair.value);
        const segs = parseChain(withoutAbsentFallback(pair.value));
        if (segs) return !segs.some((s) => words(s).some((x) => BEARER.has(x) || SECRETISH.has(x)));
        return !/\b(?:process\.env|req\.(?:headers|cookies|session))\b/.test(pair.value);
      }
      return isSafeApiKeyValue(pair.value);
    }
    if (LEGACY_SENSITIVE_RE.test(pair.value)) return false;
    if (isPlainStringLiteral(pair.value) || isSafeApiKeyValue(pair.value)) return true;
    return isSafeApiKeyMetaChain(pair.value) || isRowIdChain(pair.value);
  }
  if (LEGACY_SENSITIVE_RE.test(item)) return false;
  if (isPlainStringLiteral(item) || isSafeApiKeyValue(item)) return true;
  return isSafeApiKeyMetaChain(item);
}

/** Split at brackets and commas; strings and safe transform calls are atoms. One forward pass. */
function items(text) {
  const out = [];
  let start = 0;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const code = text.charCodeAt(i);
    if (code === 34 || code === 39 || code === 96) {
      i += 1;
      while (i < n) {
        const ch = text.charCodeAt(i);
        if (ch === code) break;
        i += ch === 92 ? 2 : 1;
      }
      i += 1;
    } else if (code === 40) {
      const close = safeCallClose(text, start, i);
      if (close >= 0) {
        i = close + 1;
      } else {
        if (i > start) out.push(text.slice(start, i));
        i += 1;
        start = i;
      }
    } else if (code === 123 || code === 125 || code === 91 || code === 93 || code === 41 || code === 44) {
      if (i > start) out.push(text.slice(start, i));
      i += 1;
      start = i;
    } else {
      i += 1;
    }
  }
  if (start < n) out.push(text.slice(start));
  return out;
}

/** `args` with every row-id item left out; what remains is judged for credential words. */
function withoutRowIds(args) {
  return items(String(args)).filter((it) => !itemIsRowId(it)).join(' ');
}

/** The rule's question: does this call's argument text name a credential? */
function namesCredential(args) {
  const raw = String(args);
  const hasSpread = raw.includes('...');
  const hasSensitive = SENSITIVE_WORD_RE.test(raw);
  if (!hasSpread && !hasSensitive) return false;
  const parts = items(raw);
  for (let i = 0; i < parts.length; i += 1) {
    const it = parts[i];
    if (hasSpread && it.includes('...') && itemSpreadsCredential(it)) return true;
    if (hasSensitive && SENSITIVE_WORD_RE.test(it) && !itemIsRowId(it) && !itemIsSafeApiKey(it)) return true;
  }
  return false;
}

module.exports = { isRowIdName, isRowIdChain, withoutRowIds, namesCredential };

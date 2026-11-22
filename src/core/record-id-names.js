/**
 * Record identifiers that merely contain a credential word.
 *
 * `tokenId`, `token_id`, `apiTokenId` name the PRIMARY KEY of a credential row
 * (an `api_tokens.id` UUID), not the credential. Writing one into an audit row
 * or a log line says which token acted and discloses nothing that can be
 * presented. The words are judged by SEGMENTS (camelCase, snake_case), and
 * only the LAST segment decides: `id` or `uuid` makes a name a row id.
 *
 *   tokenId, token_id, apiTokenId, refreshTokenId, TOKEN_ID   row ids
 *   idToken, id_token (an OIDC ID token IS a credential)      NOT row ids
 *   tokenIdSecret, tokenValue, rawToken, token, tokenHash     NOT row ids
 *
 * A name alone is not evidence, so a `key: value` pair is exempt only when the
 * VALUE is also a row id (`tokenId: auth.tokenId`, `token_id: row.id`, a UUID
 * literal): `tokenId: rawToken` and `tokenId: req.headers.authorization` still
 * read as the credential they carry. A chain with a credential word before its
 * last segment (`auth.token.id`) is not trusted either. `sessionId` / `sid`
 * are bearer secrets and are never row ids here.
 */
'use strict';

const WORD_RE = /[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g;
const IDENT = '[A-Za-z_$][\\w$]*';
const CHAIN = `${IDENT}(?:\\s*\\??\\.\\s*${IDENT})*`;
const CRED_RE = /password|secret|token/i;
const UUID_LITERAL = '[\'"`][0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}[\'"`]';

/** True when `name`'s last word is `id` or `uuid`. */
function isRowIdName(name) {
  const words = String(name).match(WORD_RE);
  if (!words || words.length < 1) return false;
  const last = words[words.length - 1].toLowerCase();
  return last === 'id' || last === 'uuid';
}

/** A member chain that ends in a row id and names no credential before it. */
function isRowIdChain(chain) {
  const segs = chain.split(/\s*\??\.\s*/);
  const last = segs[segs.length - 1];
  if (!isRowIdName(last)) return false;
  return !segs.slice(0, -1).some((s) => CRED_RE.test(s));
}

const PAIR_RE = new RegExp(`(["'\`]?)(${IDENT})\\1\\s*:\\s*(${CHAIN}|${UUID_LITERAL})(?=\\s*[,})\\]]|\\s*$)`, 'g');
const SHORTHAND_RE = new RegExp(`(?<=[{,]\\s*)(${IDENT})(?=\\s*[,}])`, 'g');
const WHOLE_RE = new RegExp(`^\\s*(${CHAIN})\\s*$`);

/**
 * `args` with every row-id pair, shorthand and bare row-id argument blanked,
 * so a credential-word test on the result judges only what could be a secret.
 */
function withoutRowIds(args) {
  let out = String(args);
  const whole = WHOLE_RE.exec(out);
  if (whole && isRowIdChain(whole[1])) return '';
  out = out.replace(PAIR_RE, (all, _q, key, val) => {
    if (!isRowIdName(key)) return all;
    if (/^['"`]/.test(val) || isRowIdChain(val)) return ' ';
    return all;
  });
  out = out.replace(SHORTHAND_RE, (all, name) => (isRowIdName(name) ? ' ' : all));
  return out;
}

module.exports = { isRowIdName, isRowIdChain, withoutRowIds };

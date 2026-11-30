'use strict';
/**
 * Credential values inside connection URLs, moved out of src/modules/secrets.js
 * unchanged (G11: a file over 500 lines must not grow), plus the one judgement
 * added with the RealVuln holdout fix: a URL with no `@` whose host and port are
 * all `${...}` expansions has no userinfo to leak.
 */
const { isPlaceholderValue, resolveExpansions } = require('./secret-value-shape');

const DB_URL_PARTS_RE = /^[a-z][a-z0-9+.-]*:\/\/(?:([^:@/?#]*)(?::([^@/?#]*))?@)?(\[[^\]]+\]|[^:/?#]+)/i;
const LOOPBACK_HOST_RE = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|::1)$/i;
const QUERY_PASSWORD_PARAM_RE = /(?:password|passwd|pwd|pass)$/i;

function safeDecode(text) {
  try { return decodeURIComponent(String(text).replace(/\+/g, ' ')); } catch { return String(text); }
}

/**
 * True when the URL's query string carries a password parameter whose value
 * is a real literal: not empty, not a reference, not wholly a stand-in. A
 * `?password=...` credential is a credential whatever the userinfo says.
 * Parameter names are URL-decoded first (`pass%77ord`) and any name ENDING in
 * password / passwd / pwd / pass counts (`sslpassword`).
 * @param {string} url
 * @returns {boolean}
 */
function queryCarriesPassword(url) {
  const q = String(url).split('?')[1];
  if (!q) return false;
  for (const pair of q.split(/[&;#]/)) {
    const eq = pair.indexOf('=');
    if (eq < 0 || !QUERY_PASSWORD_PARAM_RE.test(safeDecode(pair.slice(0, eq)))) continue;
    const v = pair.slice(eq + 1);
    if (/^%s$/.test(v) || isPlaceholderValue(safeDecode(v))) continue;
    return true;
  }
  return false;
}

/**
 * A Database URL with its credential VALUES taken out (expansions resolved,
 * the userinfo password and every password-named query value removed), so the
 * generic "this match contains a stand-in word" gate judges the host and
 * path only. The credential itself is judged whole by
 * `_databaseUrlIsPlaceholder`: `changeme2024!` contains a stand-in word and
 * is still a password.
 * @param {string} url
 * @returns {string}
 */
function urlWithoutCredentialValues(url) {
  const [head, query = ''] = resolveExpansions(url).split('?');
  const bare = head.replace(/(\/\/[^:@/\s]*):[^@/\s]*@/, '$1@');
  const kept = query.split(/[&;#]/).filter((pair) => {
    const eq = pair.indexOf('=');
    return eq < 0 || !QUERY_PASSWORD_PARAM_RE.test(safeDecode(pair.slice(0, eq)));
  });
  return kept.length ? `${bare}?${kept.join('&')}` : bare;
}

/**
 * True when `url` (no `@`) names only a host, a port and a path once every
 * `${HOST}:${PORT}` expansion is resolved (a port expansion read as a number).
 * @param {string} url
 * @returns {boolean}
 */
function urlNamesOnlyExpansions(url) {
  if (!url.includes('${') || url.includes('@')) return false;
  const flat = resolveExpansions(url).replace(/:\$\{X\}/g, ':0').replace(/\$\{X\}/g, 'x');
  return /^[a-z][a-z0-9+.-]*:\/\/[^@:/?#\s]+(?::\d+)?(?:[/?#]|$)/i.test(flat);
}

module.exports = { DB_URL_PARTS_RE, LOOPBACK_HOST_RE, queryCarriesPassword, urlWithoutCredentialValues, urlNamesOnlyExpansions };

'use strict';

/**
 * A repository URL a person typed or a client posted, understood by exact host
 * (AUDIT-4): ONE definition for the admin Repo Scan tab and the scan route, so
 * the tab can never reject an address the route accepts, and neither can match
 * a host name as a substring of a path or a longer label.
 *
 * Both git hosts are first-class (CLAUDE.md: a host-specific feature ships with
 * its twin). Pure CommonJS: the client tab and the server route import it.
 */

const HOSTS = Object.freeze({
  'github.com': 'github',
  'www.github.com': 'github',
  // The git host was renamed Gluecron -> Merjax (2026-11-10); both names are the same host,
  // matched by exact hostname. The host value stays 'gluecron' (a stored value).
  'merjax.com': 'gluecron',
  'www.merjax.com': 'gluecron',
  'gluecron.com': 'gluecron',
  'www.gluecron.com': 'gluecron',
});
/** The exact hostnames a paid binding may name for each host value (a binding is made from the same URL). */
const BOUND_HOSTS = Object.freeze({ github: ['github.com'], gluecron: ['merjax.com', 'gluecron.com'] });
const SEGMENT = /^[A-Za-z0-9._-]{1,100}$/;

/**
 * The ONE rule for an address typed without a scheme (checkout accepts and stores
 * "github.com/acme/widgets" as typed): prefix https://. paid-session.js binds with the
 * same helper, so the binding and the scan can never read one string two ways.
 * A schemeless address must start with a bare host token (letters, digits, dots,
 * hyphens, optional :port) followed by / ? # or the end: userinfo ("a@github.com/..."),
 * the scp form ("git@github.com:a/b"), a leading "//" and backslashes are not addresses.
 * @param {unknown} raw
 * @returns {string | null} an absolute URL string, or null when it is not an address
 */
function withScheme(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return s;
  return /^[A-Za-z0-9.-]+(:\d+)?([/?#]|$)/.test(s) ? `https://${s}` : null;
}

/**
 * @param {unknown} raw
 * @returns {{ host: 'github' | 'gluecron', owner: string, repo: string } | null}
 */
function parseHostedRepoUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 300) return null;
  const full = withScheme(raw);
  if (full === null) return null;
  let url;
  try { url = new URL(full); } catch { return null; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  // The host decides which platform is read and which credential is sent: no
  // userinfo (`https://gluecron.com@github.com/o/r`) and no explicit port.
  if (url.username || url.password || url.port) return null;
  const host = HOSTS[url.hostname.toLowerCase()];
  if (!host) return null;
  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length < 2) return null;
  const owner = segments[0];
  const repo = segments[1].replace(/\.git$/i, '');
  if (!SEGMENT.test(owner) || !SEGMENT.test(repo) || owner === '.' || owner === '..' || repo === '.' || repo === '..') return null;
  return { host, owner, repo };
}

/**
 * Does a paid session's bound target host name the same platform as a parsed URL's host value?
 * Exact hostnames only (BOUND_HOSTS), never a suffix.
 * @param {'github' | 'gluecron'} host
 * @param {unknown} boundHost
 * @returns {boolean}
 */
function boundHostMatches(host, boundHost) {
  const names = BOUND_HOSTS[host];
  return Array.isArray(names) && typeof boundHost === 'string' && names.includes(boundHost);
}

module.exports = { parseHostedRepoUrl, withScheme, boundHostMatches };

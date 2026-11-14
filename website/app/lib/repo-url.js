'use strict';

/**
 * URL -> { host, owner, repo }: the ONE place a repository URL becomes a host
 * decision for a scan (Doctrine 4, 5). The host decides which platform is read
 * and which credential is sent, so the match is on the parsed hostname, never on
 * a substring of the text: `https://github.com/gluecron.com/x/y` is GitHub, and
 * `https://evil.test/gluecron.com/o/r` is nothing.
 *
 * Accepted: http(s) (the queue's own recogniser, scan-worker.js isGitRepoUrl,
 * accepts both; reads go over our own HTTPS API calls whatever the scheme says)
 * or a scheme-less `host/owner/repo` (the checkout accepts any text containing
 * the host name, so paid scans can arrive that way). The hostname must equal,
 * after lower-casing and one trailing dot, a domain from scan-history-store's
 * SCAN_HOSTS (`www.` is allowed for GitHub only, as isGitRepoUrl allows it).
 * The path must be exactly /owner/repo, optional `.git`, optional trailing slash.
 * Rejected: ssh / git / scp-style forms, userinfo, any port, extra path segments,
 * encoded or `..` segments. A rejected URL is invalid, never guessed at.
 */

const { hostDomainOf } = require('./scan-history-store');

const DOMAINS = { github: hostDomainOf('github'), gluecron: hostDomainOf('gluecron') };
const SEGMENT = /^[A-Za-z0-9._-]+$/;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

function hostKindOf(hostname) {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  if (h === DOMAINS.gluecron) return 'gluecron';
  if (h === DOMAINS.github || h === `www.${DOMAINS.github}`) return 'github';
  return null;
}

function segmentOk(s) {
  return SEGMENT.test(s) && s !== '.' && s !== '..' && s.toLowerCase() !== '.git';
}

function parse(raw, exact) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || text.length > 300) return null;
  let u;
  try { u = new URL(SCHEME.test(text) ? text : `https://${text}`); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password || u.port) return null;
  const host = hostKindOf(u.hostname);
  if (!host) return null;
  const m = exact
    ? u.pathname.match(/^\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/)
    : u.pathname.match(/^\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/.*)?$/);
  if (!m || !segmentOk(m[1]) || !segmentOk(m[2])) return null;
  return { host, owner: m[1], repo: m[2] };
}

/**
 * The strict form: path exactly /owner/repo.
 * @param {unknown} raw
 * @returns {{host:'github'|'gluecron', owner:string, repo:string}|null}
 */
function parseHostedRepoUrl(raw) {
  return parse(raw, true);
}

/**
 * The link form, for a page the visitor copied from the browser
 * (`/owner/repo/tree/main`, `/owner/repo/issues/3`): the same hostname and
 * segment rules, but the path may continue after owner/repo. The host is still
 * the parsed hostname, never a substring, and owner/repo are the first two
 * segments. Not for stored URLs or anything the worker re-parses: those use the
 * strict form.
 * @param {unknown} raw
 * @returns {{host:'github'|'gluecron', owner:string, repo:string}|null}
 */
function parseHostedRepoLink(raw) {
  return parse(raw, false);
}

module.exports = { parseHostedRepoUrl, parseHostedRepoLink };

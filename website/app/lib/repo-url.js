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
  'gluecron.com': 'gluecron',
  'www.gluecron.com': 'gluecron',
});
const SEGMENT = /^[A-Za-z0-9._-]{1,100}$/;

/**
 * @param {unknown} raw
 * @returns {{ host: 'github' | 'gluecron', owner: string, repo: string } | null}
 */
function parseHostedRepoUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 300) return null;
  let url;
  try { url = new URL(raw.trim()); } catch { return null; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const host = HOSTS[url.hostname.toLowerCase()];
  if (!host) return null;
  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length < 2) return null;
  const owner = segments[0];
  const repo = segments[1].replace(/\.git$/i, '');
  if (!SEGMENT.test(owner) || !SEGMENT.test(repo) || owner === '.' || owner === '..' || repo === '.' || repo === '..') return null;
  return { host, owner, repo };
}

module.exports = { parseHostedRepoUrl };

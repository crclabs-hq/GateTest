'use strict';

/**
 * Where the home hero's one box sends what the visitor typed — the ONE
 * definition (onboarding audit 2026-10-08, docs/onboarding-audit/05-synthesis.md
 * §2 and §3, PR 1b). The box and its example chips both call it.
 *
 *   a public GitHub repository -> /playground?repo=https://github.com/<owner>/<repo>
 *   any other public website   -> /web?url=<the URL>
 *   anything else              -> one sentence saying why; nothing starts
 *
 * Both destinations start the scan on arrival (/playground reads ?repo=,
 * UrlScanFlow on /web reads ?url=). The servers validate again; this only
 * decides the door and refuses what neither door can scan.
 *
 * Pure (no DOM, no fetch) and CommonJS, so tests/hero-target.test.js runs it
 * on plain Node with no TypeScript loader and nothing to skip.
 */

const GITHUB_HOSTS = new Set(['github.com', 'www.github.com']);
// Repository URLs on git hosts the free scan cannot read yet. Their home
// pages are still websites and go to /web like any other.
const OTHER_GIT_HOSTS = new Set([
  'gitlab.com', 'www.gitlab.com', 'bitbucket.org', 'www.bitbucket.org', 'merjax.com', 'www.merjax.com', 'gluecron.com', 'www.gluecron.com',
]);
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;
// "owner/repo" typed without a host. The owner may not contain a dot, so
// "example.com/blog" is never mistaken for a repository.
const SHORTHAND = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/;
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

const REASONS = Object.freeze({
  empty: 'Enter a repository or website URL.',
  unparseable: 'That is not a URL. Try github.com/owner/repo or https://your-site.',
  scheme: 'Only http and https addresses can be scanned.',
  'repo-missing': 'Add the repository name: github.com/owner/repo.',
  'other-host': 'Only public GitHub repositories scan here today. For other git hosts, run the CLI in your clone.',
  'not-public': 'Use a public address, like https://example.com.',
});

/** @param {string} owner @param {string} repo */
function repoTarget(owner, repo) {
  const name = repo.replace(/\.git$/i, '');
  if (!OWNER.test(owner) || !REPO.test(name) || name === '.' || name === '..') return invalid('repo-missing');
  const url = `https://github.com/${owner}/${name}`;
  return { kind: 'repo', target: url, href: `/playground?repo=${encodeURIComponent(url)}` };
}

/** @param {keyof typeof REASONS} code */
function invalid(code) {
  return { kind: 'invalid', code, reason: REASONS[code] };
}

/**
 * @param {unknown} raw what the visitor typed
 * @returns {{ kind: 'repo' | 'site', target: string, href: string } | { kind: 'invalid', code: string, reason: string }}
 */
function heroTarget(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return invalid('empty');

  const short = text.match(SHORTHAND);
  if (short) return repoTarget(short[1], short[2]);

  let url;
  try {
    url = new URL(HAS_SCHEME.test(text) && text.includes('//') ? text : `https://${text.replace(/^\/+/, '')}`);
  } catch {
    return invalid('unparseable');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return invalid('scheme');

  const host = url.hostname.toLowerCase();
  const segments = url.pathname.split('/').filter(Boolean);
  if (GITHUB_HOSTS.has(host)) {
    return segments.length >= 2 ? repoTarget(segments[0], segments[1]) : invalid('repo-missing');
  }
  if (OTHER_GIT_HOSTS.has(host) && segments.length >= 2) return invalid('other-host');
  // A host without a dot is a machine name (localhost, an intranet box) and
  // an IP literal is not a public site the hosted scanner should be aimed at.
  if (!host.includes('.') || /^[\d.]+$/.test(host) || host.startsWith('[')) return invalid('not-public');

  return { kind: 'site', target: url.href, href: `/web?url=${encodeURIComponent(url.href)}` };
}

/** Public examples shown as chips under the box. Each one starts a scan. */
const HERO_EXAMPLES = Object.freeze(['expressjs/express', 'https://example.com']);

module.exports = { heroTarget, HERO_EXAMPLES, REASONS };

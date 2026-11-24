'use strict';

/**
 * Repository input for /score: "owner/repo", a repository URL
 * (https://host/owner/repo[.git][/tree/...]) or a git@host:owner/repo.git
 * address, to the host, owner and repo the score lookup can answer for.
 *
 * Hosts the score lookup answers for TODAY: github.com and merjax.com
 * (gluecron.com is the same host). The backend is `/api/score`, which reads
 * `scan_history` through `getLatestScanForRepo` for exactly the hosts in
 * `SCAN_HOSTS` (lib/scan-history-store.js); a test pins SUPPORTED_HOSTS here
 * to that list. This file is plain CommonJS with no requires so the form can
 * bundle it on the client and the route can import the same validators.
 *
 * Nothing here fetches anything. A host outside SUPPORTED_HOSTS (GitLab,
 * Bitbucket, a bare IP, localhost, an internal name) is rejected by name, so
 * no input can steer a request anywhere.
 *
 * LENGTH CAP, MAX_INPUT_LENGTH = 300 (client `maxLength`, server 400):
 * the longest address worth accepting is the scheme and host (about 20),
 * owner (GitHub allows 39), repo (GitHub allows 100) and a deep link such as
 * /tree/<branch>/<path>, about 140 at the limit. 300 covers that with room,
 * and stops a pasted page of text. Merjax's own name limits were not
 * measured; GitHub's are the stricter published ones, so they are the caps.
 */

const MAX_INPUT_LENGTH = 300;
const FIELD_MAX_LENGTH = MAX_INPUT_LENGTH + 1; // the input's maxLength: one over, so an over-long paste is seen as too long and never silently cut to a valid-looking string

/**
 * Name length limits by host. github.com: owner 39, repo 100 (GitHub's own).
 * merjax.com: NOT a measured host limit. Only org slugs are measured (39,
 * merjax src/lib/orgs.ts isValidSlug); user and repo name limits were not found,
 * so 255 is a bound that exists only to stop abuse, and /api/score must not
 * refuse a name its badge URL ever answered for.
 */
const LIMITS = { 'github.com': { owner: 39, repo: 100 }, 'merjax.com': { owner: 255, repo: 255 } };
const MAX_OWNER_LENGTH = LIMITS['github.com'].owner;
const MAX_REPO_LENGTH = LIMITS['github.com'].repo;

/** Accepted hostnames -> the host the score API is asked for. */
const SUPPORTED_HOSTS = {
  'github.com': 'github.com', 'www.github.com': 'github.com',
  'merjax.com': 'merjax.com', 'www.merjax.com': 'merjax.com',
  'gluecron.com': 'merjax.com', 'www.gluecron.com': 'merjax.com',
};

const PART = /^[A-Za-z0-9_.-]+$/;
// Control characters, DEL/C1, zero-width, bidi overrides and isolates, BOM.
const HIDDEN = /[\u0000-\u0020\u007f-\u00a0\u00ad\u061c\u180e\u2000-\u200f\u2028-\u202f\u205f-\u206f\u3000\ufeff]/;
// Sub-pages of a repository that a pasted link may end in.
const REPO_SUBPAGES = new Set(['tree', 'blob', 'pull', 'pulls', 'issues', 'commit', 'commits', 'releases', 'tags', 'branches', 'actions', 'wiki', 'compare']);
// First path segments on a host that are site pages, not owners.
const RESERVED_OWNERS = new Set(['orgs', 'settings', 'marketplace', 'topics', 'sponsors', 'features', 'apps', 'login', 'notifications', 'explore', 'search', 'about', 'pricing']);

function supportedHost(host) {
  const h = String(host == null ? '' : host).trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(SUPPORTED_HOSTS, h) ? SUPPORTED_HOSTS[h] : null;
}

function limitsFor(host) {
  return LIMITS[supportedHost(host) || 'github.com'];
}

/** Charset and the host's length limits: what the score lookup can be asked about. */
function acceptableName(owner, repo, host) {
  const l = limitsFor(host);
  return typeof owner === 'string' && typeof repo === 'string'
    && PART.test(owner) && PART.test(repo) && owner.length <= l.owner && repo.length <= l.repo;
}

/** acceptableName plus what no real repository is called: dots only, a trailing dot. */
function validName(owner, repo, host) {
  return acceptableName(owner, repo, host)
    && !/^\.+$/.test(owner) && !/^\.+$/.test(repo) && !owner.endsWith('.') && !repo.endsWith('.');
}

const fail = (reason) => ({ ok: false, reason });

function isInternalHostname(h) {
  return /^\d+(\.\d+){0,3}$/.test(h) || /^0x[0-9a-f]+$/i.test(h) || h.includes(':') || h.startsWith('[')
    || !h.includes('.') || /\.(local|localhost|internal|lan|home|corp|intranet)$/.test(h);
}

function splitUrl(s) {
  let u;
  try { u = new URL(s); } catch { return fail('bad_url'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return fail('scheme');
  if (u.username || u.password || /^[^/]*@/.test(s.replace(/^[a-z]+:\/\//i, ''))) return fail('credentials');
  const h = u.hostname.toLowerCase();
  if (isInternalHostname(h)) return fail('internal_host');
  if (u.port) return fail('unsupported_host');
  return { hostname: h, path: u.pathname };
}

/** Host and path segments from any accepted shape, or a failure. */
function shape(s) {
  const ssh = /^git@([^:/]+):(.*)$/.exec(s);
  if (ssh) return { hostname: ssh[1].toLowerCase(), segs: ssh[2].replace(/[?#].*$/, '').split('/').filter(Boolean) };
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) {
    if (!/^https?:\/\//i.test(s)) return fail('scheme');
    const r = splitUrl(s);
    return r.ok === false ? r : { hostname: r.hostname, segs: r.path.split('/').filter(Boolean) };
  }
  if (s.startsWith('/')) return fail('no_repo');
  const segs = s.replace(/[?#].*$/, '').split('/').filter(Boolean);
  // "github.com/owner/repo" without a scheme: a first segment that looks like
  // a hostname (GitHub owners cannot contain a dot) with an owner and repo after it.
  if (segs.length >= 3 && segs[0].includes('.')) return { hostname: segs[0].toLowerCase(), segs: segs.slice(1) };
  if (segs.length <= 2 && segs[0] && segs[0].includes('.') && supportedHost(segs[0])) return fail('no_repo');
  return { hostname: 'github.com', segs, bare: true };
}

/**
 * @returns {{ ok: true, host: string, owner: string, repo: string, path: string, href: string }
 *   | { ok: false, reason: string }}
 * reasons: empty too_long hidden_chars credentials scheme bad_url internal_host
 * unsupported_host no_repo extra_path bad_name
 */
function classifyRepoInput(input) {
  const raw = String(input == null ? '' : input);
  if (raw.length > MAX_INPUT_LENGTH) return fail('too_long');
  const s = raw.trim();
  if (!s) return fail('empty');
  if (HIDDEN.test(s)) return fail('hidden_chars');
  const sh = shape(s);
  if (sh.ok === false) return sh;
  const host = supportedHost(sh.hostname);
  if (!host) return fail(isInternalHostname(sh.hostname) ? 'internal_host' : 'unsupported_host');
  const segs = sh.segs;
  if (segs.length < 2 || RESERVED_OWNERS.has(String(segs[0]).toLowerCase())) return fail('no_repo');
  const owner = segs[0];
  const repo = segs[1].replace(/\.git$/i, '');
  if (!validName(owner, repo, host)) return fail('bad_name');
  if (segs.length > 2 && !REPO_SUBPAGES.has(segs[2].toLowerCase())) return fail('extra_path');
  const path = `/score/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  return { ok: true, host, owner, repo, path, href: host === 'github.com' ? path : `${path}?host=${host}` };
}

/** Legacy shape: the match or null. */
function parseRepo(input) {
  const r = classifyRepoInput(input);
  return r.ok ? r : null;
}

/** The text the form shows for each failure: one sentence on what is wrong, then an example. */
const REASON_TEXT = {
  empty: 'Enter a repository to look up, for example owner/name or https://github.com/owner/name.',
  too_long: `That is longer than a repository address can be (${MAX_INPUT_LENGTH} characters at most). Paste just the repository link, for example https://github.com/owner/name.`,
  hidden_chars: 'That contains a space or a hidden character. Paste the repository link on its own, for example owner/name.',
  credentials: 'That link contains a username or password. Remove it and use the plain repository link, for example https://github.com/owner/name.',
  scheme: 'Only web links and owner/name are accepted here, for example https://github.com/owner/name.',
  bad_url: 'That is not a link this page can read. Use owner/name or a full link, for example https://github.com/owner/name.',
  internal_host: 'That address is not a public repository host. Use a Merjax or GitHub link, for example https://merjax.com/owner/name.',
  unsupported_host: 'Scores are only available for repositories on Merjax and GitHub, and that link is on another host. Try https://merjax.com/owner/name or https://github.com/owner/name.',
  no_repo: 'That names an owner but no repository. Add the repository name, for example owner/name.',
  extra_path: 'That link points somewhere other than a repository. Use the repository\'s own address, for example https://github.com/owner/name.',
  bad_name: 'A name here can use letters, digits, dots, hyphens and underscores only, and must not be too long or end in a dot, for example owner/name.',
};

/**
 * Where a result page's buttons go. A GitHub repository starts the free scan
 * (/playground?repo=<URL>, which auto-runs and, today, accepts github.com only:
 * playground/page.tsx runScan). A Merjax repository must NOT go there (it would
 * land on "Use a public github.com repository URL"): it goes to the Merjax door
 * (`doorPath`, lib/gluecron-door.ts GLUECRON_DOOR_PATH), whose page says what
 * works today, and the button says that is where it leads.
 * @returns {{ href: string, improveLabel: string, scanLabel: string }}
 */
function scanTarget(host, owner, repo, doorPath, base = '') {
  if (supportedHost(host) === 'merjax.com') {
    return { href: `${base}${doorPath}`, improveLabel: 'GateTest on Merjax \u2192', scanLabel: 'GateTest on Merjax \u2192' };
  }
  const url = `https://github.com/${owner}/${repo}`;
  return { href: `${base}/playground?repo=${encodeURIComponent(url)}`, improveLabel: 'Improve this score \u2192', scanLabel: 'Scan this repo \u2192' };
}

module.exports = {
  scanTarget,
  parseRepo, classifyRepoInput, supportedHost, validName, acceptableName, limitsFor, REASON_TEXT,
  SUPPORTED_HOSTS, MAX_INPUT_LENGTH, FIELD_MAX_LENGTH, MAX_OWNER_LENGTH, MAX_REPO_LENGTH,
};

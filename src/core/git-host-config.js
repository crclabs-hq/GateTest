'use strict';
/**
 * The git host GateTest dispatches to and reads from — ONE definition.
 *
 * The host was renamed Gluecron -> Merjax (Craig, 2026-11-10: "full sweep
 * gluecron.com rename to merjax.com"). merjax.com serves the same host; the
 * old gluecron.com still answers. Everything that names the host's origin,
 * its display name, the domains a repo URL may use, or the environment
 * variables that configure it is read HERE (doctrine section 4: one
 * definition, imported). Same shape as site-url.js and platform-config.js.
 *
 * Why this is a SECOND file and not a re-export: the published npm package
 * ships src/ and bin/ WITHOUT website/, so the engine cannot require across
 * that boundary. `website/app/lib/git-host-config.js` carries the same shared
 * block; `tests/git-host-config.test.js` fails when the two drift. Change one,
 * change both.
 *
 * What does NOT change with the name: stored and host-dictated values stay
 * (the DB host value 'gluecron', the payload `source: "gluecron"`, the
 * `siblings.gluecron` key, header names the host sends, route paths
 * /api/auth/gluecron and /connect/gluecron, file names).
 *
 * Env precedence (same as the host's own alias): MERJAX_<NAME> then
 * GLUECRON_<NAME>. An empty MERJAX_<NAME> counts as unset. Values are never
 * logged here.
 */
// BEGIN SHARED (byte-identical in src/core and website/app/lib)

/** The host's display name in anything a person reads. */
const GIT_HOST_NAME = 'Merjax';

/** The host's canonical web and API origin. */
const DEFAULT_GIT_HOST_URL = 'https://merjax.com';

/** The host's canonical bare domain. */
const GIT_HOST_DOMAIN = 'merjax.com';

/** Every domain that is still the same host when parsing a repo URL (the old name stays first-class until retired). */
const GIT_HOST_DOMAINS = Object.freeze(['merjax.com', 'gluecron.com']);

/** Matches `<host-domain>/<owner>/<repo>` inside a repo URL (groups 1 and 2). */
const GIT_HOST_REPO_URL_RE = /(?:merjax|gluecron)\.com\/([^/]+)\/([^/?#]+)/;

/**
 * Is this hostname the git host: an exact domain or any subdomain of one.
 * Whole labels only, so `merjax.com.evil.com` and `notmerjax.com` are not it.
 * @param {unknown} hostname
 * @returns {boolean}
 */
function isGitHostDomain(hostname) {
  if (typeof hostname !== 'string') return false;
  const h = hostname.trim().toLowerCase().replace(/\.$/, '');
  return GIT_HOST_DOMAINS.some((d) => h === d || h.endsWith(`.${d}`));
}

/**
 * Credential scope: is `host` the SAME host as `configured`? Exactly the same
 * hostname, or, when `configured` is exactly one of the two domain names, the
 * other of those two exact names. Never a subdomain (foo.merjax.com is not it),
 * never a suffix match. Use this, not isGitHostDomain, wherever a token is attached.
 * @param {unknown} configured
 * @param {unknown} host
 * @returns {boolean}
 */
function isSameGitHost(configured, host) {
  if (typeof configured !== 'string' || typeof host !== 'string') return false;
  const c = configured.trim().toLowerCase();
  const h = host.trim().toLowerCase();
  if (!c || !h) return false;
  if (c === h) return true;
  return GIT_HOST_DOMAINS.includes(c) && GIT_HOST_DOMAINS.includes(h);
}

/**
 * Read a git-host environment variable: MERJAX_<suffix>, else the legacy
 * GLUECRON_<suffix>. Empty or whitespace-only counts as unset. Returns the raw
 * string or undefined; never logs.
 * @param {string} suffix e.g. 'API_TOKEN'
 * @param {Record<string, string|undefined>} [env]
 * @returns {string|undefined}
 */
function merjaxEnv(suffix, env = process.env) {
  const source = env || {};
  for (const prefix of ['MERJAX_', 'GLUECRON_']) {
    const v = source[prefix + suffix];
    if (typeof v === 'string' && v.trim() !== '') return v;
  }
  return undefined;
}

/**
 * The configured git-host base URL (MERJAX_BASE_URL / GLUECRON_BASE_URL), or
 * the default. Not normalised: callers keep their own validation.
 * @param {Record<string, string|undefined>} [env]
 * @returns {string}
 */
function gitHostBaseUrl(env = process.env) {
  return merjaxEnv('BASE_URL', env) || DEFAULT_GIT_HOST_URL;
}
// END SHARED

module.exports = {
  GIT_HOST_NAME,
  DEFAULT_GIT_HOST_URL,
  GIT_HOST_DOMAIN,
  GIT_HOST_DOMAINS,
  GIT_HOST_REPO_URL_RE,
  isGitHostDomain,
  isSameGitHost,
  merjaxEnv,
  gitHostBaseUrl,
};

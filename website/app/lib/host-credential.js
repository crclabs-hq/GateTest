"use strict";

/**
 * A credential is bound to its host. This is the one place that decides
 * whether a bearer token may be attached to a request to a given URL.
 *
 * WHY THIS EXISTS (independent review, 2026-10-28): `resolveRepoAuth` returns
 * GLUECRON_API_TOKEN when the Gluecron repo ping answers 200, `loadRepoFiles`
 * then tried that token first on the GitHub archive, and `fetchPublicRepoSnapshot`
 * put it in `Authorization: Bearer` on a request to api.github.com. Our Gluecron
 * credential was disclosed to a third party on every scan of a repository that
 * also exists on Gluecron. The bug was not one wrong branch; it was that every
 * call site attached whatever string it was handed, so each had to remember a
 * rule nobody enforced (`isGitHubToken` existed and was never applied on the
 * archive path).
 *
 * The rule, enforced here and nowhere else (Doctrine #4, one definition):
 *   - a Gluecron token goes only to the Gluecron host (GLUECRON_BASE_URL);
 *   - a GitHub token goes only to github.com, api.github.com, codeload.github.com;
 *   - any other host receives no GateTest credential at all.
 * A refused credential is simply omitted: the caller's request goes out
 * anonymous, which is what every public-repo read does anyway.
 *
 * Segments, not substrings (Doctrine #5): hosts are compared whole, so
 * `api.github.com.evil.example` is not GitHub.
 */

const GITHUB_DOMAIN = "github.com";
const GITHUB_HOSTS = Object.freeze([GITHUB_DOMAIN, `api.${GITHUB_DOMAIN}`, `codeload.${GITHUB_DOMAIN}`]);
/** The REST API origin, the destination every GitHub-bound header is checked against. */
const GITHUB_API_ORIGIN = `https://api.${GITHUB_DOMAIN}`;
const { merjaxEnv, gitHostBaseUrl, isSameGitHost, DEFAULT_GIT_HOST_URL: DEFAULT_GLUECRON_BASE_URL } = require("./git-host-config");
/**
 * Renamed git hosts: configured host -> the host it permanently redirects to
 * (gluecron.com became merjax.com, Craig 2026-11-10; gluecron.com answers 301).
 * The ONE place a rename is declared. A credential follows a redirect only
 * along an entry here (credentialMayFollowRedirect), from the configured host
 * or its exact twin (the default base URL is https://merjax.com since #8428).
 */
const CANONICAL_GIT_HOSTS = Object.freeze({ "gluecron.com": "merjax.com" });
const GITHUB_TOKEN_PREFIXES = Object.freeze(["ghp_", "gho_", "ghs_", "ghu_", "ghr_", "github_pat_"]);
const GLUECRON_TOKEN_PREFIX = "glc_";

function gluecronToken() {
  return merjaxEnv("API_TOKEN") || "";
}

function githubEnvTokens() {
  return [process.env.GITHUB_TOKEN || "", process.env.GATETEST_GITHUB_TOKEN || ""].filter(Boolean);
}

/** The Gluecron web/API host, from the same variable gluecron-client reads. */
function gluecronHost() {
  const raw = gitHostBaseUrl();
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return new URL(DEFAULT_GLUECRON_BASE_URL).hostname;
  }
}

/** The configured Gluecron scheme ("https:" unless the base URL is a local http box). */
function gluecronScheme() {
  try {
    return new URL(gitHostBaseUrl()).protocol;
  } catch {
    return "https:";
  }
}

/** True when `token` is a Gluecron credential: the configured one, or any `glc_` PAT. */
function isGluecronToken(token) {
  if (!token || typeof token !== "string") return false;
  const configured = gluecronToken();
  return (configured !== "" && token === configured) || token.startsWith(GLUECRON_TOKEN_PREFIX);
}

/** True when `token` is positively a GitHub credential (a GitHub prefix, or the box's GitHub env token). */
function isGithubToken(token) {
  if (!token || typeof token !== "string") return false;
  if (isGluecronToken(token)) return false;
  return GITHUB_TOKEN_PREFIXES.some((p) => token.startsWith(p)) || githubEnvTokens().includes(token);
}

function isGithubHost(hostname) {
  return GITHUB_HOSTS.includes(String(hostname || "").toLowerCase());
}

/**
 * May `token` be sent to `url`? Unparseable URLs and unknown hosts: never.
 * GitHub hosts accept any token that is not a Gluecron credential (installation
 * tokens, OAuth tokens and PATs do not all carry a recognisable prefix), and
 * only over https. The Gluecron host accepts only a positively-Gluecron
 * credential (the configured token or a glc_ PAT): a token that looks like
 * neither kind never goes to Gluecron. Gluecron requires https unless the
 * configured base URL is itself http (a local box).
 */
function credentialMayGoTo(url, token) {
  if (!token || typeof token !== "string") return false;
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (!host) return false;
  if (isGithubHost(host)) return parsed.protocol === "https:" && !isGluecronToken(token);
  // merjax.com and gluecron.com are one host: exactly those two names twin each other; never a subdomain. The port is not part of the scope (pre-existing).
  if (isSameGitHost(gluecronHost(), host)) {
    const schemeOk = parsed.protocol === "https:" || (parsed.protocol === "http:" && gluecronScheme() === "http:");
    return schemeOk && isGluecronToken(token);
  }
  return false;
}

/**
 * May the credential that was valid for `fromUrl` follow a redirect to `toUrl`?
 * Only https to https, from the configured git host to its declared canonical
 * host (CANONICAL_GIT_HOSTS), with the path and query unchanged. Every other
 * cross-host hop drops it, so the rename cannot be used to carry the token
 * to another origin.
 */
function credentialMayFollowRedirect(fromUrl, toUrl, token) {
  if (!credentialMayGoTo(fromUrl, token)) return false;
  let from;
  let to;
  try {
    from = new URL(String(fromUrl));
    to = new URL(String(toUrl));
  } catch {
    return false;
  }
  if (from.protocol !== "https:" || to.protocol !== "https:") return false;
  const fromHost = from.hostname.toLowerCase();
  // The default host is merjax.com since the rename, so gluecron.com is its twin, not the configured name: twin-aware, same rule as credentialMayGoTo.
  if (!isSameGitHost(gluecronHost(), fromHost)) return false;
  const canonical = Object.prototype.hasOwnProperty.call(CANONICAL_GIT_HOSTS, fromHost) ? CANONICAL_GIT_HOSTS[fromHost] : null;
  if (!canonical || to.hostname.toLowerCase() !== canonical || to.port !== from.port) return false;
  return to.pathname === from.pathname && to.search === from.search;
}

/**
 * The only function that builds an Authorization header for a git-host
 * request: `{ Authorization: "Bearer …" }` when the credential belongs to the
 * destination, `{}` otherwise.
 */
function bearerHeaderFor(url, token) {
  return credentialMayGoTo(url, token) ? { Authorization: `Bearer ${token}` } : {};
}

/** `bearerHeaderFor` for a redirect hop: the header for `toUrl`, given the request that was redirected from `fromUrl`. */
function bearerHeaderForRedirect(fromUrl, toUrl, token) {
  return credentialMayFollowRedirect(fromUrl, toUrl, token) ? { Authorization: `Bearer ${token}` } : bearerHeaderFor(toUrl, token);
}

/**
 * `token` when it may be used against GitHub, else "" (anonymous). Callers
 * that choose a URL by "do I have a credential?" (the archive endpoint, the
 * metered API vs unmetered codeload) must ask this first, so the URL they
 * pick and the header they attach come from the same answer.
 */
function githubCredential(token) {
  return credentialMayGoTo(GITHUB_API_ORIGIN, token) ? token : "";
}

const { AsyncLocalStorage } = require("node:async_hooks");

/**
 * Per-async-request scope enforcing that no server credential (GitHub App
 * installation token, GITHUB_TOKEN, or MERJAX_API_TOKEN) is used inside
 * customer/public scan paths (v1 API, api-host worker rows, checkout previews).
 */
const readScope = new AsyncLocalStorage();

function withoutServerCredential(host, supplied, fn) {
  return readScope.run({ host, supplied }, fn);
}

/** `bearerHeaderFor` for the GitHub REST API: the header a GitHub-bound call carries. */
function githubAuthHeader(token) {
  return bearerHeaderFor(GITHUB_API_ORIGIN, token);
}

module.exports = {
  CANONICAL_GIT_HOSTS,
  credentialMayFollowRedirect,
  bearerHeaderForRedirect,
  GITHUB_HOSTS,
  GITHUB_API_ORIGIN,
  isGluecronToken,
  isGithubToken,
  isGithubHost,
  gluecronHost,
  credentialMayGoTo,
  bearerHeaderFor,
  githubCredential,
  githubAuthHeader,
  readScope,
  withoutServerCredential,
};

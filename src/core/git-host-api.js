'use strict';

/**
 * Which git host is this CI job running on, and where is its REST API?
 *
 * One definition (Doctrine §4) for every Action helper that calls the host:
 * the PR summary comment, inline suggestions, tracking issues and the CI
 * fixer. Until 2026-10-16 each of those carried its own
 * `const GITHUB_API = 'https://api.github.com'`, so on Gluecron — which runs
 * the same composite action and gives the job a Gluecron token — every call
 * went to GitHub with a token GitHub had never issued, and the comment,
 * suggestions and issues were silently never posted.
 *
 * The runner already says where its API is:
 *   - GitHub Actions sets GITHUB_API_URL (https://api.github.com, or
 *     https://<ghes>/api/v3 on Enterprise Server) and GITHUB_SERVER_URL.
 *   - Gluecron sets GITHUB_SERVER_URL to its own base URL and GITHUB_API_URL
 *     to `${base}/api/v3` (Gluecron src/lib/workflow-token.ts, measured
 *     2026-10-16), its GitHub-compatible API.
 *
 * So GITHUB_API_URL wins. Without it, the API is derived from
 * GITHUB_SERVER_URL the way both hosts lay it out: `api.<host>` for the
 * github.com server itself, `${server}/api/v3` for everything else. With
 * neither, the answer is null — the caller says "not checked" and posts
 * nothing, rather than guessing a host and sending the job token to it.
 *
 * Pure: every function takes `env`, so tests never touch process.env.
 */

/** Parse an http(s) URL, or null — a malformed value is never "close enough". */
function parseHttpUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  let url;
  try { url = new URL(value.trim()); } catch { return null; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.search || url.hash) return null;
  return url;
}

/** `https://host/path/` → `https://host/path` (origin + path, no trailing slash). */
function baseOf(url) {
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
}

/**
 * The web URL of the git host (`https://github.com`, `https://gluecron.com`),
 * or null when the job does not say.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string|null}
 */
function gitHostServerUrl(env = process.env) {
  const server = parseHttpUrl(env.GITHUB_SERVER_URL);
  return server ? baseOf(server) : null;
}

/**
 * The REST API base for the git host this job runs on, without a trailing
 * slash — `${base}/repos/<owner>/<repo>/…` is a valid endpoint. Null when
 * neither GITHUB_API_URL nor GITHUB_SERVER_URL names an http(s) URL.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string|null}
 */
function gitHostApiBase(env = process.env) {
  const api = parseHttpUrl(env.GITHUB_API_URL);
  if (api) return baseOf(api);
  const server = parseHttpUrl(env.GITHUB_SERVER_URL);
  if (!server) return null;
  // github.com is the one host whose API lives on a sibling hostname rather
  // than under /api/v3 (Enterprise Server and Gluecron both use the path).
  if (server.hostname === 'github.com' && (server.pathname === '/' || server.pathname === '')) {
    return `${server.protocol}//api.${server.host}`;
  }
  return `${baseOf(server)}/api/v3`;
}

/**
 * The web URL of `owner/repo` on this host, or null when the host is unknown
 * or the slug is not an owner/repo pair. Used as the link of last resort when
 * there is no run URL — never a link to a different host.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} repoSlug
 * @returns {string|null}
 */
function repoWebUrl(env, repoSlug) {
  const server = gitHostServerUrl(env);
  if (!server || typeof repoSlug !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repoSlug)) return null;
  return `${server}/${repoSlug}`;
}

/** What a helper prints when it cannot tell which host to call. */
const API_HOST_UNKNOWN = 'not checked: neither GITHUB_API_URL nor GITHUB_SERVER_URL is set, so the git host '
  + 'this job runs on is unknown — nothing was sent (run this inside a GitHub Actions or Gluecron job)';

module.exports = { gitHostApiBase, gitHostServerUrl, repoWebUrl, API_HOST_UNKNOWN };

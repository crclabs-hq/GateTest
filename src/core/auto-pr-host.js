'use strict';

/**
 * Which git host does this checkout push to, and how is a pull request
 * opened there? (HostBridge parity for `gatetest --auto-pr`.)
 *
 * Before this module `--auto-pr` pushed the fix branch to `origin` and then
 * always ran `gh pr create`. On a Gluecron (or any non-GitHub) remote the
 * branch was pushed and the PR step failed. Now:
 *
 *   github   -> the `gh` CLI, unchanged
 *   gluecron -> GluecronBridge.createPullRequest, token from MERJAX_API_TOKEN (alias GLUECRON_API_TOKEN)
 *   other    -> not opened, and it says so (three-state: opened / not opened
 *               with a reason — never a silent success)
 *
 * This is the one place in the engine that turns a git remote URL into a
 * host. The Gluecron domain test is shared with src/core/ci-run-url.js
 * (`runHostLabel`) so there is one definition of "is this Gluecron". Hosts are
 * compared as whole hostnames — `gluecron.com.evil.com` is not Gluecron
 * (Doctrine #5).
 */

const { runHostLabel } = require('./ci-run-url');
const { merjaxEnv, isSameGitHost, DEFAULT_GIT_HOST_URL } = require('./git-host-config');

const GITHUB_HOSTS = new Set(['github.com', 'www.github.com']);

/**
 * Split a git remote URL into { host, owner, repo }, or null when it is not
 * a recognisable remote. Handles https://, http://, ssh:// and scp-like
 * (`git@host:owner/repo.git`) forms. `host` is lower-case with no userinfo
 * and no port.
 * @param {string} url
 * @returns {{host: string, owner: string, repo: string}|null}
 */
function parseGitRemote(url) {
  if (typeof url !== 'string') return null;
  const raw = url.trim();
  if (!raw) return null;
  let host;
  let pathPart;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    let parsed;
    try { parsed = new URL(raw); } catch { return null; } // error-ok — not a URL: not a remote we can name
    host = parsed.hostname;
    pathPart = parsed.pathname;
  } else {
    const scp = raw.match(/^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/);
    if (!scp) return null;
    host = scp[1];
    pathPart = scp[2];
  }
  const segments = pathPart.split('/').filter(Boolean);
  if (!host || segments.length < 2) return null;
  const repo = segments[1].replace(/\.git$/i, '');
  if (!repo) return null;
  return { host: host.toLowerCase(), owner: segments[0], repo };
}

/**
 * A remote as it may be printed: `host/owner/repo` from the parsed form, never
 * the raw URL — `https://user:token@host/…` would put a credential in CI logs.
 * @param {string} url
 * @returns {string}
 */
function describeRemote(url) {
  const remote = parseGitRemote(url);
  return remote ? `${remote.host}/${remote.owner}/${remote.repo}` : 'an unrecognised remote';
}

function _hostnameOf(value) {
  if (!value) return null;
  try { return new URL(value).hostname.toLowerCase(); } catch { return null; } // error-ok — an unparsable env value names no host
}

/**
 * 'github' | 'gluecron' | 'other' for a parsed remote.
 * 'gluecron' means "the git host we hold a token for": the remote host must be
 * the EXACT configured host (MERJAX_BASE_URL / alias GLUECRON_BASE_URL, default
 * merjax.com), or the other exact twin name (merjax.com / gluecron.com). A
 * subdomain of the git host is 'other': the token is never sent to it unless the
 * base URL names that exact host. A GitHub Enterprise host is recognised by
 * GITHUB_SERVER_URL (set on Actions runners).
 * @param {{host: string}|null} remote
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {'github'|'gluecron'|'other'}
 */
function classifyRemote(remote, env = process.env) {
  if (!remote || !remote.host) return 'other';
  const host = remote.host;
  if (isSameGitHost(_configuredHost(env), host)) return 'gluecron';
  if (GITHUB_HOSTS.has(host)) return 'github';
  if (host === _hostnameOf(env.GITHUB_SERVER_URL)) return 'github';
  return 'other';
}

/** Hostname of the configured git host: MERJAX_BASE_URL (alias GLUECRON_BASE_URL), else the default. */
function _configuredHost(env) {
  return _hostnameOf(merjaxEnv('BASE_URL', env)) || _hostnameOf(DEFAULT_GIT_HOST_URL);
}

function _notOpened(host, reason) {
  return { opened: false, host, reason };
}

/**
 * Open the pull request for an already-pushed branch.
 *
 * @param {object} p
 * @param {string} p.remoteUrl      `git remote get-url origin`
 * @param {string} p.base           target branch
 * @param {string} p.head           pushed fix branch
 * @param {string} p.title
 * @param {string} p.body
 * @param {NodeJS.ProcessEnv} [p.env]
 * @param {(base,head,title,body)=>string} p.runGh     returns gh's stdout (github path)
 * @param {Function} [p.BridgeClass]  GluecronBridge — injectable for tests
 * @returns {Promise<{opened: true, host: string, prUrl: string|null}|{opened: false, host: string, reason: string}>}
 */
async function openPullRequest(p) {
  const env = p.env || process.env;
  const remote = parseGitRemote(p.remoteUrl);
  const host = classifyRemote(remote, env);
  if (host === 'github') {
    const out = p.runGh(p.base, p.head, p.title, p.body);
    const prUrl = String(out).trim().split('\n').filter((l) => l.startsWith('https://')).pop() || null;
    return { opened: true, host, prUrl };
  }
  if (host === 'gluecron') return openGluecronPr(p, remote, env);
  const where = remote ? remote.host : 'no recognisable origin remote';
  if (remote && runHostLabel(`https://${remote.host}/`) === 'Gluecron') {
    // Not attempted, and why: the token goes only to the configured host itself.
    return _notOpened(host, `remote host "${remote.host}" is a subdomain of the git host, not the configured host "${_configuredHost(env)}", so the API token is not sent to it — set MERJAX_BASE_URL to https://${remote.host} if that is your instance, or open the PR from branch ${p.head} into ${p.base} by hand`);
  }
  return _notOpened(host, `no pull-request integration for git host "${where}" (supported: GitHub, Gluecron) — open the PR from branch ${p.head} into ${p.base} by hand`);
}

async function openGluecronPr(p, remote, env) {
  const token = merjaxEnv('API_TOKEN', env);
  if (!token) {
    return _notOpened('gluecron', `MERJAX_API_TOKEN (or GLUECRON_API_TOKEN) is not set — create a token at ${DEFAULT_GIT_HOST_URL}/settings/tokens and export it, or open the PR by hand`);
  }
  const BridgeClass = p.BridgeClass || require('./gluecron-bridge').GluecronBridge;
  const baseUrl = merjaxEnv('BASE_URL', env) || `https://${remote.host}`;
  try {
    const bridge = new BridgeClass({ token, baseUrl });
    const pr = await bridge.createPullRequest(remote.owner, remote.repo, {
      title: p.title, body: p.body, head: p.head, base: p.base,
    });
    const number = pr && (pr.number || pr.id);
    const prUrl = (pr && (pr.html_url || pr.url))
      || (number ? `${baseUrl.replace(/\/+$/, '')}/${remote.owner}/${remote.repo}/pulls/${number}` : null);
    return { opened: true, host: 'gluecron', prUrl };
  } catch (err) {
    return _notOpened('gluecron', `Gluecron refused the pull request: ${(err && err.message ? err.message : String(err)).slice(0, 200)}`);
  }
}

module.exports = { parseGitRemote, classifyRemote, describeRemote, openPullRequest };

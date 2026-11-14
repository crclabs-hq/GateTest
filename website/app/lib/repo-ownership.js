'use strict';

const { parseHostedRepoLink } = require('./repo-url');
const { hostDomainOf } = require('./scan-history-store');
/**
 * Does this signed-in customer own this repository? (tenant scoping)
 *
 * A route that takes a `repoUrl` from the request and writes per-repo rows
 * (an integration's credentials, for example) must first prove the caller is
 * that repo's tenant. The proof comes from the git host, never from a
 * purchase: anyone can pay to scan a public repository, so a scans row is
 * NOT evidence of ownership (it is returned as `paidScan` for the audit trail
 * only). Accepted proofs, all GitHub:
 *   - an installation linked to the customer's e-mail (linked only after
 *     GitHub listed it for their token: installation-claim.js) whose account
 *     is the repository's owner; or
 *   - the customer's own OAuth token, asked `GET /repos/{owner}/{repo}`, shows
 *     `permissions.admin` or `permissions.push`.
 * Any other host (Gluecron sessions carry no user token and its repo API
 * returns no permissions), no token, or a host that cannot be asked is
 * 'not_checked'. Only 'owned' authorises; 'not_checked' maps to 503.
 */

/**
 * "https://github.com/Owner/Repo.git/" -> { owner: 'owner', name: 'Repo', key: 'github.com/owner/repo' } or null.
 * The host is the PARSED hostname (repo-url.js, the one definition), so
 * `https://evil.test/github.com/o/r` and `https://github.com.evil.test/o/r`
 * are not GitHub. https only, as before; a deep link (`/o/r/tree/main`) still
 * names its first two segments.
 */
function parseRepo(repoUrl) {
  if (typeof repoUrl !== 'string' || repoUrl.length > 300) return null;
  if (!/^https:\/\//i.test(repoUrl.trim())) return null;
  const parsed = parseHostedRepoLink(repoUrl);
  if (!parsed) return null;
  const domain = parsed.host === 'github' ? 'github.com' : hostDomainOf('gluecron');
  const owner = parsed.owner.toLowerCase();
  return { owner, name: parsed.repo, key: `${domain}/${owner}/${parsed.repo.toLowerCase()}` };
}

async function paidScanOn(sql, who, repo) {
  const rows = await sql`SELECT 1 AS ok FROM scans
    WHERE LOWER(customer_email) = ${who}
      AND REGEXP_REPLACE(REGEXP_REPLACE(LOWER(RTRIM(repo_url, '/')), '\\.git$', ''), '^https?://', '') = ${repo.key}
    LIMIT 1`;
  return rows.length > 0;
}

async function linkedInstallation(sql, who, repo) {
  const rows = await sql`SELECT 1 AS ok FROM installations
    WHERE LOWER(customer_email) = ${who} AND LOWER(account_login) = ${repo.owner}
    LIMIT 1`;
  return rows.length > 0;
}

/** Ask GitHub, with the customer's own token, what they may do on the repo. */
async function hostPermission({ userToken, githubApi, repo }) {
  if (typeof userToken !== 'string' || !userToken || typeof githubApi !== 'function') return 'not_checked';
  try {
    const res = await githubApi('GET', `/repos/${repo.owner}/${repo.name}`, userToken);
    if (res && res.status === 200 && res.data && typeof res.data === 'object') {
      const p = res.data.permissions;
      return p && (p.admin === true || p.push === true) ? 'owned' : 'not_owned';
    }
    return res && (res.status === 404) ? 'not_owned' : 'not_checked';
  } catch {
    return 'not_checked'; // error-ok: a host that cannot be asked authorises nothing
  }
}

/** @returns {Promise<{state:'owned'|'not_owned'|'not_checked', via?:string, paidScan?:boolean}>} */
async function customerOwnsRepo({ sql, email, repoUrl, userToken = null, githubApi = null }) {
  const repo = parseRepo(repoUrl);
  const who = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!repo || !who.includes('@')) return { state: 'not_owned' };
  if (!repo.key.startsWith('github.com/')) return { state: 'not_checked' };
  let paidScan = false;
  try {
    paidScan = await paidScanOn(sql, who, repo);
    if (await linkedInstallation(sql, who, repo)) return { state: 'owned', via: 'installation', paidScan };
  } catch {
    return { state: 'not_checked' }; // error-ok: unreadable store authorises nothing, and the caller says so
  }
  const host = await hostPermission({ userToken, githubApi, repo });
  return host === 'owned' ? { state: 'owned', via: 'host-permission', paidScan } : { state: host, paidScan };
}

module.exports = { customerOwnsRepo, parseRepo };

'use strict';
/**
 * Does this signed-in customer own this repository? (tenant scoping)
 *
 * A route that takes a `repoUrl` from the request and writes per-repo rows
 * (an integration's credentials, for example) must first prove the caller is
 * that repo's tenant, or any caller can bind their own account to someone
 * else's repository. The proof is data this app wrote on the customer's own
 * behalf, never anything the request sends:
 *   - a scan the customer paid for or claimed on exactly that repository
 *     (scans.customer_email), or
 *   - a GitHub App installation linked to the customer's e-mail (linked only
 *     after GitHub listed it for their token: installation-claim.js) whose
 *     account is that repository's owner.
 * Three states: 'owned', 'not_owned', 'not_checked' (the store could not be
 * read). Only 'owned' authorises.
 */

/** "https://github.com/Owner/Repo.git/" -> { owner: 'owner', key: 'github.com/owner/repo' } or null */
function parseRepo(repoUrl) {
  if (typeof repoUrl !== 'string' || repoUrl.length > 300) return null;
  let u;
  try { u = new URL(repoUrl.trim()); } catch { return null; }
  if (u.protocol !== 'https:') return null;
  const parts = u.pathname.replace(/\.git$/i, '').split('/').filter(Boolean);
  if (parts.length < 2) return null;
  const owner = parts[0].toLowerCase();
  return { owner, key: `${u.hostname.toLowerCase()}/${owner}/${parts[1].toLowerCase()}` };
}

async function customerOwnsRepo({ sql, email, repoUrl }) {
  const repo = parseRepo(repoUrl);
  const who = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!repo || !who.includes('@')) return { state: 'not_owned' };
  try {
    const scans = await sql`SELECT 1 AS ok FROM scans
      WHERE LOWER(customer_email) = ${who}
        AND REGEXP_REPLACE(REGEXP_REPLACE(LOWER(RTRIM(repo_url, '/')), '\\.git$', ''), '^https?://', '') = ${repo.key}
      LIMIT 1`;
    if (scans.length > 0) return { state: 'owned' };
    const installs = await sql`SELECT 1 AS ok FROM installations
      WHERE LOWER(customer_email) = ${who} AND LOWER(account_login) = ${repo.owner}
      LIMIT 1`;
    return installs.length > 0 ? { state: 'owned' } : { state: 'not_owned' };
  } catch {
    return { state: 'not_checked' }; // error-ok: unreadable store authorises nothing, and the caller says so
  }
}

module.exports = { customerOwnsRepo, parseRepo };

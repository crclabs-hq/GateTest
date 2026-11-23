'use strict';
const { loggedFailure } = require('./api-error');
/**
 * Does the signed-in customer really own this GitHub App installation?
 *
 * /api/github/callback is an unauthenticated GET whose `installation_id` is
 * only a claim. Linking a customer's e-mail/login to an installation, or
 * queueing scans through it, is a tenant-scoped write: it is allowed only
 * when GitHub itself says the customer can see that installation, asked with
 * the customer's own OAuth token (GET /user/installations lists exactly the
 * installations of this App that the token's user can access).
 *
 * Three states, never a silent yes (Doctrine #1):
 *   { state: 'owned' }                    GitHub lists the installation for this user
 *   { state: 'not_owned' }                GitHub answered and it is not theirs
 *   { state: 'not_checked', reason }      no user token, or GitHub could not answer
 * Only 'owned' authorises a write; the other two leave the installation
 * unlinked and the caller says so.
 */

const MAX_PAGES = 5;
const PER_PAGE = 100;

/**
 * @param {{ userToken: unknown, installationId: unknown,
 *           githubApi: (m: string, p: string, t: string) => Promise<{status:number, data:any}> }} o
 * @returns {Promise<{state:'owned'|'not_owned'}|{state:'not_checked', reason:string}>}
 */
async function installationOwnership({ userToken, installationId, githubApi }) {
  const id = String(installationId == null ? '' : installationId);
  if (!/^[0-9]{1,20}$/.test(id)) return { state: 'not_owned' };
  if (typeof userToken !== 'string' || !userToken) {
    return { state: 'not_checked', reason: 'no GitHub user token on this session' };
  }
  try {
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const res = await githubApi('GET', `/user/installations?per_page=${PER_PAGE}&page=${page}`, userToken);
      if (!res || res.status !== 200 || !res.data) {
        return { state: 'not_checked', reason: `GitHub answered ${res ? res.status : 'nothing'}` };
      }
      const list = Array.isArray(res.data.installations) ? res.data.installations : [];
      if (list.some((i) => i && String(i.id) === id)) return { state: 'owned' };
      if (list.length < PER_PAGE) return { state: 'not_owned' };
    }
    return { state: 'not_checked', reason: 'more installations than were paged' };
  } catch (err) { // error-ok: unverifiable is reported as not_checked, and nothing is linked
    return { state: 'not_checked', reason: loggedFailure('installation-claim', err, 'request failed') };
  }
}

/**
 * The customer identity the callback may store on an installation. Only an
 * 'owned' answer links; every other state stores the installation with no
 * customer, so an unproven caller can neither take an installation nor
 * overwrite its owner (first claim also wins in the store).
 *
 * @returns {{ email: string|null, login: string|null, linked: boolean, why: string }}
 */
function identityToLink({ ownership, email, login }) {
  if (ownership && ownership.state === 'owned') {
    return { email: email || null, login: login || null, linked: Boolean(email || login), why: 'owned' };
  }
  const why = ownership && ownership.state === 'not_checked'
    ? `not linked: ownership not checked (${ownership.reason})`
    : 'not linked: GitHub does not list this installation for the signed-in user';
  return { email: null, login: null, linked: false, why };
}

module.exports = { installationOwnership, identityToLink };

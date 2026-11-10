'use strict';
/**
 * The ONE definition of "whose account is this session?".
 *
 * A customer's tenant key in this app is an e-mail address, and a session
 * carries `e` (the address the sign-in provider handed back) and `ev` (true
 * only when the provider verified that very address; customer-session.ts says
 * which sign-ins set it). An address the provider did not verify proves
 * nothing about who holds the session, so it is never a tenant key: every
 * reader and writer that scopes a query by the session e-mail takes it from
 * here, and gets it only when `ev === true`. Anything else is the typed state
 * `unverified`, which the route answers with 403 `email_not_verified`.
 *
 * Plain CJS (like session-gate.js) so `node --test` can drive it directly.
 * The cookie-reading wrappers live in verified-account.ts.
 * tests/verified-email-identity.test.js walks website/app and fails any file
 * that reads a customer session without going through here.
 */

/** The fixed code a route answers (403) when the session's address is not verified. */
const EMAIL_NOT_VERIFIED = 'email_not_verified';

/**
 * @typedef {{ state: 'signed_out' }
 *   | { state: 'unverified', login: string | null, accessToken: string | null }
 *   | { state: 'verified', email: string, login: string | null, accessToken: string | null }} SessionAccount
 */

/**
 * The account a verified session payload names.
 *   signed_out : no valid session;
 *   unverified : signed in, but the provider did not verify an address (or gave none):
 *                no e-mail is returned, the sign-in login and repository token are;
 *   verified   : the lower-cased address, only when `ev` is exactly true.
 *
 * @param {unknown} session the payload verifyCustomerSession returned, or null
 * @returns {SessionAccount}
 */
function accountOfSession(session) {
  if (!session || typeof session !== 'object') return { state: 'signed_out' };
  const s = /** @type {Record<string, unknown>} */ (session);
  const login = typeof s.u === 'string' && s.u ? s.u : null;
  const accessToken = typeof s.a === 'string' && s.a ? s.a : null;
  const email = typeof s.e === 'string' ? s.e.trim().toLowerCase() : '';
  if (s.ev === true && email.includes('@')) return { state: 'verified', email, login, accessToken };
  return { state: 'unverified', login, accessToken };
}

module.exports = { EMAIL_NOT_VERIFIED, accountOfSession };

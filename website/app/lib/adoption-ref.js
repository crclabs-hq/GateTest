'use strict';
/**
 * The server half of `?ref=` attribution (GT-D.1): which channel a funnel
 * event came by.
 *
 * A GateTest page that was opened from a printed link repeats the channel as
 * the `x-gt-ref` request header on the calls that book a funnel step
 * (adoption-client.ts). A route that books one reads it here. The header can
 * only ever be one of REF_CHANNELS (src/core/attribution.js), so nothing a
 * client sends can put free text in the table; a missing or unknown value
 * books as 'unattributed'. There is no cookie: the Cookie Policy lists
 * strictly necessary cookies only, and a channel cookie would not be one.
 *
 * Plain CJS (route handlers and node --test both require it).
 */

const { REF_HEADER, refOf } = require('./attribution');
const { recordAdoptionEvent, subjectOf, channelOf } = require('./adoption-events');

/**
 * The valid channel in a request's headers (a Headers object, or anything with
 * `.get(name)`), or null.
 *
 * @param {{ get(name: string): string|null }|null|undefined} headers
 */
function refFromHeaders(headers) {
  try {
    return refOf(headers && typeof headers.get === 'function' ? headers.get(REF_HEADER) : null);
  } catch {
    return null; // error-ok: an unreadable header carries no channel
  }
}

/**
 * Book one funnel event with the channel the request carries.
 * `subject` is the id that makes the event count once (a scan id, a checkout
 * session id, an installation id); omit it for an event that counts each time.
 * Never throws; resolves to recordAdoptionEvent's answer.
 *
 * @param {{ get(name: string): string|null }|null|undefined} headers  the request's headers
 * @param {string} event  one of adoption-events EVENTS
 * @param {{ kind: string, id: unknown }} [subject]
 * @param {{ sql?: Function }} [opts]
 */
async function trackFunnel(headers, event, subject, opts = {}) {
  return recordAdoptionEvent({
    event,
    channel: channelOf(refFromHeaders(headers)),
    subject: subject ? subjectOf(subject.kind, subject.id) : null,
  }, opts);
}

// ── GitHub App installation events (app_install, app_first_scan) ─────────────
//
// `/api/github/callback?setup_action=install&installation_id=<anything>` is a
// plain GET that anyone can send, so an id taken from it is a CLAIM, not a
// fact. Booking it as-is let one person book unlimited installs. An
// installation event is booked only when (1) the id is a canonical positive
// integer and (2) GitHub, asked with the App's own JWT, confirms an
// installation with that id exists. The dedupe key is then the verified id
// (the unique (event, subject) index in adoption-events.js), so a replayed
// callback for a real installation books nothing the second time, and the
// number of rows an outsider can cause is bounded by the number of real
// installations. Not verifiable (no App credentials, GitHub unreachable) is
// "not counted", logged as such, never a guess.

/**
 * A GitHub installation id: digits, no leading zero, at most 15 of them. The
 * shape is canonical on purpose: "0123", "123.0" and "1e2" all reach the same
 * installation through Number(), and each would hash to a different subject.
 */
const INSTALLATION_ID_RE = /^[1-9][0-9]{0,14}$/;

/** The id as a canonical string, or null. */
function installationIdOf(v) {
  return typeof v === 'string' && INSTALLATION_ID_RE.test(v) ? v : null;
}

/**
 * A verifier that asks GitHub, with the App JWT, whether this App has an
 * installation with this id (`GET /app/installations/{id}`).
 *   'verified'      200 and GitHub echoes the same id
 *   'not_verified'  GitHub answered and there is no such installation (404 and the like)
 *   'not_checked'   no App credentials, or GitHub could not be asked
 *
 * @param {{ createAppJwt: () => string, githubApi: (m: string, p: string, t: string) => Promise<{ status: number, data?: any }> }} deps
 * @returns {(id: string) => Promise<'verified'|'not_verified'|'not_checked'>}
 */
function makeInstallationVerifier(deps) {
  const inspect = makeInstallationInspector(deps);
  return async function verifyInstallation(id) {
    return (await inspect(id)).verdict;
  };
}

/**
 * The same single `GET /app/installations/{id}` as the verifier, returning the
 * verdict AND the installation's `account.login` (GT-F.66). accountLogin is set
 * only when the verdict is 'verified' and GitHub sent a non-empty string; every
 * other outcome is null. No extra request is made.
 *
 * @returns {(id: string) => Promise<{ verdict: 'verified'|'not_verified'|'not_checked', accountLogin: string|null }>}
 */
function makeInstallationInspector(deps) {
  return async function inspectInstallation(id) {
    try {
      const jwt = deps.createAppJwt();
      const res = await deps.githubApi('GET', `/app/installations/${id}`, jwt);
      if (res && res.status === 200 && res.data && String(res.data.id) === id) {
        const login = res.data.account && res.data.account.login;
        return { verdict: 'verified', accountLogin: typeof login === 'string' && login !== '' ? login : null };
      }
      if (res && res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 403 && res.status !== 429) return { verdict: 'not_verified', accountLogin: null };
      return { verdict: 'not_checked', accountLogin: null };
    } catch {
      return { verdict: 'not_checked', accountLogin: null }; // error-ok: unverifiable is reported as not counted by the caller
    }
  };
}

/**
 * Book a GitHub App installation event for a VERIFIED installation.
 * `verify` is the verifier above (injected: tests pass a stub).
 *   { recorded: true }                       booked
 *   { recorded: false, duplicate: true }     this installation was already booked for this event
 *   { recorded: false, reason }              not booked: 'invalid-installation-id' | 'not-verified' | 'not-checked' | the writer's reason
 * Never throws; every not-booked answer is logged once, saying it was not counted.
 *
 * @param {{ get(name: string): string|null }|null|undefined} headers
 * @param {'app_install'|'app_first_scan'} event
 * @param {unknown} installationId  the raw query value
 * @param {(id: string) => Promise<string>} verify
 * @param {{ sql?: Function }} [opts]
 */
async function trackInstallation(headers, event, installationId, verify, opts = {}) {
  const id = installationIdOf(installationId);
  if (!id) return notCounted(event, 'invalid-installation-id');
  let verdict = 'not_checked';
  try {
    verdict = typeof verify === 'function' ? await verify(id) : 'not_checked';
  } catch {
    verdict = 'not_checked'; // error-ok: logged below as not counted
  }
  if (verdict === 'not_verified') return notCounted(event, 'not-verified');
  if (verdict !== 'verified') return notCounted(event, 'not-checked');
  return trackFunnel(headers, event, { kind: 'installation', id }, opts);
}

function notCounted(event, reason) {
  console.warn(`[adoption] ${event} not counted: ${reason}`);
  return { recorded: false, reason };
}

module.exports = {
  refFromHeaders, trackFunnel,
  INSTALLATION_ID_RE, installationIdOf, makeInstallationVerifier, makeInstallationInspector, trackInstallation,
};

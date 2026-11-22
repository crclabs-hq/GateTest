'use strict';
/**
 * What the /login page offers — ONE definition (Doctrine #4).
 *
 * Owner directive 2026-09-29: sign-in offers a Merjax account (code ids keep the compatibility name gluecron), Google, and
 * username + password, and every provider the deployment can actually serve
 * is a button. The page decides server-side from the OAuth config getters in
 * customer-session.ts (no client fetch of /api/auth/providers), passes the
 * booleans here, and renders what comes back. A provider whose credentials
 * are unset is not rendered as a button: the initiate route would answer a
 * "not available" page, and a sign-in button that cannot sign you in is the
 * defect /api/auth/providers was written to stop.
 *
 * Plain CJS, like session-gate.js, so `node --test` can require() it with no
 * build step and assert the iff-configured rule directly.
 */

/**
 * Sign-in routes that take `?next=` (a same-origin path, validated by
 * safeNext() on the way in and again in the callback). Merjax first: it is
 * the host we steer customers to, so when it is configured it takes the
 * primary button.
 */
const OAUTH_PROVIDERS = [
  { id: 'gluecron', label: 'Sign in with Merjax', initiate: '/api/auth/gluecron' },
  { id: 'github', label: 'Sign in with GitHub', initiate: '/api/auth/github' },
  { id: 'google', label: 'Continue with Google', initiate: '/api/auth/google' },
  { id: 'gitlab', label: 'Sign in with GitLab', initiate: '/api/auth/gitlab' },
];

/**
 * Providers that are never offered on /login, configured or not. GitLab
 * sign-in exists (app/api/auth/gitlab) but nobody has walked it end to end
 * since the onboarding audit, so it is hidden rather than offered blind
 * (docs/onboarding-audit/05-synthesis.md §3 "Sign in", 2026-10-08).
 */
const HIDDEN = new Set(['gitlab']);

/**
 * Entries shown as unavailable, with the reason, when they cannot be offered:
 * a row that cannot be clicked or focused, never a link that leads nowhere.
 * Merjax's flow is built (app/api/auth/gluecron); it becomes a button once
 * the deployment holds the OAuth client id. The reason never names the
 * variable, because the page is read by customers, not operators.
 */
const UNAVAILABLE = [
  { id: 'gluecron', label: 'Merjax', note: 'Merjax sign-in is not switched on yet.' },
];

function withNext(initiate, next) {
  return next ? `${initiate}?next=${encodeURIComponent(next)}` : initiate;
}

/**
 * The list the page renders, in order. `available` holds the `.ok` of each
 * OAuth config getter; `next` is the already-validated landing path or null;
 * `passwordAuth` is PASSWORD_AUTH_ENABLED from auth-features.ts.
 *
 * Each entry: `{ id, label, href }` for a link, `{ id, label, note }` with no
 * href for an unavailable row (`note` is the reason, a full sentence).
 *
 * @param {{ available?: Record<string, boolean>, next?: string | null, passwordAuth?: boolean }} [opts]
 * @returns {Array<{ id: string, label: string, href?: string, note?: string }>}
 */
function signInProviders({ available = {}, next = null, passwordAuth = false } = {}) {
  /** @type {Array<{ id: string, label: string, href?: string, note?: string }>} */
  const out = [];
  for (const p of OAUTH_PROVIDERS) {
    if (HIDDEN.has(p.id)) continue;
    if (available[p.id] === true) out.push({ id: p.id, label: p.label, href: withNext(p.initiate, next) });
  }
  if (passwordAuth) {
    out.push({ id: 'password', label: 'Email and password', href: withNext('/login/password', next) });
  } else {
    out.push({ id: 'password', label: 'Email and password', note: 'Email and password sign-in is not switched on yet.' });
  }
  for (const c of UNAVAILABLE) {
    if (available[c.id] !== true) out.push({ id: c.id, label: c.label, note: c.note });
  }
  return out;
}

/**
 * Codes the OAuth callbacks redirect to /login?error=<code> with, and the
 * sentence the page shows for each. GitHub's are the original four (#819);
 * Google, GitLab and Merjax (code prefix `gluecron_`, the route's compatibility name) carry a prefix so the copy can name the
 * provider that failed. Anything else falls back to a generic line.
 */
const ERROR_COPY = {
  invalid_state: 'The sign-in request expired or did not match this browser. Start again.',
  token_failed: 'GitHub did not return an access token. Start again.',
  user_failed: 'GitHub did not return your profile. Start again.',
  not_configured: 'GitHub sign-in is not configured on this deployment.',
  google_invalid_state: 'The Google sign-in request expired or did not match this browser. Start again.',
  google_token_failed: 'Google did not return an access token. Start again.',
  google_user_failed: 'Google did not return your profile. Start again.',
  google_not_configured: 'Google sign-in is not configured on this deployment.',
  gitlab_invalid_state: 'The GitLab sign-in request expired or did not match this browser. Start again.',
  gitlab_token_failed: 'GitLab did not return an access token. Start again.',
  gitlab_user_failed: 'GitLab did not return your profile. Start again.',
  gitlab_not_configured: 'GitLab sign-in is not configured on this deployment.',
  gluecron_invalid_state: 'The Merjax sign-in request expired or did not match this browser. Start again.',
  gluecron_token_failed: 'Merjax did not return an access token. Start again.',
  gluecron_user_failed: 'Merjax did not return your profile. Start again.',
  gluecron_email_unverified: 'Merjax has not verified the email address on that account yet. Verify it on Merjax, then start again.',
  gluecron_not_configured: 'Merjax sign-in is not configured on this deployment.',
};

const GENERIC_ERROR = 'Sign-in did not complete. Start again.';

function errorMessage(code) {
  if (!code) return null;
  return ERROR_COPY[code] || GENERIC_ERROR;
}

module.exports = { OAUTH_PROVIDERS, HIDDEN, UNAVAILABLE, signInProviders, ERROR_COPY, GENERIC_ERROR, errorMessage };

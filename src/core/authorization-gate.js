/**
 * Authorization Gate — hard refusal for live-active probes.
 *
 * Active pen-testing (sending SQL injection / XSS / IDOR / path-traversal
 * payloads to a customer's live URL) is legally dangerous without explicit
 * authorization. Unauthorized active probing of a system you don't own is a
 * crime in most jurisdictions (CFAA in the US, Computer Misuse Act in the
 * UK, similar laws elsewhere) regardless of the operator's intent.
 *
 * This module is the single chokepoint for live probes. The RUNNER
 * (src/core/live-probe-runner.js) calls it before the first request of a run,
 * so a module cannot forget it. Default state: refusal.
 *
 * Consent model (ALL must hold):
 *
 *   1. Process-level switch: env var GATETEST_PENTEST_ARMED === '1', and the
 *      kill switch GATETEST_PENTEST_KILL is not engaged (any value but empty,
 *      0 or false engages it; the runner re-checks it before every request).
 *
 *   2. Per-target authorization record: passed in `consent` argument with:
 *      - `url` (string, must match target)
 *      - `acknowledgedAt` (ISO timestamp, must be within 24h)
 *      - `customerToken`: OUR OWN `gt1.` HMAC token (src/core/pentest-auth-token.js),
 *        verified in constant time against GATETEST_PENTEST_AUTH_KEY, unexpired,
 *        not revoked, with the target host inside the host set it signed. No key
 *        configured means refusal ("not tested: authorization key not configured").
 *      - `scope`: the signed scope document ({ hosts, allowIps, limits }); its
 *        digest must equal the one inside the token. The runner enforces it:
 *        hosts, egress exceptions, rate caps.
 *
 *   3. Domain-ownership verification: DNS TXT record at
 *      _gatetest-auth.<domain> must contain the same `customerToken`, for every
 *      host in the scope. This is the SECOND factor: it proves the customer
 *      controls the domain, and it is re-read on every authorize() call (one
 *      per run).
 *
 * Every decision is written to a hash-chained audit log
 * (src/core/pentest-audit-chain.js). A grant whose audit write fails is
 * refused: a safety device that cannot record does not proceed.
 *
 * THIS MODULE IS NOT A POLICY DECISION. It is a SAFETY DEVICE. Probe
 * modules must not bypass it for any reason.
 */

'use strict';

const crypto = require('crypto');
const path = require('path');
const tok = require('./pentest-auth-token');
const { appendChained } = require('./pentest-audit-chain');

// ─── Constants ────────────────────────────────────────────────────────────

// off-by-default: 2026-11-19 same switch as isArmed() below (class d); docs/ops/FEATURE-SWITCHES.md
const ARMED_ENV = 'GATETEST_PENTEST_ARMED';
const KILL_ENV = 'GATETEST_PENTEST_KILL';
const AUDIT_DIR_ENV = 'GATETEST_PENTEST_AUDIT_DIR';
const MAX_CONSENT_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours
const DNS_TXT_PREFIX = '_gatetest-auth';

const AUDIT_LOG_DIR_DEFAULT = path.join(
  process.env.HOME || process.cwd(),
  '.gatetest',
  'audit',
);

// Plain-English text for the "not tested: <reason>" line. Unlisted reasons read as their slug.
const REASON_TEXT = {
  'kill-switch': 'kill switch engaged',
  'process-not-armed': 'live probes are not armed on this worker',
  'authorization-key-not-configured': 'authorization key not configured',
  'no-consent': 'no authorization record supplied',
  'url-mismatch': 'target does not match the authorized URL',
  'consent-stale': 'authorization record is older than 24 hours',
  'token-missing-or-weak': 'authorization token missing',
  'token-malformed': 'authorization token is malformed',
  'token-signature-invalid': 'authorization token was not issued by GateTest',
  'token-expired': 'authorization token has expired',
  'token-revoked': 'authorization token has been revoked',
  'host-not-in-scope': 'target host is outside the signed scope',
  'scope-mismatch': 'scope does not match the signed token',
  'dns-txt-not-found': 'domain ownership proof (DNS TXT) not found',
  'audit-write-failed': 'audit log could not be written',
  'no-authorization': 'no authorization was supplied to the probe runner',
};

// ─── Errors ───────────────────────────────────────────────────────────────

class AuthorizationRefusedError extends Error {
  constructor(reason, details = {}) {
    super(`Pen-test authorization refused: ${reason}`);
    this.name = 'AuthorizationRefusedError';
    this.reason = reason;
    this.details = details;
    /** The one wording every report uses for a refusal: never a pass (Doctrine 1). */
    this.notTested = `not tested: ${REASON_TEXT[reason] || reason}`;
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────

function isArmed() {
  // off-by-default: 2026-11-19 consented exploit proof needs the legal layer and a signing key, which are Craig's (class d); docs/ops/FEATURE-SWITCHES.md
  return process.env[ARMED_ENV] === '1';
}

/** Fail closed: any value other than empty, 0 or false engages the switch. */
function isKilled(env = process.env) {
  const v = env[KILL_ENV];
  if (v === undefined) return false;
  return !['', '0', 'false'].includes(String(v).trim().toLowerCase());
}

function normalizeUrl(input) {
  try {
    const u = new URL(input);
    return u.origin + u.pathname.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function hostnameOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isFreshConsent(acknowledgedAt) {
  if (!acknowledgedAt) return false;
  const t = Date.parse(acknowledgedAt);
  if (Number.isNaN(t)) return false;
  return Date.now() - t <= MAX_CONSENT_AGE_MS;
}

// ─── DNS TXT verification ─────────────────────────────────────────────────

/**
 * Resolve DNS TXT records for `_gatetest-auth.<domain>`. Resolver is
 * injectable so tests can stub without network. Default impl uses Node's
 * dns/promises.
 */
async function resolveAuthTxt(hostname, resolver) {
  if (!hostname) return [];
  const fqdn = `${DNS_TXT_PREFIX}.${hostname}`;
  try {
    if (resolver) return await resolver(fqdn);
    const dns = require('dns/promises');
    const records = await dns.resolveTxt(fqdn);
    return records.flat();
  } catch {
    return [];
  }
}

async function verifyHostOwnership(host, expectedToken, resolver) {
  if (!host || !expectedToken) return false;
  const txts = await resolveAuthTxt(host, resolver);
  return txts.some((t) => typeof t === 'string' && t.trim() === expectedToken);
}

async function verifyDomainOwnership(url, expectedToken, resolver) {
  return verifyHostOwnership(hostnameOf(url), expectedToken, resolver);
}

// ─── Public API ───────────────────────────────────────────────────────────

/** Record a decision in the hash chain. Throws on failure; the caller decides what that means. */
function audit(entry, dir) {
  // The operator's env wins: a repo's config must never redirect the hash chain.
  appendChained(entry, process.env[AUDIT_DIR_ENV] || dir || AUDIT_LOG_DIR_DEFAULT, null);
}

/**
 * Throws AuthorizationRefusedError if the live-probe must not run. Returns
 * an authorization receipt on success.
 *
 * @param {Object} args
 * @param {string} args.url               Target URL (must match consent.url)
 * @param {Object} args.consent           Customer consent record
 * @param {string} args.consent.url       URL the customer authorized
 * @param {string} args.consent.acknowledgedAt   ISO timestamp
 * @param {string} args.consent.customerToken    `gt1.` token, also in DNS
 * @param {Object} args.consent.scope     Signed scope ({ hosts, allowIps, limits })
 * @param {string} [args.actorId]         Customer / session identifier
 * @param {string} [args.actorIp]         Request source IP
 * @param {string} [args.moduleName]      The probe module asking
 * @param {Function} [args.dnsResolver]   Override DNS resolver (tests)
 * @param {string} [args.auditDir]        Override audit-log dir (tests)
 * @param {string} [args.revocationFile]  Override revocation list file (tests)
 * @param {Function} [args.revocationCheck] async (nonce) => boolean, database-backed list
 * @returns {Promise<{granted: true, receipt: object}>}
 */
async function authorize(args) {
  const {
    url, consent, actorId, actorIp, moduleName,
    dnsResolver, auditDir, revocationFile, revocationCheck,
  } = args || {};
  const key = tok.readKey();

  const baseAudit = {
    ts: new Date().toISOString(),
    actorId: actorId || null,
    actorIp: actorIp || null,
    moduleName: moduleName || null,
    url: url || null,
  };

  const refuse = (reason, details) => {
    try { audit({ ...baseAudit, decision: 'refused', reason }, auditDir, key); } catch { /* error-ok: already refusing; the refusal stands */ }
    throw new AuthorizationRefusedError(reason, details);
  };

  if (isKilled()) refuse('kill-switch', { hint: `${KILL_ENV} is set; unset it to allow probes.` });
  if (!isArmed()) refuse('process-not-armed', { hint: `Set ${ARMED_ENV}=1 in the worker environment to enable live probes.` });
  if (!key) refuse('authorization-key-not-configured', { hint: `Set ${tok.KEY_ENV} (at least ${tok.MIN_KEY_LENGTH} characters) in the worker environment.` });
  if (!consent || typeof consent !== 'object') refuse('no-consent', { hint: 'consent object missing' });

  const normUrl = normalizeUrl(url);
  const normConsentUrl = normalizeUrl(consent.url);
  if (!normUrl || !normConsentUrl || normUrl !== normConsentUrl) {
    refuse('url-mismatch', { expected: normConsentUrl, got: normUrl });
  }
  if (!isFreshConsent(consent.acknowledgedAt)) {
    refuse('consent-stale', { acknowledgedAt: consent.acknowledgedAt, maxAgeMs: MAX_CONSENT_AGE_MS });
  }
  if (!consent.customerToken || typeof consent.customerToken !== 'string') refuse('token-missing-or-weak');

  // Our own HMAC: a string the customer wrote is not a token.
  const verdict = tok.verifyToken(consent.customerToken, key);
  if (!verdict.ok) refuse(verdict.reason);
  const payload = verdict.payload;
  const rev = await tok.checkRevoked(payload.nonce, { file: revocationFile, check: revocationCheck });
  if (rev.revoked) refuse('token-revoked', rev.error ? { error: rev.error } : {});

  const scope = consent.scope;
  const scopeHosts = tok.normalizeHosts(scope && scope.hosts);
  if (!scope || typeof scope !== 'object' || tok.scopeDigest(scope) !== payload.scope
      || scopeHosts.join(',') !== payload.hosts.join(',')) {
    refuse('scope-mismatch');
  }
  const targetHost = hostnameOf(url);
  if (!targetHost || !scopeHosts.includes(targetHost)) refuse('host-not-in-scope', { host: targetHost });

  // Second factor: DNS ownership, re-read now, for every host in scope.
  for (const host of scopeHosts) {
    if (!(await verifyHostOwnership(host, consent.customerToken, dnsResolver))) {
      refuse('dns-txt-not-found', { expectedRecord: `${DNS_TXT_PREFIX}.${host}`, host });
    }
  }

  const receipt = {
    grantedAt: new Date().toISOString(),
    url: normUrl,
    actorId: actorId || null,
    moduleName: moduleName || null,
    scope,
    tokenNonce: payload.nonce,
    expiresAt: new Date(payload.exp).toISOString(),
    receiptId: crypto.randomBytes(16).toString('hex'),
  };
  try {
    audit({ ...baseAudit, decision: 'granted', receiptId: receipt.receiptId, scope: payload.scope, nonce: payload.nonce }, auditDir, key);
  } catch (e) {
    throw new AuthorizationRefusedError('audit-write-failed', { error: e.message });
  }
  return { granted: true, receipt };
}

/**
 * Mint a `gt1.` token for one URL's host (customer `customerId`). The matching
 * consent.scope is `{ hosts: [<host>] }`. Fails closed without a key of at least
 * MIN_TOKEN_SECRET_LENGTH characters: there is no default (Gluecron issue #16448).
 */
function generateCustomerToken(customerId, url, secret, opts = {}) {
  const host = hostnameOf(url);
  if (typeof secret !== 'string' || secret.length < tok.MIN_KEY_LENGTH || secret === 'dev-secret-change-me') {
    throw new AuthorizationRefusedError('token-secret-missing-or-weak', {
      message: `generateCustomerToken needs a signing secret of at least ${tok.MIN_KEY_LENGTH} characters; there is no default`,
    });
  }
  return tok.issueToken({ key: secret, scope: opts.scope || { hosts: [host] }, sub: customerId, ...(opts.ttlMs ? { ttlMs: opts.ttlMs } : {}) });
}

module.exports = {
  authorize,
  generateCustomerToken,
  MIN_TOKEN_SECRET_LENGTH: tok.MIN_KEY_LENGTH,
  verifyDomainOwnership,
  AuthorizationRefusedError,
  ARMED_ENV,
  KILL_ENV,
  AUDIT_DIR_ENV,
  KEY_ENV: tok.KEY_ENV,
  DNS_TXT_PREFIX,
  MAX_CONSENT_AGE_MS,
  // exposed for tests
  isArmed,
  isKilled,
  normalizeUrl,
  isFreshConsent,
};

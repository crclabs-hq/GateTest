'use strict';

/**
 * The one network measurement the website grade needs that the page fetch does
 * not make: a real TLS handshake with the site (GT-D.9). Node's fetch only
 * says "it worked"; this reads what the server actually negotiated, so the TLS
 * category is graded on a measurement, not assumed from a 200.
 *
 * Reads, never sends: it connects with certificate verification ON (Node's
 * default), records protocol and expiry, then closes the socket without sending
 * a byte of HTTP. A certificate that fails verification surfaces as an error
 * event with the verifier's code; that is reported as authorized:false with the
 * code (a finding), not as a failed scan.
 *
 * Answers one of two states, never throws:
 *   { status: 'ok', protocol, authorized, authorizationError, daysToExpiry }
 *     (an untrusted chain: authorized:false, authorizationError:<code>, protocol and
 *      daysToExpiry null: the handshake was refused before they were read)
 *   { status: 'unreachable', reason }   -> the TLS category is "not checked"
 * A plain http:// target is not probed (the rubric grades it as plain http).
 *
 * SSRF: the hostname is re-resolved at connect time through a lookup that
 * refuses private and reserved addresses (isPrivateOrReservedIp, the guard's
 * own predicate), so a name that passed validation and then rebinds is refused.
 * An IP literal never reaches a lookup, so it is checked with the same
 * predicate before any socket is opened.
 */

const tls = require('node:tls');
const net = require('node:net');
const { isPrivateOrReservedIp, guardedLookup } = require('./ssrf-guard');

const DEFAULT_TIMEOUT_MS = 6000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Node verifies the chain by default and reports a failure as an 'error' event
 * carrying the verifier's code. That is a measurement (the site presented a
 * certificate that does not verify), not a failure to reach the site: a
 * refused connection or a timeout has no such code and stays "unreachable".
 */
const VERIFICATION_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'HOSTNAME_MISMATCH',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);
const VERIFICATION_CODE_PREFIXES = /^(CERT_|UNABLE_TO_|ERR_TLS_CERT_)/;

function isVerificationFailure(err) {
  const code = err && typeof err.code === 'string' ? err.code : '';
  return VERIFICATION_CODES.has(code) || VERIFICATION_CODE_PREFIXES.test(code);
}

// Node's own TLS / DNS / socket codes: the only error text this reason may carry. Anything else (a message,
// an address, a hostname an error string embeds) is "unknown error" (not-checked-reason.js, allow-list rule).
const KNOWN_ERROR_CODES = /^(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ESOCKETTIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE|ERR_TLS_[A-Z_]+|ERR_SSL_[A-Z_]+|CERT_[A-Z_]+|UNABLE_TO_[A-Z_]+|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|HOSTNAME_MISMATCH)$/;

function describeError(err) {
  // Our own SSRF guard refuses with exactly this fixed token as the message; every other message is dropped.
  const guardRefusal = err && err.message === 'resolves-to-private-address' ? err.message : null;
  const code = err && typeof err.code === 'string' && KNOWN_ERROR_CODES.test(err.code) ? err.code : guardRefusal || 'unknown error';
  return `the TLS handshake did not complete (${code})`;
}

/**
 * @param {string} targetUrl
 * @param {{ timeoutMs?: number, _connect?: Function, _lookup?: Function, _now?: () => number }} [opts]
 *   `_connect`, `_lookup` and `_now` are test seams (same pattern as the SSRF guard's `_dnsAdapter`).
 * @returns {Promise<{status:'ok', protocol:(string|null), authorized:boolean, authorizationError:(string|null), daysToExpiry:(number|null)}|{status:'unreachable', reason:string}>}
 */
function probeTls(targetUrl, opts = {}) {
  const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;
  const connect = opts._connect || tls.connect;
  const now = opts._now || Date.now;
  let url;
  try { url = new URL(targetUrl); } catch {
    return Promise.resolve({ status: 'unreachable', reason: 'the URL could not be parsed' });
  }
  if (url.protocol !== 'https:') {
    return Promise.resolve({ status: 'unreachable', reason: 'the URL is not https, so there is no TLS to probe' });
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  // Node skips `lookup` for an IP literal, so the rebinding guard below never sees one.
  if (net.isIP(host) && isPrivateOrReservedIp(host)) {
    return Promise.resolve({ status: 'unreachable', reason: 'resolves-to-private-address' });
  }
  return new Promise((resolve) => {
    let settled = false;
    let socket = null;
    const finish = (answer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (socket) socket.destroy(); } catch { /* error-ok — closing a socket that is already gone */ }
      resolve(answer);
    };
    const timer = setTimeout(() => finish({ status: 'unreachable', reason: `no TLS handshake within ${Math.round(timeoutMs / 1000)} s` }), timeoutMs);
    try {
      socket = connect({
        host,
        port: Number(url.port) || 443,
        ...(net.isIP(host) ? {} : { servername: host }),
        lookup: opts._lookup || guardedLookup,
      }, () => {
        const cert = typeof socket.getPeerCertificate === 'function' ? socket.getPeerCertificate() : null;
        const validTo = cert && cert.valid_to ? Date.parse(cert.valid_to) : NaN;
        finish({
          status: 'ok',
          protocol: typeof socket.getProtocol === 'function' ? socket.getProtocol() : null,
          authorized: socket.authorized === true,
          authorizationError: socket.authorized === true ? null : String(socket.authorizationError || 'verification failed'),
          daysToExpiry: Number.isFinite(validTo) ? Math.floor((validTo - now()) / DAY_MS) : null,
        });
      });
      socket.on('error', (err) => finish(isVerificationFailure(err)
        ? { status: 'ok', protocol: null, authorized: false, authorizationError: String(err.code), daysToExpiry: null }
        : { status: 'unreachable', reason: describeError(err) }));
    } catch (err) {
      finish({ status: 'unreachable', reason: describeError(err) });
    }
  });
}

module.exports = { probeTls, DEFAULT_TIMEOUT_MS };

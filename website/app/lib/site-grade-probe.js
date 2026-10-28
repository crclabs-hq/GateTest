'use strict';

/**
 * The one network measurement the website grade needs that the page fetch does
 * not make: a real TLS handshake with the site (GT-D.9). Node's fetch only
 * says "it worked"; this reads what the server actually negotiated, so the TLS
 * category is graded on a measurement, not assumed from a 200.
 *
 * Reads, never sends: it connects, records protocol, certificate trust and
 * expiry, then closes the socket without sending a byte of HTTP. Certificate
 * trust is recorded rather than enforced (rejectUnauthorized is off) so a bad
 * certificate is reported as a finding instead of a failed scan.
 *
 * Answers one of two states, never throws:
 *   { status: 'ok', protocol, authorized, authorizationError, daysToExpiry }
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
const dns = require('node:dns');
const net = require('node:net');
const { isPrivateOrReservedIp } = require('./ssrf-guard');

const DEFAULT_TIMEOUT_MS = 6000;
const DAY_MS = 24 * 60 * 60 * 1000;

function guardedLookup(hostname, options, callback) {
  dns.lookup(hostname, options, (err, address, family) => {
    if (err) return callback(err);
    const list = Array.isArray(address) ? address : [{ address, family }];
    for (const a of list) {
      if (isPrivateOrReservedIp(a.address)) return callback(new Error('resolves-to-private-address'));
    }
    return callback(null, address, family);
  });
}

function describeError(err) {
  const code = err && (err.code || err.message);
  return `the TLS handshake did not complete (${String(code || 'unknown error').slice(0, 80)})`;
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
        rejectUnauthorized: false,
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
      socket.on('error', (err) => finish({ status: 'unreachable', reason: describeError(err) }));
    } catch (err) {
      finish({ status: 'unreachable', reason: describeError(err) });
    }
  });
}

module.exports = { probeTls, DEFAULT_TIMEOUT_MS };

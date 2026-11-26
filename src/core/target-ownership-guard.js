'use strict';

/**
 * Cryptographic Target Ownership & Sandbox Guard (`target-ownership-guard.js`).
 *
 * Fail-closed gate enforced before any runtime compliance assertion can touch
 * an HTTP target:
 *   1. Unconditionally blocks non-HTTP(S) schemes and cloud metadata / link-local
 *      addresses (169.254.x.x, fe80::, fd00::, 0.0.0.0).
 *   2. Permits local loopback sandboxes (`127.0.0.1`, `localhost`, `::1`,
 *      `*.localhost`) without external network egress.
 *   3. Refuses ALL non-loopback targets unless the caller provides a signed or
 *      pre-shared challenge token AND ownership is verified via constant-time
 *      comparison against `/.well-known/gatetest-verify.txt` (or supplied proof).
 */

const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().trim();
  return LOOPBACK_HOSTS.has(h) || h.endsWith('.localhost');
}

function isBlockedMetadataOrLinkLocal(hostname) {
  const h = String(hostname || '').toLowerCase().trim().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === '0.0.0.0' || h === '::') return true;
  if (h.startsWith('169.254.')) return true;
  if (h === 'metadata.google.internal' || h === 'metadata.goog') return true;
  if (h.startsWith('fe80:') || h.startsWith('fd00:') || h.startsWith('fc00:')) return true;
  return false;
}

function constantTimeTokenMatch(expected, actual) {
  const a = Buffer.from(String(expected || '').trim(), 'utf8');
  const b = Buffer.from(String(actual || '').trim(), 'utf8');
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function fetchWellKnownText(originUrl, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const verifyUrl = new URL('/.well-known/gatetest-verify.txt', originUrl);
    const transport = verifyUrl.protocol === 'https:' ? https : http;
    const req = transport.request(verifyUrl, { method: 'GET', timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        done({ ok: false, reason: `http_${res.statusCode}` });
        return;
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        if (body.length < 4096) body += chunk;
      });
      res.on('end', () => done({ ok: true, body: body.trim() }));
    });
    req.on('timeout', () => {
      req.destroy();
      done({ ok: false, reason: 'timeout' });
    });
    req.on('error', (err) => done({ ok: false, reason: err ? err.code || 'network_error' : 'network_error' }));
    req.end();
  });
}

/**
 * Verify whether GateTest is authorized to run defensive compliance assertions
 * against `targetUrl`. Always fails closed on invalid, metadata, or unverified targets.
 *
 * @param {string} targetUrl
 * @param {{
 *   allowLoopback?: boolean,
 *   airgap?: boolean,
 *   expectedChallengeToken?: string,
 *   suppliedProofText?: string,
 *   fetchProof?: (url: URL) => Promise<{ ok: boolean, body?: string, reason?: string }>,
 * }} [options]
 * @returns {Promise<{ authorized: boolean, mode: string, reason: string, origin?: string }>}
 */
async function verifyTargetOwnership(targetUrl, options = {}) {
  let parsed;
  try {
    parsed = new URL(String(targetUrl || ''));
  } catch (err) {
    return { authorized: false, mode: 'refused', reason: err ? 'invalid_url' : 'invalid_url' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { authorized: false, mode: 'refused', reason: `disallowed_scheme:${parsed.protocol}` };
  }

  if (isBlockedMetadataOrLinkLocal(parsed.hostname)) {
    return { authorized: false, mode: 'refused', reason: 'blocked_metadata_or_link_local' };
  }

  if (isLoopbackHost(parsed.hostname)) {
    if (options.allowLoopback === false) {
      return { authorized: false, mode: 'refused', reason: 'loopback_disabled_by_policy' };
    }
    return { authorized: true, mode: 'loopback-sandbox', reason: 'loopback_sandbox_allowed', origin: parsed.origin };
  }

  // Non-loopback target: refused unconditionally in air-gap mode
  if (options.airgap === true || process.env.GATETEST_AIRGAP === '1') {
    return { authorized: false, mode: 'refused', reason: 'airgap_blocks_external_target' };
  }

  const expected = String(options.expectedChallengeToken || '').trim();
  if (expected.length < 16) {
    return { authorized: false, mode: 'refused', reason: 'missing_ownership_challenge_token' };
  }

  // Allow offline deterministic proof verification or live /.well-known/gatetest-verify.txt check
  let proofText = options.suppliedProofText;
  if (typeof proofText !== 'string') {
    const fetcher = typeof options.fetchProof === 'function' ? options.fetchProof : fetchWellKnownText;
    const fetched = await fetcher(parsed);
    if (!fetched || !fetched.ok) {
      return { authorized: false, mode: 'refused', reason: `well_known_unreachable:${(fetched && fetched.reason) || 'unknown'}` };
    }
    proofText = fetched.body;
  }

  const lines = String(proofText || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const matched = lines.some((line) => {
    const normalized = line.replace(/^gatetest-verify=/i, '').trim();
    return constantTimeTokenMatch(expected, normalized);
  });

  if (!matched) {
    return { authorized: false, mode: 'refused', reason: 'ownership_token_mismatch' };
  }

  return { authorized: true, mode: 'verified-owner', reason: 'well_known_token_verified', origin: parsed.origin };
}

module.exports = {
  verifyTargetOwnership,
  isLoopbackHost,
  isBlockedMetadataOrLinkLocal,
  constantTimeTokenMatch,
};

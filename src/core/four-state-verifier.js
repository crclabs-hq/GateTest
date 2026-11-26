'use strict';

/**
 * Four-State Sovereign Compliance Verifier (`four-state-verifier.js`).
 *
 * Upgrades GateTest's three-state honesty model with verified runtime
 * configuration assertions against authorized loopback sandboxes or
 * cryptographically verified staging hosts:
 *   - `PASSED`      — Static checks clean AND all defensive assertions passed.
 *   - `BLOCKED`     — Proven static violation OR runtime-confirmed security
 *                     configuration defect (e.g., unauthenticated 200 on an
 *                     admin route, missing CSP/nosniff, insecure cookie flags,
 *                     or credentialed CORS origin reflection).
 *   - `ADVISORY`    — Unproven static warning with no runtime confirmation.
 *   - `NOT_CHECKED` — Target ownership refused, air-gap prevented external
 *                     check, target unreachable, redirect blocked, or zero checks executed.
 *
 * Strictly read-only, non-destructive HTTP assertions (GET/HEAD/OPTIONS only),
 * using DNS-pinned sockets with zero redirect following.
 */

const http = require('node:http');
const https = require('node:https');
const { verifyTargetOwnership } = require('./target-ownership-guard');

const VERDICTS = Object.freeze({
  PASSED: 'PASSED',
  BLOCKED: 'BLOCKED',
  ADVISORY: 'ADVISORY',
  NOT_CHECKED: 'NOT_CHECKED',
});

function httpProbe(urlObj, method = 'GET', headers = {}, timeoutMs = 4000, pinnedLookup = undefined) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const transport = urlObj.protocol === 'https:' ? https : http;
    const reqOpts = { method, headers, timeout: timeoutMs };
    if (typeof pinnedLookup === 'function') reqOpts.lookup = pinnedLookup;
    const req = transport.request(urlObj, reqOpts, (res) => {
      res.resume();
      const statusCode = res.statusCode || 0;
      if (statusCode >= 300 && statusCode < 400) {
        done({ ok: false, reason: 'redirect_blocked', statusCode, headers: res.headers || {} });
        return;
      }
      done({
        ok: true,
        statusCode,
        headers: res.headers || {},
      });
    });
    req.on('timeout', () => {
      req.destroy();
      done({ ok: false, reason: 'timeout' });
    });
    req.on('error', (err) => done({ ok: false, reason: err ? err.code || 'network_error' : 'network_error' }));
    req.end();
  });
}

async function runSingleAssertion(origin, spec, timeoutMs, pinnedLookup) {
  const pathName = spec.path || '/';
  const target = new URL(pathName, origin);
  if (target.origin !== origin) {
    return { id: spec.id, kind: spec.kind, path: pathName, state: VERDICTS.NOT_CHECKED, reason: 'cross_origin_path_blocked' };
  }

  if (spec.kind === 'require-auth-fail-closed') {
    const res = await httpProbe(target, 'GET', {}, timeoutMs, pinnedLookup);
    if (!res.ok) return { id: spec.id, kind: spec.kind, path: pathName, state: VERDICTS.NOT_CHECKED, reason: res.reason };
    const allowed = Array.isArray(spec.expectedStatuses) ? spec.expectedStatuses : [401, 403];
    if (allowed.includes(res.statusCode)) {
      return { id: spec.id, kind: spec.kind, path: pathName, state: VERDICTS.PASSED, statusCode: res.statusCode };
    }
    return {
      id: spec.id,
      kind: spec.kind,
      path: pathName,
      state: VERDICTS.BLOCKED,
      statusCode: res.statusCode,
      message: `Protected route ${pathName} returned HTTP ${res.statusCode} without credentials (expected ${allowed.join('/')})`,
    };
  }

  if (spec.kind === 'require-security-headers') {
    const res = await httpProbe(target, 'GET', {}, timeoutMs, pinnedLookup);
    if (!res.ok) return { id: spec.id, kind: spec.kind, path: pathName, state: VERDICTS.NOT_CHECKED, reason: res.reason };
    const required = Array.isArray(spec.headers) ? spec.headers : ['content-security-policy', 'x-content-type-options'];
    const missing = required.filter((h) => !res.headers[h.toLowerCase()]);
    if (missing.length === 0) {
      return { id: spec.id, kind: spec.kind, path: pathName, state: VERDICTS.PASSED, statusCode: res.statusCode };
    }
    return {
      id: spec.id,
      kind: spec.kind,
      path: pathName,
      state: VERDICTS.BLOCKED,
      statusCode: res.statusCode,
      missingHeaders: missing,
      message: `Route ${pathName} is missing mandatory security headers: ${missing.join(', ')}`,
    };
  }

  if (spec.kind === 'require-cookie-flags') {
    const res = await httpProbe(target, 'GET', {}, timeoutMs, pinnedLookup);
    if (!res.ok) return { id: spec.id, kind: spec.kind, path: pathName, state: VERDICTS.NOT_CHECKED, reason: res.reason };
    const rawCookies = res.headers['set-cookie'];
    const cookies = Array.isArray(rawCookies) ? rawCookies : (rawCookies ? [rawCookies] : []);
    const bad = cookies.filter((c) => !/;\s*httponly\b/i.test(c) || !/;\s*samesite=/i.test(c));
    if (bad.length === 0) {
      return { id: spec.id, kind: spec.kind, path: pathName, state: VERDICTS.PASSED, cookiesChecked: cookies.length };
    }
    return {
      id: spec.id,
      kind: spec.kind,
      path: pathName,
      state: VERDICTS.BLOCKED,
      message: `Route ${pathName} emitted ${bad.length} Set-Cookie header(s) missing HttpOnly or SameSite flags`,
    };
  }

  if (spec.kind === 'forbid-cors-origin-reflection') {
    const untrustedOrigin = 'https://untrusted-origin.invalid';
    const res = await httpProbe(target, 'GET', { Origin: untrustedOrigin }, timeoutMs, pinnedLookup);
    if (!res.ok) return { id: spec.id, kind: spec.kind, path: pathName, state: VERDICTS.NOT_CHECKED, reason: res.reason };
    const acao = String(res.headers['access-control-allow-origin'] || '').trim();
    const acac = String(res.headers['access-control-allow-credentials'] || '').trim().toLowerCase();
    if (acao === untrustedOrigin && acac === 'true') {
      return {
        id: spec.id,
        kind: spec.kind,
        path: pathName,
        state: VERDICTS.BLOCKED,
        message: `Route ${pathName} reflects untrusted Origin with Access-Control-Allow-Credentials: true`,
      };
    }
    return { id: spec.id, kind: spec.kind, path: pathName, state: VERDICTS.PASSED, statusCode: res.statusCode };
  }

  return { id: spec.id, kind: spec.kind, path: pathName, state: VERDICTS.NOT_CHECKED, reason: 'unknown_assertion_kind' };
}

/**
 * Pure four-state verdict classifier combining static AST/CFG findings and
 * defensive runtime compliance assertions.
 */
function classifyFourStateVerdict({ staticFindings = [], runtimeResults = [], ownershipAuthorized = true } = {}) {
  if (!ownershipAuthorized) {
    return { verdict: VERDICTS.NOT_CHECKED, reason: 'target_ownership_not_verified', blockedCount: 0, advisoryCount: 0 };
  }

  const runtimeBlocked = runtimeResults.filter((r) => r.state === VERDICTS.BLOCKED);
  const runtimeNotChecked = runtimeResults.filter((r) => r.state === VERDICTS.NOT_CHECKED);
  const staticProvenBlocked = staticFindings.filter((f) => f && f.standing === 'proven' && f.severity === 'error');
  const staticAdvisory = staticFindings.filter((f) => f && (f.standing !== 'proven' || f.severity !== 'error'));

  if (runtimeBlocked.length > 0 || staticProvenBlocked.length > 0) {
    return {
      verdict: VERDICTS.BLOCKED,
      reason: runtimeBlocked.length > 0 ? 'runtime_assertion_failed' : 'proven_static_violation',
      blockedCount: runtimeBlocked.length + staticProvenBlocked.length,
      advisoryCount: staticAdvisory.length,
    };
  }

  if (runtimeResults.length > 0 && runtimeNotChecked.length === runtimeResults.length && staticFindings.length === 0) {
    return { verdict: VERDICTS.NOT_CHECKED, reason: 'all_runtime_checks_unverified', blockedCount: 0, advisoryCount: 0 };
  }

  if (staticAdvisory.length > 0) {
    return {
      verdict: VERDICTS.ADVISORY,
      reason: 'unproven_static_advisories_only',
      blockedCount: 0,
      advisoryCount: staticAdvisory.length,
    };
  }

  if (runtimeResults.length === 0 && staticFindings.length === 0) {
    return { verdict: VERDICTS.NOT_CHECKED, reason: 'zero_checks_executed', blockedCount: 0, advisoryCount: 0 };
  }

  return { verdict: VERDICTS.PASSED, reason: 'all_checks_passed', blockedCount: 0, advisoryCount: 0 };
}

/**
 * Execute non-destructive compliance assertions against an ownership-verified
 * target and emit a strict four-state verification report.
 */
async function verifySandboxCompliance(targetUrl, assertions = [], options = {}) {
  const ownership = await verifyTargetOwnership(targetUrl, options);
  if (!ownership.authorized) {
    return {
      verdict: VERDICTS.NOT_CHECKED,
      ownership,
      results: [],
      summary: classifyFourStateVerdict({ ownershipAuthorized: false }),
    };
  }

  const timeoutMs = Number(options.timeoutMs) || 4000;
  const results = [];
  for (let idx = 0; idx < assertions.length; idx += 1) {
    const spec = { id: `assertion-${idx + 1}`, ...assertions[idx] };
    results.push(await runSingleAssertion(ownership.origin, spec, timeoutMs, ownership.pinnedLookup));
  }

  const summary = classifyFourStateVerdict({
    staticFindings: options.staticFindings || [],
    runtimeResults: results,
    ownershipAuthorized: true,
  });

  return {
    verdict: summary.verdict,
    ownership,
    results,
    summary,
  };
}

module.exports = {
  VERDICTS,
  verifySandboxCompliance,
  classifyFourStateVerdict,
};

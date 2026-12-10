'use strict';

/**
 * Hosted-scan dispatch to the compute-tier microVM broker (GT-3.2).
 *
 * The broker is named by env (vault-rendered, never hard-coded):
 *   GATETEST_COMPUTE_BROKER_URL    https URL (http only for loopback)
 *   GATETEST_COMPUTE_BROKER_TOKEN  bearer token; also the HMAC key of the
 *                                  result signature
 * Request spec and result verification come from microvm-job-contract.js (the
 * one definition). Verdicts for compute isolation:
 *   VERIFIED     broker ran it on firecracker-microvm, digest and signature ok
 *   NOT CHECKED  broker unset, unreachable, snapshot unavailable, bad result:
 *                the caller falls back to the existing local path and says so
 *   BLOCKED      the broker reported a non-microVM backend (silent downgrade):
 *                the result is discarded and there is NO fallback
 * No state is kept between calls.
 */

const crypto = require('crypto');
const { buildMicroVmScanJobSpec, verifyMicroVmDispatchResult } = require('./microvm-job-contract');

const URL_ENV = 'GATETEST_COMPUTE_BROKER_URL';
const TOKEN_ENV = 'GATETEST_COMPUTE_BROKER_TOKEN';
const SIGNATURE_RE = /^[0-9a-f]{64}$/i;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

function outcome(status, reason, extra = {}) {
  return { status, reason, fallbackToLocal: status === 'NOT CHECKED', result: null, ...extra };
}

function resolveBrokerConfig(env = process.env) {
  const rawUrl = (env[URL_ENV] || '').trim();
  const token = (env[TOKEN_ENV] || '').trim();
  if (!rawUrl || !token) return { configured: false, reason: `${URL_ENV} and ${TOKEN_ENV} are not both set` };
  let url;
  try { url = new URL(rawUrl); } catch { return { configured: false, reason: `${URL_ENV} is not a valid URL` }; }
  const secure = url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname));
  if (!secure || url.username || url.password) {
    return { configured: false, reason: `${URL_ENV} must be https (http only on loopback) with no embedded credentials` };
  }
  return { configured: true, url: url.toString(), token };
}

function signDigest(token, digestHex) {
  return crypto.createHmac('sha256', token).update(String(digestHex).toLowerCase(), 'utf8').digest('hex');
}

function signatureValid(token, digestHex, signature) {
  if (typeof signature !== 'string' || !SIGNATURE_RE.test(signature)) return false;
  return crypto.timingSafeEqual(Buffer.from(signDigest(token, digestHex), 'hex'), Buffer.from(signature, 'hex'));
}

async function postJob(cfg, spec, fetchImpl, timeoutMs) {
  const res = await fetchImpl(cfg.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.token}` },
    body: JSON.stringify({ spec }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`broker answered HTTP ${res.status}`);
  return res.json();
}

/**
 * @param {object} job   fields for buildMicroVmScanJobSpec (scanId, tenantId, snapshot*, suite, tier ...)
 * @param {object} [deps] { env, fetchImpl, timeoutMs }
 */
async function dispatchToComputeBroker(job, deps = {}) {
  const { env = process.env, fetchImpl = globalThis.fetch, timeoutMs } = deps;
  const cfg = resolveBrokerConfig(env);
  if (!cfg.configured) return outcome('NOT CHECKED', `compute isolation not checked: ${cfg.reason}`);
  const built = buildMicroVmScanJobSpec(job);
  if (!built.ok) {
    return outcome('NOT CHECKED', `compute isolation not checked: job spec rejected (${built.violations.map((v) => v.code).join(', ')})`);
  }
  const wait = Number.isInteger(timeoutMs) ? timeoutMs : built.spec.resources.timeoutMs + 15000;
  let reply;
  try {
    reply = await postJob(cfg, built.spec, fetchImpl, wait);
  } catch (err) {
    return outcome('NOT CHECKED', `compute isolation not checked: broker unreachable (${err && err.name === 'TimeoutError' ? 'timeout' : (err && err.message) || 'error'})`);
  }
  const verified = verifyMicroVmDispatchResult(reply);
  if (verified.status === 'BLOCKED') return outcome('BLOCKED', verified.reason, { violations: verified.violations });
  if (!verified.ok) return outcome('NOT CHECKED', `compute isolation not checked: ${verified.reason}`, { violations: verified.violations });
  if (!signatureValid(cfg.token, verified.verifiedDigestSha256, reply.signature)) {
    return outcome('NOT CHECKED', 'compute isolation not checked: broker result signature missing or invalid');
  }
  return { status: 'VERIFIED', reason: verified.reason, fallbackToLocal: false, result: verified.payload, specDigestSha256: built.spec.specDigestSha256 };
}

/**
 * Minimal worker hook. Wraps runScan(repoUrl, tier, opts): with a broker and a
 * snapshot it dispatches; otherwise it runs the existing local scan and labels
 * the result `computeIsolation: NOT CHECKED`. A downgrade returns a NOT CHECKED
 * scan result instead of running locally.
 * deps.resolveSnapshot(repoUrl, opts) -> job fields | null (snapshot provider).
 */
function withComputeDispatch(runScan, deps = {}) {
  const { resolveSnapshot, ...rest } = deps;
  const label = (scan, c) => (scan && typeof scan === 'object' ? { ...scan, computeIsolation: c } : scan);
  return async function runScanViaCompute(repoUrl, tier, opts) {
    const local = () => (opts === undefined ? runScan(repoUrl, tier) : runScan(repoUrl, tier, opts));
    const cfg = resolveBrokerConfig(rest.env || process.env);
    if (!cfg.configured) return label(await local(), { status: 'NOT CHECKED', reason: cfg.reason });
    let job = null;
    try { job = typeof resolveSnapshot === 'function' ? await resolveSnapshot(repoUrl, opts) : null; } catch { job = null; }
    if (!job) return label(await local(), { status: 'NOT CHECKED', reason: 'no immutable snapshot available for compute dispatch' });
    const out = await dispatchToComputeBroker(job, rest);
    if (out.status === 'VERIFIED') return label(out.result, { status: 'VERIFIED', specDigestSha256: out.specDigestSha256 });
    if (out.status === 'BLOCKED') {
      return { notChecked: true, error: out.reason, computeIsolation: { status: 'BLOCKED', reason: out.reason } };
    }
    return label(await local(), { status: 'NOT CHECKED', reason: out.reason });
  };
}

module.exports = { URL_ENV, TOKEN_ENV, resolveBrokerConfig, signDigest, dispatchToComputeBroker, withComputeDispatch };

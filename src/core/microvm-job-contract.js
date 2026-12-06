'use strict';

/**
 * Per-scan microVM job isolation contract and fail-closed downgrade guard (GT-3.2).
 * Enforces firecracker-microvm execution, zero silent downgrade, zero egress by
 * default, bounded resources, and zero host secrets in the guest env envelope.
 */

const crypto = require('crypto');

const REQUIRED_ISOLATION_BACKEND = 'firecracker-microvm';
const SCHEMA_VERSION = 'gatetest.microvm.job/v1';

const RESOURCE_BOUNDS = Object.freeze({
  minVcpu: 1, maxVcpu: 4,
  minMemoryMb: 256, maxMemoryMb: 4096,
  minDiskMb: 1, maxDiskMb: 4096,
  minTimeoutMs: 1000, maxTimeoutMs: 600000,
});

const TIER_PROFILES = Object.freeze({
  small: Object.freeze({ vcpu: 1, memoryMb: 512, diskMb: 1024, timeoutMs: 180000, allowProbeEgress: false }),
  medium: Object.freeze({ vcpu: 2, memoryMb: 1024, diskMb: 2048, timeoutMs: 300000, allowProbeEgress: false }),
  large: Object.freeze({ vcpu: 4, memoryMb: 4096, diskMb: 4096, timeoutMs: 600000, allowProbeEgress: false }),
  'live-probe': Object.freeze({ vcpu: 2, memoryMb: 2048, diskMb: 2048, timeoutMs: 300000, allowProbeEgress: true }),
});

const STRICT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{2,63}$/;
const SUITE_RE = /^[a-z][a-z0-9-]{1,31}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const ENV_KEY_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const SNAPSHOT_URI_RE = /^(?:s3|oci|cas|https):\/\/[a-zA-Z0-9._~:/?#[\]!$&'()*+,;=-]{3,500}$/;

const FORBIDDEN_ENV_KEY_RE = /(?:SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|API_KEY|PRIVATE_KEY|SIGNING_KEY|MASTER_KEY|DATABASE_URL|POSTGRES|PGPASSWORD|REDIS_URL|MONGO_URI|ADMIN_|SSH_|AWS_|GCP_|AZURE_|BILLING_|PAYMENT_|VAULT_|SESSION_|COOKIE_|JWT_|HMAC_|ENCRYPTION_|NPM_|GITHUB_APP|OAUTH_|RESEND_|SMTP_|SENDGRID_|ANTHROPIC_|OPENAI_|CLOUDFLARE_|MERJAX_)/i;

const FORBIDDEN_ENV_VALUE_PATTERNS = Object.freeze([
  /^(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqp|mssql):\/\//i,
  /:\/\/[^\s/:@]+:[^\s/@]+@/,
  /-----BEGIN [A-Z0-9 ]+KEY-----/,
  /\bssh-(?:rsa|ed25519|ecdsa)\s+[A-Za-z0-9+/=]{20,}/,
  /\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{16,}\b/,
  /\b(?:glpat|npm)_[A-Za-z0-9_-]{10,}\b/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}\b/,
  /\bsk-(?:ant|proj)-[A-Za-z0-9_-]{16,}\b/,
]);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function addViolation(violations, code, field, message) {
  violations.push({ code, field, message });
}

function computePayloadDigest(payload) {
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

function digestsEqual(aHex, bHex) {
  const aBuf = Buffer.from(aHex.toLowerCase(), 'hex');
  const bBuf = Buffer.from(bHex.toLowerCase(), 'hex');
  return aBuf.length === bBuf.length && crypto.timingSafeEqual(aBuf, bBuf);
}

function validateIsolationAndNetwork(opts, violations) {
  if (opts.allowContainerFallback !== false) {
    addViolation(violations, 'CONTAINER_FALLBACK_FORBIDDEN', 'allowContainerFallback', 'allowContainerFallback must be false; silent downgrade to shared containers or in-process execution is forbidden');
  }
  if (opts.isolationBackend !== REQUIRED_ISOLATION_BACKEND) {
    addViolation(violations, 'ISOLATION_BACKEND_FORBIDDEN', 'isolationBackend', `isolationBackend must be ${REQUIRED_ISOLATION_BACKEND}`);
  }
  const profile = Object.prototype.hasOwnProperty.call(TIER_PROFILES, opts.tier) ? TIER_PROFILES[opts.tier] : null;
  if (!profile) addViolation(violations, 'UNKNOWN_COMPUTE_TIER', 'tier', `Unsupported compute tier "${String(opts.tier)}"`);
  const egressAllowed = opts.networkPolicy === 'none'
    || (opts.networkPolicy === 'allowlist-probe' && Boolean(profile && profile.allowProbeEgress));
  if (!egressAllowed) {
    addViolation(violations, 'NETWORK_EGRESS_FORBIDDEN', 'networkPolicy', 'networkPolicy must be none unless using the allow-listed live-probe tier');
  }
  return profile;
}

function validateIdentityAndSnapshot(input, suite, violations) {
  if (typeof input.scanId !== 'string' || !STRICT_ID_RE.test(input.scanId)) {
    addViolation(violations, 'INVALID_SCAN_ID', 'scanId', 'scanId must be 3-64 alphanumeric/hyphen/underscore characters');
  }
  if (typeof input.tenantId !== 'string' || !STRICT_ID_RE.test(input.tenantId)) {
    addViolation(violations, 'INVALID_TENANT_ID', 'tenantId', 'tenantId must be 3-64 alphanumeric/hyphen/underscore characters');
  }
  if (typeof input.snapshotSha256 !== 'string' || !SHA256_HEX_RE.test(input.snapshotSha256)) {
    addViolation(violations, 'INVALID_SNAPSHOT_SHA256', 'snapshotSha256', 'snapshotSha256 must be a 64-character hex digest');
  }
  const uri = input.snapshotUri;
  const badUri = typeof uri !== 'string' || !SNAPSHOT_URI_RE.test(uri) || uri.includes('..') || uri.includes('@') || /[\r\n\0]/.test(uri);
  if (badUri) {
    addViolation(violations, 'INVALID_SNAPSHOT_URI', 'snapshotUri', 'snapshotUri must be a clean immutable s3/oci/cas/https URI without host file paths or embedded credentials');
  }
  if (typeof suite !== 'string' || !SUITE_RE.test(suite)) {
    addViolation(violations, 'INVALID_SUITE', 'suite', 'suite must be a lowercase suite identifier (2-32 chars)');
  }
}

function validateResources(input, profile, violations) {
  const resolved = {
    vcpu: input.vcpu !== undefined ? input.vcpu : (profile ? profile.vcpu : NaN),
    memoryMb: input.memoryMb !== undefined ? input.memoryMb : (profile ? profile.memoryMb : NaN),
    diskMb: input.diskMb !== undefined ? input.diskMb : (profile ? profile.diskMb : NaN),
    timeoutMs: input.timeoutMs !== undefined ? input.timeoutMs : (profile ? profile.timeoutMs : NaN),
  };
  const checks = [
    ['vcpu', resolved.vcpu, RESOURCE_BOUNDS.minVcpu, RESOURCE_BOUNDS.maxVcpu],
    ['memoryMb', resolved.memoryMb, RESOURCE_BOUNDS.minMemoryMb, RESOURCE_BOUNDS.maxMemoryMb],
    ['diskMb', resolved.diskMb, RESOURCE_BOUNDS.minDiskMb, RESOURCE_BOUNDS.maxDiskMb],
    ['timeoutMs', resolved.timeoutMs, RESOURCE_BOUNDS.minTimeoutMs, RESOURCE_BOUNDS.maxTimeoutMs],
  ];
  for (const [field, val, min, max] of checks) {
    if (typeof val !== 'number' || !Number.isInteger(val) || val < min || val > max) {
      addViolation(violations, 'RESOURCE_OUT_OF_BOUNDS', field, `${field} must be an integer between ${min} and ${max}`);
    }
  }
  return resolved;
}

function validateGuestEnv(env, violations) {
  if (!isPlainObject(env)) {
    addViolation(violations, 'INVALID_GUEST_ENV', 'env', 'env must be a plain key/value object');
    return {};
  }
  const clean = {};
  for (const [key, value] of Object.entries(env)) {
    if (!ENV_KEY_RE.test(key)) addViolation(violations, 'INVALID_ENV_KEY', `env.${key}`, `Guest env key "${key}" is malformed`);
    else if (typeof value !== 'string') addViolation(violations, 'INVALID_ENV_VALUE', `env.${key}`, `Guest env value for "${key}" must be a string`);
    else if (FORBIDDEN_ENV_KEY_RE.test(key)) addViolation(violations, 'HOST_SECRET_IN_GUEST_ENV', `env.${key}`, `Platform secret or credential key "${key}" is forbidden in microVM guest env`);
    else if (FORBIDDEN_ENV_VALUE_PATTERNS.some((re) => re.test(value))) addViolation(violations, 'HOST_SECRET_VALUE_IN_GUEST_ENV', `env.${key}`, `Guest env "${key}" contains a credential, private key, or database URL`);
    else clean[key] = value;
  }
  return clean;
}

function buildMicroVmScanJobSpec(input) {
  if (!isPlainObject(input)) {
    return {
      ok: false, status: 'NOT CHECKED', spec: null,
      violations: [{ code: 'INVALID_INPUT', field: 'input', message: 'Job spec input must be a plain object' }],
    };
  }
  const suite = input.suite !== undefined ? input.suite : 'quick';
  const tier = input.tier !== undefined ? input.tier : 'small';
  const networkPolicy = input.networkPolicy !== undefined ? input.networkPolicy : 'none';
  const env = input.env !== undefined ? input.env : {};
  const allowContainerFallback = input.allowContainerFallback !== undefined ? input.allowContainerFallback : false;
  const isolationBackend = input.isolationBackend !== undefined ? input.isolationBackend : REQUIRED_ISOLATION_BACKEND;

  const violations = [];
  const profile = validateIsolationAndNetwork({ tier, networkPolicy, allowContainerFallback, isolationBackend }, violations);
  validateIdentityAndSnapshot(input, suite, violations);
  const resources = validateResources(input, profile, violations);
  const guestEnv = validateGuestEnv(env, violations);
  if (violations.length > 0) return { ok: false, status: 'BLOCKED', spec: null, violations };

  const body = {
    schemaVersion: SCHEMA_VERSION, scanId: input.scanId, tenantId: input.tenantId, suite, tier,
    isolationBackend: REQUIRED_ISOLATION_BACKEND, allowContainerFallback: false,
    noProductionHostFiles: true, zeroHostSecrets: true, networkPolicy, zeroEgress: networkPolicy === 'none',
    snapshot: Object.freeze({ sha256: input.snapshotSha256.toLowerCase(), uri: input.snapshotUri, mountMode: 'read-only' }),
    resources: Object.freeze(resources),
    guestEnv: Object.freeze(guestEnv),
  };
  return { ok: true, status: 'PASSED', spec: Object.freeze({ ...body, specDigestSha256: computePayloadDigest(body) }), violations: [] };
}

function parseResultPayload(resultPayload, violations) {
  if (resultPayload === null || resultPayload === undefined) {
    addViolation(violations, 'MISSING_RESULT_PAYLOAD', 'resultPayload', 'MicroVM dispatch resultPayload is missing');
    return null;
  }
  let parsed = resultPayload;
  if (typeof resultPayload === 'string') {
    if (!resultPayload.trim()) {
      addViolation(violations, 'MISSING_RESULT_PAYLOAD', 'resultPayload', 'MicroVM dispatch resultPayload is empty');
      return null;
    }
    try { parsed = JSON.parse(resultPayload); } catch (err) {
      addViolation(violations, 'CORRUPT_RESULT_PAYLOAD', 'resultPayload', `MicroVM dispatch resultPayload is corrupt JSON: ${err.message}`);
      return null;
    }
  }
  if (!isPlainObject(parsed) || Object.keys(parsed).length === 0) {
    addViolation(violations, 'CORRUPT_RESULT_PAYLOAD', 'resultPayload', 'MicroVM dispatch resultPayload must be a non-empty JSON object');
    return null;
  }
  return parsed;
}

function verifyMicroVmDispatchResult(input) {
  if (!isPlainObject(input)) {
    const message = 'MicroVM dispatch result must be a plain object';
    return {
      ok: false, status: 'NOT CHECKED', reason: message, verifiedDigestSha256: null, payload: null,
      violations: [{ code: 'INVALID_DISPATCH_RESULT', field: 'input', message }],
    };
  }
  const { backendUsed, exitCode, killedByOom, timedOut, outputDigestSha256, resultPayload } = input;
  if (typeof backendUsed !== 'string' || backendUsed !== REQUIRED_ISOLATION_BACKEND) {
    const observed = typeof backendUsed === 'string' && backendUsed ? backendUsed : 'unknown';
    const message = `Silent isolation downgrade detected: expected ${REQUIRED_ISOLATION_BACKEND}, observed ${observed}`;
    return {
      ok: false, status: 'BLOCKED', reason: message, verifiedDigestSha256: null, payload: null,
      violations: [{ code: 'SILENT_ISOLATION_DOWNGRADE', field: 'backendUsed', message }],
    };
  }
  const violations = [];
  if (killedByOom) addViolation(violations, 'MICROVM_OOM_KILLED', 'killedByOom', 'MicroVM job was killed by OOM before scan completion');
  if (timedOut) addViolation(violations, 'MICROVM_TIMED_OUT', 'timedOut', 'MicroVM job timed out before scan completion');
  if (typeof exitCode !== 'number' || !Number.isInteger(exitCode) || exitCode !== 0) {
    addViolation(violations, 'MICROVM_NONZERO_EXIT', 'exitCode', `MicroVM job exited abnormally (exitCode=${String(exitCode)})`);
  }
  const parsed = parseResultPayload(resultPayload, violations);
  let computedDigest = null;
  if (typeof outputDigestSha256 !== 'string' || !SHA256_HEX_RE.test(outputDigestSha256)) {
    addViolation(violations, 'INVALID_OUTPUT_DIGEST', 'outputDigestSha256', 'outputDigestSha256 must be a valid 64-character hex digest');
  } else if (parsed !== null) {
    computedDigest = computePayloadDigest(resultPayload);
    if (!digestsEqual(outputDigestSha256, computedDigest)) {
      addViolation(violations, 'OUTPUT_DIGEST_MISMATCH', 'outputDigestSha256', 'Result payload SHA-256 digest does not match outputDigestSha256');
    }
  }
  if (violations.length > 0) {
    return { ok: false, status: 'NOT CHECKED', reason: violations.map((v) => v.message).join('; '), violations, verifiedDigestSha256: null, payload: null };
  }
  return { ok: true, status: 'PASSED', reason: 'MicroVM dispatch verified on firecracker-microvm with matching output digest', violations: [], verifiedDigestSha256: computedDigest, payload: parsed };
}

module.exports = {
  REQUIRED_ISOLATION_BACKEND, SCHEMA_VERSION, RESOURCE_BOUNDS, TIER_PROFILES,
  computePayloadDigest, buildMicroVmScanJobSpec, verifyMicroVmDispatchResult,
};

'use strict';

/**
 * ADR-010 Stage 4 stateless compute-tier worker boundary auditor (GT-S.24).
 * Pure structural verification with three-state honesty (PASSED / BLOCKED / NOT CHECKED).
 */

const path = require('path');

const DEFAULT_ALLOWED_TMP_ROOT = '/tmp';
const DEFAULT_MAX_RESULT_BYTES = 10485760;
const MAX_SIGNED_URL_TTL_SECONDS = 3600;
const ALL_ENVELOPE_CONTROLS = Object.freeze([
  'worker-env-secrets', 'ephemeral-mounts', 'network-egress', 'ephemeral-state-paths',
]);
const ALLOWED_EGRESS_MODES = new Set(['none', 'broker-signed-only']);
const EXACT_BLOCKED_ENV_KEYS = new Set([
  'DATABASE_URL', 'DIRECT_URL', 'SHADOW_DATABASE_URL', 'PGPASSWORD', 'REDIS_URL',
  'SSH_AUTH_SOCK', 'NODE_OPTIONS', 'LD_PRELOAD', 'SECRET', 'TOKEN', 'PASSWORD', 'PRIVATE_KEY', 'API_KEY',
]);
const BLOCKED_ENV_SUFFIXES = [
  '_SECRET', '_TOKEN', '_PASSWORD', '_PASSWD', '_PRIVATE_KEY',
  '_API_KEY', '_MASTER_KEY', '_SIGNING_KEY', '_ENCRYPTION_KEY', '_CREDENTIALS',
];
const BLOCKED_ENV_INFIXES = ['_SECRET_', '_TOKEN_', '_PASSWORD_', '_PRIVATE_KEY_', '_API_KEY_'];
const BLOCKED_ENV_PREFIXES = ['AWS_'];
const BLOCKED_HOST_MOUNT_PREFIXES = [
  '/var/lib/postgresql', '/run/postgresql', '/var/run/postgresql', '/etc', '/home', '/root',
  '/var/run/docker.sock', '/run/docker.sock', '/var/lib/gatetest', '/proc', '/sys', '/dev',
];
const BLOCKED_PERSISTENT_MOUNT_TYPES = new Set(['volume', 'nfs', 'host', 'hostpath', 'persistent', 'cifs', 'ebs', 'efs']);
const SIGNATURE_QUERY_KEYS = new Set(['x-amz-signature', 'signature', 'x-goog-signature', 'sig', 'mac', 'hmac', 'token']);
const RELATIVE_TTL_KEYS = new Set(['x-amz-expires', 'x-goog-expires']);
const ABSOLUTE_EXPIRY_KEYS = new Set(['expires', 'exp', 'se']);
const FORBIDDEN_HANDOFF_PROTOCOLS = new Set([
  'file:', 'postgres:', 'postgresql:', 'mysql:', 'mariadb:', 'redis:', 'rediss:', 'mongodb:', 'mongodb+srv:',
]);

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const makeViolation = (control, code, message, severity = 'blocked') => ({ control, code, severity, message });
const hasPathTraversal = (p) => p.includes('\0') || p.replaceAll('\\', '/').split('/').includes('..');
const isPathAtOrUnder = (candidate, prefix) => candidate === prefix || candidate.startsWith(prefix === '/' ? '/' : `${prefix}/`);

function normalizeAbsPosix(rawPath) {
  if (typeof rawPath !== 'string') return null;
  const trimmed = rawPath.trim();
  if (!trimmed || !trimmed.startsWith('/') || hasPathTraversal(trimmed)) return null;
  const norm = path.posix.normalize(trimmed.replaceAll('\\', '/'));
  return norm.length > 1 && norm.endsWith('/') ? norm.slice(0, -1) : norm;
}

function isBlockedEnvKey(key) {
  const upper = String(key).trim().toUpperCase();
  if (!upper) return false;
  return EXACT_BLOCKED_ENV_KEYS.has(upper)
    || BLOCKED_ENV_PREFIXES.some((p) => upper.startsWith(p))
    || BLOCKED_ENV_SUFFIXES.some((s) => upper.endsWith(s))
    || BLOCKED_ENV_INFIXES.some((m) => upper.includes(m));
}

function inspectWorkerEnv(workerEnv, violations, checked) {
  if (!isPlainObject(workerEnv)) {
    violations.push(makeViolation('worker-env-secrets', 'worker-env-not-checked', 'workerEnv must be a plain object', 'not-checked'));
    return;
  }
  checked.push('worker-env-secrets');
  for (const key of Object.keys(workerEnv)) {
    if (workerEnv[key] !== undefined && isBlockedEnvKey(key)) {
      violations.push(makeViolation('worker-env-secrets', 'forbidden-env-key', `Forbidden secret or injection env key: ${key}`));
    }
  }
}

function isBlockedHostSource(rawSource) {
  if (typeof rawSource !== 'string') return false;
  const trimmed = rawSource.trim().replaceAll('\\', '/');
  if (!trimmed) return false;
  if (hasPathTraversal(trimmed) || trimmed === '~' || trimmed.startsWith('~/') || trimmed.split('/').includes('.ssh')) return true;
  if (!trimmed.startsWith('/')) return false;
  const norm = normalizeAbsPosix(trimmed);
  return !norm || norm === '/' || BLOCKED_HOST_MOUNT_PREFIXES.some((p) => isPathAtOrUnder(norm, p));
}

function inspectMounts(mounts, violations, checked) {
  if (!Array.isArray(mounts)) {
    violations.push(makeViolation('ephemeral-mounts', 'mounts-not-checked', 'mounts must be an array', 'not-checked'));
    return;
  }
  checked.push('ephemeral-mounts');
  for (const mount of mounts) {
    if (!isPlainObject(mount)) { violations.push(makeViolation('ephemeral-mounts', 'malformed-mount', 'Mount entry must be an object')); continue; }
    const type = typeof mount.type === 'string' ? mount.type.trim().toLowerCase() : '';
    const source = typeof mount.source === 'string' ? mount.source.trim() : '';
    const target = typeof mount.target === 'string' ? mount.target.trim() : '';
    const readOnly = mount.readOnly === true || mount.mode === 'ro';
    if (!target || hasPathTraversal(target)) { violations.push(makeViolation('ephemeral-mounts', 'invalid-mount-target', `Unsafe mount target: ${target || '<empty>'}`)); continue; }
    if (source && isBlockedHostSource(source)) { violations.push(makeViolation('ephemeral-mounts', 'blocked-host-mount', `Forbidden host mount: ${source}`)); continue; }
    if (type === 'tmpfs') continue;
    if (BLOCKED_PERSISTENT_MOUNT_TYPES.has(type)) { violations.push(makeViolation('ephemeral-mounts', 'persistent-mount-type', `Persistent mount type "${type}" is forbidden`)); continue; }
    if (!readOnly) violations.push(makeViolation('ephemeral-mounts', 'writable-persistent-mount', `Writable non-tmpfs mount is forbidden at ${target}`));
  }
}

function inspectNetworkEgress(networkEgress, violations, checked) {
  if (typeof networkEgress !== 'string' || !networkEgress.trim()) {
    violations.push(makeViolation('network-egress', 'network-egress-not-checked', 'networkEgress policy must be a non-empty string', 'not-checked'));
    return;
  }
  checked.push('network-egress');
  const policy = networkEgress.trim();
  if (!ALLOWED_EGRESS_MODES.has(policy)) {
    violations.push(makeViolation('network-egress', 'unrestricted-egress', `Network egress "${policy}" is forbidden`));
  }
}

function inspectPersistentStatePaths(paths, allowedTmpRoot, violations, checked) {
  const normRoot = normalizeAbsPosix(allowedTmpRoot);
  if (!normRoot || normRoot === '/') {
    violations.push(makeViolation('ephemeral-state-paths', 'invalid-tmp-root', `allowedTmpRoot must be a non-root POSIX path: ${String(allowedTmpRoot)}`));
    return;
  }
  if (!Array.isArray(paths)) {
    violations.push(makeViolation('ephemeral-state-paths', 'state-paths-not-checked', 'persistentStatePaths must be an array', 'not-checked'));
    return;
  }
  checked.push('ephemeral-state-paths');
  for (const rawPath of paths) {
    const norm = normalizeAbsPosix(rawPath);
    if (!norm || !isPathAtOrUnder(norm, normRoot)) {
      violations.push(makeViolation('ephemeral-state-paths', 'persistent-state-outside-tmp', `State path outside ${normRoot} is forbidden: ${String(rawPath)}`));
    }
  }
}

function resolveStatus(violations, allChecked) {
  if (violations.some((v) => v.severity === 'blocked')) return 'BLOCKED';
  return !allChecked || violations.some((v) => v.severity === 'not-checked') ? 'NOT CHECKED' : 'PASSED';
}

function auditStatelessWorkerEnvelope(envelope) {
  if (!isPlainObject(envelope)) {
    return { status: 'NOT CHECKED', violations: [makeViolation('envelope', 'envelope-missing', 'Worker envelope must be a plain object', 'not-checked')], checkedControls: [] };
  }
  const { workerEnv, mounts, networkEgress, persistentStatePaths, allowedTmpRoot = DEFAULT_ALLOWED_TMP_ROOT } = envelope;
  const violations = [];
  const checkedControls = [];
  inspectWorkerEnv(workerEnv, violations, checkedControls);
  inspectMounts(mounts, violations, checkedControls);
  inspectNetworkEgress(networkEgress, violations, checkedControls);
  inspectPersistentStatePaths(persistentStatePaths, allowedTmpRoot, violations, checkedControls);
  return { status: resolveStatus(violations, checkedControls.length === ALL_ENVELOPE_CONTROLS.length), violations, checkedControls };
}

function parseIpv4Octets(host) {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const nums = [];
  for (const part of parts) {
    if (!part || part.length > 3) return null;
    for (let i = 0; i < part.length; i += 1) if (part.charCodeAt(i) < 48 || part.charCodeAt(i) > 57) return null;
    const n = Number(part);
    if (n > 255) return null;
    nums.push(n);
  }
  return nums;
}

function isNonPublicHost(rawHost) {
  const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1).toLowerCase() : rawHost.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (host.includes(':')) {
    return host === '::1' || host === '::' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('::ffff:');
  }
  const oct = parseIpv4Octets(host);
  if (!oct) return false;
  const [a, b] = oct;
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

function validateUploadQueryParams(searchParams, violations) {
  const params = new Map();
  for (const [k, v] of searchParams.entries()) params.set(k.toLowerCase(), v.trim());
  if (![...SIGNATURE_QUERY_KEYS].some((k) => Boolean(params.get(k)))) {
    violations.push(makeViolation('signed-upload-url', 'unsigned-upload-url', 'Upload URL must include a signature parameter'));
  }
  let hasExpiry = false;
  for (const k of RELATIVE_TTL_KEYS) {
    if (!params.has(k)) continue;
    const ttl = Number(params.get(k));
    if (!Number.isFinite(ttl) || ttl <= 0 || ttl > MAX_SIGNED_URL_TTL_SECONDS) {
      violations.push(makeViolation('signed-upload-url', 'upload-url-ttl-out-of-bounds', `Signed upload URL TTL (${k}) must be within 1..${MAX_SIGNED_URL_TTL_SECONDS}s`));
    }
    hasExpiry = true;
  }
  if (!hasExpiry) {
    for (const k of ABSOLUTE_EXPIRY_KEYS) {
      const val = params.get(k);
      if (val && (k === 'se' ? Number.isFinite(Date.parse(val)) : Number.isFinite(Number(val)) && Number(val) > 0)) hasExpiry = true;
    }
  }
  if (!hasExpiry) violations.push(makeViolation('signed-upload-url', 'unbounded-upload-url-expiry', 'Upload URL must include a bounded expiry parameter'));
}

function validateSignedUploadUrl(signedUploadUrl, violations) {
  let parsed;
  try {
    parsed = new URL(signedUploadUrl);
  } catch (err) {
    violations.push(makeViolation('signed-upload-url', 'invalid-upload-url', `Invalid upload URL: ${err.message}`));
    return;
  }
  if (FORBIDDEN_HANDOFF_PROTOCOLS.has(parsed.protocol)) {
    violations.push(makeViolation('signed-upload-url', 'forbidden-handoff-protocol', `Direct database/file handoff protocol "${parsed.protocol}" is forbidden`));
    return;
  }
  if (parsed.protocol !== 'https:') violations.push(makeViolation('signed-upload-url', 'insecure-upload-protocol', `Signed upload URL must use https: (got ${parsed.protocol})`));
  if (parsed.username || parsed.password) violations.push(makeViolation('signed-upload-url', 'embedded-url-credentials', 'Upload URL must not embed credentials'));
  if (isNonPublicHost(parsed.hostname)) violations.push(makeViolation('signed-upload-url', 'non-public-upload-host', `Upload URL host "${parsed.hostname}" is non-public`));
  validateUploadQueryParams(parsed.searchParams, violations);
}

function verifyEphemeralWorkerResultHandoff(handoff) {
  if (!isPlainObject(handoff)) {
    return { status: 'NOT CHECKED', violations: [makeViolation('handoff', 'handoff-missing', 'Handoff descriptor must be a plain object', 'not-checked')] };
  }
  const { jobId, signedUploadUrl, resultBytes, maxResultBytes = DEFAULT_MAX_RESULT_BYTES, containsLocalFileRefs } = handoff;
  const violations = [];
  if (jobId === undefined || jobId === null) violations.push(makeViolation('job-id', 'job-id-not-checked', 'jobId is required', 'not-checked'));
  else if (typeof jobId !== 'string' || !jobId.trim() || jobId.includes('/') || jobId.includes('\\') || jobId.includes('..')) {
    violations.push(makeViolation('job-id', 'invalid-job-id', 'jobId must be a safe non-empty identifier'));
  }
  if (typeof maxResultBytes !== 'number' || !Number.isFinite(maxResultBytes) || maxResultBytes <= 0) {
    violations.push(makeViolation('result-size', 'invalid-max-result-bytes', 'maxResultBytes must be a positive finite number'));
  } else if (resultBytes === undefined || resultBytes === null) {
    violations.push(makeViolation('result-size', 'result-bytes-not-checked', 'resultBytes is required', 'not-checked'));
  } else if (typeof resultBytes !== 'number' || !Number.isFinite(resultBytes) || resultBytes < 0) {
    violations.push(makeViolation('result-size', 'invalid-result-bytes', 'resultBytes must be a non-negative finite number'));
  } else if (resultBytes > maxResultBytes) {
    violations.push(makeViolation('result-size', 'result-size-exceeded', `Result payload (${resultBytes} bytes) exceeds limit (${maxResultBytes} bytes)`));
  }
  if (containsLocalFileRefs === true) violations.push(makeViolation('local-file-refs', 'local-file-refs-present', 'Result handoff must not contain local file references'));
  else if (typeof containsLocalFileRefs !== 'boolean') violations.push(makeViolation('local-file-refs', 'local-file-refs-not-checked', 'containsLocalFileRefs check was not provided', 'not-checked'));
  if (signedUploadUrl !== undefined && signedUploadUrl !== null) {
    if (typeof signedUploadUrl !== 'string' || !signedUploadUrl.trim()) violations.push(makeViolation('signed-upload-url', 'invalid-upload-url', 'signedUploadUrl must be a non-empty HTTPS URL or null'));
    else validateSignedUploadUrl(signedUploadUrl.trim(), violations);
  }
  return { status: resolveStatus(violations, true), violations };
}

module.exports = {
  DEFAULT_ALLOWED_TMP_ROOT, DEFAULT_MAX_RESULT_BYTES, MAX_SIGNED_URL_TTL_SECONDS,
  ALL_ENVELOPE_CONTROLS, auditStatelessWorkerEnvelope, verifyEphemeralWorkerResultHandoff,
};

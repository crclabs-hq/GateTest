'use strict';

// ADR-009 dedicated-box preflight and Postgres DB-fingerprint parity verifier.
// Three-state honest: PASSED | BLOCKED | NOT CHECKED. Accepts an explicit
// envMap and never returns raw secret values in diagnostics.

const STATUS = Object.freeze({ PASSED: 'PASSED', BLOCKED: 'BLOCKED', NOT_CHECKED: 'NOT CHECKED' });
const VALID_STATUSES = new Set(Object.values(STATUS));
const DEFAULT_REQUIRED_VARS = Object.freeze([
  'DATABASE_URL', 'GATETEST_SECRETS_MASTER_KEY', 'CRON_SECRET', 'SESSION_SECRET', 'GATETEST_ADMIN_PASSWORD',
]);
const POSTGRES_PROTOCOLS = new Set(['postgres:', 'postgresql:']);
const SAFE_SSL_MODES = new Set(['require', 'verify-ca', 'verify-full']);
const WEAK_PASSWORDS = new Set([
  'postgres', 'password', 'changeme', 'admin', 'root', 'secret', 'default', '123456', 'qwerty', 'letmein',
]);
const MIN_DB_PASSWORD_LENGTH = 12;

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isLoopbackHost = (h) => h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.startsWith('127.');

function normalizeHost(raw) {
  if (typeof raw !== 'string') return '';
  const t = raw.trim().toLowerCase();
  return t.startsWith('[') && t.endsWith(']') ? t.slice(1, -1) : t;
}

function redactDbHost(host, isUnixSocket) {
  if (isUnixSocket) return 'unix-socket';
  if (!host) return null;
  if (isLoopbackHost(host)) return host;
  const parts = host.split('.');
  if (parts.length === 4 && parts.every((p) => /^\d+$/.test(p))) return `${parts[0]}.${parts[1]}.*.*`;
  if (host.includes(':')) return 'redacted-ipv6';
  if (parts.length >= 3) return `***.${parts.slice(-2).join('.')}`;
  return parts.length === 2 ? `***.${parts[1]}` : `${host[0]}***`;
}

function matchesForbiddenHost(host, forbiddenList) {
  if (!host) return false;
  for (const entry of forbiddenList) {
    const f = normalizeHost(entry);
    if (f && (host === f || host.endsWith(`.${f}`))) return true;
  }
  return false;
}

function decodeCredentialSafe(raw) {
  try {
    return { ok: true, value: decodeURIComponent(raw) };
  } catch (_err) {
    return { ok: false, value: '' };
  }
}

function validateDbPassword(parsed, isUnixSocket, violations) {
  if (isUnixSocket && parsed.password.length === 0) return;
  const pwd = decodeCredentialSafe(parsed.password);
  const usr = decodeCredentialSafe(parsed.username);
  if (!pwd.ok || !usr.ok) {
    violations.push({ code: 'invalid-database-url', message: 'DATABASE_URL contains malformed credential encoding' });
    return;
  }
  const lowered = pwd.value.trim().toLowerCase();
  const matchesUser = usr.value.length > 0 && lowered === usr.value.trim().toLowerCase();
  if (pwd.value.length < MIN_DB_PASSWORD_LENGTH || WEAK_PASSWORDS.has(lowered) || matchesUser) {
    violations.push({ code: 'weak-db-password', message: 'DATABASE_URL password is weak, default, or shorter than 12 characters' });
  }
}

function inspectDatabaseUrl(rawUrl, envMap, forbiddenSharedHosts) {
  const violations = [];
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (_err) {
    return { dbHostRedacted: null, violations: [{ code: 'invalid-database-url', message: 'DATABASE_URL must be a valid postgres:// or postgresql:// URL' }] };
  }
  if (!POSTGRES_PROTOCOLS.has(parsed.protocol)) {
    return { dbHostRedacted: null, violations: [{ code: 'invalid-database-url', message: 'DATABASE_URL must use postgres:// or postgresql:// protocol' }] };
  }
  const host = normalizeHost(parsed.hostname);
  const socketParam = parsed.searchParams.get('host') || '';
  const isUnixSocket = !host && socketParam.startsWith('/');
  if (!host && !isUnixSocket) {
    return { dbHostRedacted: null, violations: [{ code: 'invalid-database-url', message: 'DATABASE_URL must include a database host or unix socket path' }] };
  }
  const dbHostRedacted = redactDbHost(host, isUnixSocket);
  const paramHost = !socketParam.startsWith('/') ? normalizeHost(socketParam) : '';
  if (matchesForbiddenHost(host, forbiddenSharedHosts) || matchesForbiddenHost(paramHost, forbiddenSharedHosts)) {
    violations.push({ code: 'forbidden-shared-host', message: 'DATABASE_URL targets a forbidden shared-box host' });
  }
  if (!isUnixSocket && !isLoopbackHost(host)) {
    const urlSslMode = (parsed.searchParams.get('sslmode') || '').trim().toLowerCase();
    const envSslMode = typeof envMap.PGSSLMODE === 'string' ? envMap.PGSSLMODE.trim().toLowerCase() : '';
    if (!SAFE_SSL_MODES.has(urlSslMode || envSslMode)) {
      violations.push({ code: 'insecure-db-ssl', message: 'Non-loopback DATABASE_URL requires sslmode=require, verify-ca, or verify-full' });
    }
  }
  validateDbPassword(parsed, isUnixSocket, violations);
  return { dbHostRedacted, violations };
}

function evaluateBoxEnvPreflight({ envMap, requiredVars = DEFAULT_REQUIRED_VARS, forbiddenSharedHosts = [] } = {}) {
  const notChecked = (code, message) => ({ status: STATUS.NOT_CHECKED, missingVars: [], violations: [{ code, message }], dbHostRedacted: null });
  if (!isPlainObject(envMap)) return notChecked('env-map-missing', 'envMap must be a non-null object');
  if (!Array.isArray(requiredVars) || requiredVars.length === 0) return notChecked('required-vars-empty', 'requiredVars must be a non-empty array');
  if (!Array.isArray(forbiddenSharedHosts)) return notChecked('invalid-forbidden-hosts', 'forbiddenSharedHosts must be an array');

  const missingVars = [];
  const violations = [];
  const seen = new Set();
  for (const name of requiredVars) {
    if (typeof name !== 'string' || !name.trim() || seen.has(name)) continue;
    seen.add(name);
    const val = envMap[name];
    if (typeof val !== 'string' || val.trim().length === 0) {
      missingVars.push(name);
      violations.push({ code: 'missing-required-var', variable: name, message: `Required environment variable ${name} is missing or empty` });
    }
  }
  let dbHostRedacted = null;
  if (typeof envMap.DATABASE_URL === 'string' && envMap.DATABASE_URL.trim().length > 0) {
    const dbCheck = inspectDatabaseUrl(envMap.DATABASE_URL.trim(), envMap, forbiddenSharedHosts);
    dbHostRedacted = dbCheck.dbHostRedacted;
    violations.push(...dbCheck.violations);
  }
  const status = missingVars.length > 0 || violations.length > 0 ? STATUS.BLOCKED : STATUS.PASSED;
  return { status, missingVars, violations, dbHostRedacted };
}

function parseDbFingerprintText(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return null;
  const tables = {};
  for (const line of rawText.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const cols = line.split('\t');
    if (cols.length !== 3 || !cols[0].trim() || !/^\d+$/.test(cols[1]) || !cols[2].trim()) return null;
    tables[cols[0].trim()] = { rowCount: Number(cols[1]), checksum: cols[2].trim() };
  }
  return Object.keys(tables).length > 0 ? { tables } : null;
}

function compareTableEntry(name, src, tgt, requireExactRowCounts) {
  const violations = [];
  const validRows = (x) => typeof x === 'number' && Number.isFinite(x) && x >= 0;
  if (!validRows(src.rowCount) || !validRows(tgt.rowCount)) {
    violations.push({ code: 'invalid-row-count', table: name, message: `Table ${name} has invalid rowCount` });
  } else if (tgt.rowCount < src.rowCount) {
    violations.push({ code: 'row-count-deficit', table: name, sourceRowCount: src.rowCount, targetRowCount: tgt.rowCount, message: `Table ${name} lost rows (${tgt.rowCount} < ${src.rowCount})` });
  } else if (requireExactRowCounts && tgt.rowCount !== src.rowCount) {
    violations.push({ code: 'row-count-mismatch', table: name, sourceRowCount: src.rowCount, targetRowCount: tgt.rowCount, message: `Table ${name} rowCount differs (${tgt.rowCount} !== ${src.rowCount})` });
  }
  if (src.checksum !== undefined || tgt.checksum !== undefined) {
    if (typeof src.checksum !== 'string' || typeof tgt.checksum !== 'string' || !src.checksum || !tgt.checksum) {
      violations.push({ code: 'invalid-checksum', table: name, message: `Table ${name} checksum is missing or invalid` });
    } else if (src.checksum !== tgt.checksum) {
      violations.push({ code: 'checksum-mismatch', table: name, message: `Table ${name} checksum mismatch` });
    }
  }
  if (src.maxId !== undefined && src.maxId !== null) {
    const missingTarget = tgt.maxId === undefined || tgt.maxId === null;
    const numericRegress = typeof src.maxId === 'number' && typeof tgt.maxId === 'number' && tgt.maxId < src.maxId;
    const exactMismatch = requireExactRowCounts && String(tgt.maxId) !== String(src.maxId);
    if (missingTarget || numericRegress || exactMismatch) {
      violations.push({ code: 'max-id-mismatch', table: name, message: `Table ${name} maxId mismatch` });
    }
  }
  return violations;
}

function checkFingerprintMetadata(sourceFp, targetFp, violations) {
  if ((sourceFp.schemaVersion != null || targetFp.schemaVersion != null) &&
      String(sourceFp.schemaVersion) !== String(targetFp.schemaVersion)) {
    violations.push({ code: 'schema-version-mismatch', sourceVersion: sourceFp.schemaVersion ?? null, targetVersion: targetFp.schemaVersion ?? null, message: 'Database schemaVersion mismatch between source and target' });
  }
  if (Array.isArray(sourceFp.extensions) && sourceFp.extensions.length > 0) {
    const targetExts = new Set(Array.isArray(targetFp.extensions) ? targetFp.extensions : []);
    const missingExtensions = sourceFp.extensions.filter((ext) => !targetExts.has(ext)).sort();
    if (missingExtensions.length > 0) {
      violations.push({ code: 'missing-extensions', missingExtensions, message: `Target database missing extensions: ${missingExtensions.join(', ')}` });
    }
  }
}

function compareDbFingerprints(sourceFp, targetFp, { requireExactRowCounts = true } = {}) {
  const notChecked = (code, message) => ({ status: STATUS.NOT_CHECKED, missingTables: [], extraTables: [], mismatchedTables: [], violations: [{ code, message }] });
  if (!isPlainObject(sourceFp) || !isPlainObject(targetFp) || !isPlainObject(sourceFp.tables) || !isPlainObject(targetFp.tables)) {
    return notChecked('incomplete-fingerprint', 'Source and target fingerprints with tables maps are required');
  }
  const sourceNames = Object.keys(sourceFp.tables).sort();
  const targetNames = Object.keys(targetFp.tables).sort();
  if (sourceNames.length === 0 || targetNames.length === 0) {
    return notChecked('empty-fingerprint-tables', 'Source and target fingerprints must each include at least one table');
  }

  const violations = [];
  const missingTables = [];
  const mismatchedTables = [];
  checkFingerprintMetadata(sourceFp, targetFp, violations);
  for (const name of sourceNames) {
    const src = sourceFp.tables[name];
    const hasTarget = Object.prototype.hasOwnProperty.call(targetFp.tables, name) && isPlainObject(targetFp.tables[name]);
    if (!hasTarget) {
      missingTables.push(name);
      violations.push({ code: 'missing-table', table: name, message: `Table ${name} missing from target fingerprint` });
      continue;
    }
    const entryViolations = isPlainObject(src)
      ? compareTableEntry(name, src, targetFp.tables[name], requireExactRowCounts)
      : [{ code: 'invalid-table-fingerprint', table: name, message: `Source fingerprint for ${name} is invalid` }];
    if (entryViolations.length > 0) {
      mismatchedTables.push(name);
      violations.push(...entryViolations);
    }
  }
  const extraTables = targetNames.filter((name) => !Object.prototype.hasOwnProperty.call(sourceFp.tables, name));
  const status = violations.length > 0 ? STATUS.BLOCKED : STATUS.PASSED;
  return { status, missingTables, extraTables, mismatchedTables, violations };
}

function normalizeGateState(value) {
  if (value === true) return STATUS.PASSED;
  if (value === false) return STATUS.BLOCKED;
  if (value === null || value === undefined) return STATUS.NOT_CHECKED;
  if (typeof value === 'string') return VALID_STATUSES.has(value) ? value : STATUS.BLOCKED;
  if (isPlainObject(value) && typeof value.status === 'string') return VALID_STATUSES.has(value.status) ? value.status : STATUS.BLOCKED;
  return STATUS.BLOCKED;
}

function auditBoxCutoverReadiness(input) {
  const safe = isPlainObject(input) ? input : {};
  const checks = {
    envPreflight: normalizeGateState(safe.envPreflight),
    dbFingerprintDiff: normalizeGateState(safe.dbFingerprintDiff),
    backupsVerified: normalizeGateState(safe.backupsVerified),
    rollbackTested: normalizeGateState(safe.rollbackTested),
  };
  const blockedChecks = Object.keys(checks).filter((k) => checks[k] === STATUS.BLOCKED);
  const notCheckedChecks = Object.keys(checks).filter((k) => checks[k] === STATUS.NOT_CHECKED);
  const reasons = [...blockedChecks.map((k) => `${k}: BLOCKED`), ...notCheckedChecks.map((k) => `${k}: NOT CHECKED`)];
  const status = blockedChecks.length > 0 ? STATUS.BLOCKED : (notCheckedChecks.length > 0 ? STATUS.NOT_CHECKED : STATUS.PASSED);
  return { status, ready: status === STATUS.PASSED, checks, blockedChecks, notCheckedChecks, reasons };
}

module.exports = {
  STATUS,
  DEFAULT_REQUIRED_VARS,
  evaluateBoxEnvPreflight,
  parseDbFingerprintText,
  compareDbFingerprints,
  auditBoxCutoverReadiness,
};

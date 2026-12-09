'use strict';

const fs = require('fs');
const path = require('path');

const TRUE_VALUES = new Set(['yes', 'true', '1', 'on']);
const PROTECT_HOME_OK = new Set(['yes', 'true', '1', 'on', 'read-only']);
const RESTART_OK = new Set(['on-failure', 'always', 'on-abnormal', 'on-abort', 'on-watchdog', 'on-success']);
const FORBIDDEN_CAPS = new Set(['CAP_SYS_ADMIN', 'CAP_ALL', '*']);
const SECRET_EXACT = new Set([
  'SECRET', 'PASSWORD', 'PASSWD', 'TOKEN', 'API_KEY', 'PRIVATE_KEY', 'AUTH_TOKEN', 'ACCESS_TOKEN', 'CLIENT_SECRET',
]);
const SECRET_SUFFIXES = [
  '_SECRET', '_KEY', '_TOKEN', '_PASSWORD', '_PASSWD', '_PWD', '_PRIVATE_KEY', '_CREDENTIAL', '_CREDENTIALS',
];
const SAFE_KEY_SUFFIXES = ['_PUBLIC_KEY'];
const DB_SCHEMES = [
  'postgres://', 'postgresql://', 'mysql://', 'mariadb://',
  'mongodb://', 'mongodb+srv://', 'redis://', 'rediss://', 'amqp://', 'amqps://',
];

const fail = (code, directive, message) => ({ code, severity: 'error', directive, message });
const notCheckedUnit = (unitName, reason) => ({
  status: 'NOT CHECKED', unitName, user: null, directives: {}, violations: [], reason,
});
const notCheckedRepo = (unitsDir, reason) => ({
  status: 'NOT CHECKED', unitsDir, total: 0, passed: 0, blocked: 0, notChecked: 0, units: [], reason,
});
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const ownList = (svc, key) => (hasOwn(svc, key) && Array.isArray(svc[key]) ? svc[key] : []);
const lastVal = (svc, key) => {
  const arr = ownList(svc, key);
  return arr.length > 0 ? arr[arr.length - 1] : null;
};
const isTrue = (val) => typeof val === 'string' && TRUE_VALUES.has(val.trim().toLowerCase());

function joinContinuedLines(unitText) {
  const joined = [];
  let buf = '';
  let cont = false;
  for (const raw of unitText.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed && !cont) continue;
    if (trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    const hasCont = raw.endsWith('\\') && !raw.endsWith('\\\\');
    const piece = (hasCont ? raw.slice(0, -1) : raw).trim();
    buf = cont ? `${buf} ${piece}` : piece;
    cont = hasCont;
    if (!cont) { joined.push(buf); buf = ''; }
  }
  if (cont && buf) joined.push(buf);
  return joined;
}

function parseSystemdUnit(unitText) {
  if (typeof unitText !== 'string' || !unitText.trim()) {
    return { ok: false, sections: {}, reason: 'empty-or-invalid-unit' };
  }
  const sections = Object.create(null);
  let section = null;
  for (const line of joinContinuedLines(unitText)) {
    if (!line) continue;
    if (line.startsWith('[')) {
      if (!line.endsWith(']') || line.length < 3) return { ok: false, sections: {}, reason: 'malformed-section-header' };
      section = line.slice(1, -1).trim();
      if (!section) return { ok: false, sections: {}, reason: 'malformed-section-header' };
      if (!sections[section]) sections[section] = Object.create(null);
      continue;
    }
    if (!section) return { ok: false, sections: {}, reason: 'directive-outside-section' };
    const eq = line.indexOf('=');
    if (eq < 0) return { ok: false, sections: {}, reason: 'malformed-directive' };
    const key = line.slice(0, eq).trim();
    if (!key) return { ok: false, sections: {}, reason: 'empty-directive-key' };
    if (!sections[section][key]) sections[section][key] = [];
    sections[section][key].push(line.slice(eq + 1).trim());
  }
  if (Object.keys(sections).length === 0) return { ok: false, sections: {}, reason: 'no-sections-found' };
  return { ok: true, sections, reason: null };
}

const ENV_SEGMENT_RE = /"((?:\\.|[^"\\])*)"|'([^']*)'|([^\s"']+)|(\s+)/g;

function parseEnvAssignments(rawValue) {
  const tokens = [];
  let cur = '';
  for (const m of rawValue.matchAll(ENV_SEGMENT_RE)) {
    if (m[4]) {
      if (cur) { tokens.push(cur); cur = ''; }
    } else if (m[1] !== undefined) {
      cur += m[1].replace(/\\(.)/g, '$1');
    } else {
      cur += m[2] !== undefined ? m[2] : m[3];
    }
  }
  if (cur) tokens.push(cur);
  return tokens
    .map((tok) => {
      const idx = tok.indexOf('=');
      return idx > 0 ? { key: tok.slice(0, idx).trim(), value: tok.slice(idx + 1) } : null;
    })
    .filter(Boolean);
}

function hasUriPassword(value) {
  const lower = value.toLowerCase();
  const scheme = DB_SCHEMES.find((s) => lower.startsWith(s));
  if (!scheme) return false;
  const rest = value.slice(scheme.length);
  const endAuth = rest.search(/[/?#]/);
  const auth = endAuth >= 0 ? rest.slice(0, endAuth) : rest;
  const at = auth.lastIndexOf('@');
  if (at < 0) return false;
  const colon = auth.slice(0, at).indexOf(':');
  return colon >= 0 && auth.slice(colon + 1, at).length > 0;
}

function isInlineSecretEnv(key, value) {
  if (!value) return false;
  const upper = key.toUpperCase();
  if (upper === 'DATABASE_URL' && DB_SCHEMES.some((s) => value.toLowerCase().startsWith(s))) return true;
  if (hasUriPassword(value)) return true;
  if (SAFE_KEY_SUFFIXES.some((suf) => upper.endsWith(suf))) return false;
  return SECRET_EXACT.has(upper) || SECRET_SUFFIXES.some((suf) => upper.endsWith(suf));
}

function checkCapabilities(svc, violations) {
  const entries = ownList(svc, 'CapabilityBoundingSet');
  if (entries.length === 0) {
    violations.push(fail('SYSTEMD_CAPABILITY_BOUNDING_SET', 'CapabilityBoundingSet',
      'CapabilityBoundingSet= must be declared (empty to drop all capabilities, or bounded)'));
    return;
  }
  let active = [];
  for (const raw of entries) {
    const t = raw.trim();
    if (!t) { active = []; continue; }
    active.push(...t.split(/\s+/).filter(Boolean));
  }
  const bad = active.find((t) => FORBIDDEN_CAPS.has(t.toUpperCase()) || t === '~');
  if (bad) {
    violations.push(fail('SYSTEMD_UNBOUNDED_CAPABILITIES', 'CapabilityBoundingSet',
      `CapabilityBoundingSet= grants overly broad capability (${bad})`));
  }
}

function checkSandboxDirectives(svc, directives, violations, options) {
  if (!isTrue(directives.NoNewPrivileges)) {
    violations.push(fail('SYSTEMD_NO_NEW_PRIVILEGES', 'NoNewPrivileges', 'NoNewPrivileges=yes|true is required'));
  }
  if (!isTrue(directives.PrivateTmp)) {
    violations.push(fail('SYSTEMD_PRIVATE_TMP', 'PrivateTmp', 'PrivateTmp=yes|true is required'));
  }
  const ps = (directives.ProtectSystem || '').toLowerCase();
  const hasRoRoot = ownList(svc, 'TemporaryFileSystem').some((v) => v.trim().toLowerCase() === '/:ro');
  const strictOk = ps === 'strict' || hasRoRoot;
  if (!(options.requireStrictProtectSystem ? strictOk : (strictOk || ps === 'full'))) {
    violations.push(fail('SYSTEMD_PROTECT_SYSTEM', 'ProtectSystem',
      'ProtectSystem=strict (or full, or TemporaryFileSystem=/:ro) is required'));
  }
  if (!PROTECT_HOME_OK.has((directives.ProtectHome || '').toLowerCase())) {
    violations.push(fail('SYSTEMD_PROTECT_HOME', 'ProtectHome', 'ProtectHome=yes|true|read-only is required'));
  }
  if (!isTrue(directives.ProtectKernelTunables)) {
    violations.push(fail('SYSTEMD_PROTECT_KERNEL_TUNABLES', 'ProtectKernelTunables',
      'ProtectKernelTunables=yes|true is required'));
  }
  checkCapabilities(svc, violations);
}

function checkRuntimeAndSecrets(svc, directives, violations, options) {
  const mem = (directives.MemoryMax || '').trim().toLowerCase();
  if (!mem || mem === 'infinity') {
    violations.push(fail('SYSTEMD_MEMORY_MAX', 'MemoryMax', 'MemoryMax= must bound service memory usage'));
  }
  const svcType = (directives.Type || 'simple').toLowerCase();
  const isSocket = (directives.StandardInput || '').toLowerCase() === 'socket';
  const needRestart = options.requireRestart !== undefined
    ? Boolean(options.requireRestart)
    : (svcType !== 'oneshot' && !isSocket);
  if (needRestart && !RESTART_OK.has((directives.Restart || '').trim().toLowerCase())) {
    violations.push(fail('SYSTEMD_RESTART_POLICY', 'Restart', 'Restart= policy (e.g. on-failure) is required'));
  }
  for (const envLine of ownList(svc, 'Environment')) {
    for (const { key, value } of parseEnvAssignments(envLine)) {
      if (isInlineSecretEnv(key, value)) {
        violations.push(fail('SYSTEMD_INLINE_ENV_SECRET', 'Environment',
          `Inline secret "${key}" in Environment= is forbidden; use a 0600 EnvironmentFile= instead`));
      }
    }
  }
}

function auditParsedSystemdUnit(unitName, sections, options = {}) {
  const safeName = typeof unitName === 'string' && unitName.trim() ? unitName.trim() : 'unknown.service';
  if (!sections || typeof sections !== 'object' || Array.isArray(sections)) return notCheckedUnit(safeName, 'invalid-parsed-sections');
  const svc = hasOwn(sections, 'Service') ? sections.Service : null;
  if (!svc || typeof svc !== 'object' || Array.isArray(svc)) return notCheckedUnit(safeName, 'no-service-section');
  const user = lastVal(svc, 'User');
  const directives = {
    Type: lastVal(svc, 'Type'),
    User: user,
    NoNewPrivileges: lastVal(svc, 'NoNewPrivileges'),
    PrivateTmp: lastVal(svc, 'PrivateTmp'),
    ProtectSystem: lastVal(svc, 'ProtectSystem'),
    TemporaryFileSystem: lastVal(svc, 'TemporaryFileSystem'),
    ProtectHome: lastVal(svc, 'ProtectHome'),
    ProtectKernelTunables: lastVal(svc, 'ProtectKernelTunables'),
    CapabilityBoundingSet: lastVal(svc, 'CapabilityBoundingSet'),
    MemoryMax: lastVal(svc, 'MemoryMax'),
    Restart: lastVal(svc, 'Restart'),
    StandardInput: lastVal(svc, 'StandardInput'),
    EnvironmentFile: ownList(svc, 'EnvironmentFile'),
  };
  const violations = [];
  if (!user || !user.trim()) {
    violations.push(fail('SYSTEMD_MISSING_USER', 'User', 'User= must be set to a dedicated non-root user'));
  } else if (user.trim().toLowerCase() === 'root' || user.trim() === '0') {
    violations.push(fail('SYSTEMD_ROOT_USER', 'User', `Root execution (User=${user.trim()}) is forbidden`));
  }
  checkSandboxDirectives(svc, directives, violations, options);
  checkRuntimeAndSecrets(svc, directives, violations, options);
  return { status: violations.length > 0 ? 'BLOCKED' : 'PASSED', unitName: safeName, user: user || null, directives, violations };
}

function auditSystemdUnitHardening(unitName, unitText, options = {}) {
  const safeName = typeof unitName === 'string' && unitName.trim() ? unitName.trim() : 'unknown.service';
  if (typeof unitText !== 'string' || !unitText.trim()) return notCheckedUnit(safeName, 'empty-or-missing-unit');
  const parsed = parseSystemdUnit(unitText);
  if (!parsed.ok) return notCheckedUnit(safeName, parsed.reason);
  return auditParsedSystemdUnit(safeName, parsed.sections, options);
}

function auditRepoSystemdUnits(unitsDir, options = {}) {
  if (typeof unitsDir !== 'string' || !unitsDir.trim()) return notCheckedRepo(null, 'invalid-units-dir');
  const resolved = path.resolve(unitsDir);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) return notCheckedRepo(resolved, 'units-dir-not-found');
  let entries;
  try { entries = fs.readdirSync(resolved, { withFileTypes: true }); } catch (err) {
    return notCheckedRepo(resolved, err.code || 'units-dir-unreadable');
  }
  const files = entries.filter((e) => e.isFile() && e.name.endsWith('.service')).map((e) => e.name).sort();
  if (files.length === 0) return notCheckedRepo(resolved, 'no-service-units-found');
  const units = files.map((name) => {
    try { return auditSystemdUnitHardening(name, fs.readFileSync(path.join(resolved, name), 'utf8'), options); } catch (err) {
      return notCheckedUnit(name, err.code || 'unit-file-unreadable');
    }
  });
  const passed = units.filter((u) => u.status === 'PASSED').length;
  const blocked = units.filter((u) => u.status === 'BLOCKED').length;
  const notChecked = units.filter((u) => u.status === 'NOT CHECKED').length;
  const status = blocked > 0 ? 'BLOCKED' : (notChecked > 0 || passed === 0 ? 'NOT CHECKED' : 'PASSED');
  return { status, unitsDir: resolved, total: units.length, passed, blocked, notChecked, units };
}

module.exports = { parseSystemdUnit, auditParsedSystemdUnit, auditSystemdUnitHardening, auditRepoSystemdUnits };

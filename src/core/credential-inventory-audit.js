'use strict';

/**
 * Credential inventory rotation, value-leak, schema, and incident-response
 * revocation auditor (GT-S.5, ADR-015). Pure structural checks — zero regex
 * security heuristics, zero secret-value echoing, three-state honesty.
 */

const REQUIRED_FIELDS = Object.freeze(['name', 'purpose', 'scope', 'ttl', 'ipRestricted', 'owner', 'lastRotated', 'where']);
const STRING_FIELDS = Object.freeze(['name', 'purpose', 'scope', 'ttl', 'owner', 'where']);
const ALLOWED_WHERE = new Set(['vault', 'env file', 'Merjax repo secret', 'box']);
const ALLOWED_IP_RESTRICTED = new Set([true, false, 'unsupported', 'unknown']);
const MS_PER_DAY = 86400000;
const DEFAULT_MAX_ROTATION_AGE_DAYS = 90;
const MIN_UNBROKEN_TOKEN_LEN = 40;
const PEM_BEGIN = '-----BEGIN ';
const PEM_END = '-----';

const PROVIDER_PREFIXES = Object.freeze([
  ['sk-', 16, false], ['ghp_', 16, false], ['gho_', 16, false], ['ghs_', 16, false],
  ['ghu_', 16, false], ['ghr_', 16, false], ['glpat-', 10, false], ['npm_', 20, false],
  ['rk_live_', 10, false], ['rk_test_', 10, false], ['sk_live_', 10, false], ['sk_test_', 10, false],
  ['pk_live_', 10, false], ['pk_test_', 10, false], ['AIza', 20, false], ['hf_', 20, false],
  ['xoxa-', 10, false], ['xoxb-', 10, false], ['xoxp-', 10, false], ['xoxr-', 10, false],
  ['xoxs-', 10, false], ['AKIA', 12, true],
].map(([prefix, minSuffix, upperAlnum]) => Object.freeze({ prefix, minSuffix, upperAlnum })));

const CRITICAL_NAME_PARTS = Object.freeze([
  'MASTER_KEY', 'PRIVATE_KEY', 'ADMIN_PASSWORD', 'ADMIN_TOTP', 'ADMIN_RECOVERY', 'DATABASE_URL', 'SESSION_SECRET',
]);
const CRITICAL_SCOPE_PARTS = Object.freeze([
  'owner-level', 'whole vault', 'full application', 'admin access', 'all installations',
]);

const hasOwn = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);
const isDigit = (c) => c >= 48 && c <= 57, isUpper = (c) => c >= 65 && c <= 90, isLower = (c) => c >= 97 && c <= 122;
const isUpperAlnum = (c) => isDigit(c) || isUpper(c);
const isTokenChar = (c) => isDigit(c) || isUpper(c) || isLower(c) || c === 95 || c === 45;
const isRunChar = (c) => isTokenChar(c) || c === 43 || c === 47 || c === 61;
const isSpace = (c) => c === 32 || c === 9 || c === 10 || c === 13;

function parseIsoDate(value) {
  if (typeof value !== 'string' || value.length !== 10 || value[4] !== '-' || value[7] !== '-') return { valid: false, ms: NaN };
  for (let i = 0; i < 10; i += 1) {
    if (i !== 4 && i !== 7 && !isDigit(value.charCodeAt(i))) return { valid: false, ms: NaN };
  }
  const year = Number(value.slice(0, 4)), month = Number(value.slice(5, 7)), day = Number(value.slice(8, 10));
  const d = new Date(Date.UTC(year, month - 1, day));
  const ok = d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
  return ok ? { valid: true, ms: d.getTime() } : { valid: false, ms: NaN };
}

function resolveNowMs(now) {
  if (now === undefined) return Date.now();
  if (now instanceof Date) return Number.isFinite(now.getTime()) ? now.getTime() : null;
  if (typeof now === 'number') return Number.isFinite(now) ? now : null;
  if (typeof now === 'string') {
    const iso = parseIsoDate(now);
    if (iso.valid) return iso.ms;
    const parsed = Date.parse(now);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function detectPemMarker(text) {
  let pos = 0;
  while (pos < text.length) {
    const start = text.indexOf(PEM_BEGIN, pos);
    if (start < 0) return null;
    const labelStart = start + PEM_BEGIN.length;
    const end = text.indexOf(PEM_END, labelStart);
    if (end < 0) return null;
    const label = text.slice(labelStart, end);
    let ok = label.length > 0 && label.includes('KEY');
    for (let i = 0; ok && i < label.length; i += 1) {
      const code = label.charCodeAt(i);
      if (!isUpper(code) && code !== 32) ok = false;
    }
    if (ok) return 'pem-key-marker';
    pos = end + PEM_END.length;
  }
  return null;
}

function detectEmbeddedUrlPassword(text) {
  let pos = 0;
  while (pos < text.length) {
    const idx = text.indexOf('://', pos);
    if (idx < 0) return null;
    let end = idx + 3;
    while (end < text.length && !isSpace(text.charCodeAt(end)) && text[end] !== '/') end += 1;
    const authority = text.slice(idx + 3, end);
    const atPos = authority.indexOf('@');
    if (atPos > 0) {
      const userinfo = authority.slice(0, atPos);
      const colonPos = userinfo.indexOf(':');
      if (colonPos > 0 && userinfo.length - colonPos - 1 >= 3) return 'embedded-url-password';
    }
    pos = end;
  }
  return null;
}

function detectProviderPrefix(text) {
  for (const spec of PROVIDER_PREFIXES) {
    let pos = 0;
    while (pos < text.length) {
      const idx = text.indexOf(spec.prefix, pos);
      if (idx < 0) break;
      if (idx === 0 || !isTokenChar(text.charCodeAt(idx - 1))) {
        let count = 0;
        const start = idx + spec.prefix.length;
        while (start + count < text.length && (spec.upperAlnum ? isUpperAlnum : isTokenChar)(text.charCodeAt(start + count))) {
          count += 1;
        }
        if (count >= spec.minSuffix) return 'provider-prefix';
      }
      pos = idx + spec.prefix.length;
    }
  }
  return null;
}

function detectLongUnbrokenRun(text) {
  let run = 0;
  for (let i = 0; i < text.length; i += 1) {
    run = isRunChar(text.charCodeAt(i)) ? run + 1 : 0;
    if (run >= MIN_UNBROKEN_TOKEN_LEN) return 'unbroken-token-run';
  }
  return null;
}

function detectValueLeak(text) {
  if (typeof text !== 'string' || text.length === 0) return null;
  return detectPemMarker(text) || detectEmbeddedUrlPassword(text)
    || detectProviderPrefix(text) || detectLongUnbrokenRun(text);
}

const sanitizeField = (value) => (typeof value !== 'string' ? 'unknown' : (detectValueLeak(value) ? '[REDACTED]' : value));

function checkRotation(entry, index, label, ctx) {
  if (!hasOwn(entry, 'lastRotated')) return;
  if (entry.lastRotated === null) {
    ctx.rotationDue.push({ name: label, owner: sanitizeField(entry.owner), where: entry.where || null, lastRotated: null, ageDays: null, reason: 'never-rotated' });
    return;
  }
  const parsed = parseIsoDate(entry.lastRotated);
  if (!parsed.valid) {
    ctx.schemaViolations.push({ index, name: label, field: 'lastRotated', reason: 'invalid-date' });
    return;
  }
  const ageDays = Math.floor((ctx.nowMs - parsed.ms) / MS_PER_DAY);
  if (ageDays > ctx.maxRotationAgeDays) {
    ctx.rotationDue.push({ name: label, owner: sanitizeField(entry.owner), where: entry.where || null, lastRotated: entry.lastRotated, ageDays, reason: 'rotation-overdue' });
  }
}

function validateEntry(entry, index, ctx) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    ctx.schemaViolations.push({ index, name: null, field: null, reason: 'entry-not-object' });
    return;
  }
  const label = typeof entry.name === 'string' && entry.name.trim() ? sanitizeField(entry.name) : `#${index}`;
  for (const field of REQUIRED_FIELDS) {
    if (!hasOwn(entry, field)) ctx.schemaViolations.push({ index, name: label, field, reason: 'missing-field' });
  }
  for (const field of STRING_FIELDS) {
    if (hasOwn(entry, field) && (typeof entry[field] !== 'string' || !entry[field].trim())) {
      ctx.schemaViolations.push({ index, name: label, field, reason: 'empty-or-non-string' });
    }
  }
  if (typeof entry.name === 'string' && entry.name.trim()) {
    if (ctx.seenNames.has(entry.name)) ctx.schemaViolations.push({ index, name: label, field: 'name', reason: 'duplicate-name' });
    else ctx.seenNames.add(entry.name);
  }
  if (hasOwn(entry, 'where') && !ALLOWED_WHERE.has(entry.where)) {
    ctx.schemaViolations.push({ index, name: label, field: 'where', reason: 'invalid-where' });
  }
  if (hasOwn(entry, 'ipRestricted') && !ALLOWED_IP_RESTRICTED.has(entry.ipRestricted)) {
    ctx.schemaViolations.push({ index, name: label, field: 'ipRestricted', reason: 'invalid-ip-restricted' });
  }
  checkRotation(entry, index, label, ctx);
  for (const field of Object.keys(entry)) {
    if (typeof entry[field] !== 'string') continue;
    const leak = detectValueLeak(entry[field]);
    if (leak) ctx.valueLeakViolations.push({ index, name: label, field, reason: leak });
  }
}

function auditCredentialInventory(inventory, options = {}) {
  const notChecked = { status: 'NOT CHECKED', totalCredentials: 0, missingSecrets: [], valueLeakViolations: [], schemaViolations: [], rotationDue: [] };
  if (!inventory || typeof inventory !== 'object' || !Array.isArray(inventory.credentials)) return notChecked;
  const maxRotationAgeDays = options.maxRotationAgeDays === undefined ? DEFAULT_MAX_ROTATION_AGE_DAYS : options.maxRotationAgeDays;
  const nowMs = resolveNowMs(options.now);
  if (nowMs === null || typeof maxRotationAgeDays !== 'number' || !Number.isFinite(maxRotationAgeDays) || maxRotationAgeDays < 0) return notChecked;
  const required = Array.isArray(options.requiredSecretNames)
    ? [...new Set(options.requiredSecretNames.filter((n) => typeof n === 'string' && n.trim()))]
    : [];
  if (inventory.credentials.length === 0 && required.length === 0) return notChecked;
  const ctx = { nowMs, maxRotationAgeDays, seenNames: new Set(), schemaViolations: [], valueLeakViolations: [], rotationDue: [] };
  for (let i = 0; i < inventory.credentials.length; i += 1) validateEntry(inventory.credentials[i], i, ctx);
  const missingSecrets = required.filter((name) => !ctx.seenNames.has(name));
  const blocked = ctx.schemaViolations.length > 0 || missingSecrets.length > 0 || ctx.valueLeakViolations.length > 0
    || (options.failOnRotationDue === true && ctx.rotationDue.length > 0);
  return {
    status: blocked ? 'BLOCKED' : 'PASSED', totalCredentials: inventory.credentials.length,
    missingSecrets, valueLeakViolations: ctx.valueLeakViolations, schemaViolations: ctx.schemaViolations, rotationDue: ctx.rotationDue,
  };
}

function classifyPriority(entry) {
  const name = typeof entry.name === 'string' ? entry.name.toUpperCase() : '';
  const scope = typeof entry.scope === 'string' ? entry.scope.toLowerCase() : '';
  if (CRITICAL_NAME_PARTS.some((p) => name.includes(p)) || CRITICAL_SCOPE_PARTS.some((p) => scope.includes(p))) return { rank: 0, label: 'P0' };
  if (entry.ipRestricted === false || entry.where === 'Merjax repo secret' || entry.lastRotated === null) return { rank: 1, label: 'P1' };
  return { rank: 2, label: 'P2' };
}

function buildIncidentRevocationChecklist(inventory, options = {}) {
  if (!inventory || typeof inventory !== 'object' || !Array.isArray(inventory.credentials)) {
    return { status: 'NOT CHECKED', count: 0, steps: [] };
  }
  const whereSet = new Set(Array.isArray(options.affectedWhere) ? options.affectedWhere.filter((w) => typeof w === 'string' && w.trim()) : []);
  const nameSet = new Set(Array.isArray(options.affectedNames) ? options.affectedNames.filter((n) => typeof n === 'string' && n.trim()) : []);
  if (whereSet.size === 0 && nameSet.size === 0) return { status: 'NOT CHECKED', count: 0, steps: [] };
  const matched = [];
  for (const entry of inventory.credentials) {
    if (!entry || typeof entry !== 'object' || typeof entry.name !== 'string') continue;
    if (whereSet.has(entry.where) || nameSet.has(entry.name)) matched.push({ entry, tier: classifyPriority(entry) });
  }
  matched.sort((a, b) => a.tier.rank - b.tier.rank
    || String(a.entry.where || '').localeCompare(String(b.entry.where || ''))
    || a.entry.name.localeCompare(b.entry.name));
  const steps = matched.map(({ entry, tier }, i) => ({
    order: i + 1, priority: tier.label, name: sanitizeField(entry.name), owner: sanitizeField(entry.owner),
    where: sanitizeField(entry.where), ipRestricted: entry.ipRestricted,
    lastRotated: entry.lastRotated === null || parseIsoDate(entry.lastRotated).valid ? entry.lastRotated : null,
    action: `Revoke ${sanitizeField(entry.name)} at provider/issuer, rotate in ${sanitizeField(entry.where)}, verify dependents, and record lastRotated`,
  }));
  return { status: 'PASSED', count: steps.length, steps };
}

module.exports = {
  REQUIRED_FIELDS, ALLOWED_WHERE, ALLOWED_IP_RESTRICTED, DEFAULT_MAX_ROTATION_AGE_DAYS,
  detectValueLeak, auditCredentialInventory, buildIncidentRevocationChecklist,
};

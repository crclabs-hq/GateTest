'use strict';
/**
 * Owner-scoped production recipe recorder bridging accepted, verified fixes
 * into `fix-recipe-store.recordSuccessfulFixes` (GT-F.301 / KI 258).
 *
 * Guarantees:
 * - Only accepted AND verified fixes that were not withheld or secret-bearing
 *   are eligible to become replayable recipes.
 * - Every recorded entry is normalized, secret-scrubbed, length-bounded, and
 *   stamped with `ownerId` and `moduleHint`.
 * - Fail-open three-state honesty: missing `sql` or store write failures never
 *   crash the caller's fix response and return `status: 'not_checked'`.
 */

const { recordSuccessfulFixes } = require('./fix-recipe-store');
const { buildOwnerScopedModule } = require('./hosted-recipe-lookup');

const MAX_DIFF_CHARS = 16384;
const MAX_ISSUE_CHARS = 500;
const MAX_ISSUES_PER_FIX = 25;
const MAX_PATH_CHARS = 256;
const MAX_OWNER_CHARS = 128;
const MAX_MODULE_CHARS = 128;
const MAX_REPO_CHARS = 160;
const MAX_ERROR_CHARS = 240;

const SECRET_DETECT_PATTERNS = [
  /-----BEGIN\s+[A-Z ]*PRIVATE\s+KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/,
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/,
  /\bsk-[A-Za-z0-9]{20,}\b/,
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{12,}\b/,
  /\bwhsec_[A-Za-z0-9]{12,}\b/,
  /\bxox[abpors]-[A-Za-z0-9-]{10,}\b/,
  /\bglpat-[A-Za-z0-9_-]{12,}\b/,
  /\bAIza[A-Za-z0-9_-]{35}\b/,
  /\bnpm_[A-Za-z0-9]{16,}\b/,
  /\bgtmcp_[A-Za-z0-9]{8,}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/i,
  /\bBasic\s+[A-Za-z0-9+/=]{12,}/,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^/@\s]+@/i,
  /(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|secret[_-]?key|password|passwd)\s*[:=]\s*['"][^'"\s]{8,}['"]/i,
];

const SECRET_SCRUB_RULES = [
  [/-----BEGIN\s+[A-Z ]*PRIVATE\s+KEY-----[\s\S]*?(?:-----END\s+[A-Z ]*PRIVATE\s+KEY-----|$)/g, '[redacted-key]'],
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^/@\r\n]*@/gi, '$1[redacted]@'],
  [/\bBearer\s+[^\s,;"']+/gi, 'Bearer [redacted]'],
  [/\bBasic\s+[A-Za-z0-9+/=_-]{6,}/g, 'Basic [redacted]'],
  [/((?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|secret[_-]?key|token|secret|password|passwd|authorization)["']?\s*[:=]\s*["']?)[^\s"'&,;}{]{3,}/gi, '$1[redacted]'],
  [/\b(?:AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-ant-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9]{20,}|(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{12,}|whsec_[A-Za-z0-9]{12,}|xox[abpors]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{35}|npm_[A-Za-z0-9]{16,}|gtmcp_[A-Za-z0-9]{8,})\b/g, '[redacted]'],
];

function containsSecret(text) {
  if (typeof text !== 'string' || !text) return false;
  return SECRET_DETECT_PATTERNS.some((re) => re.test(text));
}

function stripSecrets(text) {
  let out = String(text == null ? '' : text);
  for (const [pattern, replacement] of SECRET_SCRUB_RULES) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function boundText(text, maxLen) {
  return text.length > maxLen ? text.slice(0, maxLen) : text;
}

function boundDiffPair(original, fixed, maxLen) {
  if (original.length <= maxLen && fixed.length <= maxLen) {
    return { original, fixed };
  }
  let prefix = 0;
  const minLen = Math.min(original.length, fixed.length);
  while (prefix < minLen && original.charCodeAt(prefix) === fixed.charCodeAt(prefix)) {
    prefix += 1;
  }
  const start = Math.max(0, prefix - Math.floor(maxLen / 4));
  return {
    original: original.slice(start, start + maxLen),
    fixed: fixed.slice(start, start + maxLen),
  };
}

function normalizeIdentifier(value, maxLen, fallback = null) {
  if (typeof value !== 'string') return fallback;
  const cleaned = stripSecrets(value).replace(/[\r\n\t]+/g, ' ').trim();
  return cleaned ? boundText(cleaned, maxLen) : fallback;
}

function normalizeFilePath(filePath) {
  if (typeof filePath !== 'string') return null;
  const cleaned = stripSecrets(filePath).trim().replace(/\\/g, '/').replace(/^(\.\/|\/)+/, '');
  if (!cleaned || cleaned.split('/').includes('..')) return null;
  return boundText(cleaned, MAX_PATH_CHARS);
}

function normalizeIssues(issues) {
  if (!Array.isArray(issues)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of issues) {
    if (typeof raw !== 'string') continue;
    const cleaned = boundText(stripSecrets(raw).trim(), MAX_ISSUE_CHARS);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= MAX_ISSUES_PER_FIX) break;
  }
  return out;
}

function isEligibleFix(fix, scopedOwnerId = null) {
  if (!fix || typeof fix !== 'object') return false;
  if (fix.accepted !== true || fix.verified !== true) return false;
  if (fix.withheld || fix.securityHeld || fix.rejected) return false;
  if (!normalizeFilePath(fix.file)) return false;
  if (typeof fix.original !== 'string' || typeof fix.fixed !== 'string') return false;
  if (!fix.original.length || !fix.fixed.length || fix.original === fix.fixed) return false;
  if (normalizeIssues(fix.issues).length === 0) return false;
  if (scopedOwnerId && fix.ownerId != null) {
    const entryOwner = normalizeIdentifier(String(fix.ownerId), MAX_OWNER_CHARS, null);
    if (entryOwner && entryOwner !== scopedOwnerId) return false;
  }
  if (containsSecret(fix.original) || containsSecret(fix.fixed)) return false;
  return true;
}

function normalizeFixEntry(fix, context = {}) {
  const { original, fixed } = boundDiffPair(
    stripSecrets(fix.original),
    stripSecrets(fix.fixed),
    MAX_DIFF_CHARS,
  );
  const ownerId = context.ownerId
    || normalizeIdentifier(fix.ownerId == null ? null : String(fix.ownerId), MAX_OWNER_CHARS, null);
  const moduleHint = normalizeIdentifier(
    fix.moduleHint || fix.module || context.moduleHint || 'unknown',
    MAX_MODULE_CHARS,
    'unknown',
  );
  const repo = context.repo
    || normalizeIdentifier(fix.repo == null ? null : String(fix.repo), MAX_REPO_CHARS, null);

  return {
    file: normalizeFilePath(fix.file),
    original,
    fixed,
    issues: normalizeIssues(fix.issues),
    ownerId,
    moduleHint,
    repo,
  };
}

function formatStoreError(err) {
  const raw = err instanceof Error ? err.message : String(err || 'unknown_error');
  return boundText(stripSecrets(raw).replace(/[\r\n]+/g, ' ').trim(), MAX_ERROR_CHARS) || 'store_write_failed';
}

/**
 * Filter, normalize, owner-scope, and persist accepted + verified fixes as replayable recipes.
 *
 * @param {object} opts
 * @param {Function} opts.sql
 * @param {Array<object>} opts.acceptedFixes
 * @param {string} [opts.moduleHint='unknown']
 * @param {string|null} [opts.ownerId=null]
 * @param {string|null} [opts.repo=null]
 * @param {Function} [opts.recordFn=recordSuccessfulFixes]
 * @returns {Promise<{recorded:number, status:'recorded'|'not_checked', checked:boolean, skippedRejected?:number, reason?:string, error?:string}>}
 */
async function recordAcceptedFixRecipes(opts = {}) {
  const {
    sql,
    acceptedFixes,
    moduleHint = 'unknown',
    ownerId = null,
    repo = null,
    recordFn = recordSuccessfulFixes,
  } = opts || {};

  if (typeof sql !== 'function') {
    return { recorded: 0, status: 'not_checked', checked: false, reason: 'database_unavailable' };
  }
  if (typeof recordFn !== 'function') {
    return { recorded: 0, status: 'not_checked', checked: false, reason: 'invalid_recorder' };
  }

  const resolvedModule = normalizeIdentifier(moduleHint, MAX_MODULE_CHARS, 'unknown');
  const scopedOwner = normalizeIdentifier(ownerId, MAX_OWNER_CHARS, null);
  const scopedRepo = normalizeIdentifier(repo, MAX_REPO_CHARS, null);
  const candidates = Array.isArray(acceptedFixes) ? acceptedFixes : [];
  const context = { ownerId: scopedOwner, moduleHint: resolvedModule, repo: scopedRepo };

  const normalizedFixes = [];
  let skippedRejected = 0;

  for (const fix of candidates) {
    if (!isEligibleFix(fix, scopedOwner)) {
      skippedRejected += 1;
      continue;
    }
    normalizedFixes.push(normalizeFixEntry(fix, context));
  }

  if (normalizedFixes.length === 0) {
    return { recorded: 0, status: 'recorded', checked: true, skippedRejected };
  }

  try {
    const writeRes = await recordFn(sql, normalizedFixes, resolvedModule);
    if (writeRes && typeof writeRes === 'object' && writeRes.failed > 0) {
      return {
        recorded: Number(writeRes.recorded) || 0, status: 'not_checked', checked: false,
        reason: 'store_write_failed', error: formatStoreError(writeRes.errors && writeRes.errors[0]), skippedRejected,
      };
    }
    return { recorded: normalizedFixes.length, status: 'recorded', checked: true, skippedRejected };
  } catch (err) {
    return {
      recorded: 0,
      status: 'not_checked',
      checked: false,
      reason: 'store_write_failed',
      error: formatStoreError(err),
      skippedRejected,
    };
  }
}

async function recordOwnerScopedFixRecipes(opts = {}) {
  const { sql, fixes, issuesByFile, ownerId, repo = null, recordFn } = opts || {};
  const list = Array.isArray(fixes) ? fixes : [];
  try { buildOwnerScopedModule(ownerId, 'unknown'); } catch {
    return { recorded: 0, status: 'not_checked', checked: false, reason: 'invalid_owner_id', skippedRejected: list.length };
  }
  if (typeof sql !== 'function') return { recorded: 0, status: 'not_checked', checked: false, reason: 'database_unavailable' };
  const byScopedModule = new Map();
  for (const fx of list) {
    if (!fx || typeof fx.original !== 'string' || !fx.original.length || !Array.isArray(fx.issues) || !fx.issues.length) continue;
    const structured = issuesByFile && typeof issuesByFile.get === 'function' ? issuesByFile.get(fx.file) : null;
    const perScope = new Map();
    for (const issueText of fx.issues) {
      const matched = Array.isArray(structured) ? structured.find((e) => e && e.text === issueText) : null;
      const scoped = buildOwnerScopedModule(ownerId, (matched && matched.module) || fx.module || 'unknown');
      const bucket = perScope.get(scoped) || [];
      bucket.push(issueText);
      perScope.set(scoped, bucket);
    }
    for (const [scoped, issues] of perScope.entries()) {
      const group = byScopedModule.get(scoped) || [];
      group.push({ file: fx.file, original: fx.original, fixed: fx.fixed, issues, accepted: true, verified: true, withheld: false });
      byScopedModule.set(scoped, group);
    }
  }
  if (byScopedModule.size === 0) return { recorded: 0, status: 'recorded', checked: true, skippedRejected: 0 };
  let recorded = 0; let skippedRejected = 0; let anyNotChecked = false; let reason; let error;
  for (const [scopedModule, acceptedFixes] of byScopedModule.entries()) {
    const res = await recordAcceptedFixRecipes({ sql, acceptedFixes, moduleHint: scopedModule, ownerId, repo, ...(recordFn ? { recordFn } : {}) });
    recorded += res.recorded || 0;
    skippedRejected += res.skippedRejected || 0;
    if (res.status !== 'recorded') { anyNotChecked = true; reason = reason || res.reason; error = error || res.error; }
  }
  return { recorded, status: anyNotChecked ? 'not_checked' : 'recorded', checked: !anyNotChecked, skippedRejected, ...(reason ? { reason } : {}), ...(error ? { error } : {}) };
}

module.exports = {
  recordAcceptedFixRecipes,
  recordOwnerScopedFixRecipes,
  isEligibleFix,
  normalizeFixEntry,
  containsSecret,
  stripSecrets,
  MAX_DIFF_CHARS,
  MAX_ISSUE_CHARS,
  MAX_ISSUES_PER_FIX,
};

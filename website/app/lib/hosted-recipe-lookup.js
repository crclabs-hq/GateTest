'use strict';

/**
 * Owner-scoped hosted fix recipe lookup helper (ADR-033 stage 1 / KI 258).
 * Looks up and applies a stored recipe scoped to `ownerId` before calling AI.
 * Three-state honesty: PASSED (clean hit or verified miss), BLOCKED (invalid
 * input, owner mismatch, corrupted/secret-leaking output), NOT CHECKED (store error).
 */

const crypto = require('crypto');
const { lookupRecipe, applyRecipe } = require('./fix-recipe-store');
const { redactForLog } = require('./api-error');

const MAX_OWNER_ID_LEN = 256;
const MAX_FILE_PATH_LEN = 1024;
const MAX_OUTPUT_EXTRA_BYTES = 65536;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;

const SECRET_TOKEN_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE\s+KEY-----/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b(?:sk|pk|rk)_(?:live|test)_[0-9A-Za-z]{12,}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{8,}\b/g,
  /\bsk-[A-Za-z0-9]{20,}\b/g,
  /\bwhsec_[A-Za-z0-9]{8,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{12,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{8,}\b/g,
  /\bgtmcp_[A-Za-z0-9]{8,}\b/g,
  /\bnpm_[A-Za-z0-9]{16,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{3,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g,
  /\b(?:postgres|postgresql|mysql|mongodb|redis)s?:\/\/[^\s/@:]+:[^\s/@]+@/gi,
];

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function normalizeOwnerId(ownerId) {
  if (typeof ownerId !== 'string') return null;
  const trimmed = ownerId.trim();
  return trimmed && trimmed.length <= MAX_OWNER_ID_LEN && !CONTROL_CHAR_RE.test(trimmed) ? trimmed : null;
}

function normalizeModuleHint(moduleHint) {
  if (typeof moduleHint !== 'string') return 'unknown';
  return moduleHint.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-|-$/g, '') || 'unknown';
}

function buildOwnerScopedModule(ownerId, moduleHint = 'unknown') {
  const normalizedOwner = normalizeOwnerId(ownerId);
  if (!normalizedOwner) throw new Error('buildOwnerScopedModule: valid ownerId is required');
  return `owner:${sha256Hex(normalizedOwner).slice(0, 24)}:${normalizeModuleHint(moduleHint)}`;
}

function validateRelativeFilePath(filePath) {
  if (typeof filePath !== 'string') return null;
  const raw = filePath.trim();
  if (!raw || raw.length > MAX_FILE_PATH_LEN || CONTROL_CHAR_RE.test(raw)) return null;
  if (raw.startsWith('/') || raw.startsWith('\\') || WINDOWS_DRIVE_RE.test(raw)) return null;
  const normalized = raw.replace(/\\/g, '/');
  if (normalized.endsWith('/')) return null;
  const segments = normalized.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..')) return null;
  return segments.join('/');
}

function normalizeIssues(issues, defaultModule) {
  if (!Array.isArray(issues) || issues.length === 0) return null;
  const normalized = [];
  for (const entry of issues) {
    if (typeof entry === 'string') {
      const text = entry.trim();
      if (!text) return null;
      normalized.push({ module: defaultModule, issue: text });
    } else if (entry && typeof entry === 'object') {
      const rawText = typeof entry.issue === 'string' ? entry.issue : entry.message;
      const text = typeof rawText === 'string' ? rawText.trim() : '';
      if (!text) return null;
      const mod = typeof entry.module === 'string' && entry.module.trim() ? entry.module : defaultModule;
      normalized.push({ module: normalizeModuleHint(mod), issue: text });
    } else {
      return null;
    }
  }
  return normalized;
}

function validateLookupInputs(opts) {
  if (!opts || typeof opts !== 'object') return { ok: false, reason: 'invalid_owner_id' };
  const ownerId = normalizeOwnerId(opts.ownerId);
  if (!ownerId) return { ok: false, reason: 'invalid_owner_id' };
  const filePath = validateRelativeFilePath(opts.filePath);
  if (!filePath) return { ok: false, reason: 'invalid_file_path' };
  if (typeof opts.originalContent !== 'string' || !opts.originalContent.length || opts.originalContent.includes('\0')) {
    return { ok: false, reason: 'invalid_original_content' };
  }
  const issues = normalizeIssues(opts.issues, normalizeModuleHint(opts.moduleHint));
  if (!issues) return { ok: false, reason: 'invalid_issues' };
  return { ok: true, ownerId, filePath, originalContent: opts.originalContent, issues };
}

function isOwnerAuthorizedRecipe(recipe, expectedOwnerId, expectedScopedModule) {
  if (!recipe || typeof recipe !== 'object') return false;
  const taggedOwner = recipe.ownerId !== undefined ? recipe.ownerId : recipe.owner_id;
  if (taggedOwner !== undefined && taggedOwner !== null) {
    if (typeof taggedOwner !== 'string' || taggedOwner.trim() !== expectedOwnerId) return false;
  }
  if (typeof recipe.module === 'string' && recipe.module.startsWith('owner:') && recipe.module !== expectedScopedModule) {
    return false;
  }
  return true;
}

function isValidRecipePayload(recipe) {
  if (!recipe || typeof recipe !== 'object') return false;
  if (typeof recipe.before_snippet !== 'string' || !recipe.before_snippet.length) return false;
  if (typeof recipe.after_snippet !== 'string') return false;
  return !recipe.before_snippet.includes('\0') && !recipe.after_snippet.includes('\0');
}

function findIntroducedSecrets(originalContent, fixedContent) {
  const hits = [];
  for (const pattern of SECRET_TOKEN_PATTERNS) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(fixedContent)) !== null) {
      if (!originalContent.includes(match[0])) hits.push(match[0]);
    }
  }
  return hits;
}

function verifyAppliedOutput(originalContent, fixedContent) {
  if (typeof fixedContent !== 'string' || !fixedContent.length) return { ok: false, reason: 'recipe_output_invalid' };
  if (fixedContent.includes('\0') || (fixedContent.includes('\uFFFD') && !originalContent.includes('\uFFFD'))) {
    return { ok: false, reason: 'recipe_output_corrupted' };
  }
  if (fixedContent === originalContent) return { ok: false, reason: 'recipe_output_unchanged' };
  const maxBytes = Math.max(originalContent.length * 4, originalContent.length + MAX_OUTPUT_EXTRA_BYTES);
  if (fixedContent.length > maxBytes) return { ok: false, reason: 'recipe_output_corrupted' };
  if (findIntroducedSecrets(originalContent, fixedContent).length > 0) return { ok: false, reason: 'recipe_secret_detected' };
  return { ok: true };
}

function resolveRecipeId(recipe, scopedModule) {
  if (recipe.id !== undefined && recipe.id !== null && String(recipe.id).trim()) return String(recipe.id).trim();
  return `recipe:${sha256Hex(`${scopedModule}\0${recipe.before_snippet}\0${recipe.after_snippet}`).slice(0, 16)}`;
}

const blocked = (reason, shouldCallAi, extra) => ({
  hit: false, aiCallsSaved: 0, shouldCallAi, status: 'BLOCKED', reason, ...extra,
});

const cacheMiss = () => ({
  hit: false, aiCallsSaved: 0, shouldCallAi: true, status: 'PASSED', reason: 'recipe_miss',
});

function storeUnavailable(err) {
  const raw = err instanceof Error ? err.message : String(err || 'recipe store unavailable');
  return {
    hit: false, aiCallsSaved: 0, shouldCallAi: true,
    status: 'NOT CHECKED', reason: 'recipe_store_unavailable', error: redactForLog(raw),
  };
}

async function applyIssueRecipe(ctx, current, entry) {
  const scopedModule = buildOwnerScopedModule(ctx.ownerId, entry.module);
  let recipe;
  try {
    recipe = await ctx.resolveLookup({
      sql: ctx.sql, ownerId: ctx.ownerId, module: scopedModule,
      rawModule: entry.module, issue: entry.issue, filePath: ctx.filePath,
    });
  } catch (err) {
    return { done: true, result: storeUnavailable(err) };
  }
  if (!recipe) return { done: true, result: cacheMiss() };
  if (!isOwnerAuthorizedRecipe(recipe, ctx.ownerId, scopedModule)) return { done: true, result: blocked('recipe_owner_mismatch', true) };
  if (!isValidRecipePayload(recipe)) return { done: true, result: blocked('recipe_corrupted', true) };

  let applied;
  try {
    applied = ctx.resolveApply(current, recipe);
  } catch (err) {
    console.warn('[hosted-recipe-lookup] recipe apply failed:', redactForLog(err instanceof Error ? err.message : String(err)));
    return { done: true, result: blocked('recipe_apply_failed', true) };
  }
  if (applied === null || applied === undefined) return { done: true, result: cacheMiss() };
  if (typeof applied !== 'string') return { done: true, result: blocked('recipe_output_invalid', true) };
  return { done: false, content: applied, recipeId: resolveRecipeId(recipe, scopedModule) };
}

async function tryHostedFixRecipeLookup(opts) {
  const validated = validateLookupInputs(opts);
  if (!validated.ok) return blocked(validated.reason, false);

  const usingDefaultLookup = opts.lookupFn === undefined;
  const resolveLookup = usingDefaultLookup ? lookupRecipe : opts.lookupFn;
  const resolveApply = opts.applyFn === undefined ? applyRecipe : opts.applyFn;
  if (typeof resolveLookup !== 'function' || typeof resolveApply !== 'function' || (usingDefaultLookup && typeof opts.sql !== 'function')) {
    return storeUnavailable('recipe store sql handle is unavailable');
  }

  const ctx = { sql: opts.sql, ownerId: validated.ownerId, filePath: validated.filePath, resolveLookup, resolveApply };
  let current = validated.originalContent;
  const recipeIds = [];
  for (const entry of validated.issues) {
    const step = await applyIssueRecipe(ctx, current, entry);
    if (step.done) return step.result;
    current = step.content;
    recipeIds.push(step.recipeId);
  }

  const verified = verifyAppliedOutput(validated.originalContent, current);
  if (!verified.ok) return blocked(verified.reason, true);

  return {
    hit: true,
    aiCallsSaved: 1,
    estimatedAiCostUsd: 0,
    fixedContent: current,
    recipeId: recipeIds.length === 1 ? recipeIds[0] : recipeIds.join(','),
    status: 'PASSED',
  };
}

function resolveHostedRecipeOwnerId(ctx = {}) {
  const { stripeCustomerId, mcpSubscriptionId, email, checkoutSessionId, isAdmin, host, owner } = ctx || {};
  const stripe = normalizeOwnerId(stripeCustomerId);
  if (stripe) return `stripe:${stripe}`;
  const mcp = normalizeOwnerId(mcpSubscriptionId);
  if (mcp) return `mcp:${mcp}`;
  const mail = normalizeOwnerId(email);
  if (mail) return `email:${mail.toLowerCase()}`;
  const checkout = normalizeOwnerId(checkoutSessionId);
  if (checkout) return `checkout:${checkout}`;
  if (isAdmin === true) {
    const repoOwner = normalizeOwnerId(owner);
    return repoOwner ? `admin:${normalizeModuleHint(host || 'github')}:${repoOwner.toLowerCase()}` : 'admin';
  }
  return null;
}

async function tryScreenedHostedRecipeLookup(opts) {
  const res = await tryHostedFixRecipeLookup(opts);
  if (!res.hit) return res;
  if (typeof opts.screenOutput === 'function') {
    let out;
    try { out = opts.screenOutput(opts.originalContent, res.fixedContent, opts.filePath); } catch (err) {
      console.warn('[hosted-recipe-lookup] recipe output screen threw:', redactForLog(err instanceof Error ? err.message : String(err)));
      return blocked('recipe_output_screened', true);
    }
    if (!out || !out.ok) return blocked('recipe_output_screened', true, { screenReason: (out && out.reason) || 'not applied' });
  }
  if (typeof opts.screenSecurity === 'function') {
    let sec;
    try { sec = await opts.screenSecurity(opts.originalContent, res.fixedContent, opts.filePath); } catch (err) {
      console.warn('[hosted-recipe-lookup] recipe security screen threw:', redactForLog(err instanceof Error ? err.message : String(err)));
      return blocked('recipe_security_not_checked', true);
    }
    if (!sec || !sec.ok) {
      const reason = sec && sec.state === 'not_checked' ? 'recipe_security_not_checked' : 'recipe_security_regression';
      return blocked(reason, true, { securityVerdict: sec || { ok: false, state: 'not_checked', classes: [] } });
    }
  }
  return res;
}

module.exports = {
  tryHostedFixRecipeLookup,
  tryScreenedHostedRecipeLookup,
  resolveHostedRecipeOwnerId,
  buildOwnerScopedModule,
  validateRelativeFilePath,
  findIntroducedSecrets,
};

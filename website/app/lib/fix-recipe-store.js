/**
 * Fix Recipe Store — learns from every Claude fix that passes the gate.
 *
 * Every time Claude produces a fix that clears the re-scan gate, we record
 * the transformation as a "recipe": a (module, finding_type, extension, diff)
 * tuple. On subsequent fix requests for the same (module, finding_type, ext)
 * pattern, we look up recorded recipes and apply the closest match — no API
 * call required.
 *
 * Follows the established store pattern: helpers accept a `sql` tagged-template
 * via dependency injection. Callers pass `createSql(url)` from db-driver.js.
 * Tests inject a fake-sql. Stateless. Serverless-safe. No Pool kept alive.
 *
 * Schema (Neon Postgres; created by the migration runner, not by this file):
 *
 *   fix_recipes (
 *     id              SERIAL PRIMARY KEY,
 *     module          TEXT NOT NULL,
 *     finding_type    TEXT NOT NULL,
 *     file_extension  TEXT NOT NULL,
 *     before_hash     TEXT NOT NULL,
 *     before_snippet  TEXT NOT NULL,   -- offending code, max 2KB
 *     after_snippet   TEXT NOT NULL,   -- fixed replacement, max 2KB
 *     usage_count     INTEGER NOT NULL DEFAULT 1,
 *     confidence      REAL    NOT NULL DEFAULT 0.5,
 *     created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 *     last_used_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
 *   )
 *
 * Privacy: no file paths, no repo names, no user identifiers.
 * Only anonymised code snippets (before/after) keyed by hash.
 */

const crypto = require('crypto');
const { assertSchema } = require('./migrate/require-schema');
const { TENANT_SCOPE_REQUIRED, normalizeTenantId, withTenantQuery } = require('./tenant-rls');

const TENANT_RLS_SCHEMA_VERSION = 16;
const hasTenantArg = (o) => Boolean(o && Object.prototype.hasOwnProperty.call(o, 'tenantId'));

// ---------------------------------------------------------------------------
// Schema: owned by website/migrations/schema (ADR-003). A database behind it
// throws schema_not_checked.
// ---------------------------------------------------------------------------

async function ensureRecipeTable(sql) {
  if (typeof sql !== 'function') throw new Error('ensureRecipeTable: sql is required');
  await assertSchema(1);
}

// ---------------------------------------------------------------------------
// Helpers (pure, testable)
// ---------------------------------------------------------------------------

const MAX_SNIPPET_BYTES = 2048;
const SNIPPET_CONTEXT_LINES = 8;
const MIN_CONFIDENCE_TO_APPLY = 0.65;

function sha256(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

/**
 * Extract a normalised lookup key from an issue string.
 * Prefers parenthesised codes like (js-httponly-false); falls back to a slug.
 */
function extractFindingType(issue) {
  const codeMatch = issue.match(/\(([a-z][a-z0-9-]+)\)/i);
  if (codeMatch) return codeMatch[1].toLowerCase();
  return issue.slice(0, 50).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function fileExtension(filePath) {
  if (!filePath) return '.js';
  const dot = filePath.lastIndexOf('.');
  return dot >= 0 ? filePath.slice(dot).toLowerCase() : '.js';
}

/**
 * Compute 1-indexed line numbers that differ between before and after.
 */
function diffedLines(before, after) {
  const bl = before.split('\n');
  const al = after.split('\n');
  const changed = [];
  for (let i = 0; i < Math.max(bl.length, al.length); i++) {
    if (bl[i] !== al[i]) changed.push(i + 1);
  }
  return changed;
}

/**
 * Extract a compact snippet around the changed lines.
 */
function extractBeforeSnippet(content, changedLineNumbers) {
  if (!changedLineNumbers || changedLineNumbers.length === 0) {
    return content.slice(0, MAX_SNIPPET_BYTES);
  }
  const lines = content.split('\n');
  const firstLine = Math.min(...changedLineNumbers);
  const start = Math.max(0, firstLine - 1 - SNIPPET_CONTEXT_LINES);
  const end = Math.min(lines.length, firstLine - 1 + SNIPPET_CONTEXT_LINES + 1);
  return lines.slice(start, end).join('\n').slice(0, MAX_SNIPPET_BYTES);
}

/**
 * Apply a stored recipe to `content`.
 * Tries exact match first, then fuzzy match on the signature line.
 *
 * @param {string} content
 * @param {{ before_snippet: string, after_snippet: string }} recipe
 * @returns {string|null}
 */
function applyRecipe(content, recipe) {
  const { before_snippet: before, after_snippet: after } = recipe;
  if (content.includes(before)) {
    return content.replace(before, after);
  }
  const sigLine = before.split('\n').find(l => l.trim().length > 10);
  if (sigLine && content.includes(sigLine.trim())) {
    const trimmed = sigLine.trim();
    const idx = content.indexOf(trimmed);
    if (idx !== -1) {
      const candidate = content.slice(idx, idx + before.length);
      if (candidate.split('\n').length === before.split('\n').length) {
        return content.slice(0, idx) + after + content.slice(idx + before.length);
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// DB-dependent functions (require sql injection)
// ---------------------------------------------------------------------------

/**
 * Record a successful Claude fix as a recipe.
 *
 * @param {object} opts
 * @param {Function} opts.sql
 * @param {string} opts.module
 * @param {string} opts.issue
 * @param {string} opts.filePath
 * @param {string} opts.beforeContent
 * @param {string} opts.afterContent
 * @param {number} [opts.confidenceDelta=0]
 */
async function recordRecipe(opts) {
  const { sql, module: mod, issue, filePath, beforeContent, afterContent, confidenceDelta = 0, tenantId } = opts;
  if (typeof sql !== 'function') throw new Error('recordRecipe: sql is required');
  const tenant = hasTenantArg(opts) ? normalizeTenantId(tenantId) : null;
  await ensureRecipeTable(sql);

  const findingType = extractFindingType(issue);
  const ext = fileExtension(filePath);
  const changedLines = diffedLines(beforeContent, afterContent);
  const beforeSnippet = extractBeforeSnippet(beforeContent, changedLines);
  const afterSnippet = extractBeforeSnippet(afterContent, changedLines).slice(0, MAX_SNIPPET_BYTES);
  const beforeHash = sha256(beforeSnippet);
  const baseConfidence = 0.5;
  const delta = Math.max(-0.4, Math.min(0.4, confidenceDelta || 0));

  if (tenant !== null) {
    await assertSchema(TENANT_RLS_SCHEMA_VERSION);
    await withTenantQuery(sql, tenant, (tx) => tx`
      INSERT INTO fix_recipes
        (module, finding_type, file_extension, before_hash, before_snippet, after_snippet, confidence, tenant_id)
      VALUES (${mod}, ${findingType}, ${ext}, ${beforeHash}, ${beforeSnippet}, ${afterSnippet}, ${baseConfidence + delta}, ${tenant})
      ON CONFLICT (module, finding_type, file_extension, before_hash)
      DO UPDATE SET
        usage_count  = fix_recipes.usage_count + 1,
        confidence   = LEAST(0.95, fix_recipes.confidence + 0.05 + ${delta}),
        last_used_at = NOW()
    `);
    return;
  }

  await sql`
    INSERT INTO fix_recipes
      (module, finding_type, file_extension, before_hash, before_snippet, after_snippet, confidence)
    VALUES (${mod}, ${findingType}, ${ext}, ${beforeHash}, ${beforeSnippet}, ${afterSnippet}, ${baseConfidence + delta})
    ON CONFLICT (module, finding_type, file_extension, before_hash)
    DO UPDATE SET
      usage_count  = fix_recipes.usage_count + 1,
      confidence   = LEAST(0.95, fix_recipes.confidence + 0.05 + ${delta}),
      last_used_at = NOW()
  `;
}

/**
 * Look up the best recipe for a (module, issue, extension) combination.
 *
 * @param {object} opts
 * @param {Function} opts.sql
 * @param {string} opts.module
 * @param {string} opts.issue
 * @param {string} opts.filePath
 * @param {string} [opts.tenantId]
 * @returns {Promise<{before_snippet:string, after_snippet:string, confidence:number}|null>}
 */
async function lookupRecipe(opts) {
  const { sql, module: mod, issue, filePath, tenantId } = opts;
  if (typeof sql !== 'function') throw new Error('lookupRecipe: sql is required');
  const tenant = hasTenantArg(opts) ? normalizeTenantId(tenantId) : null;
  await ensureRecipeTable(sql);

  const findingType = extractFindingType(issue);
  const ext = fileExtension(filePath);

  if (tenant !== null) {
    await assertSchema(TENANT_RLS_SCHEMA_VERSION);
    const rows = await withTenantQuery(sql, tenant, (tx) => tx`
      SELECT before_snippet, after_snippet, confidence, usage_count, tenant_id
      FROM fix_recipes
      WHERE LOWER(tenant_id) = ${tenant}
        AND module = ${mod}
        AND finding_type = ${findingType}
        AND file_extension = ${ext}
        AND confidence >= ${MIN_CONFIDENCE_TO_APPLY}
      ORDER BY confidence DESC, usage_count DESC
      LIMIT 5
    `, { readOnly: true });
    return rows.length > 0 ? rows[0] : null;
  }

  const rows = await sql`
    SELECT before_snippet, after_snippet, confidence, usage_count
    FROM fix_recipes
    WHERE module = ${mod}
      AND finding_type = ${findingType}
      AND file_extension = ${ext}
      AND confidence >= ${MIN_CONFIDENCE_TO_APPLY}
    ORDER BY confidence DESC, usage_count DESC
    LIMIT 5
  `;
  return rows.length > 0 ? rows[0] : null;
}

/** List recipes owned by one tenant inside a transaction-scoped RLS boundary. */
async function listRecipesForTenant(sql, tenantId, opts = {}) {
  if (typeof sql !== 'function') throw new Error('listRecipesForTenant: sql is required');
  const tenant = normalizeTenantId(tenantId);
  await ensureRecipeTable(sql);
  await assertSchema(TENANT_RLS_SCHEMA_VERSION);
  const limit = Math.max(1, Math.min(200, Number(opts && opts.limit) || 50));
  const rows = await withTenantQuery(sql, tenant, (tx) => tx`
    SELECT id, module, finding_type, file_extension, before_snippet, after_snippet,
           confidence, usage_count, tenant_id, created_at, last_used_at
    FROM fix_recipes
    WHERE LOWER(tenant_id) = ${tenant}
    ORDER BY confidence DESC, usage_count DESC, id DESC
    LIMIT ${limit}
  `, { readOnly: true });
  return rows || [];
}

/**
 * Try to fix content using stored recipes for each issue.
 *
 * @param {object} opts
 * @param {Function} opts.sql
 * @param {string} opts.content
 * @param {string} opts.filePath
 * @param {Array<{module: string, issue: string}>} opts.issueObjects
 * @param {string} [opts.tenantId]
 * @returns {Promise<string|null>}
 */
async function tryRecipeFix(opts) {
  const { sql, content, filePath, issueObjects, tenantId } = opts;
  const scoped = hasTenantArg(opts);
  if (scoped) normalizeTenantId(tenantId);
  if (!issueObjects || issueObjects.length === 0) return null;
  if (typeof sql !== 'function') return null;

  let current = content;
  const unhandled = [];

  for (const { module: mod, issue } of issueObjects) {
    try {
      const recipe = await lookupRecipe({ sql, module: mod, issue, filePath, ...(scoped ? { tenantId } : {}) });
      if (!recipe) { unhandled.push(issue); continue; }
      const fixed = applyRecipe(current, recipe);
      if (fixed === null) { unhandled.push(issue); continue; }
      current = fixed;
    } catch (err) {
      if (err && err.code === TENANT_SCOPE_REQUIRED) throw err;
      unhandled.push(issue);
    }
  }

  if (unhandled.length > 0) return null;
  if (current === content) return null;
  return current;
}

/**
 * Record all gate-passing fixes from the fix route. Best-effort.
 *
 * @param {Function} sql
 * @param {Array<{file:string, original:string, fixed:string, issues:string[]}>} fixes
 * @param {string} [moduleHint]
 * @param {string} [tenantId]
 */
async function recordSuccessfulFixes(sql, fixes, moduleHint = 'unknown', tenantId) {
  const scoped = arguments.length >= 4;
  if (scoped) normalizeTenantId(tenantId);
  if (typeof sql !== 'function') return { recorded: 0, failed: 0, errors: [] };
  const results = await Promise.allSettled(fixes.flatMap(({ file, original, fixed, issues }) =>
    issues.map(issue =>
      recordRecipe({
        sql, module: moduleHint, issue, filePath: file, beforeContent: original, afterContent: fixed,
        ...(scoped ? { tenantId } : {}),
      })
    )
  ));
  const errors = results.filter(r => r.status === 'rejected').map(r => r.reason);
  return { recorded: results.length - errors.length, failed: errors.length, errors };
}

/**
 * Aggregate stats for the /admin/learning dashboard (or scoped to one tenant).
 *
 * @param {Function} sql
 * @param {{ tenantId?: string }} [opts]
 */
async function getRecipeStats(sql, opts = {}) {
  if (typeof sql !== 'function') throw new Error('getRecipeStats: sql is required');
  const tenant = hasTenantArg(opts) ? normalizeTenantId(opts.tenantId) : null;
  await ensureRecipeTable(sql);
  if (tenant !== null) {
    await assertSchema(TENANT_RLS_SCHEMA_VERSION);
    const rows = await withTenantQuery(sql, tenant, (tx) => tx`
      SELECT
        COUNT(*)                                          AS total_recipes,
        COUNT(DISTINCT module)                            AS modules_covered,
        COUNT(DISTINCT file_extension)                    AS extensions_covered,
        SUM(usage_count)                                  AS total_applications,
        ROUND(AVG(confidence)::numeric, 3)                AS avg_confidence,
        COUNT(*) FILTER (WHERE confidence >= 0.8)         AS high_confidence_recipes
      FROM fix_recipes
      WHERE LOWER(tenant_id) = ${tenant}
    `, { readOnly: true });
    return rows[0] || {};
  }
  const rows = await sql`
    SELECT
      COUNT(*)                                          AS total_recipes,
      COUNT(DISTINCT module)                            AS modules_covered,
      COUNT(DISTINCT file_extension)                    AS extensions_covered,
      SUM(usage_count)                                  AS total_applications,
      ROUND(AVG(confidence)::numeric, 3)                AS avg_confidence,
      COUNT(*) FILTER (WHERE confidence >= 0.8)         AS high_confidence_recipes
    FROM fix_recipes
  `;
  return rows[0] || {};
}

module.exports = {
  ensureRecipeTable,
  recordRecipe,
  lookupRecipe,
  listRecipesForTenant,
  applyRecipe,
  tryRecipeFix,
  recordSuccessfulFixes,
  getRecipeStats,
  extractFindingType,
  diffedLines,
  extractBeforeSnippet,
};

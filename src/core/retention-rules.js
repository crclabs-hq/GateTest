'use strict';

/**
 * Two defect classes from Tallrig's bug corpus (scored by
 * scripts/cross-test-score.js) that GateTest missed on 2026-10-04:
 *
 *   retention-never-scheduled   a purge/expire/reap/sweep routine that
 *                               destroys data is defined and never called —
 *                               the retention promise is never kept
 *                               (TALLRIG-2026-013: purgeIfExpired had no
 *                               caller, so soft-deleted databases lived on)
 *   internal-pricing-exposure   a customer-facing response returns the
 *                               platform's wholesale price, margin or unit
 *                               cost (TALLRIG-2026-035: a transfer quote
 *                               carried wholesaleUsdCents)
 *
 * Pure: text in, findings out. The security module supplies the files.
 */

// A routine named for retention. Not cleanup/prune/gc: those name in-memory
// housekeeping far more often than the destruction of customer data.
const RETENTION_NAME_RE = /^(?:purge|expire|reap|sweep)[A-Z_]\w*$|^(?:purge|reap)$/;
// Declarations: `function purgeX(`, `const purgeX = (` / `= async (`, and a
// class method `async purgeX(` / `purgeX(` at the start of a line.
const DECL_RE = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([\w$]+)\s*\(|^\s*(?:export\s+)?(?:const|let)\s+([\w$]+)\s*=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[\w$]+\s*=>)|^\s*(?:public\s+|private\s+|protected\s+|static\s+)*(?:async\s+)?([\w$]+)\s*\([^)]*\)\s*(?::\s*[^{]+)?\{\s*$/;
// What it does when it runs: destroys something.
const DESTRUCTIVE_RE = /\.(?:delete|deprovision|destroy|drop|remove|purge|unlink|rm)\s*\(|\bDELETE\s+FROM\b|\bDROP\s+(?:TABLE|DATABASE|ROLE|USER|SCHEMA)\b|\bdb\.delete\s*\(/i;
const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return']);

function bodyOf(lines, i) {
  let depth = 0; let opened = false; const out = [];
  for (let j = i; j < Math.min(lines.length, i + 120); j++) {
    out.push(lines[j]);
    for (const ch of lines[j]) { if (ch === '{') { depth++; opened = true; } else if (ch === '}') depth--; }
    if (opened && depth <= 0) break;
  }
  return out.join('\n');
}

function countWord(text, name) {
  let n = 0; let at = text.indexOf(name);
  while (at !== -1) {
    const before = at === 0 ? '' : text[at - 1];
    const after = text[at + name.length] || '';
    if (!/[\w$]/.test(before) && !/[\w$]/.test(after)) n++;
    at = text.indexOf(name, at + 1);
  }
  return n;
}

/**
 * @param {Array<{relPath: string, content: string}>} files non-test source
 */
function retentionNeverScheduled(files) {
  const defs = [];
  for (const { relPath, content } of files) {
    const lines = String(content).split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const m = DECL_RE.exec(lines[i]);
      const name = m && (m[1] || m[2] || m[3]);
      if (!name || KEYWORDS.has(name) || !RETENTION_NAME_RE.test(name)) continue;
      if (!DESTRUCTIVE_RE.test(bodyOf(lines, i))) continue;
      defs.push({ name, relPath, line: i + 1 });
    }
  }
  if (!defs.length) return [];
  const out = [];
  for (const d of defs) {
    // One mention is the declaration itself; any other, anywhere in the
    // non-test source (a call, a `.on('tick', purgeX)`, a re-export), is a caller.
    let refs = 0;
    for (const { content } of files) refs += countWord(String(content), d.name);
    if (refs > 1) continue;
    out.push({
      rule: 'retention-never-scheduled',
      relPath: d.relPath,
      line: d.line,
      severity: 'warning',
      message: `${d.relPath}:${d.line} ${d.name}() destroys expired data but nothing in the codebase calls it — the retention it promises never happens`,
      suggestion: 'Schedule it (a timer or cron job that runs at boot and on an interval) and test that the schedule exists; or delete it if retention is handled elsewhere.',
    });
  }
  return out;
}

// Fields that are the platform's own economics, not the customer's price.
const PRICING_NAME = String.raw`(?:wholesale\w*|(?:margin|markup)(?:Cents|Usd|Micro\w*|Percent|Pct|Bps|Amount|Rate|Price)\w*|(?:unit|supplier|vendor|upstream|our|platform)Cost\w*|cost(?:Price|Basis)\w*)`;
// `key: value` — or the shorthand `key,` (Tallrig esim.ts toPackageView).
const PRICING_KEY_RE = new RegExp(String.raw`^\s*${PRICING_NAME}\s*(?::|,\s*$|$)`, 'i');
// A response leaving the handler.
const HANDLER_FILE_RE = /\b[a-z]\w*Procedure\b|\.(?:query|mutation)\s*\(|\b(?:c|res|ctx)\.json\s*\(|\bResponse\.json\s*\(/;
// A nested object that exists to hold operator-only detail.
const OPERATOR_SCOPE_RE = /\b(?:operator|admin|internal|staff)\w*\s*[:?]|\bis(?:Operator|Admin|Staff|Internal)\b/;
const ADMIN_GATE_RE = /\b(?:requireAdmin|requireOperator|adminProcedure|operatorProcedure|superAdminProcedure)\b/;

const ROUTE_HEAD_RE = /\.(?:get|post|put|patch|delete|all)\s*\(\s*['"`]|\b[a-z]\w*Procedure\b|\.(?:query|mutation|subscription)\s*\(/;
// The route or procedure head (plus the two lines after it) that line i sits
// in, or null when a top-level function declaration comes first.
function enclosingHandler(lines, i) {
  for (let j = i; j >= Math.max(0, i - 250); j--) {
    if (/^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\b/.test(lines[j])) return null;
    if (/^\s*import\b/.test(lines[j]) || !ROUTE_HEAD_RE.test(lines[j])) continue;
    // A chained `.input(…).query(` head names its procedure a few lines up.
    return lines.slice(Math.max(0, j - 3), j + 3).join(' ');
  }
  return null;
}

const TOP_FN_RE = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([\w$]+)\s*[(<]|^(?:export\s+)?const\s+([\w$]+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*(?::[^=]+)?=>/;
function helperFeedsCustomerHandler(lines, i) {
  let name = null;
  for (let j = i; j >= Math.max(0, i - 200); j--) {
    const m = TOP_FN_RE.exec(lines[j]);
    if (m) { name = m[1] || m[2]; break; }
  }
  if (!name) return false;
  for (let j = 0; j < lines.length; j++) {
    if (!lines[j].includes(`${name}(`) || TOP_FN_RE.test(lines[j])) continue;
    // What it builds must head for the caller: returned, mapped or yielded —
    // not a write (`set: row(…)` in an upsert, `.values(row(…))`).
    const call = lines[j];
    if (/\b(?:set|values|where)\s*[:(]\s*[\w$.]*\(|\.(?:values|set|insert|update|upsert)\s*\(/.test(call)) continue;
    if (!/\breturn\b|\.map\s*\(|=>|\byield\b|\.json\s*\(/.test(call)) continue;
    const handler = enclosingHandler(lines, j);
    if (handler && !ADMIN_GATE_RE.test(handler)) return true;
  }
  return false;
}

function internalPricingExposure(relPath, content) {
  const text = String(content);
  if (!HANDLER_FILE_RE.test(text)) return [];
  const lines = text.split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (!PRICING_KEY_RE.test(lines[i])) continue;
    // `markupPercent: (ctx) => …` is a function in a dependency object, not a value.
    if (/:\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*=>/.test(lines[i])) continue;
    // Walk out through the enclosing object literals: an operator-scoped one
    // (`operatorDetail: isOperator ? {`) excuses the field; the outermost one
    // must be returned or handed to a response.
    let depth = 0; let excused = false; let returned = false; let stop = false; let headIdx = -1;
    for (let j = i; j >= Math.max(0, i - 60); j--) {
      const l = lines[j];
      for (let k = l.length - 1; k >= 0; k--) {
        if (l[k] === '}') depth++;
        else if (l[k] === '{') {
          if (depth === 0 && !stop) {
            // The key may sit on the line above: `operatorDetail: isOperator` / `? {`.
            const head = l.slice(0, k);
            if (OPERATOR_SCOPE_RE.test(head) || (/^\s*[?:]?\s*$/.test(head) && j > 0 && OPERATOR_SCOPE_RE.test(lines[j - 1]))) excused = true;
            if (/\breturn\s*$|\breturn\s+\(?\s*$|\.json\s*\(\s*$|=>\s*\(?\s*$/.test(head)) { returned = true; headIdx = j; }
            // Keep climbing only out of a NESTED value (`key: {`, `key: x ? {`,
            // an array element, a continued line); any other opener — a
            // `.values({` insert, a call argument — is not a response.
            else if (!excused && !/[\w$'"\]]\s*:\s*(?:[^{]*\?\s*)?$|[,[]\s*$|^\s*[?:]?\s*$/.test(head)) stop = true;
          } else depth--;
        }
      }
      if (returned || excused || stop) break;
    }
    if (excused || !returned) continue;
    // Only a handler's answer is a response: a plain helper that returns a
    // row for an insert is not (Tallrig domains.ts claimRegistrationRow).
    const handler = enclosingHandler(lines, headIdx);
    if (handler && ADMIN_GATE_RE.test(handler)) continue;
    // A view helper (`function toPackageView(…) { return { … } }`) is a
    // response when a customer handler in this file returns what it builds
    // (Tallrig esim listPackages, a publicProcedure, mapped every package
    // through one). A helper only admin handlers call, or none, is not.
    if (!handler && !helperFeedsCustomerHandler(lines, headIdx)) continue;
    const key = lines[i].trim().split(':')[0];
    out.push({
      rule: 'internal-pricing-exposure',
      relPath,
      line: i + 1,
      severity: 'warning',
      message: `${relPath}:${i + 1} a response returns \`${key}\` — the platform's wholesale price, cost or margin reaches the customer`,
      suggestion: 'Return only the customer price; put wholesale, cost and margin in an operator-only field (role-gated) or the server log.',
    });
  }
  return out;
}

module.exports = { retentionNeverScheduled, internalPricingExposure };

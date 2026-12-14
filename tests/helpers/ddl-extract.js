'use strict';

/**
 * The one reader of "DDL written outside website/migrations/" (ADR-003 stage 1).
 *
 * Used by tests/schema-home.test.js (the ratchet and the baseline drift check),
 * tests/heavy/db-migrate-pg.test.js (the equality proof) and
 * scripts/db-baseline-generate.js (the one-time baseline author). One definition
 * of what counts as DDL, which files own it, and how a statement is read.
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');

/** The shrinking list (ADR-003 stage 4: emptied to 0 — ONE schema home). */
const DDL_ALLOW_LIST = [];

/**
 * Stores that STOPPED creating tables (ADR-003 stage 3): each asks requireSchema(1) and the
 * migration runner owns its DDL. The store no longer carries the statements, so what it owns is
 * recorded here and the baseline must still define every one (tests/schema-home.test.js). A store
 * moves from DDL_ALLOW_LIST to this map in the same commit that deletes its DDL.
 */
const CONVERTED_STORES = {
  'website/app/api/db/init/route.ts': {
    tables: ['api_calls', 'api_keys', 'customers', 'heal_history', 'installations', 'scans', 'watches'],
    indexes: [
      'idx_api_calls_created', 'idx_api_calls_idem', 'idx_api_calls_key',
      'idx_api_keys_active', 'idx_api_keys_hash',
      'idx_customers_email', 'idx_customers_github',
      'idx_heal_history_watch',
      'idx_installations_customer_email', 'idx_installations_host_id',
      'idx_scans_email', 'idx_scans_session', 'idx_scans_status',
      'idx_watches_enabled_checked', 'idx_watches_owner',
    ],
  },
  'website/app/api/recipes/route.ts': { tables: [], indexes: [] },
  'website/app/lib/admin-github-profiles.ts': { tables: ['admin_github_profiles'], indexes: [] },
  'website/app/lib/admin-platforms.ts': { tables: ['admin_platforms'], indexes: [] },
  'website/app/lib/adoption-events.js': { tables: ['adoption_events'], indexes: ['idx_adoption_events_subject', 'idx_adoption_events_time'] },
  'website/app/lib/audit-log-store.js': { tables: ['audit_log'], indexes: ['audit_log_action', 'audit_log_actor', 'audit_log_created', 'audit_log_resource'] },
  'website/app/lib/continuous-subscription-store.js': { tables: ['continuous_ai_ledger', 'continuous_subscriptions'], indexes: ['idx_continuous_subs_repo'] },
  'website/app/lib/customer-memory.ts': { tables: ['customer_memory'], indexes: ['customer_memory_owner', 'customer_memory_updated'] },
  'website/app/lib/dissent-store.js': { tables: ['dissent'], indexes: ['idx_dissent_created', 'idx_dissent_kind', 'idx_dissent_module_pattern', 'idx_dissent_repo'] },
  'website/app/lib/external-integrations-store.js': { tables: ['external_integrations'], indexes: ['idx_ext_int_repo_vendor', 'idx_ext_int_vendor_updated'] },
  'website/app/lib/feedback-store.js': { tables: ['feedback_events'], indexes: ['idx_feedback_events_ip_ts', 'idx_feedback_events_rule_ts', 'idx_feedback_events_ts'] },
  'website/app/lib/finding-feedback-store.ts': { tables: ['finding_dismissals'], indexes: ['finding_dismissals_rule_idx', 'finding_dismissals_ts_idx'] },
  'website/app/lib/fix-recipe-store.js': { tables: ['fix_recipes'], indexes: ['fix_recipes_dedup', 'fix_recipes_lookup', 'fix_recipes_popular'] },
  'website/app/lib/fix-registry-store.js': { tables: ['fix_registry'], indexes: ['fix_registry_created', 'fix_registry_public'] },
  'website/app/lib/fixes-store.js': { tables: ['fixes_log'], indexes: ['idx_fixes_log_created', 'idx_fixes_log_repo', 'idx_fixes_log_tier'] },
  'website/app/lib/heal/store.js': { tables: ['heal_log'], indexes: ['idx_heal_log_kind_source', 'idx_heal_log_kind_source_unique', 'idx_heal_log_status_observed'] },
  'website/app/lib/installation-store.js': { tables: ['installations'], indexes: ['idx_installations_customer_email', 'idx_installations_host_id'] },
  'website/app/lib/maintenance-runs.js': { tables: ['maintenance_runs'], indexes: [] },
  'website/app/lib/marketplace-purchase-store.js': { tables: ['marketplace_purchases'], indexes: [] },
  'website/app/lib/mcp-subscription-store.js': { tables: ['mcp_subscriptions'], indexes: ['idx_mcp_subs_api_key'] },
  'website/app/lib/medic/store.js': { tables: ['medic_actions', 'medic_board', 'medic_controls', 'medic_runs'], indexes: [] },
  'website/app/lib/module-confidence.js': { tables: ['module_confidence'], indexes: ['idx_module_confidence_low_score', 'idx_module_confidence_module', 'idx_module_confidence_updated'] },
  'website/app/lib/no-slop-gate-store.js': { tables: ['no_slop_gate_subscriptions'], indexes: ['idx_no_slop_gate_owner'] },
  'website/app/lib/noise-dismissals.js': { tables: [], indexes: ['finding_dismissals_owner_ts_idx'] },
  'website/app/lib/notify-store.js': { tables: ['notify_signups'], indexes: [] },
  'website/app/lib/ops-app/schema.js': { tables: ['ops_app_alert_state', 'ops_app_audit', 'ops_app_devices', 'ops_app_nonces', 'ops_app_pairing_codes'], indexes: ['idx_ops_app_audit_at'] },
  'website/app/lib/release-notifier.js': { tables: ['customers', 'release_notifications'], indexes: [] },
  'website/app/lib/scan-fingerprint-store.js': { tables: ['scan_fingerprint'], indexes: ['idx_scan_fingerprint_created', 'idx_scan_fingerprint_framework', 'idx_scan_fingerprint_module', 'idx_scan_fingerprint_repo', 'idx_scan_fingerprint_signature', 'idx_scan_fingerprint_tier'] },
  'website/app/lib/scan-history-store.js': { tables: ['scan_history'], indexes: ['scan_history_repo_hash_idx', 'scan_history_scanned_at_idx'] },
  'website/app/lib/scan-telemetry-store.ts': { tables: ['scan_findings'], indexes: ['scan_findings_source_idx', 'scan_findings_ts_idx'] },
  'website/app/lib/support/inbound.js': { tables: [], indexes: ['idx_support_inbound_ref'] },
  'website/app/lib/support/store.js': { tables: ['support_controls', 'support_conversations', 'support_ip_calls', 'support_messages', 'support_rate_hits', 'support_spend_day', 'support_ticket_day'], indexes: ['idx_support_conversations_created', 'idx_support_messages_conversation'] },
  'website/app/lib/suppression-command.js': { tables: ['rule_suppressions'], indexes: [] },
  'website/app/lib/password-auth-store.js': { tables: ['auth_login_failures', 'auth_tokens', 'customers'], indexes: ['idx_auth_login_failures_key_time', 'idx_auth_tokens_customer_kind', 'idx_auth_tokens_expires'] },
  'website/app/lib/secrets/store-pg.js': { tables: ['admin_step_up_attempts', 'platform_secret_audit', 'platform_secret_history', 'platform_secrets'], indexes: ['idx_admin_step_up_claims', 'idx_admin_step_up_key_time', 'idx_platform_secret_history_name'] },
  'website/app/lib/usage-ledger.js': { tables: ['usage_events'], indexes: ['idx_usage_events_account_time', 'idx_usage_events_scan_id', 'idx_usage_events_source_event'] },
  'lib/rate-limit.js': { tables: ['rate_limit_windows'], indexes: ['idx_rate_limit_windows_expires'] },
  'website/app/lib/admin-lockout.ts': { tables: ['admin_auth_attempts', 'admin_auth_audit'], indexes: ['admin_auth_audit_ts_idx'] },
  'website/app/lib/admin-session-store.ts': { tables: ['admin_sessions'], indexes: ['admin_sessions_subject_idx'] },
  'website/app/api/web/scan/runtime-callback/route.ts': { tables: [], indexes: [] },
  'website/app/lib/scan-queue-store.js': { tables: ['scan_queue', 'scan_slots'], indexes: ['idx_scan_queue_due', 'idx_scan_queue_ready', 'idx_scan_queue_repo_sha'] },
  'website/app/lib/control/migrate-core.js': { tables: ['control_migrations'], indexes: [] },
};

/** Files whose DDL-shaped text is data about SQL (lint rules, marketing copy), not DDL. */
const NOT_DDL = [
  'src/core/pg-privileges.js',
  'src/modules/data-integrity.js',
  'src/modules/sql-migrations.js',
  'website/app/components/howitworks/modules-data.ts',
  'website/app/lib/scan-modules/index.ts',
  'website/app/lib/scan-modules/migrations.ts',
  'website/app/lib/scan-modules/security-data.ts',
  'website/app/lib/scan-modules/types.ts',
];

/** The runner creates its own ledger table (ADR-003: "the only DDL the runner owns"); it is not a store. */
const LEDGER_OWNER = ['website/app/lib/migrate/runner.js'];

const CODE_EXT = /\.(?:js|cjs|mjs|ts|tsx|sql)$/;
const DDL_HEAD = /\b(?:CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX)|ALTER\s+TABLE)\s+(?:IF\s+NOT\s+EXISTS\s+|ONLY\s+)?["A-Za-z_]/i;
const DDL_START = /\b(?:CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX)|ALTER\s+TABLE)\b/gi;
const VALID = /^(?:CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+\w+\s*\(|CREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+\w+\s+ON\s+\w+|ALTER\s+TABLE\s+\w+\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+\w+)/i;

/** Block comments and whole-line `//` comments blanked, line numbers kept. */
function stripComments(text) {
  const blank = (m) => m.replace(/[^\n]/g, ' ');
  return text.replace(/\/\*[\s\S]*?\*\//g, blank).replace(/^[ \t]*\/\/.*$/gm, blank);
}

function walk(dir, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.next' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (CODE_EXT.test(e.name)) out.push(p);
  }
}

/** Repo-relative (posix) files under `roots` that carry DDL-shaped text outside website/migrations/. */
function filesWithDdl(root = ROOT, roots = ['website/app', 'scripts', 'src', 'lib']) {
  const all = [];
  for (const r of roots) if (fs.existsSync(path.join(root, r))) walk(path.join(root, r), all);
  const found = [];
  for (const abs of all) {
    const rel = path.relative(root, abs).split(path.sep).join('/');
    if (NOT_DDL.includes(rel) || LEDGER_OWNER.includes(rel)) continue;
    if (DDL_HEAD.test(stripComments(fs.readFileSync(abs, 'utf8')))) found.push(rel);
  }
  return found.sort();
}

/**
 * Split SQL text on `;` outside parentheses and single quotes; `--` comments dropped.
 * An unterminated single quote throws, naming where it opened: it used to swallow the rest of
 * the input into one statement, so every DDL statement after it vanished without a word
 * (Doctrine 1). Dollar-quoting is not supported here, so `$$` is read as plain text.
 */
function splitSql(text) {
  const src = text.split('\n').map((l) => l.replace(/--.*$/, '')).join('\n');
  const out = [];
  let cur = '';
  let depth = 0;
  let quoted = false;
  let openedAt = -1;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "'") { quoted = !quoted; openedAt = quoted ? i : -1; }
    if (!quoted && ch === '(') depth += 1;
    if (!quoted && ch === ')') depth -= 1;
    if (!quoted && depth === 0 && ch === ';') { out.push(cur); cur = ''; } else cur += ch;
  }
  if (quoted) {
    const before = src.slice(0, openedAt).split('\n');
    throw new Error(`splitSql: unterminated single quote opened at line ${before.length}, column ${before[before.length - 1].length + 1} (offset ${openedAt}); the rest of the input would have been swallowed into one statement`);
  }
  out.push(cur);
  return out.map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

/** The literal (template or quoted) that starts at a DDL keyword, or null in a SQL file. */
function literalAt(text, start) {
  let i = start - 1;
  while (i >= 0 && /\s/.test(text[i])) i -= 1;
  const d = text[i];
  if (!'`\'"'.includes(d)) return null;
  let j = start;
  while (j < text.length && !(text[j] === d && text[j - 1] !== '\\')) j += 1;
  return { body: text.slice(start, j), end: j };
}

/** Every well-formed DDL statement of one file, in source order: { file, line, sql, interpolated }. */
function statementsOf(rel, root = ROOT) {
  const raw = fs.readFileSync(path.join(root, rel), 'utf8');
  if (rel.endsWith('.sql')) {
    return splitSql(raw).filter((s) => VALID.test(s)).map((sql) => ({ file: rel, line: 0, sql, interpolated: false }));
  }
  const text = stripComments(raw);
  const out = [];
  DDL_START.lastIndex = 0;
  let m;
  while ((m = DDL_START.exec(text))) {
    const lit = literalAt(text, m.index);
    if (!lit) continue;
    DDL_START.lastIndex = lit.end;
    const line = text.slice(0, m.index).split('\n').length;
    for (const sql of splitSql(lit.body)) {
      if (VALID.test(sql)) out.push({ file: rel, line, sql, interpolated: sql.includes('${') });
    }
  }
  return out;
}

const tableOf = (s) => (s.match(/^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+(\w+)/i) || [])[1];
const indexOf = (s) => (s.match(/^CREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+(\w+)/i) || [])[1];

const functionOf = (s) => (s.match(/^CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(?:\w+\.)?(\w+)/i) || [])[1];
const triggerOf = (s) => (s.match(/^CREATE\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?TRIGGER\s+(\w+)/i) || [])[1];

/** Table, index, function and trigger names defined by SQL text (statements split like a baseline file). */
function schemaNames(statements) {
  const found = { tables: new Set(), indexes: new Set(), functions: new Set(), triggers: new Set() };
  for (const raw of statements) {
    const s = raw.trim();
    if (tableOf(s)) found.tables.add(tableOf(s));
    if (indexOf(s)) found.indexes.add(indexOf(s));
    if (functionOf(s)) found.functions.add(functionOf(s));
    if (triggerOf(s)) found.triggers.add(triggerOf(s));
  }
  const sorted = (set) => [...set].sort();
  return { tables: sorted(found.tables), indexes: sorted(found.indexes), functions: sorted(found.functions), triggers: sorted(found.triggers) };
}

/** Length of the dollar-quote tag ($$ or $tag$) opening at `i`, or 0. */
function dollarTagAt(src, i) {
  const m = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(src.slice(i, i + 66));
  return m ? m[0].length : 0;
}

/** Index just past the quoted/commented span starting at `i`, or -1 when `i` starts none. */
function skipSpan(src, i) {
  const ch = src[i];
  if (ch === "'" || ch === '"') {
    let j = i + 1;
    while (j < src.length) {
      if (src[j] === ch) { if (src[j + 1] === ch) { j += 2; continue; } return j + 1; }
      j += 1;
    }
    return src.length;
  }
  if (ch === '-' && src[i + 1] === '-') { const e = src.indexOf('\n', i); return e < 0 ? src.length : e; }
  if (ch === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); return e < 0 ? src.length : e + 2; }
  if (ch === '$') {
    const n = dollarTagAt(src, i);
    if (!n) return -1;
    const e = src.indexOf(src.slice(i, i + n), i + n);
    return e < 0 ? src.length : e + n;
  }
  return -1;
}

/**
 * Split a pg_dump / SQL script into statements on `;` that is outside single or double quotes,
 * comments and dollar-quoted bodies ($$...$$, $tag$...$tag$): a function body stays one statement.
 */
function splitDumpStatements(text) {
  const out = [];
  let start = 0;
  let i = 0;
  while (i < text.length) {
    const end = skipSpan(text, i);
    if (end >= 0) { i = end; continue; }
    if (text[i] === ';') { out.push(text.slice(start, i)); start = i + 1; }
    i += 1;
  }
  out.push(text.slice(start));
  return out.map((s) => s.trim()).filter(Boolean);
}

module.exports = { ROOT, DDL_ALLOW_LIST, CONVERTED_STORES, NOT_DDL, LEDGER_OWNER, filesWithDdl, statementsOf, splitSql, stripComments, schemaNames, tableOf, indexOf, functionOf, triggerOf, splitDumpStatements };

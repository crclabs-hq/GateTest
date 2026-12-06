'use strict';

/** PostgreSQL role hardening, FORCE RLS, and transaction-scoped tenant verifier (GT-S.20 / GT-F.124). */

const TENANT_OWNED_TABLES = Object.freeze([
  'scans', 'scan_queue', 'scan_history', 'api_keys',
  'watches', 'usage_events', 'fix_recipes', 'live_scan_consents',
]);

const VIOLATION_IDS = Object.freeze({
  APP_ROLE_BYPASSRLS: 'db-rls:app-role-bypassrls',
  APP_ROLE_SUPERUSER: 'db-rls:app-role-superuser',
  APP_ROLE_SCHEMA_CREATE: 'db-rls:app-role-schema-create',
  TABLE_MISSING_FORCE_RLS: 'db-rls:table-missing-force-rls',
  SESSION_SCOPED_TENANT_SET: 'db-rls:session-scoped-tenant-set',
});

const PG_IDENT_RE = /^[a-z_][a-z0-9_]*$/;
const violation = (id, target, message) => ({ id, severity: 'high', target, message });
const notChecked = (reason, extra = {}) => ({ status: 'not_checked', reason, violations: [], ...extra });
const isTenantSetting = (name) => { const n = String(name || '').trim().toLowerCase(); return n === 'app.tenant_id' || n.endsWith('.tenant_id'); };

function normalizeTableName(raw, schema) {
  const cleaned = String(raw || '').trim().replace(/^"|"$/g, '').toLowerCase();
  return cleaned.startsWith(`${schema}.`) ? cleaned.slice(schema.length + 1) : cleaned;
}

function countActivePolicies(row) {
  if (Array.isArray(row.policies)) {
    return row.policies.filter((p) => (typeof p === 'string' ? p.trim().length > 0 : Boolean(p && typeof p === 'object' && p.enabled !== false && p.active !== false))).length;
  }
  if (Array.isArray(row.activePolicies)) return row.activePolicies.filter(Boolean).length;
  for (const k of ['policyCount', 'activePolicyCount', 'activePolicies']) {
    if (typeof row[k] === 'number' && Number.isFinite(row[k])) return row[k];
  }
  return 0;
}

function readPrivilegeEntry(entry) {
  if (!entry || typeof entry !== 'object') return { known: false, hasCreate: false };
  for (const k of ['hasCreate', 'has_create', 'create', 'canCreate', 'publicCreate']) {
    if (typeof entry[k] === 'boolean') return { known: true, hasCreate: entry[k] };
  }
  if (Array.isArray(entry.privileges)) {
    return { known: true, hasCreate: entry.privileges.some((p) => String(p).trim().toUpperCase() === 'CREATE') };
  }
  const priv = entry.privilege || entry.privilege_type;
  if (typeof priv === 'string' && priv.trim()) {
    return { known: true, hasCreate: priv.trim().toUpperCase() === 'CREATE' && entry.granted !== false && entry.hasPrivilege !== false };
  }
  return { known: false, hasCreate: false };
}

function evaluateSchemaCreate(schemaPrivileges, schema) {
  if (!schemaPrivileges || typeof schemaPrivileges !== 'object') return { known: false, hasCreate: false };
  if (Array.isArray(schemaPrivileges)) {
    const rows = schemaPrivileges.filter((r) => r && typeof r === 'object' && String(r.schema || r.schema_name || r.nspname || '').toLowerCase() === schema);
    const evaluated = rows.map(readPrivilegeEntry).filter((x) => x.known);
    return evaluated.length ? { known: true, hasCreate: evaluated.some((x) => x.hasCreate) } : { known: false, hasCreate: false };
  }
  if (schemaPrivileges[schema] && typeof schemaPrivileges[schema] === 'object') return readPrivilegeEntry(schemaPrivileges[schema]);
  const explicit = schemaPrivileges.schema || schemaPrivileges.schema_name || schemaPrivileges.nspname;
  if (explicit && String(explicit).toLowerCase() !== schema) return { known: false, hasCreate: false };
  return readPrivilegeEntry(schemaPrivileges);
}

function checkTableRlsRows(targetTables, tableRlsRows, schema) {
  const byName = new Map();
  for (const row of tableRlsRows) {
    if (!row || typeof row !== 'object') continue;
    const name = normalizeTableName(row.tablename || row.relname || row.table || row.name, schema);
    if (name) byName.set(name, row);
  }
  const violations = [];
  const unreadable = [];
  for (const table of targetTables) {
    const row = byName.get(table);
    const target = `${schema}.${table}`;
    if (!row) { violations.push(violation(VIOLATION_IDS.TABLE_MISSING_FORCE_RLS, target, `Tenant table "${target}" is missing from RLS posture metadata.`)); continue; }
    if (typeof row.relrowsecurity !== 'boolean' || typeof row.relforcerowsecurity !== 'boolean') { unreadable.push(`tableRlsRows.${table}`); continue; }
    const policies = countActivePolicies(row);
    if (!row.relrowsecurity || !row.relforcerowsecurity || policies < 1) {
      const reasons = [!row.relrowsecurity && 'relrowsecurity=false', !row.relforcerowsecurity && 'relforcerowsecurity=false', policies < 1 && 'no active tenant policy'].filter(Boolean);
      violations.push(violation(VIOLATION_IDS.TABLE_MISSING_FORCE_RLS, target, `Tenant table "${target}" fails FORCE RLS posture (${reasons.join(', ')}).`));
    }
  }
  return { violations, unreadable };
}

function verifyDatabaseRolePosture(input) {
  if (!input || typeof input !== 'object') {
    return notChecked('Database posture metadata was not provided.', { missingMetadata: ['input'], checkedTables: 0 });
  }
  const { roleInfo, schemaPrivileges, tableRlsRows, tables = TENANT_OWNED_TABLES, schemaName = 'public' } = input;
  const schema = String(schemaName || 'public').toLowerCase();
  const missing = [];
  if (!roleInfo || typeof roleInfo !== 'object' || typeof roleInfo.rolbypassrls !== 'boolean' || typeof roleInfo.rolsuper !== 'boolean') missing.push('roleInfo');
  const schemaCheck = evaluateSchemaCreate(schemaPrivileges, schema);
  if (!schemaCheck.known) missing.push('schemaPrivileges');
  if (!Array.isArray(tableRlsRows) || tableRlsRows.length === 0) missing.push('tableRlsRows');
  if (!Array.isArray(tables) || tables.length === 0) missing.push('tables');
  if (missing.length) return notChecked(`Missing or unreadable metadata: ${missing.join(', ')}`, { missingMetadata: missing, checkedTables: 0 });
  const tableAudit = checkTableRlsRows(tables, tableRlsRows, schema);
  if (tableAudit.unreadable.length) return notChecked(`Unreadable table RLS flags: ${tableAudit.unreadable.join(', ')}`, { missingMetadata: tableAudit.unreadable, checkedTables: 0 });
  const roleName = String(roleInfo.rolname || roleInfo.name || 'app_role');
  const violations = [];
  if (roleInfo.rolbypassrls) violations.push(violation(VIOLATION_IDS.APP_ROLE_BYPASSRLS, roleName, `App role "${roleName}" has BYPASSRLS enabled.`));
  if (roleInfo.rolsuper) violations.push(violation(VIOLATION_IDS.APP_ROLE_SUPERUSER, roleName, `App role "${roleName}" has SUPERUSER enabled.`));
  if (schemaCheck.hasCreate) violations.push(violation(VIOLATION_IDS.APP_ROLE_SCHEMA_CREATE, `${roleName}@${schema}`, `App role "${roleName}" holds CREATE on schema "${schema}"; migrations must run under a dedicated role.`));
  violations.push(...tableAudit.violations);
  return { status: violations.length ? 'blocked' : 'passed', roleName, checkedTables: tables.length, violations };
}

function readQuoted(sql, start, quote) {
  let i = start + 1;
  let out = '';
  while (i < sql.length) {
    if (sql[i] === quote) {
      if (sql[i + 1] === quote) { out += quote; i += 2; continue; }
      return { value: out, next: i + 1 };
    }
    out += sql[i++];
  }
  return { value: out, next: i };
}

function tokenizeSql(sql) {
  const tokens = [];
  for (let i = 0; i < sql.length;) {
    const ch = sql[i];
    if (/\s/.test(ch)) { i += 1; continue; }
    if (ch === '-' && sql[i + 1] === '-') { const nl = sql.indexOf('\n', i + 2); i = nl === -1 ? sql.length : nl + 1; continue; }
    if (ch === '/' && sql[i + 1] === '*') { const end = sql.indexOf('*/', i + 2); i = end === -1 ? sql.length : end + 2; continue; }
    if (ch === "'" || ch === '"') { const q = readQuoted(sql, i, ch); tokens.push({ type: ch === "'" ? 'string' : 'ident', value: q.value }); i = q.next; continue; }
    if ('(),;=.'.includes(ch)) { tokens.push({ type: 'punct', value: ch }); i += 1; continue; }
    let j = i;
    while (j < sql.length && !/[\s(),;=.'"/-]/.test(sql[j])) j += 1;
    tokens.push({ type: j === i ? 'punct' : 'word', value: j === i ? ch : sql.slice(i, j) });
    i = j === i ? i + 1 : j;
  }
  return tokens;
}

function parseCallArgs(tokens, openIdx) {
  const args = [[]];
  let depth = 1;
  for (let i = openIdx + 1; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type === 'punct' && t.value === '(') depth += 1;
    else if (t.type === 'punct' && t.value === ')') { if (--depth === 0) return args; }
    else if (t.type === 'punct' && t.value === ',' && depth === 1) { args.push([]); continue; }
    args[args.length - 1].push(t);
  }
  return args;
}

function isExplicitTrue(argTokens) {
  if (!argTokens || !argTokens.length) return false;
  const first = argTokens[0];
  const val = first.value.trim().toLowerCase();
  const truthy = (first.type === 'word' && (val === 'true' || val === 'true::bool' || val === 'true::boolean'))
    || (first.type === 'string' && (val === 'true' || val === 't'));
  return truthy && (argTokens.length === 1 || (argTokens.length === 2 && /^::bool(?:ean)?$/i.test(argTokens[1].value)));
}

function readSettingName(tokens, idx) {
  const cur = tokens[idx];
  if (!cur || (cur.type !== 'word' && cur.type !== 'ident')) return null;
  if (tokens[idx + 1]?.type === 'punct' && tokens[idx + 1].value === '.' && (tokens[idx + 2]?.type === 'word' || tokens[idx + 2]?.type === 'ident')) {
    return { name: `${cur.value}.${tokens[idx + 2].value}`, after: idx + 3 };
  }
  return { name: cur.value, after: idx + 1 };
}

function inspectTokensForTenantScoping(tokens, target) {
  const violations = [];
  let scoped = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    const lower = t.value.toLowerCase();
    const prev = i > 0 ? tokens[i - 1] : null;
    const atStmtStart = !prev || prev.value === ';' || ['begin', 'then', 'do'].includes(prev.value.toLowerCase());
    if (t.type === 'word' && lower === 'set' && atStmtStart) {
      let cursor = i + 1;
      let scope = 'implicit';
      const nextLower = tokens[cursor]?.type === 'word' ? tokens[cursor].value.toLowerCase() : '';
      if (nextLower === 'local' || nextLower === 'session') { scope = nextLower; cursor += 1; }
      const setting = readSettingName(tokens, cursor);
      const assign = setting && tokens[setting.after];
      const isAssign = assign && ((assign.type === 'punct' && assign.value === '=') || (assign.type === 'word' && assign.value.toLowerCase() === 'to'));
      if (setting && isAssign && isTenantSetting(setting.name)) {
        if (scope === 'local') scoped += 1;
        else violations.push(violation(VIOLATION_IDS.SESSION_SCOPED_TENANT_SET, target, `Tenant setting "${setting.name}" must use SET LOCAL, not ${scope === 'session' ? 'SET SESSION' : 'unscoped SET'}.`));
      }
    }
    if ((t.type === 'word' || t.type === 'ident') && lower === 'set_config' && tokens[i + 1]?.value === '(') {
      const args = parseCallArgs(tokens, i + 1);
      const keyTok = args[0]?.length === 1 && args[0][0].type === 'string' ? args[0][0] : null;
      if (keyTok && isTenantSetting(keyTok.value)) {
        if (isExplicitTrue(args[2])) scoped += 1;
        else violations.push(violation(VIOLATION_IDS.SESSION_SCOPED_TENANT_SET, target, `set_config('${keyTok.value}', ..., is_local) must pass is_local=true.`));
      }
    }
  }
  return { violations, scoped };
}

function verifyTransactionTenantScoping(sqlStatements) {
  const list = typeof sqlStatements === 'string' ? [sqlStatements] : sqlStatements;
  if (!Array.isArray(list) || !list.length) {
    return notChecked('No SQL statements were provided for tenant scoping verification.', { checkedStatements: 0, scopedStatements: 0 });
  }
  const violations = [];
  let checkedStatements = 0;
  let scopedStatements = 0;
  for (let idx = 0; idx < list.length; idx += 1) {
    const item = list[idx];
    const sql = typeof item === 'string' ? item : (item && typeof item.sql === 'string' ? item.sql : null);
    if (sql === null || !sql.trim()) return notChecked(`Invalid or empty SQL statement at index ${idx}.`, { checkedStatements: 0, scopedStatements: 0 });
    const target = typeof item === 'object' && item.file ? `${item.file}${item.line ? `:${item.line}` : ''}` : `statement[${idx}]`;
    const result = inspectTokensForTenantScoping(tokenizeSql(sql), target);
    checkedStatements += 1;
    scopedStatements += result.scoped;
    violations.push(...result.violations);
  }
  return { status: violations.length ? 'blocked' : 'passed', checkedStatements, scopedStatements, violations };
}

function generateForceRlsSql(tables = TENANT_OWNED_TABLES, options = {}) {
  const schema = options && options.schema ? String(options.schema) : 'public';
  if (!PG_IDENT_RE.test(schema)) throw new TypeError(`Invalid PostgreSQL schema identifier: "${schema}"`);
  if (!Array.isArray(tables) || !tables.length) throw new TypeError('tables must be a non-empty array of PostgreSQL table names');
  const seen = new Set();
  const lines = ['-- GateTest GT-S.20 / GT-F.124: idempotent FORCE ROW LEVEL SECURITY'];
  for (const rawTable of tables) {
    if (typeof rawTable !== 'string' || !PG_IDENT_RE.test(rawTable)) throw new TypeError(`Invalid PostgreSQL table identifier: "${String(rawTable)}"`);
    if (seen.has(rawTable)) continue;
    seen.add(rawTable);
    lines.push(`ALTER TABLE ${schema}.${rawTable} ENABLE ROW LEVEL SECURITY;`, `ALTER TABLE ${schema}.${rawTable} FORCE ROW LEVEL SECURITY;`);
  }
  return `${lines.join('\n')}\n`;
}

module.exports = {
  TENANT_OWNED_TABLES,
  VIOLATION_IDS,
  verifyDatabaseRolePosture,
  verifyTransactionTenantScoping,
  generateForceRlsSql,
};

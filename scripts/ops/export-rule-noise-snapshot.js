#!/usr/bin/env node
'use strict';
/**
 * Production rule-noise snapshot exporter (GT-S.0 / Move 08).
 * Reads per-scan rule-noise rows from PostgreSQL `scan_findings`, enforces
 * opaque non-PII org attribution, and writes a canonical JSON array directly
 * consumable by `node scripts/generate-rule-demotions.js --snapshot <out>`.
 *
 * Exit codes: 0 = ok|empty, 2 = invalid CLI arguments, 3 = not_checked (never writes --out).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createSql, closePools } = require('../../website/app/lib/db-driver');
const { PUBLIC_FIGURE_SOURCES } = require('../../website/app/lib/scan-telemetry-sanitize');
const { classRuleCounts, classListAvailable, CLASS_LIST_NOT_CHECKED } = require('../../src/core/rule-identity');
const { redactForLog } = require('../../src/core/redact');

const [DEFAULT_DAYS, MIN_DAYS, MAX_DAYS] = [90, 1, 365];
const [DEFAULT_LIMIT, MIN_LIMIT, MAX_LIMIT, MAX_RULE_COUNT] = [20000, 1, 50000, 1_000_000_000];
const EXIT = Object.freeze({ OK: 0, INVALID_ARGS: 2, NOT_CHECKED: 3 });
const ORG_COLUMNS = Object.freeze(['org_hash', 'org_key', 'org', 'owner_hash', 'account_key']);
const SCAN_FINDINGS_QUERIES = Object.freeze({
  org_hash: "SELECT id, ts, org_hash AS org, rules FROM scan_findings WHERE CASE WHEN jsonb_typeof(rules) = 'array' THEN jsonb_array_length(rules) > 0 ELSE false END AND ts > NOW() - ($1::int * INTERVAL '1 day') AND source = ANY($2::text[]) ORDER BY ts DESC, id DESC LIMIT $3::int",
  org_key: "SELECT id, ts, org_key AS org, rules FROM scan_findings WHERE CASE WHEN jsonb_typeof(rules) = 'array' THEN jsonb_array_length(rules) > 0 ELSE false END AND ts > NOW() - ($1::int * INTERVAL '1 day') AND source = ANY($2::text[]) ORDER BY ts DESC, id DESC LIMIT $3::int",
  org: "SELECT id, ts, org AS org, rules FROM scan_findings WHERE CASE WHEN jsonb_typeof(rules) = 'array' THEN jsonb_array_length(rules) > 0 ELSE false END AND ts > NOW() - ($1::int * INTERVAL '1 day') AND source = ANY($2::text[]) ORDER BY ts DESC, id DESC LIMIT $3::int",
  owner_hash: "SELECT id, ts, owner_hash AS org, rules FROM scan_findings WHERE CASE WHEN jsonb_typeof(rules) = 'array' THEN jsonb_array_length(rules) > 0 ELSE false END AND ts > NOW() - ($1::int * INTERVAL '1 day') AND source = ANY($2::text[]) ORDER BY ts DESC, id DESC LIMIT $3::int",
  account_key: "SELECT id, ts, account_key AS org, rules FROM scan_findings WHERE CASE WHEN jsonb_typeof(rules) = 'array' THEN jsonb_array_length(rules) > 0 ELSE false END AND ts > NOW() - ($1::int * INTERVAL '1 day') AND source = ANY($2::text[]) ORDER BY ts DESC, id DESC LIMIT $3::int",
});
const SCAN_FINDINGS_NULL_ORG_QUERY = "SELECT id, ts, NULL::text AS org, rules FROM scan_findings WHERE CASE WHEN jsonb_typeof(rules) = 'array' THEN jsonb_array_length(rules) > 0 ELSE false END AND ts > NOW() - ($1::int * INTERVAL '1 day') AND source = ANY($2::text[]) ORDER BY ts DESC, id DESC LIMIT $3::int";
const OPAQUE_ORG_RE = /^(?:org_[0-9a-f]{16,64}|em:[0-9a-f]{16,64}|sha256:[0-9a-f]{32,64}|[0-9a-f]{32,64})$/i;
const USAGE = 'usage: DATABASE_URL=... node scripts/ops/export-rule-noise-snapshot.js [--days 1..365] [--limit 1..50000] [--out <file>] [--apply | --dry-run] [--json]\n';

function parseIntRange(raw, flag, min, max) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) throw new Error(`${flag} must be an integer between ${min} and ${max}`);
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`${flag} must be between ${min} and ${max}`);
  return n;
}

function validateOutPath(raw) {
  if (typeof raw !== 'string') throw new Error('--out requires a non-empty file path');
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0') || /[\\/]$/.test(trimmed)) throw new Error('--out must be a valid file path');
  return path.resolve(trimmed);
}

function parseArgs(argv = []) {
  const opts = { days: DEFAULT_DAYS, limit: DEFAULT_LIMIT, out: null, dryRun: false, apply: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const take = (flag) => {
      if (a.startsWith(`${flag}=`)) return a.slice(flag.length + 1);
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('-')) throw new Error(`${flag} requires a value`);
      i += 1;
      return v;
    };
    if (a === '--days' || a.startsWith('--days=')) opts.days = parseIntRange(take('--days'), '--days', MIN_DAYS, MAX_DAYS);
    else if (a === '--limit' || a.startsWith('--limit=')) opts.limit = parseIntRange(take('--limit'), '--limit', MIN_LIMIT, MAX_LIMIT);
    else if (a === '--out' || a.startsWith('--out=')) opts.out = validateOutPath(take('--out'));
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--apply') opts.apply = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (opts.apply && opts.dryRun) throw new Error('cannot combine --apply and --dry-run');
  if (opts.apply && !opts.out) throw new Error('--apply requires --out <path>');
  if (!opts.out) opts.dryRun = true;
  return opts;
}

function toOpaqueOrgKey(rawOrg) {
  if (typeof rawOrg !== 'string') return null;
  const normalized = rawOrg.trim().toLowerCase();
  if (!normalized) return null;
  if (OPAQUE_ORG_RE.test(normalized)) return normalized;
  return `org_${crypto.createHash('sha256').update(normalized).digest('hex')}`;
}

const isBoundedInt = (v) => Number.isSafeInteger(v) && v >= 0 && v <= MAX_RULE_COUNT;
const isValidCount = (v) => v === undefined || isBoundedInt(v);

function parseRuleArray(rawRules) {
  let list = rawRules;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch { return null; } // error-ok: malformed JSON treated as invalid row
  }
  if (!Array.isArray(list)) return null;
  const cleaned = [];
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.id !== 'string' || !item.id.trim()) continue;
    if (!isValidCount(item.fired) || !isValidCount(item.silenced) || !isValidCount(item.fixed) || !isValidCount(item.dismissed)) continue;
    cleaned.push({ id: item.id.trim(), fired: item.fired ?? 0, silenced: item.silenced ?? 0, fixed: item.fixed ?? 0, dismissed: item.dismissed ?? 0 });
  }
  return classRuleCounts(cleaned).filter((r) => isBoundedInt(r.fired) && isBoundedInt(r.silenced)
    && isValidCount(r.fixed) && isValidCount(r.dismissed)
    && (r.fired + r.silenced + (r.fixed || 0) + (r.dismissed || 0)) > 0);
}

function normalizeNoiseRow(rawRow) {
  if (!rawRow || typeof rawRow !== 'object' || Array.isArray(rawRow)) return { ok: false, reason: 'invalid_row' };
  const tsVal = rawRow.ts instanceof Date ? rawRow.ts.getTime() : Date.parse(String(rawRow.ts ?? ''));
  if (!Number.isFinite(tsVal)) return { ok: false, reason: 'invalid_timestamp' };
  const org = toOpaqueOrgKey(rawRow.org ?? rawRow.org_hash ?? rawRow.org_key ?? rawRow.owner_hash ?? rawRow.account_key);
  if (!org) return { ok: false, reason: 'unattributed' };
  const rules = parseRuleArray(rawRow.rules);
  if (!rules || rules.length === 0) return { ok: false, reason: 'empty_rules' };
  return { ok: true, row: { ts: new Date(tsVal).toISOString(), org, rules }, sortId: rawRow.id != null ? String(rawRow.id) : '' };
}

function compareNormalized(a, b) {
  if (a.row.ts !== b.row.ts) return a.row.ts < b.row.ts ? -1 : 1;
  if (a.sortId !== b.sortId) {
    if (/^\d+$/.test(a.sortId) && /^\d+$/.test(b.sortId)) return BigInt(a.sortId) < BigInt(b.sortId) ? -1 : 1;
    return a.sortId < b.sortId ? -1 : 1;
  }
  if (a.row.org !== b.row.org) return a.row.org < b.row.org ? -1 : 1;
  const ra = (a.row.rules[0] && a.row.rules[0].id) || '';
  const rb = (b.row.rules[0] && b.row.rules[0].id) || '';
  return ra < rb ? -1 : (ra > rb ? 1 : 0);
}

function writeSnapshotAtomically(outPath, rows) {
  const resolved = path.resolve(outPath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(resolved)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(rows, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, resolved);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* error-ok: best-effort cleanup of temp file */ }
    throw err;
  }
}

function notCheckedResult(reason, { windowDays, limit, out }) {
  return {
    status: 'not_checked', exitCode: EXIT.NOT_CHECKED,
    reason: redactForLog(reason, 300).trim() || 'rule-noise export unavailable',
    windowDays, limit, orgColumn: null, rawRows: 0, exportedRows: 0,
    unattributedRows: 0, droppedRows: 0, distinctOrgs: 0, out: out || null, wroteFile: false,
  };
}

async function exportRuleNoiseSnapshot(opts = {}, deps = {}) {
  const windowDays = Number.isInteger(opts.days) ? Math.max(MIN_DAYS, Math.min(MAX_DAYS, opts.days)) : DEFAULT_DAYS;
  const limit = Number.isInteger(opts.limit) ? Math.max(MIN_LIMIT, Math.min(MAX_LIMIT, opts.limit)) : DEFAULT_LIMIT;
  const out = opts.out ? path.resolve(opts.out) : null;
  const dryRun = Boolean(opts.dryRun || !out);
  const env = opts.env || process.env;
  const meta = { windowDays, limit, out };
  if (!classListAvailable()) return notCheckedResult(CLASS_LIST_NOT_CHECKED, meta);
  const dbUrl = env && typeof env.DATABASE_URL === 'string' ? env.DATABASE_URL.trim() : '';
  if (!deps.sql && !dbUrl) return notCheckedResult('DATABASE_URL is not set', meta);

  const makeSql = deps.createSql || createSql;
  const close = deps.closePools || (deps.sql || deps.createSql ? async () => {} : closePools);
  try {
    const sql = deps.sql || makeSql(dbUrl, {}, env);
    const cols = await sql.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'scan_findings'", [],
    );
    const colSet = new Set((cols || []).map((c) => String(c.column_name || '').toLowerCase()));
    if (!colSet.has('ts') || !colSet.has('rules')) {
      return notCheckedResult('scan_findings table or required columns (ts, rules) missing', meta);
    }
    const orgCol = ORG_COLUMNS.find((c) => colSet.has(c)) || null;
    const queryText = (orgCol && Object.prototype.hasOwnProperty.call(SCAN_FINDINGS_QUERIES, orgCol))
      ? SCAN_FINDINGS_QUERIES[orgCol]
      : SCAN_FINDINGS_NULL_ORG_QUERY;
    const rawRows = await sql.query(queryText, [windowDays, [...PUBLIC_FIGURE_SOURCES], limit]);
    const accepted = [];
    let unattributedRows = 0;
    let droppedRows = 0;
    for (const raw of rawRows || []) {
      const norm = normalizeNoiseRow(raw);
      if (norm.ok) accepted.push(norm);
      else if (norm.reason === 'unattributed') unattributedRows += 1;
      else droppedRows += 1;
    }
    accepted.sort(compareNormalized);
    const rows = accepted.map((e) => e.row);
    const distinctOrgs = new Set(rows.map((r) => r.org)).size;
    let wroteFile = false;
    if (!dryRun && out) { writeSnapshotAtomically(out, rows); wroteFile = true; }
    return {
      status: rows.length > 0 ? 'ok' : 'empty', exitCode: EXIT.OK, windowDays, limit,
      orgColumn: orgCol, rawRows: (rawRows || []).length, exportedRows: rows.length,
      unattributedRows, droppedRows, distinctOrgs, out, wroteFile, rows,
    };
  } catch (err) {
    return notCheckedResult(err && err.message ? err.message : String(err), meta);
  } finally {
    try { await close(); } catch { /* error-ok: best-effort pool teardown */ }
  }
}

async function runCli(argv = process.argv.slice(2), env = process.env, deps = {}) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) {
    const reason = redactForLog(err && err.message ? err.message : String(err), 300);
    return { exitCode: EXIT.INVALID_ARGS, report: { status: 'invalid_args', reason }, stdout: '', stderr: `export-rule-noise-snapshot: ${reason}\n` };
  }
  if (opts.help) return { exitCode: EXIT.OK, report: { status: 'help' }, stdout: USAGE, stderr: '' };
  const res = await exportRuleNoiseSnapshot({ days: opts.days, limit: opts.limit, out: opts.out, dryRun: opts.dryRun, env }, deps);
  const { rows, ...summary } = res;
  const stderr = res.status === 'not_checked'
    ? `export-rule-noise-snapshot: NOT CHECKED: ${res.reason}\n`
    : (res.status === 'empty' ? `export-rule-noise-snapshot: status=empty (0 attributed rows; unattributed=${res.unattributedRows}, dropped=${res.droppedRows})\n` : '');
  if (opts.json) {
    const body = opts.dryRun && Array.isArray(rows) ? { ...summary, rows } : summary;
    return { exitCode: res.exitCode, report: res, stdout: `${JSON.stringify(body, null, 2)}\n`, stderr };
  }
  if (res.status === 'not_checked') return { exitCode: res.exitCode, report: res, stdout: '', stderr };
  const stdout = opts.dryRun
    ? `${JSON.stringify(rows, null, 2)}\n`
    : `export-rule-noise-snapshot: status=${res.status} exported=${res.exportedRows} orgs=${res.distinctOrgs} unattributed=${res.unattributedRows} out=${res.out}\n`;
  return { exitCode: res.exitCode, report: res, stdout, stderr };
}

if (require.main === module) {
  runCli().then((r) => {
    if (r.stdout) process.stdout.write(r.stdout);
    if (r.stderr) process.stderr.write(r.stderr);
    process.exit(r.exitCode);
  }).catch((err) => {
    process.stderr.write(`export-rule-noise-snapshot: NOT CHECKED: ${redactForLog(err, 300)}\n`);
    process.exit(EXIT.NOT_CHECKED);
  });
}

module.exports = {
  DEFAULT_DAYS, MIN_DAYS, MAX_DAYS, DEFAULT_LIMIT, MIN_LIMIT, MAX_LIMIT, MAX_RULE_COUNT, EXIT, ORG_COLUMNS,
  SCAN_FINDINGS_QUERIES, SCAN_FINDINGS_NULL_ORG_QUERY,
  toOpaqueOrgKey, normalizeNoiseRow, parseArgs, exportRuleNoiseSnapshot, runCli,
};

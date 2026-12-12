'use strict';

/**
 * One-click account data export (GT-C.12): every scan and finding the signed-in
 * account holds, as JSON (the full record), SARIF 2.1.0 (the findings, through the
 * canonical src/core/sarif-builder.js), PDF (a readable summary).
 *
 * Tenant scoping: every query runs inside withTenantTransaction (RLS tenant =
 * the verified e-mail) AND filters on LOWER(customer_email) = $email, so a second
 * tenant's rows are excluded twice over. All SQL is parameterised. Secrets are
 * never selected: subscription rows export status and ids only, never an API key
 * or key hash, and no Slack webhook URL.
 *
 * PDF: a real PDF 1.4 document from the same data (src/core/export-pdf.js), a
 * human-readable summary of the account's scans and findings. The JSON export is the
 * complete record; the PDF says so when it truncates its findings list.
 *
 * The tenant helper (website/app/lib/tenant-rls.js) is injected by the caller so this
 * module ships in the npm package without the website tree.
 */

const { buildSarifReport } = require('./sarif-builder.js');
const { renderTextPdf } = require('./export-pdf.js');
const { isCheckedStoredScan } = require('./scan-evidence-payloads.js');

const FORMATS = ['json', 'sarif', 'pdf'];
const EXPORT_SCHEMA = 'gatetest.account-export/1';
const PDF_MAX_FINDINGS = 1000;

const LEVELS = { error: 'error', blocking: 'error', warning: 'warning', warn: 'warning', info: 'note', note: 'note' };
const levelOf = (s) => LEVELS[String(s || '').toLowerCase()] || 'warning';
const text = (v, max = 2000) => (typeof v === 'string' ? v.slice(0, max) : v == null ? '' : String(v).slice(0, max));

/** Normalise one stored scan row's `results` into a flat finding list. Pure. */
function findingsOfScan(scan) {
  let results = scan && scan.results;
  if (typeof results === 'string') {
    try { results = JSON.parse(results); } catch { results = null; } // error-ok — an unparseable blob is exported raw, with no derived findings
  }
  if (!results || typeof results !== 'object') return [];
  const out = [];
  const push = (module, f) => out.push({
    scanId: scan.id,
    repoUrl: scan.repo_url,
    module: text(module, 200) || 'unknown',
    ruleId: text(f.ruleId || f.rule || f.name || module, 200) || 'unknown',
    severity: levelOf(f.severity),
    message: text(f.message || (f.details && f.details.message) || f.name),
    file: text((f.details && f.details.file) || f.file || '', 1000) || null,
    line: Number.isInteger((f.details && f.details.line) || f.line) ? ((f.details && f.details.line) || f.line) : null,
  });
  if (Array.isArray(results.findings)) for (const f of results.findings) if (f && typeof f === 'object') push(f.module, f);
  const mods = Array.isArray(results.modules) ? results.modules : Array.isArray(results.results) ? results.results : [];
  for (const m of mods) {
    if (!m || typeof m !== 'object') continue;
    const name = m.name || m.module;
    if (Array.isArray(m.checks)) {
      for (const c of m.checks) if (c && c.passed === false) push(name, c);
    } else if (Array.isArray(m.details)) {
      for (const d of m.details) push(name, { message: d, severity: m.status === 'failed' ? 'error' : 'warning' });
    }
  }
  return out;
}

/**
 * Everything the account holds, tenant-scoped. `sql` is the tagged-template client.
 * @returns {Promise<{customer:object|null, scans:object[], subscriptions:object[]}>}
 */
async function gatherAccountData(sql, email, withTenantTransaction) {
  if (typeof withTenantTransaction !== 'function') throw new Error('a tenant transaction helper is required');
  if (typeof email !== 'string' || !email.trim()) throw new Error('a verified account e-mail is required');
  const e = email.trim().toLowerCase();
  const [scans, customers, continuous, mcp] = await withTenantTransaction(sql, e, (tx) => [
    tx`SELECT id, session_id, repo_url, tier, status, score, results, summary, modules_run,
              duration_ms, tier_price_usd, created_at, started_at, completed_at
       FROM scans WHERE LOWER(customer_email) = ${e} ORDER BY created_at DESC, id`,
    tx`SELECT email, github_login, total_scans, total_spent_usd, release_emails_opt_in, created_at
       FROM customers WHERE LOWER(email) = ${e} LIMIT 1`,
    tx`SELECT stripe_subscription_id, repo_url, status, current_period_end, created_at
       FROM continuous_subscriptions WHERE LOWER(customer_email) = ${e} ORDER BY created_at DESC`,
    tx`SELECT stripe_subscription_id, status, created_at
       FROM mcp_subscriptions WHERE LOWER(customer_email) = ${e} ORDER BY created_at DESC`,
  ]);
  const subscriptions = [
    ...(continuous || []).map((r) => ({ product: 'continuous', ...r })),
    ...(mcp || []).map((r) => ({ product: 'mcp', ...r })),
  ];
  return { customer: (customers && customers[0]) || null, scans: scans || [], subscriptions };
}

/** The JSON export document: full stored scan records plus the normalised findings. */
function renderJson(data, now = new Date()) {
  const findings = data.scans.flatMap(findingsOfScan);
  return {
    schema: EXPORT_SCHEMA,
    exportedAt: now.toISOString(),
    account: data.customer,
    counts: { scans: data.scans.length, findings: findings.length, subscriptions: data.subscriptions.length },
    scans: data.scans,
    findings,
    subscriptions: data.subscriptions,
  };
}

/** A SARIF-valid relative artifact URI: no scheme, backslash, leading slash or dot-dot segment. */
function safeUri(file, repoUrl) {
  for (const raw of [file, repoUrl]) {
    const segs = String(raw || '').replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/*/, '').replace(/\\/g, '/')
      .split('/').filter((x) => x && x !== '.' && x !== '..').map((x) => x.replace(/[\x00-\x1f\x7f]/g, ''));
    if (segs.length && segs.every(Boolean)) return segs.join('/');
  }
  return 'repository';
}

/** SARIF 2.1.0 via the canonical builder: one run, every finding the account holds. */
function renderSarif(data, opts = {}) {
  const items = data.scans.flatMap(findingsOfScan);
  return buildSarifReport({
    toolName: 'GateTest',
    toolVersion: opts.toolVersion,
    items,
    mapItem: (f) => {
      const m = {
        ruleId: `${f.module}/${f.ruleId}`,
        ruleText: f.ruleId,
        level: f.severity === 'error' ? 'error' : f.severity === 'note' ? 'note' : 'warning',
        message: f.message || f.ruleId,
        uri: safeUri(f.file, f.repoUrl),
        properties: { scanId: f.scanId, repoUrl: f.repoUrl, module: f.module },
      };
      m.line = f.line !== null && f.line >= 1 ? f.line : 1; // the schema requires a region; 1 = file-level when no line is known
      return m;
    },
    runProperties: { exportedAt: (opts.now || new Date()).toISOString(), scans: data.scans.length },
  });
}

/** A real PDF 1.4 summary of the account's data (Buffer). */
function renderPdf(data, now = new Date()) {
  const doc = renderJson(data, now);
  const lines = [
    'GateTest account data export', `Exported ${doc.exportedAt}`,
    `Account: ${doc.account ? doc.account.email : 'no customer record'}`,
    `Scans: ${doc.counts.scans}   Findings: ${doc.counts.findings}   Subscriptions: ${doc.counts.subscriptions}`, '',
    'Scans',
    ...data.scans.map((s) => `  ${s.id}  ${s.repo_url || ''}  tier ${s.tier || '-'}  ${s.status || '-'}  score ${s.score == null ? '-' : s.score}`),
    '', 'Findings',
  ];
  for (const f of doc.findings.slice(0, PDF_MAX_FINDINGS)) {
    lines.push(`  [${f.severity}] ${f.module}/${f.ruleId}  ${f.file || f.repoUrl || ''}${f.line === null ? '' : `:${f.line}`}`, `      ${f.message}`);
  }
  if (doc.findings.length > PDF_MAX_FINDINGS) {
    lines.push('', `${doc.findings.length - PDF_MAX_FINDINGS} more findings not listed here; the JSON export holds the full record.`);
  }
  return renderTextPdf(lines);
}

/**
 * The route's whole decision, pure of Next so tests drive it: who may export, which
 * format, what status. `account` is the verified-session state ({state:'signed_out'|
 * 'unverified'|'verified', email}). Returns {status, body, contentType?, filename?};
 * body is an object (JSON-serialised by the caller) or, for pdf, a Buffer. Database errors propagate.
 */
async function planExport(account, format, sql, deps = {}) {
  const now = deps.now || new Date();
  if (!account || account.state === 'signed_out') return { status: 401, body: { error: 'Sign in to export your data' } };
  if (account.state !== 'verified') return { status: 403, body: { error: 'Verify your e-mail address to export your data' } };
  const fmt = String(format || 'json').toLowerCase();
  if (!FORMATS.includes(fmt)) return { status: 400, body: { error: 'format must be json, sarif or pdf' } };
  const data = await gatherAccountData(sql, account.email, deps.withTenantTransaction);
  const scanIds = data.scans.filter(isCheckedStoredScan).map((s) => String(s.id));
  const day = now.toISOString().slice(0, 10);
  if (fmt === 'pdf') {
    return { status: 200, body: renderPdf(data, now), contentType: 'application/pdf', filename: `gatetest-export-${day}.pdf`, scanIds };
  }
  const sarif = fmt === 'sarif';
  return {
    status: 200,
    body: sarif ? renderSarif(data, { now }) : renderJson(data, now),
    contentType: sarif ? 'application/sarif+json; charset=utf-8' : 'application/json; charset=utf-8',
    filename: `gatetest-export-${day}.${sarif ? 'sarif' : 'json'}`,
    scanIds,
  };
}

module.exports = {
  FORMATS, EXPORT_SCHEMA, PDF_MAX_FINDINGS, safeUri,
  findingsOfScan, gatherAccountData, renderJson, renderSarif, renderPdf, planExport,
};

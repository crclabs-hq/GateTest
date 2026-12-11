#!/usr/bin/env node
'use strict';
/**
 * GT-C.31: p50 / p90 of the time from a GitHub App install webhook to the first verdict, read from the
 * scan_queue rows the install handler stamps (metadata.install_received_at, enqueued_at, first_verdict_at).
 * Read-only. Three-state exit: 0 = measured, 2 = NOT CHECKED (no DATABASE_URL, unreadable, or no finished
 * install rows: never a pass from zero data). `--json` prints the report only. Target: p50 under 60 s.
 */

const TARGET_P50_MS = 60000;
const WINDOW_DAYS_DEFAULT = 30;

/** Nearest-rank percentile of an ascending numeric array; null when empty. */
function percentile(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

/** One row's durations in ms, or null when a stamp is missing or unordered (never counted). */
function durationsOf(row) {
  const m = row && row.metadata && typeof row.metadata === 'object' ? row.metadata : null;
  if (!m) return null;
  const t = (k) => Date.parse(m[k]);
  const rec = t('install_received_at');
  const enq = t('enqueued_at');
  const fin = t('first_verdict_at');
  if (![rec, enq, fin].every(Number.isFinite) || fin < rec || enq < rec) return null;
  return { total: fin - rec, queueWait: fin - enq, intake: enq - rec };
}

/** Pure: rows -> report. */
function summarize(rows) {
  const list = (Array.isArray(rows) ? rows : []).map(durationsOf);
  const ok = list.filter(Boolean);
  if (ok.length === 0) {
    return { status: 'NOT CHECKED', reason: 'no finished install scans carry install_received_at, enqueued_at and first_verdict_at', rows: Array.isArray(rows) ? rows.length : 0, counted: 0 };
  }
  const totals = ok.map((d) => d.total).sort((a, b) => a - b);
  const p50 = percentile(totals, 50);
  return {
    status: 'MEASURED', counted: ok.length, unusable: list.length - ok.length,
    p50_ms: p50, p90_ms: percentile(totals, 90), max_ms: totals[totals.length - 1],
    targetP50_ms: TARGET_P50_MS, withinTarget: p50 < TARGET_P50_MS,
  };
}

async function readRows(sql, days) {
  return sql`
    SELECT metadata FROM scan_queue
    WHERE metadata->>'reason' = 'install' AND status = 'done' AND metadata ? 'first_verdict_at'
      AND created_at >= NOW() - make_interval(days => ${days}::int)
    ORDER BY created_at DESC LIMIT 5000`;
}

async function runCli(argv = process.argv.slice(2), env = process.env, deps = {}) {
  const arg = argv.find((a) => a.startsWith('--days='));
  const days = arg ? Number(arg.slice(7)) : WINDOW_DAYS_DEFAULT;
  if (!Number.isInteger(days) || days < 1 || days > 365) return { exitCode: 2, report: { status: 'NOT CHECKED', reason: '--days must be an integer from 1 to 365' } };
  if (!deps.sql && !env.DATABASE_URL) return { exitCode: 2, report: { status: 'NOT CHECKED', reason: 'DATABASE_URL not set' } };
  const driver = deps.sql ? null : require('../../website/app/lib/db-driver');
  const sql = deps.sql || driver.createSql(env.DATABASE_URL, {}, env);
  try {
    const rows = await readRows(sql, days);
    const report = { ...summarize(rows), windowDays: days };
    return { exitCode: report.status === 'MEASURED' ? 0 : 2, report };
  } catch (err) {
    return { exitCode: 2, report: { status: 'NOT CHECKED', reason: `read failed: ${err && err.message ? err.message : err}` } };
  } finally {
    if (driver) await driver.closePools();
  }
}

if (require.main === module) {
  runCli().then(({ exitCode, report }) => {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exit(exitCode);
  });
}

module.exports = { percentile, durationsOf, summarize, runCli, TARGET_P50_MS };

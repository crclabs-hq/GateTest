#!/usr/bin/env node
'use strict';
/**
 * Scheduled CLI runner for GT-4.1 (retention + gated support purge) & GT-4.2 (hot-row slimming).
 * Safe by default (--dry-run); pass --live to execute bounded deletions/compaction.
 * Three-state exit: 0 = PASSED, 1 = BLOCKED, 2 = NOT CHECKED.
 */

const { createSql, closePools } = require('../../website/app/lib/db-driver');
const { planRetentionPurge, executeRetentionPurge, DEFAULT_MAX_ROWS } = require('../../website/app/lib/retention-policy');
const { purgeExpiredConversations } = require('../../website/app/lib/support/store');
const {
  RETENTION_MAINTENANCE_CLASSES, SCAN_QUEUE_SLIM_AGE_DAYS, DEFAULT_SLIM_BATCH, slimHotRows,
} = require('../../website/app/lib/maintenance-tick');

function parseArgs(argv) {
  const opts = { dryRun: true, maxRows: DEFAULT_MAX_ROWS, slimAgeDays: SCAN_QUEUE_SLIM_AGE_DAYS, slimBatch: DEFAULT_SLIM_BATCH, tables: undefined };
  for (const arg of argv) {
    if (arg === '--live') opts.dryRun = false;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg.startsWith('--max-rows=')) opts.maxRows = Number(arg.slice(11));
    else if (arg.startsWith('--slim-age-days=')) opts.slimAgeDays = Number(arg.slice(16));
    else if (arg.startsWith('--slim-batch=')) opts.slimBatch = Number(arg.slice(13));
    else if (arg.startsWith('--tables=')) opts.tables = arg.slice(9).split(',').filter(Boolean);
    else if (arg !== '--json') throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

async function runCli(argv = process.argv.slice(2), env = process.env) {
  const opts = parseArgs(argv);
  if (!env.DATABASE_URL) return { exitCode: 2, report: { status: 'NOT CHECKED', reason: 'DATABASE_URL not set', dryRun: opts.dryRun } };
  const sql = createSql(env.DATABASE_URL, {}, env);
  const now = new Date();
  const scoped = Array.isArray(opts.tables);
  const wantSupport = !scoped || opts.tables.some((t) => t === 'support_messages' || t === 'support_messages_archived');
  const wantSlim = !scoped || opts.tables.some((t) => t === 'scan_queue' || t === 'scan_queue_finished');
  try {
    const plan = planRetentionPurge({ now, maxRowsPerTable: opts.maxRows, tables: scoped ? opts.tables : RETENTION_MAINTENANCE_CLASSES });
    const retention = await executeRetentionPurge({ sql, plan, now, dryRun: opts.dryRun });
    const support = !wantSupport
      ? { state: 'skipped', purged: 0 }
      : (opts.dryRun ? { state: 'dry_run', purged: 0 } : await purgeExpiredConversations(sql, { env, now }));
    const hotRowSlim = !wantSlim
      ? { status: 'SKIPPED', reason: 'outside-tables-filter' }
      : await slimHotRows({ sql, env, now, dryRun: opts.dryRun, ageDays: opts.slimAgeDays, batchSize: opts.slimBatch });
    const supportBad = support.state === 'not_checked' || support.state === 'misconfigured';
    const slimOk = hotRowSlim.status === 'PASSED' || hotRowSlim.status === 'SKIPPED';
    const status = retention.status === 'BLOCKED' ? 'BLOCKED' : (retention.status === 'PASSED' && slimOk && !supportBad ? 'PASSED' : 'NOT CHECKED');
    return { exitCode: status === 'PASSED' ? 0 : (status === 'BLOCKED' ? 1 : 2), report: { status, dryRun: opts.dryRun, nowIso: now.toISOString(), retention, support, hotRowSlim } };
  } finally {
    await closePools();
  }
}

if (require.main === module) {
  runCli().then(({ exitCode, report }) => {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exit(exitCode);
  }).catch((err) => {
    process.stderr.write(`run-retention-purge: ${err && err.message ? err.message : String(err)}\n`);
    process.exit(2);
  });
}

module.exports = { parseArgs, runCli };

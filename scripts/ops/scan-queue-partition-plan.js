#!/usr/bin/env node
'use strict';

/**
 * Scan-queue declarative partition & shard maintenance planner (GT-S.23).
 *
 * Pure read-only operator helper CLI wired directly to
 * `src/core/scan-queue-partitioner.js`. Emits monthly partition creation specs,
 * optional retention-drop candidates, and deterministic tenant shard routing.
 *
 * Exit codes (three-state honesty):
 *   0 — plan generated cleanly (`status: 'ok'`)
 *   2 — invalid arguments, unreadable input, or fail-closed `status: 'not_checked'`
 */

const fs = require('node:fs');
const {
  DEFAULT_SHARD_COUNT,
  DEFAULT_TABLE_NAME,
  DEFAULT_MONTHS,
  DEFAULT_RETAIN_DAYS,
  computeTenantShardKey,
  planMonthlyPartitions,
  buildPartitionPlan,
  planPartitionRetentionDrop,
} = require('../../src/core/scan-queue-partitioner');

const USAGE = [
  'Usage: node scripts/ops/scan-queue-partition-plan.js [options]',
  '',
  'Options:',
  `  --table <name>            Base PostgreSQL table name (default: ${DEFAULT_TABLE_NAME})`,
  '  --start <YYYY-MM-DD>      UTC start date for monthly partitions (default: 1st of current UTC month)',
  `  --months <n>              Number of monthly partitions to plan (default: ${DEFAULT_MONTHS})`,
  `  --retain-days <n>         Retention window for drop planning (default: ${DEFAULT_RETAIN_DAYS})`,
  '  --now <ISO-8601>          Reference UTC timestamp for retention calculation',
  '  --existing-json <path>    JSON file (or inline JSON array) of existing partition specs',
  '  --shard-owner <owner>     Compute deterministic shard key for owner or owner/repo',
  `  --shards <n>              Total shard count for --shard-owner (default: ${DEFAULT_SHARD_COUNT})`,
  '  --json                    Print machine-readable JSON output',
  '  --help                    Show this help text',
].join('\n');

function currentMonthStartIso() {
  const now = new Date();
  const yyyy = String(now.getUTCFullYear()).padStart(4, '0');
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  return `${yyyy}-${mm}-01`;
}

function parseIntArg(flag, value) {
  if (typeof value !== 'string' || !/^-?\d+$/.test(value.trim())) {
    return { ok: false, error: `${flag} requires an integer value` };
  }
  return { ok: true, value: Number(value.trim()) };
}

function parseArgs(argv) {
  const opts = {
    tableName: DEFAULT_TABLE_NAME,
    startDate: currentMonthStartIso(),
    months: DEFAULT_MONTHS,
    retainDays: DEFAULT_RETAIN_DAYS,
    now: undefined,
    existingJson: null,
    shardOwner: null,
    shardCount: DEFAULT_SHARD_COUNT,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    const next = argv[i + 1];
    if (arg === '--table') { if (!next) return { ok: false, error: '--table requires a value' }; opts.tableName = next; i += 1; }
    else if (arg === '--start') { if (!next) return { ok: false, error: '--start requires a value' }; opts.startDate = next; i += 1; }
    else if (arg === '--months') {
      const parsed = parseIntArg('--months', next);
      if (!parsed.ok) return parsed;
      opts.months = parsed.value;
      i += 1;
    } else if (arg === '--retain-days') {
      const parsed = parseIntArg('--retain-days', next);
      if (!parsed.ok) return parsed;
      opts.retainDays = parsed.value;
      i += 1;
    } else if (arg === '--now') { if (!next) return { ok: false, error: '--now requires a value' }; opts.now = next; i += 1; }
    else if (arg === '--existing-json') { if (!next) return { ok: false, error: '--existing-json requires a path or JSON' }; opts.existingJson = next; i += 1; }
    else if (arg === '--shard-owner') { if (!next) return { ok: false, error: '--shard-owner requires an owner or owner/repo' }; opts.shardOwner = next; i += 1; }
    else if (arg === '--shards') {
      const parsed = parseIntArg('--shards', next);
      if (!parsed.ok) return parsed;
      opts.shardCount = parsed.value;
      i += 1;
    } else {
      return { ok: false, error: `Unknown argument: ${arg}` };
    }
  }
  return { ok: true, opts };
}

function loadExistingPartitions(spec) {
  if (!spec) return { ok: true, value: null };
  const trimmed = spec.trim();
  let rawText = trimmed;
  if (!trimmed.startsWith('[')) {
    try {
      rawText = fs.readFileSync(trimmed, 'utf8');
    } catch {
      return { ok: false, reason: 'existing-json-unreadable' };
    }
  }
  try {
    const parsed = JSON.parse(rawText);
    return { ok: true, value: parsed };
  } catch {
    return { ok: false, reason: 'existing-json-invalid' };
  }
}

function buildMaintenancePlan(opts) {
  const monthly = planMonthlyPartitions({
    tableName: opts.tableName,
    startDate: opts.startDate,
    months: opts.months,
  });
  if (monthly.status !== 'ok') {
    return { status: 'not_checked', reason: monthly.reason, monthly, partitionPlans: [], retention: null, shard: null };
  }

  const partitionPlans = [];
  for (const part of monthly.partitions) {
    const built = buildPartitionPlan(part);
    if (built.status !== 'ok') {
      return { status: 'not_checked', reason: built.reason, monthly, partitionPlans, retention: null, shard: null };
    }
    partitionPlans.push(built);
  }

  let retention = null;
  if (opts.existingJson !== null && opts.existingJson !== undefined) {
    const loaded = loadExistingPartitions(opts.existingJson);
    if (!loaded.ok) {
      return { status: 'not_checked', reason: loaded.reason, monthly, partitionPlans, retention: null, shard: null };
    }
    retention = planPartitionRetentionDrop({
      existingPartitions: loaded.value,
      retainDays: opts.retainDays,
      now: opts.now,
    });
    if (retention.status !== 'ok') {
      return { status: 'not_checked', reason: retention.reason, monthly, partitionPlans, retention, shard: null };
    }
  }

  let shard = null;
  if (opts.shardOwner !== null && opts.shardOwner !== undefined) {
    shard = computeTenantShardKey(opts.shardOwner, { shardCount: opts.shardCount });
    if (shard.status !== 'ok') {
      return { status: 'not_checked', reason: shard.reason, monthly, partitionPlans, retention, shard };
    }
  }

  return {
    status: 'ok',
    tableName: monthly.tableName,
    partitionBy: monthly.partitionBy,
    migrationHome: monthly.migrationHome,
    parentTableSpec: monthly.parentTableSpec,
    partitionPlans,
    retention,
    shard,
  };
}

function renderPlanText(plan) {
  if (plan.status !== 'ok') {
    return `NOT CHECKED: ${plan.reason || 'partition plan could not be verified'}\n`;
  }
  const lines = [
    `Scan Queue Partition Plan (${plan.tableName}, ${plan.partitionBy})`,
    `Migration home: ${plan.migrationHome}`,
    `Planned partitions (${plan.partitionPlans.length}):`,
  ];
  for (const p of plan.partitionPlans) {
    lines.push(`  - ${p.partitionName}: [${p.from}, ${p.to}) index=${p.indexName}`);
  }
  if (plan.retention) {
    lines.push(`Retention (${plan.retention.retainDays}d, cutoff ${plan.retention.cutoff}): drop=${plan.retention.dropCandidates.length}, retained=${plan.retention.retained.length}`);
  }
  if (plan.shard) {
    lines.push(`Tenant shard: ${plan.shard.tenantKey} -> shard ${plan.shard.shardId}/${plan.shard.shardCount}`);
  }
  return `${lines.join('\n')}\n`;
}

function main(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    io.stderr.write(`scan-queue-partition-plan: ${parsed.error}\n`);
    return 2;
  }
  if (parsed.opts.help) {
    io.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const plan = buildMaintenancePlan(parsed.opts);
  if (parsed.opts.json) {
    io.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
  } else {
    io.stdout.write(renderPlanText(plan));
  }
  return plan.status === 'ok' ? 0 : 2;
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = {
  parseArgs,
  buildMaintenancePlan,
  renderPlanText,
  main,
};

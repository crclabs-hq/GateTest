#!/usr/bin/env node
'use strict';

/**
 * Apply website/migrations/schema/*.sql to DATABASE_URL (ADR-003).
 *
 *   node scripts/db-migrate.js            apply what is pending
 *   npm run db:migrate                    the same, from website/
 *
 *   node scripts/db-migrate.js --plan     read-only: print current / latest / pending
 *   node scripts/db-migrate.js --console [--plan]
 *                                         the same for the admin console's own files
 *                                         (website/migrations/*.sql, ledger control_migrations,
 *                                         ADR-015 section 8.4): plan, or apply what is pending
 *   node scripts/db-migrate.js --snapshot DIR --from N --to M [--keep 5]
 *                                         pg_dump -Fc into DIR, verified, newest 5 kept
 *
 * Exit 0 only when the database is at the head (applied or already current; for
 * --plan, when the ledger was read; for --snapshot, when a verified dump exists).
 * Exit 1 when the state is NOT CHECKED (unreachable database, checksum drift, a
 * failed migration, an unreadable directory) and 2 when DATABASE_URL is missing:
 * the reason is printed, never a quiet success. --snapshot exits 3 (pg_dump
 * missing), 4 (dump failed) or 5 (the dump did not verify), 6 (a version could not be read) or 7 (pg_dump older
 * than the server on a non-Neon host; on Neon a restore-point file is written instead). The deploy's `migrate`
 * step (scripts/deploy/deploy-on-box.sh) runs all three, in that order.
 * The connection string is read from the environment only, never an argument.
 */

const path = require('node:path');
const { runMigrations, planMigrations } = require('../website/app/lib/migrate/runner');
const { fromUrl } = require('../website/app/lib/migrate/adapter');
const { takeSnapshot } = require('../website/app/lib/migrate/snapshot');
const consoleCore = require('../website/app/lib/control/migrate-core');

const DEFAULT_DIR = path.join(__dirname, '..', 'website', 'migrations', 'schema');
const CONSOLE_DIR = path.join(__dirname, '..', 'website', 'migrations');

/** Run and return { code, lines } so a test can check the output without a process. */
async function main(env = process.env, dir = DEFAULT_DIR, makeAdapter = fromUrl) {
  const url = env.DATABASE_URL;
  if (!url) return { code: 2, lines: ['db:migrate NOT CHECKED: DATABASE_URL is not set'] };
  let r;
  try {
    r = await runMigrations(makeAdapter(url, env), dir);
  } catch (err) {
    return { code: 1, lines: [`db:migrate NOT CHECKED: ${err.message}`] };
  }
  if (r.status === 'not_checked') {
    return { code: 1, lines: [`db:migrate NOT CHECKED (${r.code || 'unknown'}):`, ...r.notChecked.map((n) => `  - ${n}`)] };
  }
  const peer = r.peer.length > 0 ? [`  applied by a concurrent runner: ${r.peer.join(', ')}`] : [];
  if (r.status === 'applied') return { code: 0, lines: [`db:migrate APPLIED ${r.applied.length}: ${r.applied.join(', ')}`, ...peer] };
  return { code: 0, lines: ['db:migrate CURRENT: nothing pending', ...peer] };
}

/** --plan: what would apply, with no write. One line of facts, then the not-checked reasons. */
async function plan(env = process.env, dir = DEFAULT_DIR, makeAdapter = fromUrl) {
  const url = env.DATABASE_URL;
  if (!url) return { code: 2, lines: ['db:migrate plan NOT CHECKED: DATABASE_URL is not set'] };
  let p;
  try {
    p = await planMigrations(makeAdapter(url, env), dir);
  } catch (err) {
    return { code: 1, lines: [`db:migrate plan NOT CHECKED: ${err.message}`] };
  }
  if (p.status === 'not_checked') return { code: 1, lines: [`db:migrate plan NOT CHECKED (${p.code || 'unknown'}):`, ...p.notChecked.map((n) => `  - ${n}`)] };
  return { code: 0, lines: [`db:migrate plan ${p.status.toUpperCase()}: current=${p.current} latest=${p.latest} pending=${p.pending.length}${p.pending.length ? ` (${p.pending.join(', ')})` : ''}`] };
}

/** The core's failure logger for a script: the code on stderr, no driver text beyond what the core prints. */
const scriptLog = (code) => { process.stderr.write(`db:migrate console: ${code}\n`); return code; };

/** --console --plan: the console ledger against this build's files, read-only. Same line shape as --plan. */
async function consolePlan(env = process.env, dir = CONSOLE_DIR, makeAdapter = fromUrl, log = scriptLog) {
  const url = env.DATABASE_URL;
  if (!url) return { code: 2, lines: ['db:migrate console plan NOT CHECKED: DATABASE_URL is not set'] };
  let p;
  try {
    p = await consoleCore.plan(makeAdapter(url, env), dir, log);
  } catch (err) {
    return { code: 1, lines: [`db:migrate console plan NOT CHECKED: ${err.message}`] };
  }
  if (p.status === 'not_checked') return { code: 1, lines: [`db:migrate console plan NOT CHECKED (${p.code}):`, ...p.notChecked.map((n) => `  - ${n}`)] };
  const note = p.ledger === 'missing' ? ['  ledger control_migrations is missing: every file is pending'] : [];
  return { code: 0, lines: [`db:migrate console plan ${p.status.toUpperCase()}: current=${p.current} latest=${p.latest} pending=${p.pending.length}${p.pending.length ? ` (${p.pending.join(', ')})` : ''}`, ...note] };
}

/** --console: apply what is pending. Exit 0 only when the console ledger is at the head. */
async function consoleApply(env = process.env, dir = CONSOLE_DIR, makeAdapter = fromUrl, log = scriptLog) {
  const url = env.DATABASE_URL;
  if (!url) return { code: 2, lines: ['db:migrate console NOT CHECKED: DATABASE_URL is not set'] };
  let r;
  try {
    r = await consoleCore.apply(makeAdapter(url, env), dir, log);
  } catch (err) {
    return { code: 1, lines: [`db:migrate console NOT CHECKED: ${err.message}`] };
  }
  const done = r.applied.length ? [`  applied before the stop: ${r.applied.join(', ')}`] : [];
  if (r.status === 'not_checked') return { code: 1, lines: [`db:migrate console NOT CHECKED (${r.code}):`, ...r.notChecked.map((n) => `  - ${n}`), ...done] };
  if (r.status === 'applied') return { code: 0, lines: [`db:migrate console APPLIED ${r.applied.length}: ${r.applied.join(', ')}`] };
  return { code: 0, lines: ['db:migrate console CURRENT: nothing pending'] };
}

const SNAPSHOT_EXIT = {
  no_url: 2, pg_dump_missing: 3, dump_failed: 4, rls_partial_dump_refused: 4, verify_failed: 5, version_unknown: 6, version_mismatch: 7,
};

/** --snapshot DIR --from N --to M: a verified pg_dump before the migrations apply. */
async function snapshot(argv, env = process.env, snap = takeSnapshot) {
  const arg = (name) => { const i = argv.indexOf(name); return i === -1 ? undefined : argv[i + 1]; };
  const dir = arg('--snapshot');
  const from = Number(arg('--from'));
  const to = Number(arg('--to'));
  if (!dir || !Number.isInteger(from) || !Number.isInteger(to)) return { code: 1, lines: ['db:migrate snapshot NOT CHECKED: usage --snapshot DIR --from N --to M'] };
  const keep = arg('--keep') ? Number(arg('--keep')) : undefined;
  const r = await snap({ url: env.DATABASE_URL, dir, from, to, keep, env });
  if (!r.ok) return { code: SNAPSHOT_EXIT[r.code] || 1, lines: [`db:migrate snapshot FAILED (${r.code}): ${r.reason}`] };
  const pooler = r.pooled ? [`[deploy] migrate: pooled endpoint (-pooler): dumping through the direct host ${r.host}`] : [];
  if (r.kind === 'neon-pitr') {
    return { code: 0, lines: [...pooler, `[deploy] migrate: snapshot = Neon point-in-time restore point ${r.ts} LSN ${r.lsn} (pg_dump ${r.dumpMajor} < server ${r.serverMajor})`, `  record: ${r.path}`, ...(r.pruned.length ? [`  pruned: ${r.pruned.join(', ')}`] : [])] };
  }
  return { code: 0, lines: [...pooler, `db:migrate snapshot OK: ${r.path} (${r.entries} entries, verified with pg_restore --list)`, ...(r.pruned.length ? [`  pruned: ${r.pruned.join(', ')}`] : [])] };
}

async function cli() {
  const argv = process.argv.slice(2);
  const isConsole = argv.includes('--console');
  const { code, lines } = argv.includes('--snapshot') ? await snapshot(argv)
    : isConsole ? (argv.includes('--plan') ? await consolePlan() : await consoleApply())
      : argv.includes('--plan') ? await plan()
        : await main();
  process.stdout.write(`${lines.join('\n')}\n`);
  try {
    await require('../website/app/lib/db-driver').closePools();
  } catch { /* error-ok — closing pools at exit; the result is already printed */ }
  process.exit(code);
}

if (require.main === module) cli();

module.exports = { main, plan, snapshot, consolePlan, consoleApply, DEFAULT_DIR, CONSOLE_DIR };

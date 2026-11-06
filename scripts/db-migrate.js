#!/usr/bin/env node
'use strict';

/**
 * Apply website/migrations/schema/*.sql to DATABASE_URL (ADR-003).
 *
 *   node scripts/db-migrate.js            apply what is pending
 *   npm run db:migrate                    the same, from website/
 *
 * Exit 0 only when the database is at the head (applied or already current).
 * Exit 1 when the state is NOT CHECKED (unreachable database, checksum drift, a
 * failed migration, an unreadable directory) and 2 when DATABASE_URL is missing:
 * the reason is printed, never a quiet success. Nothing in the deploy path runs
 * this yet (stage 3).
 */

const path = require('node:path');
const { runMigrations } = require('../website/app/lib/migrate/runner');
const { fromUrl } = require('../website/app/lib/migrate/adapter');

const DEFAULT_DIR = path.join(__dirname, '..', 'website', 'migrations', 'schema');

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

async function cli() {
  const { code, lines } = await main();
  process.stdout.write(`${lines.join('\n')}\n`);
  try {
    await require('../website/app/lib/db-driver').closePools();
  } catch { /* error-ok — closing pools at exit; the result is already printed */ }
  process.exit(code);
}

if (require.main === module) cli();

module.exports = { main, DEFAULT_DIR };

#!/usr/bin/env node
'use strict';
/**
 * GT-4.6 operator command: requeue hosted scans dead-lettered by our own fault.
 *
 *   node scripts/ops/requeue-dead-scans.js --error-text '<exact last_error>' --since <ISO time> [--limit 25]
 *   node scripts/ops/requeue-dead-scans.js --error-text '<exact last_error>' --since <ISO time> [--limit 25] --apply
 *
 * Dry run unless --apply. Exit 0 = ran (dry or applied), 2 = NOT CHECKED (no database,
 * unreachable, bad arguments). Never prints the connection string or row metadata.
 * Eligibility and rerun side effects: scripts/ops/requeue-dead-scans-lib.js.
 */

const { runRequeue, MAX_BATCH, DEFAULT_BATCH } = require('./requeue-dead-scans-lib');

function parseArgs(argv) {
  const o = { apply: false, limit: DEFAULT_BATCH, errorText: '', since: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--apply') o.apply = true;
    else if (a === '--dry-run') o.apply = false;
    else if (a === '--error-text') { o.errorText = argv[i + 1] === undefined ? '' : argv[i + 1]; i += 1; }
    else if (a === '--since') { o.since = argv[i + 1] === undefined ? '' : argv[i + 1]; i += 1; }
    else if (a === '--limit') { o.limit = Number(argv[i + 1]); i += 1; }
    else throw new Error(`unknown option: ${a}`);
  }
  if (!o.errorText.trim()) throw new Error('--error-text is required: the exact last_error text to match');
  const t = Date.parse(o.since);
  if (!o.since || Number.isNaN(t)) throw new Error('--since is required: an ISO time such as 2026-12-10T00:00:00Z');
  if (t > Date.now()) throw new Error('--since is in the future');
  o.since = new Date(t).toISOString();
  if (!Number.isInteger(o.limit) || o.limit < 1 || o.limit > MAX_BATCH) throw new Error(`--limit must be an integer 1..${MAX_BATCH}`);
  return o;
}

async function main(argv, env, out) {
  let opts;
  try { opts = parseArgs(argv); } catch (e) { out(`NOT CHECKED: ${e.message}`); return 2; }
  if (!env.DATABASE_URL) { out('NOT CHECKED: DATABASE_URL is not set'); return 2; }
  const { createSql, closePools } = require('../../website/app/lib/db-driver');
  try {
    const sql = createSql(env.DATABASE_URL, {}, env);
    const r = await runRequeue(sql, opts);
    out(`GT-4.6 requeue-dead-scans (${r.mode}): matched ${r.matched}${r.fetchTruncated ? ' (fetch capped, narrow --since)' : ''}, eligible ${r.eligible.length}, skipped ${r.skipped.length}`);
    for (const s of r.skipped) out(`  skip #${s.id}: ${s.reason}`);
    if (r.mode === 'dry-run') out(`  would requeue: ${r.eligible.join(', ') || 'none'}\n  nothing changed; add --apply to requeue`);
    else {
      out(`  requeued: ${r.requeued.join(', ') || 'none'}`);
      if (r.lostRace.length) out(`  left alone (changed since the check): ${r.lostRace.join(', ')}`);
    }
    return 0;
  } catch (e) {
    out(`NOT CHECKED: database error (${e && e.code ? e.code : 'unreachable'}); nothing changed`);
    return 2;
  } finally {
    await closePools().catch(() => {});
  }
}

if (require.main === module) {
  main(process.argv.slice(2), process.env, (l) => process.stdout.write(`${l}\n`)).then((c) => process.exit(c));
}

module.exports = { main, parseArgs };

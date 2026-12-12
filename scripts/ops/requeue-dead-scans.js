#!/usr/bin/env node
'use strict';
/**
 * GT-4.6 operator command: requeue hosted scans dead-lettered by our own fault.
 *
 *   node scripts/ops/requeue-dead-scans.js --since <ISO time with zone> --list
 *   node scripts/ops/requeue-dead-scans.js --error-text '<exact last_error>' --since <ISO time with zone> [--limit 25]
 *   ... or --error-prefix '<start of last_error>' / --error-like '<part of last_error>' (min 12 chars, literal)
 *   ... plus --apply to write
 *
 * Dry run unless --apply. Exit 0 = ran and found work (or --list), 1 = ran but nothing matched or
 * nothing was eligible (not a success), 2 = NOT CHECKED (no database, unreachable, bad arguments). Never prints the connection string or row metadata.
 * Eligibility and rerun side effects: scripts/ops/requeue-dead-scans-lib.js.
 */

const { runRequeue, listDead, matchSpec, safeText, MAX_BATCH, DEFAULT_BATCH, MIN_PATTERN } = require('./requeue-dead-scans-lib');

const HAS_ZONE = /T.*(?:Z|[+-]\d{2}:?\d{2})$/i; // a date-only or zone-less time is refused

function valueOf(argv, i, flag) {
  const v = argv[i + 1];
  if (v === undefined || v === '' || v.startsWith('--')) throw new Error(`${flag} needs a value (got ${v === undefined ? 'nothing' : 'another option'})`);
  return v;
}

function parseArgs(argv) {
  const o = { apply: false, list: false, limit: DEFAULT_BATCH, errorText: '', errorPrefix: '', errorLike: '', since: '' };
  const valued = { '--error-text': 'errorText', '--error-prefix': 'errorPrefix', '--error-like': 'errorLike', '--since': 'since' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--apply') o.apply = true;
    else if (a === '--dry-run') o.apply = false;
    else if (a === '--list') o.list = true;
    else if (valued[a]) { o[valued[a]] = valueOf(argv, i, a); i += 1; }
    else if (a === '--limit') { o.limit = Number(valueOf(argv, i, a)); i += 1; }
    else throw new Error(`unknown option: ${a}`);
  }
  if (!o.since) throw new Error('--since is required: an ISO time with a zone such as 2026-12-10T00:00:00Z');
  if (!HAS_ZONE.test(o.since.trim())) throw new Error('--since needs a time zone (Z or +hh:mm), for example 2026-12-10T00:00:00Z');
  const t = Date.parse(o.since);
  if (Number.isNaN(t)) throw new Error('--since is not a valid time: use an ISO time such as 2026-12-10T00:00:00Z');
  if (t > Date.now()) throw new Error('--since is in the future');
  o.since = new Date(t).toISOString();
  if (!Number.isInteger(o.limit) || o.limit < 1 || o.limit > MAX_BATCH) throw new Error(`--limit must be an integer 1..${MAX_BATCH}`);
  if (o.list && o.apply) throw new Error('--list is read-only and cannot be combined with --apply');
  if (!o.list) {
    if (!o.errorText && !o.errorPrefix && !o.errorLike) throw new Error(`--error-text is required (or --error-prefix / --error-like, at least ${MIN_PATTERN} characters), or use --list to see what exists`);
    matchSpec(o);
  }
  return o;
}

function printList(l, out) {
  out(`GT-4.6 requeue-dead-scans (list, read-only): ${l.total} dead row(s) since the given time${l.fetchTruncated ? ' (fetch capped, narrow --since)' : ''}`);
  for (const g of l.groups) out(`  ${g.count} row(s), ${g.eligible} eligible, ${g.first || '?'} .. ${g.last || '?'}: ${safeText(g.error) || '(empty last_error)'}`);
  if (!l.groups.length) out('  no dead rows in that window');
  out('  nothing changed; pick the text from above and pass it as --error-text (exact) or --error-prefix / --error-like');
}

async function main(argv, env, out) {
  let opts;
  try { opts = parseArgs(argv); } catch (e) { out(`NOT CHECKED: ${safeText(e.message, 300)}`); return 2; }
  if (!env.DATABASE_URL) { out('NOT CHECKED: DATABASE_URL is not set'); return 2; }
  const { createSql, closePools } = require('../../website/app/lib/db-driver');
  try {
    const sql = createSql(env.DATABASE_URL, {}, env);
    if (opts.list) { printList(await listDead(sql, opts), out); return 0; }
    const r = await runRequeue(sql, opts);
    out(`GT-4.6 requeue-dead-scans (${r.mode}): matched ${r.matched}${r.fetchTruncated ? ' (fetch capped, narrow --since)' : ''}, eligible ${r.eligible.length}, skipped ${r.skipped.length}`);
    for (const s of r.skipped) out(`  skip #${s.id}: ${s.reason}`);
    if (r.matched === 0) {
      out('NOTHING MATCHED: no dead row has that last_error since that time. The text must match what is stored; listing what exists:');
      printList(await listDead(sql, opts), out);
      return 1;
    }
    if (r.mode === 'dry-run') out(`  would requeue: ${r.eligible.join(', ') || 'none'}\n  nothing changed; add --apply to requeue`);
    else {
      out(`  requeued: ${r.requeued.join(', ') || 'none'}`);
      if (r.lostRace.length) out(`  left alone (changed since the check): ${r.lostRace.join(', ')}`);
    }
    if (r.eligible.length === 0 || (r.mode === 'apply' && r.requeued.length === 0)) { out('NOTHING REQUEUED: no eligible row (see the skip reasons above)'); return 1; }
    return 0;
  } catch (e) {
    out(`NOT CHECKED: database error (${e && e.code ? safeText(e.code, 40) : 'unreachable'}); nothing changed`);
    return 2;
  } finally {
    await closePools().catch(() => {});
  }
}

if (require.main === module) {
  main(process.argv.slice(2), process.env, (l) => process.stdout.write(`${l}\n`)).then((c) => process.exit(c));
}

module.exports = { main, parseArgs };

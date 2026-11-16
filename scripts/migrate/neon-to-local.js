#!/usr/bin/env node
'use strict';

/**
 * Neon -> GateTest's own PostgreSQL: dump, restore, verify every table.
 *
 *   SOURCE_DATABASE_URL=... TARGET_DATABASE_URL=... node scripts/migrate/neon-to-local.js [--dry-run]
 *
 * --verify-only skips dump and restore and re-checks an already restored target.
 * --dry-run reads the source only and prints server version, extensions, tables
 * and sizes. Without it the script refuses unless the target is empty, a
 * pg_dump at least as new as the source server is installed and every source
 * extension is available on the target; then pg_dump --format=custom, pg_restore
 * --single-transaction, and a full verification (row count, index count and
 * content fingerprint per table; sequences ahead of their columns). Exit 0 only
 * when everything matched; 1 on a mismatch (tables named); 2 refused; 3 a tool
 * failed. URLs come from the environment only and never reach output.
 * Writes to the source must be frozen first: see docs/ops/migrate-neon-to-own-db.md.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { staleDumpKind, Refusal, connEnv, secretsOf, redactor, run, majorOfVersionNum, majorOfToolVersion } = require('./lib/pg-tools');
const V = require('./lib/verify');

function missingExtensions(sourceExts, targetAvailable) {
  return sourceExts.filter((e) => !targetAvailable.includes(e));
}

function bins() {
  const dir = process.env.PG_BIN_DIR;
  const pick = (n) => (dir ? path.join(dir, n) : n);
  return { psql: pick('psql'), pgDump: pick('pg_dump'), pgRestore: pick('pg_restore') };
}

function serverFacts(b, env) {
  const [num] = V.sqlOut(b.psql, env, 'SHOW server_version_num');
  const [ver] = V.sqlOut(b.psql, env, 'SHOW server_version');
  const exts = V.sqlOut(b.psql, env, "SELECT extname FROM pg_extension WHERE extname <> 'plpgsql' ORDER BY 1");
  return { major: majorOfVersionNum(num), version: ver, exts };
}

function dryRun(b, env, say) {
  const f = serverFacts(b, env);
  say(`source server: PostgreSQL ${f.version} (major ${f.major})`);
  say(`extensions (excluding plpgsql): ${f.exts.length ? f.exts.join(', ') : 'none'}`);
  const tables = V.listTables(b.psql, env);
  say(`tables: ${tables.length}`);
  for (const t of tables) {
    const [row] = V.sqlOut(b.psql, env, `SELECT count(*) || ' rows, ' || pg_size_pretty(pg_total_relation_size('${t.replace(/'/g, "''")}'::regclass)) FROM "${t.split('.')[0]}"."${t.split('.')[1]}"`);
    say(`  ${t}: ${row}`);
  }
  const dumpMajor = majorOfToolVersion(run(b.pgDump, ['--version'], {}).out);
  say(`local pg_dump major: ${dumpMajor}${dumpMajor >= f.major ? ' (ok)' : ` (TOO OLD for source ${f.major}: install postgresql-client-${f.major} or newer before migrating)`}`);
  say('dry run only: nothing was written anywhere.');
  return dumpMajor >= f.major ? 0 : 2;
}

function preflight(b, src, tgt, say) {
  const sf = serverFacts(b, src);
  const dumpMajor = majorOfToolVersion(run(b.pgDump, ['--version'], {}).out);
  if (!(dumpMajor >= sf.major)) throw new Refusal(`pg_dump is major ${dumpMajor} but the source server is ${sf.major}: a dump from an older pg_dump is refused. Install PostgreSQL client ${sf.major}+ (or set PG_BIN_DIR).`);
  const tf = serverFacts(b, tgt);
  if (tf.major < sf.major) throw new Refusal(`target server is major ${tf.major}, older than the source ${sf.major}: restore into the same or a newer major.`);
  const avail = V.sqlOut(b.psql, tgt, 'SELECT name FROM pg_available_extensions');
  const missing = missingExtensions(sf.exts, avail);
  if (missing.length) throw new Refusal(`extension(s) used on the source are not available on the target: ${missing.join(', ')}. Install them on the target server first.`);
  const used = V.listTables(b.psql, tgt);
  if (used.length) throw new Refusal(`target is not empty (${used.length} table(s), e.g. ${used[0]}): refusing to restore over existing data.`);
  say(`preflight ok: source ${sf.version}, pg_dump ${dumpMajor}, extensions ${sf.exts.join(', ') || 'none'} present on target.`);
}

/** Dump dirs left by an aborted run hold a full copy of the data: remove our own, older than a day. */
function sweepStaleDumps(say, now = Date.now(), base = os.tmpdir()) {
  for (const name of fs.readdirSync(base)) {
    const kind = staleDumpKind(base, name, now);
    if (!kind) continue;
    const p = path.join(base, name);
    try {
      if (kind === 'link') fs.unlinkSync(p); else fs.rmSync(p, { recursive: true, force: true });
      say(`removed stale dump ${kind === 'link' ? 'link' : 'directory'} ${p}`);
    } catch (e) { say(`could not remove stale dump ${p}: ${e.code || 'error'}`); }
  }
}

function dumpAndRestore(b, src, tgt, say) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-migrate-'));
  fs.chmodSync(dir, 0o700);
  const file = path.join(dir, 'snapshot.dump');
  try {
    const d = run(b.pgDump, ['--format=custom', '--no-owner', '--no-privileges', '--file', file], src);
    if (d.status !== 0) throw new Error(`pg_dump failed: ${d.err.trim().split('\n').slice(0, 3).join(' / ')}`);
    say(`snapshot taken (${fs.statSync(file).size} bytes), restoring.`);
    const r = run(b.pgRestore, ['--no-owner', '--no-privileges', '--exit-on-error', '--single-transaction', '--dbname', tgt.PGDATABASE, file], tgt);
    if (r.status !== 0) throw new Error(`pg_restore failed (target left unchanged by --single-transaction): ${r.err.trim().split('\n').slice(0, 3).join(' / ')}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function verify(b, src, tgt, say) {
  const [sf, tf] = [await V.factsFor(b.psql, src), await V.factsFor(b.psql, tgt)];
  const bad = [...V.compareFacts(sf, tf), ...V.compareCatalog(V.catalogFacts(b.psql, src), V.catalogFacts(b.psql, tgt)), ...V.compareSequences(V.sequenceFacts(b.psql, src), V.sequenceFacts(b.psql, tgt)), ...V.sequenceProblems(b.psql, tgt)];
  const names = Object.keys(sf);
  if (names.length === 0) throw new Refusal('verification not performed: the source has no user tables, so there is nothing to prove.');
  for (const t of names) say(`  ${t}: ${sf[t].rows} rows${bad.some((x) => x.table === t) ? '  MISMATCH' : '  ok'}`);
  return { bad, tables: names.length };
}

async function main(argv, env, out) {
  const say = (s) => out.write(`${s}\n`);
  const sUrl = env.SOURCE_DATABASE_URL;
  const tUrl = env.TARGET_DATABASE_URL;
  if (!sUrl || (!argv.includes('--dry-run') && !tUrl)) throw new Refusal('set SOURCE_DATABASE_URL and TARGET_DATABASE_URL in the environment (TARGET is not needed for --dry-run).');
  const b = bins();
  const src = connEnv(sUrl);
  if (argv.includes('--dry-run')) return dryRun(b, src, say);
  const tgt = connEnv(tUrl);
  if (!argv.includes('--verify-only')) {
    sweepStaleDumps(say);
    preflight(b, src, tgt, say);
    dumpAndRestore(b, src, tgt, say);
  }
  return report(await verify(b, src, tgt, say), say);
}

function report({ bad, tables }, say) {
  if (bad.length) {
    say(`VERIFICATION FAILED for ${new Set(bad.map((x) => x.table)).size} table(s):`);
    for (const x of bad) say(`  ${x.table}: ${x.why}`);
    return 1;
  }
  say(`VERIFIED: ${tables} table(s), every row count, index count and content fingerprint matches; every sequence (owned or standalone) matches and is ahead of its column; catalog counts (constraints, defaults, functions, views, sequences, triggers, large objects) match.`);
  return 0;
}

if (require.main === module) {
  const redact = redactor(secretsOf([process.env.SOURCE_DATABASE_URL, process.env.TARGET_DATABASE_URL].filter(Boolean)));
  main(process.argv.slice(2), process.env, process.stdout).then((code) => { process.exitCode = code; }, (e) => {
    process.stderr.write(`${redact(e.message)}\n`);
    process.exitCode = e instanceof Refusal ? 2 : 3;
  });
}

module.exports = { main, sweepStaleDumps, verify, bins, missingExtensions, Refusal };

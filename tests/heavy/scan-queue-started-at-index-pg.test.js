'use strict';

// =============================================================================
// GT-F.260 (KI 195): partial index on scan_queue(started_at) at 50,000 rows
// ON A REAL POSTGRESQL
// =============================================================================
// Proves the real PostgreSQL query plan for the live claimNextJobOutcome()
// statement emitted by website/app/lib/scan-queue-store.js:
//   - BEFORE migration 0014 (schema 0001..0013): EXPLAIN (ANALYZE, FORMAT JSON)
//     uses Seq Scan on scan_queue (alias q) for the `recent` fairness CTE at
//     50,000 rows (positive control proving the query was unindexed).
//   - AFTER running migration 0014 through the real migration runner + ANALYZE:
//     EXPLAIN (ANALYZE, FORMAT JSON) uses Index Scan on
//     `idx_scan_queue_started_at` with zero Seq Scan on alias q, and returns
//     the exact same claim order across priority, starved, and ordinary rows.
// When no PostgreSQL 16+ is installed the suite reports NOT CHECKED (never a
// silent pass); GATETEST_REQUIRE_PG=1 turns that into a hard failure.
// =============================================================================

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startLocalPg, bindStatement, parseCsv } = require('../helpers/pg-local');
const store = require('../../website/app/lib/scan-queue-store.js');
const { runMigrations } = require('../../website/app/lib/migrate/runner');
const { fromUrl } = require('../../website/app/lib/migrate/adapter');
const gate = require('../../website/app/lib/migrate/require-schema');
const { closePools } = require('../../website/app/lib/db-driver');

const SCHEMA_DIR = path.join(__dirname, '..', '..', 'website', 'migrations', 'schema');
const MIGRATION_NAME = '0014_scan_queue_started_at_partial_index';
const MIGRATION_VERSION = 14;
const INDEX_NAME = 'idx_scan_queue_started_at';
const HISTORY_ROWS = 50_000;
const ENV = { ...process.env, GATETEST_DB_DRIVER: 'pg' };

const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# scan-queue-started-at-index-pg: ${skip}\n`);

const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip
  ? describe
  : (name) => (required
    ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); })
    : it(name, { skip }, () => {}));

/** Walk every node of a PostgreSQL EXPLAIN (FORMAT JSON) plan tree. */
function walkPlan(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  out.push(node);
  if (Array.isArray(node.Plans)) {
    for (const child of node.Plans) walkPlan(child, out);
  }
  return out;
}

/** Capture the exact SQL and bound parameters emitted by store.claimNextJobOutcome. */
async function captureClaimQuery(concurrency = 2) {
  let captured = null;
  const captureSql = (strings, ...values) => {
    let text = strings[0];
    for (let i = 0; i < values.length; i += 1) text += `$${i + 1}${strings[i + 1]}`;
    captured = { text, values };
    return Promise.resolve([]);
  };
  await store.claimNextJobOutcome(captureSql, { concurrency });
  assert.ok(captured, 'claimNextJobOutcome must issue a SQL statement');
  assert.match(captured.text, /WHERE q\.started_at IS NOT NULL/, 'captured SQL must include the fairness CTE');
  return captured;
}

/**
 * Execute EXPLAIN (ANALYZE, FORMAT JSON) on the exact claimNextJobOutcome
 * statement inside a rolled-back transaction so the 50k dataset is untouched.
 */
async function explainClaim(concurrency = 2) {
  const { text, values } = await captureClaimQuery(concurrency);
  const params = values.map((v) => {
    if (v === null || v === undefined) return null;
    if (v instanceof Date) return v.toISOString();
    if (Array.isArray(v)) return `{${v.map((x) => `"${String(x).replace(/"/g, '\\"')}"`).join(',')}}`;
    return String(v);
  });
  const bound = bindStatement(`EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, params);
  const res = await pg.runScript(`BEGIN;\n${bound.text}ROLLBACK;\n`);
  assert.equal(res.code, 0, `EXPLAIN failed: ${res.err}`);
  const rows = parseCsv(res.out);
  assert.ok(rows.length >= 2, `unexpected EXPLAIN output: ${res.out.slice(0, 200)}`);
  const parsed = JSON.parse(rows[1][0]);
  return parsed[0];
}

/**
 * Run a deterministic sequence of claims inside a rolled-back transaction on
 * a dedicated session so we can prove before/after claim ordering is identical.
 */
async function claimOrderSnapshot(count, concurrency = 8) {
  const { text, values } = await captureClaimQuery(concurrency);
  const params = values.map((v) => {
    if (v === null || v === undefined) return null;
    if (v instanceof Date) return v.toISOString();
    if (Array.isArray(v)) return `{${v.map((x) => `"${String(x).replace(/"/g, '\\"')}"`).join(',')}}`;
    return String(v);
  });
  const bound = bindStatement(text, params);
  const script = `BEGIN;\n${bound.text.repeat(count)}ROLLBACK;\n`;
  const res = await pg.runScript(script);
  assert.equal(res.code, 0, `claimOrderSnapshot failed: ${res.err}`);
  const rows = parseCsv(res.out);
  const eventIds = [];
  for (let i = 0; i < rows.length; i += 1) {
    if (rows[i][0] === 'outcome' && rows[i + 1]) {
      const idx = rows[i].indexOf('event_id');
      if (idx >= 0 && rows[i + 1][idx]) eventIds.push(rows[i + 1][idx]);
    }
  }
  return eventIds;
}

/** Locate the scan node(s) for the `recent` CTE (alias `q` filtering started_at IS NOT NULL). */
function recentScanNodes(planRoot) {
  const all = walkPlan(planRoot.Plan);
  // The `recent` CTE reads `scan_queue q WHERE q.started_at IS NOT NULL ORDER BY q.started_at DESC LIMIT N`.
  // Depending on planner choice, the scan node is either under a Limit/Sort or directly a Limit -> Index Scan.
  return all.filter((n) => (
    n['Relation Name'] === 'scan_queue'
    && (
      n['Index Name'] === INDEX_NAME
      || (n.Filter && /started_at IS NOT NULL/i.test(n.Filter))
      || (n['Alias'] === 'q' && /Scan/.test(n['Node Type'] || '') && n['Parent Relationship'] !== 'Inner' && n['Node Type'] !== 'Tid Scan')
    )
  ));
}

suite('GT-F.260: scan_queue(started_at) partial index at 50k rows (real PostgreSQL)', () => {
  const { sql } = pg;
  let adapter;
  let preDir;

  before(async () => {
    adapter = fromUrl(pg.url, ENV);
    preDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f260-pre-'));
    // Build the schema as it stood BEFORE migration 0014 (0001..0013).
    for (const f of fs.readdirSync(SCHEMA_DIR).filter((n) => /^\d{4}_/.test(n) && Number(n.slice(0, 4)) < MIGRATION_VERSION)) {
      fs.copyFileSync(path.join(SCHEMA_DIR, f), path.join(preDir, f));
    }
    const applied = await runMigrations(adapter, preDir);
    assert.equal(applied.status, 'applied', JSON.stringify(applied));
    gate.useAdapterForTests(adapter);
    await store.ensureScanSlots(sql, { concurrency: 8 });

    // Seed 50,000 realistic historical rows (done, with started_at spread over 30 days)
    // plus 3 recent merge_gate completions so the fairness CTE evaluates turn = true,
    // plus a mix of starved ordinary, fresh merge_gate, and fresh ordinary queued rows.
    const seed = await pg.runScript(`
      INSERT INTO scan_queue (
        event_id, repository, sha, ref, host, status, attempts,
        next_run_at, started_at, completed_at, created_at, metadata
      )
      SELECT
        'hist-' || g,
        'org' || (g % 40) || '/repo' || (g % 10),
        lpad(to_hex(g), 40, '0'),
        'refs/heads/main',
        CASE WHEN g % 3 = 0 THEN 'github' ELSE 'merjax' END,
        'done',
        1,
        NOW() - make_interval(secs => (g * 50) + 600),
        NOW() - make_interval(secs => (g * 50) + 300),
        NOW() - make_interval(secs => (g * 50) + 60),
        NOW() - make_interval(secs => (g * 50) + 600),
        jsonb_build_object('reason', CASE WHEN g % 5 = 0 THEN 'merge_gate' ELSE 'push' END)
      FROM generate_series(1, ${HISTORY_ROWS}) AS g;

      -- 3 newest started_at rows are all merge_gate so fair.turn = true triggers the fairness path
      INSERT INTO scan_queue (
        event_id, repository, sha, ref, host, status, attempts,
        next_run_at, started_at, completed_at, created_at, metadata
      )
      SELECT
        'recent-mg-' || g,
        'mgorg' || g || '/repo',
        lpad(to_hex(900000 + g), 40, '0'),
        'refs/heads/main',
        'merjax',
        'done',
        1,
        NOW() - make_interval(secs => 100 - g * 10),
        NOW() - make_interval(secs => 90 - g * 10),
        NOW() - make_interval(secs => 60 - g * 10),
        NOW() - make_interval(secs => 100 - g * 10),
        '{"reason":"merge_gate"}'::jsonb
      FROM generate_series(1, ${store.FAIRNESS_EVERY - 1}) AS g;

      -- Queued rows (started_at IS NULL): starved ordinary, merge_gate, and fresh ordinary
      INSERT INTO scan_queue (event_id, repository, sha, ref, host, status, attempts, next_run_at, metadata) VALUES
        ('q-starved-1', 's1/r', '${'1'.repeat(40)}', 'refs/heads/s1', 'merjax', 'queued', 0, NOW() - interval '3 hours', '{"reason":"push"}'::jsonb),
        ('q-starved-2', 's2/r', '${'2'.repeat(40)}', 'refs/heads/s2', 'merjax', 'queued', 0, NOW() - interval '2 hours', '{"reason":"push"}'::jsonb),
        ('q-mg-1',      'm1/r', '${'3'.repeat(40)}', 'refs/heads/m1', 'merjax', 'queued', 0, NOW() - interval '2 minutes', '{"reason":"merge_gate"}'::jsonb),
        ('q-mg-2',      'm2/r', '${'4'.repeat(40)}', 'refs/heads/m2', 'merjax', 'queued', 0, NOW() - interval '1 minute', '{"reason":"rerequest"}'::jsonb),
        ('q-ord-1',     'o1/r', '${'5'.repeat(40)}', 'refs/heads/o1', 'merjax', 'queued', 0, NOW() - interval '10 minutes', '{"reason":"push"}'::jsonb),
        ('q-ord-2',     'o2/r', '${'6'.repeat(40)}', 'refs/heads/o2', 'merjax', 'queued', 0, NOW() - interval '5 minutes', '{"reason":"push"}'::jsonb);

      ANALYZE scan_queue;
      ANALYZE scan_slots;
    `);
    assert.equal(seed.code, 0, `seed failed: ${seed.err}`);
  });

  after(async () => {
    gate.useAdapterForTests(null);
    if (preDir) fs.rmSync(preDir, { recursive: true, force: true });
    await closePools();
    pg.stop();
  });

  it('control pair: BEFORE 0014 uses Seq Scan on scan_queue; AFTER 0014 via runner uses idx_scan_queue_started_at with identical claim order', async () => {
    const [{ total }] = await sql`SELECT COUNT(*)::int AS total FROM scan_queue`;
    assert.ok(total >= HISTORY_ROWS, `expected >= ${HISTORY_ROWS} rows, got ${total}`);

    // ---- POSITIVE CONTROL (BEFORE migration 0014) ---------------------------
    const beforePlan = await explainClaim(2);
    const beforeNodes = walkPlan(beforePlan.Plan);
    const beforeRecentSeq = beforeNodes.filter(
      (n) => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'scan_queue' && /started_at IS NOT NULL/i.test(n.Filter || ''),
    );
    const beforeUsingIdx = beforeNodes.filter((n) => n['Index Name'] === INDEX_NAME);

    assert.ok(beforeRecentSeq.length >= 1, `expected Seq Scan on scan_queue (started_at IS NOT NULL) before 0014; got: ${JSON.stringify(recentScanNodes(beforePlan))}`);
    assert.equal(beforeUsingIdx.length, 0, 'index must not exist before migration 0014');
    assert.ok(beforeRecentSeq[0]['Actual Loops'] >= 1, 'fairness CTE must actually execute (not skipped) so timings are real');

    const beforeOrder = await claimOrderSnapshot(6, 8);
    // On a fairness turn (3 recent merge_gate claims), oldest starved row goes first,
    // then merge_gate / rerequest, then next starved, then ordinary oldest-first.
    assert.deepEqual(beforeOrder, ['q-starved-1', 'q-mg-1', 'q-mg-2', 'q-starved-2', 'q-ord-1', 'q-ord-2']);

    // ---- APPLY MIGRATION 0014 THROUGH THE REAL RUNNER -----------------------
    fs.copyFileSync(path.join(SCHEMA_DIR, `${MIGRATION_NAME}.sql`), path.join(preDir, `${MIGRATION_NAME}.sql`));
    const upgrade = await runMigrations(adapter, preDir);
    assert.equal(upgrade.status, 'applied', JSON.stringify(upgrade));
    assert.deepEqual(upgrade.applied, [MIGRATION_NAME]);

    const idxRows = await sql`
      SELECT indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'scan_queue' AND indexname = ${INDEX_NAME}
    `;
    assert.equal(idxRows.length, 1, 'idx_scan_queue_started_at must exist in pg_indexes');
    assert.match(idxRows[0].indexdef, /started_at DESC/i);
    assert.match(idxRows[0].indexdef, /WHERE \(started_at IS NOT NULL\)/i);

    const analyzeRes = await pg.runScript('ANALYZE scan_queue;');
    assert.equal(analyzeRes.code, 0, analyzeRes.err);

    // ---- AFTER MIGRATION 0014 -----------------------------------------------
    const afterPlan = await explainClaim(2);
    const afterNodes = walkPlan(afterPlan.Plan);
    const afterUsingIdx = afterNodes.filter(
      (n) => n['Index Name'] === INDEX_NAME && /Index.*Scan/.test(n['Node Type'] || ''),
    );
    const afterRecentSeq = afterNodes.filter(
      (n) => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'scan_queue' && /started_at IS NOT NULL/i.test(n.Filter || ''),
    );

    assert.ok(afterUsingIdx.length >= 1, `expected Index Scan using ${INDEX_NAME} after 0014; got: ${JSON.stringify(recentScanNodes(afterPlan))}`);
    assert.equal(afterRecentSeq.length, 0, 'fairness CTE must no longer Seq Scan scan_queue after migration 0014');
    assert.ok(afterUsingIdx[0]['Actual Loops'] >= 1, 'indexed fairness scan must actually execute');
    assert.ok(afterUsingIdx[0]['Actual Rows'] <= store.FAIRNESS_EVERY, `index scan should read only ~${store.FAIRNESS_EVERY - 1} rows, read ${afterUsingIdx[0]['Actual Rows']}`);

    const afterOrder = await claimOrderSnapshot(6, 8);
    assert.deepEqual(afterOrder, beforeOrder, 'migration 0014 must preserve exact claim row order');

    process.stdout.write(
      `# GT-F.260 50k-row EXPLAIN: before=${beforeRecentSeq[0]['Node Type']} (scan=${beforeRecentSeq[0]['Actual Total Time']}ms, total=${beforePlan['Execution Time']}ms, rows=${beforeRecentSeq[0]['Actual Rows']})`
      + ` -> after=${afterUsingIdx[0]['Node Type']} using ${INDEX_NAME} (scan=${afterUsingIdx[0]['Actual Total Time']}ms, total=${afterPlan['Execution Time']}ms, rows=${afterUsingIdx[0]['Actual Rows']})\n`,
    );
  });
});

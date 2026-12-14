#!/usr/bin/env node
'use strict';
/**
 * GT-4.2 real PostgreSQL 16 before/after measurement harness for hot-row slimming:
 * - Inserts 1,000 aged scan_queue rows (realistic multi-KB result_json) + 50 fresh negative-control rows
 * - Inserts 1,000 usage_events + 500 api_calls in the 24h rollup window (+ out-of-window controls)
 * - Measures PG16 storage (pg_total_relation_size, pg_table_size, TOAST size, pg_column_size,
 *   octet_length) BEFORE slimHotRows, AFTER slimHotRows (pre-VACUUM FULL), and AFTER VACUUM FULL
 * - Verifies idempotent re-run (0 re-slimmed rows, 0 double-counted rollup events/tokens/cost)
 * - Verifies /tmp sweeper and telemetry JSONL rotation controls
 *
 * Usage: TMPDIR=/tmp GATETEST_REQUIRE_PG=1 node scripts/ops/measure-hot-row-slim.js
 * Three-state exit: 0 = PASSED, 1 = BLOCKED, 2 = NOT CHECKED.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const ROOT = path.resolve(__dirname, '..', '..');
const SCHEMA_DIR = path.join(ROOT, 'website', 'migrations', 'schema');
const { startLocalPg } = require('../../tests/helpers/pg-local');
const { runMigrations } = require('../../website/app/lib/migrate/runner');
const { fromUrl } = require('../../website/app/lib/migrate/adapter');
const { createSql, closePools } = require('../../website/app/lib/db-driver');
const { SCAN_QUEUE_SLIM_AGE_DAYS, slimHotRows } = require('../../website/app/lib/maintenance-tick');

const DAY_MS = 86_400_000;
const INSERT_CHUNK = 100;
const MODULES = ['security', 'secrets', 'supply-chain', 'lint', 'types', 'compliance'];
const BLOCKING_RULES = ['GT-SEC-SQLI-001', 'GT-SEC-CMD-002', 'GT-SEC-SSRF-003', 'GT-SEC-AUTH-004', 'GT-SUP-CVE-005'];
const WARNING_RULES = ['GT-WARN-CSP-010', 'GT-WARN-CORS-011', 'GT-WARN-LOG-012', 'GT-WARN-DEP-013', 'GT-WARN-RATE-014', 'GT-WARN-HDR-015'];

const detHex = (seed, bytes = 24) => crypto.createHash('sha256').update(seed).digest('hex').slice(0, bytes * 2);
const pctSaved = (before, after) => (Number.isFinite(before) && before > 0 ? Number((((before - after) / before) * 100).toFixed(2)) : 0);

/** Realistic non-degenerate scan_queue.result_json payload (~10-14 KB JSON, realistic TOAST entropy). */
function buildRealisticScanResult(index, prefix = 'aged') {
  const bucket = index % 10;
  const verdict = bucket < 4 ? 'BLOCKED' : (bucket < 7 ? 'ADVISORY' : 'PASSED');
  const grade = verdict === 'BLOCKED' ? (bucket % 2 === 0 ? 'C' : 'D') : (verdict === 'ADVISORY' ? 'B' : 'A');
  const score = verdict === 'BLOCKED' ? 58 + (index % 15) : (verdict === 'ADVISORY' ? 81 + (index % 9) : 94 + (index % 6));
  const commitSha = detHex(`${prefix}-commit-${index}`, 20);
  const blockCount = verdict === 'BLOCKED' ? 3 + (index % 3) : 0;
  const warnCount = verdict === 'PASSED' ? 2 : 6 + (index % 4);
  const findings = [];

  for (let i = 0; i < blockCount + warnCount; i += 1) {
    const isBlock = i < blockCount;
    const ruleId = isBlock ? BLOCKING_RULES[i % BLOCKING_RULES.length] : WARNING_RULES[i % WARNING_RULES.length];
    const tokenA = detHex(`${prefix}-${index}-f-${i}-a`, 16);
    const tokenB = detHex(`${prefix}-${index}-f-${i}-b`, 16);
    findings.push({
      ruleId,
      severity: isBlock ? 'blocking' : 'warning',
      band: isBlock ? 'blocking' : 'advisory',
      confidence: isBlock ? 0.97 : 0.84,
      file: `services/api-${index % 17}/routes/handler_${i}_${tokenA.slice(0, 6)}.ts`,
      line: 24 + i * 11 + (index % 7),
      column: 5 + (i % 19),
      message: `${ruleId}: untrusted input reaches sink in handler_${i} (${tokenA.slice(0, 12)})`,
      snippet: `export async function route_${index}_${i}(req: Request) {\n  const id = req.headers.get("x-ref-${tokenA.slice(0, 8)}");\n  const payload = await lookup("${tokenB}", id);\n  return Response.json({ ok: true, ref: "${tokenA}", payload });\n}`,
      diff: `@@ -${20 + i},6 +${20 + i},8 @@\n-  const raw = req.query.ref_${i};\n+  const ref = parseSafeId(req.query.ref_${i}, "${tokenB.slice(0, 10)}");\n   return executeQuery(pool, ref, "${tokenA.slice(0, 10)}");`,
      evidence: {
        traceId: `tr_${tokenA}`,
        taintSource: `req.params.item_${i}_${tokenB.slice(0, 8)}`,
        taintSink: `db.query(${tokenA.slice(0, 10)})`,
        callGraph: [`router.dispatch(${tokenA.slice(0, 8)})`, `controller.handle_${i}(${tokenB.slice(0, 8)})`, `repo.fetch_${index}(${tokenA.slice(8, 16)})`],
      },
    });
  }

  const modules = MODULES.map((name, mi) => {
    const st = (verdict === 'BLOCKED' && mi === 0) ? 'blocked' : (mi === 5 && index % 5 === 0 ? 'not_checked' : 'passed');
    const stdout = Array.from({ length: 6 }, (_, li) => `[${name}] step=${li} digest=${detHex(`${prefix}-${index}-${mi}-${li}`, 16)} ms=${12 + ((index + li * 7) % 90)}`).join('\n');
    return { name, id: name, status: st, issues: st === 'blocked' ? blockCount : (mi === 3 ? warnCount : 0), durationMs: 45 + ((index * 13 + mi * 29) % 400), stdout };
  });

  const rawFiles = {};
  for (let fi = 0; fi < 3; fi += 1) {
    const fHash = detHex(`${prefix}-${index}-file-${fi}`, 24);
    rawFiles[`src/modules/unit_${index % 23}_${fi}.ts`] = Array.from(
      { length: 8 },
      (_, ln) => `export const sym_${index}_${fi}_${ln} = "${detHex(`${fHash}-${ln}`, 20)}"; // ctx=${index}:${fi}:${ln}`,
    ).join('\n');
  }

  return {
    verdict,
    grade,
    score,
    commitSha,
    engine: 'cli',
    suite: 'quick',
    duration: 1200 + (index % 2800),
    findings,
    modules,
    rawFiles,
    logs: Array.from({ length: 6 }, (_, li) => `worker-${index % 4} sha=${commitSha.slice(0, 12)} chunk=${li} sig=${detHex(`${prefix}-log-${index}-${li}`, 20)}`),
  };
}

async function queryScanQueueStorage(sql, cutoffIso) {
  const [rel] = await sql`
    SELECT pg_total_relation_size('scan_queue')::bigint AS total_relation_bytes,
           pg_table_size('scan_queue')::bigint AS table_bytes,
           pg_relation_size('scan_queue')::bigint AS heap_bytes,
           pg_indexes_size('scan_queue')::bigint AS indexes_bytes,
           COALESCE(pg_total_relation_size(c.reltoastrelid), 0)::bigint AS toast_bytes
    FROM pg_class c WHERE c.oid = 'scan_queue'::regclass`;
  const [cols] = await sql`
    SELECT COUNT(*)::int AS total_rows,
           COUNT(*) FILTER (WHERE completed_at < ${cutoffIso}::timestamptz)::int AS aged_rows,
           COUNT(*) FILTER (WHERE completed_at >= ${cutoffIso}::timestamptz)::int AS fresh_rows,
           COUNT(*) FILTER (WHERE (result_json->>'slimVersion') IS NOT NULL)::int AS slimmed_rows,
           COALESCE(SUM(pg_column_size(result_json)), 0)::bigint AS total_column_bytes,
           COALESCE(SUM(pg_column_size(result_json)) FILTER (WHERE completed_at < ${cutoffIso}::timestamptz), 0)::bigint AS aged_column_bytes,
           COALESCE(SUM(pg_column_size(result_json)) FILTER (WHERE completed_at >= ${cutoffIso}::timestamptz), 0)::bigint AS fresh_column_bytes,
           COALESCE(SUM(octet_length(result_json::text)), 0)::bigint AS total_text_bytes,
           COALESCE(SUM(octet_length(result_json::text)) FILTER (WHERE completed_at < ${cutoffIso}::timestamptz), 0)::bigint AS aged_text_bytes,
           COALESCE(SUM(octet_length(result_json::text)) FILTER (WHERE completed_at >= ${cutoffIso}::timestamptz), 0)::bigint AS fresh_text_bytes
    FROM scan_queue`;
  return {
    totalRelationBytes: Number(rel.total_relation_bytes), tableBytes: Number(rel.table_bytes),
    heapBytes: Number(rel.heap_bytes), indexesBytes: Number(rel.indexes_bytes), toastBytes: Number(rel.toast_bytes),
    totalRows: Number(cols.total_rows), agedRows: Number(cols.aged_rows), freshRows: Number(cols.fresh_rows),
    slimmedRows: Number(cols.slimmed_rows), totalColumnBytes: Number(cols.total_column_bytes),
    agedColumnBytes: Number(cols.aged_column_bytes), freshColumnBytes: Number(cols.fresh_column_bytes),
    totalTextBytes: Number(cols.total_text_bytes), agedTextBytes: Number(cols.aged_text_bytes),
    freshTextBytes: Number(cols.fresh_text_bytes),
  };
}

async function seedScanQueue(sql, { agedCount, freshCount, now }) {
  const insertBatch = async (count, prefix, createdIso, completedIso) => {
    for (let start = 0; start < count; start += INSERT_CHUNK) {
      const end = Math.min(count, start + INSERT_CHUNK);
      const eventIds = [];
      const repos = [];
      const shas = [];
      const payloads = [];
      for (let i = start; i < end; i += 1) {
        const result = buildRealisticScanResult(i, prefix);
        eventIds.push(`evt-${prefix}-${String(i).padStart(4, '0')}`);
        repos.push(`acme/repo-${i % 20}`);
        shas.push(result.commitSha);
        payloads.push(JSON.stringify(result));
      }
      await sql.query(
        `INSERT INTO scan_queue (event_id, repository, sha, status, result_json, created_at, completed_at)
         SELECT t.event_id, t.repository, t.sha, 'done', t.result_json::jsonb, $5::timestamptz, $6::timestamptz
         FROM UNNEST($1::text[], $2::text[], $3::text[], $4::text[]) AS t(event_id, repository, sha, result_json)`,
        [eventIds, repos, shas, payloads, createdIso, completedIso],
      );
    }
  };
  await insertBatch(agedCount, 'aged', new Date(now.getTime() - 11 * DAY_MS).toISOString(), new Date(now.getTime() - 10 * DAY_MS).toISOString());
  await insertBatch(freshCount, 'fresh', new Date(now.getTime() - 2.5 * DAY_MS).toISOString(), new Date(now.getTime() - 2 * DAY_MS).toISOString());
}

async function seedUsageAndApi(sql, { usageCount, apiCount, now }) {
  const surfaces = ['webhook', 'cli', 'mcp'];
  const tiers = ['free', 'pro', 'team'];
  for (let start = 0; start < usageCount; start += INSERT_CHUNK) {
    const end = Math.min(usageCount, start + INSERT_CHUNK);
    const occurredAt = [];
    const accountKeys = [];
    const surfacesCol = [];
    const tiersCol = [];
    const tokensIn = [];
    const tokensOut = [];
    const usdEstimated = [];
    const wallMs = [];
    const bytesRead = [];
    for (let i = start; i < end; i += 1) {
      occurredAt.push(new Date(now.getTime() - ((i % 20) + 1) * 3600_000).toISOString());
      accountKeys.push(`acct-${i % 10}`);
      surfacesCol.push(surfaces[i % 3]);
      tiersCol.push(tiers[i % 3]);
      tokensIn.push(800 + (i % 400));
      tokensOut.push(200 + (i % 150));
      usdEstimated.push(0.008 + (i % 5) * 0.002);
      wallMs.push(350 + (i % 500));
      bytesRead.push(4096 + (i % 8) * 1024);
    }
    await sql.query(
      `INSERT INTO usage_events (occurred_at, account_key, surface, tier, model_tier, tokens_in, tokens_out, usd_estimated, wall_ms, bytes_read)
       SELECT t.occurred_at, t.account_key, t.surface, t.tier, t.tier, t.tokens_in, t.tokens_out, t.usd_estimated, t.wall_ms, t.bytes_read
       FROM UNNEST($1::timestamptz[], $2::text[], $3::text[], $4::text[], $5::bigint[], $6::bigint[], $7::double precision[], $8::double precision[], $9::bigint[])
         AS t(occurred_at, account_key, surface, tier, tokens_in, tokens_out, usd_estimated, wall_ms, bytes_read)`,
      [occurredAt, accountKeys, surfacesCol, tiersCol, tokensIn, tokensOut, usdEstimated, wallMs, bytesRead],
    );
  }
  const outIso = new Date(now.getTime() - 48 * 3600_000).toISOString();
  await sql.query('INSERT INTO usage_events (occurred_at, account_key, surface, tier, model_tier, tokens_in, tokens_out, usd_estimated, wall_ms, bytes_read) VALUES ($1::timestamptz, $2, $3, $4, $5, 99999, 99999, 9.99, 9999, 99999)', [outIso, 'acct-old', 'webhook', 'pro', 'pro']);

  for (let start = 0; start < apiCount; start += INSERT_CHUNK) {
    const end = Math.min(apiCount, start + INSERT_CHUNK);
    const apiKeyIds = [];
    const repoUrls = [];
    const tiersCol = [];
    const issuesFound = [];
    const durationMs = [];
    const createdAt = [];
    for (let i = start; i < end; i += 1) {
      apiKeyIds.push(`key-${i % 12}`);
      repoUrls.push(`acme/repo-${i % 20}`);
      tiersCol.push(i % 2 === 0 ? 'free' : 'pro');
      issuesFound.push(i % 5);
      durationMs.push(110 + (i % 240));
      createdAt.push(new Date(now.getTime() - ((i % 18) + 1) * 3600_000).toISOString());
    }
    await sql.query(
      `INSERT INTO api_calls (api_key_id, repo_url, tier, status_code, issues_found, duration_ms, created_at)
       SELECT t.api_key_id, t.repo_url, t.tier, 200, t.issues_found, t.duration_ms, t.created_at
       FROM UNNEST($1::text[], $2::text[], $3::text[], $4::int[], $5::int[], $6::timestamptz[])
         AS t(api_key_id, repo_url, tier, issues_found, duration_ms, created_at)`,
      [apiKeyIds, repoUrls, tiersCol, issuesFound, durationMs, createdAt],
    );
  }
  await sql.query('INSERT INTO api_calls (api_key_id, repo_url, tier, status_code, issues_found, duration_ms, created_at) VALUES ($1, $2, $3, 200, 0, 8888, $4::timestamptz)', ['key-old', 'acme/old', 'free', outIso]);
}

function setupFsSandbox(now) {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'gt42-bench-'));
  const tmpRoot = path.join(sandbox, 'tmp');
  const outside = path.join(sandbox, 'outside');
  const telDir = path.join(sandbox, 'telemetry');
  for (const d of [tmpRoot, outside, telDir]) fs.mkdirSync(d, { recursive: true });
  const oldTime = new Date(now.getTime() - 48 * 3600_000);
  const freshTime = new Date(now.getTime() - 5 * 60_000);

  for (let i = 1; i <= 3; i += 1) {
    const dir = path.join(tmpRoot, `gt-expired-job-${i}`);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'bundle.log'), `expired-log-${i}\n`.repeat(300));
    fs.utimesSync(dir, oldTime, oldTime);
  }
  for (let i = 1; i <= 2; i += 1) {
    const dir = path.join(tmpRoot, `gt-active-job-${i}`);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'active.log'), `active-${i}\n`);
    fs.utimesSync(dir, freshTime, freshTime);
  }
  const foreignDir = path.join(tmpRoot, 'foreign-service-cache');
  fs.mkdirSync(foreignDir);
  fs.writeFileSync(path.join(foreignDir, 'keep.txt'), 'foreign-data');
  fs.utimesSync(foreignDir, oldTime, oldTime);

  const outsideSentinel = path.join(outside, 'sentinel.txt');
  fs.writeFileSync(outsideSentinel, 'do-not-touch');
  const symlinkEscape = path.join(tmpRoot, 'gt-symlink-escape');
  fs.symlinkSync(outside, symlinkEscape);
  fs.lutimesSync(symlinkEscape, oldTime, oldTime);

  const oversizedTel = path.join(telDir, 'mcp-telemetry.jsonl');
  const smallTel = path.join(telDir, 'session-fixes.jsonl');
  const absentTel = path.join(telDir, 'fix-attempts.jsonl');
  const oversizedPayload = `${Array.from({ length: 180 }, (_, i) => JSON.stringify({ event: 'scan', idx: i, ms: 40 + i, sha: detHex(`tel-${i}`, 8) })).join('\n')}\n`;
  fs.writeFileSync(oversizedTel, oversizedPayload);
  fs.writeFileSync(smallTel, '{"event":"fix","ok":true}\n');
  return { sandbox, tmpRoot, foreignDir, outsideSentinel, oversizedTel, oversizedPayload, smallTel, absentTel };
}

const sumRollup = (buckets) => (buckets || []).reduce(
  (acc, b) => ({ events: acc.events + b.eventCount, tokens: acc.tokens + b.totalTokens, costUsd: Number((acc.costUsd + b.totalCostUsd).toFixed(6)) }),
  { events: 0, tokens: 0, costUsd: 0 },
);

async function measureHotRowSlim(opts = {}) {
  const agedScans = opts.agedScans ?? 1000;
  const freshScans = opts.freshScans ?? 50;
  const usageEvents = opts.usageEvents ?? 1000;
  const apiCalls = opts.apiCalls ?? 500;
  const now = opts.now ? new Date(opts.now) : new Date('2026-12-13T12:00:00.000Z');
  const ageDays = opts.ageDays ?? SCAN_QUEUE_SLIM_AGE_DAYS;
  const env = opts.env || process.env;

  let pg = null;
  let dbUrl = opts.databaseUrl || env.DATABASE_URL || null;
  const clusterMode = dbUrl ? 'external' : 'ephemeral_pg_local';
  if (!dbUrl) {
    pg = startLocalPg();
    if (!pg.available) {
      return { exitCode: 2, report: { status: 'NOT CHECKED', reason: `PostgreSQL unavailable: ${pg.reason}` } };
    }
    dbUrl = pg.url;
  }

  let adapter = null;
  let fsBox = null;
  try {
    const pgEnv = { ...env, GATETEST_DB_DRIVER: 'pg' };
    adapter = fromUrl(dbUrl, pgEnv);
    const mig = await runMigrations(adapter, SCHEMA_DIR);
    if (mig.status !== 'applied' && mig.status !== 'up_to_date') {
      return { exitCode: 2, report: { status: 'NOT CHECKED', reason: `migrations failed: ${mig.status}` } };
    }
    const sql = createSql(dbUrl, {}, pgEnv);
    const [verRow] = await sql`SELECT version() AS version`;
    const cutoffIso = new Date(now.getTime() - ageDays * DAY_MS).toISOString();

    await seedScanQueue(sql, { agedCount: agedScans, freshCount: freshScans, now });
    await seedUsageAndApi(sql, { usageCount: usageEvents, apiCount: apiCalls, now });
    await sql`VACUUM ANALYZE scan_queue`;

    const before = await queryScanQueueStorage(sql, cutoffIso);
    fsBox = setupFsSandbox(now);

    const slimParams = {
      sql, env: { ...pgEnv, GATETEST_TELEMETRY_DIR: path.dirname(fsBox.oversizedTel) }, now, ageDays,
      batchSize: Math.max(100, Math.min(1000, agedScans)), tmpDir: fsBox.tmpRoot, tmpPrefixes: ['gt-'],
      tmpMaxAgeMs: DAY_MS, telemetryFiles: [fsBox.oversizedTel, fsBox.smallTel, fsBox.absentTel],
      telemetryMaxBytes: 4096, telemetryMaxBackups: 3,
    };

    const firstRun = await slimHotRows(slimParams);
    let totalSlimmed = firstRun.scanQueue ? firstRun.scanQueue.slimmed : 0;
    let totalChecked = firstRun.scanQueue ? firstRun.scanQueue.checked : 0;
    let batches = 1;
    while (firstRun.status === 'PASSED' && totalSlimmed < agedScans && batches < 20) {
      const next = await slimHotRows(slimParams);
      batches += 1;
      totalChecked += next.scanQueue ? next.scanQueue.checked : 0;
      totalSlimmed += next.scanQueue ? next.scanQueue.slimmed : 0;
      if (!next.scanQueue || next.scanQueue.slimmed === 0) break;
    }

    const afterBeforeVacuum = await queryScanQueueStorage(sql, cutoffIso);
    await sql`VACUUM FULL ANALYZE scan_queue`;
    const afterVacuumFull = await queryScanQueueStorage(sql, cutoffIso);

    const [sampleSlimmed] = await sql`SELECT event_id, sha, result_json FROM scan_queue WHERE event_id = 'evt-aged-0000'`;
    const [sampleFresh] = await sql`SELECT event_id, sha, result_json FROM scan_queue WHERE event_id = 'evt-fresh-0000'`;
    const secondRun = await slimHotRows(slimParams);
    const firstRollup = sumRollup(firstRun.dailyRollup && firstRun.dailyRollup.buckets);
    const secondRollup = sumRollup(secondRun.dailyRollup && secondRun.dailyRollup.buckets);
    const archivePath = `${fsBox.oversizedTel}.1.gz`;
    const archiveRoundTripOk = fs.existsSync(archivePath) && zlib.gunzipSync(fs.readFileSync(archivePath)).toString('utf8') === fsBox.oversizedPayload;

    const scale = agedScans > 0 ? 1000 / agedScans : 0;
    const per1000 = {
      pgColumnBytesBefore: Math.round(before.agedColumnBytes * scale),
      pgColumnBytesAfter: Math.round(afterVacuumFull.agedColumnBytes * scale),
      pgColumnBytesSaved: Math.round((before.agedColumnBytes - afterVacuumFull.agedColumnBytes) * scale),
      pgColumnReductionPct: pctSaved(before.agedColumnBytes, afterVacuumFull.agedColumnBytes),
      jsonTextBytesBefore: Math.round(before.agedTextBytes * scale),
      jsonTextBytesAfter: Math.round(afterVacuumFull.agedTextBytes * scale),
      jsonTextBytesSaved: Math.round((before.agedTextBytes - afterVacuumFull.agedTextBytes) * scale),
      jsonTextReductionPct: pctSaved(before.agedTextBytes, afterVacuumFull.agedTextBytes),
      pgTableBytesBefore: Math.round(before.tableBytes * scale),
      pgTableBytesAfterVacuumFull: Math.round(afterVacuumFull.tableBytes * scale),
      pgTableBytesSaved: Math.round((before.tableBytes - afterVacuumFull.tableBytes) * scale),
      pgTableReductionPct: pctSaved(before.tableBytes, afterVacuumFull.tableBytes),
      pgTotalRelationBytesBefore: Math.round(before.totalRelationBytes * scale),
      pgTotalRelationBytesAfterVacuumFull: Math.round(afterVacuumFull.totalRelationBytes * scale),
      pgTotalRelationBytesSaved: Math.round((before.totalRelationBytes - afterVacuumFull.totalRelationBytes) * scale),
      pgTotalRelationReductionPct: pctSaved(before.totalRelationBytes, afterVacuumFull.totalRelationBytes),
    };

    const idempotency = {
      secondRunStatus: secondRun.status,
      reSlimmedRows: secondRun.scanQueue ? secondRun.scanQueue.slimmed : -1,
      reCheckedRows: secondRun.scanQueue ? secondRun.scanQueue.checked : -1,
      rollupDeltaEvents: secondRollup.events - firstRollup.events,
      rollupDeltaTokens: secondRollup.tokens - firstRollup.tokens,
      rollupDeltaCostUsd: Number((secondRollup.costUsd - firstRollup.costUsd).toFixed(6)),
      rollupBucketsExactMatch: JSON.stringify(firstRun.dailyRollup.buckets) === JSON.stringify(secondRun.dailyRollup.buckets),
      tmpSecondRunRemoved: secondRun.tmpSweep ? secondRun.tmpSweep.removed.length : -1,
      telemetrySecondRunRotated: secondRun.telemetry ? secondRun.telemetry.files.filter((f) => f.rotated).length : -1,
    };

    const controls = {
      freshRowsUntouched: before.freshColumnBytes === afterVacuumFull.freshColumnBytes
        && before.freshTextBytes === afterVacuumFull.freshTextBytes
        && Boolean(sampleFresh && sampleFresh.result_json && sampleFresh.result_json.slimVersion === undefined && sampleFresh.result_json.rawFiles),
      agedSummaryPreserved: Boolean(
        sampleSlimmed && sampleSlimmed.result_json && sampleSlimmed.result_json.slimVersion === 1
        && sampleSlimmed.result_json.verdict === 'BLOCKED' && sampleSlimmed.result_json.grade === 'C'
        && typeof sampleSlimmed.result_json.score === 'number' && sampleSlimmed.result_json.blockingCount >= 3
        && sampleSlimmed.result_json.commitSha === sampleSlimmed.sha
        && Array.isArray(sampleSlimmed.result_json.topFindingIds) && sampleSlimmed.result_json.topFindingIds.length >= 3
        && !('rawFiles' in sampleSlimmed.result_json) && !('logs' in sampleSlimmed.result_json),
      ),
      dailyRollupExactCount: firstRollup.events === usageEvents + apiCalls,
      tmpSweeperControls: {
        removedCount: firstRun.tmpSweep.removed.length,
        keptCount: firstRun.tmpSweep.kept.length,
        skippedForeign: firstRun.tmpSweep.skippedForeign,
        bytesFreed: firstRun.tmpSweep.bytesFreed,
        foreignPreserved: fs.existsSync(fsBox.foreignDir),
        symlinkOutsidePreserved: fs.existsSync(fsBox.outsideSentinel),
      },
      telemetryRotationControls: {
        oversizedRotated: Boolean(firstRun.telemetry.files[0] && firstRun.telemetry.files[0].rotated),
        oversizedOriginalBytes: firstRun.telemetry.files[0] ? firstRun.telemetry.files[0].originalBytes : 0,
        oversizedCompressedBytes: firstRun.telemetry.files[0] ? firstRun.telemetry.files[0].compressedBytes : 0,
        oversizedTruncatedToZero: fs.statSync(fsBox.oversizedTel).size === 0,
        archiveRoundTripOk,
        smallUntouched: Boolean(firstRun.telemetry.files[1] && !firstRun.telemetry.files[1].rotated && fs.statSync(fsBox.smallTel).size > 0),
        absentHandledCleanly: Boolean(firstRun.telemetry.files[2] && firstRun.telemetry.files[2].status === 'ok' && firstRun.telemetry.files[2].reason === 'absent'),
      },
    };

    const allOk = firstRun.status === 'PASSED' && totalSlimmed === agedScans
      && per1000.jsonTextReductionPct >= 80 && per1000.pgColumnReductionPct >= 80
      && idempotency.reSlimmedRows === 0 && idempotency.rollupDeltaEvents === 0
      && idempotency.rollupDeltaTokens === 0 && idempotency.rollupBucketsExactMatch
      && controls.freshRowsUntouched && controls.agedSummaryPreserved && controls.dailyRollupExactCount
      && controls.tmpSweeperControls.removedCount === 3 && controls.tmpSweeperControls.keptCount === 2
      && controls.tmpSweeperControls.foreignPreserved && controls.tmpSweeperControls.symlinkOutsidePreserved
      && controls.telemetryRotationControls.oversizedRotated && controls.telemetryRotationControls.archiveRoundTripOk
      && controls.telemetryRotationControls.smallUntouched && controls.telemetryRotationControls.absentHandledCleanly;

    const report = {
      status: allOk ? 'PASSED' : 'BLOCKED',
      planRow: 'GT-4.2',
      measuredAt: now.toISOString(),
      postgres: { clusterMode, version: verRow ? verRow.version : 'unknown', migrationsApplied: Array.isArray(mig.applied) ? mig.applied.length : 0 },
      workload: { agedScans, freshControlScans: freshScans, slimAgeThresholdDays: ageDays, usageEventsInWindow: usageEvents, apiCallsInWindow: apiCalls, batchesExecuted: batches, totalChecked, totalSlimmed },
      storage: { before, afterSlimBeforeVacuumFull: afterBeforeVacuum, afterSlimAfterVacuumFull: afterVacuumFull, per1000Scans: per1000 },
      dailyRollup: { bucketCount: firstRun.dailyRollup.bucketCount, totalEventsRolledUp: firstRollup.events, totalTokensRolledUp: firstRollup.tokens, totalCostUsdRolledUp: firstRollup.costUsd, skippedRows: firstRun.dailyRollup.skippedRows },
      idempotency,
      controls,
    };
    return { exitCode: allOk ? 0 : 1, report };
  } finally {
    if (adapter && typeof adapter.close === 'function') await adapter.close();
    await closePools();
    if (fsBox && fsBox.sandbox) fs.rmSync(fsBox.sandbox, { recursive: true, force: true });
    if (pg && pg.available) pg.stop();
  }
}

if (require.main === module) {
  measureHotRowSlim().then(({ exitCode, report }) => {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exit(exitCode);
  }).catch((err) => {
    process.stderr.write(`measure-hot-row-slim: ${err && err.message ? err.message : String(err)}\n`);
    process.exit(2);
  });
}

module.exports = { buildRealisticScanResult, measureHotRowSlim };

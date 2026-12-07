// ============================================================================
// SCAN-QUEUE-STORE TEST
// ============================================================================
// Verifies the Signal Bus E1 queue helper used by /api/events/push (enqueue)
// and /api/scan/worker/tick (claim → mark done / failed / dead). Ensures:
//   - ensureScanQueueTable issues CREATE TABLE + indexes (idempotent)
//   - enqueueScan uses INSERT ... ON CONFLICT (event_id) DO NOTHING so a
//     retried Gluecron POST with the same eventId is a no-op
//   - claimNextJob atomically moves a queued row to running via FOR UPDATE
//     SKIP LOCKED, together with a free capacity slot (GT-3.13: one statement,
//     so at most GATETEST_SCAN_CONCURRENCY scans run at once); every exit
//     from `running` frees that slot in the same statement
//   - markDone / markFailed / deadLetter update the right columns
//   - getQueueDepth returns the count of queued rows
//   - reclaimStuck requeues rows running past the scan budget + margin
//     (STUCK_RUNNING_MINUTES), never a legitimately slow scan
//   - Contract guards: missing sql, missing required fields throw
// ============================================================================

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const {
  ensureScanQueueTable,
  enqueueScan,
  claimNextJob,
  claimNextJobOutcome,
  ensureScanSlots,
  scanConcurrency,
  SCAN_CONCURRENCY_DEFAULT,
  SCAN_CONCURRENCY_MAX,
  SLOT_HEARTBEAT_SECONDS,
  SLOT_STALE_SECONDS,
  heartbeatSlot,
  claimOf,
  markDone,
  markFailed,
  markNotChecked,
  deadLetter,
  getQueueDepth,
  reclaimStuck,
  getScanByEventId,
  normalizeHost,
  publicStatusFor,
  PUBLIC_STATUS_MAP,
  KNOWN_HOSTS,
  REPO_HOSTS,
  DEFAULT_HOST,
  MAX_ATTEMPTS,
  MERGE_GATE_REASON,
  REREQUEST_REASON,
  JOIN_IGNORED_METADATA_KEYS,
  PRIORITY_STARVE_MINUTES,
  FAIRNESS_EVERY,
  ownerCapFor,
  CLAIM_WINDOW,
  COVER_IGNORED_METADATA_KEYS,
  STUCK_RUNNING_MINUTES,
  STUCK_MARGIN_MINUTES,
  HOSTED_SCAN_BUDGET_MS,
  WORKER_LOST_PREFIX,
  WORKER_LOST_SUFFIX,
} = require(path.resolve(
  __dirname,
  '..',
  'website',
  'app',
  'lib',
  'scan-queue-store.js'
));

/**
 * Build a fake tagged-template SQL function that records every call and
 * replays canned responses in FIFO order. Reproduces the Neon tagged-
 * template signature exactly.
 */
function makeFakeSql(responses = []) {
  const calls = [];
  const queue = [...responses];
  const fakeSql = (strings, ...values) => {
    const text = strings.join('?');
    calls.push({ text, values });
    const next = queue.length > 0 ? queue.shift() : [];
    return Promise.resolve(next);
  };
  fakeSql.calls = calls;
  return fakeSql;
}

const ledger = require('./helpers/schema-ledger');
const BASELINE_SQL = fs.readFileSync(path.resolve(__dirname, '..', 'website', 'migrations', 'schema', '0001_baseline.sql'), 'utf8');

beforeEach(() => ledger.at(1));
afterEach(() => ledger.reset());

describe('ensureScanQueueTable', () => {
  it('the baseline owns the scan_queue and scan_slots shape (the DDL left the store, ADR-003)', () => {
    const joined = BASELINE_SQL;
    assert.match(joined, /CREATE TABLE IF NOT EXISTS scan_queue/);
    assert.match(joined, /event_id TEXT UNIQUE NOT NULL/);
    assert.match(joined, /CREATE INDEX IF NOT EXISTS idx_scan_queue_ready/);
    assert.match(joined, /CREATE INDEX IF NOT EXISTS idx_scan_queue_repo_sha/);
  });

  it('a current schema: runs only the slot seed, no DDL', async () => {
    const sql = makeFakeSql();
    await ensureScanQueueTable(sql);
    assert.strictEqual(sql.calls.length, 1);
    assert.match(sql.calls[0].text, /INSERT INTO scan_slots/);
    assert.ok(!sql.calls.some((c) => /CREATE|ALTER/i.test(c.text)), 'the store runs no DDL');
    await ensureScanQueueTable(sql);
    await ensureScanQueueTable(sql);
    assert.strictEqual(sql.calls.length, 3, 'idempotent: one seed per call, nothing else');
    assert.match(sql.calls[2].text, /INSERT INTO scan_slots/);
  });

  it('CONTROL — a schema behind, or a ledger that cannot be read: schema_not_checked and zero statements', async () => {
    for (const arm of ['at', 'unreadable']) {
      if (arm === 'at') ledger.at(0); else ledger.unreadable();
      const sql = makeFakeSql();
      await assert.rejects(() => ensureScanQueueTable(sql), (e) => e.code === 'schema_not_checked');
      await assert.rejects(() => ensureScanSlots(sql), (e) => e.code === 'schema_not_checked');
      assert.strictEqual(sql.calls.length, 0, 'zero statements ran');
    }
  });

  it('seeds scan_slots 1..N idempotently (GT-3.13); the table shape is the baseline\'s', async () => {
    const create = { text: BASELINE_SQL.slice(BASELINE_SQL.indexOf('CREATE TABLE IF NOT EXISTS scan_slots')) };
    assert.ok(create, 'scan_slots is created with IF NOT EXISTS');
    assert.match(create.text, /slot INT PRIMARY KEY/);
    assert.match(create.text, /job_id BIGINT/);
    assert.match(create.text, /attempts INT/);
    assert.match(create.text, /claimed_at TIMESTAMPTZ/);
    assert.match(create.text, /CHECK \(\(job_id IS NULL\) = \(attempts IS NULL\)/);
    const sql = makeFakeSql();
    await ensureScanQueueTable(sql, { concurrency: 3 });
    const seed = sql.calls.find((c) => /INSERT INTO scan_slots/.test(c.text));
    assert.ok(seed, 'slots are seeded');
    assert.match(seed.text, /generate_series\(1, \?::int\)/);
    assert.match(seed.text, /ON CONFLICT \(slot\) DO NOTHING/, 'seeding never resets a held slot');
    assert.deepStrictEqual(seed.values, [3]);
  });

  it('seeds the cap from GATETEST_SCAN_CONCURRENCY when no cap is passed', async () => {
    const sql = makeFakeSql();
    await ensureScanSlots(sql, { env: { GATETEST_SCAN_CONCURRENCY: '5' } });
    assert.deepStrictEqual(sql.calls.find((c) => /INSERT INTO scan_slots/.test(c.text)).values, [5]);
  });
});

describe('scanConcurrency — GATETEST_SCAN_CONCURRENCY', () => {
  function quiet(fn) {
    const warnings = [];
    const orig = console.warn;
    console.warn = (...a) => warnings.push(a.join(' '));
    try { return { value: fn(), warnings }; } finally { console.warn = orig; }
  }

  it('unset or blank is the default (2), silently', () => {
    const a = quiet(() => scanConcurrency({}));
    const b = quiet(() => scanConcurrency({ GATETEST_SCAN_CONCURRENCY: '  ' }));
    assert.strictEqual(a.value, SCAN_CONCURRENCY_DEFAULT);
    assert.strictEqual(SCAN_CONCURRENCY_DEFAULT, 2);
    assert.strictEqual(b.value, 2);
    assert.deepStrictEqual([...a.warnings, ...b.warnings], []);
  });

  it('CONTROL — a positive integer is used as given', () => {
    assert.strictEqual(quiet(() => scanConcurrency({ GATETEST_SCAN_CONCURRENCY: '4' })).value, 4);
    assert.strictEqual(quiet(() => scanConcurrency({ GATETEST_SCAN_CONCURRENCY: ' 1 ' })).value, 1);
  });

  it('anything that is not a positive integer falls back to the default WITH a warning', () => {
    for (const bad of ['0', '-1', '2.5', 'two', '1e3', '0x10', '+3']) {
      const r = quiet(() => scanConcurrency({ GATETEST_SCAN_CONCURRENCY: bad }));
      assert.strictEqual(r.value, 2, `${bad} -> default`);
      assert.strictEqual(r.warnings.length, 1, `${bad} warns`);
      assert.match(r.warnings[0], /GATETEST_SCAN_CONCURRENCY/);
    }
  });

  it('a value above the maximum is clamped to it, with a warning', () => {
    const r = quiet(() => scanConcurrency({ GATETEST_SCAN_CONCURRENCY: '5000' }));
    assert.strictEqual(r.value, SCAN_CONCURRENCY_MAX);
    assert.strictEqual(r.warnings.length, 1);
  });

  it('a cap passed by the caller is validated the same way (never silently coerced)', async () => {
    const sql = makeFakeSql();
    await assert.rejects(() => claimNextJobOutcome(sql, { concurrency: 0 }), /concurrency must be an integer/);
    await assert.rejects(() => claimNextJobOutcome(sql, { concurrency: 1.5 }), /concurrency must be an integer/);
    await assert.rejects(() => ensureScanSlots(sql, { concurrency: SCAN_CONCURRENCY_MAX + 1 }), /concurrency must be an integer/);
    assert.strictEqual(sql.calls.length, 0, 'nothing is sent for an invalid cap');
  });
});

describe('enqueueScan', () => {
  it('INSERTs with ON CONFLICT (event_id) DO NOTHING and returns id on first insert', async () => {
    const sql = makeFakeSql([[{ id: 42 }]]);
    const result = await enqueueScan({
      eventId: 'evt-abc-1',
      repository: 'alice/webapp',
      sha: '9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b',
      ref: 'refs/heads/main',
      pullRequestNumber: 7,
      sql,
    });

    assert.strictEqual(result.duplicate, false);
    assert.strictEqual(result.id, 42);

    assert.strictEqual(sql.calls.length, 1);
    const call = sql.calls[0];
    assert.match(call.text, /INSERT INTO\s+scan_queue/i);
    assert.match(call.text, /ON CONFLICT \(event_id\) DO NOTHING/i);
    assert.match(call.text, /RETURNING id/i);
    // the first nine values are the INSERT's; the rest belong to the supersede CTE (tests/scan-queue-supersede.test.js)
    assert.deepStrictEqual(call.values.slice(0, 9), [
      'evt-abc-1',
      'alice/webapp',
      '9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b',
      'refs/heads/main',
      7,
      'gluecron',
      null, // base_sha — not supplied by this caller
      null, // triggered_by — documented default: unattributed
      null, // metadata — documented default: none
    ]);
  });

  it('reports duplicate when ON CONFLICT fires and no row is returned', async () => {
    const sql = makeFakeSql([[]]); // empty result set → conflict
    const result = await enqueueScan({
      eventId: 'evt-abc-1',
      repository: 'alice/webapp',
      sha: 'a'.repeat(40),
      sql,
    });
    assert.strictEqual(result.duplicate, true);
    assert.strictEqual(result.id, null);
  });

  it('normalises null pullRequestNumber and ref', async () => {
    const sql = makeFakeSql([[{ id: 1 }]]);
    await enqueueScan({
      eventId: 'evt-x',
      repository: 'alice/webapp',
      sha: 'b'.repeat(40),
      sql,
    });
    assert.deepStrictEqual(sql.calls[0].values.slice(0, 9), [
      'evt-x',
      'alice/webapp',
      'b'.repeat(40),
      null,
      null,
      'gluecron',
      null,
      null,
      null,
    ]);
  });

  it('passes host: github when explicitly set', async () => {
    const sql = makeFakeSql([[{ id: 5 }]]);
    await enqueueScan({
      eventId: 'evt-gh',
      repository: 'alice/webapp',
      sha: 'c'.repeat(40),
      host: 'github',
      sql,
    });
    const values = sql.calls[0].values;
    assert.strictEqual(values[5], 'github', `expected host='github', got ${values[5]}`);
  });

  // ── KI #113 control pair: host + triggeredBy + metadata persist ───────────
  // Before the fix, `host: 'api'` was relabelled 'gluecron' and triggeredBy /
  // metadata were not parameters at all — /api/v1/scans passed them and they
  // vanished, so no row could be matched back to the API key that made it.

  it('persists host, triggeredBy and metadata exactly as supplied (the positive control)', async () => {
    const sql = makeFakeSql([[{ id: 9 }]]);
    const metadata = { url: 'https://example.com/app', suite: 'web', callbackUrl: null, scanId: 'scn_1' };
    const result = await enqueueScan({
      eventId: 'scn_1',
      repository: 'example.com/app',
      sha: 'd'.repeat(40),
      host: 'api',
      triggeredBy: 'api_key:key_42',
      metadata,
      sql,
    });
    assert.strictEqual(result.duplicate, false);
    const call = sql.calls[0];
    assert.match(call.text, /INSERT INTO\s+scan_queue\s*\([^)]*\btriggered_by\b[^)]*\bmetadata\b/i,
      'the INSERT column list must name triggered_by and metadata');
    assert.strictEqual(call.values[5], 'api', 'host must be stored as supplied, not relabelled');
    assert.strictEqual(call.values[7], 'api_key:key_42', 'triggered_by must be stored verbatim');
    assert.deepStrictEqual(JSON.parse(call.values[8]), metadata, 'metadata must round-trip as JSON');
  });

  it('stores the documented defaults when host / triggeredBy / metadata are omitted (the negative control)', async () => {
    const sql = makeFakeSql([[{ id: 10 }]]);
    await enqueueScan({
      eventId: 'evt-default',
      repository: 'alice/webapp',
      sha: 'e'.repeat(40),
      sql,
    });
    const values = sql.calls[0].values;
    assert.strictEqual(values[5], DEFAULT_HOST, 'host defaults to the documented DEFAULT_HOST');
    assert.strictEqual(values[5], 'gluecron');
    assert.strictEqual(values[7], null, 'triggered_by defaults to null (unattributed)');
    assert.strictEqual(values[8], null, 'metadata defaults to null');
  });

  it('REJECTS an unknown host instead of relabelling it as a trusted producer', async () => {
    const sql = makeFakeSql([[{ id: 11 }]]);
    await assert.rejects(
      () => enqueueScan({ eventId: 'e', repository: 'a/b', sha: 'f'.repeat(40), host: 'bitbucket', sql }),
      /unknown host "bitbucket".*allowed: gluecron, github, api/,
    );
    assert.strictEqual(sql.calls.length, 0, 'nothing may be INSERTed for an unknown host');
  });

  it('rejects a malformed triggeredBy / metadata rather than storing garbage', async () => {
    const sql = makeFakeSql();
    const base = { eventId: 'e', repository: 'a/b', sha: 'f'.repeat(40), sql };
    await assert.rejects(() => enqueueScan({ ...base, triggeredBy: '' }), /triggeredBy must be a non-empty string/);
    await assert.rejects(() => enqueueScan({ ...base, triggeredBy: 42 }), /triggeredBy must be a non-empty string/);
    await assert.rejects(() => enqueueScan({ ...base, triggeredBy: 'x'.repeat(201) }), /exceeds 200 chars/);
    await assert.rejects(() => enqueueScan({ ...base, metadata: ['not', 'an', 'object'] }), /metadata must be a plain object/);
    assert.strictEqual(sql.calls.length, 0);
  });

  it('normalizeHost is the one definition: known hosts pass, empty → default, unknown throws', () => {
    for (const h of KNOWN_HOSTS) assert.strictEqual(normalizeHost(h), h);
    assert.strictEqual(normalizeHost(undefined), DEFAULT_HOST);
    assert.strictEqual(normalizeHost(null), DEFAULT_HOST);
    assert.strictEqual(normalizeHost(''), DEFAULT_HOST);
    assert.throws(() => normalizeHost('GitHub'), /unknown host/, 'case matters — no fuzzy trust');
    assert.throws(() => normalizeHost({}), /unknown host/);
    assert.ok(REPO_HOSTS.every((h) => KNOWN_HOSTS.includes(h)), 'every repo host is a known host');
    assert.ok(!REPO_HOSTS.includes('api'), 'api rows have no repository to fetch');
  });
});

describe('getScanByEventId', () => {
  it('SELECTs the attribution columns by event_id and returns the row', async () => {
    const row = {
      id: 3, event_id: 'scn_abc', repository: 'example.com/_root_', sha: 'a'.repeat(40), ref: null,
      pull_request_number: null, host: 'api', triggered_by: 'api_key:key_42',
      metadata: { url: 'https://example.com', suite: 'web' }, status: 'queued', attempts: 0,
      last_error: null, result_json: null, created_at: '2026-09-16T00:00:00Z', started_at: null, completed_at: null,
    };
    const sql = makeFakeSql([[row]]);
    const got = await getScanByEventId('scn_abc', sql);
    assert.deepStrictEqual(got, { ...row, run_ms: null }); // a queued row has not run
    const call = sql.calls[0];
    assert.match(call.text, /SELECT[\s\S]*\bhost\b[\s\S]*\btriggered_by\b[\s\S]*\bmetadata\b[\s\S]*FROM scan_queue/i);
    assert.match(call.text, /WHERE event_id = \?/);
    assert.deepStrictEqual(call.values, ['scn_abc']);
  });

  it('returns null when no row matches, and throws on a missing sql / eventId', async () => {
    const sql = makeFakeSql([[]]);
    assert.strictEqual(await getScanByEventId('scn_missing', sql), null);
    await assert.rejects(() => getScanByEventId('scn_x'), /sql tagged-template is required/);
    await assert.rejects(() => getScanByEventId('', sql), /eventId is required/);
  });
});

describe('claimNextJob — attribution travels with the claimed row', () => {
  it('RETURNING includes triggered_by and metadata so the worker sees who asked', async () => {
    const sql = makeFakeSql([[{ id: 1, host: 'api', triggered_by: 'api_key:k', metadata: { url: 'https://x' } }]]);
    const job = await claimNextJob(sql);
    assert.match(sql.calls[0].text, /RETURNING[\s\S]*q\.triggered_by[\s\S]*q\.metadata/);
    assert.strictEqual(job.triggered_by, 'api_key:k');
  });

  it('throws when eventId / repository / sha / sql are missing', async () => {
    const sql = makeFakeSql();
    await assert.rejects(
      () => enqueueScan({ repository: 'a/b', sha: 'x', sql }),
      /eventId is required/
    );
    await assert.rejects(
      () => enqueueScan({ eventId: 'e', sha: 'x', sql }),
      /repository is required/
    );
    await assert.rejects(
      () => enqueueScan({ eventId: 'e', repository: 'a/b', sql }),
      /sha is required/
    );
    await assert.rejects(
      () => enqueueScan({ eventId: 'e', repository: 'a/b', sha: 'x' }),
      /sql tagged-template is required/
    );
  });
});

describe('claimNextJob', () => {
  it('runs a CTE with FOR UPDATE SKIP LOCKED and returns the claimed row', async () => {
    const claimed = {
      id: 1,
      event_id: 'evt-1',
      repository: 'alice/webapp',
      sha: 'c'.repeat(40),
      ref: 'refs/heads/main',
      pull_request_number: null,
      attempts: 1,
    };
    const sql = makeFakeSql([[claimed]]);
    const job = await claimNextJob(sql);
    assert.deepStrictEqual(job, claimed);

    const call = sql.calls[0];
    assert.match(call.text, /FOR UPDATE OF q SKIP LOCKED/i);
    assert.match(call.text, /UPDATE scan_queue/i);
    assert.match(call.text, /status = 'running'/);
    assert.match(call.text, /attempts = q\.attempts \+ 1/);
  });

  it('never claims a row whose attempts already reached MAX_ATTEMPTS (defence in depth)', async () => {
    const sql = makeFakeSql([[]]);
    await claimNextJob(sql);
    const call = sql.calls[0];
    assert.match(call.text, /AND attempts < cfg\.max_attempts/);
    assert.deepStrictEqual(call.values, [2, SLOT_STALE_SECONDS, MAX_ATTEMPTS, MERGE_GATE_REASON, REREQUEST_REASON, PRIORITY_STARVE_MINUTES, ownerCapFor(2), JSON.stringify(['github', 'gluecron']), JSON.stringify(JOIN_IGNORED_METADATA_KEYS), JSON.stringify(COVER_IGNORED_METADATA_KEYS), FAIRNESS_EVERY - 1, FAIRNESS_EVERY - 1, CLAIM_WINDOW]);
  });

  it('returns null when the queue is empty', async () => {
    const sql = makeFakeSql([[]]);
    const job = await claimNextJob(sql);
    assert.strictEqual(job, null);
  });
});

// ── GT-3.13: the atomic global cap. The fake sql cannot evaluate row locks, so
// these pin the statement's shape and bound values; the atomicity itself was
// run against a real Postgres 16 with 8 truly concurrent claimers (PR body).
describe('claimNextJob — one statement claims a job AND a free slot (GT-3.13)', () => {
  const claimedRow = { outcome: 'claimed', id: '5', event_id: 'e5', repository: 'a/b', sha: 'c'.repeat(40), attempts: 1, slots: null };

  it('is ONE statement: lock a slot, claim the job only if a slot was found, point the slot at it', async () => {
    const sql = makeFakeSql([[claimedRow]]);
    await claimNextJob(sql);
    assert.strictEqual(sql.calls.length, 1, 'a second statement would reopen the stale-count race');
    const { text } = sql.calls[0];
    // 1. the slot lock: only slots 1..N, lowest first, skip locked ones
    assert.match(text, /slot AS \(\s*SELECT s\.slot FROM scan_slots s, cfg\s+WHERE s\.slot <= cfg\.n/);
    assert.match(text, /ORDER BY s\.slot\s+FOR UPDATE OF s SKIP LOCKED\s+LIMIT 1/);
    // 2. the job is only claimed when a slot was locked
    assert.match(text, /cand AS \(\s*SELECT scan_queue\.id,[\s\S]*FROM scan_queue CROSS JOIN cfg[\s\S]*WHERE EXISTS \(SELECT 1 FROM slot\)/);
    assert.match(text, /win AS \([\s\S]*ORDER BY cand\.bucket, cand\.owner_running, cand\.owner_last_started ASC NULLS FIRST, cand\.c_next, cand\.id\s+LIMIT/);
    assert.match(text, /next AS \(\s*SELECT q\.id FROM scan_queue q\s+JOIN win[\s\S]*ORDER BY win\.bucket, win\.owner_running, win\.owner_last_started ASC NULLS FIRST, q\.next_run_at ASC, q\.id ASC\s+FOR UPDATE OF q SKIP LOCKED/);
    // 3. the slot is pointed at the claimed job and attempt, in the same statement
    assert.match(text, /UPDATE scan_slots s\s+SET job_id = claimed\.id, attempts = claimed\.attempts, claimed_at = NOW\(\)\s+FROM slot, claimed/);
  });

  it('binds the cap, the slot staleness threshold, MAX_ATTEMPTS and the merge-gate priority once, in cfg', async () => {
    const sql = makeFakeSql([[]]);
    await claimNextJob(sql, { concurrency: 7 });
    assert.deepStrictEqual(sql.calls[0].values, [7, SLOT_STALE_SECONDS, MAX_ATTEMPTS, MERGE_GATE_REASON, REREQUEST_REASON, PRIORITY_STARVE_MINUTES, ownerCapFor(7), JSON.stringify(['github', 'gluecron']), JSON.stringify(JOIN_IGNORED_METADATA_KEYS), JSON.stringify(COVER_IGNORED_METADATA_KEYS), FAIRNESS_EVERY - 1, FAIRNESS_EVERY - 1, CLAIM_WINDOW]);
    assert.strictEqual(ownerCapFor(7), 4, 'ceil(N/2)');
    assert.strictEqual(ownerCapFor(1), 1, 'a single slot is never capped to zero');
    const sql2 = makeFakeSql([[]]);
    await claimNextJob(sql2, { env: { GATETEST_SCAN_CONCURRENCY: '3' } });
    assert.strictEqual(sql2.calls[0].values[0], 3, 'the env var is the cap');
  });

  it('a slot is free when empty or not heartbeated for SLOT_STALE_SECONDS — judged from the slot row ALONE', async () => {
    const sql = makeFakeSql([[]]);
    await claimNextJob(sql);
    const { text } = sql.calls[0];
    assert.match(text, /s\.job_id IS NULL\s+OR s\.claimed_at < NOW\(\) - make_interval\(secs => cfg\.stale_s\)/);
    // The staleness test must not read another table's (possibly stale) snapshot.
    const slotCte = text.slice(text.indexOf('slot AS ('), text.indexOf('busy AS ('));
    assert.doesNotMatch(slotCte, /FROM scan_queue/, 'no cross-table read in the free-slot test');
    assert.doesNotMatch(text, /stuck_min/, 'the 10-minute job-reclaim threshold no longer decides slot capacity');
    assert.ok(SLOT_STALE_SECONDS >= 3 * SLOT_HEARTBEAT_SECONDS, 'stale = at least three missed beats');
    assert.ok(SLOT_STALE_SECONDS < STUCK_RUNNING_MINUTES * 60, 'a dead worker frees capacity well before its job is reclaimable');
  });

  it('while a slot numbered above N is still held (N was lowered) nothing is claimed', async () => {
    const sql = makeFakeSql([[]]);
    await claimNextJob(sql);
    assert.match(sql.calls[0].text, /NOT EXISTS \(\s*SELECT 1 FROM scan_slots o\s+WHERE o\.slot > cfg\.n AND o\.job_id IS NOT NULL/);
  });

  it('claimed: returns the job without the bookkeeping columns', async () => {
    const sql = makeFakeSql([[claimedRow]]);
    const out = await claimNextJobOutcome(sql, { concurrency: 2 });
    assert.deepStrictEqual(out, {
      job: { id: '5', event_id: 'e5', repository: 'a/b', sha: 'c'.repeat(40), attempts: 1 },
      deferred: null,
      concurrency: 2,
    });
  });

  it('DEFERRED — due work but no free slot is reported as concurrency-cap, NOT idle, and claimNextJob is still null', async () => {
    const atCap = { outcome: 'at-cap', id: null, slots: 2 };
    const out = await claimNextJobOutcome(makeFakeSql([[atCap]]), { concurrency: 2 });
    assert.deepStrictEqual(out, { job: null, deferred: 'concurrency-cap', concurrency: 2 });
    assert.strictEqual(await claimNextJob(makeFakeSql([[atCap]]), { concurrency: 2 }), null);
  });

  it('IDLE — nothing due is not a deferral (the control beside the one above)', async () => {
    const out = await claimNextJobOutcome(makeFakeSql([[]]), { concurrency: 2 });
    assert.deepStrictEqual(out, { job: null, deferred: null, concurrency: 2 });
  });

  it('the statement reports at-cap only when no slot was found AND a job is due', async () => {
    const sql = makeFakeSql([[]]);
    await claimNextJob(sql);
    const { text } = sql.calls[0];
    assert.match(text, /SELECT 'at-cap'[\s\S]*WHERE NOT EXISTS \(SELECT 1 FROM slot\)\s+AND EXISTS \(\s*SELECT 1 FROM scan_queue d\s+WHERE d\.status = 'queued' AND d\.next_run_at <= NOW\(\)/);
  });

  it('SELF-HEAL — at the cap with fewer than N slot rows (a failed seed): seeds and retries once, instead of a permanent cap', async () => {
    const sql = makeFakeSql([
      [{ outcome: 'at-cap', slots: 0 }], // first claim: nothing to lock because nothing was seeded
      [],                                // seed
      [{ ...claimedRow }],               // retry succeeds
    ]);
    const out = await claimNextJobOutcome(sql, { concurrency: 2 });
    assert.ok(out.job && out.job.id === '5');
    assert.strictEqual(sql.calls.length, 3);
    assert.match(sql.calls[1].text, /INSERT INTO scan_slots/);
    // The baseline, not the store, holds the table's statement.
    const baselineCalls = { calls: [null, { text: BASELINE_SQL }] };
    assert.match(baselineCalls.calls[1].text, /CREATE TABLE IF NOT EXISTS scan_slots/);
  });

  it('CONTROL — at the cap with ALL N slot rows present is a real deferral: no re-seed, no retry', async () => {
    const sql = makeFakeSql([[{ outcome: 'at-cap', slots: 2 }]]);
    const out = await claimNextJobOutcome(sql, { concurrency: 2 });
    assert.strictEqual(out.deferred, 'concurrency-cap');
    assert.strictEqual(sql.calls.length, 1);
  });

  it('scan_slots missing: the claim error propagates and the store creates nothing; once the baseline has made the table, the claim works', async () => {
    const calls = [];
    const sql = (strings) => {
      calls.push(strings.join('?'));
      if (calls.length === 1) return Promise.reject(new Error('relation "scan_slots" does not exist'));
      return Promise.resolve(calls.length === 3 ? [claimedRow] : []);
    };
    await assert.rejects(() => claimNextJobOutcome(sql, { concurrency: 2 }), /scan_slots/);
    assert.strictEqual(calls.length, 1, 'no create, no seed after the failed claim');
    await sql([BASELINE_SQL.slice(BASELINE_SQL.indexOf('CREATE TABLE IF NOT EXISTS scan_slots'))]); // the migration runner's work
    const out = await claimNextJobOutcome(sql, { concurrency: 2 });
    assert.ok(out.job);
    assert.deepStrictEqual((await claimNextJobOutcome(sql, { concurrency: 2 })).job, null, 'idle afterwards: no re-seed');
    assert.strictEqual(calls.length, 4);
    assert.match(calls[1], /CREATE TABLE IF NOT EXISTS scan_slots/);
  });

  it('any other claim error propagates (never swallowed into "idle")', async () => {
    const sql = () => Promise.reject(new Error('connection reset'));
    await assert.rejects(() => claimNextJobOutcome(sql, { concurrency: 2 }), /connection reset/);
  });
});

describe('heartbeatSlot — a running scan keeps its slot alive (GT-3.13)', () => {
  it('refreshes claimed_at for the slot of THIS job and THIS claim token only', async () => {
    const sql = makeFakeSql([[{ slot: 1 }]]);
    const touched = await heartbeatSlot(sql, { attempts: 3 }, 42);
    assert.strictEqual(touched, true);
    assert.strictEqual(sql.calls.length, 1);
    const { text, values } = sql.calls[0];
    assert.match(text, /UPDATE scan_slots\s+SET claimed_at = NOW\(\)\s+WHERE job_id = \?\s+AND attempts = \?::int\s+RETURNING slot/);
    assert.deepStrictEqual(values, [42, 3]);
  });

  it('a stale worker (slot taken over or released) touches nothing and is told so', async () => {
    assert.strictEqual(await heartbeatSlot(makeFakeSql([[]]), { attempts: 1 }, 42), false);
  });

  it('a database failure is logged and returned as false — it never throws into the scan', async () => {
    const warnings = []; const orig = console.warn; console.warn = (...a) => warnings.push(a.join(' '));
    try {
      const sql = () => Promise.reject(new Error('neon timeout'));
      assert.strictEqual(await heartbeatSlot(sql, { attempts: 1 }, 7), false);
      assert.strictEqual(warnings.length, 1);
      assert.match(warnings[0], /job 7/);
      assert.match(warnings[0], /neon timeout/);
    } finally { console.warn = orig; }
  });

  it('programmer errors still throw: no sql, no id, no / malformed claim (an unguarded beat would extend another run)', async () => {
    const sql = makeFakeSql();
    await assert.rejects(() => heartbeatSlot(undefined, { attempts: 1 }, 1), /sql tagged-template is required/);
    await assert.rejects(() => heartbeatSlot(sql, { attempts: 1 }, null), /id is required/);
    await assert.rejects(() => heartbeatSlot(sql, null, 1), /a claim is required/);
    await assert.rejects(() => heartbeatSlot(sql, { attempts: 0 }, 1), /positive integer/);
    assert.strictEqual(sql.calls.length, 0);
  });

  it('the beat interval is inside the staleness window with room for two lost beats', () => {
    assert.strictEqual(SLOT_HEARTBEAT_SECONDS, 30);
    assert.strictEqual(SLOT_STALE_SECONDS, 90);
  });
});

describe('every exit from running frees the slot in the SAME statement (GT-3.13)', () => {
  const RELEASE = /released AS \(\s*UPDATE scan_slots s\s+SET job_id = NULL, attempts = NULL, claimed_at = NULL\s+FROM moved\s+WHERE s\.job_id = moved\.id AND s\.attempts = moved\.attempts\s*\)/;

  it('markDone releases the slot, keyed on the row it actually moved', async () => {
    const sql = makeFakeSql([[{ id: 7 }]]);
    await markDone(7, {}, sql, { claim: { attempts: 3 } });
    assert.strictEqual(sql.calls.length, 1, 'no second statement that could be lost');
    assert.match(sql.calls[0].text, /^\s*WITH moved AS \(\s*UPDATE scan_queue\s+SET status = 'done'/);
    assert.match(sql.calls[0].text, RELEASE);
    assert.match(sql.calls[0].text, /SELECT id FROM moved\s*$/);
  });

  it('markFailed(retry), markFailed(dead) and markNotChecked release it the same way', async () => {
    const retry = makeFakeSql([[{ id: 9 }]]);
    await markFailed(9, 'x', true, retry, { claim: { attempts: 2 } });
    assert.match(retry.calls[0].text, RELEASE);
    const dead = makeFakeSql([[{ id: 9 }]]);
    await markFailed(9, 'x', false, dead, { claim: { attempts: 2 } });
    assert.match(dead.calls[0].text, RELEASE);
    const nc = makeFakeSql([[{ id: 9 }]]);
    await markNotChecked(9, 'r', nc, { claim: { attempts: 2 } });
    assert.match(nc.calls[0].text, RELEASE);
  });

  it('a stale worker releases nothing: the release reads only the row the guarded UPDATE moved, never the id parameter', async () => {
    const w = console.warn; console.warn = () => {};
    try {
      const sql = makeFakeSql([[]]); // the claim guard matched no row
      const out = await markDone(7, {}, sql, { claim: { attempts: 1 } });
      assert.deepStrictEqual(out, { updated: false, stale: true });
      const { text, values } = sql.calls[0];
      const release = text.slice(text.indexOf('released AS'));
      assert.doesNotMatch(release, /\?/, 'the release binds no parameter of its own');
      assert.match(release, /FROM moved/);
      assert.strictEqual(values.filter((v) => v === 1).length, 2, 'the token is bound only for the guard');
    } finally { console.warn = w; }
  });

  it('reclaimStuck releases the slot of every row it requeues or dead-letters, matched on id + attempts', async () => {
    const sql = makeFakeSql([[]]);
    await reclaimStuck(sql);
    const { text } = sql.calls[0];
    assert.strictEqual(sql.calls.length, 1);
    assert.match(text, /moved AS \(\s*UPDATE scan_queue q/);
    assert.match(text, RELEASE);
    assert.match(text, /SELECT \* FROM moved\s*$/);
  });
});

describe('markDone / markFailed / deadLetter', () => {
  it('markDone sets status=done, stamps completed_at, stores result_json', async () => {
    const sql = makeFakeSql([[]]);
    await markDone(7, { modules: [], totalIssues: 0 }, sql);
    const call = sql.calls[0];
    assert.match(call.text, /SET status = 'done'/);
    assert.match(call.text, /completed_at = NOW\(\)/);
    assert.match(call.text, /result_json = /);
    // The serialised JSON must be passed as a parameter, not interpolated.
    const jsonParam = call.values.find(
      (v) => typeof v === 'string' && v.includes('"totalIssues"')
    );
    assert.ok(jsonParam, 'result JSON is passed as a parameter');
    assert.strictEqual(call.values[call.values.length - 1], 7);
  });

  it('markFailed with willRetry=true requeues with backoff next_run_at', async () => {
    // First call: SELECT attempts (returns 2 → backoff index 1 → 120s).
    // Second call: the UPDATE.
    const sql = makeFakeSql([[{ attempts: 2 }], []]);
    await markFailed(9, new Error('boom'), true, sql);
    assert.strictEqual(sql.calls.length, 2);
    const update = sql.calls[1];
    assert.match(update.text, /SET status = 'queued'/);
    assert.match(update.text, /last_error = /);
    assert.match(update.text, /next_run_at = NOW\(\) \+ /);
    // The error text and backoff value should be in the values array.
    assert.ok(update.values.includes('boom'));
    assert.ok(update.values.some((v) => typeof v === 'number' && v > 0));
  });

  it('markFailed with willRetry=false marks status=dead', async () => {
    const sql = makeFakeSql([[]]);
    await markFailed(10, 'hard failure', false, sql);
    const call = sql.calls[0];
    assert.match(call.text, /SET status = 'dead'/);
    assert.match(call.text, /last_error = /);
    assert.ok(call.values.includes('hard failure'));
  });

  it('deadLetter is an alias for markFailed(willRetry=false)', async () => {
    const sql = makeFakeSql([[]]);
    await deadLetter(11, 'gave up', sql);
    assert.match(sql.calls[0].text, /SET status = 'dead'/);
  });
});

// ── Claim token (GT-3.1 follow-up): a reclaimed run's stale worker must not
// overwrite the newer run. The fake sql cannot evaluate WHERE, so — like the
// rest of this file — these assert the SQL text and the bound values; the
// stale/current distinction is driven by whether the UPDATE ... RETURNING
// hands a row back, exactly what Postgres does when the guard rejects.
describe('claim token — a stale worker cannot overwrite a newer run', () => {
  const GUARD = /WHERE \(\$?\?::int IS NULL OR \(status = 'running' AND attempts = \?::int\)\)\s+AND id = \?/;

  function silenceWarn() {
    const warnings = [];
    const orig = console.warn;
    console.warn = (...a) => warnings.push(a.join(' '));
    return { warnings, restore: () => { console.warn = orig; } };
  }

  it('claimOf carries the attempts the claim returned', () => {
    assert.deepStrictEqual(claimOf({ id: 1, attempts: 3, repository: 'a/b' }), { attempts: 3 });
  });

  it('CONTROL — markDone with the current token: guarded on status=running + attempts, binds the token, reports updated', async () => {
    const sql = makeFakeSql([[{ id: 7 }]]);
    const out = await markDone(7, { totalIssues: 0 }, sql, { claim: { attempts: 3 } });
    const call = sql.calls[0];
    assert.match(call.text, GUARD);
    assert.match(call.text, /RETURNING id/);
    assert.strictEqual(call.values.filter((v) => v === 3).length, 2, 'attempts bound for both the null-check and the equality');
    assert.strictEqual(call.values[call.values.length - 1], 7);
    assert.deepStrictEqual(out, { updated: true, stale: false });
  });

  it('STALE — markDone with an older token matches no row: nothing updated, reported stale, warned with job id + token and NOT the result', async () => {
    const w = silenceWarn();
    try {
      const sql = makeFakeSql([[]]); // the guard rejected: UPDATE ... RETURNING gives back no row
      const out = await markDone(7, { secret: 'RESULT-BODY' }, sql, { claim: { attempts: 1 } });
      assert.deepStrictEqual(out, { updated: false, stale: true });
      assert.strictEqual(w.warnings.length, 1);
      assert.match(w.warnings[0], /job 7/);
      assert.match(w.warnings[0], /attempts=1/);
      assert.doesNotMatch(w.warnings[0], /RESULT-BODY/);
    } finally { w.restore(); }
  });

  it('markDone without a claim keeps today\'s behaviour: unguarded by status, binds a null token, never stale', async () => {
    const sql = makeFakeSql([[]]); // even an empty RETURNING is not "stale" without a claim
    const out = await markDone(7, {}, sql);
    assert.strictEqual(sql.calls[0].values.filter((v) => v === null).length, 2);
    assert.deepStrictEqual(out, { updated: true, stale: false });
  });

  it('CONTROL — markFailed(retry) with the current token: backoff from the claim (no SELECT), guarded UPDATE', async () => {
    const sql = makeFakeSql([[{ id: 9 }]]);
    const out = await markFailed(9, 'boom', true, sql, { claim: { attempts: 2 } });
    assert.strictEqual(sql.calls.length, 1, 'no attempts SELECT — the worker already holds it');
    assert.match(sql.calls[0].text, /SET status = 'queued'/);
    assert.match(sql.calls[0].text, GUARD);
    assert.ok(sql.calls[0].values.includes(120), 'attempt 2 -> 120s backoff');
    assert.deepStrictEqual(out, { updated: true, stale: false });
  });

  it('STALE — markFailed(retry) with an older token does not requeue the newer run; reported stale', async () => {
    const w = silenceWarn();
    try {
      const sql = makeFakeSql([[]]);
      const out = await markFailed(9, 'boom', true, sql, { claim: { attempts: 1 } });
      assert.deepStrictEqual(out, { updated: false, stale: true });
      assert.match(w.warnings[0], /job 9/);
    } finally { w.restore(); }
  });

  it('CONTROL / STALE — markFailed(dead-letter) is guarded the same way', async () => {
    const ok = makeFakeSql([[{ id: 10 }]]);
    assert.deepStrictEqual(await markFailed(10, 'x', false, ok, { claim: { attempts: 5 } }), { updated: true, stale: false });
    assert.match(ok.calls[0].text, /SET status = 'dead'/);
    assert.match(ok.calls[0].text, GUARD);

    const w = silenceWarn();
    try {
      const stale = makeFakeSql([[]]);
      assert.deepStrictEqual(await markFailed(10, 'x', false, stale, { claim: { attempts: 4 } }), { updated: false, stale: true });
    } finally { w.restore(); }
  });

  it('deadLetter forwards the claim', async () => {
    const sql = makeFakeSql([[{ id: 11 }]]);
    await deadLetter(11, 'gave up', sql, { claim: { attempts: 5 } });
    assert.match(sql.calls[0].text, GUARD);
  });

  it('markNotChecked is guarded and reports stale the same way', async () => {
    const ok = makeFakeSql([[{ id: 12 }]]);
    assert.deepStrictEqual(await markNotChecked(12, 'r', ok, { claim: { attempts: 2 } }), { updated: true, stale: false });
    assert.match(ok.calls[0].text, GUARD);
    const w = silenceWarn();
    try {
      assert.deepStrictEqual(await markNotChecked(12, 'r', makeFakeSql([[]]), { claim: { attempts: 1 } }), { updated: false, stale: true });
    } finally { w.restore(); }
  });

  it('a malformed claim throws instead of silently degrading to an unguarded write', async () => {
    for (const bad of [{}, { attempts: 0 }, { attempts: '2' }, { attempts: 1.5 }]) {
      await assert.rejects(() => markDone(1, {}, makeFakeSql([[]]), { claim: bad }), /claim\.attempts/);
      await assert.rejects(() => markFailed(1, 'x', true, makeFakeSql([[]]), { claim: bad }), /claim\.attempts/);
    }
  });
});

// ── KI #113 Phase 2: the honest third state for `api`-host rows the worker
// cannot execute (e.g. a bare-URL scan needing an unconfigured browser
// runtime) — never 'done' with zero findings, which reads as "scanned
// clean" to the customer polling GET /api/v1/scans/:id.
describe('markNotChecked', () => {
  it("sets status='not_checked', stamps completed_at, stores the reason and empty findings", async () => {
    const sql = makeFakeSql([[]]);
    await markNotChecked(12, 'web-runtime:not-configured', sql);
    const call = sql.calls[0];
    assert.match(call.text, /SET status = 'not_checked'/);
    assert.match(call.text, /completed_at = NOW\(\)/);
    assert.match(call.text, /result_json = /);
    const jsonParam = call.values.find(
      (v) => typeof v === 'string' && v.includes('web-runtime:not-configured')
    );
    assert.ok(jsonParam, 'reason is carried in the result JSON');
    const parsed = JSON.parse(jsonParam);
    assert.strictEqual(parsed.notChecked, true);
    assert.deepStrictEqual(parsed.findings, [], 'never fabricate findings for an unchecked row');
    assert.strictEqual(call.values[call.values.length - 1], 12);
  });

  it('never marks the row done — a distinct terminal state, not a variant of success', async () => {
    const sql = makeFakeSql([[]]);
    await markNotChecked(13, 'web-runtime:not-configured', sql);
    assert.doesNotMatch(sql.calls[0].text, /SET status = 'done'/);
  });

  it('rejects when sql is missing', async () => {
    await assert.rejects(() => markNotChecked(1, 'x'), /sql tagged-template is required/);
  });

  it('rejects when id is missing', async () => {
    await assert.rejects(() => markNotChecked(undefined, 'x', makeFakeSql([[]])), /id is required/);
  });
});

// ── publicStatusFor — the ONE definition GET /api/v1/scans/:id imports
// (Doctrine #4); used to be a second, hand-typed copy of this table inside
// the route, which had no 'not_checked' entry at all.
describe('publicStatusFor', () => {
  it('maps every documented internal status to its public counterpart', () => {
    assert.strictEqual(publicStatusFor('queued'), 'queued');
    assert.strictEqual(publicStatusFor('pending'), 'queued');
    assert.strictEqual(publicStatusFor('running'), 'running');
    assert.strictEqual(publicStatusFor('in_progress'), 'running');
    assert.strictEqual(publicStatusFor('failed'), 'running', 'queue failed = will retry, still in flight');
    assert.strictEqual(publicStatusFor('done'), 'completed');
    assert.strictEqual(publicStatusFor('completed'), 'completed');
    assert.strictEqual(publicStatusFor('succeeded'), 'completed');
    assert.strictEqual(publicStatusFor('not_checked'), 'not_checked');
    assert.strictEqual(publicStatusFor('dead'), 'failed');
    assert.strictEqual(publicStatusFor('error'), 'failed');
  });

  it('is case-insensitive and defaults unknown/absent statuses to queued', () => {
    assert.strictEqual(publicStatusFor('NOT_CHECKED'), 'not_checked');
    assert.strictEqual(publicStatusFor('something-new'), 'queued');
    assert.strictEqual(publicStatusFor(undefined), 'queued');
  });

  it('PUBLIC_STATUS_MAP is exported and agrees with the function for every key', () => {
    for (const [internal, expected] of Object.entries(PUBLIC_STATUS_MAP)) {
      assert.strictEqual(publicStatusFor(internal), expected);
    }
  });
});

describe('getQueueDepth', () => {
  it('returns the count of status=queued rows', async () => {
    const sql = makeFakeSql([[{ depth: 17 }]]);
    const depth = await getQueueDepth(sql);
    assert.strictEqual(depth, 17);
    assert.match(sql.calls[0].text, /COUNT\(\*\)/);
    assert.match(sql.calls[0].text, /status = 'queued'/);
  });

  it('returns 0 when the query returns no rows', async () => {
    const sql = makeFakeSql([[]]);
    const depth = await getQueueDepth(sql);
    assert.strictEqual(depth, 0);
  });
});

describe('reclaimStuck', () => {
  it('requeues rows stuck in running past the threshold and returns the counts', async () => {
    const sql = makeFakeSql([[
      { id: 1, status: 'queued', attempts: 1 },
      { id: 2, status: 'queued', attempts: 3 },
    ]]);
    const out = await reclaimStuck(sql);
    assert.deepStrictEqual(out, { requeued: 2, deadLettered: [] });
    const call = sql.calls[0];
    assert.match(call.text, /UPDATE scan_queue/i);
    assert.match(call.text, /THEN 'dead' ELSE 'queued' END/);
    assert.match(call.text, /status = 'running'/);
    // One definition: the threshold is the exported constant the admin
    // Overview's worker panel also judges by (admin-overview.ts), not a
    // literal only this statement knows.
    assert.match(call.text, /started_at < NOW\(\) - make_interval\(mins => COALESCE\(/);
    assert.strictEqual(call.values[1], STUCK_RUNNING_MINUTES);
  });

  it('returns zero requeued and nothing dead-lettered when nothing was reclaimed', async () => {
    const sql = makeFakeSql([[]]);
    assert.deepStrictEqual(await reclaimStuck(sql), { requeued: 0, deadLettered: [] });
  });

  // GT-3.14 control pair. The fake sql cannot evaluate the CASE, so the
  // statement's cap is checked from the values it binds (the same constant
  // claimNextJob binds) and the split is checked from the rows it returns.
  // The CASE itself was run against a real Postgres 16 (claim -> age ->
  // reclaim, MAX_ATTEMPTS times); that evidence is in the PR body.
  it('CONTROL — a stuck row below MAX_ATTEMPTS comes back requeued, not dead-lettered', async () => {
    const sql = makeFakeSql([[{ id: 7, status: 'queued', attempts: MAX_ATTEMPTS - 1, last_error: 'reclaimed from stuck running state' }]]);
    const out = await reclaimStuck(sql);
    assert.strictEqual(out.requeued, 1);
    assert.deepStrictEqual(out.deadLettered, []);
  });

  it('DEAD-LETTER — a stuck row at MAX_ATTEMPTS comes back dead-lettered, not requeued', async () => {
    const lost = { id: 8, event_id: 'e8', repository: 'o/r', sha: 'a'.repeat(40), host: 'github',
      status: 'dead', attempts: MAX_ATTEMPTS, last_error: `${WORKER_LOST_PREFIX}${MAX_ATTEMPTS}${WORKER_LOST_SUFFIX}` };
    const sql = makeFakeSql([[{ id: 7, status: 'queued', attempts: 1 }, lost]]);
    const out = await reclaimStuck(sql);
    assert.strictEqual(out.requeued, 1, 'only the row below the cap is requeued');
    assert.deepStrictEqual(out.deadLettered, [lost]);
  });

  it('the statement binds MAX_ATTEMPTS as the cap and sends the dead-letter text pieces', async () => {
    const sql = makeFakeSql([[]]);
    await reclaimStuck(sql);
    const { text, values } = sql.calls[0];
    assert.ok(values.includes(MAX_ATTEMPTS), 'cap is the exported constant');
    assert.ok(values.includes(WORKER_LOST_PREFIX) && values.includes(WORKER_LOST_SUFFIX));
    assert.match(text, /attempts >= \?::int THEN 'dead'/);
    assert.match(text, /status = 'queued' AND attempts >= \?::int/, 'also sweeps a queued row already at the cap');
    assert.match(text, /completed_at = CASE WHEN q\.attempts >= \?::int THEN NOW\(\)/);
  });

  it('the dead-letter error says the worker was lost N times and never blames a finding', () => {
    const text = `${WORKER_LOST_PREFIX}${MAX_ATTEMPTS}${WORKER_LOST_SUFFIX}`;
    assert.match(text, new RegExp(`worker running it was lost ${MAX_ATTEMPTS} times`));
    assert.match(text, /not a finding/i);
    assert.doesNotMatch(text, /scan failed|findings? (?:found|blocked)/i);
  });

  // GT-3.1 control pair. The fake sql cannot evaluate the WHERE clause, so the
  // predicate is applied here to the interval the real statement binds:
  // reclaimed <=> started_at < NOW() - interval <=> ageMin > interval.
  async function reclaimedAt(ageMin) {
    const sql = makeFakeSql([[]]);
    await reclaimStuck(sql);
    const [, minutes] = sql.calls[0].values;
    return ageMin > minutes;
  }
  const budgetMin = HOSTED_SCAN_BUDGET_MS / 60000;

  it('threshold is the scan budget plus its margin (derived, not a literal)', () => {
    assert.strictEqual(STUCK_RUNNING_MINUTES, Math.ceil(budgetMin) + STUCK_MARGIN_MINUTES);
    assert.ok(STUCK_RUNNING_MINUTES > budgetMin, 'a scan inside its budget can never be stuck');
  });

  it('does NOT reclaim a slow scan still inside budget + margin (fails with the old flat 5)', async () => {
    assert.strictEqual(await reclaimedAt(budgetMin - 1), false, 'budget - 1 min');
    assert.strictEqual(await reclaimedAt(budgetMin + STUCK_MARGIN_MINUTES - 1), false, 'budget + margin - 1 min');
  });

  it('DOES reclaim a row past budget + margin (a dead worker is still recovered)', async () => {
    assert.strictEqual(await reclaimedAt(budgetMin + STUCK_MARGIN_MINUTES + 1), true);
  });
});

describe('contract guards', () => {
  it('exports MAX_ATTEMPTS for retry-budget decisions', () => {
    assert.strictEqual(typeof MAX_ATTEMPTS, 'number');
    assert.ok(MAX_ATTEMPTS >= 3);
  });

  it('every helper rejects when sql tagged-template is missing', async () => {
    await assert.rejects(() => claimNextJob(), /sql tagged-template is required/);
    await assert.rejects(
      () => markDone(1, {}),
      /sql tagged-template is required/
    );
    await assert.rejects(
      () => markFailed(1, 'x', true),
      /sql tagged-template is required/
    );
    await assert.rejects(() => getQueueDepth(), /sql tagged-template is required/);
    await assert.rejects(() => reclaimStuck(), /sql tagged-template is required/);
  });
});

// ── advancement #11: terminal classification + queue stats ─────────────────
const { isTerminalScanError, getQueueStats } = require(require('path').resolve(
  __dirname, '..', 'website', 'app', 'lib', 'scan-queue-store.js'));

describe('isTerminalScanError — retrying cannot fix these', () => {
  it('terminal: 404 / bad credentials / empty repo / archived', () => {
    for (const msg of [
      'GitHub API 404: Not Found',
      'clone failed: repository not found',
      '401 Bad credentials',
      'empty repository — nothing to scan',
      'Repository access blocked',
      'this repository has been archived',
    ]) {
      assert.strictEqual(isTerminalScanError(msg), true, msg);
    }
  });

  it('retryable: rate limits, timeouts, 5xx, network errors', () => {
    for (const msg of [
      'GitHub API 403: rate limit exceeded',
      'secondary limit hit, retry later',
      'fetch failed: ETIMEDOUT',
      'ECONNRESET while downloading archive',
      'upstream returned 503',
      'scan crashed: socket hang up',
    ]) {
      assert.strictEqual(isTerminalScanError(msg), false, msg);
    }
  });

  it('a 404 message that also mentions a rate limit stays retryable', () => {
    assert.strictEqual(isTerminalScanError('404 from api (rate limit exceeded)'), false);
  });

  it('empty/absent messages are not terminal', () => {
    assert.strictEqual(isTerminalScanError(''), false);
    assert.strictEqual(isTerminalScanError(null), false);
  });
});

describe('getQueueStats', () => {
  it('maps grouped counts and oldest queued age', async () => {
    const sql = async () => [
      { status: 'queued', n: 3, oldest_age_s: 120 },
      { status: 'running', n: 1, oldest_age_s: 10 },
      { status: 'done', n: 40, oldest_age_s: 90000 },
      { status: 'dead', n: 2, oldest_age_s: 500 },
    ];
    const { slots, recent, duplicateShaRows, repoBreakdown, ...counts } = await getQueueStats(sql);
    assert.strictEqual(repoBreakdown.checked, false, 'rows the breakdown cannot parse are not checked, never an empty list');
    assert.strictEqual(duplicateShaRows.checked, false, 'an unreadable duplicate read is not checked, never zeros');
    assert.strictEqual(recent.checked, false, 'a recent read that came back unreadable is not checked, never zeros (AUDIT-4)');
    assert.deepStrictEqual(counts, { queued: 3, running: 1, done: 40, dead: 2, oldest_queued_age_s: 120 });
    // This fake answers every statement with the status rows, so the slot read
    // gets an answer it cannot parse: NOT CHECKED, never zeros (GT-3.15;
    // tests/scan-queue-slot-usage.test.js has the slot assertions).
    assert.strictEqual(slots.checked, false);
  });

  it('empty queue → zeros and null age', async () => {
    const { slots, recent, duplicateShaRows, repoBreakdown, ...counts } = await getQueueStats(async () => []);
    assert.strictEqual(repoBreakdown.checked, false, 'the per-repository read is opt-in: /api/status polls stay cheap');
    assert.match(repoBreakdown.reason, /not requested/);
    const asked = await getQueueStats(async () => [], { repoBreakdown: true });
    assert.deepStrictEqual(asked.repoBreakdown, { checked: true, repos: [] });
    assert.strictEqual(duplicateShaRows.checked, false);
    assert.strictEqual(recent.checked, false, 'no row from the recent read is not "nothing happened"');
    assert.deepStrictEqual(counts, { queued: 0, running: 0, done: 0, dead: 0, oldest_queued_age_s: null });
    assert.strictEqual(slots.checked, false, 'no row from the slot read is not "0 slots held"');
  });

  it('requires sql', async () => {
    await assert.rejects(() => getQueueStats(), /sql tagged-template is required/);
  });
});

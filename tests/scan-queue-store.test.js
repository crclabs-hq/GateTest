// ============================================================================
// SCAN-QUEUE-STORE TEST
// ============================================================================
// Verifies the Signal Bus E1 queue helper used by /api/events/push (enqueue)
// and /api/scan/worker/tick (claim → mark done / failed / dead). Ensures:
//   - ensureScanQueueTable issues CREATE TABLE + indexes (idempotent)
//   - enqueueScan uses INSERT ... ON CONFLICT (event_id) DO NOTHING so a
//     retried Gluecron POST with the same eventId is a no-op
//   - claimNextJob atomically moves a queued row to running via FOR UPDATE
//     SKIP LOCKED
//   - markDone / markFailed / deadLetter update the right columns
//   - getQueueDepth returns the count of queued rows
//   - reclaimStuck requeues rows running past the scan budget + margin
//     (STUCK_RUNNING_MINUTES), never a legitimately slow scan
//   - Contract guards: missing sql, missing required fields throw
// ============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('path');

const {
  ensureScanQueueTable,
  enqueueScan,
  claimNextJob,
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

describe('ensureScanQueueTable', () => {
  it('issues CREATE TABLE IF NOT EXISTS plus both indexes', async () => {
    const sql = makeFakeSql();
    await ensureScanQueueTable(sql);

    const joined = sql.calls.map((c) => c.text).join('\n');
    assert.match(joined, /CREATE TABLE IF NOT EXISTS scan_queue/);
    assert.match(joined, /event_id TEXT UNIQUE NOT NULL/);
    assert.match(joined, /CREATE INDEX IF NOT EXISTS idx_scan_queue_ready/);
    assert.match(joined, /CREATE INDEX IF NOT EXISTS idx_scan_queue_repo_sha/);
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
    assert.deepStrictEqual(call.values, [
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
    assert.deepStrictEqual(sql.calls[0].values, [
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
    assert.deepStrictEqual(got, row);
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
    assert.match(call.text, /FOR UPDATE SKIP LOCKED/i);
    assert.match(call.text, /UPDATE scan_queue/i);
    assert.match(call.text, /status = 'running'/);
    assert.match(call.text, /attempts = q\.attempts \+ 1/);
  });

  it('never claims a row whose attempts already reached MAX_ATTEMPTS (defence in depth)', async () => {
    const sql = makeFakeSql([[]]);
    await claimNextJob(sql);
    const call = sql.calls[0];
    assert.match(call.text, /AND attempts < \?::int/);
    assert.deepStrictEqual(call.values, [MAX_ATTEMPTS]);
  });

  it('returns null when the queue is empty', async () => {
    const sql = makeFakeSql([[]]);
    const job = await claimNextJob(sql);
    assert.strictEqual(job, null);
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
    assert.match(call.text, /started_at < NOW\(\) - make_interval\(mins => \?::int\)/);
    assert.strictEqual(call.values[0], STUCK_RUNNING_MINUTES);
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
    const [minutes] = sql.calls[0].values;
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
    const s = await getQueueStats(sql);
    assert.deepStrictEqual(s, { queued: 3, running: 1, done: 40, dead: 2, oldest_queued_age_s: 120 });
  });

  it('empty queue → zeros and null age', async () => {
    const s = await getQueueStats(async () => []);
    assert.deepStrictEqual(s, { queued: 0, running: 0, done: 0, dead: 0, oldest_queued_age_s: null });
  });

  it('requires sql', async () => {
    await assert.rejects(() => getQueueStats(), /sql tagged-template is required/);
  });
});

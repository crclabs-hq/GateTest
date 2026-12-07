'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');

const {
  DEFAULT_MAX_DIFF_FILES, MAX_TRAVERSAL_ENTRIES, REASON_EXCEEDS_LIMIT, REASON_FILE_LIST_UNAVAILABLE,
  extractDiffFileCount, extractJobDiffFileCount, evaluateDiffSizeBreaker,
} = require(path.resolve(__dirname, '..', 'src', 'core', 'diff-size-breaker.js'));
const { validatePushPayload, processPushEvent } = require(path.resolve(__dirname, '..', 'website', 'app', 'lib', 'events-push.js'));
const { enqueueScan, markNotChecked, DEFAULT_HOST } = require(path.resolve(__dirname, '..', 'website', 'app', 'lib', 'scan-queue-store.js'));
const { runWorkerTick, MAX_DIFF_FILES } = require(path.resolve(__dirname, '..', 'website', 'app', 'lib', 'scan-worker.js'));

const SECRET = 'test-emitter-secret-0123456789abcdef';
const SHA = 'a'.repeat(40);
const SQL = () => [];
const makeFiles = (n, prefix = 'src/file-') => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}.js`);
const hmac = (body) => 'sha256=' + crypto.createHmac('sha256', SECRET).update(body).digest('hex');
const makePushBody = (over = {}) => ({
  eventId: '11111111-2222-3333-4444-555555555555', eventType: 'push.received',
  repository: 'alice/webapp', sha: SHA, ref: 'refs/heads/main', pullRequestNumber: null,
  emittedAt: '2026-12-07T06:00:00Z', ...over,
});

function makeFakeSql(responses = [[]]) {
  const calls = [];
  const fn = async (strings, ...values) => {
    calls.push({ text: strings.join('?'), values });
    return responses[Math.min(calls.length - 1, responses.length - 1)];
  };
  fn.calls = calls;
  return fn;
}

function makeQueueDouble(nextJob, { staleNotChecked = false } = {}) {
  const calls = { markDone: [], markFailed: [], markNotChecked: [] };
  return {
    calls,
    reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
    claimNextJob: async () => nextJob,
    markDone: async (id, result, _sql, opts) => { calls.markDone.push({ id, result, opts }); return { updated: true, stale: false }; },
    markFailed: async (id, err, willRetry, _sql, opts) => { calls.markFailed.push({ id, err, willRetry, opts }); return { updated: true, stale: false }; },
    markNotChecked: async (id, reason, _sql, opts) => {
      calls.markNotChecked.push({ id, reason, opts });
      return staleNotChecked ? { updated: false, stale: true } : { updated: true, stale: false };
    },
  };
}

function makeContinuousDouble() {
  const calls = { findActiveByRepo: 0, checkAiAllowance: 0, recordAiSpend: 0 };
  return {
    calls,
    findActiveByRepo: async () => { calls.findActiveByRepo += 1; return { stripe_subscription_id: 'sub_123' }; },
    checkAiAllowance: async () => { calls.checkAiAllowance += 1; return { allowed: true, remainingUsd: 9 }; },
    recordAiSpend: async () => { calls.recordAiSpend += 1; },
  };
}

describe('GT-F.65: MAX_DIFF_FILES diff-size circuit breaker', () => {
  it('Control 1: <= MAX_DIFF_FILES (0, 5, exact boundary 20) is ALLOWED and not held', () => {
    assert.strictEqual(MAX_DIFF_FILES, 20);
    assert.strictEqual(DEFAULT_MAX_DIFF_FILES, 20);
    for (const n of [0, 5, 20]) {
      const ex = extractDiffFileCount({ files: makeFiles(n) });
      assert.deepStrictEqual(ex, { diffFileCount: n, source: 'files' });
      assert.deepStrictEqual(evaluateDiffSizeBreaker(ex.diffFileCount), { held: false, status: 'ALLOWED', diffFileCount: n, maxDiffFiles: 20 });
    }
    const viaExplicit = extractDiffFileCount({ changed_files: 20 });
    assert.strictEqual(viaExplicit.diffFileCount, 20);
    assert.strictEqual(evaluateDiffSizeBreaker(viaExplicit.diffFileCount).held, false);
  });

  it('Control 2: > MAX_DIFF_FILES (files=21, commits=21, diff_files=25) is HELD with structured NOT CHECKED reason', () => {
    const cases = [
      { label: 'files array (21)', payload: { files: makeFiles(21) }, count: 21, source: 'files' },
      {
        label: 'commits added/modified/removed (21 unique)',
        payload: {
          commits: [
            { added: makeFiles(8, 'a/'), modified: makeFiles(7, 'm/'), removed: [] },
            { added: ['a/1.js'], modified: makeFiles(6, 'r/'), removed: ['m/1.js'] },
          ],
        },
        count: 21,
        source: 'commits',
      },
      { label: 'explicit diff_files (25)', payload: { diff_files: 25 }, count: 25, source: 'diff_files' },
    ];
    for (const c of cases) {
      const info = extractDiffFileCount(c.payload);
      assert.strictEqual(info.diffFileCount, c.count, c.label);
      assert.strictEqual(info.source, c.source, c.label);
      const dec = evaluateDiffSizeBreaker(info.diffFileCount);
      assert.strictEqual(dec.held, true, c.label);
      assert.strictEqual(dec.status, 'NOT CHECKED', c.label);
      assert.strictEqual(dec.reason, REASON_EXCEEDS_LIMIT, c.label);
      assert.strictEqual(dec.diffFileCount, c.count, c.label);
      assert.strictEqual(dec.maxDiffFiles, 20, c.label);
      assert.match(dec.detail, new RegExp(`${c.count}.*20`));
    }
  });

  it('Control 3: deduplication across 25 commits, malformed counts, and DoS traversal caps', () => {
    const commits25 = Array.from({ length: 25 }, () => ({ added: ['src/a.js'], modified: ['src/b.js', 'src/a.js'], removed: ['src/c.js'] }));
    const deduped = extractDiffFileCount({ commits: commits25 });
    assert.deepStrictEqual(deduped, { diffFileCount: 3, source: 'commits' });
    assert.strictEqual(evaluateDiffSizeBreaker(deduped.diffFileCount).held, false);
    assert.strictEqual(extractDiffFileCount({ files: [{ filename: 'a.js' }, { path: 'a.js' }, { path: 'b.js' }] }).diffFileCount, 2);

    for (const bad of [-1, -25, NaN, Infinity, -Infinity, 21.5, '25', true, {}, []]) {
      assert.strictEqual(extractDiffFileCount({ diff_files: bad, changed_files: bad }).diffFileCount, null);
      const dec = evaluateDiffSizeBreaker(bad);
      assert.strictEqual(dec.held, false);
      assert.strictEqual(dec.status, 'UNKNOWN');
      assert.strictEqual(dec.reason, REASON_FILE_LIST_UNAVAILABLE);
    }

    const huge = extractDiffFileCount({ files: makeFiles(MAX_TRAVERSAL_ENTRIES + 500) });
    assert.strictEqual(huge.truncated, true);
    assert.strictEqual(huge.diffFileCount, MAX_TRAVERSAL_ENTRIES);
    assert.strictEqual(evaluateDiffSizeBreaker(huge.diffFileCount).held, true);
  });

  it('Control 4: missing file list returns honest diff_file_list_unavailable without fabricating 0', async () => {
    for (const payload of [{}, { commits: [] }, { commits: [{ id: SHA, message: 'msg' }] }, null]) {
      assert.strictEqual(extractDiffFileCount(payload).diffFileCount, null);
      const dec = evaluateDiffSizeBreaker(null);
      assert.strictEqual(dec.held, false);
      assert.strictEqual(dec.status, 'UNKNOWN');
      assert.strictEqual(dec.reason, REASON_FILE_LIST_UNAVAILABLE);
      assert.strictEqual(dec.diffFileCount, null);
    }
    const validated = validatePushPayload(makePushBody());
    assert.strictEqual(validated.ok, true);
    assert.strictEqual('diffFileCount' in validated.payload, false);

    const enqCalls = [];
    const raw = JSON.stringify(makePushBody());
    const res = await processPushEvent({
      rawBody: raw, signatureHeader: hmac(raw), env: { MERJAX_EMITTER_SECRET: SECRET }, sql: SQL,
      queueStore: { getQueueDepth: async () => 0, enqueueScan: async (a) => { enqCalls.push(a); return { duplicate: false, id: 1 }; } },
    });
    assert.strictEqual(res.status, 202);
    assert.strictEqual(enqCalls[0].diffFiles, undefined);
    assert.strictEqual(enqCalls[0].metadata.diffFiles, undefined);
  });

  it('Control 5: end-to-end push intake -> queue store -> runWorkerTick holds >20 and runs <=20 normally', async () => {
    const enqArgs = [];
    const bigRaw = JSON.stringify(makePushBody({ files: makeFiles(21) }));
    const bigRes = await processPushEvent({
      rawBody: bigRaw, signatureHeader: hmac(bigRaw), env: { MERJAX_EMITTER_SECRET: SECRET }, sql: SQL,
      queueStore: { getQueueDepth: async () => 0, enqueueScan: async (a) => { enqArgs.push(a); return { duplicate: false, id: 101 }; } },
    });
    assert.strictEqual(bigRes.status, 202);
    assert.strictEqual(enqArgs[0].diffFiles, 21);
    assert.strictEqual(enqArgs[0].metadata.diffFiles, 21);

    const enqSql = makeFakeSql([[{ id: 101 }]]);
    await enqueueScan({ eventId: 'evt-big', repository: 'alice/webapp', sha: SHA, diffFiles: 21, sql: enqSql });
    assert.ok(enqSql.calls[0].values.find((v) => typeof v === 'string' && v.includes('"diffFiles":21')));

    const ncSql = makeFakeSql([[{ id: 101 }]]);
    await markNotChecked(101, REASON_EXCEEDS_LIMIT, ncSql, {
      claim: { attempts: 1 },
      detail: { held: true, diffFileCount: 21, maxDiffFiles: 20, notChecked: false, findings: ['x'] },
    });
    const ncJson = JSON.parse(ncSql.calls[0].values.find((v) => typeof v === 'string' && v.includes(REASON_EXCEEDS_LIMIT)));
    assert.strictEqual(ncJson.notChecked, true);
    assert.deepStrictEqual(ncJson.findings, []);
    assert.strictEqual(ncJson.held, true);
    assert.strictEqual(ncJson.diffFileCount, 21);

    const heldJob = { id: 101, event_id: 'evt-big', repository: 'alice/webapp', sha: SHA, ref: 'refs/heads/main', host: DEFAULT_HOST, attempts: 1, metadata: enqArgs[0].metadata };
    const heldQs = makeQueueDouble(heldJob);
    const heldCs = makeContinuousDouble();
    let heldScanCalls = 0;
    let heldCallbackCalls = 0;
    const heldTick = await runWorkerTick({
      sql: SQL, queueStore: heldQs, continuousStore: heldCs,
      runScan: async () => { heldScanCalls += 1; return { status: 'complete', modules: [], totalIssues: 0 }; },
      sendCallback: async () => { heldCallbackCalls += 1; return { delivery: 'delivered' }; },
    });
    assert.strictEqual(heldTick.ok, true);
    assert.strictEqual(heldTick.held, true);
    assert.strictEqual(heldTick.notChecked, true);
    assert.strictEqual(heldTick.status, 'NOT CHECKED');
    assert.strictEqual(heldTick.reason, REASON_EXCEEDS_LIMIT);
    assert.strictEqual(heldTick.diffFileCount, 21);
    assert.strictEqual(heldTick.maxDiffFiles, 20);
    assert.strictEqual(heldScanCalls, 0);
    assert.strictEqual(heldCs.calls.findActiveByRepo + heldCs.calls.checkAiAllowance, 0);
    assert.strictEqual(heldCallbackCalls, 0);
    assert.strictEqual(heldQs.calls.markNotChecked.length, 1);
    assert.strictEqual(heldQs.calls.markNotChecked[0].opts.detail.diffFileCount, 21);
    assert.strictEqual(heldQs.calls.markDone.length, 0);

    const okJob = { id: 102, event_id: 'evt-ok', repository: 'alice/webapp', sha: SHA, ref: 'refs/heads/main', host: DEFAULT_HOST, attempts: 1, metadata: { diffFiles: 20 } };
    const okQs = makeQueueDouble(okJob);
    let okScanCalls = 0;
    const okTick = await runWorkerTick({
      sql: SQL, queueStore: okQs,
      runScan: async () => { okScanCalls += 1; return { status: 'complete', modules: [], totalModules: 1, completedModules: 1, totalIssues: 0, totalFixed: 0, duration: 10 }; },
      sendCallback: async () => ({ delivery: 'delivered' }),
    });
    assert.strictEqual(okTick.ok, true);
    assert.strictEqual(okTick.ran, 102);
    assert.strictEqual(okTick.held, undefined);
    assert.strictEqual(okScanCalls, 1);
    assert.strictEqual(okQs.calls.markDone.length, 1);
    assert.strictEqual(okQs.calls.markNotChecked.length, 0);

    const staleQs = makeQueueDouble({ ...heldJob, id: 103, diff_files: 25 }, { staleNotChecked: true });
    const staleTick = await runWorkerTick({
      sql: SQL, queueStore: staleQs,
      runScan: async () => { throw new Error('must not run'); },
      sendCallback: async () => { throw new Error('must not call back'); },
    });
    assert.strictEqual(staleTick.stale, true);
    assert.strictEqual(staleTick.held, undefined);
    assert.strictEqual(extractJobDiffFileCount({ diff_files: 25 }, null).diffFileCount, 25);
  });
});

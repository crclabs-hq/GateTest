'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');

const {
  DEFAULT_MAX_DIFF_FILES, MAX_TRAVERSAL_ENTRIES, MAX_COMMITS_TRAVERSED,
  REASON_EXCEEDS_LIMIT, REASON_FILE_LIST_UNAVAILABLE, REASON_FILE_LIST_TRUNCATED,
  extractDiffFileCount, extractJobDiffFileCount, evaluateDiffSizeBreaker, buildHeldScanResult,
} = require(path.resolve(__dirname, '..', 'src', 'core', 'diff-size-breaker.js'));
const { validatePushPayload, processPushEvent } = require(path.resolve(__dirname, '..', 'website', 'app', 'lib', 'events-push.js'));
const { enqueueScan, markNotChecked, DEFAULT_HOST, JOIN_IGNORED_METADATA_KEYS, COVER_IGNORED_METADATA_KEYS } = require(path.resolve(__dirname, '..', 'website', 'app', 'lib', 'scan-queue-store.js'));
const { runWorkerTick, MAX_DIFF_FILES } = require(path.resolve(__dirname, '..', 'website', 'app', 'lib', 'scan-worker.js'));
const { computeGateVerdict } = require(path.resolve(__dirname, '..', 'website', 'app', 'lib', 'gate-verdict.js'));

const SECRET = 'test-emitter-secret-0123456789abcdef', SHA = 'a'.repeat(40), SQL = () => [];
const makeFiles = (n, p = 'src/file-') => Array.from({ length: n }, (_, i) => `${p}${i + 1}.js`);
const hmac = (body) => 'sha256=' + crypto.createHmac('sha256', SECRET).update(body).digest('hex');
const okScanResult = () => ({ status: 'complete', modules: [], totalModules: 1, completedModules: 1, totalIssues: 0, totalFixed: 0, duration: 10 });
const makePushBody = (over = {}) => ({ eventId: '11111111-2222-3333-4444-555555555555', eventType: 'push.received', repository: 'alice/webapp', sha: SHA, ref: 'refs/heads/main', pullRequestNumber: null, emittedAt: '2026-12-07T06:00:00Z', ...over });
const makeJob = (over = {}) => ({ id: 101, event_id: 'evt-big', repository: 'alice/webapp', sha: SHA, ref: 'refs/heads/main', host: DEFAULT_HOST, attempts: 1, ...over });
const makeFakeSql = (responses = [[]]) => {
  const calls = [];
  const fn = async (strings, ...values) => { calls.push({ text: strings.join('?'), values }); return responses[Math.min(calls.length - 1, responses.length - 1)]; };
  fn.calls = calls;
  return fn;
};

function makeQueueDouble(nextJob, { staleNotChecked = false, throwNotChecked = null, omitNotChecked = false } = {}) {
  const calls = { markDone: [], markFailed: [], markNotChecked: [], recordCallbackDelivery: [] };
  const qs = {
    calls,
    reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
    claimNextJob: async () => nextJob,
    markDone: async (id, result, _sql, opts) => { calls.markDone.push({ id, result, opts }); return { updated: true, stale: false }; },
    markFailed: async (id, err, willRetry, _sql, opts) => { calls.markFailed.push({ id, err, willRetry, opts }); return { updated: true, stale: false }; },
    recordCallbackDelivery: async (id, delivery) => { calls.recordCallbackDelivery.push({ id, delivery }); },
  };
  if (!omitNotChecked) qs.markNotChecked = async (id, reason, _sql, opts) => {
    calls.markNotChecked.push({ id, reason, opts });
    if (throwNotChecked) throw throwNotChecked;
    return staleNotChecked ? { updated: false, stale: true } : { updated: true, stale: false };
  };
  return qs;
}

function makeContinuousDouble({ active = true, allowed = true } = {}) {
  const calls = { findActiveByRepo: 0, checkAiAllowance: 0, recordAiSpend: 0 };
  return {
    calls,
    findActiveByRepo: async () => { calls.findActiveByRepo += 1; return active ? { stripe_subscription_id: 'sub_123' } : null; },
    checkAiAllowance: async () => { calls.checkAiAllowance += 1; return { allowed, remainingUsd: allowed ? 9 : 0 }; },
    recordAiSpend: async () => { calls.recordAiSpend += 1; },
  };
}

async function runTick(job, { queueOpts, continuousOpts = {}, sendCallback } = {}) {
  const qs = makeQueueDouble(job, queueOpts), cs = continuousOpts === null ? undefined : makeContinuousDouble(continuousOpts);
  const tiers = [], cbArgs = [];
  const tick = await runWorkerTick({
    sql: SQL, queueStore: qs, continuousStore: cs,
    runScan: async (_u, t) => { tiers.push(t); return okScanResult(); },
    sendCallback: sendCallback || (async (a) => { cbArgs.push(a); return { delivery: 'delivered', status: 200 }; }),
  });
  return { tick, qs, cs, tiers, cbArgs };
}

describe('GT-F.65: MAX_DIFF_FILES diff-size circuit breaker', () => {
  it('Control 1: <= MAX_DIFF_FILES (0, 5, 20) ALLOWED; > 20 HELD with structured NOT CHECKED reason', () => {
    assert.strictEqual(MAX_DIFF_FILES, 20);
    assert.strictEqual(DEFAULT_MAX_DIFF_FILES, 20);
    for (const n of [0, 5, 20]) {
      const ex = extractDiffFileCount({ files: makeFiles(n) });
      assert.deepStrictEqual(ex, { diffFileCount: n, source: 'files' });
      assert.deepStrictEqual(evaluateDiffSizeBreaker(ex), { held: false, status: 'ALLOWED', diffFileCount: n, maxDiffFiles: 20 });
    }
    for (const c of [
      { payload: { files: makeFiles(21) }, count: 21, source: 'files' },
      { payload: { commits: [{ added: makeFiles(8, 'a/'), modified: makeFiles(7, 'm/'), removed: [] }, { added: ['a/1.js'], modified: makeFiles(6, 'r/'), removed: ['m/1.js'] }] }, count: 21, source: 'commits' },
      { payload: { diff_files: 25 }, count: 25, source: 'diff_files' },
    ]) {
      const info = extractDiffFileCount(c.payload);
      assert.deepStrictEqual(info, { diffFileCount: c.count, source: c.source });
      const dec = evaluateDiffSizeBreaker(info);
      assert.strictEqual(dec.held, true);
      assert.strictEqual(dec.status, 'NOT CHECKED');
      assert.strictEqual(dec.reason, REASON_EXCEEDS_LIMIT);
      assert.match(dec.detail, new RegExp(`${c.count}.*20`));
    }
  });

  it('Control 2: path normalization, deduplication, all-invalid commit arrays, and missing file list honesty', () => {
    assert.deepStrictEqual(extractDiffFileCount({ files: ['src/a.js', './src/a.js', 'src//a.js', 'src\\a.js', { filename: '  ', path: './src/a.js' }, { filename: '', path: ' ', name: 'src\\a.js' }] }), { diffFileCount: 1, source: 'files' });
    const commits25 = Array.from({ length: 25 }, () => ({ added: ['src/a.js'], modified: ['src/b.js', './src//a.js'], removed: ['src\\c.js'] }));
    assert.deepStrictEqual(extractDiffFileCount({ commits: commits25 }), { diffFileCount: 3, source: 'commits' });
    assert.deepStrictEqual(extractDiffFileCount({ commits: [{ added: [], modified: [], removed: [] }] }), { diffFileCount: 0, source: 'commits' });
    for (const bad of [{}, { files: ['', ' ', null, 123, {}] }, { commits: [] }, { commits: [{ id: SHA }] }, { commits: [{ added: ['', ' ', null, 123, {}] }] }, { commits: [{ added: [], modified: ['', null] }] }, null]) {
      assert.strictEqual(extractDiffFileCount(bad).diffFileCount, null);
    }
    for (const badVal of [-1, -25, NaN, Infinity, 21.5, '25', true, {}, []]) {
      assert.strictEqual(extractDiffFileCount({ diff_files: badVal }).diffFileCount, null);
      assert.strictEqual(evaluateDiffSizeBreaker(badVal).reason, REASON_FILE_LIST_UNAVAILABLE);
    }
  });

  it('Control 3: truncation bypass defenses (100k dups + 25 distinct, 500 empty commits + 25 files) NEVER return ALLOWED', async () => {
    const dupBypass = extractDiffFileCount({ files: [...Array(100000).fill('dup.js'), ...makeFiles(25)] });
    assert.deepStrictEqual(dupBypass, { diffFileCount: null, source: 'files', truncated: true });
    assert.strictEqual(evaluateDiffSizeBreaker(dupBypass).reason, REASON_FILE_LIST_TRUNCATED);

    const commitBypass = extractDiffFileCount({ commits: [...Array(MAX_COMMITS_TRAVERSED).fill({ added: [] }), { added: makeFiles(25) }] });
    assert.deepStrictEqual(commitBypass, { diffFileCount: null, source: 'commits', truncated: true });
    assert.strictEqual(evaluateDiffSizeBreaker(commitBypass).reason, REASON_FILE_LIST_TRUNCATED);

    const hugeDistinct = extractDiffFileCount({ files: makeFiles(MAX_TRAVERSAL_ENTRIES + 500) });
    assert.deepStrictEqual(hugeDistinct, { diffFileCount: MAX_TRAVERSAL_ENTRIES, source: 'files', truncated: true });
    assert.strictEqual(evaluateDiffSizeBreaker(hugeDistinct).reason, REASON_EXCEEDS_LIMIT);

    const enqCalls = [];
    const truncRaw = JSON.stringify(makePushBody({ files: [...Array(MAX_TRAVERSAL_ENTRIES + 10).fill('dup.js'), ...makeFiles(25)] }));
    const res = await processPushEvent({ rawBody: truncRaw, signatureHeader: hmac(truncRaw), env: { MERJAX_EMITTER_SECRET: SECRET }, sql: SQL, queueStore: { getQueueDepth: async () => 0, enqueueScan: async (a) => { enqCalls.push(a); return { duplicate: false, id: 9 }; } } });
    assert.strictEqual(res.status, 202);
    assert.strictEqual(enqCalls[0].diffFiles, undefined);
    assert.strictEqual(enqCalls[0].diffFilesTruncated, true);
    assert.strictEqual(enqCalls[0].metadata.diffFiles, undefined);
    assert.strictEqual(enqCalls[0].metadata.diffFilesTruncated, true);
  });

  it('Control 4: Continuous-only scoping — free, exhausted-allowance, and merge_gate >20 run deterministic; Continuous AI <=20 runs full; >20 holds + delivers terminal callback', async () => {
    for (const [id, meta, continuousOpts, expTier] of [
      [201, { diffFiles: 25 }, { active: false }, 'deterministic'],
      [202, { diffFiles: 25 }, { active: true, allowed: false }, 'deterministic'],
      [203, { diffFiles: 25, reason: 'merge_gate' }, { active: true, allowed: true }, 'deterministic'],
      [205, { diffFiles: 20 }, { active: true, allowed: true }, 'full'],
    ]) {
      const r = await runTick(makeJob({ id, metadata: meta }), { continuousOpts });
      assert.strictEqual(r.tick.ran, id);
      assert.deepStrictEqual(r.tiers, [expTier]);
      assert.strictEqual(r.qs.calls.markNotChecked.length, 0);
    }

    const held = await runTick(makeJob({ id: 204, metadata: { diffFiles: 21 } }), { continuousOpts: { active: true, allowed: true } });
    assert.deepStrictEqual([held.tick.ok, held.tick.held, held.tick.reason, held.tick.callback], [true, true, REASON_EXCEEDS_LIMIT, 'delivered']);
    assert.deepStrictEqual([held.tiers, held.cs.calls.findActiveByRepo, held.cs.calls.recordAiSpend, held.cbArgs.length], [[], 1, 0, 1]);
    assert.strictEqual(held.cbArgs[0].scanResult.status, 'not_checked');
    assert.strictEqual(held.qs.calls.recordCallbackDelivery[0].delivery.outcome, 'delivered');
    assert.match(computeGateVerdict(held.cbArgs[0].scanResult, 'strict').reason, /MAX_DIFF_FILES limit of 20/);
    assert.match(computeGateVerdict(buildHeldScanResult(evaluateDiffSizeBreaker({ diffFileCount: null, truncated: true }), { source: 'files' }), 'strict').reason, /truncated.*MAX_DIFF_FILES limit of 20/);
  });

  it('Control 5: fail-closed on markNotChecked failure/missing, stale guard, queue-store metadata & join coalescing', async () => {
    const errRun = await runTick(makeJob({ id: 301, metadata: { diffFiles: 25 } }), { queueOpts: { throwNotChecked: new Error('db write lost') } });
    assert.strictEqual(errRun.tick.ok, false);
    assert.strictEqual(errRun.tick.held, false);
    assert.match(errRun.tick.error, /db write lost/);
    assert.strictEqual(errRun.qs.calls.markFailed.length, 1);
    assert.strictEqual(errRun.cbArgs.length, 0);

    const missRun = await runTick(makeJob({ id: 302, metadata: { diffFiles: 25 } }), { queueOpts: { omitNotChecked: true } });
    assert.strictEqual(missRun.tick.ok, false);
    assert.strictEqual(missRun.qs.calls.markFailed.length, 1);

    const staleRun = await runTick(makeJob({ id: 303, diff_files: 25 }), { queueOpts: { staleNotChecked: true }, sendCallback: async () => { throw new Error('must not call back'); } });
    assert.strictEqual(staleRun.tick.stale, true);

    for (const k of ['diffFiles', 'diffFilesTruncated']) {
      assert.ok(JOIN_IGNORED_METADATA_KEYS.includes(k) && COVER_IGNORED_METADATA_KEYS.includes(k));
    }
    const stripJoin = (m) => Object.fromEntries(Object.entries(m).filter(([k]) => !JOIN_IGNORED_METADATA_KEYS.includes(k)));
    assert.deepStrictEqual(stripJoin({ eventId: 'e1', defaultBranch: 'main', reason: 'push', diffFiles: 25, diffFilesTruncated: true }), stripJoin({ eventId: 'e2', defaultBranch: 'main', reason: 'merge_gate' }));

    const enqSql = makeFakeSql([[{ id: 401 }]]), ncSql = makeFakeSql([[{ id: 401 }]]);
    await enqueueScan({ eventId: 'evt-big', repository: 'alice/webapp', sha: SHA, diffFiles: 21, sql: enqSql });
    assert.ok(enqSql.calls[0].values.find((v) => typeof v === 'string' && v.includes('"diffFiles":21')));
    await markNotChecked(401, REASON_EXCEEDS_LIMIT, ncSql, { claim: { attempts: 1 }, detail: { held: true, diffFileCount: 21, notChecked: false, findings: ['x'] } });
    const ncJson = JSON.parse(ncSql.calls[0].values.find((v) => typeof v === 'string' && v.includes(REASON_EXCEEDS_LIMIT)));
    assert.strictEqual(ncJson.notChecked, true);
    assert.deepStrictEqual(ncJson.findings, []);
    assert.strictEqual(validatePushPayload(makePushBody({ diff_files: 21 })).payload.diffFileCount, 21);
    assert.strictEqual(extractJobDiffFileCount({ diff_files: 25 }, null).diffFileCount, 25);
  });
});

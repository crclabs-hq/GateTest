'use strict';

// GT-F.65 / ROADMAP KI 34: end-to-end control pair through runWorkerTick for the Continuous-tier
// MAX_DIFF_FILES breaker: over-limit held with a reason, under-limit scans, unknown count says NOT CHECKED.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { REASON_EXCEEDS_LIMIT, REASON_FILE_LIST_UNAVAILABLE } = require(path.resolve(__dirname, '..', 'src', 'core', 'diff-size-breaker.js'));
const { runWorkerTick, MAX_DIFF_FILES } = require(path.resolve(__dirname, '..', 'website', 'app', 'lib', 'scan-worker.js'));

const SHA = 'b'.repeat(40);
const files = (n) => Array.from({ length: n }, (_, i) => `src/f${i}.js`);
const okScan = () => ({ status: 'complete', modules: [], totalModules: 1, completedModules: 1, totalIssues: 0, totalFixed: 0, duration: 1 });

async function tick(metadata) {
  const job = { id: 7, event_id: 'e7', repository: 'alice/webapp', sha: SHA, ref: 'refs/heads/main', host: 'github', attempts: 1, metadata };
  const done = [], held = [], tiers = [];
  const queueStore = {
    reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
    claimNextJob: async () => job,
    markDone: async (id, result) => { done.push(result); return { updated: true, stale: false }; },
    markFailed: async () => ({ updated: true, stale: false }),
    markNotChecked: async (id, reason, _s, opts) => { held.push({ reason, opts }); return { updated: true, stale: false }; },
    recordCallbackDelivery: async () => {},
  };
  const continuousStore = {
    findActiveByRepo: async () => ({ stripe_subscription_id: 'sub_1' }),
    checkAiAllowance: async () => ({ allowed: true, remainingUsd: 9 }),
    recordAiSpend: async () => {},
  };
  const out = await runWorkerTick({
    sql: () => [], queueStore, continuousStore,
    runScan: async (_u, t) => { tiers.push(t); return okScan(); },
    sendCallback: async () => ({ delivery: 'delivered', status: 200 }),
  });
  return { out, done, held, tiers };
}

describe('GT-F.65: continuous diff-size breaker enforced end to end', () => {
  it('over the limit: held with a NOT CHECKED reason, scan never runs', async () => {
    const r = await tick({ diffFiles: MAX_DIFF_FILES + 1 });
    assert.equal(r.tiers.length, 0);
    assert.equal(r.held.length, 1);
    assert.equal(r.held[0].reason, REASON_EXCEEDS_LIMIT);
    assert.equal(r.out.held, true);
    assert.equal(r.out.notChecked, true);
  });

  it('at the limit: scans on the full tier, nothing held', async () => {
    const r = await tick({ diffFiles: MAX_DIFF_FILES });
    assert.deepEqual(r.tiers, ['full']);
    assert.equal(r.held.length, 0);
    assert.equal(r.done[0] && r.done[0].diffSizeBreaker, undefined);
  });

  it('file list in the payload (GitHub commits[]) over the limit is held', async () => {
    const r = await tick({ commits: [{ added: files(MAX_DIFF_FILES + 1), modified: [], removed: [] }] });
    assert.equal(r.held.length, 1);
    assert.equal(r.tiers.length, 0);
  });

  it('unknown count: scan runs but the breaker reports not_checked, never silent', async () => {
    const r = await tick({});
    assert.deepEqual(r.tiers, ['full']);
    assert.equal(r.held.length, 0);
    const note = r.done[0] && r.done[0].diffSizeBreaker;
    assert.ok(note, 'result carries the breaker note');
    assert.equal(note.status, 'not_checked');
    assert.equal(note.reason, REASON_FILE_LIST_UNAVAILABLE);
    assert.match(note.detail, /did not include a changed-file list/);
  });
});

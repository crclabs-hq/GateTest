'use strict';
// ADR-011 PR C: the worker hands runScan the entitlement for THIS run.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const { runWorkerTick } = require(path.resolve(__dirname, '..', 'website', 'app', 'lib', 'scan-worker.js'));
const SQL = Object.assign(async () => [], { query: async () => [] });

function queueStore(job) {
  return {
    reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
    claimNextJob: async () => job,
    markDone: async () => ({ updated: true, stale: false }),
    markFailed: async () => ({ updated: true, stale: false }),
    markNotChecked: async () => ({ updated: true, stale: false }),
  };
}
const job = (metadata) => ({
  id: 3, event_id: 'e3', repository: 'alice/webapp', sha: 'a'.repeat(40), ref: 'refs/heads/main',
  pull_request_number: 7, attempts: 1, host: 'github', metadata,
});
const result = () => ({ status: 'complete', modules: [], totalModules: 0, completedModules: 0, totalIssues: 0, totalFixed: 0, duration: 1 });

async function tick(metadata, continuousStore) {
  const calls = [];
  await runWorkerTick({
    sql: SQL, queueStore: queueStore(job(metadata)),
    runScan: async (url, tier, opts) => { calls.push({ tier, opts }); return result(); },
    sendCallback: async () => ({}),
    ...(continuousStore ? { continuousStore } : {}),
  });
  return calls[0];
}
const subscribed = (allowed) => ({
  findActiveByRepo: async () => ({ stripe_subscription_id: 'sub_1' }),
  checkAiAllowance: async () => ({ allowed }),
  recordAiSpend: async () => {},
});

describe('runWorkerTick passes licensedModules into runScan opts', () => {
  it('private repo, no subscription, deterministic tier: not entitled', async () => {
    const c = await tick({ repoVisibility: 'private' });
    assert.strictEqual(c.tier, 'deterministic');
    assert.deepStrictEqual(c.opts.licensedModules, []);
  });
  it('(c) public repo, no subscription, free deterministic path: not entitled', async () => {
    const c = await tick({ repoVisibility: 'public' });
    assert.deepStrictEqual(c.opts.licensedModules, []);
  });
  it('visibility not stated: not public, tier decides (deterministic -> none)', async () => {
    assert.deepStrictEqual((await tick({})).opts.licensedModules, []);
  });
  it('Continuous subscriber with allowance: entitled (full tier)', async () => {
    const c = await tick({ repoVisibility: 'private' }, subscribed(true));
    assert.strictEqual(c.tier, 'full');
    assert.deepStrictEqual(c.opts.licensedModules, ['noSlop']);
  });
  it('(b) public repo + Continuous: entitled', async () => {
    const c = await tick({ repoVisibility: 'public' }, subscribed(true));
    assert.deepStrictEqual(c.opts.licensedModules, ['noSlop']);
  });
  it('(a) public repo + a paid Full tier scan: entitled (visibility never revokes a paid entitlement)', async () => {
    const calls = [];
    await runWorkerTick({
      sql: SQL, queueStore: queueStore(job({ repoVisibility: 'public' })), tier: 'full',
      runScan: async (u, t, o) => { calls.push(o); return result(); }, sendCallback: async () => ({}),
    });
    assert.deepStrictEqual(calls[0].licensedModules, ['noSlop']);
  });
  it('(d) private repo + Quick: not entitled', async () => {
    const calls = [];
    await runWorkerTick({
      sql: SQL, queueStore: queueStore(job({ repoVisibility: 'private' })), tier: 'quick',
      runScan: async (u, t, o) => { calls.push(o); return result(); }, sendCallback: async () => ({}),
    });
    assert.deepStrictEqual(calls[0].licensedModules, []);
  });
  it('control: Continuous subscriber whose AI allowance is spent is still entitled on the deterministic tier', async () => {
    const c = await tick({ repoVisibility: 'private' }, subscribed(false));
    assert.strictEqual(c.tier, 'deterministic');
    assert.deepStrictEqual(c.opts.licensedModules, ['noSlop']);
  });
});

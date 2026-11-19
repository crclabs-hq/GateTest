// An estate-sweep scan is GateTest's own scan of the owner's repos: the host did not request it,
// so no verdict callback goes to the host. A host-requested job on the same repo still does.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('path');

const lib = (f) => require(path.resolve(__dirname, '..', 'website', 'app', 'lib', f));
const { runWorkerTick } = lib('scan-worker.js');
const { guardSweepCallbacks, isEstateSweepJob } = lib('estate-sweep.js');

const SQL = () => [];
const EVENT = '123e4567-e89b-12d3-a456-426614174000';
const base = { id: 1, repository: 'ccantynz/gatetest', sha: 'a'.repeat(40), ref: 'main', host: 'gluecron', pull_request_number: null, attempts: 1 };

async function tick(job, dead = []) {
  const done = [];
  const sent = [];
  const warns = [];
  const queueStore = {
    reclaimStuck: async () => ({ requeued: 0, deadLettered: dead }),
    claimNextJob: async () => job,
    markDone: async (id, result) => { done.push({ id, result }); return { updated: true, stale: false }; },
    markFailed: async () => ({ updated: true }),
    markNotChecked: async () => ({ updated: true }),
  };
  const g = guardSweepCallbacks({
    queueStore,
    sendCallback: async (a) => { sent.push(a); return { delivery: 'delivered', status: 200 }; },
    warn: (m) => warns.push(m),
  });
  const result = await runWorkerTick({
    sql: SQL,
    queueStore: g.queueStore,
    sendCallback: g.sendCallback,
    runScan: async () => ({ status: 'complete', modules: [], totalModules: 0, completedModules: 0, totalIssues: 0, totalFixed: 0, duration: 1 }),
  });
  return { result, done, sent, warns };
}

describe('estate sweep sends no host callback', () => {
  it('sweep job: result stored, callback not sent, one skip line', async () => {
    const r = await tick({ ...base, event_id: 'estate-sweep:gluecron:ccantynz/gatetest:2026-11-19', triggered_by: 'estate-sweep', metadata: { estateSweep: true } });
    assert.strictEqual(r.done.length, 1);
    assert.strictEqual(r.sent.length, 0);
    assert.strictEqual(r.warns.length, 1);
    assert.match(r.warns[0], /host callback not sent: estate sweep .* repo=ccantynz\/gatetest sha=aaaaaaaaa$/);
  });

  it('control: host-requested job on the same repo calls back once with its eventId', async () => {
    const r = await tick({ ...base, event_id: EVENT, triggered_by: 'push', metadata: { eventId: EVENT } });
    assert.strictEqual(r.done.length, 1);
    assert.strictEqual(r.sent.length, 1);
    assert.strictEqual(r.sent[0].eventId, EVENT);
    assert.strictEqual(r.warns.length, 0);
  });

  it('regression: dead-lettered sweep row and claimed host job share repo+sha; host callback goes out once', async () => {
    const sweepRow = { ...base, id: 9, event_id: 'estate-sweep:gluecron:ccantynz/gatetest:2026-11-19', triggered_by: 'estate-sweep', metadata: { estateSweep: true }, last_error: 'worker lost' };
    const r = await tick({ ...base, event_id: EVENT, triggered_by: 'push', metadata: { eventId: EVENT } }, [sweepRow]);
    assert.strictEqual(r.sent.length, 1);
    assert.strictEqual(r.sent[0].eventId, EVENT);
    assert.strictEqual(r.warns.length, 1);
  });

  it('control: dead-lettered host row still gets its callback; claimed sweep job on same repo+sha is skipped', async () => {
    const hostRow = { ...base, id: 8, event_id: EVENT, triggered_by: 'push', metadata: { eventId: EVENT }, last_error: 'worker lost' };
    const r = await tick({ ...base, event_id: 'estate-sweep:x', triggered_by: 'estate-sweep', metadata: { estateSweep: true } }, [hostRow]);
    assert.strictEqual(r.sent.length, 1);
    assert.strictEqual(r.sent[0].eventId, EVENT);
    assert.strictEqual(r.warns.length, 1);
  });

  it('isEstateSweepJob reads triggered_by or metadata (object or JSON string)', () => {
    assert.ok(isEstateSweepJob({ triggered_by: 'estate-sweep' }));
    assert.ok(isEstateSweepJob({ metadata: '{"estateSweep":true}' }));
    assert.ok(!isEstateSweepJob({ triggered_by: 'push', metadata: {} }));
    assert.ok(!isEstateSweepJob(null));
  });
});

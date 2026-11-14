// The verdict callback survives one transient refusal (2026-11-14: a 429 lost
// the merge-gate verdict for good). In-call retry for 429/5xx/network, no
// retry for other 4xx, and a stored undelivered verdict re-sent once from the
// duplicate-event path. No real waiting: sleep is injected.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('path');

const lib = path.resolve(__dirname, '..', 'website', 'app', 'lib');
const cb = require(path.join(lib, 'gluecron-callback.js'));
const { processPushEvent, deriveEventId } = require(path.join(lib, 'events-push.js'));
const { runWorkerTick } = require(path.join(lib, 'scan-worker.js'));

const ENV = { GLUECRON_CALLBACK_URL: 'https://host.example.test/api/hooks/gatetest', GLUECRON_CALLBACK_SECRET: 'tok' };
const SHA = 'a'.repeat(40);
const RESULT = { modules: [{ name: 'm', status: 'passed' }], totalIssues: 0, duration: 5, status: 'complete' };

function seq(...steps) {
  const calls = [];
  const fetchImpl = async () => {
    const step = steps[Math.min(calls.length, steps.length - 1)];
    calls.push(step);
    if (step === 'throw') throw new Error('ECONNRESET');
    const [status, retryAfter] = step;
    return { ok: status >= 200 && status < 300, status, headers: { get: (k) => (k === 'retry-after' ? retryAfter ?? null : null) } };
  };
  return { fetchImpl, calls };
}
function sleeper() { const waits = []; return { sleepImpl: async (ms) => { waits.push(ms); }, waits }; }
const send = (f, s) => cb.sendGluecronCallback({ repository: 'o/r', sha: SHA, scanResult: RESULT, env: ENV, ...f, ...s });

describe('in-call retry', () => {
  it('429 then 200 is delivered after one retry, Retry-After honoured', async () => {
    const f = seq([429, '2'], [200]); const s = sleeper();
    const out = await send(f, s);
    assert.strictEqual(out.sent, true); assert.strictEqual(out.attempts, 2);
    assert.deepStrictEqual(s.waits, [2000]);
  });
  it('Retry-After is capped (seconds and HTTP date)', async () => {
    const f = seq([429, '3600'], [503, new Date(Date.now() + 3600e3).toUTCString()], [200]); const s = sleeper();
    assert.strictEqual((await send(f, s)).sent, true);
    assert.deepStrictEqual(s.waits, [3000, 3000]);
  });
  it('three 429s: not delivered, status reported, exactly 3 attempts', async () => {
    const f = seq([429]); const s = sleeper();
    const out = await send(f, s);
    assert.strictEqual(out.sent, false); assert.strictEqual(out.status, 429); assert.strictEqual(out.attempts, 3);
    assert.strictEqual(f.calls.length, 3); assert.strictEqual(s.waits.length, 2);
  });
  it('network error is retried', async () => {
    const f = seq('throw', [200]); const s = sleeper();
    const out = await send(f, s);
    assert.strictEqual(out.sent, true); assert.strictEqual(f.calls.length, 2);
  });
  for (const code of [400, 401, 404]) {
    it(`${code} is final: one attempt, no sleep`, async () => {
      const f = seq([code]); const s = sleeper();
      const out = await send(f, s);
      assert.strictEqual(out.sent, false); assert.strictEqual(out.status, code);
      assert.strictEqual(f.calls.length, 1); assert.strictEqual(s.waits.length, 0);
    });
  }
  it('no config: not sent, nothing fetched', async () => {
    const f = seq([200]);
    const out = await cb.sendGluecronCallback({ repository: 'o/r', sha: SHA, scanResult: RESULT, env: {}, ...f });
    assert.strictEqual(out.reason, 'missing-config'); assert.strictEqual(f.calls.length, 0);
  });
  it('retryAfterMs parses and caps', () => {
    assert.strictEqual(cb.retryAfterMs('1'), 1000);
    assert.strictEqual(cb.retryAfterMs('999'), 3000);
    assert.strictEqual(cb.retryAfterMs('garbage'), null);
    assert.strictEqual(cb.retryAfterMs(undefined), null);
  });
  it('retryTransient retries a status result and rethrows only if every attempt threw', async () => {
    const s = sleeper(); let n = 0;
    const res = await cb.retryTransient(async () => ({ status: ++n < 3 ? 502 : 201 }), s);
    assert.strictEqual(res.status, 201);
    await assert.rejects(cb.retryTransient(async () => { throw new Error('x'); }, sleeper()), /x/);
  });
});

function fakeQueue(row) {
  const recorded = [];
  return {
    recorded,
    getQueueDepth: async () => 0,
    enqueueScan: async () => ({ duplicate: true, id: null }),
    getScanByEventId: async () => row,
    recordCallbackDelivery: async (id, d) => { recorded.push([id, d]); },
  };
}
const PUSH = { eventType: 'push.received', emittedAt: new Date().toISOString(), repository: 'o/r', sha: SHA, ref: 'refs/heads/main', eventId: 'evt-1' };
async function push(queueStore, f, s, over) {
  const { createHmac } = require('crypto');
  const raw = JSON.stringify({ ...PUSH, ...over });
  const env = { ...ENV, GLUECRON_EMITTER_SECRET: 'emit' };
  return processPushEvent({
    rawBody: raw, signatureHeader: null, authorizationHeader: 'Bearer emit', env, sql: () => [], queueStore, fetchImpl: f.fetchImpl, baseUrl: '', sleepImpl: s && s.sleepImpl,
  });
}
const doneRow = (cbState) => ({ id: 7, status: 'done', repository: 'o/r', sha: SHA, ref: 'refs/heads/main', result_json: RESULT, metadata: cbState ? { callback: cbState } : null });

describe('duplicate event re-sends an undelivered verdict', () => {
  it('undelivered done scan: exactly one re-send, recorded delivered', async () => {
    const q = fakeQueue(doneRow({ state: 'undelivered', status: 429, resends: 0 })); const f = seq([200]);
    const out = await push(q, f);
    assert.strictEqual(out.status, 200); assert.strictEqual(out.body.duplicate, true); assert.strictEqual(out.body.callback, 'delivered');
    assert.strictEqual(f.calls.length, 1);
    assert.strictEqual(q.recorded[0][1].state, 'delivered'); assert.strictEqual(q.recorded[0][1].resends, 1);
  });
  it('still refused: stays undelivered, resend counted', async () => {
    const q = fakeQueue(doneRow({ state: 'undelivered', status: 429, resends: 1 })); const f = seq([429]);
    const out = await push(q, f);
    assert.strictEqual(out.body.callback, 'undelivered');
    assert.strictEqual(q.recorded[0][1].state, 'undelivered'); assert.strictEqual(q.recorded[0][1].resends, 2);
  });
  it('same eventId but another repository or sha: no re-send, plain duplicate answer', async () => {
    for (const other of [{ repository: 'x/y' }, { sha: 'b'.repeat(40) }]) {
      const q = fakeQueue(doneRow({ state: 'undelivered', status: 429, resends: 0 })); const f = seq([200]);
      const out = await push(q, f, null, other);
      assert.deepStrictEqual(out.body, { duplicate: true, eventId: 'evt-1' });
      assert.strictEqual(f.calls.length, 0); assert.strictEqual(q.recorded.length, 0);
    }
  });
  it('delivered verdict: no re-send', async () => {
    const q = fakeQueue(doneRow({ state: 'delivered', status: 200 })); const f = seq([200]);
    const out = await push(q, f);
    assert.deepStrictEqual(out.body, { duplicate: true, eventId: 'evt-1' });
    assert.strictEqual(f.calls.length, 0); assert.strictEqual(q.recorded.length, 0);
  });
  it('no delivery record, or resend cap reached: no re-send', async () => {
    for (const row of [doneRow(null), doneRow({ state: 'undelivered', resends: cb.MAX_RESENDS })]) {
      const f = seq([200]); const q = fakeQueue(row);
      await push(q, f);
      assert.strictEqual(f.calls.length, 0);
    }
  });
  it('queue double without the new store functions: duplicate still answers', async () => {
    const q = { getQueueDepth: async () => 0, enqueueScan: async () => ({ duplicate: true }) };
    assert.deepStrictEqual((await push(q, seq([200]))).body, { duplicate: true, eventId: 'evt-1' });
  });
});

describe('worker records the three states', () => {
  const job = { id: 9, event_id: 'e', repository: 'o/r', sha: SHA, ref: 'refs/heads/main', host: 'gluecron', attempts: 1 };
  async function tick(delivery) {
    const recorded = [];
    const qs = {
      ensureScanQueueTable: async () => {}, reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
      claimNextJob: async () => job, markDone: async () => ({}), markFailed: async () => ({}),
      recordCallbackDelivery: async (id, d) => { recorded.push([id, d]); },
    };
    const out = await runWorkerTick({ sql: () => [], queueStore: qs, runScan: async () => RESULT, sendCallback: async () => delivery });
    return { out, recorded };
  }
  it('undelivered is reported and recorded', async () => {
    const { out, recorded } = await tick({ delivery: 'undelivered', status: 429 });
    assert.strictEqual(out.callback, 'undelivered'); assert.strictEqual(recorded[0][1].state, 'undelivered'); assert.strictEqual(recorded[0][1].status, 429);
  });
  it('delivered and not_configured are reported, nothing recorded', async () => {
    for (const d of ['delivered', 'not_configured']) {
      const { out, recorded } = await tick({ delivery: d, status: 0 });
      assert.strictEqual(out.callback, d); assert.strictEqual(recorded.length, 0);
    }
  });
});

describe('recordCallbackDelivery', () => {
  const store = require(path.join(lib, 'scan-queue-store.js'));
  it('writes a callback object into metadata for the row, parameterised', async () => {
    let text = ''; let vals = [];
    const sql = (strings, ...v) => { text = strings.join('?'); vals = v; return Promise.resolve([]); };
    await store.recordCallbackDelivery(9, { state: 'undelivered', status: 429 }, sql);
    assert.match(text, /UPDATE scan_queue/); assert.match(text, /'callback'/);
    assert.strictEqual(vals[1], 9);
    assert.strictEqual(JSON.parse(vals[0]).state, 'undelivered'); assert.strictEqual(JSON.parse(vals[0]).status, 429);
  });
  it('any state other than delivered is stored as undelivered', async () => {
    let vals = [];
    await store.recordCallbackDelivery(1, { state: 'bogus' }, (s, ...v) => { vals = v; return Promise.resolve([]); });
    assert.strictEqual(JSON.parse(vals[0]).state, 'undelivered');
  });
});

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
  it('a Retry-After longer than the in-place cap ends the attempts at once (seconds and HTTP date)', async () => {
    for (const ra of ['60', new Date(Date.now() + 3600e3).toUTCString()]) {
      const f = seq([503, ra], [200]); const s = sleeper();
      const out = await send(f, s);
      assert.strictEqual(out.sent, false); assert.strictEqual(out.status, 503, 'a transient status, so the resend path retries it later');
      assert.strictEqual(f.calls.length, 1, 'no second try inside the window the host asked us to stay away');
      assert.deepStrictEqual(s.waits, []);
    }
  });
  it('control: a Retry-After within the cap is waited and retried', async () => {
    const f = seq([503, '3'], [200]); const s = sleeper();
    assert.strictEqual((await send(f, s)).sent, true);
    assert.deepStrictEqual(s.waits, [3000]);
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

// The duplicate answer's additive state/verdict fields are pinned in events-push-duplicate-verdict.test.js.
const answerless = (b) => { const { state, verdict, ...rest } = b; return rest; };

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
      // another tenant's row is never described; the same repository's own state may be (events-push-duplicate.js)
      assert.deepStrictEqual(other.repository ? out.body : answerless(out.body), { duplicate: true, eventId: 'evt-1' });
      assert.strictEqual(f.calls.length, 0); assert.strictEqual(q.recorded.length, 0);
    }
  });
  it('delivered verdict: no re-send', async () => {
    const q = fakeQueue(doneRow({ state: 'delivered', status: 200 })); const f = seq([200]);
    const out = await push(q, f);
    assert.deepStrictEqual(answerless(out.body), { duplicate: true, eventId: 'evt-1' });
    assert.strictEqual(f.calls.length, 0); assert.strictEqual(q.recorded.length, 0);
  });
  it('no delivery record, or resend cap reached: no re-send', async () => {
    for (const row of [doneRow(null), doneRow({ state: 'undelivered', resends: cb.MAX_RESENDS })]) {
      const f = seq([200]); const q = fakeQueue(row);
      await push(q, f);
      assert.strictEqual(f.calls.length, 0);
    }
  });
  for (const code of [400, 401, 403, 404, 409, 422]) {
    it(`a verdict the host refused with ${code} is never re-sent (a permanent refusal)`, async () => {
      const q = fakeQueue(doneRow({ state: 'undelivered', status: code, resends: 0 })); const f = seq([200]);
      const out = await push(q, f);
      assert.strictEqual(f.calls.length, 0); assert.strictEqual(q.recorded.length, 0);
      assert.strictEqual(out.body.duplicate, true);
    });
  }
  for (const code of [0, 429, 500, 503]) {
    it(`control: a verdict recorded with ${code} (transient or network) is re-sent`, async () => {
      const q = fakeQueue(doneRow({ state: 'undelivered', status: code, resends: 0 })); const f = seq([200]);
      await push(q, f);
      assert.strictEqual(f.calls.length, 1);
      assert.strictEqual(q.recorded[0][1].state, 'delivered');
    });
  }
  it('queue double without the new store functions: duplicate still answers', async () => {
    const q = { getQueueDepth: async () => 0, enqueueScan: async () => ({ duplicate: true }) };
    assert.deepStrictEqual((await push(q, seq([200]))).body, { duplicate: true, eventId: 'evt-1' });
  });
});

// KI 163: a coalesced group was answered by ONE callback (the chosen row). Its silent members point
// at that row (`callback.via`). A redelivery of any member re-sends the chosen row's verdict under the
// CHOSEN row's eventId, bounded by the chosen row's one counter.
function groupQueue(rows) {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const recorded = [];
  return {
    recorded,
    getQueueDepth: async () => 0,
    enqueueScan: async () => ({ duplicate: true, id: null }),
    getScanByEventId: async (eventId) => rows.find((r) => r.event_id === eventId) || null,
    getScanById: async (id) => byId.get(id) || null,
    recordCallbackDelivery: async (id, d) => {
      recorded.push([id, d]);
      const r = byId.get(id);
      r.metadata = { ...(r.metadata || {}), callback: { ...d } };
    },
  };
}
const CHOSEN_EVT = '4f8fad5b-d9cb-469f-a165-70867728950e';
const member = (id, eventId, callback, over = {}) => ({ id, event_id: eventId, status: 'done', repository: 'o/r', sha: SHA, ref: 'refs/heads/main', result_json: RESULT, metadata: { eventId, callback }, ...over });
function group(chosenState = { state: 'undelivered', status: 429, resends: 0 }) {
  return [
    member(7, 'evt-scanned', { via: 40 }),
    member(20, 'evt-twin', { via: 40 }),
    member(40, CHOSEN_EVT, chosenState),
  ];
}
const sentEventIds = (f, calls) => calls.map((c) => c.eventId);

describe('a coalesced group re-sends once, under the chosen row (KI 163)', () => {
  function capture(...steps) {
    const f = seq(...steps);
    const bodies = [];
    const inner = f.fetchImpl;
    f.fetchImpl = async (url, init) => { bodies.push(JSON.parse(init.body)); return inner(url, init); };
    return { f, bodies };
  }
  it('fires: a twin redelivered after the chosen callback failed sends ONE verdict, carrying the chosen eventId', async () => {
    const q = groupQueue(group()); const { f, bodies } = capture([200]);
    const out = await push(q, f, null, { eventId: 'evt-twin' });
    assert.strictEqual(out.body.callback, 'delivered');
    assert.strictEqual(f.calls.length, 1);
    assert.strictEqual(bodies[0].eventId, CHOSEN_EVT);
    assert.deepStrictEqual(q.recorded.map((r) => r[0]), [40], 'state and counter are written on the chosen row only');
  });
  it('the scanned row\'s own event redelivered while a twin was chosen follows the same pointer', async () => {
    const q = groupQueue(group()); const { f, bodies } = capture([200]);
    await push(q, f, null, { eventId: 'evt-scanned' });
    assert.strictEqual(f.calls.length, 1);
    assert.strictEqual(bodies[0].eventId, CHOSEN_EVT);
  });
  it('two members redelivered back to back: one verdict out; the second finds the group delivered', async () => {
    const q = groupQueue(group()); const { f } = capture([200]);
    await push(q, f, null, { eventId: 'evt-twin' });
    const second = await push(q, f, null, { eventId: 'evt-scanned' });
    assert.strictEqual(f.calls.length, 1);
    assert.deepStrictEqual(answerless(second.body), { duplicate: true, eventId: 'evt-scanned' });
  });
  it('the cap is one counter per group: members cannot each spend MAX_RESENDS', async () => {
    const q = groupQueue(group()); const { f } = capture([429]);
    for (let i = 0; i < cb.MAX_RESENDS + 3; i += 1) await push(q, f, null, { eventId: i % 2 ? 'evt-twin' : 'evt-scanned' });
    const attempts = f.calls.length;
    const perSend = attempts / cb.MAX_RESENDS;
    assert.ok(Number.isInteger(perSend) && perSend >= 1, `attempts ${attempts} are whole sends of the cap ${cb.MAX_RESENDS}`);
    assert.strictEqual(q.recorded.length, cb.MAX_RESENDS, 'exactly MAX_RESENDS resends for the whole group');
  });
  it('the hop matches the repository case-insensitively, as coalescing did, and never crosses a sha', async () => {
    const rows = group(); rows[1].repository = 'O/R';
    const q = groupQueue(rows); const { f } = capture([200]);
    await push(q, f, null, { eventId: 'evt-twin', repository: 'O/R' });
    assert.strictEqual(f.calls.length, 1, 'O/R twin of an o/r chosen row is the same group');
    const other = group(); other[2].sha = 'b'.repeat(40);
    const q2 = groupQueue(other); const g = capture([200]);
    const out = await push(q2, g.f, null, { eventId: 'evt-twin' });
    assert.strictEqual(g.f.calls.length, 0, 'a pointer to another sha sends nothing');
    assert.deepStrictEqual(answerless(out.body), { duplicate: true, eventId: 'evt-twin' });
  });
  it('the incoming event is still checked against its OWN row before the pointer is followed', async () => {
    const q = groupQueue(group()); const { f } = capture([200]);
    await push(q, f, null, { eventId: 'evt-twin', sha: 'b'.repeat(40) });
    assert.strictEqual(f.calls.length, 0);
  });
  it('control: a delivered chosen row means no member re-sends', async () => {
    const q = groupQueue(group({ state: 'delivered', status: 200 })); const { f } = capture([200]);
    for (const e of ['evt-twin', 'evt-scanned', CHOSEN_EVT]) await push(q, f, null, { eventId: e });
    assert.strictEqual(f.calls.length, 0);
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
    assert.strictEqual(out.callback, 'undelivered'); assert.strictEqual(recorded[0][1].outcome, 'failed'); assert.strictEqual(recorded[0][1].status, 429);
  });
  it('delivered and not_configured are reported and recorded as their outcomes (KI 196)', async () => {
    for (const [d, o] of [['delivered', 'delivered'], ['not_configured', 'not_sent']]) {
      const { out, recorded } = await tick({ delivery: d, status: 0 });
      assert.strictEqual(out.callback, d); assert.strictEqual(recorded.length, 1); assert.strictEqual(recorded[0][1].outcome, o);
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

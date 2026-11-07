'use strict';

// The scan queue's routes stop creating tables (ADR-003 stage 3, batch 3b): the worker tick and
// the runtime callback ask the ledger, and a schema that is behind or unreadable gives 503
// not_checked with zero further statements. A current schema reaches the SQL (the control).

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadControl } = require('./control-harness');
const ledger = require('./helpers/schema-ledger');

const WEB = path.join(__dirname, '..', 'website', 'app');
const CALLBACK = 'app/api/web/scan/runtime-callback/route.ts';
const TICK = 'app/api/scan/worker/tick/route.ts';

function fakeSql() {
  const calls = [];
  const sql = async (strings) => { calls.push(strings.join('?')); return /UPDATE scan_queue/.test(strings.join('?')) ? [{ id: 7 }] : []; };
  sql.calls = calls;
  return sql;
}

const NOW = String(Math.floor(Date.now() / 1000));
function callbackReq() {
  const headers = new Map([['x-sig', 's'], ['x-ts', NOW]]);
  return { text: async () => JSON.stringify({ scanId: 'scn_1', status: 'failed', error: 'x' }), headers: { get: (k) => headers.get(k.toLowerCase()) || null } };
}
function loadCallback(sql) {
  return loadControl(CALLBACK, {
    'lib/db.ts': { getDb: () => sql },
    'lib/db': { getDb: () => sql },
    'lib/platform-config.js': { platformEnv: () => 'secret' },
    'lib/vapron-dispatch.js': { verifySignature: () => true, SIGNATURE_HEADER: 'x-sig', TIMESTAMP_HEADER: 'x-ts' },
  });
}

describe('runtime-callback schema gate', () => {
  beforeEach(() => ledger.at(1));
  afterEach(() => ledger.reset());

  it('the source holds no ALTER TABLE', () => {
    assert.doesNotMatch(fs.readFileSync(path.join(WEB, 'api/web/scan/runtime-callback/route.ts'), 'utf8'), /ALTER\s+TABLE/i);
  });

  it('schema current: the UPDATE runs and the payload is persisted', async () => {
    const sql = fakeSql();
    const r = await loadCallback(sql).POST(callbackReq());
    assert.equal(r.status, 200);
    assert.equal(r.body.persisted, true);
    assert.equal(sql.calls.length, 1);
    assert.match(sql.calls[0], /UPDATE scan_queue/);
  });

  it('control: schema behind or unreadable is 503 not_checked with zero statements', async () => {
    for (const arm of [() => ledger.at(0), () => ledger.unreadable()]) {
      arm();
      const sql = fakeSql();
      const r = await loadCallback(sql).POST(callbackReq());
      assert.equal(r.status, 503);
      assert.equal(r.body.state, 'not_checked');
      assert.equal(r.body.persisted, false);
      assert.equal(sql.calls.length, 0);
    }
  });
});

describe('worker tick schema gate', () => {
  let saved;
  beforeEach(() => { ledger.at(1); saved = process.env.CRON_SECRET; process.env.CRON_SECRET = 'tick-secret'; });
  afterEach(() => { ledger.reset(); if (saved === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = saved; });

  const req = () => ({ headers: { get: (k) => (k.toLowerCase() === 'authorization' ? 'Bearer tick-secret' : null) }, cookies: { get: () => undefined }, url: 'http://x/api/scan/worker/tick', method: 'POST' });
  const loadTick = (sql) => loadControl(TICK, {
    'lib/db.ts': { getDb: () => sql },
    'lib/admin-auth-origin.ts': { isAdminRequestSameOriginAsync: async () => false },
    'lib/scan-executor.ts': { runScan: async () => ({}) },
    'lib/admin-platforms.ts': { getAdminOrgs: () => [] },
    'lib/scan-telemetry-store.ts': { recordScanBatch: async () => ({ ok: true }) },
    'stores/heartbeats.ts': { beat: async () => ({ state: 'ok' }) },
    'stores/module-stats.ts': { record: async () => ({ ok: true }) },
  });

  it('control: schema behind or unreadable is 503 not_checked; the tick claims nothing (zero statements)', async () => {
    for (const arm of [() => ledger.at(0), () => ledger.unreadable()]) {
      arm();
      const sql = fakeSql();
      const r = await loadTick(sql).POST(req());
      assert.equal(r.status, 503);
      assert.equal(r.body.state, 'not_checked');
      assert.equal(r.body.code, 'schema_not_checked');
      assert.equal(sql.calls.length, 0, 'no claim, no reclaim, no heartbeat');
    }
  });

  it('schema current: the tick gets past the schema check and issues SQL', async () => {
    const sql = fakeSql();
    const r = await loadTick(sql).POST(req());
    assert.notEqual(r.status, 503);
    assert.ok(sql.calls.length > 0);
    assert.ok(sql.calls.some((c) => /scan_slots/.test(c)), 'the slot seed (the store\'s only write on ensure) ran');
  });
});

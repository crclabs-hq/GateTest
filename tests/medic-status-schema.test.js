// GET /api/medic/status when the database is behind the schema (ADR-003 stage 3b, batch 2).
//
// medic/store.js stopped creating its tables: ensureMedicTables asks the migration ledger and
// throws schema_not_checked when the schema is behind. The status route must answer 503
// not_checked, never an empty board that reads as healthy and never an unhandled 500.
// Control pair (Doctrine 3): schema current -> the board is read; schema at 0 -> 503 not_checked
// with no store read; an unrelated error still propagates.

'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { loadTsRoute } = require('./helpers/load-ts-route');
const ledger = require('./helpers/schema-ledger');
const medicStore = require('../website/app/lib/medic/store');

afterEach(() => ledger.reset());

function load(storeOverrides = {}) {
  const reads = [];
  const store = {
    ...medicStore,
    readBoard: async () => { reads.push('board'); return [{ caseId: 'queue:drain', status: 'pass' }]; },
    lastRunStartedAt: async () => { reads.push('lastRun'); return null; },
    autopilotEnabled: async () => true,
    surgeonEnabled: async () => false,
    fixerEnabled: async () => false,
    ...storeOverrides,
  };
  const NextResponse = { json: (body, init = {}) => ({ body, status: init.status ?? 200 }) };
  const route = loadTsRoute('app/api/medic/status/route.ts', {
    'next/server': { NextResponse },
    '../../../lib/db': { getDb: () => () => Promise.resolve([]) },
    '@/app/lib/admin-guard': { requireAdminRouteAsync: async () => null },
    '@/app/lib/medic/store': store,
  });
  return { route, reads };
}

describe('medic status vs the migration ledger', () => {
  it('schema current: the board is read and returned (control)', async () => {
    ledger.at(1);
    const { route, reads } = load();
    const res = await route.GET({});
    assert.equal(res.status, 200);
    assert.equal(res.body.board.length, 1);
    assert.ok(reads.includes('board'));
  });

  it('schema behind: 503 not_checked, and no table is read', async () => {
    ledger.at(0);
    const { route, reads } = load();
    const res = await route.GET({});
    assert.equal(res.status, 503);
    assert.equal(res.body.state, 'not_checked');
    assert.match(res.body.reason, /schema at 0, needs 1/);
    assert.deepEqual(reads, []);
  });

  it('an error that is not the schema check still propagates (no blanket catch)', async () => {
    ledger.at(1);
    const { route } = load({ ensureMedicTables: async () => { throw new Error('boom'); } });
    await assert.rejects(() => route.GET({}), /boom/);
  });
});

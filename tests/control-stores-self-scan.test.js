'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { makeDb, loadStore, okMigrated, notCheckedMigrated } = require('./control-stores-fakedb');

const status = require(path.resolve(__dirname, '..', 'website', 'app', 'lib', 'self-scan-status.js'));
const SECRET = 'test-internal-token-0123456789abcdef0123456789abcdef';
const env = { GATETEST_INTERNAL_TOKEN: SECRET };

// The routes hand the module the store namespace; here it is bound to a ready
// (or not-ready) migration runner exactly as the real runner will be.
function boundStore(ensureMigrated) {
  const s = loadStore('self-scan');
  return {
    record: (sql, run) => s.record(sql, run, { ensureMigrated }),
    history: (sql, n) => s.history(sql, n, { ensureMigrated }),
    latest: (sql) => s.latest(sql, { ensureMigrated }),
  };
}

function publish(store, sql, sha, extra = {}) {
  const body = JSON.stringify({
    gateStatus: 'PASSED', errorCount: 0, warningCount: 3, modulesPassedCount: 42, modulesTotalCount: 42,
    scannedAt: '2026-10-31T10:00:00Z', commitSha: sha, ...extra,
  });
  const sig = 'sha256=' + crypto.createHmac('sha256', SECRET).update(body).digest('hex');
  return status.processPublishStatusDurable({ rawBody: body, signatureHeader: sig, env, store, sql, nowMs: Date.parse('2026-10-31T10:01:00Z') });
}

describe('self-scan durable history', () => {
  beforeEach(() => status._resetForTests());

  it('persists a publish; a cold instance (memory reset) still reads it back from the database', async () => {
    const { sql } = makeDb();
    const store = boundStore(okMigrated);
    const res = await publish(store, sql, 'a'.repeat(40));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.persistence, { state: 'ok' });
    status._resetForTests();
    const latest = await status.getLatestStatusDurable({ store, sql, nowMs: Date.parse('2026-10-31T10:11:00Z') });
    assert.equal(latest.source, 'database');
    assert.equal(latest.commitSha, 'a'.repeat(40));
    assert.equal(latest.ageMinutes, 10);
    const hist = await status.getHistoryDurable({ store, sql });
    assert.equal(hist.history.length, 1);
    assert.equal('receivedAt' in hist.history[0], false);
  });

  it('history is most-recent-first', async () => {
    const { sql } = makeDb();
    const store = boundStore(okMigrated);
    await publish(store, sql, 'a'.repeat(7));
    await publish(store, sql, 'b'.repeat(7));
    const hist = await status.getHistoryDurable({ store, sql });
    assert.deepEqual(hist.history.map((h) => h.commitSha), ['b'.repeat(7), 'a'.repeat(7)]);
  });

  it('DB not_checked: falls back to memory and SAYS so', async () => {
    const { sql } = makeDb({ down: true });
    const store = boundStore(okMigrated);
    const res = await publish(store, sql, 'c'.repeat(7));
    assert.equal(res.status, 200, 'the publish still succeeds');
    assert.equal(res.body.persistence.state, 'not_checked');
    const latest = await status.getLatestStatusDurable({ store, sql });
    assert.equal(latest.source, 'memory');
    assert.equal(latest.persistence.state, 'not_checked');
    assert.equal(latest.commitSha, 'c'.repeat(7));
    const hist = await status.getHistoryDurable({ store, sql });
    assert.equal(hist.source, 'memory');
    assert.equal(hist.history.length, 1);
  });

  it('migration runner not_checked is treated the same way (nothing written)', async () => {
    const { sql, t } = makeDb();
    const res = await publish(boundStore(notCheckedMigrated), sql, 'd'.repeat(7));
    assert.equal(res.body.persistence.state, 'not_checked');
    assert.equal(t.selfScan.length, 0);
  });

  it('control: a rejected publish (bad signature) writes nothing', async () => {
    const { sql, t } = makeDb();
    const res = await status.processPublishStatusDurable({
      rawBody: '{}', signatureHeader: 'sha256=00', env, store: boundStore(okMigrated), sql,
    });
    assert.equal(res.status, 403);
    assert.equal(t.selfScan.length, 0);
  });
});

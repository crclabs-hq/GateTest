'use strict';
/**
 * Mission Control S0 step-up grants (ADR-008 2.4) and the rate limiter.
 * Control pairs: a fresh matching grant is consumed once (positive control) while
 * a replay, a different action, a different input hash, an expired grant, a
 * different session and a dead database are all refused.
 */

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { loadTsRoute } = require('./helpers/load-ts-route');
const { fakeStepupDb } = require('./helpers/control-stepup-db');

const H1 = crypto.createHash('sha256').update('input-1').digest('hex');
const H2 = crypto.createHash('sha256').update('input-2').digest('hex');
const DIR = 'app/lib/control/stepup/';

describe('step-up grants', () => {
  let db, grants;
  beforeEach(() => {
    db = fakeStepupDb();
    grants = loadTsRoute(DIR + 'index.ts', { './db': db.module });
  });

  it('positive control: an issued grant is consumed once', async () => {
    assert.equal((await grants.issueGrant('s1', 'fleet.restart', H1)).ok, true);
    assert.deepEqual(await grants.consumeStepUpGrant('s1', 'fleet.restart', H1), { ok: true });
  });

  it('a replayed grant is refused', async () => {
    await grants.issueGrant('s1', 'a', H1);
    assert.equal((await grants.consumeStepUpGrant('s1', 'a', H1)).ok, true);
    const again = await grants.consumeStepUpGrant('s1', 'a', H1);
    assert.deepEqual(again, { ok: false, reason: 'already_used' });
  });

  it('a grant for a different action or input hash is refused, and stays usable for its own', async () => {
    await grants.issueGrant('s1', 'a', H1);
    assert.equal((await grants.consumeStepUpGrant('s1', 'b', H1)).ok, false);
    assert.equal((await grants.consumeStepUpGrant('s1', 'a', H2)).ok, false);
    assert.equal((await grants.consumeStepUpGrant('other-session', 'a', H1)).ok, false);
    assert.equal((await grants.consumeStepUpGrant('s1', 'a', H1)).ok, true);
  });

  it('an expired grant is refused (5 minute TTL) and a grant just inside the TTL works', async () => {
    await grants.issueGrant('s1', 'a', H1);
    db.now += 299 * 1000;
    assert.equal((await grants.consumeStepUpGrant('s1', 'a', H1)).ok, true);
    await grants.issueGrant('s1', 'a', H2);
    db.now += 301 * 1000;
    assert.deepEqual(await grants.consumeStepUpGrant('s1', 'a', H2), { ok: false, reason: 'expired' });
  });

  it('malformed bindings are refused before any query', async () => {
    const before = db.queries.length;
    assert.equal((await grants.consumeStepUpGrant('', 'a', H1)).ok, false);
    assert.equal((await grants.consumeStepUpGrant('s1', '', H1)).ok, false);
    assert.equal((await grants.consumeStepUpGrant('s1', 'a', 'not-a-hash')).ok, false);
    assert.equal(db.queries.length, before);
  });

  it('DB down means refused, not allowed', async () => {
    await grants.issueGrant('s1', 'a', H1);
    db.fail = true;
    assert.deepEqual(await grants.consumeStepUpGrant('s1', 'a', H1), { ok: false, reason: 'store_unavailable' });
    assert.deepEqual(await grants.issueGrant('s1', 'a', H1), { ok: false, reason: 'store_unavailable' });
  });

  it('values travel as parameters, never in the statement text', async () => {
    await grants.consumeStepUpGrant("s1'; DROP TABLE x;--", 'a', H1);
    assert.ok(db.queries.every((x) => !x.text.includes('DROP TABLE')));
  });
});

describe('step-up rate limit', () => {
  let db, rate;
  beforeEach(() => {
    db = fakeStepupDb();
    rate = loadTsRoute(DIR + 'rate.ts', { './db': db.module });
  });

  it('five failures are tolerated, the 6th attempt is refused and locks out for 24h', async () => {
    for (let i = 0; i < 5; i++) {
      assert.equal((await rate.checkAllowed('craig', '1.2.3.4')).ok, true);
      assert.equal(await rate.recordFailure('craig', '1.2.3.4'), true);
    }
    assert.deepEqual(await rate.checkAllowed('craig', '1.2.3.4'), { ok: false, reason: 'locked' });
    db.now += 16 * 60 * 1000; // window passed, lockout still holds
    assert.deepEqual(await rate.checkAllowed('craig', '1.2.3.4'), { ok: false, reason: 'locked' });
    db.now += 24 * 3600 * 1000;
    assert.equal((await rate.checkAllowed('craig', '1.2.3.4')).ok, true);
  });

  it('control: another IP or another login is unaffected; failures outside the window do not count', async () => {
    for (let i = 0; i < 5; i++) await rate.recordFailure('craig', '1.2.3.4');
    assert.equal((await rate.checkAllowed('craig', '9.9.9.9')).ok, true);
    assert.equal((await rate.checkAllowed('someone', '1.2.3.4')).ok, true);
    db.now += 16 * 60 * 1000;
    assert.equal((await rate.checkAllowed('craig', '1.2.3.4')).ok, true);
  });

  it('DB down fails closed: refused, not allowed', async () => {
    db.fail = true;
    assert.deepEqual(await rate.checkAllowed('craig', '1.2.3.4'), { ok: false, reason: 'rate_unavailable' });
    assert.equal(await rate.recordFailure('craig', '1.2.3.4'), false);
  });

  it('the IP is stored hashed, never raw', async () => {
    await rate.recordFailure('craig', '203.0.113.7');
    assert.ok(db.attempts.every((a) => !a.ip_hash.includes('203.0.113.7') && a.ip_hash.length === 64));
  });
});

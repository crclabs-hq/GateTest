'use strict';

// Control pairs for [GT-F.123] (Research A5): atomic pre-call AI spend
// reservation and post-call settlement guard.

const { describe, it } = require('node:test');
const assert = require('assert/strict');

const {
  DEFAULT_RESERVATION_TTL_MS,
  STATUS,
  createSpendReservationLedger,
} = require('../src/core/ai-spend-reservation');

const T0 = Date.UTC(2026, 11, 4, 10, 0, 0);

describe('[GT-F.123] AI spend reservation and post-call settlement', () => {
  it('CONTROL 1: 10 concurrent 20c reservations against 100c cap allow strictly 5 and BLOCK 5', async () => {
    const ledger = createSpendReservationLedger({ dailyCapCents: 100, maxSingleReservationCents: 50 });
    let aiCallsExecuted = 0;

    const outcomes = await Promise.all(
      Array.from({ length: 10 }, (_, idx) => (async () => {
        const res = ledger.reserve({
          requestId: `req-${idx}`, tenantId: 'tenant-a', estimatedCents: 20, now: T0,
        });
        if (!res.allowed) return res;
        await Promise.resolve();
        aiCallsExecuted += 1;
        return res;
      })()),
    );

    const allowed = outcomes.filter((r) => r.allowed);
    const blocked = outcomes.filter((r) => !r.allowed);
    assert.equal(allowed.length, 5);
    assert.equal(blocked.length, 5);
    assert.equal(aiCallsExecuted, 5);
    for (const r of allowed) assert.equal(r.status, STATUS.PASSED);
    for (const r of blocked) {
      assert.equal(r.status, STATUS.BLOCKED);
      assert.equal(r.reason, 'daily-cap-exceeded');
    }

    const snap = ledger.snapshot({ now: T0 });
    assert.equal(snap.dailyCapCents, 100);
    assert.equal(snap.settledCents, 0);
    assert.equal(snap.activeReservedCents, 100);
    assert.equal(snap.remainingCents, 0);
    assert.equal(snap.activeReservations.length, 5);

    // Negative control: under-cap concurrent batch all succeed cleanly.
    const quiet = createSpendReservationLedger({ dailyCapCents: 100, maxSingleReservationCents: 50 });
    const under = await Promise.all(
      Array.from({ length: 4 }, (_, i) => Promise.resolve(
        quiet.reserve({ requestId: `ok-${i}`, tenantId: 'tenant-a', estimatedCents: 20, now: T0 }),
      )),
    );
    assert.equal(under.every((r) => r.allowed && r.status === STATUS.PASSED), true);
    assert.equal(quiet.snapshot({ now: T0 }).remainingCents, 20);
  });

  it('CONTROL 2: settling 20c at 7c restores 13c immediately, blocks double-settle, and release restores full 20c', () => {
    const ledger = createSpendReservationLedger({ dailyCapCents: 100, maxSingleReservationCents: 50 });
    for (let i = 0; i < 5; i += 1) {
      const r = ledger.reserve({ requestId: `r-${i}`, tenantId: 't1', estimatedCents: 20, now: T0 });
      assert.equal(r.allowed, true);
    }
    assert.equal(ledger.snapshot({ now: T0 }).remainingCents, 0);

    // Settle r-0 at 7c actual -> restores 13c headroom immediately.
    const settled = ledger.settle({ requestId: 'r-0', actualCents: 7, now: T0 + 500 });
    assert.equal(settled.settled, true);
    assert.equal(settled.status, STATUS.PASSED);
    assert.equal(settled.varianceCents, -13);
    assert.equal(settled.releasedHeadroomCents, 13);
    assert.equal(settled.remainingCents, 13);

    // Double-settlement must be rejected without mutating settledCents.
    const dup = ledger.settle({ requestId: 'r-0', actualCents: 7, now: T0 + 600 });
    assert.equal(dup.settled, false);
    assert.equal(dup.status, STATUS.BLOCKED);
    assert.equal(dup.reason, 'already-settled');
    assert.equal(dup.alreadySettled, true);
    assert.equal(ledger.snapshot({ now: T0 + 600 }).settledCents, 7);

    // Next caller can immediately claim the recovered 13c.
    const next = ledger.reserve({ requestId: 'r-next', tenantId: 't2', estimatedCents: 13, now: T0 + 700 });
    assert.equal(next.allowed, true);
    assert.equal(next.remainingCents, 0);

    // Releasing a failed call (r-1) restores full 20c headroom.
    const rel = ledger.release({ requestId: 'r-1', reason: 'upstream-503', now: T0 + 800 });
    assert.equal(rel.released, true);
    assert.equal(rel.status, STATUS.PASSED);
    assert.equal(rel.releasedCents, 20);
    assert.equal(rel.remainingCents, 20);
    const afterRel = ledger.reserve({ requestId: 'r-after-rel', tenantId: 't2', estimatedCents: 20, now: T0 + 900 });
    assert.equal(afterRel.allowed, true);

    // Overrun settlement records true actual spend and positive variance honestly.
    const over = ledger.settle({ requestId: 'r-2', actualCents: 25, now: T0 + 1000 });
    assert.equal(over.settled, true);
    assert.equal(over.varianceCents, 5);
    assert.equal(over.releasedHeadroomCents, 0);
    assert.equal(ledger.snapshot({ now: T0 + 1000 }).settledCents, 32);
    assert.equal(ledger.snapshot({ now: T0 + 1000 }).remainingCents, 0);
  });

  it('CONTROL 3: TTL expiry, idempotent requestId, single-call cap, and UTC day rollover', () => {
    const ledger = createSpendReservationLedger({
      dailyCapCents: 50,
      maxSingleReservationCents: 30,
      reservationTtlMs: DEFAULT_RESERVATION_TTL_MS,
    });

    // Single-call cap enforced even when under daily cap.
    const tooBig = ledger.reserve({ requestId: 'big', tenantId: 't1', estimatedCents: 35, now: T0 });
    assert.equal(tooBig.allowed, false);
    assert.equal(tooBig.status, STATUS.BLOCKED);
    assert.equal(tooBig.reason, 'single-reservation-cap-exceeded');

    // First reservation succeeds; identical retry is idempotent and does not double-charge.
    const first = ledger.reserve({ requestId: 'idem-1', tenantId: 't1', estimatedCents: 30, now: T0 });
    const retry = ledger.reserve({ requestId: 'idem-1', tenantId: 't1', estimatedCents: 30, now: T0 + 1000 });
    assert.equal(first.allowed, true);
    assert.equal(first.idempotent, false);
    assert.equal(retry.allowed, true);
    assert.equal(retry.idempotent, true);
    assert.equal(ledger.snapshot({ now: T0 + 1000 }).activeReservedCents, 30);

    // Conflicting retry with same requestId but different amount fails closed.
    const conflict = ledger.reserve({ requestId: 'idem-1', tenantId: 't1', estimatedCents: 25, now: T0 + 1000 });
    assert.equal(conflict.allowed, false);
    assert.equal(conflict.status, STATUS.BLOCKED);
    assert.equal(conflict.reason, 'request-id-conflict');

    // Still active 1ms before TTL -> blocks 30c caller (30 + 30 > 50).
    const beforeTtl = ledger.reserve({ requestId: 'wait-1', tenantId: 't2', estimatedCents: 30, now: T0 + 299999 });
    assert.equal(beforeTtl.allowed, false);
    assert.equal(beforeTtl.reason, 'daily-cap-exceeded');

    // At TTL boundary -> stale reservation expires automatically, restoring capacity.
    const afterTtl = ledger.reserve({ requestId: 'wait-2', tenantId: 't2', estimatedCents: 30, now: T0 + 300000 });
    assert.equal(afterTtl.allowed, true);
    assert.equal(afterTtl.remainingCents, 20);

    // Late settle on expired reservation fails closed.
    const lateSettle = ledger.settle({ requestId: 'idem-1', actualCents: 10, now: T0 + 300001 });
    assert.equal(lateSettle.settled, false);
    assert.equal(lateSettle.reason, 'reservation-expired');

    // Settled spend resets on next UTC day.
    assert.equal(ledger.settle({ requestId: 'wait-2', actualCents: 30, now: T0 + 301000 }).settled, true);
    const nextDay = ledger.snapshot({ now: T0 + 86400000 });
    assert.equal(nextDay.settledCents, 0);
    assert.equal(nextDay.remainingCents, 50);
  });

  it('FAIL-CLOSED: invalid caps/clocks return NOT CHECKED and invalid amounts return BLOCKED', () => {
    for (const badOpts of [
      { dailyCapCents: 0 }, { dailyCapCents: -10 }, { dailyCapCents: NaN },
      { dailyCapCents: 10.5 }, { dailyCapCents: 100, maxSingleReservationCents: 0 },
      { dailyCapCents: 100, reservationTtlMs: -1 }, null,
    ]) {
      const bad = createSpendReservationLedger(badOpts);
      const r = bad.reserve({ requestId: 'x', tenantId: 't1', estimatedCents: 10, now: T0 });
      assert.equal(r.allowed, false);
      assert.equal(r.status, STATUS.NOT_CHECKED);
      assert.equal(bad.snapshot({ now: T0 }).status, STATUS.NOT_CHECKED);
    }

    const ledger = createSpendReservationLedger({ dailyCapCents: 100 });
    for (const badNow of [NaN, -1, 'not-a-date', new Date('invalid'), null]) {
      const r = ledger.reserve({ requestId: 'clk', tenantId: 't1', estimatedCents: 10, now: badNow });
      assert.equal(r.allowed, false);
      assert.equal(r.status, STATUS.NOT_CHECKED);
      assert.equal(r.reason, 'invalid-clock');
    }

    for (const badAmt of [0, -5, 1.5, NaN, Infinity, '10']) {
      const r = ledger.reserve({ requestId: 'amt', tenantId: 't1', estimatedCents: badAmt, now: T0 });
      assert.equal(r.allowed, false);
      assert.equal(r.status, STATUS.BLOCKED);
      assert.equal(r.reason, 'invalid-estimated-cents');
    }

    assert.equal(ledger.reserve({ requestId: '  ', estimatedCents: 10, now: T0 }).status, STATUS.BLOCKED);
    assert.equal(ledger.reserve({ requestId: 'ok-1', tenantId: '', estimatedCents: 10, now: T0 }).status, STATUS.BLOCKED);
    assert.equal(ledger.reserve({ requestId: 'ok-1', tenantId: 't1', estimatedCents: 10, now: T0 }).allowed, true);
    assert.equal(ledger.settle({ requestId: 'ok-1', actualCents: -1, now: T0 }).status, STATUS.BLOCKED);
    assert.equal(ledger.settle({ requestId: 'ok-1', actualCents: 0, now: T0 }).settled, true);
  });
});

'use strict';
// GT-C.5: invoice.payment_failed and charge.dispute.created, with Stripe-shaped fixtures.
// Control pair: a fresh event is applied; the same event replayed through the route ledger is a no-op.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { handleBillingEvent, BILLING_EVENT_TYPES } = require('../website/app/lib/stripe-webhook-events');

function deps(over = {}) {
  const calls = { lifecycle: [], sets: [], warn: [], error: [] };
  return {
    calls,
    ledger: { recordLifecycle: async (_s, e) => { calls.lifecycle.push(e); return over.fresh !== false; } },
    sql: {},
    setters: { continuous: async (_s, id, st) => calls.sets.push(['a', id, st]), mcp: async (_s, id, st) => calls.sets.push(['b', id, st]), noSlop: async (_s, id, st) => calls.sets.push(['c', id, st]) },
    log: { warn: (...a) => calls.warn.push(a), error: (...a) => calls.error.push(a) },
  };
}
const invoiceEvt = (sub) => ({ id: 'evt_inv1', type: 'invoice.payment_failed', created: 1800000000,
  data: { object: { id: 'in_1', object: 'invoice', subscription: sub, amount_due: 4900 } } });
const disputeEvt = { id: 'evt_dp1', type: 'charge.dispute.created', created: 1800000001,
  data: { object: { id: 'dp_1', charge: 'ch_1', reason: 'fraudulent', amount: 4900, currency: 'usd', evidence_details: { due_by: 1801000000 } } } };

describe('GT-C.5 billing events', () => {
  it('invoice.payment_failed marks the subscription past_due in every store', async () => {
    const d = deps();
    const r = await handleBillingEvent(invoiceEvt('sub_123'), d);
    assert.equal(r.status, 200);
    assert.deepEqual(d.calls.lifecycle, [{ subscriptionId: 'sub_123', status: 'past_due', at: 1800000000 }]);
    assert.deepEqual(d.calls.sets, [['a', 'sub_123', 'past_due'], ['b', 'sub_123', 'past_due'], ['c', 'sub_123', 'past_due']]);
  });
  it('newer invoice shape (parent.subscription_details) is read too', async () => {
    const d = deps();
    const e = invoiceEvt(undefined);
    e.data.object.parent = { subscription_details: { subscription: 'sub_new' } };
    await handleBillingEvent(e, d);
    assert.equal(d.calls.lifecycle[0].subscriptionId, 'sub_new');
  });
  it('control: a stale event is acknowledged and writes nothing', async () => {
    const d = deps({ fresh: false });
    const r = await handleBillingEvent(invoiceEvt('sub_123'), d);
    assert.equal(r.body.note, 'stale_lifecycle_event');
    assert.equal(d.calls.sets.length, 0);
  });
  it('a one-time invoice (no subscription) changes nothing', async () => {
    const d = deps();
    const r = await handleBillingEvent(invoiceEvt(null), d);
    assert.equal(r.body.note, 'invoice_without_subscription');
    assert.equal(d.calls.lifecycle.length, 0);
  });
  it('a ledger failure propagates so the route answers 500 and Stripe retries', async () => {
    const d = deps();
    d.ledger.recordLifecycle = async () => { throw new Error('db down'); };
    await assert.rejects(handleBillingEvent(invoiceEvt('sub_1'), d), /db down/);
  });
  it('a failing No-Slop store answers 500 (retry), a failing Continuous store does not', async () => {
    const d = deps();
    d.setters.continuous = async () => { throw new Error('db down'); };
    assert.equal((await handleBillingEvent(invoiceEvt('sub_1'), d)).status, 200);
    d.setters.noSlop = async () => { throw new Error('db down'); };
    assert.equal((await handleBillingEvent(invoiceEvt('sub_1'), d)).status, 500);
  });
  it('charge.dispute.created is logged at error level without mutating any store', async () => {
    const d = deps();
    const r = await handleBillingEvent(disputeEvt, d);
    assert.equal(r.status, 200);
    assert.equal(d.calls.error.length, 1);
    assert.equal(d.calls.error[0][1].reason, 'fraudulent');
    assert.equal(d.calls.sets.length + d.calls.lifecycle.length, 0);
  });
  it('control: an unrelated type is not handled here', async () => {
    assert.deepEqual(await handleBillingEvent({ id: 'e', type: 'customer.created' }, deps()), { handled: false });
    assert.deepEqual([...BILLING_EVENT_TYPES], ['invoice.payment_failed', 'charge.dispute.created']);
    const dd = deps();
    const sub = await handleBillingEvent({ id: 'e', type: 'customer.subscription.deleted', created: 5, data: { object: { id: 'sub_9', status: 'active' } } }, dd);
    assert.equal(dd.calls.sets[0][2], 'canceled', 'control: deleted maps to canceled whatever the payload status');
    assert.equal(sub.status, 200);
    assert.equal(sub.body.received, true);
  });
  it('pack sync gets the raw Stripe status and item ids; a failed invoice never reaches it', async () => {
    const d = deps(); const packs = [];
    d.setters.syncPacks = async (a) => { packs.push([a.subscriptionId, a.rawStatus, a.deleted, a.itemIds]); return true; };
    const sub = (type, status, items) => handleBillingEvent({ id: 'e', type, created: 5, data: { object: { id: 'sub_p', status, ...(items && { items: { data: items } }) } } }, d);
    await sub('customer.subscription.updated', 'active', [{ id: 'si_1' }, { id: 'si_2' }]);
    await sub('customer.subscription.updated', 'unpaid');
    await sub('customer.subscription.deleted', 'canceled');
    assert.deepEqual(packs, [['sub_p', 'active', false, ['si_1', 'si_2']], ['sub_p', 'unpaid', false, undefined], ['sub_p', 'canceled', true, undefined]]);
    await handleBillingEvent(invoiceEvt('sub_p'), d);
    assert.equal(packs.length, 3, 'control: invoice.payment_failed leaves packs alone');
  });
  it('a failed pack sync answers 500 so Stripe retries; a stale event never syncs', async () => {
    const e = { id: 'e', type: 'customer.subscription.updated', created: 5, data: { object: { id: 'sub_p', status: 'active' } } };
    const d = deps();
    d.setters.syncPacks = async () => false;
    const r = await handleBillingEvent(e, d);
    assert.equal(r.status, 500);
    assert.equal(r.body.error, 'entitlement_sync_failed');
    const stale = deps({ fresh: false });
    stale.setters.syncPacks = async () => { throw new Error('must not run'); };
    assert.equal((await handleBillingEvent(e, stale)).status, 200);
  });
});

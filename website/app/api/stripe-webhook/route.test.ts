import { afterAll, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';

// Covers signature, ledger, subscription and unpaid-checkout paths.

const sql = mock();
const after = mock();
const verifyStripeSignature = mock();
const runScanJob = mock();

const ledger = {
  claimEvent: mock(),
  finishEvent: mock(),
  recordLifecycle: mock(),
  lifecycleOf: mock(),
};
const continuous = { upsertSubscription: mock(), setSubscriptionStatus: mock() };
const mcp = {
  generateApiKey: mock(),
  upsertMcpSubscription: mock(),
  setMcpSubscriptionStatus: mock(),
  markKeyEmailed: mock(),
};
const noSlopStore = { setSubscriptionStatus: mock() };
const noSlop = { isNoSlopSession: mock(), fulfilNoSlopCheckout: mock() };
const mailer = { sendApiKeyEmail: mock() };

const fakes: Record<string, Record<string, unknown>> = {
  'next/server': {
    NextRequest: Request,
    NextResponse: { json: (body: unknown, init?: ResponseInit) => Response.json(body, init) },
    after,
  },
  '../../lib/db': { getDb: () => sql },
  '../../lib/stripe-signature': { verifyStripeSignature },
  '../../lib/stripe-event-ledger': ledger,
  '../../lib/continuous-subscription-store': continuous,
  '../../lib/mcp-subscription-store': mcp,
  '../../lib/no-slop-gate-store': noSlopStore,
  '../../lib/no-slop-gate-fulfilment': noSlop,
  '../../lib/digest-mailer': mailer,
  '../../lib/scan-executor': { runScanJob },
  '../../lib/server-spend-guard': { withPaidRun: (_paid: boolean, fn: () => unknown) => fn() },
};

// mock.module is process-wide, so keep the real exports and put them back afterwards.
const originals: Record<string, Record<string, unknown>> = {};
let POST: (req: any) => Promise<Response>;
let consoleSpies: Array<{ mockRestore: () => void }> = [];

beforeAll(async () => {
  for (const [specifier, fake] of Object.entries(fakes)) {
    originals[specifier] = { ...require(specifier) };
    mock.module(specifier, () => fake);
  }
  consoleSpies = [
    spyOn(console, 'warn').mockImplementation(() => {}),
    spyOn(console, 'error').mockImplementation(() => {}),
  ];
  ({ POST } = await import('./route'));
});

afterAll(() => {
  for (const [specifier, original] of Object.entries(originals)) {
    mock.module(specifier, () => original);
  }
  for (const spy of consoleSpies) spy.mockRestore();
});

beforeEach(() => {
  const all = [
    sql, after, verifyStripeSignature, runScanJob,
    ...Object.values(ledger), ...Object.values(continuous), ...Object.values(mcp),
    ...Object.values(noSlopStore), ...Object.values(noSlop), ...Object.values(mailer),
  ];
  for (const fn of all) fn.mockReset();

  sql.mockResolvedValue([]);
  verifyStripeSignature.mockReturnValue({ ok: true });
  ledger.claimEvent.mockResolvedValue('claimed');
  ledger.finishEvent.mockResolvedValue(undefined);
  ledger.recordLifecycle.mockResolvedValue(true);
  ledger.lifecycleOf.mockResolvedValue(null);
  continuous.upsertSubscription.mockResolvedValue({ status: 'active' });
  continuous.setSubscriptionStatus.mockResolvedValue(undefined);
  mcp.generateApiKey.mockReturnValue('test-api-key');
  mcp.upsertMcpSubscription.mockResolvedValue({ status: 'active', keyEmailedAt: null, keyIsCurrent: true });
  mcp.setMcpSubscriptionStatus.mockResolvedValue(undefined);
  mcp.markKeyEmailed.mockResolvedValue(undefined);
  noSlopStore.setSubscriptionStatus.mockResolvedValue(undefined);
  noSlop.isNoSlopSession.mockReturnValue(false);
  mailer.sendApiKeyEmail.mockResolvedValue({ ok: true });
});

function send(event: unknown) {
  return POST(
    new Request('http://localhost/api/stripe-webhook', {
      method: 'POST',
      headers: { 'stripe-signature': 'sig-header' },
      body: typeof event === 'string' ? event : JSON.stringify(event),
    }),
  );
}

function subscriptionEvent(type: string, status: string) {
  return { id: 'evt_sub', type, created: 1000, data: { object: { id: 'sub_123', status } } };
}

function checkout(session: Record<string, unknown>, type = 'checkout.session.completed') {
  return { id: 'evt_checkout', type, created: 1000, data: { object: { id: 'cs_123', ...session } } };
}

function mcpCheckout(overrides: Record<string, unknown> = {}) {
  return checkout({
    mode: 'subscription',
    subscription: 'sub_mcp',
    customer: 'cus_1',
    customer_email: 'buyer@example.com',
    metadata: { tier: 'mcp' },
    ...overrides,
  });
}

function continuousCheckout(metadata: Record<string, string> = { tier: 'continuous', repo_url: 'https://github.com/acme/app' }) {
  return checkout({ mode: 'subscription', subscription: 'sub_cont', customer: 'cus_2', metadata });
}

describe('signature and parsing', () => {
  test('rejects a bad signature before touching the ledger', async () => {
    verifyStripeSignature.mockReturnValue({ ok: false, reason: 'mismatch' });
    const res = await send({ id: 'evt_1' });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Invalid signature' });
    expect(ledger.claimEvent).not.toHaveBeenCalled();
  });

  test('verifies the raw body against the signature header', async () => {
    await send('{not json');
    expect(verifyStripeSignature.mock.calls[0].slice(0, 2)).toEqual(['{not json', 'sig-header']);
  });

  test('returns 400 for a signed body that is not JSON', async () => {
    const res = await send('{not json');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
  });
});

describe('event ledger', () => {
  test('acknowledges a duplicate without reprocessing', async () => {
    ledger.claimEvent.mockResolvedValue('duplicate');
    const res = await send(subscriptionEvent('customer.subscription.deleted', 'canceled'));
    expect(await res.json()).toEqual({ received: true, duplicate: true });
    expect(ledger.recordLifecycle).not.toHaveBeenCalled();
    expect(ledger.finishEvent).not.toHaveBeenCalled();
  });

  test('answers 409 while another delivery is in progress', async () => {
    ledger.claimEvent.mockResolvedValue('in_progress');
    const res = await send({ id: 'evt_1', type: 'invoice.paid' });
    expect(res.status).toBe(409);
  });

  test('answers 503 when the claim fails', async () => {
    ledger.claimEvent.mockRejectedValue(new Error('db down'));
    const res = await send({ id: 'evt_1', type: 'invoice.paid' });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'event_ledger_unavailable', state: 'not_checked' });
  });

  test('processes an event with no id without the ledger', async () => {
    const res = await send({ type: 'invoice.paid' });
    expect(await res.json()).toEqual({ received: true, handled: false });
    expect(ledger.claimEvent).not.toHaveBeenCalled();
    expect(ledger.finishEvent).not.toHaveBeenCalled();
  });

  test('records success for an unhandled event type', async () => {
    const res = await send({ id: 'evt_1', type: 'invoice.paid' });
    expect(res.status).toBe(200);
    expect(ledger.finishEvent).toHaveBeenCalledWith(sql, 'evt_1', true);
  });

  test('still answers 200 when recording the outcome fails', async () => {
    ledger.finishEvent.mockRejectedValue(new Error('write failed'));
    const res = await send({ id: 'evt_1', type: 'invoice.paid' });
    expect(res.status).toBe(200);
  });

  test('marks the event failed and answers 500 when processing throws', async () => {
    ledger.recordLifecycle.mockRejectedValue(new Error('boom'));
    const res = await send(subscriptionEvent('customer.subscription.updated', 'active'));
    expect(res.status).toBe(500);
    expect(ledger.finishEvent).toHaveBeenCalledWith(sql, 'evt_sub', false);
  });

  test('answers 503 when processing hits an unchecked schema', async () => {
    ledger.recordLifecycle.mockRejectedValue(Object.assign(new Error('schema'), { code: 'schema_not_checked' }));
    const res = await send(subscriptionEvent('customer.subscription.updated', 'active'));
    expect(res.status).toBe(503);
  });
});

describe('subscription lifecycle', () => {
  test.each([
    ['customer.subscription.updated', 'active', 'active'],
    ['customer.subscription.updated', 'trialing', 'active'],
    ['customer.subscription.updated', 'past_due', 'past_due'],
    ['customer.subscription.updated', 'unpaid', 'canceled'],
    ['customer.subscription.deleted', 'active', 'canceled'],
  ])('%s with Stripe status %s is stored as %s', async (type, stripeStatus, expected) => {
    const res = await send(subscriptionEvent(type, stripeStatus));
    expect(res.status).toBe(200);
    expect(ledger.recordLifecycle).toHaveBeenCalledWith(sql, { subscriptionId: 'sub_123', status: expected, at: 1000 });
    expect(continuous.setSubscriptionStatus).toHaveBeenCalledWith(sql, 'sub_123', expected);
    expect(mcp.setMcpSubscriptionStatus).toHaveBeenCalledWith(sql, 'sub_123', expected);
    expect(noSlopStore.setSubscriptionStatus).toHaveBeenCalledWith(sql, 'sub_123', expected);
  });

  test('ignores a stale lifecycle event', async () => {
    ledger.recordLifecycle.mockResolvedValue(false);
    const res = await send(subscriptionEvent('customer.subscription.updated', 'active'));
    expect(await res.json()).toEqual({ received: true, note: 'stale_lifecycle_event' });
    expect(continuous.setSubscriptionStatus).not.toHaveBeenCalled();
  });

  test('tolerates continuous and MCP store failures', async () => {
    continuous.setSubscriptionStatus.mockRejectedValue(new Error('x'));
    mcp.setMcpSubscriptionStatus.mockRejectedValue(new Error('y'));
    const res = await send(subscriptionEvent('customer.subscription.deleted', 'canceled'));
    expect(res.status).toBe(200);
    expect(noSlopStore.setSubscriptionStatus).toHaveBeenCalled();
  });

  test('asks Stripe to retry when the No-Slop store fails', async () => {
    noSlopStore.setSubscriptionStatus.mockRejectedValue(new Error('x'));
    const res = await send(subscriptionEvent('customer.subscription.deleted', 'canceled'));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'status_sync_failed' });
    expect(ledger.finishEvent).toHaveBeenCalledWith(sql, 'evt_sub', false);
  });
});

describe('subscription checkout', () => {
  test('ignores a late completion for a cancelled subscription', async () => {
    ledger.lifecycleOf.mockResolvedValue({ status: 'canceled', lastEventAt: 1001 });
    const res = await send(mcpCheckout());
    expect(await res.json()).toEqual({ received: true, note: 'superseded_by_cancellation' });
    expect(mcp.upsertMcpSubscription).not.toHaveBeenCalled();
    expect(mailer.sendApiKeyEmail).not.toHaveBeenCalled();
  });

  test('delivers nothing when a cancellation lands during the write', async () => {
    ledger.lifecycleOf
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ status: 'canceled', lastEventAt: 1000 });
    const res = await send(mcpCheckout());
    expect(await res.json()).toEqual({ received: true, note: 'superseded_by_cancellation' });
    expect(mcp.setMcpSubscriptionStatus).toHaveBeenCalledWith(sql, 'sub_mcp', 'canceled');
    expect(mailer.sendApiKeyEmail).not.toHaveBeenCalled();
  });

  test('does not act on an async payment result for a subscription', async () => {
    const res = await send(checkout({ mode: 'subscription' }, 'checkout.session.async_payment_succeeded'));
    expect(await res.json()).toEqual({ received: true });
    expect(continuous.upsertSubscription).not.toHaveBeenCalled();
  });

  test('passes through the No-Slop fulfilment response', async () => {
    noSlop.isNoSlopSession.mockReturnValue(true);
    noSlop.fulfilNoSlopCheckout.mockResolvedValue({ status: 500, body: { error: 'nope' } });
    const res = await send(mcpCheckout());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'nope' });
    expect(ledger.finishEvent).toHaveBeenCalledWith(sql, 'evt_checkout', false);
  });

  test('emails a new MCP key and records delivery', async () => {
    const res = await send(mcpCheckout());
    expect(await res.json()).toEqual({ received: true, subscription: true, tier: 'mcp' });
    expect(mailer.sendApiKeyEmail).toHaveBeenCalledWith({ to: 'buyer@example.com', apiKey: 'test-api-key' });
    expect(mcp.markKeyEmailed).toHaveBeenCalledWith(sql, 'sub_mcp');
  });

  test('does not resend an already delivered MCP key', async () => {
    mcp.upsertMcpSubscription.mockResolvedValue({ status: 'active', keyEmailedAt: '2026-01-01', keyIsCurrent: false });
    const res = await send(mcpCheckout());
    expect((await res.json()).note).toBe('already_delivered');
    expect(mailer.sendApiKeyEmail).not.toHaveBeenCalled();
  });

  test('does not send an MCP key that is no longer current', async () => {
    mcp.upsertMcpSubscription.mockResolvedValue({ status: 'active', keyEmailedAt: null, keyIsCurrent: false });
    const res = await send(mcpCheckout());
    expect((await res.json()).note).toBe('superseded');
    expect(mailer.sendApiKeyEmail).not.toHaveBeenCalled();
  });

  test('asks for a retry when the MCP upsert returns no row', async () => {
    mcp.upsertMcpSubscription.mockResolvedValue(null);
    const res = await send(mcpCheckout());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'persist_failed' });
  });

  test('asks for a retry when the key email fails', async () => {
    mailer.sendApiKeyEmail.mockResolvedValue({ ok: false, error: 'provider down' });
    const res = await send(mcpCheckout());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'key_email_failed' });
    expect(mcp.markKeyEmailed).not.toHaveBeenCalled();
  });

  test('tries three times to record delivery, then acknowledges', async () => {
    mcp.markKeyEmailed.mockRejectedValue(new Error('write failed'));
    const res = await send(mcpCheckout());
    expect(res.status).toBe(200);
    expect(mcp.markKeyEmailed).toHaveBeenCalledTimes(3);
  });

  test('acknowledges an MCP session with no subscription id', async () => {
    const res = await send(mcpCheckout({ subscription: null }));
    expect((await res.json()).note).toBe('missing_subscription_id');
    expect(mcp.upsertMcpSubscription).not.toHaveBeenCalled();
  });

  test('activates a continuous subscription with the newest known status', async () => {
    ledger.lifecycleOf.mockResolvedValue({ status: 'past_due', lastEventAt: 1001 });
    const res = await send(continuousCheckout());
    expect(await res.json()).toEqual({ received: true, subscription: true });
    expect(continuous.upsertSubscription).toHaveBeenCalledWith(sql, {
      stripeSubscriptionId: 'sub_cont',
      stripeCustomerId: 'cus_2',
      repoUrl: 'https://github.com/acme/app',
      status: 'past_due',
      customerEmail: null,
      notCancelledSince: 1000,
    });
  });

  test('acknowledges a continuous session with no repo URL', async () => {
    const res = await send(continuousCheckout({ tier: 'continuous' }));
    expect((await res.json()).note).toBe('missing_subscription_metadata');
    expect(continuous.upsertSubscription).not.toHaveBeenCalled();
  });

  test('asks for a retry when the continuous write fails', async () => {
    continuous.upsertSubscription.mockRejectedValue(new Error('db'));
    const res = await send(continuousCheckout());
    expect(res.status).toBe(500);
  });
});

describe('one-off checkout payment state', () => {
  test('does not start a scan for an unpaid session', async () => {
    const res = await send(checkout({ mode: 'payment', payment_status: 'unpaid' }));
    expect(await res.json()).toEqual({ received: true, note: 'awaiting_payment' });
    expect(after).not.toHaveBeenCalled();
    expect(runScanJob).not.toHaveBeenCalled();
  });

  test('marks a pending scan failed after an async payment failure', async () => {
    const res = await send(checkout({ mode: 'payment' }, 'checkout.session.async_payment_failed'));
    expect(await res.json()).toEqual({ received: true, paymentFailed: true });
    expect(sql).toHaveBeenCalledTimes(1);
    expect(sql.mock.calls[0][1]).toBe('cs_123');
  });

  test('asks for a retry when the failed status cannot be written', async () => {
    sql.mockRejectedValue(new Error('db'));
    const res = await send(checkout({ mode: 'payment' }, 'checkout.session.async_payment_failed'));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'status_sync_failed' });
  });
});

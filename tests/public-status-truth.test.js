'use strict';
/**
 * /status truth (2026-11-21 walkthrough): a stale signal is "not checked",
 * never operational; a deliberate pause is "paused", never "degraded"; the
 * page states the real refresh behaviour. Each case is a control pair.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { summarisePublicStatus, WEBHOOK_STALE_SECONDS, STATES } = require('../website/app/lib/public-status.js');

const NOW = Date.parse('2026-11-21T10:00:00Z');
const iso = (agoS) => new Date(NOW - agoS * 1000).toISOString();
function base(over = {}) {
  return {
    now: NOW,
    build: { version: '1.64.0', commit: 'abcdef1234567', builtAt: iso(3600) },
    readiness: { ready: true, healthReasons: [], healthNotes: [], missing_required: [], missing_important: [], invalid_placeholders: [] },
    queue: { queued: 0, running: 0, dead: 0, oldest_queued_age_s: null, recent: { checked: true, done: 5, dead: 0 } },
    worker: { lastActivityAt: iso(60) },
    webhooks: { configured: true, lastDeliveryAt: iso(120) },
    mcp: { reachable: true, status: 405 },
    payments: { mode: 'live', webhookConfigured: true, production: true },
    ...over,
  };
}
const comp = (s, n) => s.components.find((c) => c.name === n);

describe('webhook staleness', () => {
  it('names a ceiling of days, not minutes', () => {
    assert.ok(WEBHOOK_STALE_SECONDS >= 86400 && WEBHOOK_STALE_SECONDS <= 30 * 86400);
  });
  it('control: a delivery just inside the ceiling is operational', () => {
    const c = comp(summarisePublicStatus(base({ webhooks: { configured: true, lastDeliveryAt: iso(WEBHOOK_STALE_SECONDS - 60) } })), 'GitHub App webhooks');
    assert.strictEqual(c.state, 'operational');
  });
  it('71 days since the last delivery is not checked, never operational', () => {
    const c = comp(summarisePublicStatus(base({ webhooks: { configured: true, lastDeliveryAt: iso(71 * 86400) } })), 'GitHub App webhooks');
    assert.strictEqual(c.state, 'unknown');
    assert.ok(!/accepted/.test(c.detail), c.detail);
  });
});

describe('payments while sales are paused by design', () => {
  const testMode = { mode: 'test', webhookConfigured: true, production: true };
  it('control: test mode in production with sales open is still degraded', () => {
    assert.strictEqual(comp(summarisePublicStatus(base({ payments: { ...testMode, salesPaused: false } })), 'Payments').state, 'degraded');
  });
  it('paused reads paused, says so, and does not drag the overall verdict', () => {
    const s = summarisePublicStatus(base({ payments: { ...testMode, salesPaused: true } }));
    const c = comp(s, 'Payments');
    assert.strictEqual(c.state, 'paused');
    assert.match(c.detail, /paid scans are not on sale/i);
    assert.strictEqual(s.overall, 'operational');
    assert.match(s.headline, /Paid plans are not on sale yet/);
    assert.ok(STATES.includes('paused'));
  });
  it('paused + no payment key reads Paused, not Down (no checkout is offered)', () => {
    const c = comp(summarisePublicStatus(base({ payments: { mode: 'unset', webhookConfigured: false, production: true, salesPaused: true } })), 'Payments');
    assert.strictEqual(c.state, 'paused');
  });
  it('control: unpaused + no payment key is still Down', () => {
    assert.strictEqual(comp(summarisePublicStatus(base({ payments: { mode: 'unset', webhookConfigured: false, production: true, salesPaused: false } })), 'Payments').state, 'down');
  });
  it('real degradation elsewhere still shows while payments are paused', () => {
    const s = summarisePublicStatus(base({
      payments: { ...testMode, salesPaused: true },
      queue: { queued: 104, running: 1, dead: 0, oldest_queued_age_s: 73 * 60, recent: { checked: true, done: 5, dead: 0 } },
    }));
    assert.strictEqual(comp(s, 'Hosted scans').state, 'degraded');
    assert.strictEqual(s.overall, 'partial');
  });
});

describe('the page does not claim a refresh cadence the cache does not keep', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'website/app/status/page.tsx'), 'utf8');
  it('no "refreshes every" claim; has a Paused style', () => {
    assert.ok(!/refreshes every/i.test(page));
    assert.match(page, /paused:\s*\{/);
  });
});

describe('a paused row is not a measurement', () => {
  const dead = { error: true };
  const onlyPayments = { now: NOW, build: dead, readiness: dead, queue: dead, worker: dead, webhooks: dead, mcp: dead,
    payments: { mode: 'test', webhookConfigured: true, production: true, salesPaused: true } };
  it('every probe unverified + payments paused: not checked, never green', () => {
    const s = summarisePublicStatus(onlyPayments);
    assert.strictEqual(s.overall, 'unknown');
    assert.strictEqual(s.headline, 'Status could not be verified just now.');
  });
  it('control: one real operational measurement + paused stays operational', () => {
    const s = summarisePublicStatus({ ...onlyPayments, mcp: { reachable: true, status: 405 } });
    assert.strictEqual(s.overall, 'operational');
    assert.match(s.headline, /All systems operational/);
    assert.match(s.headline, /Paid plans are not on sale yet/);
  });
});

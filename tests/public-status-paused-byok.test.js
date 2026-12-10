'use strict';

const { describe, test, expect } = require('bun:test');
const { summarisePublicStatus } = require('../website/app/lib/public-status');
const { SALES_PAUSED_LEAD } = require('../website/app/lib/sales-pause');

const NOW = Date.parse('2026-12-01T12:00:00.000Z');

// The queue and worker readings are omitted on purpose: they read as "unknown",
// which does not change the overall verdict while other components are measured.
function readings({ readiness = {}, payments = {} } = {}) {
  return {
    now: NOW,
    readiness: {
      ready: true,
      missing_required: [],
      missing_important: [],
      invalid_placeholders: [],
      healthReasons: [],
      healthNotes: [],
      ...readiness,
    },
    webhooks: { configured: true, lastDeliveryAt: new Date(NOW - 60 * 1000).toISOString() },
    mcp: { reachable: true, status: 405 },
    payments: { mode: 'live', webhookConfigured: true, production: true, salesPaused: false, ...payments },
  };
}

function componentOf(summary, name) {
  return summary.components.find((c) => c.name === name);
}

describe('public status: sales paused', () => {
  for (const mode of ['unset', 'test', 'live', 'unknown']) {
    test(`payments in mode "${mode}" read as paused and cause no outage`, () => {
      const summary = summarisePublicStatus(
        readings({ payments: { mode, webhookConfigured: false, salesPaused: true } }),
      );

      expect(componentOf(summary, 'Payments').state).toBe('paused');
      expect(componentOf(summary, 'Payments').detail).toContain('paid scans are not on sale');
      expect(summary.overall).toBe('operational');
      expect(summary.headline).toStartWith('All systems operational.');
      expect(summary.headline).toContain(`${SALES_PAUSED_LEAD}.`);
    });
  }

  test('unset payments are still a major outage when sales are not paused', () => {
    const summary = summarisePublicStatus(readings({ payments: { mode: 'unset' } }));

    expect(componentOf(summary, 'Payments').state).toBe('down');
    expect(summary.overall).toBe('major');
    expect(summary.headline).toStartWith('Major outage');
    expect(summary.headline).not.toContain(SALES_PAUSED_LEAD);
  });

  test('only the boolean true pauses payments', () => {
    const summary = summarisePublicStatus(
      readings({ payments: { mode: 'unset', salesPaused: 'true' } }),
    );

    expect(componentOf(summary, 'Payments').state).toBe('down');
    expect(summary.overall).toBe('major');
  });

  test('a pause does not hide a real outage elsewhere', () => {
    const summary = summarisePublicStatus(
      readings({
        readiness: { ready: false },
        payments: { mode: 'unset', salesPaused: true },
      }),
    );

    expect(componentOf(summary, 'API').state).toBe('down');
    expect(summary.overall).toBe('major');
    expect(summary.headline).toContain(`${SALES_PAUSED_LEAD}.`);
  });
});

describe('public status: BYOK', () => {
  test('server-side AI off by design reads as paused, not as a fault', () => {
    const summary = summarisePublicStatus(readings({ readiness: { healthNotes: ['ai_byok'] } }));
    const ai = componentOf(summary, 'AI-assisted features');

    expect(ai.state).toBe('paused');
    expect(ai.detail).toContain('your own key (BYOK)');
    expect(summary.overall).toBe('operational');
  });

  test('a failing AI reading takes precedence over the BYOK note', () => {
    const summary = summarisePublicStatus(
      readings({ readiness: { healthReasons: ['deep_ai_not_ok'], healthNotes: ['ai_byok'] } }),
    );

    expect(componentOf(summary, 'AI-assisted features').state).toBe('degraded');
    expect(summary.overall).toBe('partial');
  });

  test('an unreadable health check takes precedence over the BYOK note', () => {
    const summary = summarisePublicStatus(
      readings({
        readiness: { healthReasons: ['deep_health_unreadable'], healthNotes: ['ai_byok'] },
      }),
    );

    expect(componentOf(summary, 'AI-assisted features').state).toBe('unknown');
  });

  // KNOWN BUG: headlineOf() appends SALES_PAUSED_LEAD when ANY component is
  // paused, so a BYOK deployment with sales open is told that sales are paused.
  // test.failing keeps the suite green until this is fixed; once it is, Bun will
  // report this test, and it should then become a plain test().
  test.failing('KNOWN BUG: BYOK with sales open must not announce a sales pause', () => {
    const summary = summarisePublicStatus(readings({ readiness: { healthNotes: ['ai_byok'] } }));

    expect(summary.headline).not.toContain(SALES_PAUSED_LEAD);
  });
});

describe('public status: paused rows are not measurements', () => {
  test('paused AI and payments beside unverified components read as unknown', () => {
    const summary = summarisePublicStatus({
      now: NOW,
      readiness: { healthReasons: [], healthNotes: ['ai_byok'] },
      payments: { mode: 'unset', salesPaused: true },
    });

    expect(componentOf(summary, 'AI-assisted features').state).toBe('paused');
    expect(componentOf(summary, 'Payments').state).toBe('paused');
    expect(summary.overall).toBe('unknown');
    expect(summary.headline).toBe('Status could not be verified just now.');
  });
});

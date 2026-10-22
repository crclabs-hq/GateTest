'use strict';

/**
 * Shared deps for the medic sweep tests (tests/medic-run.test.js and
 * tests/medic-secrets-apply-chain.test.js): the scan_queue router over the
 * store mock, and a fully healthy platform. One definition, imported by both.
 */
const mailTransport = require('../../website/app/lib/mail-transport');
const { renderEnv } = require('../../website/app/lib/secrets/render-env');

/** scan_queue reads routed on top of the store mock. */
function withQueue(sql, { queued = 0, oldestSeconds = null, lastClaimSeconds = 5 } = {}) {
  const inner = sql;
  async function routed(strings, ...values) {
    const text = strings.join(' ').toLowerCase();
    if (text.includes('from scan_queue')) {
      if (text.includes('min(created_at)')) {
        return [{ oldest_seconds: oldestSeconds, queued }];
      }
      return [{ queued, last_claim_seconds: lastClaimSeconds }];
    }
    if (text.includes('from platform_secrets')) return [];
    return inner(strings, ...values);
  }
  routed.state = inner.state;
  return routed;
}

function healthyDeps(sql, overrides = {}) {
  return {
    sql,
    env: { MAIL_PROVIDER: 'resend', RESEND_API_KEY: 're_test_fixture_not_a_key' }, // gluecron:allow-secret
    now: new Date('2026-10-09T12:00:00Z'),
    mailTransport,
    deliver: async () => ({ ok: true, id: 'receipt-1', provider: 'resend' }),
    fetchJson: async () => ({ status: 'ok', failing: [] }),
    // secrets:apply-chain fakes — a healthy, fully installed chain.
    secretsCrypto: { loadKeyring: () => ({}) },
    secretsMaterialize: { unitEnvPath: () => '/var/lib/gatetest/unit-env/platform.env' },
    // Nothing stored, and a rendered-empty platform.env: in sync.
    fs: { existsSync: () => true, readFileSync: () => renderEnv([], { now: Date.parse('2026-10-09T11:00:00Z') }) },
    ...overrides,
  };
}

module.exports = { withQueue, healthyDeps };

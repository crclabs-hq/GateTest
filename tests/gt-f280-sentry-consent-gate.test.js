'use strict';

// Control-pair tests for [GT-F.280] (KI 225): fail-closed Sentry Session Replay &
// sendDefaultPii opt-in consent gate + static Sentry config auditor.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  DEFAULT_REQUIRED_VERSION,
  evaluateTelemetryConsent,
  buildSentryReplayOptions,
  auditSentryConfigSource,
  auditRepoSentryConfigs,
} = require('../src/core/sentry-consent-gate');

const NOW = Date.parse('2026-12-05T00:00:00Z');
const FUTURE = Date.parse('2027-06-01T00:00:00Z');
const PAST = Date.parse('2026-01-01T00:00:00Z');
const REPO_ROOT = path.resolve(__dirname, '..');

describe('[GT-F.280] fail-closed telemetry consent evaluation', () => {
  it('denies missing, null, malformed, withdrawn, expired, and stale-version consent', () => {
    const deniedCases = [
      [undefined, 'MISSING_OR_MALFORMED_CONSENT'],
      [null, 'MISSING_OR_MALFORMED_CONSENT'],
      ['granted', 'MISSING_OR_MALFORMED_CONSENT'],
      [[], 'MISSING_OR_MALFORMED_CONSENT'],
      [{ sessionReplay: true, consentVersion: '0.9', expiresAt: FUTURE }, 'CONSENT_VERSION_MISMATCH'],
      [{ sessionReplay: true, consentVersion: DEFAULT_REQUIRED_VERSION, withdrawn: true }, 'CONSENT_WITHDRAWN'],
      [{ sessionReplay: true, consentVersion: DEFAULT_REQUIRED_VERSION, withdrawnAt: NOW }, 'CONSENT_WITHDRAWN'],
      [{ sessionReplay: true, consentVersion: DEFAULT_REQUIRED_VERSION, status: 'denied' }, 'CONSENT_STATUS_DENIED'],
      [{ sessionReplay: true, consentVersion: DEFAULT_REQUIRED_VERSION, expiresAt: PAST }, 'CONSENT_EXPIRED'],
      [{ sessionReplay: true, consentVersion: DEFAULT_REQUIRED_VERSION, expiresAt: 'not-a-date' }, 'MALFORMED_EXPIRY'],
      [{ sessionReplay: 'true', consentVersion: DEFAULT_REQUIRED_VERSION, expiresAt: FUTURE }, 'NO_EXPLICIT_OPT_IN'],
      [{ sessionReplay: false, consentVersion: DEFAULT_REQUIRED_VERSION, expiresAt: FUTURE }, 'NO_EXPLICIT_OPT_IN'],
    ];
    for (const [record, expectedReason] of deniedCases) {
      const decision = evaluateTelemetryConsent(record, { nowMs: NOW });
      assert.equal(decision.status, 'DENIED');
      assert.equal(decision.replayEnabled, false);
      assert.equal(decision.sendDefaultPii, false);
      assert.equal(decision.reason, expectedReason);
      const opts = buildSentryReplayOptions(record, { nowMs: NOW, replaysSessionSampleRate: 0.5, replaysOnErrorSampleRate: 1 });
      assert.equal(opts.replaysSessionSampleRate, 0);
      assert.equal(opts.replaysOnErrorSampleRate, 0);
      assert.equal(opts.sendDefaultPii, false);
      assert.equal(opts.maskAllText, true);
      assert.equal(opts.blockAllMedia, true);
    }
  });

  it('enforces maxAgeMs and requireExpiry fail-closed options', () => {
    const staleGrant = evaluateTelemetryConsent(
      { sessionReplay: true, consentVersion: DEFAULT_REQUIRED_VERSION, grantedAt: PAST },
      { nowMs: NOW, maxAgeMs: 30 * 24 * 60 * 60 * 1000 },
    );
    assert.equal(staleGrant.status, 'DENIED');
    assert.equal(staleGrant.reason, 'CONSENT_EXPIRED');

    const missingExpiry = evaluateTelemetryConsent(
      { sessionReplay: true, consentVersion: DEFAULT_REQUIRED_VERSION },
      { nowMs: NOW, requireExpiry: true },
    );
    assert.equal(missingExpiry.status, 'DENIED');
    assert.equal(missingExpiry.reason, 'MISSING_EXPIRY');
  });

  it('enables masked replay on explicit valid opt-in while keeping sendDefaultPii false unless policy-allowed', () => {
    const valid = { sessionReplay: true, sendDefaultPii: true, consentVersion: '2.0', expiresAt: FUTURE };
    const defaultPolicy = buildSentryReplayOptions(valid, {
      requiredVersion: '2.0', nowMs: NOW, replaysSessionSampleRate: 0.25, replaysOnErrorSampleRate: 0.8,
      maskAllText: false, blockAllMedia: false,
    });
    assert.equal(defaultPolicy.consentStatus, 'GRANTED');
    assert.equal(defaultPolicy.replayEnabled, true);
    assert.equal(defaultPolicy.replaysSessionSampleRate, 0.25);
    assert.equal(defaultPolicy.replaysOnErrorSampleRate, 0.8);
    assert.equal(defaultPolicy.sendDefaultPii, false);
    assert.equal(defaultPolicy.maskAllText, true);
    assert.equal(defaultPolicy.blockAllMedia, true);

    const piiAllowed = buildSentryReplayOptions(valid, { requiredVersion: '2.0', nowMs: NOW, allowPiiOptIn: true });
    assert.equal(piiAllowed.consentStatus, 'GRANTED');
    assert.equal(piiAllowed.sendDefaultPii, true);
    assert.equal(piiAllowed.maskAllText, true);
    assert.equal(piiAllowed.blockAllMedia, true);
  });
});

describe('[GT-F.280] static Sentry config auditor control pairs', () => {
  it('NEGATIVE CONTROL: passes default-off, commented, and consent-gated configs', () => {
    const cleanFixtures = [
      'Sentry.init({ sendDefaultPii: false, replaysSessionSampleRate: 0, replaysOnErrorSampleRate: 0 });',
      '// sendDefaultPii: true\n/* replaysSessionSampleRate: 0.5 replayIntegration() */\nSentry.init({ sendDefaultPii: false });',
      'if (hasConsent("replay")) { Sentry.init({ replaysSessionSampleRate: 0.1, integrations: [Sentry.replayIntegration()] }); }',
      'const c = evaluateTelemetryConsent(rec); Sentry.init({ sendDefaultPii: false, replaysSessionSampleRate: c.replayEnabled ? 0.1 : 0 });',
      'const opts = buildSentryReplayOptions(rec); Sentry.init({ sendDefaultPii: opts.sendDefaultPii, replaysSessionSampleRate: opts.replaysSessionSampleRate });',
      'Sentry.init({ sendDefaultPii: false, integrations: hasConsent("replay") ? [Sentry.replayIntegration()] : [] });',
    ];
    for (const src of cleanFixtures) {
      const res = auditSentryConfigSource('website/instrumentation-client.ts', src);
      assert.equal(res.status, 'PASSED', `expected PASSED for: ${src}`);
      assert.deepEqual(res.findings, []);
    }
  });

  it('POSITIVE CONTROL: blocks unconditional sendDefaultPii, replay rates, and replayIntegration', () => {
    const blockedFixtures = [
      ['Sentry.init({ sendDefaultPii: true });', 'security:sentry-unconditional-send-default-pii'],
      ['Sentry.init({ "sendDefaultPii": true });', 'security:sentry-unconditional-send-default-pii'],
      ['Sentry.init({ replaysSessionSampleRate: 0.1 });', 'security:sentry-unconditional-replay-sample-rate'],
      ['Sentry.init({ replaysOnErrorSampleRate: 1.0 });', 'security:sentry-unconditional-replay-sample-rate'],
      ['Sentry.init({ replaysSessionSampleRate: isProd ? 0.1 : 0 });', 'security:sentry-unconditional-replay-sample-rate'],
      ['Sentry.init({ replaysSessionSampleRate: hasConsent("replay") ? 0.1 : 0.05 });', 'security:sentry-unconditional-replay-sample-rate'],
      ['Sentry.init({ integrations: [Sentry.replayIntegration()] });', 'security:sentry-unconditional-replay-integration'],
      ['const ok = hasConsent("replay"); Sentry.init({ sendDefaultPii: true });', 'security:sentry-unconditional-send-default-pii'],
      ['const ok = hasConsent("replay"); Sentry.init({ integrations: [Sentry.replayIntegration()] });', 'security:sentry-unconditional-replay-integration'],
    ];
    for (const [src, expectedRule] of blockedFixtures) {
      const res = auditSentryConfigSource('website/instrumentation-client.ts', src);
      assert.equal(res.status, 'BLOCKED', `expected BLOCKED for: ${src}`);
      assert.ok(res.findings.some((f) => f.rule === expectedRule), `expected ${expectedRule} for: ${src}`);
    }
  });

  it('THREE-STATE HONESTY: reports NOT CHECKED on unparseable or unreadable source', () => {
    assert.equal(auditSentryConfigSource('broken.ts', 'Sentry.init({ sendDefaultPii: false').status, 'NOT CHECKED');
    assert.equal(auditSentryConfigSource('broken.ts', null).status, 'NOT CHECKED');
  });
});

describe('[GT-F.280] real-repo read-only Sentry config audit', () => {
  it('audits real website Sentry configs in this repository as PASSED with zero unparsed files', () => {
    const report = auditRepoSentryConfigs(REPO_ROOT);
    assert.equal(report.status, 'PASSED');
    assert.ok(report.checkedFiles >= 4);
    assert.equal(report.unparsedFiles, 0);
    assert.equal(report.blockingTotal, 0);
    const auditedPaths = report.files.map((f) => f.file);
    assert.ok(auditedPaths.includes(path.join('website', 'instrumentation-client.ts')));
    assert.ok(auditedPaths.includes(path.join('website', 'sentry.server.config.ts')));
    assert.ok(auditedPaths.includes(path.join('website', 'sentry.edge.config.ts')));
    assert.ok(auditedPaths.includes(path.join('website', 'instrumentation.ts')));
  });

  it('reports NOT CHECKED when no Sentry configs exist and BLOCKED on planted ungated repo config', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f280-'));
    try {
      const empty = auditRepoSentryConfigs(tmp);
      assert.equal(empty.status, 'NOT CHECKED');
      assert.equal(empty.reason, 'NO_SENTRY_CONFIG_FILES');

      fs.mkdirSync(path.join(tmp, 'website'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'website', 'instrumentation-client.ts'), 'Sentry.init({ sendDefaultPii: true, replaysSessionSampleRate: 0.2 });\n');
      const planted = auditRepoSentryConfigs(tmp);
      assert.equal(planted.status, 'BLOCKED');
      assert.equal(planted.blockingTotal, 2);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

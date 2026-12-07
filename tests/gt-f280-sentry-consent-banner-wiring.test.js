'use strict';
// Control-pair & real-repo tests for [GT-F.280] (KI 225): consent banner, browser storage helper, and Sentry Replay wiring.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const REPO_ROOT = path.resolve(__dirname, '..');
const coreGate = require('../src/core/sentry-consent-gate');
const consentModUrl = pathToFileURL(path.join(REPO_ROOT, 'website/app/lib/telemetry-consent.ts')).href;
const NOW = Date.parse('2026-12-07T10:00:00Z');

function makeMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    dump: () => Object.fromEntries(map.entries()),
  };
}

describe('[GT-F.280] browser telemetry consent storage & fail-closed gate', () => {
  it('denies missing, declined, expired, stale-version, corrupt, and unreadable storage', async () => {
    const mod = await import(consentModUrl);
    const key = mod.TELEMETRY_CONSENT_STORAGE_KEY;
    const throwingStore = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); }, removeItem: () => { throw new Error('blocked'); } };
    const cases = [
      makeMemoryStorage(),
      makeMemoryStorage({ [key]: '{bad-json' }),
      makeMemoryStorage({ [key]: '[]' }),
      makeMemoryStorage({ [key]: JSON.stringify({ status: 'granted', sessionReplay: true, consentVersion: '0.9', expiresAt: NOW + 60_000 }) }),
      makeMemoryStorage({ [key]: JSON.stringify({ status: 'granted', sessionReplay: true, consentVersion: mod.TELEMETRY_CONSENT_VERSION, expiresAt: NOW - 1000 }) }),
      throwingStore,
      null,
    ];
    for (const store of cases) {
      assert.equal(mod.hasConsent('replay', store, { nowMs: NOW, requireExpiry: true }), false);
      assert.equal(mod.hasConsent('pii', store, { nowMs: NOW, requireExpiry: true }), false);
      assert.equal(mod.hasRecordedConsentChoice(store, NOW), false);
      const o = mod.buildSentryReplayOptions(mod.getConsent(store), { nowMs: NOW, requireExpiry: true });
      assert.deepEqual([o.consentStatus, o.replayEnabled, o.replaysSessionSampleRate, o.replaysOnErrorSampleRate, o.sendDefaultPii, o.maskAllText, o.blockAllMedia], ['DENIED', false, 0, 0, false, true, true]);
    }
    const declinedStore = makeMemoryStorage();
    mod.declineTelemetryConsent({ storage: declinedStore, nowMs: NOW });
    assert.equal(mod.hasConsent('replay', declinedStore, { nowMs: NOW, requireExpiry: true }), false);
    assert.equal(mod.hasRecordedConsentChoice(declinedStore, NOW), true);
  });

  it('enables masked replay on explicit opt-in with zero PII and denies immediately on revoke', async () => {
    const mod = await import(consentModUrl);
    const store = makeMemoryStorage();
    const granted = mod.grantTelemetryConsent({ storage: store, nowMs: NOW });
    assert.equal(granted.sendDefaultPii, false);
    assert.equal(mod.hasConsent('replay', store, { nowMs: NOW, requireExpiry: true }), true);
    assert.equal(mod.hasConsent('pii', store, { nowMs: NOW, requireExpiry: true }), false);
    assert.equal(mod.hasRecordedConsentChoice(store, NOW), true);
    const o = mod.buildSentryReplayOptions(mod.getConsent(store), { nowMs: NOW, requireExpiry: true, replaysSessionSampleRate: 0.1, replaysOnErrorSampleRate: 1.0 });
    assert.deepEqual([o.consentStatus, o.replayEnabled, o.replaysSessionSampleRate, o.replaysOnErrorSampleRate, o.sendDefaultPii, o.maskAllText, o.blockAllMedia], ['GRANTED', true, 0.1, 1.0, false, true, true]);
    const storedKeys = Object.keys(JSON.parse(store.dump()[mod.TELEMETRY_CONSENT_STORAGE_KEY]));
    for (const forbidden of ['email', 'ip', 'userId', 'cookie', 'token']) assert.ok(!storedKeys.includes(forbidden));

    mod.revokeTelemetryConsent({ storage: store, nowMs: NOW + 1000 });
    const rev = mod.evaluateTelemetryConsent(mod.getConsent(store), { nowMs: NOW + 1000, requireExpiry: true });
    assert.deepEqual([rev.status, rev.replayEnabled, rev.sendDefaultPii, rev.reason], ['DENIED', false, false, 'CONSENT_WITHDRAWN']);
    assert.equal(mod.hasConsent('replay', store, { nowMs: NOW + 1000, requireExpiry: true }), false);
  });

  it('matches canonical src/core/sentry-consent-gate.js across control-pair records', async () => {
    const mod = await import(consentModUrl);
    assert.equal(mod.TELEMETRY_CONSENT_VERSION, coreGate.DEFAULT_REQUIRED_VERSION);
    const records = [
      null,
      { status: 'denied', sessionReplay: false, consentVersion: '1.0', expiresAt: NOW + 60_000 },
      { status: 'granted', sessionReplay: true, sendDefaultPii: true, consentVersion: '1.0', grantedAt: NOW, expiresAt: NOW + 60_000 },
      { status: 'granted', sessionReplay: true, consentVersion: '1.0', withdrawn: true, expiresAt: NOW + 60_000 },
      { status: 'granted', sessionReplay: true, consentVersion: '0.9', expiresAt: NOW + 60_000 },
      { status: 'granted', sessionReplay: true, consentVersion: '1.0', expiresAt: NOW - 1 },
    ];
    for (const rec of records) {
      const policy = { nowMs: NOW, requireExpiry: true, replaysSessionSampleRate: 0.1, replaysOnErrorSampleRate: 1.0 };
      assert.deepEqual(mod.evaluateTelemetryConsent(rec, policy), coreGate.evaluateTelemetryConsent(rec, policy));
      assert.deepEqual(mod.buildSentryReplayOptions(rec, policy), coreGate.buildSentryReplayOptions(rec, policy));
    }
  });
});

describe('[GT-F.280] real-repo Sentry wiring and ConsentBanner checks', () => {
  it('audits real repo Sentry configs as PASSED with 0 findings and verifies banner/client wiring', () => {
    const report = coreGate.auditRepoSentryConfigs(REPO_ROOT);
    assert.deepEqual([report.status, report.verdict, report.unparsedFiles, report.blockingTotal], ['PASSED', 'PASSED', 0, 0]);
    const clientReport = report.files.find((f) => f.file === path.join('website', 'instrumentation-client.ts'));
    assert.ok(clientReport && clientReport.status === 'PASSED' && clientReport.findings.length === 0);

    const layout = fs.readFileSync(path.join(REPO_ROOT, 'website/app/layout.tsx'), 'utf8');
    const client = fs.readFileSync(path.join(REPO_ROOT, 'website/instrumentation-client.ts'), 'utf8');
    const banner = fs.readFileSync(path.join(REPO_ROOT, 'website/app/components/ConsentBanner.tsx'), 'utf8');
    assert.match(layout, /import\s*\{\s*ConsentBanner\s*\}\s*from\s*["']\.\/components\/ConsentBanner["']/);
    assert.match(layout, /<ConsentBanner\s*\/>/);
    assert.match(client, /sendDefaultPii:\s*false/);
    assert.match(client, /buildSentryReplayOptions\(/);
    assert.match(client, /subscribeTelemetryConsent\(/);
    assert.match(client, /stop\(\{\s*flush:\s*false\s*\}\)/);
    assert.match(banner, /href="\/legal\/cookies"/);
    assert.match(banner, /motion-reduce:transition-none/);
    assert.match(banner, />\s*Decline\s*</);
    assert.match(banner, />\s*Accept\s*</);
  });
});

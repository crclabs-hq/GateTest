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
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => { map.set(k, String(v)); }, removeItem: (k) => { map.delete(k); }, dump: () => Object.fromEntries(map.entries()) };
}
function makeFlakyStorage({ throwRemove = false } = {}) {
  const base = makeMemoryStorage();
  const state = { failWrite: false, removeCalls: 0, base };
  const store = {
    getItem: (k) => base.getItem(k),
    setItem: (k, v) => { if (state.failWrite) throw new DOMException('quota', 'QuotaExceededError'); base.setItem(k, v); },
    removeItem: (k) => { state.removeCalls += 1; if (throwRemove && state.failWrite) throw new DOMException('blocked', 'QuotaExceededError'); base.removeItem(k); },
  };
  return { store, state };
}

describe('[GT-F.280] browser telemetry consent storage & fail-closed gate', () => {
  it('denies missing, declined, expired, stale-version, corrupt, and unreadable storage', async () => {
    const mod = await import(consentModUrl);
    const key = mod.TELEMETRY_CONSENT_STORAGE_KEY;
    const throwingStore = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); }, removeItem: () => { throw new Error('blocked'); } };
    const cases = [
      makeMemoryStorage(), makeMemoryStorage({ [key]: '{bad-json' }), makeMemoryStorage({ [key]: '[]' }),
      makeMemoryStorage({ [key]: JSON.stringify({ status: 'granted', sessionReplay: true, consentVersion: '0.9', expiresAt: NOW + 60_000 }) }),
      makeMemoryStorage({ [key]: JSON.stringify({ status: 'granted', sessionReplay: true, consentVersion: mod.TELEMETRY_CONSENT_VERSION, expiresAt: NOW - 1000 }) }),
      throwingStore, null,
    ];
    for (const store of cases) {
      assert.deepEqual([mod.hasConsent('replay', store, { nowMs: NOW, requireExpiry: true }), mod.hasConsent('pii', store, { nowMs: NOW, requireExpiry: true }), mod.hasRecordedConsentChoice(store, NOW)], [false, false, false]);
      const o = mod.buildSentryReplayOptions(mod.getConsent(store), { nowMs: NOW, requireExpiry: true });
      assert.deepEqual([o.consentStatus, o.replayEnabled, o.replaysSessionSampleRate, o.replaysOnErrorSampleRate, o.sendDefaultPii, o.maskAllText, o.blockAllMedia], ['DENIED', false, 0, 0, false, true, true]);
    }
    const declinedStore = makeMemoryStorage();
    mod.declineTelemetryConsent({ storage: declinedStore, nowMs: NOW });
    assert.deepEqual([mod.hasConsent('replay', declinedStore, { nowMs: NOW, requireExpiry: true }), mod.hasRecordedConsentChoice(declinedStore, NOW)], [false, true]);
  });

  it('enables masked replay on explicit opt-in with zero PII and denies immediately on revoke', async () => {
    const mod = await import(consentModUrl), store = makeMemoryStorage();
    const granted = mod.grantTelemetryConsent({ storage: store, nowMs: NOW });
    assert.deepEqual([granted.sendDefaultPii, mod.hasConsent('replay', store, { nowMs: NOW, requireExpiry: true }), mod.hasConsent('pii', store, { nowMs: NOW, requireExpiry: true }), mod.hasRecordedConsentChoice(store, NOW)], [false, true, false, true]);
    const o = mod.buildSentryReplayOptions(mod.getConsent(store), { nowMs: NOW, requireExpiry: true, replaysSessionSampleRate: 0.1, replaysOnErrorSampleRate: 1.0 });
    assert.deepEqual([o.consentStatus, o.replayEnabled, o.replaysSessionSampleRate, o.replaysOnErrorSampleRate, o.sendDefaultPii, o.maskAllText, o.blockAllMedia], ['GRANTED', true, 0.1, 1.0, false, true, true]);
    const storedKeys = Object.keys(JSON.parse(store.dump()[mod.TELEMETRY_CONSENT_STORAGE_KEY]));
    for (const forbidden of ['email', 'ip', 'userId', 'cookie', 'token']) assert.ok(!storedKeys.includes(forbidden));
    mod.revokeTelemetryConsent({ storage: store, nowMs: NOW + 1000 });
    const rev = mod.evaluateTelemetryConsent(mod.getConsent(store), { nowMs: NOW + 1000, requireExpiry: true });
    assert.deepEqual([rev.status, rev.replayEnabled, rev.sendDefaultPii, rev.reason, mod.hasConsent('replay', store, { nowMs: NOW + 1000, requireExpiry: true })], ['DENIED', false, false, 'CONSENT_WITHDRAWN', false]);
  });

  it('fails closed on revoke/decline even when localStorage.setItem and removeItem throw QuotaExceededError', async () => {
    const mod = await import(consentModUrl), key = mod.TELEMETRY_CONSENT_STORAGE_KEY;
    const prevWindow = globalThis.window, prevCustomEvent = globalThis.CustomEvent, target = new EventTarget();
    const makeWin = (store) => ({ localStorage: store, addEventListener: target.addEventListener.bind(target), removeEventListener: target.removeEventListener.bind(target), dispatchEvent: target.dispatchEvent.bind(target) });
    try {
      if (typeof globalThis.CustomEvent !== 'function') {
        globalThis.CustomEvent = class CustomEvent extends Event { constructor(t, init) { super(t); this.detail = init?.detail; } };
      }
      // Case 1: setItem throws QuotaExceededError, removeItem succeeds
      const f1 = makeFlakyStorage({ throwRemove: false });
      globalThis.window = makeWin(f1.store);
      const seen1 = [], unsub1 = mod.subscribeTelemetryConsent((rec) => seen1.push(rec));
      mod.grantTelemetryConsent();
      assert.equal(mod.hasConsent('replay'), true);
      f1.state.failWrite = true;
      mod.revokeTelemetryConsent();
      unsub1();
      assert.deepEqual([f1.state.removeCalls, f1.state.base.getItem(key), mod.hasConsent('replay'), mod.buildSentryReplayOptions(mod.getConsent(), { requireExpiry: true }).replayEnabled], [1, null, false, false]);
      assert.notEqual(mod.getConsent()?.status, 'granted');
      assert.deepEqual([seen1.at(-1)?.status, seen1.at(-1)?.withdrawn], ['denied', true]);

      // Case 2: BOTH setItem AND removeItem throw -> stale "granted" stays in store, yet all reads/subscribers fail closed
      const f2 = makeFlakyStorage({ throwRemove: true });
      globalThis.window = makeWin(f2.store);
      const seen2 = [], unsub2 = mod.subscribeTelemetryConsent((rec) => seen2.push(rec));
      mod.grantTelemetryConsent();
      assert.equal(mod.hasConsent('replay'), true);
      f2.state.failWrite = true;
      mod.revokeTelemetryConsent();
      assert.equal(f2.state.removeCalls, 1);
      assert.match(f2.state.base.getItem(key), /"status":"granted"/);
      assert.notEqual(mod.getConsent()?.status, 'granted');
      assert.deepEqual([mod.getConsent()?.withdrawn, mod.hasConsent('replay'), mod.buildSentryReplayOptions(mod.getConsent(), { requireExpiry: true }).replayEnabled], [true, false, false]);
      assert.deepEqual([seen2.at(-1)?.status, seen2.at(-1)?.withdrawn], ['denied', true]);

      mod.declineTelemetryConsent();
      assert.notEqual(mod.getConsent()?.status, 'granted');
      assert.deepEqual([mod.hasConsent('replay'), seen2.at(-1)?.status], [false, 'denied']);

      globalThis.window.dispatchEvent(new CustomEvent(mod.TELEMETRY_CONSENT_EVENT, {
        detail: { status: 'granted', sessionReplay: true, consentVersion: mod.TELEMETRY_CONSENT_VERSION, expiresAt: Date.now() + 60_000 },
      }));
      assert.equal(seen2.at(-1), null);

      const n = seen2.length;
      assert.deepEqual([mod.grantTelemetryConsent({ storage: null }).status, mod.grantTelemetryConsent().status, seen2.length], ['denied', 'denied', n]);
      unsub2();
    } finally { globalThis.window = prevWindow; globalThis.CustomEvent = prevCustomEvent; }
  });

  it('guards Sentry Replay on DSN/enabled client, prevents double instantiation, and stops without flushing on revoke', async () => {
    const mod = await import(consentModUrl);
    const policy = { requireExpiry: true, replaysSessionSampleRate: 0.1, replaysOnErrorSampleRate: 1.0 };
    function makeMockSentry({ hasDsn = true, enabled = true, isEnabled = true, dropGetReplay = false } = {}) {
      let replayCalls = 0, addCalls = 0, startCalls = 0, bufferCalls = 0, recordingMode, attachedReplay;
      const stopArgs = [], clientOptions = { enabled, replaysSessionSampleRate: 0, replaysOnErrorSampleRate: 0 };
      const client = { getDsn: () => (hasDsn ? { host: 'sentry.io' } : undefined), getOptions: () => clientOptions };
      const sentry = {
        getClient: () => client, isEnabled: () => isEnabled, getReplay: () => (dropGetReplay ? undefined : attachedReplay),
        replayIntegration: (opts) => {
          replayCalls += 1;
          if (replayCalls > 1) throw new Error('Multiple Sentry Session Replay instances are not supported');
          assert.deepEqual(opts, { maskAllText: true, blockAllMedia: true });
          return {
            start: () => { startCalls += 1; recordingMode = 'session'; },
            startBuffering: () => { bufferCalls += 1; recordingMode = 'buffer'; },
            getRecordingMode: () => recordingMode,
            stop: (o) => { stopArgs.push(o); recordingMode = undefined; return Promise.resolve(); },
          };
        },
        addIntegration: (i) => { addCalls += 1; attachedReplay = i; recordingMode = 'buffer'; },
      };
      return { sentry, clientOptions, counts: () => ({ replayCalls, addCalls, startCalls, bufferCalls, stopArgs }) };
    }
    for (const cfg of [{ dsn: '', hasDsn: false }, { dsn: undefined, hasDsn: false }, { dsn: 'https://abc@sentry.io/1', hasDsn: false }, { dsn: 'https://abc@sentry.io/1', hasDsn: true, enabled: false, isEnabled: false }]) {
      const store = makeMemoryStorage(), mock = makeMockSentry(cfg);
      mod.createReplayConsentSync({ dsn: cfg.dsn, policy, sentry: mock.sentry, storage: store })(mod.grantTelemetryConsent({ storage: store }));
      assert.deepEqual(mock.counts(), { replayCalls: 0, addCalls: 0, startCalls: 0, bufferCalls: 0, stopArgs: [] });
    }
    let roll = 0.5;
    const flaky = makeFlakyStorage({ throwRemove: true }), mock = makeMockSentry();
    const sync = mod.createReplayConsentSync({ dsn: 'https://abc@sentry.io/1', policy, sentry: mock.sentry, storage: flaky.store, random: () => roll });
    sync(mod.getConsent(flaky.store));
    assert.equal(mock.counts().replayCalls, 0);
    const granted1 = mod.grantTelemetryConsent({ storage: flaky.store });
    sync(granted1);
    assert.deepEqual([mock.counts().replayCalls, mock.counts().addCalls, mock.clientOptions.replaysSessionSampleRate, mock.clientOptions.replaysOnErrorSampleRate], [1, 1, 0.1, 1.0]);
    flaky.state.failWrite = true;
    sync(mod.revokeTelemetryConsent({ storage: flaky.store }));
    assert.deepEqual([mock.clientOptions.replaysSessionSampleRate, mock.clientOptions.replaysOnErrorSampleRate, mock.counts().stopArgs], [0, 0, [{ flush: false }]]);
    sync(granted1);
    assert.deepEqual([mock.counts().replayCalls, mock.clientOptions.replaysSessionSampleRate], [1, 0]);
    flaky.state.failWrite = false;
    sync(mod.grantTelemetryConsent({ storage: flaky.store }));
    assert.deepEqual([mock.counts().replayCalls, mock.counts().addCalls, mock.counts().bufferCalls, mock.counts().startCalls], [1, 1, 1, 0]);
    sync(mod.revokeTelemetryConsent({ storage: flaky.store }));
    roll = 0.05;
    sync(mod.grantTelemetryConsent({ storage: flaky.store }));
    assert.deepEqual([mock.counts().replayCalls, mock.counts().startCalls], [1, 1]);
    const store3 = makeMemoryStorage(), mockDrop = makeMockSentry({ hasDsn: true, dropGetReplay: true });
    const syncDrop = mod.createReplayConsentSync({ dsn: 'https://abc@sentry.io/1', policy, sentry: mockDrop.sentry, storage: store3, random: () => 0.5 });
    syncDrop(mod.grantTelemetryConsent({ storage: store3 }));
    syncDrop(mod.revokeTelemetryConsent({ storage: store3 }));
    syncDrop(mod.grantTelemetryConsent({ storage: store3 }));
    assert.deepEqual([mockDrop.counts().replayCalls, mockDrop.counts().stopArgs], [1, [{ flush: false }]]);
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

    const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    const layout = read('website/app/layout.tsx'), client = read('website/instrumentation-client.ts');
    const consentLib = read('website/app/lib/telemetry-consent.ts'), banner = read('website/app/components/ConsentBanner.tsx');
    for (const rx of [/import\s*\{\s*ConsentBanner\s*\}\s*from\s*["']\.\/components\/ConsentBanner["']/, /<ConsentBanner\s*\/>/]) assert.match(layout, rx);
    for (const rx of [/sendDefaultPii:\s*false/, /replaysSessionSampleRate:\s*0/, /replaysOnErrorSampleRate:\s*0/, /createReplayConsentSync\(/, /subscribeTelemetryConsent\(/]) assert.match(client, rx);
    assert.match(consentLib, /stop\(\{\s*flush:\s*false\s*\}\)/);
    for (const rx of [/href="\/legal\/cookies"/, /motion-reduce:transition-none/, />\s*Decline\s*</, />\s*Accept\s*</]) assert.match(banner, rx);
  });
});

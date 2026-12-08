'use strict';

/**
 * GT-F.145: Close WebRTC/STUN UDP SSRF bypass in src/core/ssrf-guard.js.
 * Proves WEBRTC_REFUSAL_SCRIPT, guardWebRtc, guardBrowserContext, and guardBrowser
 * strip WebRTC constructors fail-closed in node:vm and real headless Chromium.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { WEBRTC_REFUSAL_SCRIPT, guardWebRtc, guardBrowserContext, guardBrowser } = require('../src/core/ssrf-guard');
const { launchBrowser } = require('../src/core/browser-launcher');
const { analyzePlaywrightRouteContainment } = require('../src/core/playwright-route-containment');
const { loadPlaywright, browserUnavailable } = require('./helpers/browser');

const RTC_GLOBALS = ['RTCPeerConnection', 'webkitRTCPeerConnection', 'mozRTCPeerConnection', 'RTCDataChannel'];

function makeRtcSandbox() {
  const globals = {};
  for (const name of RTC_GLOBALS) {
    globals[name] = function FakeRtcCtor(cfg) { this.kind = name; this.cfg = cfg || null; };
  }
  const sandbox = vm.createContext(globals);
  sandbox.window = sandbox;
  sandbox.DOMException = class FakeDOMException extends Error {
    constructor(msg, name) { super(msg); this.name = name || 'DOMException'; }
  };
  return sandbox;
}

describe('GT-F.145 Control Pair 1: WEBRTC_REFUSAL_SCRIPT in node:vm', () => {
  it('negative control before script: all four WebRTC globals are constructible; after script: locked undefined', () => {
    const sandbox = makeRtcSandbox();
    for (const name of RTC_GLOBALS) {
      const inst = vm.runInContext(`new ${name}({ iceServers: [{ urls: "stun:169.254.169.254:3478" }] })`, sandbox);
      assert.equal(inst.kind, name, `${name} should be constructible before refusal script`);
    }

    // Apply refusal script twice to verify fail-closed strip and idempotency.
    vm.runInContext(WEBRTC_REFUSAL_SCRIPT, sandbox);
    vm.runInContext(WEBRTC_REFUSAL_SCRIPT, sandbox);

    for (const name of RTC_GLOBALS) {
      assert.equal(sandbox[name], undefined, `${name} must be undefined after refusal script`);
      const desc = Object.getOwnPropertyDescriptor(sandbox, name);
      assert.equal(desc.value, undefined, `${name} descriptor value must be undefined`);
      assert.equal(desc.writable, false, `${name} must be non-writable`);
      assert.equal(desc.configurable, false, `${name} must be non-configurable`);
      assert.throws(() => vm.runInContext(`new ${name}()`, sandbox), { name: 'TypeError' });
      assert.throws(() => vm.runInContext(`"use strict"; globalThis.${name} = function () {};`, sandbox), { name: 'TypeError' });
      vm.runInContext(`globalThis.${name} = function () {};`, sandbox);
      assert.equal(sandbox[name], undefined, `sloppy-mode reassignment must not restore ${name}`);
      assert.throws(
        () => vm.runInContext(`Object.defineProperty(globalThis, "${name}", { value: function () {} })`, sandbox),
        { name: 'TypeError' },
      );
    }
  });
});

describe('GT-F.145 Control Pair 2: guardBrowserContext & guardWebRtc wiring', () => {
  it('installs WEBRTC_REFUSAL_SCRIPT when routeWebSocket is present', async () => {
    const scripts = [];
    let routed = false;
    let wsRouted = false;
    await guardBrowserContext({
      route: async () => { routed = true; },
      routeWebSocket: async () => { wsRouted = true; },
      addInitScript: async (s) => { scripts.push(s); },
    });
    assert.equal(routed, true);
    assert.equal(wsRouted, true);
    assert.deepEqual(scripts, [WEBRTC_REFUSAL_SCRIPT]);
  });

  it('installs both WebSocket and WebRTC refusal scripts without colliding when routeWebSocket is absent', async () => {
    const scripts = [];
    await guardBrowserContext({ route: async () => {}, addInitScript: async (s) => { scripts.push(s); } });
    assert.equal(scripts.length, 2);
    assert.match(scripts[0], /WebSocket/);
    assert.equal(scripts[1], WEBRTC_REFUSAL_SCRIPT);

    const sandbox = makeRtcSandbox();
    sandbox.WebSocket = function FakeWS() { return { ok: true }; };
    for (const s of scripts) vm.runInContext(s, sandbox);
    assert.throws(() => vm.runInContext('new window.WebSocket("ws://127.0.0.1/")', sandbox), /WebSocket refused/);
    for (const name of RTC_GLOBALS) assert.equal(sandbox[name], undefined);
  });

  it('fails closed with explicit error when addInitScript is missing', async () => {
    const expected = /ssrf-guard: this browser context cannot disable WebRTC \(no addInitScript\)/;
    await assert.rejects(guardBrowserContext({ route: async () => {}, routeWebSocket: async () => {} }), expected);
    await assert.rejects(guardWebRtc({}), expected);
    await assert.rejects(guardWebRtc(null), expected);
  });
});

describe('GT-F.145 Control Pair 3: guardBrowser(browser, true) vs guardBrowser(browser, false)', () => {
  function makeMockBrowser() {
    const contextOpts = [], pageOpts = [], initScripts = [], routes = [];
    const ctx = {
      route: async (p) => routes.push(p),
      routeWebSocket: async () => {},
      addInitScript: async (s) => initScripts.push(s),
    };
    const browser = {
      newContext: async (o) => { contextOpts.push(o); return ctx; },
      newPage: async (o) => { pageOpts.push(o); return { context: () => ctx }; },
    };
    return { browser, contextOpts, pageOpts, initScripts, routes };
  }

  it('hosted=true wraps newContext and newPage with serviceWorkers:block and WEBRTC_REFUSAL_SCRIPT', async () => {
    const mock = makeMockBrowser();
    const guarded = guardBrowser(mock.browser, true);
    await guarded.newContext({ userAgent: 'gt-test', serviceWorkers: 'allow' });
    await guarded.newPage({ viewport: { width: 800, height: 600 } });
    assert.deepEqual(mock.contextOpts, [{ userAgent: 'gt-test', serviceWorkers: 'block' }]);
    assert.deepEqual(mock.pageOpts, [{ viewport: { width: 800, height: 600 }, serviceWorkers: 'block' }]);
    assert.equal(mock.routes.length, 2);
    assert.deepEqual(mock.initScripts, [WEBRTC_REFUSAL_SCRIPT, WEBRTC_REFUSAL_SCRIPT]);
  });

  it('control: hosted=false leaves local operator browser untouched', async () => {
    const mock = makeMockBrowser();
    const local = guardBrowser(mock.browser, false);
    assert.equal(local, mock.browser);
    await local.newContext({ userAgent: 'local-dev' });
    await local.newPage({ viewport: { width: 800, height: 600 } });
    assert.deepEqual(mock.contextOpts, [{ userAgent: 'local-dev' }]);
    assert.deepEqual(mock.pageOpts, [{ viewport: { width: 800, height: 600 } }]);
    assert.equal(mock.routes.length, 0);
    assert.equal(mock.initScripts.length, 0);
  });
});

describe('GT-F.145 Control Pair 4: static dogfood & real headless Chromium verification', () => {
  it('GT-F.145 AST rule recognizes WebRTC disablement in src/core/ssrf-guard.js', () => {
    const filePath = path.join(__dirname, '..', 'src', 'core', 'ssrf-guard.js');
    const analysis = analyzePlaywrightRouteContainment(fs.readFileSync(filePath, 'utf8'), { filePath });
    assert.equal(analysis.checked, true);
    assert.equal(analysis.unparsed, false);
    assert.equal(analysis.containment.hasRtcDisabled, true);
  });

  it('real Chromium: unguarded context exposes RTCPeerConnection; hosted guardBrowser strips and locks it', async (t) => {
    const { playwright, reason } = loadPlaywright();
    if (!playwright) return browserUnavailable(t, reason);
    let localBrowser, hostedBrowser;
    try {
      localBrowser = await launchBrowser(playwright.chromium, { headless: true });
      hostedBrowser = await launchBrowser(playwright.chromium, { headless: true });
    } catch (err) {
      if (localBrowser) await localBrowser.close().catch(() => { /* error-ok: cleanup */ });
      return browserUnavailable(t, String(err && err.message ? err.message : err).split('\n')[0]);
    }
    try {
      const probeHtml = 'data:text/html,<!doctype html><title>webrtc-probe</title>';
      const localCtx = await guardBrowser(localBrowser, false).newContext();
      const localPage = await localCtx.newPage();
      await localPage.goto(probeHtml);
      const before = await localPage.evaluate(() => ({
        rtc: typeof globalThis.RTCPeerConnection,
        dc: typeof globalThis.RTCDataChannel,
      }));
      assert.equal(before.rtc, 'function', 'negative control: unguarded Chromium exposes RTCPeerConnection');
      assert.equal(before.dc, 'function', 'negative control: unguarded Chromium exposes RTCDataChannel');
      await localCtx.close();

      const hostedCtx = await guardBrowser(hostedBrowser, true).newContext();
      const hostedPage = await hostedCtx.newPage();
      await hostedPage.goto(probeHtml);
      const after = await hostedPage.evaluate(() => {
        let ctorThrew = false;
        let defineThrew = false;
        try { new globalThis.RTCPeerConnection(); } catch { ctorThrew = true; }
        try { Object.defineProperty(globalThis, 'RTCPeerConnection', { value: function () {} }); } catch { defineThrew = true; }
        return {
          rtc: typeof globalThis.RTCPeerConnection,
          webkit: typeof globalThis.webkitRTCPeerConnection,
          moz: typeof globalThis.mozRTCPeerConnection,
          dc: typeof globalThis.RTCDataChannel,
          ctorThrew,
          defineThrew,
        };
      });
      assert.deepEqual(after, { rtc: 'undefined', webkit: 'undefined', moz: 'undefined', dc: 'undefined', ctorThrew: true, defineThrew: true });
      await hostedCtx.close();
    } finally {
      if (localBrowser) await localBrowser.close().catch(() => { /* error-ok: cleanup */ });
      if (hostedBrowser) await hostedBrowser.close().catch(() => { /* error-ok: cleanup */ });
    }
  });
});

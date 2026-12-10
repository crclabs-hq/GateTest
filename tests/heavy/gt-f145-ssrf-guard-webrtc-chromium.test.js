'use strict';

/**
 * GT-F.145: Real headless Chromium control-pair proof for WebRTC/STUN UDP SSRF strip.
 * Verifies guardBrowser(browser, true) strips and locks WebRTC globals in both the main
 * frame and a child about:blank iframe, while guardBrowser(browser, false) leaves local
 * operator browsers untouched. Isolated in tests/heavy/ so fast-suite-* shards stay
 * zero-Chromium while heavy-nightly runs it automatically.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { guardBrowser } = require('../../src/core/ssrf-guard');
const { launchBrowser } = require('../../src/core/browser-launcher');
const { loadPlaywright, browserUnavailable } = require('../helpers/browser');

describe('GT-F.145 real headless Chromium: main frame + about:blank iframe WebRTC strip', () => {
  it('unguarded guardBrowser(browser, false) exposes WebRTC; hosted guardBrowser(browser, true) strips and locks it in main frame and about:blank iframe', async (t) => {
    const { playwright, reason } = loadPlaywright();
    if (!playwright) return browserUnavailable(t, reason);
    let localBrowser;
    let hostedBrowser;
    try {
      localBrowser = await launchBrowser(playwright.chromium, { headless: true });
      hostedBrowser = await launchBrowser(playwright.chromium, { headless: true });
    } catch (err) {
      if (localBrowser) await localBrowser.close().catch(() => { /* error-ok: cleanup */ });
      return browserUnavailable(t, String(err && err.message ? err.message : err).split('\n')[0]);
    }

    const inspectPage = async (page) => page.evaluate(() => {
      const probe = (win) => {
        let ctorThrew = false;
        let defineThrew = false;
        try {
          new win.RTCPeerConnection();
        } catch {
          ctorThrew = true;
        }
        try {
          win.Object.defineProperty(win, 'RTCPeerConnection', { value: function () {} });
        } catch {
          defineThrew = true;
        }
        return {
          rtc: typeof win.RTCPeerConnection,
          webkit: typeof win.webkitRTCPeerConnection,
          moz: typeof win.mozRTCPeerConnection,
          dc: typeof win.RTCDataChannel,
          ctorThrew,
          defineThrew,
        };
      };
      const iframe = globalThis.document.createElement('iframe');
      iframe.src = 'about:blank';
      globalThis.document.body.appendChild(iframe);
      return {
        main: probe(globalThis),
        iframe: probe(iframe.contentWindow),
      };
    });

    try {
      const probeHtml = 'data:text/html,<!doctype html><title>webrtc-probe</title><body></body>';

      const localCtx = await guardBrowser(localBrowser, false).newContext();
      const localPage = await localCtx.newPage();
      await localPage.goto(probeHtml);
      const before = await inspectPage(localPage);
      assert.equal(before.main.rtc, 'function', 'negative control (main): unguarded Chromium exposes RTCPeerConnection');
      assert.equal(before.main.dc, 'function', 'negative control (main): unguarded Chromium exposes RTCDataChannel');
      assert.equal(before.iframe.rtc, 'function', 'negative control (about:blank iframe): unguarded Chromium exposes RTCPeerConnection');
      assert.equal(before.iframe.dc, 'function', 'negative control (about:blank iframe): unguarded Chromium exposes RTCDataChannel');
      await localCtx.close();

      const hostedCtx = await guardBrowser(hostedBrowser, true).newContext();
      const hostedPage = await hostedCtx.newPage();
      await hostedPage.goto(probeHtml);
      const after = await inspectPage(hostedPage);
      const stripped = {
        rtc: 'undefined',
        webkit: 'undefined',
        moz: 'undefined',
        dc: 'undefined',
        ctorThrew: true,
        defineThrew: true,
      };
      assert.deepEqual(after.main, stripped, 'hosted main frame must strip and lock all WebRTC globals');
      assert.deepEqual(after.iframe, stripped, 'hosted about:blank iframe must strip and lock all WebRTC globals');
      await hostedCtx.close();
    } finally {
      if (localBrowser) await localBrowser.close().catch(() => { /* error-ok: cleanup */ });
      if (hostedBrowser) await hostedBrowser.close().catch(() => { /* error-ok: cleanup */ });
    }
  });
});

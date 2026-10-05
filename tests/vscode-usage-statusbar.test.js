'use strict';

// =============================================================================
// VS Code status bar — the customer's 30-day usage (THE-FIFTY move 51, WP3)
// =============================================================================
// vscode-extension/engine/usage-meter.js is plain CommonJS (no `vscode` import),
// so it is loaded directly with fetch stubbed — nothing here touches the network.
// Control pairs (Doctrine #3), three-state honesty (Doctrine #1):
//   - key + canned 200  -> the segment carries the spend and the scan count
//   - no key            -> fetch is NEVER called, no segment, no tooltip
//   - fetch rejects     -> "not checked: <reason>", no number, and a later
//                          failure never leaves the earlier success on screen
// Plus the wiring: extension.ts must call the module, and the setting exists.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const EXT = path.resolve(__dirname, '..', 'vscode-extension');
const meterMod = require(path.join(EXT, 'engine', 'usage-meter.js'));

const BASE = 'https://usage.test';
const KEY = 'gt_live_' + 'b'.repeat(32);
const NOW = Date.parse('2026-10-05T12:00:00Z');

function stubFetch(status, body) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url: String(url), init });
    return { status, ok: status >= 200 && status < 300, json: async () => body };
  };
  fn.calls = calls;
  return fn;
}

function rejectingFetch(message) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url: String(url), init });
    throw new Error(message);
  };
  fn.calls = calls;
  return fn;
}

const REPORT = {
  summary: { events: 140, scans: 128, aiCalls: 9, tokensTotal: 15000, usdEstimated: 3.4172 },
};

describe('usage meter — key present, canned response', () => {
  it('puts the spend and scan count in the segment and the breakdown in the tooltip', async () => {
    const fetchFn = stubFetch(200, REPORT);
    const out = await meterMod.fetchUsage({ key: KEY, baseUrl: BASE, fetchFn, now: NOW });
    assert.equal(out.state, 'ok');
    assert.equal(out.text, '$3.42 · 128 scans');
    assert.match(out.tooltip, /Spend: \$3\.42/);
    assert.match(out.tooltip, /Scans: 128/);
    assert.match(out.tooltip, /AI calls: 9/);
    assert.match(out.tooltip, /Tokens: 15,000/);
    assert.equal(fetchFn.calls.length, 1);
    const { url, init } = fetchFn.calls[0];
    assert.ok(url.startsWith(`${BASE}/api/v1/usage?from=`), url);
    assert.ok(decodeURIComponent(url).includes('2026-09-05T12:00:00.000Z'), '30-day window');
    assert.equal(init.headers.Authorization, `Bearer ${KEY}`);
  });

  it('an account with no events gets a sentence in the tooltip, never "$0.00 · 0 scans"', async () => {
    const out = await meterMod.fetchUsage({
      key: KEY, baseUrl: BASE, now: NOW,
      fetchFn: stubFetch(200, { summary: { events: 0, scans: 0, usdEstimated: 0 } }),
    });
    assert.equal(out.state, 'ok');
    assert.equal(out.text, '');
    assert.match(out.tooltip, /none recorded yet/);
  });

  it('sub-cent spend prints four decimals; a single scan is singular', () => {
    assert.equal(meterMod.buildOk({ summary: { events: 1, scans: 1, usdEstimated: 0.0042 } }).text, '$0.0042 · 1 scan');
  });
});

describe('usage meter — no key', () => {
  it('fetchUsage with no key returns the empty state and never calls fetch', async () => {
    const fetchFn = stubFetch(200, REPORT);
    const out = await meterMod.fetchUsage({ key: '', baseUrl: BASE, fetchFn, now: NOW });
    assert.equal(out.state, 'none');
    assert.equal(out.text, '');
    assert.equal(out.tooltip, '');
    assert.equal(fetchFn.calls.length, 0);
  });

  it('resolveKey: the stored key wins over env; blanks are unset', () => {
    assert.equal(meterMod.resolveKey(' k1 ', { GATETEST_API_KEY: 'k2' }), 'k1');
    assert.equal(meterMod.resolveKey('', { GATETEST_API_KEY: ' k2 ' }), 'k2');
    assert.equal(meterMod.resolveKey('  ', {}), '');
    assert.equal(meterMod.resolveKey(undefined, undefined), '');
  });

  it('the meter makes no request and emits nothing without a key', async () => {
    const fetchFn = stubFetch(200, REPORT);
    const seen = [];
    const meter = meterMod.createUsageMeter({
      getKey: () => '', getBaseUrl: () => BASE, fetchFn, now: () => NOW, onChange: (s) => seen.push(s),
    });
    await meter.refresh();
    await meter.refresh(true);
    assert.equal(fetchFn.calls.length, 0);
    assert.equal(seen.length, 0);
    assert.equal(meter.current().state, 'none');
  });
});

describe('usage meter — failure is "not checked", not a number', () => {
  it('a rejected fetch surfaces the reason in the tooltip and carries no figure', async () => {
    const fetchFn = rejectingFetch('getaddrinfo ENOTFOUND usage.test');
    const out = await meterMod.fetchUsage({ key: KEY, baseUrl: BASE, fetchFn, now: NOW });
    assert.equal(out.state, 'not_checked');
    assert.equal(out.text, '');
    assert.match(out.tooltip, /not checked: getaddrinfo ENOTFOUND usage\.test/);
  });

  it('HTTP 401 names the refused key; the key itself never appears in the output', async () => {
    const out = await meterMod.fetchUsage({ key: KEY, baseUrl: BASE, fetchFn: stubFetch(401, {}), now: NOW });
    assert.equal(out.state, 'not_checked');
    assert.match(out.tooltip, /not checked: the API key was refused \(HTTP 401\)/);
    const echoing = rejectingFetch(`bad header Bearer ${KEY}`);
    const redacted = await meterMod.fetchUsage({ key: KEY, baseUrl: BASE, fetchFn: echoing, now: NOW });
    assert.ok(!redacted.tooltip.includes(KEY));
  });

  it('a 200 with no summary is not checked, not a zero', async () => {
    const out = await meterMod.fetchUsage({ key: KEY, baseUrl: BASE, fetchFn: stubFetch(200, {}), now: NOW });
    assert.equal(out.state, 'not_checked');
  });

  it('refuses to send the key over plain http to a non-loopback host, without calling fetch', async () => {
    const fetchFn = stubFetch(200, REPORT);
    const out = await meterMod.fetchUsage({ key: KEY, baseUrl: 'http://usage.test', fetchFn, now: NOW });
    assert.equal(out.state, 'not_checked');
    assert.equal(fetchFn.calls.length, 0);
    const local = await meterMod.fetchUsage({ key: KEY, baseUrl: 'http://127.0.0.1:3000', fetchFn, now: NOW });
    assert.equal(local.state, 'ok');
  });

  it('an empty base URL is not checked, never a request to a guessed host', async () => {
    const fetchFn = stubFetch(200, REPORT);
    const out = await meterMod.fetchUsage({ key: KEY, baseUrl: '', fetchFn, now: NOW });
    assert.equal(out.state, 'not_checked');
    assert.equal(fetchFn.calls.length, 0);
  });

  it('after a success, a failing refresh replaces the old figure instead of leaving it up', async () => {
    let t = NOW;
    let fetchFn = stubFetch(200, REPORT);
    const meter = meterMod.createUsageMeter({
      getKey: () => KEY, getBaseUrl: () => BASE, now: () => t,
      fetchFn: (...a) => fetchFn(...a),
    });
    await meter.refresh();
    assert.equal(meter.current().text, '$3.42 · 128 scans');
    fetchFn = rejectingFetch('socket hang up');
    t += meterMod.REFRESH_MS + 1;
    await meter.refresh();
    assert.equal(meter.current().state, 'not_checked');
    assert.equal(meter.current().text, '');
  });
});

describe('usage meter — at most hourly', () => {
  it('a second refresh inside the hour makes no request; force and the hour mark do; a failure also waits', async () => {
    let t = NOW;
    const fetchFn = stubFetch(200, REPORT);
    const meter = meterMod.createUsageMeter({ getKey: () => KEY, getBaseUrl: () => BASE, fetchFn, now: () => t });
    await meter.refresh();
    t += 59 * 60 * 1000;
    await meter.refresh();
    assert.equal(fetchFn.calls.length, 1, 'inside the hour');
    await meter.refresh(true);
    assert.equal(fetchFn.calls.length, 2, 'forced by a settings change');
    t += meterMod.REFRESH_MS;
    await meter.refresh();
    assert.equal(fetchFn.calls.length, 3, 'at the hour');

    const bad = rejectingFetch('down');
    const m2 = meterMod.createUsageMeter({ getKey: () => KEY, getBaseUrl: () => BASE, fetchFn: bad, now: () => t });
    await m2.refresh();
    await m2.refresh();
    assert.equal(bad.calls.length, 1, 'a failed attempt is not retried inside the hour');
  });

  it('clearing the key drops the segment at once', async () => {
    let key = KEY;
    const seen = [];
    const meter = meterMod.createUsageMeter({
      getKey: () => key, getBaseUrl: () => BASE, fetchFn: stubFetch(200, REPORT), now: () => NOW,
      onChange: (s) => seen.push(s.state),
    });
    await meter.refresh();
    key = '';
    await meter.refresh();
    assert.deepEqual(seen, ['ok', 'none']);
  });
});

describe('usage meter — wired into the extension', () => {
  const src = fs.readFileSync(path.join(EXT, 'src', 'extension.ts'), 'utf8');
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT, 'package.json'), 'utf8'));

  it('extension.ts loads the module, starts it, and renders the segment and tooltip in setStatus', () => {
    assert.match(src, /engine['"], ['"]usage-meter\.js/);
    assert.match(src, /startUsageMeter\(context\)/);
    assert.match(src, /statusBarItem\.text = `[^`]*\$\{usage\}`/);
    assert.match(src, /statusBarItem\.tooltip = usageState/);
  });

  it('the usage fetch never raises a popup and names no host', () => {
    const fn = src.slice(src.indexOf('function startUsageMeter'), src.indexOf('function openFixDashboard'));
    assert.match(fn, /async function setApiKey/, 'the slice covers the key command too');
    assert.ok(fn.length > 100);
    assert.doesNotMatch(fn, /show(Error|Warning|Information)Message/);
    assert.doesNotMatch(fn, /https?:\/\//);
    assert.doesNotMatch(fs.readFileSync(path.join(EXT, 'engine', 'usage-meter.js'), 'utf8'), /gatetest\.(io|ai)/);
  });

  it('keeps the key in SecretStorage behind a command, never a setting, and ships the module in the vsix', () => {
    assert.ok(manifest.contributes.commands.some((c) => c.command === 'gatetest.setApiKey'));
    assert.ok(manifest.contributes.menus.commandPalette.some((c) => c.command === 'gatetest.setApiKey'));
    assert.ok(!('gatetest.apiKey' in manifest.contributes.configuration.properties));
    assert.match(src, /secrets\.store\(meter\.KEY_STORAGE_ID/);
    assert.match(src, /registerCommand\('gatetest\.setApiKey', setApiKey\)/);
    assert.match(fs.readFileSync(path.join(EXT, 'test', 'packaged-vsix.test.js'), 'utf8'), /engine\/usage-meter\.js/);
  });
});

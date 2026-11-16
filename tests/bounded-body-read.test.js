'use strict';
// =============================================================================
// A hostile site must not hold our process: every body read is bounded
// (audit 2026-11-16, ADR-018 section 1). Real HTTP server on 127.0.0.1 in the
// test, no third-party host.
//   control pair: a body that never ends is cut at the deadline and at the byte
//   cap (memory bounded, socket released); a normal small body comes back intact.
// =============================================================================
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('http');

const { readBounded, readBoundedText, BodyIncompleteError } = require('../src/core/bounded-body');
const { fetchLivePage } = require('../src/core/live-scan-config');
const { fetchLivePageUnderDeadline } = require('../website/app/lib/live-scan-deadline');

const SMALL = '<html><head><title>hi</title></head><body>hello</body></html>';
const state = { closed: 0 };
let srv; let base;
const timers = new Set();

function handler(req, res) {
  const p = (req.url || '/').split('?')[0];
  if (p === '/small') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(SMALL); }
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.flushHeaders();
  const chunk = Buffer.alloc(p === '/forever' ? 64 * 1024 : 1, 0x61);
  const t = setInterval(() => { res.write(chunk); }, p === '/forever' ? 1 : 40);
  timers.add(t);
  res.on('close', () => { clearInterval(t); timers.delete(t); state.closed += 1; });
}

before(async () => {
  srv = http.createServer(handler);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.address().port}`;
});
after(async () => {
  for (const t of timers) clearInterval(t);
  srv.closeAllConnections();
  await new Promise((r) => srv.close(r));
});

async function waitFor(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await new Promise((r) => setTimeout(r, 20)); }
  return false;
}

describe('readBounded: the control pair', () => {
  it('(b) a normal small body is returned intact', async () => {
    const res = await fetch(`${base}/small`);
    const r = await readBounded(res, { maxBytes: 1024 * 1024, signal: AbortSignal.timeout(5000) });
    assert.strictEqual(r.reason, 'complete');
    assert.strictEqual(r.complete, true);
    assert.strictEqual(r.text, SMALL);
  });

  it('(a) a body that streams forever is cut at the byte cap, memory bounded, stream released', async () => {
    const closedBefore = state.closed;
    const heap0 = process.memoryUsage().heapUsed;
    const res = await fetch(`${base}/forever`);
    const r = await readBounded(res, { maxBytes: 200 * 1024, signal: AbortSignal.timeout(5000) });
    assert.strictEqual(r.reason, 'cap');
    assert.strictEqual(r.bytes, 200 * 1024);
    assert.strictEqual(r.text.length, 200 * 1024);
    assert.ok(process.memoryUsage().heapUsed - heap0 < 64 * 1024 * 1024, 'heap stayed bounded');
    assert.ok(await waitFor(() => state.closed > closedBefore), 'the server saw the connection released');
  });

  it('(a) a body that trickles is aborted at the deadline, not read to its end', async () => {
    const closedBefore = state.closed;
    const ac = new AbortController();
    const res = await fetch(`${base}/trickle`, { signal: ac.signal });
    const t0 = Date.now();
    setTimeout(() => ac.abort(), 250);
    const r = await readBounded(res, { maxBytes: 1024 * 1024, signal: ac.signal });
    assert.strictEqual(r.reason, 'deadline');
    assert.strictEqual(r.complete, false);
    assert.ok(Date.now() - t0 < 2000, 'returned at the deadline');
    assert.ok(await waitFor(() => state.closed > closedBefore), 'the server saw the connection released');
  });

  it('readBoundedText throws on a partial body and returns a capped prefix', async () => {
    const ac = new AbortController();
    const res = await fetch(`${base}/trickle`, { signal: ac.signal });
    setTimeout(() => ac.abort(), 200);
    await assert.rejects(() => readBoundedText(res, { maxBytes: 1024, signal: ac.signal }), BodyIncompleteError);
    const res2 = await fetch(`${base}/forever`);
    const text = await readBoundedText(res2, { maxBytes: 1000, signal: AbortSignal.timeout(5000) });
    assert.strictEqual(text.length, 1000);
  });

  it('a response that only has text() (a test double) is still read and capped', async () => {
    const r = await readBounded({ text: async () => 'x'.repeat(50) }, { maxBytes: 10 });
    assert.deepStrictEqual([r.text, r.reason], ['x'.repeat(10), 'cap']);
  });
});

describe('fetchLivePage: the body read has the deadline too', () => {
  const local = { allowPrivateNetwork: true };
  it('control: a normal page is fetched whole', async () => {
    const p = await fetchLivePage(`${base}/small`, { ...local, timeoutMs: 3000 });
    assert.ok(p && p.html === SMALL && p.status === 200);
  });
  it('a trickling body resolves null at timeoutMs (not checked), not after the trickle ends', async () => {
    const t0 = Date.now();
    assert.strictEqual(await fetchLivePage(`${base}/trickle`, { ...local, timeoutMs: 300 }), null);
    assert.ok(Date.now() - t0 < 2500);
  });
  it('an endless body resolves null at the byte cap, never a truncated page', async () => {
    assert.strictEqual(await fetchLivePage(`${base}/forever`, { ...local, timeoutMs: 5000, maxBytes: 100 * 1024 }), null);
  });
  it('the route deadline (an outer signal) aborts the read', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    const t0 = Date.now();
    assert.strictEqual(await fetchLivePage(`${base}/trickle`, { ...local, timeoutMs: 20000, signal: ac.signal }), null);
    assert.ok(Date.now() - t0 < 3000);
  });
});

describe('fetchLivePageUnderDeadline: the shared route deadline', () => {
  const fetchOpts = { allowPrivateNetwork: true };
  it('control: a normal page comes back', async () => {
    const p = await fetchLivePageUnderDeadline(`${base}/small`, { budgetMs: 5000, fetchOpts });
    assert.ok(p && p.html === SMALL);
  });
  it('a trickling target is cut at the budget and its stream released', async () => {
    const closedBefore = state.closed;
    const t0 = Date.now();
    const p = await fetchLivePageUnderDeadline(`${base}/trickle`, { budgetMs: 300, timeoutMs: 20000, fetchOpts });
    assert.strictEqual(p, null);
    assert.ok(Date.now() - t0 < 2500);
    assert.ok(await waitFor(() => state.closed > closedBefore), 'the underlying read was aborted, not merely abandoned');
  });
});

const MODULES = [
  'wp-malware-patterns', 'wp-backup-validation', 'wp-plugin-cve-check', 'wp-theme-abandonment',
  'wp-admin-protection', 'wp-xmlrpc-exposed', 'wp-php-version-eol', 'wp-user-enumerate', 'wp-version-leak',
];

describe('every wp module _defaultFetch: bounded, and a partial body is not a result', () => {
  for (const name of MODULES) {
    const Mod = require(`../src/modules/${name}`);
    const make = () => Object.assign(new Mod(), { hosted: false });
    it(`${name}: small body intact`, async () => {
      const r = await make()._defaultFetch(`${base}/small`, { timeoutMs: 3000 });
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.body, SMALL);
    });
    it(`${name}: trickling body rejects at the timeout`, async () => {
      const t0 = Date.now();
      await assert.rejects(() => make()._defaultFetch(`${base}/trickle`, { timeoutMs: 300 }), BodyIncompleteError);
      assert.ok(Date.now() - t0 < 2500);
    });
    it(`${name}: endless body is capped, memory bounded`, async () => {
      const heap0 = process.memoryUsage().heapUsed;
      const r = await make()._defaultFetch(`${base}/forever`, { timeoutMs: 5000 });
      assert.ok(r.body.length <= 256 * 1024 && r.body.length >= 1000);
      assert.ok(process.memoryUsage().heapUsed - heap0 < 64 * 1024 * 1024);
    });
  }
});

describe('a module that could not read the body reports NOT CHECKED, never a pass', () => {
  async function runMod(name, cfgKey) {
    const Mod = require(`../src/modules/${name}`);
    const checks = [];
    const result = { checks, addCheck(id, passed, meta) { checks.push({ id, passed, ...(meta || {}) }); }, addInfo() {} };
    await Object.assign(new Mod(), { hosted: false }).run(result, { projectRoot: process.cwd(), targetUrl: `${base}/trickle`, [cfgKey]: { timeoutMs: 1000 } });
    return checks;
  }
  for (const [name, key, id] of [
    ['wp-malware-patterns', 'wpMalwarePatterns', 'wp-malware:fetch-error'],
    ['wp-plugin-cve-check', 'wpPluginCveCheck', 'wp-plugin-cve:fetch-error'],
    ['wp-theme-abandonment', 'wpThemeAbandonment', 'wp-theme:fetch-error'],
    ['wp-php-version-eol', 'wpPhpVersionEol', 'wp-php-eol:homepage-error'],
  ]) {
    it(`${name}: trickled homepage -> ${id}, no clean summary`, async () => {
      const checks = await runMod(name, key);
      const hit = checks.find((c) => c.id === id);
      assert.ok(hit, `expected ${id}, got ${checks.map((c) => c.id).join(',')}`);
      assert.ok(hit.notChecked === true || /NOT CHECKED|could not|Could not/i.test(hit.message || ''));
    });
  }
});

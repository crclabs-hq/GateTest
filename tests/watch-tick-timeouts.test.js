'use strict';
// The watchdog tick's three internal fetches are each bounded by an abort and
// draw on one shared deadline. No network, injected fetch, timers and clock.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
const calls = require(path.join(ROOT, 'website/app/lib/watch-tick-calls.js'));

// A manual timer: nothing fires until the test calls fire().
function fakeTimers() {
  const pending = new Map();
  let n = 0;
  return {
    setTimer: (fn, ms) => { const id = ++n; pending.set(id, { fn, ms }); return id; },
    clearTimer: (id) => { pending.delete(id); },
    pending,
    fire: () => { for (const [id, t] of [...pending]) { pending.delete(id); t.fn(); } },
  };
}
const hangs = () => (url, init) => new Promise((_, reject) => {
  init.signal.addEventListener('abort', () => reject(new Error('aborted')));
});
const hangsIgnoringSignal = () => () => new Promise(() => {});
const okJson = (body, status = 200) => async () => ({ ok: status < 400, status, json: async () => body });
const deps = (fetchImpl, timers, extra = {}) => ({
  fetch: fetchImpl, deriveAdminToken: () => 'tok', timers: { setTimer: timers.setTimer, clearTimer: timers.clearTimer }, ...extra,
});
const fixedDeadline = (ms) => ({ remaining: () => ms });

test('caps are 30 / 30 / 25 s inside a 50 s shared deadline', () => {
  assert.equal(calls.SCAN_SERVER_CAP_MS, 30_000);
  assert.equal(calls.SCAN_RUN_CAP_MS, 30_000);
  assert.equal(calls.SCAN_FIX_CAP_MS, 25_000);
  assert.ok(calls.TICK_DEADLINE_MS < 60_000, 'deadline must sit inside maxDuration 60');
});

test('scanServer: a hung call is aborted at its cap and is not-checked, not healthy', async () => {
  const t = fakeTimers();
  const p = calls.scanServer('https://x.example', 'http://b', deps(hangs(), t, { deadline: fixedDeadline(50_000) }));
  assert.equal([...t.pending.values()][0].ms, 30_000);
  t.fire();
  const r = await p;
  assert.match(r.notChecked, /scan\/server: no answer within 30000 ms/);
  assert.equal(r.status, undefined);
  assert.equal(t.pending.size, 0, 'timer cleared');
});

test('scanRepo: a fetch that ignores the signal is still bounded', async () => {
  const t = fakeTimers();
  const p = calls.scanRepo('o/r', 'http://b', deps(hangsIgnoringSignal(), t, { deadline: fixedDeadline(50_000) }));
  t.fire();
  assert.match((await p).notChecked, /scan\/run: no answer within 30000 ms/);
});

test('the shared deadline tightens the budget and, once spent, nothing is attempted', async () => {
  const t = fakeTimers();
  const p = calls.scanRepo('o/r', 'http://b', deps(hangs(), t, { deadline: fixedDeadline(7_000) }));
  assert.equal([...t.pending.values()][0].ms, 7_000);
  t.fire();
  assert.match((await p).notChecked, /7000 ms/);

  let fetched = 0;
  const spent = await calls.scanRepo('o/r', 'http://b', deps(async () => { fetched++; }, fakeTimers(), { deadline: fixedDeadline(0) }));
  assert.match(spent.notChecked, /not attempted/);
  assert.equal(fetched, 0);
});

test('control: fast responses keep their behaviour and clear the timer', async () => {
  const t = fakeTimers();
  const s = await calls.scanServer('https://x.example', 'http://b', deps(okJson({ totalIssues: 0 }), t, { deadline: fixedDeadline(50_000) }));
  assert.deepEqual(s, { totalIssues: 0, status: 'healthy', cut: false });
  assert.equal(t.pending.size, 0);
  const d = await calls.scanServer('x', 'http://b', deps(okJson({ totalIssues: 9 }), fakeTimers(), { deadline: fixedDeadline(50_000) }));
  assert.equal(d.status, 'down');
  const r = await calls.scanRepo('o/r', 'http://b', deps(okJson({ totalIssues: 0, checked: 'partial', modules: [] }), fakeTimers(), { deadline: fixedDeadline(50_000) }));
  assert.equal(r.status, 'unknown');
  assert.equal(r.cut, true);
  assert.equal(await calls.scanRepo('o/r', 'http://b', deps(okJson({}, 500), fakeTimers(), { deadline: fixedDeadline(50_000) })), null);
});

test('requestAutoFix: hang is not-checked at 25 s; fast path sends the automatic-caller header', async () => {
  const t = fakeTimers();
  const args = { target: 'o/r', issues: [{ file: 'a.js', issue: 'x', module: 'm' }], baseUrl: 'http://b', automaticHeader: ['x-auto', 'watch'] };
  const p = calls.requestAutoFix(args, deps(hangs(), t, { deadline: fixedDeadline(50_000) }));
  assert.equal([...t.pending.values()][0].ms, 25_000);
  t.fire();
  assert.match((await p).notChecked, /scan\/fix: no answer within 25000 ms/);

  let seen;
  const fast = await calls.requestAutoFix(args, deps(async (url, init) => { seen = { url, init }; return { status: 200, json: async () => ({ prUrl: 'u' }) }; }, fakeTimers(), { deadline: fixedDeadline(50_000) }));
  assert.deepEqual(fast, { status: 200, data: { prUrl: 'u' } });
  assert.equal(seen.url, 'http://b/api/scan/fix');
  assert.equal(seen.init.headers['x-auto'], 'watch');
  assert.equal(seen.init.headers['x-admin-token'], 'tok');
  assert.ok(seen.init.signal);
});

test('one hung watch does not stop the next: each call is bounded independently', async () => {
  const t = fakeTimers();
  let n = 0;
  const f = (url, init) => (++n === 1 ? hangs()(url, init) : okJson({ totalIssues: 0 })());
  const d = deps(f, t, { deadline: fixedDeadline(50_000) });
  const first = calls.scanServer('a', 'http://b', d);
  t.fire();
  assert.ok((await first).notChecked);
  assert.equal((await calls.scanServer('b', 'http://b', d)).status, 'healthy');
});

test('route wiring: timeouts record not_checked + unknown (scan) and requested (fix), header constant still passed, 15 s AI abort kept', () => {
  const src = fs.readFileSync(path.join(ROOT, 'website/app/api/watches/tick/route.ts'), 'utf8');
  assert.match(src, /'scan', 'not_checked'/);
  assert.match(src, /last_status = 'unknown'/);
  assert.match(src, /'auto_fix_pr', 'requested'/);
  assert.match(src, /automaticHeader: \[AUTOMATIC_CALLER_HEADER, WATCH_AUTO_FIX_CALLER\]/);
  assert.match(src, /setTimeout\(\(\) => controller\.abort\(\), 15_000\)/);
  assert.doesNotMatch(src, /await fetch\(`\$\{baseUrl\}\/api\/scan\/(server|run|fix)`/);
});

'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { coalesce, signalType, postJson } = require('../website/app/lib/digest-coalescer');
const { formatDigest } = require('../website/app/lib/digest-formatters');
const { claimDigestWindow } = require('../website/app/lib/notify-store');

const W = { start: '2026-12-10T00:00:00Z', end: '2026-12-11T00:00:00Z' };
const DESTS = [{ id: 's', kind: 'slack', url: 'https://hooks.slack.com/x' }, { id: 't', kind: 'teams', url: 'https://x.webhook.office.com/y' }];
const ts = '2026-12-10T05:00:00Z';

function noisyDay() {
  const ev = [];
  for (let i = 0; i < 150; i++) ev.push({ type: 'finding', blocking: i % 2 === 0, branch: i % 2 ? 'main' : 'feature/x', defaultBranch: 'main', repo: 'a/b', check: { name: `r${i}:f.js:1`, file: 'f.js' }, ts });
  // 150 above: odd ones are on main but non-blocking, even are blocking on a feature branch -> all low
  for (let i = 0; i < 20; i++) ev.push({ type: 'finding', blocking: true, branch: 'main', repo: 'a/b', check: { name: `rule-a:src/a.js:${i}`, file: 'src/a.js' }, ts }); // 20 dupes -> 1
  for (let i = 0; i < 10; i++) ev.push({ type: 'secret_found', repo: 'a/b', check: { name: 'secrets:aws', file: 'k.js' }, ts }); // -> 1
  for (let i = 0; i < 10; i++) ev.push({ type: 'scan_failed', repo: 'a/b', branch: 'main', ts }); // -> 1
  ev.push({ type: 'verdict_flip', from: 'passed', to: 'blocked', repo: 'a/b', branch: 'main', ts });
  ev.push({ type: 'verdict_flip', from: 'blocked', to: 'passed', repo: 'a/b', branch: 'main', ts }); // low
  ev.push({ type: 'not_checked', repo: 'c/d', branch: 'main', ts });
  for (let i = 0; i < 7; i++) ev.push({ type: 'scan_complete', repo: 'a/b', ts }); // low -> 200 in window
  ev.push({ type: 'finding', blocking: true, branch: 'main', repo: 'a/b', check: { name: 'late', file: 'z.js' }, ts: '2026-12-12T00:00:00Z' }); // outside window
  return ev;
}

test('noisy day: one digest per destination, high-signal only, deduplicated', () => {
  const ev = noisyDay();
  const out = coalesce(ev, { window: W, destinations: DESTS });
  assert.strictEqual(out.length, 2);
  const d = out[0].digest;
  assert.strictEqual(d.events.length, 5);
  assert.deepStrictEqual(d.events.map((e) => e.type).sort(), ['finding', 'not_checked', 'scan_failed', 'secret_found', 'verdict_flip']);
  assert.strictEqual(d.events.find((e) => e.type === 'finding').count, 20);
  assert.strictEqual(d.counts.highSignal, 5);
  assert.strictEqual(d.counts.duplicates, 19 + 9 + 9);
  assert.strictEqual(d.counts.total, 200);
  assert.strictEqual(d.counts.lowSignal, 158);
  assert.strictEqual(out[1].digest, d);
});

test('quiet day yields nothing (control)', () => {
  const quiet = [{ type: 'finding', blocking: false, branch: 'main', repo: 'a/b', ts }, { type: 'scan_complete', ts }];
  assert.deepStrictEqual(coalesce(quiet, { window: W, destinations: DESTS }), []);
  assert.deepStrictEqual(coalesce([], { destinations: DESTS }), []);
  assert.strictEqual(signalType({ type: 'finding', blocking: true, branch: 'dev', defaultBranch: 'main' }), null);
});

test('formatters: slack, teams card, one linear and one jira issue per digest', () => {
  const d = coalesce(noisyDay(), { window: W, destinations: DESTS })[0].digest;
  assert.ok(formatDigest({ kind: 'slack', url: 'https://h' }, d).payload.blocks.length > 2);
  const teams = formatDigest({ kind: 'teams', url: 'https://h' }, d).payload;
  assert.strictEqual(teams.attachments[0].content.type, 'AdaptiveCard');
  const lin = formatDigest({ kind: 'linear', teamId: 'T', secret: 'tok' }, d);
  assert.strictEqual(lin.payload.variables.input.title.includes('5 high-signal'), true);
  assert.deepStrictEqual(Object.keys(lin.payload.variables), ['input']);
  const jira = formatDigest({ kind: 'jira', url: 'https://x.atlassian.net/', projectKey: 'GT', secret: 'b64' }, d);
  assert.strictEqual(jira.url, 'https://x.atlassian.net/rest/api/3/issue');
  assert.strictEqual(formatDigest({ kind: 'carrier-pigeon' }, d), null);
});

test('SSRF guard: internal webhooks refused, no URL in the error (control pair)', async () => {
  for (const url of ['https://10.77.0.5/hook', 'https://127.0.0.1/hook', 'https://192.168.1.1/h', 'https://169.254.169.254/h']) {
    const r = await postJson(url, { a: 1 });
    assert.strictEqual(r.ok, false, url);
    assert.match(r.error, /refused/);
    assert.ok(!r.error.includes('10.77') && !r.error.includes('127.0'));
  }
  assert.strictEqual((await postJson('http://example.com/h', {})).ok, false);
  const ok = await postJson('https://hooks.example.com/h', { a: 1 }, {}, { guard: {
    validate: async () => ({ ok: true, addresses: ['93.184.216.34'] }),
    fetchImpl: async () => ({ status: 200, headers: new Map(), text: async () => 'ok' }),
  } });
  assert.strictEqual(ok.ok, true);
});

test('claimDigestWindow: first claim wins, replay does not re-send', async () => {
  const seen = new Set();
  const sql = (strings, ...v) => { const k = v[0] + '|' + v[1]; if (seen.has(k)) return Promise.resolve([]); seen.add(k); return Promise.resolve([{ destination_id: v[0] }]); };
  const o = { destinationId: 's', windowStart: W.start, eventCount: 5 };
  assert.strictEqual((await claimDigestWindow(sql, o)).claimed, true);
  assert.strictEqual((await claimDigestWindow(sql, o)).claimed, false);
  await assert.rejects(() => claimDigestWindow(sql, { destinationId: '', windowStart: W.start }));
});

// ── Driver (GT-C.27): gather -> coalesce -> claim -> format -> post ──────────────────────────
const fs = require('node:fs');
const path = require('node:path');
const { runDigestTick, windowFor, kindOf } = require('../website/app/lib/digest-driver');

const NOW = new Date('2026-12-11T07:00:00Z'); // window = 2026-12-10 UTC
function fakeSql() {
  const claimed = new Set();
  const sql = (strings, ...v) => {
    if (/INSERT INTO digest_deliveries/.test(strings.join('?'))) {
      const k = v[0] + '|' + v[1];
      if (claimed.has(k)) return Promise.resolve([]);
      claimed.add(k); return Promise.resolve([{ destination_id: v[0] }]);
    }
    if (/DELETE FROM digest_deliveries/.test(strings.join('?'))) { claimed.delete(v[0] + '|' + v[1]); return Promise.resolve([]); }
    return Promise.resolve([]);
  };
  return sql;
}
const dest = (id, url) => ({ id, repo: 'a/b', url, kind: kindOf(url) });
const noisy = () => noisyDay().map((e) => ({ ...e }));

test('driver: 200-event noisy day -> exactly one post per destination, replay sends nothing', async () => {
  const posts = [];
  const post = async (url, payload) => { posts.push({ url, payload }); return { ok: true }; };
  const destinations = [dest('s', 'https://hooks.slack.com/x'), dest('t', 'https://x.webhook.office.com/y')];
  const deps = { now: NOW, post, destinations, events: async () => noisy() };
  const sql = fakeSql();
  const r = await runDigestTick(sql, deps);
  assert.strictEqual(r.sent, 2);
  assert.strictEqual(posts.length, 2);
  assert.ok(posts[0].payload.blocks && posts[1].payload.attachments);
  const again = await runDigestTick(sql, deps);
  assert.strictEqual(again.sent, 0);
  assert.strictEqual(again.alreadySent, 2);
  assert.strictEqual(posts.length, 2);
  assert.strictEqual(r.sources.finding, false); // honest about what is not fed yet
});

test('driver: failed post releases the claim; next tick retries and delivers, then stays sent', async () => {
  const sql = fakeSql();
  let ok = false; const posts = [];
  const post = async (u, p) => { posts.push(p); return ok ? { ok: true } : { ok: false, error: 'status 503' }; };
  const deps = { now: NOW, post, destinations: [dest('s', 'https://hooks.slack.com/x')], events: async () => noisy() };
  const r1 = await runDigestTick(sql, deps);
  assert.strictEqual(r1.failed, 1);
  ok = true;
  const r2 = await runDigestTick(sql, deps);
  assert.strictEqual(r2.sent, 1);
  assert.strictEqual(r2.alreadySent, 0);
  const r3 = await runDigestTick(sql, deps);
  assert.strictEqual(r3.alreadySent, 1);
  assert.strictEqual(posts.length, 2);
});

test('driver: quiet day sends nothing and claims nothing (control)', async () => {
  const posts = [];
  const r = await runDigestTick(fakeSql(), { now: NOW, post: async (u, p) => { posts.push(p); return { ok: true }; },
    destinations: [dest('s', 'https://hooks.slack.com/x')], events: async () => [{ type: 'scan_complete', ts }] });
  assert.strictEqual(r.quiet, 1);
  assert.strictEqual(r.sent, 0);
  assert.strictEqual(posts.length, 0);
});

test('driver: SSRF refused at the driver level (10.77.0.5, 127.0.0.1), no URL leaked', async () => {
  for (const url of ['https://10.77.0.5/hook', 'https://127.0.0.1/hook']) {
    // kind comes from the host, so use a destination with an explicit kind to reach the guard
    const d = { id: 'x', repo: 'a/b', url, kind: 'slack' };
    const r = await runDigestTick(fakeSql(), { now: NOW, destinations: [d], events: async () => noisy() });
    assert.strictEqual(r.sent, 0, url);
    assert.strictEqual(r.failed, 1, url);
    assert.ok(!JSON.stringify(r).includes('10.77') && !JSON.stringify(r).includes('127.0'));
  }
  assert.strictEqual(kindOf('https://10.77.0.5/hook'), null);
  assert.strictEqual(kindOf('https://hooks.slack.com/x'), 'slack');
});

test('driver: window is the last whole UTC day; route exists and imports the driver', () => {
  const w = windowFor(NOW);
  assert.strictEqual(w.start.toISOString(), '2026-12-10T00:00:00.000Z');
  assert.strictEqual(w.end.toISOString(), '2026-12-11T00:00:00.000Z');
  const root = path.join(__dirname, '..');
  const route = fs.readFileSync(path.join(root, 'website/app/api/digests/tick/route.ts'), 'utf8');
  assert.match(route, /digest-driver/);
  assert.match(route, /isAuthorisedTick/);
});

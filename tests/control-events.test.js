'use strict';

/** ADR-008 outbox, cursor, SSE stream, and the host model (section 1a). */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadControl, makeFakeSql, makeReq, ROOT, WEB } = require('./control-harness');

const events = loadControl('app/lib/control/events.ts');
const actions = loadControl('app/lib/control/actions.ts');
const sessions = loadControl('app/lib/control/session.ts');
const streamRoute = loadControl('app/api/control/stream/route.ts');

async function seeded(n) {
  const fake = makeFakeSql();
  for (let i = 1; i <= n; i++) await events.appendEvent(fake.sql, { kind: `k${i}`, actor: 'craig', host: i % 2 ? 'gluecron' : undefined, data: { i } });
  return fake;
}

async function drain(stream) {
  const reader = stream.getReader();
  let out = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return out;
    out += Buffer.from(value).toString('utf8');
  }
}
const idsIn = (text) => [...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));

describe('readSince', () => {
  it('returns only events newer than the cursor, oldest first, capped by limit', async () => {
    const { sql } = await seeded(5);
    assert.deepEqual((await events.readSince(sql, 0, 100)).data.map((e) => e.id), [1, 2, 3, 4, 5]);
    assert.deepEqual((await events.readSince(sql, 3, 100)).data.map((e) => e.id), [4, 5]);
    assert.deepEqual((await events.readSince(sql, 0, 2)).data.map((e) => e.id), [1, 2]);
  });

  it('nothing newer is empty (checked), a down store is not_checked', async () => {
    const fake = await seeded(2);
    assert.equal((await events.readSince(fake.sql, 2)).state, 'empty');
    fake.flags.down = true;
    assert.equal((await events.readSince(fake.sql, 0)).state, 'not_checked');
  });

  it('Last-Event-ID wins over ?cursor=; garbage is 0', () => {
    assert.equal(events.parseCursor('7', '3'), 7);
    assert.equal(events.parseCursor(null, '3'), 3);
    assert.equal(events.parseCursor('abc', null), 0);
    assert.equal(events.parseCursor(null, null), 0);
  });
});

describe('SSE stream', () => {
  const opts = (extra = {}) => ({ maxMs: 100, pollMs: 0, sleep: async () => {}, ...extra });

  it('a fresh connection gets every event; resuming after Last-Event-ID gets ONLY newer ones', async () => {
    const { sql } = await seeded(5);
    let t = 0;
    const clock = () => (t += 10);
    const all = await drain(events.sseStream(sql, 0, opts({ now: clock })));
    assert.deepEqual(idsIn(all), [1, 2, 3, 4, 5]);
    t = 0;
    const resumed = await drain(events.sseStream(sql, 3, opts({ now: clock })));
    assert.deepEqual(idsIn(resumed), [4, 5]);
    assert.match(resumed, /retry: 2000/);
  });

  it('the stream ends at its deadline (bounded) and keeps nothing between connections', async () => {
    const { sql } = await seeded(1);
    let t = 0;
    const body = await drain(events.sseStream(sql, 1, opts({ now: () => (t += 40) })));
    assert.ok(body.includes(': keep-alive'));
    assert.equal(events.STREAM_MAX_MS, 55_000);
    const src = fs.readFileSync(path.join(WEB, 'app', 'lib', 'control', 'events.ts'), 'utf8');
    assert.equal(/^(let|var) /m.test(src), false, 'no module-level mutable state');
  });

  it('a store failure is announced as not_checked, not silence', async () => {
    const fake = await seeded(1);
    fake.flags.down = true;
    let t = 0;
    const body = await drain(events.sseStream(fake.sql, 0, opts({ now: () => (t += 60) })));
    assert.match(body, /event: not_checked/);
    assert.match(body, /events_unreadable/);
    assert.equal(body.includes('connection refused'), false, 'driver text stays in the server log');
  });

  it('the route refuses an anonymous reader (no session, or no database: never a stream)', async () => {
    const anon = await streamRoute.GET(makeReq({ url: 'https://example.test/api/control/stream' }));
    assert.equal(anon.status === 401 || anon.status === 503, true);
    assert.equal(typeof anon.body === 'object', true);
  });
});

describe('host model (ADR-008 section 1a)', () => {
  it('an event carries the host of the action that wrote it, and null when host-neutral', async () => {
    const { sql } = await seeded(2);
    const rows = (await events.readSince(sql, 0)).data;
    assert.deepEqual(rows.map((e) => e.host), ['gluecron', null]);
  });

  it('an action that declares a host writes it onto its event', async () => {
    const fake = makeFakeSql();
    const bind = { ua: 'UA-1', ip: '203.0.113.7', now: new Date() };
    const victim = (await sessions.createSession(fake.sql, { login: 'eve', role: 'viewer' }, bind)).data;
    const spec = { ...actions.sessionRevoke, name: 'session.revoke', host: 'gluecron' };
    const actor = { login: 'craig', role: 'owner', sessionId: 's'.repeat(64), ip: bind.ip, ua: bind.ua };
    const r = await actions.executeAction('session.revoke', { sessionId: victim.id }, actor, {
      sql: fake.sql, env: { CONTROL_AUDIT_KEY: 'test-audit-key-0123456789abcdef' }, registry: [spec], consumeStepUpGrant: async () => ({ ok: true }),
    });
    assert.equal(r.ok, true);
    assert.equal(fake.db.events[0].host, 'gluecron');
  });

  it('no registered action targets GitHub with a code push, and the control core calls no GitHub write', () => {
    for (const a of actions.ACTIONS) assert.ok([undefined, 'gluecron', 'github'].includes(a.host), a.name);
    assert.equal(actions.ACTIONS.some((a) => /push|commit|merge|force/.test(a.name) && a.host === 'github'), false);
    const files = [];
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : files.push(path.join(d, e.name))));
    walk(path.join(WEB, 'app', 'lib', 'control'));
    walk(path.join(WEB, 'app', 'api', 'control'));
    for (const f of files) {
      const src = fs.readFileSync(f, 'utf8');
      assert.equal(/api\.github\.com|github-bridge|git push|createCommit|updateRef/i.test(src), false, `${path.relative(ROOT, f)} reaches GitHub`);
    }
    assert.ok(files.length >= 10);
  });
});

// =============================================================================
// SUPPORT STORE ON A REAL POSTGRES — atomicity, not just logic
// =============================================================================
// tests/support-store.test.js proves the store's rules over an in-memory
// fake. That fake applies each conditional write one at a time, so it can
// never show a race. This file runs the SAME store code against a real,
// throwaway PostgreSQL (tests/helpers/pg-local.js: initdb + a private unix
// socket, untyped parameters like the Neon driver) and fires the writes
// concurrently:
//   - 20 reserves on one conversation, cap 5          → exactly 5 succeed
//   - 20 reserves from one client across 20 conversations, IP cap 7
//                                                     → exactly 7, and the
//     13 refused leave no conversation count behind
//   - 20 reserves against a $0.0055 day with $0.001 worst cases
//                                                     → exactly 5 held
//   - 30 message slots, limit 10                      → exactly 10
//   - 10 ticket claims on one conversation            → exactly 1
// plus every statement the store, the account reader and the admin report
// issue parsing and type-checking on a real server, and a full chat turn.
// When no PostgreSQL 16+ is installed the suite says NOT CHECKED and fails
// nothing silently: the skip carries the reason.
// =============================================================================

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { startLocalPg } = require('../helpers/pg-local');
const ROOT = path.resolve(__dirname, '..', '..');
const { runMigrations } = require(path.join(ROOT, 'website', 'app', 'lib', 'migrate', 'runner'));
const { fromUrl } = require(path.join(ROOT, 'website', 'app', 'lib', 'migrate', 'adapter'));
const gate = require(path.join(ROOT, 'website', 'app', 'lib', 'migrate', 'require-schema'));
const MIGRATIONS = path.join(ROOT, 'website', 'migrations', 'schema');
const store = require('../../website/app/lib/support/store');
const { ownAccountFacts } = require('../../website/app/lib/support/account');
const { supportReport } = require('../../website/app/lib/support/admin-report');
const { handleSupportMessage } = require('../../website/app/lib/support/chat-handler');
const budget = require('../../website/app/lib/support/budget');
const { recordServerSpend } = require('../../website/app/lib/server-spend-guard');

const NOW = new Date('2026-10-25T09:00:00Z');
const pg = startLocalPg();
const skip = pg.available ? false : `NOT CHECKED — ${pg.reason}`;
if (skip) process.stdout.write(`# support-store-pg: ${skip}\n`);

describe('support store on a real PostgreSQL', { skip }, () => {
  const sql = pg.available ? pg.sql : null;
  before(async () => {
    gate.useAdapterForTests(fromUrl(pg.url));
    // Control: on a database with no schema the store is not checked and creates nothing.
    await assert.rejects(() => store.ensureSupportSchema(sql), (e) => e.code === 'schema_not_checked');
    assert.equal((await sql`SELECT to_regclass('public.support_conversations') IS NOT NULL AS present`)[0].present, false);
    // The migration runner owns the tables (ADR-003), scans and continuous_subscriptions included.
    assert.equal((await runMigrations(fromUrl(pg.url), MIGRATIONS)).status, 'applied');
    gate.useAdapterForTests(fromUrl(pg.url));
    await store.ensureSupportSchema(sql);
    await store.ensureSupportSchema(sql); // idempotent
  });
  after(() => { gate.useAdapterForTests(null); if (pg.available) pg.stop(); });

  const caps = { perConversation: 5, perIpPerDay: 7, escalationsPerConversation: 3, escalationsPerIpPerDay: 10 };
  const reserveArgs = (conversationId, ipKey, over = {}) => ({ conversationId, ipKey, now: NOW, caps, worstCaseMicros: 1000, spentMicros: 0, capMicros: 1_000_000, ...over });

  it('20 concurrent reserves on one conversation: exactly the cap succeed', async () => {
    const id = await store.createConversation(sql, { channel: 'web', now: NOW });
    const c = store.supportCounters(sql);
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => c.reserve(reserveArgs(id, `ip-conv-${i}`))));
    assert.equal(results.filter((r) => r.ok).length, 5);
    assert.ok(results.filter((r) => !r.ok).every((r) => r.reason === budget.REASON_CONVERSATION_CAP));
    assert.equal((await c.read({ conversationId: id, ipKey: 'x', now: NOW })).conversationCalls, 5);
  });

  it('20 concurrent reserves from one client across conversations: exactly the IP cap, refused ones rolled back', async () => {
    const ids = await Promise.all(Array.from({ length: 20 }, () => store.createConversation(sql, { channel: 'web', now: NOW })));
    const c = store.supportCounters(sql);
    const results = await Promise.all(ids.map((id) => c.reserve(reserveArgs(id, 'ip-shared'))));
    assert.equal(results.filter((r) => r.ok).length, 7);
    const counts = await Promise.all(ids.map((id) => c.read({ conversationId: id, ipKey: 'ip-shared', now: NOW })));
    assert.equal(counts.reduce((n, k) => n + k.conversationCalls, 0), 7, 'the 13 refused calls left no conversation count');
    assert.equal(counts[0].ipCallsToday, 7);
  });

  it('20 concurrent reserves against the daily cap: exactly the holds that fit', async () => {
    const day = '2026-10-26';
    const now = new Date(`${day}T08:00:00Z`);
    const ids = await Promise.all(Array.from({ length: 20 }, () => store.createConversation(sql, { channel: 'web', now })));
    const c = store.supportCounters(sql);
    const results = await Promise.all(ids.map((id, i) => c.reserve({ ...reserveArgs(id, `ip-day-${i}`), now, capMicros: 5500 })));
    assert.equal(results.filter((r) => r.ok).length, 5);
    assert.ok(results.filter((r) => !r.ok).every((r) => r.reason === budget.REASON_DAILY_CAP));
    const [row] = await sql`SELECT held_micros, booked_micros FROM support_spend_day WHERE day = ${day}`;
    assert.equal(row.held_micros, 5000);
    await c.settle({ hold: results.find((r) => r.ok), actualMicros: 400 });
    const [after1] = await sql`SELECT held_micros, booked_micros FROM support_spend_day WHERE day = ${day}`;
    assert.deepEqual(after1, { held_micros: 4000, booked_micros: 400 });
  });

  it('30 concurrent messages, limit 10: exactly 10 slots', async () => {
    const results = await Promise.all(Array.from({ length: 30 }, () => store.takeMessageSlot(sql, { ipKey: 'ip-burst', max: 10, now: NOW })));
    assert.equal(results.filter(Boolean).length, 10);
  });

  it('10 concurrent ticket claims: exactly one files', async () => {
    const id = await store.createConversation(sql, { channel: 'web', contactEmail: 'a@example.com', now: NOW });
    const claims = await Promise.all(Array.from({ length: 10 }, () => store.claimTicket(sql, { conversationId: id, now: NOW })));
    assert.equal(claims.filter(Boolean).length, 1);
    await store.finishTicket(sql, { conversationId: id, filed: false });
    assert.equal(await store.ticketStatus(sql, id), 'failed');
    assert.equal(await store.claimTicket(sql, { conversationId: id, now: NOW }), true, 'a failed ticket can be claimed again');
  });

  it('20 concurrent ticket slots from one client: exactly the per-client cap; across 20 clients: exactly the global cap', async () => {
    const now = new Date('2026-10-27T08:00:00Z');
    const one = await Promise.all(Array.from({ length: 20 }, () => store.takeTicketSlot(sql, { ipKey: 'ip-ticket', now, perIp: 3, global: 100 })));
    assert.equal(one.filter(Boolean).length, 3);
    const later = new Date('2026-10-28T08:00:00Z');
    const many = await Promise.all(Array.from({ length: 20 }, (_, i) => store.takeTicketSlot(sql, { ipKey: `ip-t-${i}`, now: later, perIp: 3, global: 5 })));
    assert.equal(many.filter(Boolean).length, 5);
    const [g] = await sql`SELECT n FROM support_ticket_day WHERE scope = 'global' AND day = '2026-10-28'`;
    assert.equal(g.n, 5);
    // Each client row is taken before the global one; a client refused by
    // the global cap keeps its spent slot (errs toward fewer tickets).
    const [ipRows] = await sql`SELECT COALESCE(SUM(n), 0)::int AS total FROM support_ticket_day WHERE scope LIKE 'ip-t-%' AND day = '2026-10-28'`;
    assert.equal(ipRows.total, 20);
  });

  it('a reason sub-cap (unsupported_language) holds under concurrency and leaves the shared cap for others', async () => {
    const day = new Date('2026-10-29T08:00:00Z');
    const sub = { scope: 'unsupported_language', perIp: 1, global: 4 };
    const one = await Promise.all(Array.from({ length: 10 }, () => store.takeTicketSlot(sql, { ipKey: 'ip-ul', now: day, perIp: 3, global: 100, sub })));
    assert.equal(one.filter(Boolean).length, 1, 'one per client');
    const many = await Promise.all(Array.from({ length: 20 }, (_, i) => store.takeTicketSlot(sql, { ipKey: `ip-ul-${i}`, now: day, perIp: 3, global: 100, sub })));
    assert.equal(many.filter(Boolean).length, 3, 'the sub-cap global row (4) holds: 1 + 3');
    const [g] = await sql`SELECT n FROM support_ticket_day WHERE scope = 'global' AND day = '2026-10-29'`;
    assert.equal(g.n, 4, 'only sub-cap winners spent the shared global row');
    assert.equal(await store.takeTicketSlot(sql, { ipKey: 'ip-ul', now: day, perIp: 3, global: 100 }), true, 'a money ticket from the same client still files');
  });

  it('20 concurrent escalations on one conversation: exactly the escalation sub-cap, the refused rolled back', async () => {
    const id = await store.createConversation(sql, { channel: 'web', now: NOW });
    const c = store.supportCounters(sql);
    const escCaps = { perConversation: 50, perIpPerDay: 100, escalationsPerConversation: 2, escalationsPerIpPerDay: 50 };
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => c.reserve({ ...reserveArgs(id, `ip-esc-${i}`), tier: 'escalate', caps: escCaps })));
    assert.equal(results.filter((r) => r.ok).length, 2);
    assert.ok(results.filter((r) => !r.ok).every((r) => r.reason === budget.REASON_ESCALATION_CAP));
    const read = await c.read({ conversationId: id, ipKey: 'x', now: NOW });
    assert.deepEqual([read.conversationCalls, read.conversationEscalations], [2, 2]);
  });

  it('ownership, history order, rating and the control behave the same on the real server', async () => {
    const owner = store.ownerKeyFor('alice@example.com');
    const id = await store.createConversation(sql, { channel: 'web', ownerKey: owner, now: NOW });
    assert.equal(await store.conversationFor(sql, { id, ownerKey: store.ownerKeyFor('bob@example.org') }), null);
    assert.equal(await store.conversationFor(sql, { id, ownerKey: null }), null);
    assert.ok(await store.conversationFor(sql, { id, ownerKey: owner }));
    const anon = await store.createConversation(sql, { channel: 'web', now: NOW });
    assert.ok(await store.conversationFor(sql, { id: anon, ownerKey: null }), 'anonymous continues anonymous');
    assert.equal(await store.conversationFor(sql, { id: anon, ownerKey: owner }), null, 'a session never adopts an anonymous conversation');
    for (let i = 0; i < 20; i += 1) {
      await store.appendMessage(sql, { conversationId: id, role: i % 2 ? 'assistant' : 'user', content: `m${i}`, now: NOW });
    }
    const h = await store.historyOf(sql, id);
    assert.equal(h.length, store.HISTORY_LIMIT);
    assert.equal(h[0].content, 'm4');
    assert.equal(h.at(-1).content, 'm19');
    assert.equal(await store.rateConversation(sql, { id, ownerKey: null, rating: 'up', now: NOW }), false);
    assert.equal(await store.rateConversation(sql, { id, ownerKey: owner, rating: 'up', now: NOW }), true);
    assert.equal(await store.isModelEnabled(sql), false);
    await store.setModelControl(sql, { on: true, by: 'test', now: NOW });
    assert.equal(await store.isModelEnabled(sql), true);
    await store.setModelControl(sql, { on: false, by: 'test', now: NOW });
    assert.equal(await store.isModelEnabled(sql), false);
  });

  it("the own-account reader returns only the session's rows", async () => {
    await sql`INSERT INTO scans (id, session_id, customer_email, tier, status, score, repo_url, created_at) VALUES
      ('scan-alice-1', 'sess-alice-1', 'Alice@Example.com', 'full', 'completed', 91, 'https://github.com/alice/app', '2026-10-20T10:00:00Z'),
      ('scan-bob-1', 'sess-bob-1', 'bob@example.org', 'nuclear', 'completed', 12, 'https://github.com/bob-secret/vault', '2026-10-21T10:00:00Z')`;
    await sql`INSERT INTO continuous_subscriptions (stripe_subscription_id, customer_email, repo_url, status, current_period_end) VALUES
      ('sub_bob_1', 'bob@example.org', 'https://github.com/bob-secret/vault', 'active', '2026-11-01T00:00:00Z')`;
    const { facts } = await ownAccountFacts(sql, 'alice@example.com');
    const text = facts.map((f) => f.text).join(' ');
    assert.match(text, /alice\/app/);
    assert.match(text, /1 hosted scan on record/);
    assert.match(text, /no Continuous subscription/);
    assert.doesNotMatch(text, /bob/i);
    assert.ok(!facts.some((f) => f.id.endsWith('_unavailable')), JSON.stringify(facts));
  });

  it('a full chat turn and the admin report run on the real server', async () => {
    const sent = [];
    const r = await handleSupportMessage({
      body: { message: 'I want a refund for my scan' },
      session: { email: 'alice@example.com' },
      clientIp: () => '203.0.113.50',
      env: { SESSION_SECRET: 'test-session-secret-not-real' }, // gluecron:allow-secret — handleSupportMessage is the agent itself, past the flag
      sql,
      deliver: async (m) => { sent.push(m); return { ok: true, id: 'm1', provider: 'test' }; },
      now: NOW,
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.handoff.ticket, 'filed');
    assert.equal(sent.length, 1);
    await recordServerSpend({ sql, route: budget.ROUTE_ESCALATE, model: 'claude-opus-5-5', inputTokens: 10_000, outputTokens: 1_000, now: NOW });
    const report = await supportReport({ sql, env: {}, now: new Date(NOW.getTime() + 1000) });
    for (const k of ['config', 'cost', 'volume', 'satisfaction', 'escalations']) assert.equal(report[k].state, 'ok', `${k}: ${report[k].reason}`);
    assert.equal(report.cost.today.routes[budget.ROUTE_ESCALATE].calls, 1);
    assert.ok(report.escalations.recent.some((e) => e.reason === 'money_action' && e.ticket === 'filed' && e.signedIn === true));
  });
});

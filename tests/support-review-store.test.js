// =============================================================================
// SUPPORT STORE — the adversarial review of #6989 (2026-10-25), as tests
// =============================================================================
// Each block was red on 8b570e16 (fixtures: rev-attacks/handler-attack.js,
// anon-continue.js, ticket-misaddress.js):
//   1. privacy gate — with GATETEST_SUPPORT_AGENT_ENABLED unset, a chat turn
//      issues NO statement at all (no support_* write, no ticket, no model);
//      the rating route answers 404
//   2. ticket flood — tickets only on an explicit request for a person or a
//      money action, under a durable global and per-client daily cap
//   3. cross-customer leak — a signed-in request never continues an
//      anonymous conversation, and its ticket replies to the session e-mail
//   + the escalation sub-cap enforced in the store's atomic reserve
// =============================================================================

const { describe, it, beforeEach, afterEach } = require('node:test');
const ledger = require('./helpers/schema-ledger');

// The tables are created by the migration runner (ADR-003): the store only asks the ledger.
beforeEach(() => ledger.at(1));
afterEach(() => ledger.reset());
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { handleChat, supportAgentEnabled, AGENT_ENABLED_ENV } = require('../website/app/lib/support/chat-handler');
const store = require('../website/app/lib/support/store');
const budget = require('../website/app/lib/support/budget');
const { buildTicket } = require('../website/app/lib/support/ticket');
const { supportSql } = require('./helpers/support-sql');
const { scriptedFetch } = require('./helpers/support-deps');

const ROOT = path.join(__dirname, '..');
const NOW = new Date('2026-10-25T09:00:00Z');
const SECRET = 'test-session-secret-not-real'; // gluecron:allow-secret
const ALICE_SCANS = [{ customer_email: 'alice@example.com', tier: 'full', status: 'complete', score: 88, repo_url: 'https://github.com/alice/secret-repo', created_at: NOW }];

function mail(ok = true) {
  const sent = [];
  const deliver = async (m) => { sent.push(m); return ok ? { ok: true, id: `m${sent.length}` } : { ok: false, error: 'down' }; };
  deliver.sent = sent;
  return deliver;
}
const onEnv = (extra = {}) => ({ SESSION_SECRET: SECRET, GATETEST_SALES_PAUSED: '0', [AGENT_ENABLED_ENV]: '1', ...extra });
const offEnv = (extra = {}) => ({ SESSION_SECRET: SECRET, GATETEST_SALES_PAUSED: '0', ...extra });

const { RateLimiter, PRESETS } = require('../lib/rate-limit');
const limiter = () => new RateLimiter({ ...PRESETS.chat, now: () => NOW.getTime() });

function turn(sql, { body, session = null, ip = '203.0.113.7', env = onEnv(), deliver = mail(), now = NOW }) {
  return handleChat({ body, session, clientIp: () => ip, env, getSql: () => sql, deliver, statelessLimiter: limiter(), fetch: scriptedFetch([]), now });
}

describe('1. privacy gate: the agent stores nothing until GATETEST_SUPPORT_AGENT_ENABLED is set', () => {
  it('the flag is off unless exactly "1"', () => {
    assert.equal(supportAgentEnabled({}), false);
    for (const v of ['', '0', 'true', 'yes', ' 1 x']) assert.equal(supportAgentEnabled({ [AGENT_ENABLED_ENV]: v }), false, v);
    assert.equal(supportAgentEnabled({ [AGENT_ENABLED_ENV]: '1' }), true);
  });

  it('flag unset: a turn issues no statement, sends no mail, calls no model — and still answers from the facts', async () => {
    const sql = supportSql();
    const deliver = mail();
    let gotSql = 0;
    const r = await handleChat({
      body: { message: 'My name is Jane Roe, I live at 12 High St; how much is Full Scan?', contactEmail: 'jane@example.com' },
      session: null, clientIp: () => '198.51.100.1', env: offEnv({ GATETEST_SUPPORT_DAILY_AI_BUDGET_USD: '10', ANTHROPIC_API_KEY: 'k' }),
      getSql: () => { gotSql += 1; return sql; }, deliver, statelessLimiter: limiter(), fetch: async () => { throw new Error('no model'); }, now: NOW,
    });
    assert.equal(r.status, 200);
    assert.equal(gotSql, 0, 'the database is not even opened');
    assert.equal(sql.log.length, 0);
    assert.equal(deliver.sent.length, 0);
    assert.equal(r.body.mode, 'stateless');
    assert.equal(r.body.conversationId, null);
    assert.equal(r.body.needsContact, false);
    // The message carries a name and an address: default-deny reads none of it, so a person has it (nothing is filed here).
    assert.equal(r.body.state, 'handoff');
    assert.equal(r.body.handoff.ticket, 'none');
    // The plain question beside it is still answered from the facts.
    const plain = await handleChat({
      body: { message: 'how much is Full Scan?', contactEmail: 'jane@example.com' },
      session: null, clientIp: () => '198.51.100.1', env: offEnv({ GATETEST_SUPPORT_DAILY_AI_BUDGET_USD: '10', ANTHROPIC_API_KEY: 'k' }),
      getSql: () => { gotSql += 1; return sql; }, deliver, statelessLimiter: limiter(), fetch: async () => { throw new Error('no model'); }, now: NOW,
    });
    assert.match(plain.body.text, /US\$149/);
    assert.equal(gotSql, 0);
    assert.equal(sql.log.length, 0);
    assert.equal(deliver.sent.length, 0);
  });

  it('flag unset: a refund request still says a person is needed, with the address, and files nothing', async () => {
    const deliver = mail();
    const r = await turn(supportSql(), { env: offEnv(), deliver, body: { message: 'I want a refund' } });
    assert.equal(r.body.handoff.reason, 'money_action');
    assert.equal(r.body.handoff.ticket, 'none');
    assert.match(r.body.text, /e-mail support@/);
    assert.equal(deliver.sent.length, 0);
  });

  it('flag set: the same turn is stored (positive control)', async () => {
    const sql = supportSql();
    await turn(sql, { body: { message: 'how much is Full Scan?' } });
    assert.ok(sql.log.some((q) => q.text.startsWith('insert into support_messages')));
  });

  it('the routes check the flag before anything else', () => {
    const chat = fs.readFileSync(path.join(ROOT, 'website/app/api/chat/route.ts'), 'utf8');
    assert.match(chat, /handleChat\(\{/);
    assert.doesNotMatch(chat, /handleSupportMessage/);
    const rating = fs.readFileSync(path.join(ROOT, 'website/app/api/chat/rating/route.ts'), 'utf8');
    assert.match(rating, /if \(!supportAgentEnabled\(process\.env\)\) return NextResponse\.json\(\{ error: "not found" \}, \{ status: 404 \}\);/);
    assert.ok(rating.indexOf('supportAgentEnabled(process.env)') < rating.indexOf('getDb()'), 'the flag is read before the database');
  });

  it('the flag is catalogued by name with its reason', () => {
    const catalogue = require('../website/app/lib/env-catalogue');
    assert.ok(catalogue.OPTIONAL.includes(AGENT_ENABLED_ENV));
    assert.match(catalogue.OPTIONAL_WHY[AGENT_ENABLED_ENV], /privacy/);
  });
});

describe('2. tickets: only on an explicit request, under durable daily caps', () => {
  it('a first-turn model-off answer with an address files no ticket, and offers a person instead', async () => {
    const deliver = mail();
    const r = await turn(supportSql(), { deliver, body: { message: 'How much is Full Scan?', contactEmail: 'v@example.com' } });
    assert.equal(r.body.handoff.reason, 'model_unavailable');
    assert.equal(r.body.handoff.ticket, 'none');
    assert.equal(r.body.offerPerson, true);
    assert.equal(deliver.sent.length, 0);
  });

  it('40 fresh conversations from rotating clients with addresses file nothing', async () => {
    const sql = supportSql();
    const deliver = mail();
    for (let i = 0; i < 40; i += 1) {
      await turn(sql, { ip: `203.0.113.${i}`, deliver, body: { message: 'How much is Full Scan?', contactEmail: `victim${i}@example.com` }, now: new Date(NOW.getTime() + i * 1000) });
    }
    assert.equal(deliver.sent.length, 0);
  });

  it('40 fresh conversations whose message nothing understood file at most the not_understood daily cap, and at most one per client per cap', async () => {
    // Default-deny (fix/support-money-escapes round 2): a message the agent did not understand opens a ticket when
    // there is an address, under its OWN sub-cap, so a flood cannot use up the tickets money requests share.
    const sql = supportSql();
    const deliver = mail();
    for (let i = 0; i < 40; i += 1) {
      await turn(sql, { ip: `203.0.113.${i}`, deliver, body: { message: `Do you integrate with Bitbucket pipelines? #${i}`, contactEmail: `victim${i}@example.com` }, now: new Date(NOW.getTime() + i * 1000) });
    }
    const caps = budget.supportTicketCaps({}, 'not_understood');
    assert.ok(deliver.sent.length <= caps.sub.global, `${deliver.sent.length} tickets filed`);
    assert.ok(deliver.sent.length <= caps.global);
    assert.ok(deliver.sent.length > 0, 'the hand-off does open the ticket');
  });

  it('explicit requests file, up to the per-client daily cap; past it the reply gives the address', async () => {
    const sql = supportSql();
    const deliver = mail();
    const results = [];
    for (let i = 0; i < 5; i += 1) {
      results.push(await turn(sql, { deliver, body: { message: 'Can I talk to a person?', contactEmail: `p${i}@example.com` }, now: new Date(NOW.getTime() + i * 61_000) }));
    }
    assert.equal(deliver.sent.length, budget.DEFAULT_MAX_TICKETS_PER_IP_PER_DAY);
    assert.equal(results.at(-1).body.handoff.ticket, 'none');
    assert.match(results.at(-1).body.text, /e-mail support@/);
  });

  it('the global daily cap holds across clients', async () => {
    const sql = supportSql();
    const deliver = mail();
    const env = onEnv({ [budget.MAX_TICKETS_PER_DAY_ENV]: '2' });
    for (let i = 0; i < 4; i += 1) {
      await turn(sql, { env, ip: `198.51.100.${i}`, deliver, body: { message: 'I want a refund', contactEmail: `g${i}@example.com` } });
    }
    assert.equal(deliver.sent.length, 2);
  });

  it('takeTicketSlot is one statement over both scopes', () => {
    const src = fs.readFileSync(path.join(ROOT, 'website/app/lib/support/store.js'), 'utf8');
    const fn = src.slice(src.indexOf('async function takeTicketSlot('), src.indexOf('\n}\n', src.indexOf('async function takeTicketSlot(')));
    assert.equal((fn.match(/await sql`/g) || []).length, 1);
  });
});

describe('3. a signed-in request never continues an anonymous conversation', () => {
  it("Eve's anonymous conversation id sent with Alice's session starts Alice a new one; Eve's id never sees Alice's data", async () => {
    const sql = supportSql({ scans: ALICE_SCANS });
    const eve = await turn(sql, { deliver: mail(false), body: { message: 'hello', contactEmail: 'eve@evil.example' } });
    const deliver = mail();
    const alice = await turn(sql, { session: { email: 'alice@example.com' }, deliver, body: { message: 'I want a refund for my scan', conversationId: eve.body.conversationId } });
    assert.notEqual(alice.body.conversationId, eve.body.conversationId);
    assert.equal(deliver.sent.length, 1);
    assert.match(deliver.sent[0].text, /Reply to: alice@example\.com/);
    assert.doesNotMatch(deliver.sent[0].text, /eve@evil/);
    const eveHistory = await store.historyOf(sql, eve.body.conversationId);
    assert.ok(!eveHistory.some((m) => /alice|secret-repo/i.test(m.content)));
    assert.equal(sql.state.conversations.get(eve.body.conversationId).owner_key, null);
  });

  it('conversationFor: an owner key matches only its own rows, an anonymous request only anonymous rows', async () => {
    const sql = supportSql();
    await store.ensureSupportSchema(sql);
    const anon = await store.createConversation(sql, { channel: 'web', now: NOW });
    const alice = store.ownerKeyFor('alice@example.com');
    assert.equal(await store.conversationFor(sql, { id: anon, ownerKey: alice }), null);
    assert.ok(await store.conversationFor(sql, { id: anon, ownerKey: null }));
    const owned = await store.createConversation(sql, { channel: 'web', ownerKey: alice, now: NOW });
    assert.equal(await store.conversationFor(sql, { id: owned, ownerKey: null }), null);
    assert.ok(await store.conversationFor(sql, { id: owned, ownerKey: alice }));
  });

  it("a signed-in ticket always replies to the session e-mail, whatever the body's contactEmail says", async () => {
    const deliver = mail();
    await turn(supportSql(), { session: { email: 'alice@example.com' }, deliver, body: { message: 'Can I talk to a person?', contactEmail: 'mallory@evil.example' } });
    assert.match(deliver.sent[0].text, /Reply to: alice@example\.com/);
    assert.doesNotMatch(deliver.sent[0].text, /mallory/);
  });

  it('the ticket names the admin page without a parameter the page does not read', () => {
    const t = buildTicket({ conversationId: 'sc_x', channel: 'web', reason: 'requested', contactEmail: null, signedIn: false, transcript: [] });
    assert.doesNotMatch(t.text, /\?c=/);
    assert.match(t.text, /Admin view: .*\/admin\/support/);
  });
});

describe('the escalation sub-cap is enforced in the atomic reserve', () => {
  it('escalate reserves stop at the per-conversation escalation cap; first-tier reserves do not count against it', async () => {
    const sql = supportSql();
    await store.ensureSupportSchema(sql);
    const id = await store.createConversation(sql, { channel: 'web', now: NOW });
    const c = store.supportCounters(sql);
    const caps = { perConversation: 20, perIpPerDay: 50, escalationsPerConversation: 2, escalationsPerIpPerDay: 10 };
    const call = (tier) => c.reserve({ conversationId: id, ipKey: 'ip1', now: NOW, tier, caps, worstCaseMicros: 1, spentMicros: 0, capMicros: 1e9 });
    assert.equal((await call('answer')).ok, true);
    assert.equal((await call('escalate')).ok, true);
    assert.equal((await call('escalate')).ok, true);
    assert.deepEqual(await call('escalate'), { ok: false, reason: budget.REASON_ESCALATION_CAP });
    assert.equal((await call('answer')).ok, true);
    const read = await c.read({ conversationId: id, ipKey: 'ip1', now: NOW });
    assert.equal(read.conversationEscalations, 2);
    assert.equal(read.conversationCalls, 4, 'the refused escalation was rolled back');
  });
});

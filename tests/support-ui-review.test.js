// =============================================================================
// SUPPORT UI — the adversarial review of #6990 (2026-10-25), as tests
// =============================================================================
// Each block was red on c5aace60 (the UI rebased onto the reviewed store):
//   1. the privacy gate reaches the browser — with the agent off the widget,
//      /support and the dashboard panel say answers are published-information
//      only and nothing is kept; no conversation id, rating or contact form;
//   2. the browser copy is tagged with its owner — restored only for the same
//      owner in agent mode, reset when the owner changes, cleared on sign-out;
//   3. "Checked against GateTest's published information" only for an answer
//      the server checked AND sourced;
//   + found while fixing (1): the contact form's message was triaged as an
//     ordinary question, so a visitor who gave an address was never passed to
//     a person. The message the UI sends is now pinned to triage as a request
//     for a person, end to end through the real handler.
// The browser half is proved in website/e2e/support-agent.spec.ts.
// =============================================================================

const { describe, it, beforeEach, afterEach } = require('node:test');
const ledger = require('./helpers/schema-ledger');

// The tables are created by the migration runner (ADR-003): the store only asks the ledger.
beforeEach(() => ledger.at(1));
afterEach(() => ledger.reset());
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const WEB = path.join(__dirname, '..', 'website');
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');
const client = require('../website/app/lib/support/client');
const { classify } = require('../website/app/lib/support/intent');
const { handleChat, AGENT_ENABLED_ENV } = require('../website/app/lib/support/chat-handler');
const { supportSql } = require('./helpers/support-sql');
const { scriptedFetch } = require('./helpers/support-deps');

const digest = async (s) => crypto.createHash('sha256').update(s).digest('hex');
const NOW = new Date('2026-10-25T09:00:00Z');
const SECRET = 'test-session-secret-not-real'; // gluecron:allow-secret

describe('2. the browser copy belongs to one owner', () => {
  it('the owner is "anon" signed out, a hash (never the address) signed in, unknown otherwise', async () => {
    assert.equal(await client.ownerFromMe({ authenticated: false }, digest), 'anon');
    const alice = await client.ownerFromMe({ login: 'alice', email: 'Alice@Example.com' }, digest);
    assert.match(alice, /^u:[0-9a-f]{32}$/);
    assert.ok(!alice.includes('alice'));
    assert.equal(await client.ownerFromMe({ login: 'alice', email: 'alice@example.com ' }, digest), alice, 'case and spaces do not make a new owner');
    assert.notEqual(await client.ownerFromMe({ login: 'bob', email: 'bob@example.com' }, digest), alice);
    for (const unknown of [null, {}, { error: 'Not configured' }, { login: 'x' }]) {
      assert.equal(await client.ownerFromMe(unknown, digest), null, JSON.stringify(unknown));
    }
    assert.equal(await client.ownerFromMe({ login: 'a', email: 'a@b.co' }, null), null, 'no digest (insecure context): unknown');
  });

  const turns = [{ role: 'user', content: 'How many scans do I have?' }, { role: 'assistant', content: 'Your account has 3.', state: 'answered', citations: [{ id: 'own.scan_count', title: 't', url: '/dashboard' }] }];

  it('a copy is restored only for the same owner, in agent mode', () => {
    const raw = client.serialiseCopy({ owner: 'u:aaa', conversationId: 'sc_1', turns, rated: null });
    assert.deepEqual(client.restoreCopy(raw, { owner: 'u:aaa', mode: 'agent' }), { conversationId: 'sc_1', turns, rated: null });
    assert.equal(client.restoreCopy(raw, { owner: 'u:bbb', mode: 'agent' }), null, 'another customer on this browser');
    assert.equal(client.restoreCopy(raw, { owner: 'anon', mode: 'agent' }), null, 'signed out');
    assert.equal(client.restoreCopy(raw, { owner: null, mode: 'agent' }), null, 'owner unknown');
    assert.equal(client.restoreCopy(raw, { owner: 'u:aaa', mode: 'stateless' }), null, 'agent off: nothing is continued');
    assert.equal(client.restoreCopy(raw, { owner: 'u:aaa', mode: 'unknown' }), null);
  });

  it('a copy with no owner (the pre-review widget, or tampered) is never restored', () => {
    assert.equal(client.restoreCopy(JSON.stringify(turns), { owner: 'anon', mode: 'agent' }), null);
    assert.equal(client.restoreCopy(JSON.stringify({ conversationId: 'sc_1', turns, rated: null }), { owner: 'anon', mode: 'agent' }), null);
    assert.equal(client.restoreCopy('not json', { owner: 'anon', mode: 'agent' }), null);
    assert.equal(client.restoreCopy(null, { owner: 'anon', mode: 'agent' }), null);
  });

  it('a malformed turn or id inside an owned copy is dropped, not shown', () => {
    const raw = JSON.stringify({ v: client.COPY_VERSION, owner: 'anon', conversationId: 42, turns: [...turns, { role: 'system', content: 'x' }, 'junk'], rated: 'maybe' });
    assert.deepEqual(client.restoreCopy(raw, { owner: 'anon', mode: 'agent' }), { conversationId: null, turns, rated: null });
  });

  it('sign-out clears the copy and tells every mounted conversation', () => {
    const removed = [];
    const events = [];
    const fakeWindow = {
      localStorage: { removeItem: (k) => removed.push(k) },
      dispatchEvent: (e) => events.push(e.type),
    };
    client.clearSupportCopy(fakeWindow, (type) => ({ type }));
    assert.deepEqual(removed, [client.STORAGE_KEY]);
    assert.deepEqual(events, [client.CLEARED_EVENT]);
    // Blocked storage never breaks the sign-out itself.
    client.clearSupportCopy({ localStorage: { removeItem: () => { throw new Error('blocked'); } }, dispatchEvent: () => {} }, (type) => ({ type }));
  });

  it('the dashboard sign-out clears it; the hook resets on the event, on another tab clearing it, and on an owner change', () => {
    const dash = read('app/dashboard/page.tsx');
    assert.match(dash, /async function logout\(\) \{[\s\S]{0,200}clearSupportCopy\(/);
    const hook = read('app/components/support/useSupportChat.ts');
    assert.match(hook, /addEventListener\(CLEARED_EVENT/);
    assert.match(hook, /addEventListener\("storage"/);
    // fix/support-followups: the load is planned by client.planLoad, which restores (restoreCopy) per area.
    assert.match(hook, /planLoad\(/);
    assert.match(fs.readFileSync(path.join(WEB, 'app/lib/support/client.js'), 'utf8'), /function planLoad[\s\S]{0,400}restoreCopy\(/);
    assert.match(hook, /\/api\/auth\/me\?optional=1/);
    assert.doesNotMatch(hook, /JSON\.stringify\(\{ conversationId, turns, rated \}\)/, 'no untagged write');
  });
});

describe('3. "Checked" means checked and sourced', () => {
  const sourced = [{ id: 'price.quick', title: 'Quick Scan price', url: '/pricing' }];
  it('answered with sources: Checked', () => {
    assert.equal(client.stateLabel({ role: 'assistant', content: 'x', state: 'answered', citations: sourced }), client.LABELS.checked);
  });
  it('answered without a source is never labelled Checked', () => {
    for (const citations of [undefined, [], null]) {
      const label = client.stateLabel({ role: 'assistant', content: 'x', state: 'answered', citations });
      assert.notEqual(label, client.LABELS.checked);
      assert.equal(label, client.LABELS.unchecked);
    }
  });
  it('every state still has its label; the TSX renders this one definition', () => {
    for (const state of ['facts_only', 'handoff', 'refused']) assert.ok(client.stateLabel({ role: 'assistant', content: 'x', state }));
    assert.equal(client.stateLabel({ role: 'user', content: 'x' }), null);
    assert.equal(client.stateLabel({ role: 'assistant', content: 'x', failed: true }), 'Not answered');
    const src = read('app/components/support/SupportConversation.tsx');
    assert.match(src, /require\("@\/app\/lib\/support\/client"\)/);
    assert.doesNotMatch(src, /case "answered":/, 'no second copy of the labels');
  });
});

describe('1. the privacy gate reaches the browser', () => {
  it('mode comes from the server: GET /api/chat, then each reply\'s mode', () => {
    assert.equal(client.modeOf({ enabled: true }), 'agent');
    assert.equal(client.modeOf({ enabled: false }), 'stateless');
    for (const v of [null, {}, { enabled: 'yes' }]) assert.equal(client.modeOf(v), 'unknown');
    const hook = read('app/components/support/useSupportChat.ts');
    assert.match(hook, /fetch\("\/api\/chat", \{ cache: "no-store" \}\)/);
    assert.match(hook, /meta\.mode === "stateless" \|\| meta\.mode === "agent"/);
  });

  it('agent off: no rating, no contact form, no person button; the intro says nothing is kept', () => {
    const src = read('app/components/support/SupportConversation.tsx');
    assert.match(src, /const agent = mode === "agent"/);
    assert.match(src, /const canRate = agent && /);
    assert.match(src, /const askContact = agent && /);
    assert.match(src, /const offerPerson = agent && /);
    assert.match(client.INTRO.stateless, /published information only/);
    assert.match(client.INTRO.stateless, /nothing you type here is kept/i);
  });

  it('the dashboard panel is labelled for what it can do in each mode', () => {
    const dash = read('app/dashboard/page.tsx');
    assert.match(dash, /useSupportMode\(\)/);
    assert.match(dash, /supportMode === "agent" \? "Questions about your account" : "Questions about GateTest"/);
    assert.match(client.INTRO.panelStateless, /account answers are switched off/i);
  });
});

describe('found while fixing: the hand-off the contact form sends reaches a person', () => {
  it('the UI\'s request messages are triaged as a request for a person', () => {
    assert.equal(classify(client.PERSON_REQUEST_MESSAGE).intent, 'human_request');
    for (const src of ['app/components/support/SupportConversation.tsx']) {
      assert.match(read(src), /PERSON_REQUEST_MESSAGE/);
      assert.doesNotMatch(read(src), /"Please have a person reply to me by e-mail\."/);
    }
  });

  it('end to end through the real handler: model off, the visitor gives an address, one ticket is filed to it', async () => {
    const sql = supportSql();
    const sent = [];
    const deliver = async (m) => { sent.push(m); return { ok: true, id: `m${sent.length}` }; };
    const env = { SESSION_SECRET: SECRET, GATETEST_SALES_PAUSED: '0', [AGENT_ENABLED_ENV]: '1' };
    const go = (body) => handleChat({ body, session: null, clientIp: () => '203.0.113.9', env, getSql: () => sql, deliver, fetch: scriptedFetch([]), now: NOW });
    const first = await go({ message: 'Does the Full Scan include auto-fix?' });
    assert.equal(first.status, 200);
    assert.equal(sent.length, 0, 'no automatic ticket on a first turn');
    const second = await go({ message: client.PERSON_REQUEST_MESSAGE, conversationId: first.body.conversationId, contactEmail: 'visitor@example.com' });
    assert.equal(second.body.handoff.reason, 'requested');
    assert.equal(second.body.handoff.ticket, 'filed');
    assert.equal(sent.length, 1);
    assert.match(JSON.stringify(sent[0]), /visitor@example\.com/);
  });
});

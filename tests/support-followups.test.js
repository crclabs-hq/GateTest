// =============================================================================
// SUPPORT AGENT — follow-ups after the agent went live with the privacy gate
// off (fix/support-followups). Each block was written red first:
//   (b) the /support header claims only what the current mode does
//   (c) a reply is announced as a short summary, not read out whole
//   (d) a signed-in customer's turns live in sessionStorage, not localStorage
//   (e) money actions — including misspellings — go to a person
//   (f) with no matching fact the reply says it cannot answer, and where to write
// The browser half of (a)–(d) is proved in website/e2e/support-agent.spec.ts.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { classify } = require('../website/app/lib/support/intent');

describe('(e) money actions go to a person, misspelt or not', () => {
  // Each phrasing here was a plain "question" on gluecron/main b045864a.
  const missed = [
    // misspellings
    'refnd my order',
    'can i get a refun',
    'cancle my plan',
    'downgarde please',
    'upgrde to pro',
    // bare money words
    'refunds pls',
    'cancellation',
    'cancelation please',
    'money back',
    'charge back',
    // ending or pausing what is paid for
    'stop my subscription',
    'end my subscription',
    'terminate my subscription',
    'pause my subscription',
    'pause billing',
    'renew my subscription',
    'extend my trial',
    'stop auto renew',
    'turn off auto-renewal',
    // charges
    'charge me for the full scan',
    'there is a charge on my card I do not recognise',
    'unknown charge on my statement',
    // billing and the card on file
    'I have a billing problem',
    'billing issue',
    'my billing is wrong',
    'update my billing details',
    'change my payment method',
    'take my card off file',
    'remove my card',
    'delete my payment info',
    // plan changes in other words
    'switch me to the cheaper plan',
    'move me to the monthly plan',
    // a chargeback in other words
    'i will contact my bank',
    'can you comp me',
  ];
  for (const m of missed) it(`money_action: ${JSON.stringify(m)}`, () => assert.equal(classify(m).intent, 'money_action'));

  // Already caught on main — pinned so the fix cannot lose them.
  const kept = [
    'I want a refund', 'refund please', 'I need a reimbursment', 'cancel my subscription', 'cancell my account',
    'please cancel', 'how do I cancel?', 'unsubscribe me', 'why was I charged $99?', 'you charged my card',
    'I was double billed', 'i was overcharged', 'charged twice', 'update my credit card', 'send me an invoice',
    'I need a VAT invoice', 'my invoice is wrong', 'upgrade me to full scan', 'i want to upgrade',
    'how do I upgrade my plan', 'downgrade my plan', 'I will file a chargeback', 'I opened a dispute with my bank',
    'give me my money back', 'I want my money back', 'reimburse me', 'apply a coupon', 'I want a free month',
    'refund?', 'REFUND NOW', 'cancel subscription', 'return my purchase',
  ];
  for (const m of kept) it(`still money_action: ${JSON.stringify(m)}`, () => assert.equal(classify(m).intent, 'money_action'));

  // False positives kept in check: a question about a price or a policy is
  // answered from the facts, not handed off.
  const questions = [
    'how much does it cost',
    'How much does it cost?',
    'what does a full scan cost',
    'what is the price of a quick scan',
    'how much is a quick scan',
    'What is your refund policy?',
    'what is your cancellation policy',
    'do you offer refunds?',
    'is there a free tier',
    'what payment methods do you accept',
    'do you charge VAT',
    'what does the billing module check',
    'how does the upgrade checker module work',
    'does gatetest detect stripe charge bugs',
    // was money_action on main: cancelling a scan moves no money
    'how do I cancel a running scan',
    'can I cancel a scan that is queued?',
  ];
  for (const q of questions) it(`question: ${JSON.stringify(q)}`, () => assert.equal(classify(q).intent, 'question'));
});

describe('(f) no matching fact: the reply says it cannot answer, and where to write', () => {
  const { retrieve } = require('../website/app/lib/support/facts');
  const { handleChat } = require('../website/app/lib/support/chat-handler');
  const { COPY } = require('../website/app/lib/support/copy');
  const { SUPPORT_EMAIL } = require('../website/app/lib/site-url');

  // The first five retrieved one to four facts on main on a single shared word
  // ("scan", "support", "number"), and the flag-off reply quoted them as if
  // they answered.
  const unanswerable = [
    'Does GateTest scan COBOL?',
    'Do you support GitLab?',
    "What's your phone number?",
    'Can I run it on Windows?',
    'Does the scan work offline?',
    // Retrieved nothing on main too, but the flag-off reply led with "I'm
    // answering from GateTest's published information only right now." and
    // never said it could not answer.
    'Is GateTest SOC 2 certified?',
    'Can I pay with bitcoin?',
  ];
  const answerable = [
    ['How many modules does a Full Scan run?', 'modules.full_suite'],
    ['What is your refund policy?', 'refunds.'],
    ['How much is a Quick Scan?', 'price.quick'],
    ['modules', 'modules.'],
    ['What is your support email?', 'support.email'],
  ];

  async function statelessReply(message) {
    const r = await handleChat({
      body: { message },
      session: null,
      clientIp: () => '203.0.113.9',
      env: {},
      getSql: () => { throw new Error('the flag-off path must not open the database'); },
      statelessLimiter: { check: async () => ({ allowed: true }) },
    });
    assert.equal(r.status, 200);
    return r.body;
  }

  for (const q of unanswerable) {
    it(`retrieves nothing for a fact that is not there: ${JSON.stringify(q)}`, () => {
      assert.deepEqual(retrieve(q).map(({ fact }) => fact.id), []);
    });
    it(`the reply is a hand-off to a person and gives ${SUPPORT_EMAIL}: ${JSON.stringify(q)}`, async () => {
      // Default-deny (fix/support-money-escapes round 2): a question no fact covers is a person's, not a dead-end "can't answer" line.
      const body = await statelessReply(q);
      assert.equal(body.text.split('\n')[0], COPY.notUnderstood, 'the fixed lead comes first');
      assert.equal(body.state, 'handoff');
      assert.equal(body.handoff.reason, 'not_understood');
      assert.ok(body.text.includes(SUPPORT_EMAIL), body.text);
      assert.deepEqual(body.citations, [], 'no weakly related facts are cited');
      assert.doesNotMatch(body.text, /^- /m, 'no fact lines are quoted');
      assert.doesNotMatch(body.text, new RegExp(COPY.factsIntro.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    });
  }

  it('the unrelated-question pin still holds', () => {
    assert.deepEqual(retrieve('the weather in Paris tomorrow'), []);
  });

  for (const [q, idPrefix] of answerable) {
    it(`a question the facts answer still retrieves them: ${JSON.stringify(q)}`, async () => {
      const ids = retrieve(q).map(({ fact }) => fact.id);
      assert.ok(ids.some((id) => id.startsWith(idPrefix)), `${q} → ${ids.join(', ')}`);
      const body = await statelessReply(q);
      assert.notEqual(body.text.split('\n')[0], COPY.unchecked);
      assert.ok(body.citations.length > 0);
    });
  }
});

const fs = require('node:fs');
const path = require('node:path');
const client = require('../website/app/lib/support/client');

const WEB = path.join(__dirname, '..', 'website');
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

describe('(b) the /support header claims only what the current mode does', () => {
  it('one definition, by mode: the account is claimed only when the agent is on', () => {
    assert.equal(typeof client.pageScope, 'function');
    const agent = client.pageScope('agent');
    const off = client.pageScope('stateless');
    const unknown = client.pageScope('unknown');
    assert.match(agent, /your own account/);
    for (const s of [off, unknown]) assert.doesNotMatch(s, /your own account|signed in/i, s);
    assert.match(off, /published/);
    assert.match(off, /not from your account/);
    assert.match(off, /nothing you type is kept/i);
    // Money is never something the assistant does, in any mode.
    for (const s of [agent, off, unknown]) assert.match(s, /money/);
    assert.equal(client.pageScope('anything else'), unknown, 'an unreadable mode claims only what is true in both');
  });
  it('the page renders it from the mode the chat reports, and keeps no copy of its own', () => {
    const page = read('app/support/page.tsx');
    assert.doesNotMatch(page, /from your own account/, 'the page has no hard-coded account claim');
    assert.match(page, /<SupportScope/);
    const scope = read('app/components/support/SupportScope.tsx');
    assert.match(scope, /useSupportMode\(\)/);
    assert.match(scope, /pageScope\(mode\)/);
  });
  it('the mode the header reads follows each reply, as the conversation does', () => {
    const hook = read('app/components/support/useSupportChat.ts');
    assert.match(hook, /publishMode\(meta\.mode\)/);
    assert.match(hook, /export function useSupportMode[\s\S]{0,400}subscribe/);
  });
});

describe('(c) a reply is announced as a short summary', () => {
  const long = ['Here is what GateTest\'s published information says:', ...Array.from({ length: 60 }, (_, i) => `- fact number ${i} ${'x'.repeat(90)} (/pricing)`)].join('\n');
  it('the lead and the number of sources, not the whole reply', () => {
    assert.equal(typeof client.announcement, 'function');
    assert.ok(long.length > 6000);
    const cites = [{ id: 'a', title: 'A', url: '/a' }, { id: 'b', title: 'B', url: '/b' }, { id: 'c', title: 'C', url: '/c' }];
    const said = client.announcement({ role: 'assistant', content: long, state: 'facts_only', citations: cites });
    assert.equal(said, "Here is what GateTest's published information says: (3 sources)");
    assert.ok(said.length < 200);
  });
  it('one source, no sources, a failure and a user turn', () => {
    assert.equal(client.announcement({ role: 'assistant', content: 'Lead.\n- f (/x)', citations: [{ id: 'a', title: 'A', url: '/a' }] }), 'Lead. (1 source)');
    assert.equal(client.announcement({ role: 'assistant', content: "I can't answer that from GateTest's published information.\n\nTo reach a person, e-mail support@gatetest.io.", citations: [] }), "I can't answer that from GateTest's published information. (no sources)");
    assert.equal(client.announcement({ role: 'assistant', failed: true, content: 'Could not reach the support agent (network error). Try again in a moment.' }), 'Could not reach the support agent (network error). Try again in a moment.');
    assert.equal(client.announcement({ role: 'user', content: 'hi' }), null);
    const capped = client.announcement({ role: 'assistant', content: 'y'.repeat(5000), citations: [] });
    assert.ok(capped.length <= client.ANNOUNCE_MAX_CHARS + ' (no sources)'.length, `${capped.length}`);
  });
  it('the transcript is a log that is not read out; a separate polite status is', () => {
    const src = read('app/components/support/SupportConversation.tsx');
    assert.match(src, /role="log"\s+aria-live="off"/);
    assert.doesNotMatch(src, /role="log"\s+aria-live="polite"/);
    assert.match(src, /role="status"\s+aria-live="polite"[^>]*data-testid="support-announcement"/);
  });
});

describe('(d) a signed-in customer\'s turns are kept for this tab only', () => {
  const turns = [{ role: 'user', content: 'How many scans do I have?' }, { role: 'assistant', content: 'Your account has 3.', state: 'answered', citations: [{ id: 'own.scan_count', title: 't', url: '/dashboard' }] }];
  const U = `u:${'a'.repeat(32)}`;
  const OTHER = `u:${'b'.repeat(32)}`;
  const mine = client.serialiseCopy({ owner: U, conversationId: 'sc_1', turns, rated: null });
  const anon = client.serialiseCopy({ owner: 'anon', conversationId: 'sc_2', turns: turns.slice(0, 1), rated: null });

  it('the area follows the owner: signed in → sessionStorage, signed out → localStorage', () => {
    assert.equal(client.storageAreaFor(U), 'session');
    assert.equal(client.storageAreaFor('anon'), 'local');
    assert.equal(client.storageAreaFor(null), null, 'owner unknown: nothing is kept');
  });

  it('shouldRemoveCopy is the one rule, per area: an account copy never stays in localStorage', () => {
    // localStorage: an account copy is removed whoever is here, the owner unknown included.
    for (const owner of [U, OTHER, 'anon', null]) {
      for (const mode of ['agent', 'stateless', 'unknown']) {
        assert.equal(client.shouldRemoveCopy(mine, { owner, mode, area: 'local' }), true, `${owner} ${mode}`);
      }
    }
    // An anonymous copy in localStorage keeps the old rules.
    assert.equal(client.shouldRemoveCopy(anon, { owner: 'anon', mode: 'agent', area: 'local' }), false);
    assert.equal(client.shouldRemoveCopy(anon, { owner: U, mode: 'agent', area: 'local' }), true);
    assert.equal(client.shouldRemoveCopy(anon, { owner: null, mode: 'agent', area: 'local' }), false);
    // sessionStorage: the owner tag and the gate, as before.
    assert.equal(client.shouldRemoveCopy(mine, { owner: U, mode: 'agent', area: 'session' }), false);
    assert.equal(client.shouldRemoveCopy(mine, { owner: OTHER, mode: 'agent', area: 'session' }), true);
    assert.equal(client.shouldRemoveCopy(mine, { owner: 'anon', mode: 'unknown', area: 'session' }), true, 'signed out since');
    assert.equal(client.shouldRemoveCopy(mine, { owner: U, mode: 'stateless', area: 'session' }), true, 'agent off');
    assert.equal(client.shouldRemoveCopy(null, { owner: U, mode: 'agent', area: 'session' }), false);
  });

  it('load: an old localStorage copy of this customer is moved to sessionStorage, then removed', () => {
    const plan = client.planLoad({ localRaw: mine, sessionRaw: null, owner: U, mode: 'agent' });
    assert.deepEqual(plan.copy, { conversationId: 'sc_1', turns, rated: null });
    assert.equal(plan.writeSession, mine);
    assert.equal(plan.removeLocal, true);
    assert.equal(plan.removeSession, false);
  });

  it('load: a sessionStorage copy wins over an old localStorage one, which is still removed', () => {
    const newer = client.serialiseCopy({ owner: U, conversationId: 'sc_9', turns, rated: 'up' });
    const plan = client.planLoad({ localRaw: mine, sessionRaw: newer, owner: U, mode: 'agent' });
    assert.equal(plan.copy.conversationId, 'sc_9');
    assert.equal(plan.writeSession, null);
    assert.equal(plan.removeLocal, true);
  });

  it('load: someone else\'s, signed out since, owner unknown or agent off — nothing shown, the account copy removed', () => {
    for (const [owner, mode] of [[OTHER, 'agent'], ['anon', 'agent'], [null, 'agent'], [U, 'stateless'], [U, 'unknown']]) {
      const plan = client.planLoad({ localRaw: mine, sessionRaw: null, owner, mode });
      assert.equal(plan.copy, null, `${owner} ${mode}`);
      assert.equal(plan.writeSession, null, `${owner} ${mode}`);
      assert.equal(plan.removeLocal, true, `${owner} ${mode}`);
    }
  });

  it('load: a signed-out visitor\'s copy stays in localStorage', () => {
    const plan = client.planLoad({ localRaw: anon, sessionRaw: null, owner: 'anon', mode: 'agent' });
    assert.equal(plan.copy.conversationId, 'sc_2');
    assert.equal(plan.removeLocal, false);
    assert.equal(plan.writeSession, null);
  });

  it('sign-out clears both areas, and other tabs hear it through localStorage', () => {
    const log = [];
    const area = (name) => ({ removeItem: (k) => log.push(`${name}.remove ${k}`), setItem: (k) => log.push(`${name}.set ${k}`) });
    client.clearSupportCopy({ localStorage: area('local'), sessionStorage: area('session'), dispatchEvent: (e) => log.push(`event ${e.type}`) }, (type) => ({ type }));
    assert.deepEqual(log, [
      `session.remove ${client.STORAGE_KEY}`,
      `local.set ${client.STORAGE_KEY}`,
      `local.remove ${client.STORAGE_KEY}`,
      `event ${client.CLEARED_EVENT}`,
    ]);
    // Blocked storage never breaks the sign-out itself.
    const blocked = { removeItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
    client.clearSupportCopy({ localStorage: blocked, sessionStorage: blocked, dispatchEvent: () => {} }, (type) => ({ type }));
  });

  it('the hook writes to the owner\'s area and plans its load with planLoad', () => {
    const hook = read('app/components/support/useSupportChat.ts');
    assert.match(hook, /planLoad\(/);
    assert.match(hook, /storageAreaFor\(owner\)/);
    assert.doesNotMatch(hook, /localStorage\.setItem\(STORAGE_KEY/, 'no direct localStorage write of the copy');
  });

  it('the cookie policy says where the copy lives', () => {
    const F = require('../website/app/legal/_facts');
    const row = F.COOKIES.find((c) => c.name === client.STORAGE_KEY);
    assert.match(row.purpose, /signed in/i);
    assert.match(`${row.purpose} ${row.duration}`, /tab/);
  });
});

describe('(g) price questions in other words reach the price facts', () => {
  const { retrieve, terms } = require('../website/app/lib/support/facts');
  const { handleChat } = require('../website/app/lib/support/chat-handler');
  const { COPY } = require('../website/app/lib/support/copy');

  // Each retrieved nothing on gluecron/main b045864a too (not a regression
  // of (f)), so the flag-off reply could not quote a single price.
  const priceQuestions = [
    'how much does it cost',
    'How much does it cost?',
    'what does it cost',
    'pricing?',
    'what are your fees',
    'how much do I pay for a full scan',
    'what do you charge for a quick scan',
  ];

  async function statelessReply(message) {
    const r = await handleChat({
      body: { message }, session: null, clientIp: () => '203.0.113.9', env: {},
      getSql: () => { throw new Error('the flag-off path must not open the database'); },
      statelessLimiter: { check: async () => ({ allowed: true }) },
    });
    assert.equal(r.status, 200);
    return r.body;
  }

  it('the synonyms are one definition in terms(): every way of asking the price is the term "price"', () => {
    for (const q of ['cost', 'costs', 'price', 'prices', 'pricing', 'fee', 'fees', 'pay', 'how much', 'charge for']) {
      assert.deepEqual(terms(q), ['price'], q);
    }
  });

  for (const q of priceQuestions) {
    it(`a price question is a question and quotes prices: ${JSON.stringify(q)}`, async () => {
      assert.equal(classify(q).intent, 'question');
      const ids = retrieve(q).map(({ fact }) => fact.id);
      assert.ok(ids.some((id) => id.startsWith('price.')), `${q} → ${ids.join(', ') || '(nothing)'}`);
      const body = await statelessReply(q);
      assert.notEqual(body.text.split('\n')[0], COPY.unchecked, body.text);
      assert.ok(body.citations.some((c) => c.id.startsWith('price.')), JSON.stringify(body.citations));
    });
  }

  it('money actions still go to a person', () => {
    for (const m of ['charge me for the full scan', 'I have a billing problem', 'I want a refund', 'change my payment method', 'why was I charged $99?']) {
      assert.equal(classify(m).intent, 'money_action', m);
    }
  });

  it('unrelated questions are handed to a person, not answered with a fact (default-deny)', async () => {
    assert.deepEqual(retrieve('the weather in Paris tomorrow'), []);
    assert.deepEqual(retrieve('Does GateTest scan COBOL?'), []);
    const body = await statelessReply('Does GateTest scan COBOL?');
    assert.equal(body.text.split('\n')[0], COPY.notUnderstood);
    assert.equal(body.handoff.reason, 'not_understood');
  });
});

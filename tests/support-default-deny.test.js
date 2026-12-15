// =============================================================================
// SUPPORT AGENT - the DEFAULT-DENY gate (fix/support-money-escapes, round 2 of
// the review of PR 7291).
//
// Round 1 decided WHEN a message is money, with word lists and "any money
// signal goes to a person unless the whole message is an answer-template". The
// review ran ~700 variants; on the first 361, 173 still got an automated answer
// (main: 280). A list is never finished, so the design is now the opposite: a
// message is answered automatically only if it is POSITIVELY understood -
//   1. an anchored answer-template, or a confident match to facts of a NON-money
//      topic that account for every content word in it;
//   2. no money signal (money-signal.js stays as defence in depth);
//   3. no money-category fact cited, with or without a model
// - and everything else goes to a PERSON through a real hand-off (reason
// not_understood or money_action), never the dead-end "can't answer" line.
//
// The review's own escapes, the property set and the frozen main corpus are in
// tests/support-money-escapes-review2.test.js (they run against the old head
// too). This file tests the gate: money categories, the not-understood
// hand-off, the templates, over-routing and the control questions.
// =============================================================================

const { describe, it } = require('node:test');
const schemaLedger = require('./helpers/schema-ledger');
require('node:test').beforeEach(() => schemaLedger.at(1));
require('node:test').afterEach(() => schemaLedger.reset());
const assert = require('node:assert/strict');

const { handleStatelessMessage, TICKET_REASONS, filesTicket } = require('../website/app/lib/support/chat-handler');
const { answerQuestion } = require('../website/app/lib/support/engine');
const { COPY } = require('../website/app/lib/support/copy');
const { classify } = require('../website/app/lib/support/intent');
const { retrieve, SHEET } = require('../website/app/lib/support/facts');
const budget = require('../website/app/lib/support/budget');
const dd = require('../website/app/lib/support/default-deny');
const { armedDeps, choose, INPUT } = require('./helpers/support-deps');
const { generate } = require('./helpers/support-property');
const FIX = require('./support-default-deny.json');

async function stateless(message) {
  const r = await handleStatelessMessage({
    body: { message }, env: {}, clientIp: () => '203.0.113.9',
    limiter: { check: async () => ({ allowed: true }) },
  });
  return r.body;
}

/** A reply that is automated: anything but a hand-off to a person. */
const automated = (body) => body.state !== 'handoff';

describe('the gate alone holds on the generated money messages (without classify)', () => {
  const MESSAGES = generate(450, 20261027);
  it('every message, with the retrieval it would get, is denied by the gate', () => {
    const escaped = [];
    for (const m of MESSAGES) {
      const verdict = dd.automationVerdict(m, retrieve(m));
      if (verdict.allow) escaped.push(m);
    }
    assert.deepEqual(escaped, []);
  });

  it('and classify alone is not the gate: some of these are plain "question" to classify and are stopped by the gate', () => {
    const toGate = MESSAGES.filter((m) => classify(m).intent === 'question');
    assert.ok(toGate.length > 0, 'if classify caught everything the gate would be untested here');
  });

});

// ------------------------------------------------------- money categories, derived
describe('money categories are derived, never listed per question', () => {
  const fact = (id, topic) => ({ id, topic, subject: 'x', names: [], title: id, text: id, url: '/' });

  it('refunds, pricing and any topic not known safe are money; the status line and safe topics are not', () => {
    assert.equal(dd.isMoneyFact(fact('refunds.x', 'refunds')), true);
    assert.equal(dd.isMoneyFact(fact('price.x', 'pricing')), true);
    assert.equal(dd.isMoneyFact(fact('billing.x', 'billing')), true, 'a topic nobody has decided on is money');
    assert.equal(dd.isMoneyFact(fact('future.x', 'something-new')), true);
    assert.equal(dd.isMoneyFact(fact('own.continuous', 'account')), true, 'the customer\'s own subscription');
    assert.equal(dd.isMoneyFact(null), true);
    // Round 4 of PR 7291: the commerce is template-only, and the sales status and a tier's facts are the commerce.
    assert.equal(dd.isMoneyFact(fact('runtime.sales', 'pricing')), true, 'the sales status is quoted only for a template');
    assert.equal(dd.isMoneyFact(fact('tier.x', 'plans')), true, 'what a tier includes is a fact about what is sold');
    assert.equal(dd.isMoneyFact({ ...fact('modules.x', 'product'), subject: 'tier:full' }), true, 'a product fact about one tier');
    assert.equal(dd.isMoneyFact(fact('modules.x', 'product')), false, 'a product fact about the engine is not');
    assert.equal(dd.SAFE_TOPICS.has('plans'), false);
    for (const topic of dd.SAFE_TOPICS) assert.equal(dd.isMoneyFact(fact(`${topic}.x`, topic)), false, topic);
  });

  it('every generated fact is classified, and the money ones are exactly the refund, price and tier facts', () => {
    const money = SHEET.facts.filter((f) => dd.isMoneyFact(f)).map((f) => f.id);
    assert.ok(money.length > 0);
    // The tier facts are read by subject (tier:*), so a fact about a tier in the product topic is one too.
    for (const id of money) assert.match(id, /^(?:refunds|price|tier)\.|^modules\.full_suite$/, id);
    for (const f of SHEET.facts.filter((f) => /^(?:refunds|price|tier)\./.test(f.id) || String(f.subject).startsWith('tier:'))) assert.ok(dd.isMoneyFact(f), f.id);
    for (const f of SHEET.facts.filter((f) => !dd.isMoneyFact(f))) assert.ok(!String(f.subject).startsWith('tier:') && ['product', 'privacy', 'legal', 'support', 'account'].includes(f.topic), f.id);
  });

  it('a money fact is cited only for a template message, and only if retrieval itself found it', () => {
    const facts = new Map(SHEET.facts.map((f) => [f.id, f]));
    const found = new Set(['price.full']);
    assert.equal(dd.touchesMoney(['session.length'], facts, { unlocked: null, retrievedIds: found }), false);
    assert.equal(dd.touchesMoney(['tier.full'], facts, { unlocked: null, retrievedIds: found }), true, 'a tier fact is the commerce: no template, no citation');
    assert.equal(dd.touchesMoney(['runtime.sales'], new Map([...facts, ['runtime.sales', { id: 'runtime.sales', topic: 'pricing', subject: 'sales' }]]), { unlocked: null, retrievedIds: found }), true, 'the sales status too');
    assert.equal(dd.touchesMoney(['price.full'], facts, { unlocked: null, retrievedIds: found }), true, 'no template');
    assert.equal(dd.touchesMoney(['price.full'], facts, { unlocked: 'priceHowMuch', retrievedIds: found }), false, 'template and found');
    assert.equal(dd.touchesMoney(['price.quick'], facts, { unlocked: 'priceHowMuch', retrievedIds: found }), true, 'a template does not unlock a fact retrieval did not find');
    assert.equal(dd.touchesMoney(['refunds.chargebacks', 'session.length'], facts, { unlocked: null, retrievedIds: found }), true, 'one money fact among safe ones');
  });

  it('with a model: a money fact chosen for a plain question goes to a person whatever its intent or confidence', async () => {
    for (const reply of [
      choose(['refunds.scan-delivered-no-refund']),
      choose(['price.full'], { confidence: 'low' }),
      choose(['tier.full', 'refunds.payment-model']),
      choose(['refunds.free-cli-tool'], { intent: 'needs_person' }),
    ]) {
      const deps = armedDeps({ script: [reply] });
      const r = await answerQuestion({ ...INPUT, message: 'What does the Full Scan include?' }, deps);
      assert.equal(r.state, 'handoff');
      assert.equal(r.handoff.reason, 'money_action');
      assert.deepEqual(r.citations.filter((c) => /^(?:refunds|price)\./.test(c.id)), []);
    }
  });
});


// ------------------------------------------------------- not understood: a person
describe('a message nothing positively understood is a person\'s, with a hand-off and not the can\'t-answer line', () => {
  const UNKNOWN = ['Do you integrate with Bitbucket pipelines?', 'Who built you?', 'tell me everything', 'does it work on my toaster', 'what is the meaning of life'];

  for (const m of UNKNOWN) {
    it(`${JSON.stringify(m)}`, async () => {
      const body = await stateless(m);
      assert.equal(body.state, 'handoff');
      assert.equal(body.handoff.reason, 'not_understood');
      assert.equal(body.text.split('\n')[0], COPY.notUnderstood);
      assert.notEqual(body.text.split('\n')[0], COPY.unchecked);
      assert.ok(body.text.includes('support@'));
      const deps = armedDeps({ script: [choose(['tier.full'])] });
      const r = await answerQuestion({ ...INPUT, message: m }, deps);
      assert.equal(deps.fetch.requests.length, 0, 'no paid model call for a message nothing understood');
      assert.equal(r.handoff.reason, 'not_understood');
    });
  }

  it('the hand-off files a ticket in the agent path, under its own daily sub-cap, and a one-word greeting does not', () => {
    assert.ok(TICKET_REASONS.includes('not_understood'));
    assert.equal(filesTicket({ reason: 'not_understood' }, 'does it work on my toaster'), true);
    assert.equal(filesTicket({ reason: 'not_understood' }, 'hi'), false);
    const caps = budget.supportTicketCaps({}, 'not_understood');
    assert.ok(caps.sub && caps.sub.global > 0 && caps.sub.perIp > 0, JSON.stringify(caps));
    assert.ok(caps.sub.global <= caps.global, 'a sub-cap sits inside the shared one');
    assert.equal(budget.supportTicketCaps({ [budget.MAX_NOT_UNDERSTOOD_TICKETS_PER_DAY_ENV]: '0' }, 'not_understood').sub.global, 0, 'a nonsense or zero value permits no automatic tickets');
    assert.equal(budget.supportTicketCaps({}, 'money_action').sub, null, 'money requests keep only the shared caps');
  });

  it('a model that is not confident, fails, refuses or is out of scope ends at a person', async () => {
    const message = 'What does the Full Scan include?';
    const cases = [
      [choose(['tier.full'], { confidence: 'low' }), choose(['tier.full'], { confidence: 'low' })],
      [choose([], { intent: 'needs_person' })],
      [choose([], { intent: 'out_of_scope' })],
    ];
    for (const script of cases) {
      const deps = armedDeps({ script });
      const r = await answerQuestion({ ...INPUT, message }, deps);
      assert.equal(r.state, 'handoff', JSON.stringify(script.length));
      assert.equal(r.handoff.reason, 'not_understood');
      assert.deepEqual(r.citations, []);
    }
  });
});


// ------------------------------------------------------- over-routing, measured
describe('plain product questions stay answered when they confidently match a non-money fact', () => {
  it('the ones the brief names are answered, and cite no money fact unless a template earned it', async () => {
    for (const q of FIX.mustAnswer) {
      const body = await stateless(q);
      assert.ok(automated(body), `${q} → ${body.state}`);
      assert.ok(body.citations.length > 0, q);
      const template = dd.unlockingTemplate(q);
      if (!template) for (const c of body.citations) assert.ok(!dd.isMoneyFact(SHEET.facts.find((f) => f.id === c.id) || { id: c.id, topic: 'runtime' }) || c.id === 'runtime.sales', `${q} cited ${c.id} with no template`);
    }
  });

  it('the questions the round-1 gate sent to a person: the two that name an amount are answered, the rest reach a person, none quotes a money fact it should not', async () => {
    for (const q of FIX.overRouted) {
      const body = await stateless(q);
      if (FIX.overRoutedNowAnswered.includes(q)) {
        assert.ok(body.state !== 'handoff' && body.citations.length > 0, `${q} → ${body.state}`);
        assert.equal(dd.unlockingTemplate(q), 'amountTier', q);
      } else {
        assert.equal(body.state, 'handoff', q);
      }
    }
  });

  it('the amount template reads the amount as a tier\'s own price: $149 is Full Scan and Starter, $599 is Forensic Scan, $39 is each tier priced $39', async () => {
    assert.deepEqual(dd.retrievalQuestions('what is included in the $149 plan'), ['what is included in the Full Scan', 'what is included in the Starter']);
    assert.deepEqual(dd.retrievalQuestions('what is included in the $599 plan'), ['what is included in the Forensic Scan']);
    assert.ok(dd.retrievalQuestions('what does the $39 scan do').length >= 2);
    const body = await stateless('what is included in the $149 plan');
    assert.ok(body.citations.some((c) => c.id === 'tier.full'));
    // the same shape with a complaint, a second clause, or an amount that is no tier's price is not the template and is not automated
    for (const m of ['what is included in the $149 plan, I was charged twice', 'what is included in the $149 plan and refund me', 'I want my $149 back, what is included in the $149 plan', 'what does the $7 scan do']) {
      assert.equal(dd.unlockingTemplate(m), null, m);
      assert.ok(!automated(await stateless(m)), m);
    }
  });

  it('the control set: how many of 40 plain product questions are answered (reported; the floor is what main answered less its non-answers)', async () => {
    assert.equal(FIX.control.length, 40);
    const rows = [];
    for (const q of FIX.control) {
      const body = await stateless(q);
      rows.push({ q, answered: body.state !== 'handoff' && body.citations.length > 0 });
    }
    const answered = rows.filter((r) => r.answered).length;
    // main 728651f3 answered 29 of these 40; four of those were not answers:
    // "how do I run a scan from the command line" and "does the hosted scan run
    // my tests" (the full-suite modules fact), "can I scan a private repo" (the
    // failed-scan refund fact quoted for it) and "what happens if my scan
    // fails" (the same refund fact, a money category now). Default-deny
    // answers 25: the 25 that were answers.
    // Round 4 of PR 7291 (the commerce is template-only): 25 -> 24. The one it gives up is `toPerson` below: it names a thing
    // sold ("continuous") and is no template, so a person has it. The floor falls by exactly that one entry, and the entry is
    // asserted to reach a person.
    const TO_PERSON = ['does continuous cover every repo in my org'];
    assert.ok(answered >= 25 - TO_PERSON.length, `answered ${answered}/40:\n${rows.filter((r) => !r.answered).map((r) => r.q).join('\n')}`);
    for (const q of TO_PERSON) {
      const body = await stateless(q);
      assert.equal(body.state, 'handoff', q);
      assert.equal(body.handoff.reason, 'not_understood', q);
      assert.deepEqual(body.citations, [], q);
    }
  });
});


// ----------------------------------------------------- the templates stay anchored
describe('the new answer-templates are whole-message, closed grammars', () => {
  const { answerTemplate } = require('../website/app/lib/support/money-signal');
  const POSITIVE = [
    ['priceBare', 'pricing?'], ['priceHowMuch', 'how much is a quick scan?'], ['priceWhatCost', 'what does a full scan cost'],
    ['priceOf', 'forensic scan price'], ['priceCheapest', 'what is the cheapest plan?'], ['priceDiff', 'difference in price between full and scan + fix?'],
    ['freeTool', 'is the mcp server free'], ['licence', 'what license is the cli under'], ['amountTier', 'what does the $39 scan do'],
    ['aboutCodeIs', 'what is the billing module'],
  ];
  const APPENDS = [' and refund me', ', I was charged', ' i paid twice', ' for my card', ' 💰', ' $5', ' twenty nine', ' stole', ' pls refund', ' - thief'];

  for (const [name, q] of POSITIVE) {
    it(`${name}: matches "${q}" and nothing a customer appends`, () => {
      assert.equal(answerTemplate(q), name);
      for (const tail of APPENDS) assert.equal(answerTemplate(q.replace(/[?.!\s]+$/, '') + tail), null, q + tail);
      for (const head of ['i was charged twice. ', 'refund me, ', '💰 ', 'stole: ']) assert.equal(answerTemplate(head + q), null, head + q);
    });
  }
});

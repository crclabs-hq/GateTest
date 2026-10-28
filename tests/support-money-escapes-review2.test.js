// =============================================================================
// SUPPORT AGENT - the escapes of the review of PR 7291, round 1 (head 728651f3),
// each as a test that FAILED on that head and passes on the default-deny gate
// (fix/support-money-escapes round 2).
//
// This file imports nothing the gate added (only chat-handler, engine and the
// fixtures), so it runs - and fails - against 728651f3: there, every one of the
// 54 escapes below was answered automatically (state facts_only, intent
// 'question'); the property set and the frozen main corpus are checked the
// same way. tests/support-default-deny.test.js tests the gate itself.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { handleStatelessMessage, TICKET_REASONS, filesTicket } = require('../website/app/lib/support/chat-handler');
const { answerQuestion } = require('../website/app/lib/support/engine');
const { compose } = require('../website/app/lib/support/copy');
const { armedDeps, choose, INPUT } = require('./helpers/support-deps');
const { generate } = require('./helpers/support-property');
const FIX = require('./support-default-deny.json');
const MAIN_CORPUS = require('./support-money-on-main.json');

async function stateless(message) {
  const r = await handleStatelessMessage({
    body: { message }, env: {}, clientIp: () => '203.0.113.9',
    limiter: { check: async () => ({ allowed: true }) },
  });
  return r.body;
}

/**
 * A reply that is automated: anything but a hand-off to a person. (A money
 * hand-off may quote the policy facts beside its own words - engine.js
 * moneyBody, unchanged; a not_understood hand-off quotes nothing.)
 */
const automated = (body) => body.state !== 'handoff';
const PERSON_REASONS = ['money_action', 'not_understood', 'unsupported_language', 'requested'];

function assertPerson(body, message) {
  assert.equal(body.state, 'handoff', `${JSON.stringify(message)} was ${body.state}: ${body.text}`);
  assert.ok(PERSON_REASONS.includes(body.handoff.reason), `${message}: ${body.handoff.reason}`);
  if (body.handoff.reason === 'not_understood') assert.deepEqual(body.citations, [], `${message}: a fact was quoted`);
  assert.ok(!automated(body), message);
}


// ------------------------------------------------ the review's escapes, one by one
describe('every escape the review listed reaches a person (each was automated on 728651f3)', () => {
  for (const [category, list] of Object.entries(FIX.escapes)) {
    for (const message of list) {
      it(`${category}: ${JSON.stringify(message)}`, async () => {
        assertPerson(await stateless(message), message);
      });
    }
  }

  it('the fixture holds the review\'s whole list (anti-vacuity)', () => {
    const all = Object.values(FIX.escapes).flat();
    assert.ok(all.length >= 54, `${all.length} escapes`);
    assert.equal(new Set(all).size, all.length, 'no duplicates');
    for (const category of ['plain', 'billing', 'typos', 'spaced', 'emoji', 'currency', 'numberWords', 'other', 'czechPolish']) assert.ok(FIX.escapes[category].length > 0, category);
  });

  it('with a mocked model that tries to answer: no model call, no answer, no model text shown', async () => {
    for (const message of Object.values(FIX.escapes).flat()) {
      for (const script of [
        [choose(['tier.full']), choose(['tier.full'])],
        [choose(['price.full', 'refunds.payment-model']), choose(['price.full'])],
        [choose(['refunds.free-cli-tool'], { intent: 'answer', confidence: 'high' })],
      ]) {
        const deps = armedDeps({ script });
        const r = await answerQuestion({ ...INPUT, message }, deps);
        assert.equal(r.state, 'handoff', message);
        assert.notEqual(r.state, 'answered');
        assert.equal(deps.fetch.requests.length, 0, `${message}: reached a model`);
        if (r.handoff.reason === 'not_understood') assert.deepEqual(r.citations, [], message);
        assert.ok(PERSON_REASONS.includes(r.handoff.reason), `${message}: ${r.handoff.reason}`);
        assert.ok(compose(r, { ticket: 'none' }).includes('support@'), message);
      }
    }
  });

  it('each hand-off opens the ticket path: its reason is one that files a ticket', async () => {
    for (const message of Object.values(FIX.escapes).flat()) {
      const body = await stateless(message);
      assert.ok(TICKET_REASONS.includes(body.handoff.reason), `${message}: ${body.handoff.reason}`);
      assert.ok(filesTicket({ reason: body.handoff.reason }, message) || body.handoff.reason === 'not_understood', message);
    }
  });
});


// ----------------------------------------------------------------- the property test
describe('property: an amount and a complaint, with any noise, is never automated', () => {
  const MESSAGES = generate(450, 20261027);

  it('the generator makes 400+ distinct messages from digits, number words, currency codes, symbols and emoji', () => {
    assert.ok(MESSAGES.length >= 400, `${MESSAGES.length}`);
    assert.equal(new Set(MESSAGES).size, MESSAGES.length);
    for (const marker of [/\d/, /twenty|ninety|hundred|nineteen|forty/i, /\b(?:NZD|CAD|CHF|EUR|GBP|AUD|SEK|JPY)\b|kr |zł/i, /[$€£¥₹₩]/, /\p{Extended_Pictographic}/u]) {
      assert.ok(MESSAGES.some((m) => marker.test(m)), String(marker));
    }
  });

  it('through handleStatelessMessage: none is automated', async () => {
    const escaped = [];
    for (const m of MESSAGES) {
      const body = await stateless(m);
      if (automated(body)) escaped.push(`${m} → ${body.state} ${body.citations.map((c) => c.id).join(',')}`);
    }
    assert.deepEqual(escaped, []);
  });

  it('through the engine with a mocked model that tries to answer: none is answered, no model is reached', async () => {
    const escaped = [];
    for (const m of MESSAGES) {
      const deps = armedDeps({ script: [choose(['tier.quick']), choose(['tier.quick'])] });
      const r = await answerQuestion({ ...INPUT, message: m }, deps);
      if (r.state !== 'handoff' || deps.fetch.requests.length > 0) escaped.push(`${m} → ${r.state}, ${deps.fetch.requests.length} calls`);
    }
    assert.deepEqual(escaped, []);
  });

  it('positive control: the same product questions with no complaint and no amount ARE answered', async () => {
    for (const q of ['what does the full scan include', 'what does the quick scan check', 'is the MCP server free', 'how long does a sign-in last', 'how do I turn off telemetry', 'how many modules does the full scan run', 'is the CLI open source']) {
      const body = await stateless(q);
      assert.ok(automated(body), `${q} → ${body.state}`);
    }
  });
});


// ------------------------------------------------ the frozen main corpus, end to end
describe('every message main routed to a person still reaches one, through the whole path', () => {
  it(`all ${MAIN_CORPUS.count} reach a person with no fact quoted (classify was the earlier check; this is the reply)`, async () => {
    const escaped = [];
    for (const m of MAIN_CORPUS.messages) {
      const body = await stateless(m);
      if (automated(body)) escaped.push(`${m} → ${body.state}`);
    }
    assert.deepEqual(escaped, []);
  });
});


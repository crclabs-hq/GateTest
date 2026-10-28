// =============================================================================
// SUPPORT AGENT - round 6 of the review of PR 7291 (fix/support-money-escapes), finding 1.
// "our" leaked through the templates: "is our plan live", "can I buy our plan", "how much is our plan" were answered from
// runtime.sales, tier.* and price.*. No template names anything the customer owns (the property below inserts a possessive into
// every template's own examples).
// Each block failed on f73ccd01 (the head the round-5 review read) and passes now. No model call anywhere.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { PLAIN_TEMPLATES } = require('../website/app/lib/support/intent');
const { ANSWER_TEMPLATES, answerTemplate } = require('../website/app/lib/support/money-signal');
const { EXAMPLES } = require('./helpers/support-template-examples');
const { stateless } = require('./helpers/support-round6');

const OUR = [
  'is our subscription paused', 'is our plan live', 'is our scan working', 'are our plans available',
  'can I buy our plan', 'can we purchase our subscription',
  'what does our plan include', 'how much is our plan', 'our plan price', 'difference between our plan and the full scan',
];
/** Every template that quotes a fact: the answer-templates and the how-to-pay one. */
const TEMPLATES = { ...ANSWER_TEMPLATES, howToPay: PLAIN_TEMPLATES.howToPay };
const OWN_POSSESSIVES = ['my', 'our', 'mine', 'ours', 'their', 'his', 'her'];

/** Every way of putting `word` into `message` between its words. */
function insertions(message, word) {
  const words = message.split(' ');
  return words.map((_, i) => [...words.slice(0, i), word, ...words.slice(i)].join(' '));
}

describe('1. no template names anything the customer owns', () => {
  for (const m of OUR) {
    it(`a person has: ${JSON.stringify(m)}`, async () => {
      assert.equal(answerTemplate(m), null, 'no answer-template matches');
      const b = await stateless(m);
      assert.equal(b.state, 'handoff', `${m} -> ${b.state} ${b.citations.map((c) => c.id)}`);
      assert.equal(b.citations.length, 0, 'no commerce fact is quoted');
    });
  }

  it('CONTROL: the same questions about the thing sold (no possessive) are still answered, from the facts they are about', async () => {
    for (const m of ['is the subscription paused', 'is the plan live', 'are the plans available', 'can I buy a plan', 'what does the plan include', 'how much is the plan', 'plan price', 'difference between the plan and the full scan']) {
      assert.ok(answerTemplate(m), m);
      const b = await stateless(m);
      assert.equal(b.state, 'facts_only', `${m} -> ${b.state}`);
      assert.ok(b.citations.length > 0, m);
    }
  });

  it('CONTROL: "your" is GateTest\'s own word, not the customer\'s, and stays (it is what "what is your refund policy" is made of)', async () => {
    for (const m of ['what is your refund policy', 'what are your fees', 'what does your full scan include']) {
      assert.ok(answerTemplate(m), m);
      assert.equal((await stateless(m)).state, 'facts_only', m);
    }
  });

  it('PROPERTY: no template source holds a possessive of the customer (my, our, mine, ours) or of a third party (their, his, her)', () => {
    assert.ok(Object.keys(TEMPLATES).length > 25);
    for (const [name, re] of Object.entries(TEMPLATES)) {
      const hit = /\b(?:my|our|mine|ours|their|his|her)\b/i.exec(re.source);
      assert.equal(hit, null, `${name} names a possessive: ${hit && hit[0]}`);
    }
  });

  it('PROPERTY: a possessive put anywhere into any template\'s own example matches no template, and the message is a person\'s', async () => {
    const examples = { ...EXAMPLES, howToPay: ['how do I pay', 'can I pay by credit card', 'how do I pay for a full scan'] };
    for (const [name, list] of Object.entries(examples)) {
      for (const q of list) {
        const base = q.replace(/[?.!\s]+$/, '');
        // the control that makes the property mean something: the example itself IS the template
        const own = name === 'howToPay' ? PLAIN_TEMPLATES.howToPay : ANSWER_TEMPLATES[name];
        assert.ok(own.test(q.trim()), `${name}: the example is not its own template: ${q}`);
        for (const word of OWN_POSSESSIVES) {
          for (const v of insertions(base, word)) {
            const hit = Object.entries(TEMPLATES).find(([, re]) => re.test(v));
            assert.equal(hit, undefined, `${v} matches ${hit && hit[0]}`);
            assert.equal(answerTemplate(v), null, v);
          }
        }
      }
    }
    // end to end, for the two possessives the review named: every insertion is a hand-off
    for (const q of Object.values(EXAMPLES).flat()) {
      for (const word of ['our', 'my']) {
        for (const v of insertions(q.replace(/[?.!\s]+$/, ''), word)) {
          const b = await stateless(v);
          assert.equal(b.state, 'handoff', `${v} -> ${b.state} ${b.citations.map((c) => c.id)}`);
        }
      }
    }
  });
});

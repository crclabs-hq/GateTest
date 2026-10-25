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

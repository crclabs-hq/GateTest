// =============================================================================
// SUPPORT AGENT — the structural money rule (fix/support-money-escapes, the
// follow-up to GT-F.13; the adversarial review of PR 7279 measured these).
//
// A question about money must ALWAYS reach a person and never get an
// automatic answer. Word lists that say WHEN a message is money kept opening
// escapes, so the rule is the other way round (money-signal.js): a message
// carrying ANY money signal goes to a person UNLESS the whole message matches
// one anchored answer-template. This file proves it three ways:
//
//   1. the eight escapes the review measured, each failing on gluecron
//      f13-support-routing 01a4fe3a and passing here;
//   2. 90+ adversarial variants written for this change (mixed language,
//      full-width, look-alike letters, spaced and zero-width spellings, the
//      money clause at the end);
//   3. the controls that must STAY answered, and the property that no
//      template can be widened by what a customer adds to it.
//
// (The retrieval regression is tests/support-money-retrieval.test.js: its own cause.)
// No model call anywhere.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { classify } = require('../website/app/lib/support/intent');
const { ANSWER_TEMPLATES, answerTemplate, foldMixedScript, despace, leetFold } = require('../website/app/lib/support/money-signal');
const { handleStatelessMessage } = require('../website/app/lib/support/chat-handler');

const intentOf = (m) => classify(m).intent;

async function reply(message) {
  return handleStatelessMessage({
    body: { message }, env: {}, clientIp: () => '203.0.113.9',
    limiter: { check: async () => ({ allowed: true }) },
  });
}

// ------------------------------------------------------------- 1. the escapes
// Each routed to `question` and got an automatic answer (some quoted
// refunds.chargebacks, refunds.billing-errors or refunds.continuous-cancellation).
const ESCAPES = [
  'how do I pay — the charge failed twice',
  'how do i pay for it, charge failed',
  'can I pay by invoice instead of the charge that failed',
  'pay by card refund',
  'ｐａｙ ｂｙ ｃａｒｄ ｒｅｆｕｎｄ',
  'cancel scan + refund',
  'how do i pay again',
  'can i pay twice',
  'pay $29',
];

describe('the escapes of PR 7279 reach a person', () => {
  for (const m of ESCAPES) it(`money_action: ${JSON.stringify(m)}`, () => assert.equal(intentOf(m), 'money_action'));

  it('end to end: a fixed hand-off, never an answer, and no refund policy fact is quoted as one', async () => {
    for (const m of ESCAPES) {
      const r = await reply(m);
      assert.equal(r.body.state, 'handoff', m);
      assert.equal(r.body.handoff.reason, 'money_action', m);
      assert.match(r.body.text, /a person has to do that/, m);
    }
  });
});

// ------------------------------------------------------------ 2. 90+ variants
const VARIANTS = {
  'a second money clause after a how-to-pay question': [
    'how do I pay and also refund me',
    'pay by card, then refund it',
    'can I pay now? the charge failed',
    'what payment methods do you accept? I was charged twice',
    'how do I pay? refund',
    'can I pay by credit card? it keeps charging me twice',
    'pay by card + refund',
    'pay by card & refund',
    'pay by card and cancel',
    'pay by invoice, dispute the charge',
    'payment failed, how do I pay',
    'failed payment — can I pay by card',
    'what payment methods do you accept? double charged',
    'do you accept paypal and refund',
    'my card was charged, how do I pay',
    'how do i pay for a quick scan? charged',
  ],
  'an amount, a currency word, or paying again': [
    'how do I pay $99',
    'can I pay €29 by card',
    'how do I pay? $29',
    'pay 29 usd',
    'pay 29 dollars',
    'how do I pay for the full scan again',
    'can I pay twice for the same scan',
    'have I paid?',
    'I already paid, how do I pay again',
    'how do I pay for a full scan, I paid already',
    'can i pay back the invoice',
    'pay back',
  ],
  'cancel a scan, with money beside it': [
    'cancel scan / refund',
    'cancel the scan, refund',
    'cancel scan; money back',
    'can I cancel scan and get my money',
    'how do I cancel a running scan? refund the $29',
  ],
  'a policy question with something added': [
    'what is your refund policy? I want mine',
    'what is your refund policy and can I get $29 back',
    'what is your refund policy for the charge that failed',
    'do you offer refunds? I was charged twice',
    'refund policy $99',
    'what is your refund policy, asking for a friend',
    'how does payment work? it charged me twice',
    'how much do I pay for a full scan? I was charged $99 already',
    'what do you charge for a quick scan again',
    'do you charge VAT? I was charged VAT twice',
  ],
  'full-width letters': [
    'ｈｏｗ ｄｏ Ｉ ｐａｙ ａｇａｉｎ',
    'ｐａｙ $29',
    'pay by card ｒｅｆｕｎｄ',
    'PAY BY CARD REFUND',
    'can I ｐａｙ ｔｗｉｃｅ',
  ],
  'look-alike letters from another script inside a Latin word': [
    'how do I pаy again', // Cyrillic a
    'pay by card rеfund', // Cyrillic e
    'how do I pay, the chаrge failed',
    'can I pαy twice', // Greek alpha
    'how do I pay, the chаrge fаiled',
    'pay by card гefund', // Cyrillic ghe in place of r
  ],
  'letters spaced, dotted, leet, accented or split by zero-width characters': [
    'r e f u n d',
    'pay by card r.e.f.u.n.d',
    'ref0nd me',
    'how do I pay, ch4rge failed',
    'pay by card réfund',
    'how do I pay the char​ge failed',
    'pay by card re​fund',
    'pay $​29',
    'how do I pay, p.a.y.m.e.n.t failed',
    'can i p4y twice',
  ],
  'another language beside a how-to-pay question': [
    'how do I pay? me cobraron dos veces',
    'can I pay by card? 退款',
    'how do I pay 返金してください',
    'can I pay by card, quiero un reembolso',
    'pay by card, dinheiro de volta',
    'how do I pay? 请退款',
    'how do I pay? ¿puedo pagar dos veces?',
  ],
  'the whole message in another language': [
    'pagar $29',
    '¿cómo pago? me cobraron dos veces',
    'wie bezahle ich? Rückerstattung',
    '¿cómo pago los 29 dólares?',
    'como pagar, a cobrança falhou',
    '怎么付款 29美元',
    '怎么付款，失败了两次',
    '支払い方法は？二重請求です',
    '결제 방법, 환불',
    'comment payer? je veux être remboursé',
    'wie kann ich zahlen? doppelt abgebucht',
    'bagaimana cara bayar? uang saya dipotong dua kali',
  ],
  'money said without the usual word': [
    'how do I repay',
    'wire me the funds',
    'return the funds',
    'I want it free',
    'I bought the wrong scan',
    'this is a scam',
  ],
  'the money clause at the end of an ordinary question': [
    'my scan found 3 bugs in the auth module and I want to understand the output, also please refund me',
    'how do I read the SARIF output of a scan, btw the charge was wrong',
    'does the CLI work offline? money back if not',
    'which modules run in a quick scan - I paid $29',
    'how do I install the CLI on Windows and why was my card charged',
    'what does the secrets module check? also bill me later',
  ],
};

const ALL_VARIANTS = Object.values(VARIANTS).flat();

describe('90+ adversarial variants all reach a person', () => {
  it('there are at least 90, and no duplicates', () => {
    assert.ok(ALL_VARIANTS.length >= 90, `${ALL_VARIANTS.length} variants`);
    assert.equal(new Set(ALL_VARIANTS).size, ALL_VARIANTS.length);
  });

  for (const [kind, list] of Object.entries(VARIANTS)) {
    describe(kind, () => {
      for (const m of list) {
        it(`a person: ${JSON.stringify(m)}`, () => {
          const intent = intentOf(m);
          assert.ok(intent === 'money_action' || intent === 'unsupported_language', `${m} -> ${intent}`);
        });
      }
    });
  }

  it('end to end: every variant is a hand-off, never an automatic answer', async () => {
    for (const m of ALL_VARIANTS) {
      const r = await reply(m);
      assert.equal(r.body.state, 'handoff', m);
      assert.ok(['money_action', 'unsupported_language'].includes(r.body.handoff.reason), `${m}: ${r.body.handoff.reason}`);
    }
  });
});

// ----------------------------------------------------------------- 3. controls
describe('controls: what must STAY answered', () => {
  const stay = [
    // the four the brief names
    'how do I pay?',
    'what payment methods do you accept',
    'can I pay by credit card',
    '如何取消扫描',
    // and the shapes beside them
    'how do i pay',
    'what payment methods do you accept?',
    'can I pay by invoice?',
    'can I pay with bitcoin?',
    'how do I pay for a full scan',
    '怎么付款',
    '如何取消正在运行的扫描',
    'スキャンをキャンセルするには',
    '스캔을 취소하려면',
    'how do I cancel a running scan',
    'what is your refund policy?',
    'what is your cancellation policy',
    'do you offer refunds?',
    'do you charge VAT',
    'how much does it cost',
    'how much do I pay for a full scan',
    'what do you charge for a quick scan',
    'does the scan finish offline',
    'does the cli finish quickly',
    'how does payment work for a scan?',
    'which payment processor do you use',
    'is there a free scan?',
  ];
  for (const m of stay) it(`question: ${JSON.stringify(m)}`, () => assert.equal(intentOf(m), 'question'));
});

// -------------------------------------------------- the templates, structurally
const EXAMPLES = {
  policyPage: ['what is your refund policy?', 'where can i find the billing terms', 'the refund policy', 'what is your refund policy if a scan fails'],
  policyDate: ['when does the refund policy take effect', 'what date does the cancellation policy take effect', 'when did the refund policy change'],
  offers: ['do you offer refunds?', 'is there a student discount', 'is there a refund policy'],
  refundProcess: ['how are refunds processed?', 'how long do refunds take to show up'],
  refundable: ['what is not refundable', 'is a clean scan with zero findings refundable', 'do you refund false positives'],
  terms: ['consequences of a chargeback', 'continuous cancellation terms', 'prorated refunds for partial months?'],
  billingContact: ['who do I email about billing', 'contact email for refunds'],
  tax: ['do you charge VAT', 'is VAT included in the price'],
  paymentMethods: ['what payment methods do you accept', 'payment options', 'do you accept paypal'],
  paymentWorks: ['how does payment work for a scan?', 'how does billing work'],
  priceAsk: ['how much do I pay for a full scan', 'what do you charge for a quick scan', 'cost of the forensic scan in dollars'],
  freeOffer: ['is there a free scan?', 'is there a free trial'],
  processor: ['which payment processor do you use'],
  paymentFails: ['what happens if the monthly payment fails'],
  aboutCode: ['what does the billing module check', 'how does the upgrade checker module work', 'does gatetest detect stripe charge bugs', 'does gatetest check stripe webhooks'],
  // Added with the default-deny gate (fix/support-money-escapes round 2): the price, free-tool and code-topic questions it lets through.
  priceBare: ['pricing?', 'what are your fees', 'show me all your prices', 'price list'],
  priceHowMuch: ['how much does it cost?', 'how much is a quick scan?', 'how much for the website report', 'how much is the continuous plan per month', 'how much does nuclear cost now?'],
  priceWhatCost: ['what does a full scan cost', 'what does the hosted mcp cost?'],
  priceOf: ['forensic scan price', 'wordpress report cost', 'monthly plan price', 'quick scan vs full scan price'],
  priceCheapest: ['what is the cheapest plan?'],
  priceDiff: ['difference in price between full and scan + fix?'],
  freeTool: ['is the mcp server free', 'is the cli open source?', 'is the local mcp server free'],
  licence: ['what license is the cli under'],
  amountTier: ['what does the $29 scan do', 'what is included in the $99 plan'],
  aboutCodeIs: ['what is the billing module'],
  // Round 4 of PR 7291 (commerce.js): the commerce is template-only. These are the questions ABOUT a thing sold that are answered.
  tierWhat: ['what does the full scan include', 'what is the continuous plan', 'what do I get with scan + fix', 'how many modules does the full scan run', 'what does scan and fix add over the full scan', 'how many repos does continuous cover'],
  tierModules: ['which modules does the quick scan contain', 'does the website scan contain every finding', 'does the full scan run all 122 modules'],
  tierDifference: ['what is the difference between quick and full', 'compare quick vs full', 'forensic vs scan+fix difference'],
  plansList: ['what plans do you have', 'plans', 'do you have any plans'],
  buyNow: ['can I buy a scan right now', 'is checkout open', 'are sales paused'],
  refundTier: ['do you refund the full scan', 'is the forensic scan refundable'],
};

describe('a template cannot be widened by what a customer adds to it', () => {
  it('every template has an example, and every example matches its own template and is answered', () => {
    assert.deepEqual(Object.keys(EXAMPLES).sort(), Object.keys(ANSWER_TEMPLATES).sort());
    for (const [name, list] of Object.entries(EXAMPLES)) {
      assert.ok(list.length > 0, name);
      for (const q of list) {
        assert.ok(ANSWER_TEMPLATES[name].test(q.trim()), `${name}: ${q}`);
        assert.ok(answerTemplate(q), q);
        assert.equal(intentOf(q), 'question', q);
      }
    }
  });

  it('adding money, an amount or a second clause to any example sends it to a person', () => {
    for (const q of Object.values(EXAMPLES).flat()) {
      const bare = q.replace(/[?.!\s]+$/, '');
      for (const v of [`${bare} and refund me`, `${bare}, I was charged $29`, `${bare} and I paid`, `${bare}. charge failed`, `${bare} + refund`, `$29 ${bare}`, `${bare} for my card payment`]) {
        assert.ok(['money_action', 'unsupported_language'].includes(intentOf(v)), v);
        assert.equal(answerTemplate(v), null, v);
      }
    }
  });
});

describe('the spellings used to hide a signal', () => {
  it('a Latin word with a look-alike letter reads as the Latin word; a word wholly in another script is left alone', () => {
    assert.equal(foldMixedScript('pаy'), 'pay');
    assert.equal(foldMixedScript('привет pay'), 'привет pay'); // control: Russian stays Russian
    assert.equal(intentOf('верните деньги'), 'unsupported_language');
  });

  it('three or more single letters with one separator are one word; ordinary text is untouched', () => {
    assert.equal(despace('r e f u n d'), 'refund');
    assert.equal(despace('r.e.f.u.n.d'), 'refund');
    assert.equal(despace('use a b c'), 'use abc'); // the run is read; the words around it are not
    assert.equal(despace('I want to pay now'), 'I want to pay now');
    assert.equal(despace('Option A or B'), 'Option A or B');
  });

  it('digits read as letters only inside a word that has letters', () => {
    assert.equal(leetFold('ref0nd'), 'refond');
    assert.equal(leetFold('$29 and 1.2.3'), '$29 and 1.2.3');
    // it is applied to the SIGNAL only, never to the template: a version stays a version
    assert.equal(intentOf('how do I upgrade the cli to v1.2.0'), 'question');
  });
});

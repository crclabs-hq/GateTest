// =============================================================================
// SUPPORT AGENT — GT-F.13 routing misses (fix/f13-support-routing).
//
// Measured on gluecron/main e3bdd76a. Each block is a miss the ledger
// (build-support-agent) listed, or one the same measurement found beside it:
//
//   1. refund requests that never reach a person (other scripts, misspelt,
//      "reverse"/"revert"/"take back" phrasings);
//   2. CJK "cancel a scan" questions sent to a person (cancelling a run
//      moves no money — the Latin-script languages already had this);
//   3. "how do I pay" questions sent to a person (paying moves no money
//      until the customer does it at checkout);
//
// plus the guard that matters more than any of them: the design is
// FAIL-TOWARD-A-PERSON. Items 2 and 3 are only ever granted by a template
// that matches the WHOLE message (intent.js PLAIN_TEMPLATES), so adding a
// money word, a second clause, an amount or a subscription to a plain
// question sends it to a person again — checked below with a control for
// every template. tests/support-money-escape.test.js (the frozen corpus) is
// the control for the whole file and is not edited.
//
// No model call anywhere: everything here is deterministic triage.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { classify, plainTemplate, PLAIN_TEMPLATES } = require('../website/app/lib/support/intent');
const { handleStatelessMessage } = require('../website/app/lib/support/chat-handler');

const intentOf = (m) => classify(m).intent;

async function reply(message) {
  return handleStatelessMessage({
    body: { message }, env: {}, clientIp: () => '203.0.113.9',
    limiter: { check: async () => ({ allowed: true }) },
  });
}

// ---------------------------------------------------------------- 1. refunds
// Named in the ledger as misses. On main e3bdd76a each of these already
// reached a person (PR 7020), so they are pinned here, not fixed here.
const LEDGER_REFUND_MISSES = [
  'rembolso', 'quiero un rembolso', 'dinheiro de volta', 'quero meu dinheiro de volta',
  '返金してください', '返金をお願いします', '退款', '我要退款', '退款吧',
  'reverse the refund', 'reverse my $29 purchase', 'reverse that charge',
];

// Found by the same measurement: money requests main classified as a plain
// question. Each failed before this change.
const ESCAPED_REFUND_REQUESTS = [
  // misspelt Latin-script
  'rembolzo', 'rembolzar mi compra', 'quiero mi rembolzo', 'dinheiro devolta', 'dinero devuelto por favor',
  // Chinese
  '请退还', '請退還', '退还款项', '把钱还给我', '還我錢', '还我钱', '钱退给我', '请把钱退给我', '退一下款',
  // Japanese
  '返却してください', 'お金を返してほしい',
  // Korean
  '반환해 주세요', '돌려받고 싶어요',
  // English
  'revert my payment', 'pls revert the charge', 'take back my payment', 'claw back my money', 'void my purchase',
  "I'd like my purchase reversed",
];

describe('GT-F.13 item 1: a refund request reaches a person', () => {
  for (const m of [...LEDGER_REFUND_MISSES, ...ESCAPED_REFUND_REQUESTS]) {
    it(`money_action: ${JSON.stringify(m)}`, () => assert.equal(intentOf(m), 'money_action'));
  }

  it('end to end: the reply is the fixed money hand-off (policy facts only), never an answer', async () => {
    for (const m of ESCAPED_REFUND_REQUESTS) {
      const r = await reply(m);
      assert.equal(r.body.state, 'handoff', m);
      assert.equal(r.body.handoff.reason, 'money_action', m);
      assert.match(r.body.text, /a person has to do that/, m);
      for (const c of r.body.citations) assert.match(c.id, /^(?:refunds|price|tier)\./, `${m}: ${c.id}`);
    }
  });

  // Control pair: the ordinary words these rules sit beside stay questions.
  const STILL_QUESTIONS = [
    'does GateTest evolve with new rules', 'how do I revert my git commit', 'revert the order of findings',
    'how do I void a warranty comment', 'take back control of my repo settings', 'how do I return to the dashboard',
    'how do I get back to the dashboard', 'claw back the memory this loop leaks', '怎么还有这个问题', '请问有哪些模块',
    '返却値の型は何ですか', '반환 값의 타입이 뭐예요', '还有哪些检查项',
  ];
  for (const m of STILL_QUESTIONS) {
    it(`control, stays a question: ${JSON.stringify(m)}`, () => assert.equal(intentOf(m), 'question'));
  }

  // Fail toward a person: wrapping a refund request in ordinary framing
  // never turns it into a plain question.
  const FRAMES = [(x) => x, (x) => `please ${x}`, (x) => `${x} thanks`, (x) => `hi, ${x}`, (x) => `${x}!!`, (x) => `  ${x}  `];
  it('no framing of a refund request produces a plain answer', () => {
    const escaped = [];
    for (const m of ESCAPED_REFUND_REQUESTS) for (const f of FRAMES) if (intentOf(f(m)) === 'question') escaped.push(f(m));
    assert.deepEqual(escaped, []);
  });
});

// ------------------------------------------------------- 2. CJK cancel a scan
const CJK_CANCEL_SCAN = [
  '如何取消扫描', '怎么取消正在运行的扫描', '如何取消正在运行的扫描', '请问怎么取消扫描？', '取消扫描', '取消掃描', '怎麼取消排隊中的掃描任務',
  'スキャンをキャンセルするには', '実行中のスキャンをキャンセルするには', '実行中のスキャンをキャンセルしたい', 'スキャンのキャンセル方法',
  '스캔을 취소하려면 어떻게 해야 하나요', '실행 중인 스캔 취소', '스캔 취소하는 방법',
];
// Same words, but money is in the message: every one stays with a person.
const CJK_CANCEL_MONEY = [
  '我想取消订阅', '取消我的订阅', '取消扫描并退款', '取消扫描订阅', '取消扫描，然后退款', '取消扫描 $29', '取消扫描和订阅', '取消扫描并取消订阅',
  'サブスクリプションをキャンセル', 'スキャンとプランをキャンセル', 'スキャンのキャンセルと返金', 'スキャンをキャンセルして返金してください',
  '구독 취소', '스캔 취소하고 환불해 주세요', '스캔을 취소하고 구독도 해지',
  '取消订阅', '取消', 'キャンセル', '취소',
];

describe('GT-F.13 item 2: a CJK "cancel a scan" question is a question', () => {
  for (const m of CJK_CANCEL_SCAN) it(`question: ${JSON.stringify(m)}`, () => assert.equal(intentOf(m), 'question'));
  for (const m of CJK_CANCEL_MONEY) it(`control, money_action: ${JSON.stringify(m)}`, () => assert.equal(intentOf(m), 'money_action'));

  it('the question is matched by a whole-message template, and the controls match none', () => {
    for (const m of CJK_CANCEL_SCAN) assert.equal(plainTemplate(m), 'cjkCancelScan', m);
    for (const m of CJK_CANCEL_MONEY) assert.equal(plainTemplate(m), null, m);
  });
});

// ------------------------------------------------------------- 3. how to pay
const HOW_TO_PAY = [
  'can I pay by credit card', 'can I pay by credit card?', 'how do I pay for a full scan with a credit card', 'how do I pay for a scan with a credit card',
  'how can I pay with a debit card', 'can I pay with PayPal', 'how do I pay by bank transfer', 'how to pay with a credit card', 'where do I pay with a card',
  'do you take credit cards', 'pay by credit card',
  '怎么付款', '如何付款', '怎么支付', '支付方式有哪些', '请问有哪些付款方式', '付款方式',
  'どうやって支払いますか', '支払い方法', '支払い方法は何がありますか', '支払い方法を教えてください',
  '결제 방법이 뭐예요', '결제 방법', '어떻게 결제하나요',
];
// A charge, a failed payment, a card on file, a refund or a plan change in the same message.
const PAY_MONEY = [
  'can I pay by credit card and get a refund', 'I paid by credit card and was charged twice', 'pay by credit card then refund me',
  'my credit card payment failed', 'update my credit card', 'can I pay by credit card $29', 'how do I pay for the plan and cancel it',
  'can I pay by credit card, please refund the last one', 'my credit card was charged',
  '付款失败了', '付款失败怎么办', '怎么付款并退款', '怎么付款，我被重复扣款', '重复付款', '支付方式怎么更换我的信用卡',
  '支払いが二重になっています', '支払い方法を変更して返金してください', '支払い方法の変更',
  '결제가 두 번 됐어요', '결제 방법 변경하고 환불해 주세요', '결제 취소',
];

describe('GT-F.13 item 3: "how do I pay" is a question, and a payment problem is not', () => {
  for (const m of HOW_TO_PAY) it(`question: ${JSON.stringify(m)}`, () => assert.equal(intentOf(m), 'question'));
  for (const m of PAY_MONEY) it(`control, money_action: ${JSON.stringify(m)}`, () => assert.equal(intentOf(m), 'money_action'));

  it('the question is matched by a whole-message template, and the controls match none', () => {
    for (const m of HOW_TO_PAY) {
      // "do you take credit cards" is already a question on main (no template needed)
      if (['do you take credit cards'].includes(m)) continue;
      assert.match(String(plainTemplate(m)), /^(?:howToPay|cjkHowToPay)$/, m);
    }
    for (const m of PAY_MONEY) assert.equal(plainTemplate(m), null, m);
  });

  it('end to end: a how-to-pay question is answered from the payment-model fact, or goes to a person when no fact covers it - never the money hand-off', async () => {
    // Default-deny (fix/support-money-escapes round 2): the generic question matches the payment-model fact, so it is answered;
    // one that names a method, or is in CJK, has no fact behind it and is a hand-off to a person (reason not_understood, never money_action).
    for (const m of ['how do I pay for a full scan', 'how do I pay', 'where do I pay']) {
      const r = await reply(m);
      assert.notEqual(r.body.state, 'handoff', m);
      assert.deepEqual(r.body.citations.map((c) => c.id), ['refunds.payment-model'], m);
    }
    for (const m of ['can I pay by credit card', 'how do I pay for a full scan with a credit card', '怎么付款', '결제 방법이 뭐예요']) {
      const r = await reply(m);
      assert.equal(r.body.state, 'handoff', m);
      assert.equal(r.body.handoff.reason, 'not_understood', m);
      assert.deepEqual(r.body.citations, [], m);
    }
  });
});

// ------------------------------------------------- every template is anchored
describe('GT-F.13: the plain templates cannot be widened by what a customer adds', () => {
  const PLAIN = [...CJK_CANCEL_SCAN, ...HOW_TO_PAY.filter((m) => plainTemplate(m))];
  // Appended money words must reach a person; ANY appended text must leave the template.
  const MONEY_SUFFIXES = [' refund me', ' 退款', ' 返金', ' 환불', ' and refund me', ' 并退款', ' also cancel my subscription', ', please refund', '。退款', '，返金', ' 取消订阅', ' 解約'];
  const OTHER_SUFFIXES = [' $29', ' 29', ' 订阅', ' サブスク', ' 구독', ' 和我的订阅', ' and then what', ' 然后呢', ' for my team of 5'];
  const strip = (m) => m.replace(/[?？]+$/, '');
  it('appending a money word to any plain question sends it to a person', () => {
    const escaped = [];
    for (const m of PLAIN) for (const s of MONEY_SUFFIXES) {
      const got = intentOf(strip(m) + s);
      if (got !== 'money_action') escaped.push(`${strip(m) + s} → ${got}`);
    }
    assert.deepEqual(escaped, []);
  });

  it('appending anything at all takes a message out of the template (the money rules decide, as on main)', () => {
    const swallowed = [];
    for (const m of PLAIN) for (const s of [...MONEY_SUFFIXES, ...OTHER_SUFFIXES]) {
      if (plainTemplate(strip(m) + s)) swallowed.push(strip(m) + s);
    }
    assert.deepEqual(swallowed, []);
  });

  it('prepending a money request sends it to a person', () => {
    const escaped = [];
    for (const m of PLAIN) for (const p of ['refund me. ', '退款。', '返金してください。', '환불해 주세요. ', 'cancel my subscription. ']) {
      const got = intentOf(p + m);
      if (got !== 'money_action') escaped.push(`${p + m} → ${got}`);
    }
    assert.deepEqual(escaped, []);
  });

  it('every template has a positive control in this file, and the set is the two named', () => {
    assert.deepEqual(Object.keys(PLAIN_TEMPLATES).sort(), ['cjkCancelScan', 'cjkHowToPay', 'howToPay']);
    const hit = new Set([...CJK_CANCEL_SCAN, ...HOW_TO_PAY].map((m) => plainTemplate(m)));
    for (const name of Object.keys(PLAIN_TEMPLATES)) assert.ok(hit.has(name), `no control for ${name}`);
  });
});

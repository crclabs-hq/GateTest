// =============================================================================
// SUPPORT AGENT — money requests in other languages go to a person
// (fix/support-money-i18n). Written red first.
//
// Measured on gluecron/main a147a1b7 (after PR 7015): each message in
// MUST_ROUTE that is marked "main: question" reached the facts-only reply
// instead of a person. Two causes:
//   - CJK and Hangul text has no spaces, so a \b-bounded word list never
//     matches (返金してください, 退款, 환불);
//   - the other-language list was exact spellings only ("rembolso" is one
//     letter from "reembolso"), and phrases without a refund word ("quero
//     meu dinheiro de volta") were not covered.
// The fix (intent.js FOREIGN_MONEY_*): text is folded (NFKC width, accents
// removed, lower case); CJK/Hangul stems match as substrings; Latin-script
// money stems of 5+ letters also match within one edit; a non-English
// message that is ambiguous about money goes to a person (fail-safe).
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { classify, foreignMoney, foreignStemOf } = require('../website/app/lib/support/intent');
const { handleStatelessMessage } = require('../website/app/lib/support/chat-handler');

async function statelessReply(message) {
  const r = await handleStatelessMessage({
    body: { message }, env: {}, clientIp: () => '203.0.113.9',
    limiter: { check: async () => ({ allowed: true }) },
  });
  assert.equal(r.status, 200);
  return r.body;
}

// Each must reach a person. "main: question" = measured escaping on main.
const MUST_ROUTE = [
  // The safety gap, measured on main
  'rembolso', // main: question
  'rembolso por favor', // main: question
  'quero meu dinheiro de volta', // main: question
  'devolução do dinheiro', // main: question
  '返金してください', // main: question
  '退款', // main: question
  // Spanish
  'devuélveme el dinero', // main: question
  'quiero mi dinero', // main: question
  'cancelar mi suscripción',
  'cargo no reconocido', // main: question
  // Portuguese
  'reembolso',
  'estorno',
  'cancelar assinatura',
  'cobrança indevida', // main: question
  // French
  'rembourser',
  'remboursez-moi',
  "annuler l'abonnement",
  // German
  'Geld zurück',
  'Rückerstattung',
  'Abo kündigen',
  // Italian
  'rimborso',
  "annullare l'abbonamento", // main: question
  // Dutch
  'terugbetaling',
  'geld terug',
  'abonnement opzeggen',
  // Japanese
  '返金', // main: question
  '払い戻し', // main: question
  '解約', // main: question
  'キャンセル', // main: question
  // Chinese
  '退钱', // main: question
  '取消订阅', // main: question
  '退订', // main: question
  // Korean
  '환불', // main: question
  '구독 취소', // main: question
];

// Width, accents and case are folded before matching.
const FOLDED = [
  'ｷｬﾝｾﾙ', // half-width katakana
  '退款！', // full-width punctuation
  'ＲＥＭＢＯＬＳＯ', // full-width Latin
  'REEMBOLSO POR FAVOR',
  'devolucao do dinheiro', // no accents
  'Ruckerstattung', // no umlaut
  '退錢', // traditional Chinese
  '取消訂閱',
  '我想要退款，谢谢',
  'お金を返してください',
  '환불해 주세요',
];

// One edit within a Latin-script money stem of 5+ letters.
const MISSPELT = [
  'rembolso', 'reembolzo', 'rembourcement', 'rimborzo', 'ruckerstatung',
  'terugbetalng', 'kundigung', 'devolucion del dinero', 'anullare', 'estorrno',
];

// Fail-safe: ambiguous non-English money wording goes to a person.
const AMBIGUOUS = [
  'mi dinero', 'meu dinheiro', 'mon argent', 'mein Geld', 'i miei soldi', 'mijn geld',
  'me cobraron dos veces', 'cobrado duas vezes', 'doppelt abgebucht', 'prélèvement inconnu',
  'addebito sconosciuto', '我的钱', '重复扣款', '二重請求', '돈 돌려줘', '결제 취소',
];

// Price QUESTIONS, not money actions: a price fact or the can't-answer line.
const PRICE_QUESTIONS = [
  '¿cuánto cuesta?', 'comment ça marche', 'wie viel kostet', '価格はいくらですか', '多少钱',
  'quanto custa?', 'combien ça coûte', 'quanto costa', 'wat kost het', '가격이 얼마예요?',
];

// English words near a foreign stem: the fuzzy match must not reach them.
const ENGLISH_NOT_MONEY = [
  'what is the annual price?', 'is there a storm of findings', 'how do I restore a scan',
  'does it support devops', 'how do I cancel a running scan?', 'what does the report contain',
  // English words the widened rules reached in the measurement, and "resilient",
  // which main's "résilier" rule sent to a person
  'is gatetest resilient?', 'how is resilience measured', 'are permissions devolved to the org',
];

describe('money requests in other languages reach a person', () => {
  for (const m of MUST_ROUTE) {
    it(`money_action: ${JSON.stringify(m)}`, async () => {
      assert.equal(classify(m).intent, 'money_action');
      assert.equal((await statelessReply(m)).handoff.reason, 'money_action');
    });
  }
});

describe('width, accents and case are folded before matching', () => {
  for (const m of FOLDED) it(`money_action: ${JSON.stringify(m)}`, () => assert.equal(classify(m).intent, 'money_action'));
});

describe('a Latin-script money stem misspelt by one edit still reaches a person', () => {
  for (const m of MISSPELT) it(`money_action: ${JSON.stringify(m)}`, () => assert.equal(classify(m).intent, 'money_action'));
});

describe('fail-safe: ambiguous non-English money wording reaches a person', () => {
  for (const m of AMBIGUOUS) it(`money_action: ${JSON.stringify(m)}`, () => assert.equal(classify(m).intent, 'money_action'));
});

describe('a non-English price question is not a money action', () => {
  for (const m of PRICE_QUESTIONS) {
    it(`question: ${JSON.stringify(m)}`, async () => {
      assert.equal(classify(m).intent, 'question');
      const body = await statelessReply(m);
      assert.notEqual(body.handoff && body.handoff.reason, 'money_action');
      for (const c of body.citations) assert.match(c.id, /^(?:price\.|runtime\.sales$)/, `cited ${c.id}`);
    });
  }
});

describe('the fuzzy match stays on money stems', () => {
  for (const m of ENGLISH_NOT_MONEY) it(`question: ${JSON.stringify(m)}`, () => assert.equal(classify(m).intent, 'question'));

  it('only stems of 5+ letters are matched fuzzily, and a word under 5 letters never is', () => {
    assert.equal(foreignStemOf('rembolso'), 'reembols');
    assert.equal(foreignStemOf('rimborzo'), 'rimbors');
    assert.equal(foreignStemOf('remb'), null, 'under 5 letters');
    assert.equal(foreignStemOf('storm'), null);
    assert.equal(foreignStemOf('annual'), null);
    assert.equal(foreignMoney('the annual plan'), false);
  });
});

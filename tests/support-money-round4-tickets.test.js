// =============================================================================
// SUPPORT AGENT - round 4 of the review of PR 7291 (fix/support-money-escapes),
// the ticket half (the commerce half is tests/support-money-round4.test.js).
//
//   3. The reserve gap: personal-matter, complaint-shape, unread-symbols,
//      commerce-not-template and one-word money messages filed under the
//      not_understood sub-cap, so a flood of unread messages dropped them to
//      "e-mail us". They now file under the MONEY reserve (budget.js
//      MONEY_ELIGIBLE_DETAILS, ticketCapReason).
//   4. Consistency: a one- or two-word message in an unsupported script files a
//      ticket like "paise" does; a greeting in its own script does not (the
//      greeting check is script-aware, chat-handler.js ACK_WORDS).
// =============================================================================

const { describe, it, beforeEach, afterEach } = require('node:test');
const ledger = require('./helpers/schema-ledger');

// The tables are created by the migration runner (ADR-003): the store only asks the ledger.
beforeEach(() => ledger.at(1));
afterEach(() => ledger.reset());
const assert = require('node:assert/strict');

const { handleChat, filesTicket, saysNothing, AGENT_ENABLED_ENV } = require('../website/app/lib/support/chat-handler');
const budget = require('../website/app/lib/support/budget');
const { SUPPORT_EMAIL } = require('../website/app/lib/site-url');
const { supportSql } = require('./helpers/support-sql');
const { scriptedFetch } = require('./helpers/support-deps');
const { RateLimiter, PRESETS } = require('../lib/rate-limit');

const NOW = new Date('2026-10-27T09:00:00Z');
const SECRET = 'test-session-secret-not-real'; // gluecron:allow-secret

function mail() {
  const sent = [];
  const deliver = async (m) => { sent.push(m); return { ok: true, id: `m${sent.length}` }; };
  deliver.sent = sent;
  return deliver;
}
const onEnv = (extra = {}) => ({ SESSION_SECRET: SECRET, GATETEST_SALES_PAUSED: '0', [AGENT_ENABLED_ENV]: '1', ...extra });
const limiter = () => new RateLimiter({ ...PRESETS.chat, now: () => NOW.getTime() });

/** One agent-mode turn from one client with a contact address; the reply body. */
async function agentTurn(sql, deliver, message, i) {
  const r = await handleChat({
    body: { message, contactEmail: `c${i}@example.com` }, session: null, clientIp: () => `198.51.100.${i % 250}.${Math.floor(i / 250)}`,
    env: onEnv(), getSql: () => sql, deliver, statelessLimiter: limiter(), fetch: scriptedFetch([]), now: new Date(NOW.getTime() + i * 1000),
  });
  return r.body;
}

// -------------------------------------------------------------------------- 5
describe('5. the money reserve: these files tickets after a not_understood flood', () => {
  const FLOOD = 100;
  /** A letters-only suffix that makes a message unique without a digit (a plain suffix keeps each message unique). */
  const letters = (n) => (n === 0 ? 'a' : (() => { let out = ''; for (let k = n; k > 0; k = Math.floor(k / 26)) out = String.fromCharCode(97 + (k % 26)) + out; return out; })());

  const MONEY_CASES = [
    ['personal-matter', 'about my plan'],
    ['complaint-shape', 'the report did not load for me and I never got it'],
    // 'does the cli work on node 18 with 4 workers' was here until round 6 of PR 7291: a bare number is not an amount, so it is a plain
    // not_understood question and files under that sub-cap (tests/support-money-round6.test.js, block 4). A currency amount still files as money:
    ['unread-symbols', 'I was charged 29 NZD for the cli'],
    ['commerce-not-template', 'help with the full scan'],
    ['commerce-not-template', 'I\'m on continuous'],
    ['money-question', 'what does the refund page say about my scan'],
    ['one-word money', 'paise'],
    ['one-word money', 'cashback'],
    ['one-word money', '£'],
  ];

  it('the detail of each case is the one the reserve lists (the table below is what files as money)', () => {
    for (const d of ['personal-matter', 'complaint-shape', 'unread-symbols', 'commerce-not-template', 'money-question', 'money-facts-only']) assert.ok(budget.MONEY_ELIGIBLE_DETAILS.includes(d), d);
    for (const d of ['no-confident-match', 'unread-words']) assert.ok(!budget.MONEY_ELIGIBLE_DETAILS.includes(d), d);
    assert.equal(budget.ticketCapReason({ reason: 'not_understood', detail: 'commerce-not-template' }), 'money_action');
    assert.equal(budget.ticketCapReason({ reason: 'not_understood', detail: 'no-confident-match' }), 'not_understood');
    assert.equal(budget.ticketCapReason({ reason: 'not_understood', detail: 'no-confident-match' }, { short: true }), 'money_action');
    assert.equal(budget.ticketCapReason({ reason: 'requested' }), 'requested');
    assert.equal(budget.ticketCapReason(null), null);
    assert.equal(budget.supportTicketCaps({}, budget.ticketCapReason({ reason: 'not_understood', detail: 'personal-matter' })).sub, null, 'no sub-cap: the money reserve');
  });

  it(`after a ${FLOOD}-message not_understood flood, every one of them still files`, async () => {
    const sql = supportSql(); const deliver = mail();
    let i = 0;
    for (let n = 0; n < FLOOD; n += 1) await agentTurn(sql, deliver, `Do you integrate with Bitbucket pipelines? zz${letters(n)}`, i++);
    const flooded = deliver.sent.length;
    assert.ok(flooded > 0 && flooded <= budget.TICKET_SUB_CAPS.not_understood.global, `${flooded} filed by the flood`);
    // The flood's own sub-cap is spent: one more of the same is refused (the control that the flood really exhausted its cap).
    const more = await agentTurn(sql, deliver, `Do you integrate with Bitbucket pipelines? zzmore`, i++);
    assert.equal(more.handoff.ticket, 'none');
    assert.equal(deliver.sent.length, flooded);

    const failed = [];
    for (const [label, m] of MONEY_CASES) {
      const before = deliver.sent.length;
      const body = await agentTurn(sql, deliver, m, i++);
      if (!(body.state === 'handoff' && body.handoff.ticket === 'filed' && deliver.sent.length === before + 1)) failed.push(`${label}: ${JSON.stringify(m)} -> ${body.handoff && body.handoff.ticket}`);
    }
    assert.deepEqual(failed, []);
  });

  it('CONTROL (red on 257d9993): those same messages are tickets before any flood, and "hi" / "thanks" are not', async () => {
    for (const [label, m] of MONEY_CASES) {
      const sql = supportSql(); const deliver = mail();
      const body = await agentTurn(sql, deliver, m, 1);
      assert.equal(body.handoff.ticket, 'filed', `${label}: ${m}`);
    }
    for (const m of ['hi', 'thanks', 'Hello!', 'thank you']) {
      const sql = supportSql(); const deliver = mail();
      const body = await agentTurn(sql, deliver, m, 1);
      assert.equal(body.handoff.ticket, 'none', m);
      assert.equal(deliver.sent.length, 0, m);
      assert.ok(body.text.includes(`e-mail ${SUPPORT_EMAIL}`), m);
    }
  });
});

// -------------------------------------------------------------------------- 6
describe('6. a short message in an unsupported script files a ticket, a greeting in its script does not', () => {
  it('filesTicket: the same rule for unsupported_language and not_understood, in every script', () => {
    for (const reason of ['unsupported_language', 'not_understood']) {
      const h = { reason };
      for (const m of ['Привет', 'Спасибо', 'ПРИВЕТ!', 'مرحبا', 'שלום', 'नमस्ते', 'สวัสดี', 'γεια σας', '你好', 'こんにちは', '안녕하세요', 'merci', 'Danke.', 'hi', 'thanks', '?', '...']) {
        assert.equal(filesTicket(h, m), false, `${reason}: ${JSON.stringify(m)}`);
      }
      for (const m of ['верните деньги', 'возврат', 'استرداد', 'החזר', 'वापसी', 'คืนเงิน', 'paise', 'cashback', '退款', '환불', '£', 'Привет, верните деньги']) {
        assert.equal(filesTicket(h, m), true, `${reason}: ${JSON.stringify(m)}`);
      }
    }
  });

  it('saysNothing is script-aware: case, width and accents do not hide a greeting; a greeting with anything added is not one', () => {
    for (const m of ['ПРИВЕТ', 'привет!!!', 'Здравствуйте.', 'Ｈｅｌｌｏ', 'Hola', '  thanks  ']) assert.equal(saysNothing(m), true, m);
    for (const m of ['привет верните деньги', 'hi I want a refund', 'thanks, one more thing', 'hello 💰']) assert.equal(saysNothing(m), false, m);
  });

  it('through the chat: Привет is address-only, верните деньги is a filed ticket, ขอเงิน too', async () => {
    for (const [m, ticket] of [['Привет', 'none'], ['верните деньги', 'filed'], ['ขอเงิน', 'filed'], ['Спасибо', 'none']]) {
      const sql = supportSql(); const deliver = mail();
      const body = await agentTurn(sql, deliver, m, 1);
      assert.equal(body.handoff.reason, 'unsupported_language', m);
      assert.equal(body.handoff.ticket, ticket, m);
      assert.equal(deliver.sent.length, ticket === 'filed' ? 1 : 0, m);
    }
  });
});

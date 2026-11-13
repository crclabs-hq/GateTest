// =============================================================================
// SUPPORT AGENT - round 6 of the review of PR 7291 (fix/support-money-escapes), finding 4.
// Reserve drain: "node 18 with 4 workers" filed under the MONEY reserve because a bare number was read as an amount. Only a currency
// amount is a money signal.
// Each block failed on f73ccd01 (the head the round-5 review read) and passes now. No model call anywhere.
// =============================================================================

const { describe, it, beforeEach, afterEach } = require('node:test');
const ledger = require('./helpers/schema-ledger');

// The tables are created by the migration runner (ADR-003): the store only asks the ledger.
beforeEach(() => ledger.at(1));
afterEach(() => ledger.reset());
const assert = require('node:assert/strict');

const { classify } = require('../website/app/lib/support/intent');
const { answerQuestion } = require('../website/app/lib/support/engine');
const { isShortMessage } = require('../website/app/lib/support/chat-handler');
const budget = require('../website/app/lib/support/budget');
const { NOW, mail, capReason, onEnv, limiter, supportSql, scriptedFetch, handleChat } = require('./helpers/support-round6');

describe('4. only a currency amount is a money signal: a bare number does not drain the money reserve', () => {
  it('"node 18 with 4 workers" is not money-eligible: it is a not_understood hand-off, under that sub-cap', async () => {
    for (const m of ['node 18 with 4 workers', 'does the cli work on node 18 with 4 workers', 'run 3 workers with 2 retries', 'I have 7 repos and 3 branches each', 'error on line 42 of config.yml', 'node 18', 'port 8080']) {
      assert.equal(classify(m).intent, 'question', m);
      assert.equal(await capReason(m), 'not_understood', m);
      assert.equal(budget.supportTicketCaps({}, 'not_understood').sub.global, budget.TICKET_SUB_CAPS.not_understood.global);
    }
  });

  it('a currency amount is: a symbol or a code beside a number, a number with a currency word, a number-word amount', async () => {
    for (const m of ['29 NZD', '$29', '€10 gone', 'NZD 29', '29 dollars', 'twenty nine dollars', 'ninety nine bucks', '£', 'usd', 'I want my 99 back']) {
      assert.equal(await capReason(m), 'money_action', m);
    }
  });

  it('a pictograph that is not money is not money-eligible; a money emoji is', async () => {
    assert.equal(await capReason('does the cli run on my laptop \u{1F600}'), 'not_understood');
    assert.equal(await capReason('what is this \u{1F4B0}'), 'money_action');
  });

  it('the detail it files under is its own, not the money list\'s', async () => {
    const r = await answerQuestion({ message: 'node 18 with 4 workers', conversationId: 'c', ipKey: 'ip:x', account: null }, { env: {}, isModelEnabled: async () => false });
    assert.equal(r.handoff.reason, 'not_understood');
    assert.equal(r.handoff.detail, 'unread-shape');
    assert.ok(!budget.MONEY_ELIGIBLE_DETAILS.includes('unread-shape'));
    assert.ok(budget.MONEY_ELIGIBLE_DETAILS.includes('unread-symbols'), 'CONTROL: the money list still holds the money shapes');
  });

  it('a short message with a number is not "short and money-like" ("node 18" is two words)', () => {
    assert.equal(isShortMessage('paise'), true);
    assert.equal(isShortMessage('cashback'), true);
    assert.equal(isShortMessage('node 18'), false);
    assert.equal(isShortMessage('port 8080'), false);
    assert.equal(isShortMessage('a longer plain question with no number'), false);
  });

  it('after a flood of digit questions the money tickets are all still filed', async () => {
    const sql = supportSql(); const deliver = mail();
    const turn = async (message, i) => (await handleChat({
      body: { message, contactEmail: `f${i}@example.com` }, session: null, clientIp: () => `203.0.${Math.floor(i / 250)}.${i % 250}`,
      env: onEnv(), getSql: () => sql, deliver,
      statelessLimiter: limiter(), fetch: scriptedFetch([]), now: new Date(NOW.getTime() + i * 1000),
    })).body;
    let i = 0;
    for (let n = 0; n < 100; n += 1) await turn(`node 18 with ${n + 2} workers`, i++);
    const flood = deliver.sent.length;
    assert.ok(flood <= budget.TICKET_SUB_CAPS.not_understood.global, `${flood} filed by the flood`);
    const more = await turn('node 18 with 999 workers', i++);
    assert.equal(more.handoff.ticket, 'none', 'CONTROL: the flood spent its own sub-cap');
    for (const m of ['cancel my plan', '29 NZD', '$29', 'refund me', 'I want my 99 back']) {
      const before = deliver.sent.length;
      const b = await turn(m, i++);
      assert.equal(b.handoff.ticket, 'filed', `${m} after the flood`);
      assert.equal(deliver.sent.length, before + 1);
    }
  });
});

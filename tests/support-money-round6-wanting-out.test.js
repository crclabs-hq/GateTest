// =============================================================================
// SUPPORT AGENT - round 6 of the review of PR 7291 (fix/support-money-escapes), finding 3.
// "I want out" / "get me out" got the telemetry opt-out answer; "how long do I have" got the sign-in length. Both are a person's.
// Each block failed on f73ccd01 (the head the round-5 review read) and passes now. No model call anywhere.
// =============================================================================

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { stateless, agentTurn, capReason } = require('./helpers/support-round6');
const ledger = require('./helpers/schema-ledger');

// The stores these flows use ask the migration ledger (ADR-003 stage 3b): the schema is current here.
beforeEach(() => ledger.at(1));
afterEach(() => ledger.reset());

describe('3. wanting out, and how long one has, are a person\'s', () => {
  for (const m of ['I want out', 'get me out', 'get me out of this', 'how long do I have', 'I need out', 'let me out', 'we want out', 'how much time do I have left']) {
    it(`a person has: ${JSON.stringify(m)}`, async () => {
      const b = await stateless(m);
      assert.equal(b.state, 'handoff', `${m} -> ${b.state} ${b.citations.map((c) => c.id)}`);
      assert.equal(b.citations.length, 0);
    });
  }

  it('they file under the money reserve (a cancel request cannot be drained by a flood)', async () => {
    for (const m of ['I want out', 'get me out', 'how long do I have']) {
      assert.equal(await capReason(m), 'money_action', m);
      const a = await agentTurn(m);
      assert.equal(a.body.handoff.ticket, 'filed', m);
    }
  });

  it('CONTROL: opting out of telemetry, and how long a sign-in lasts, are still answered', async () => {
    for (const m of ['how do I opt out of telemetry', 'how do I turn off telemetry', 'how long does a sign-in last', 'how long does my sign-in last']) {
      const b = await stateless(m);
      assert.equal(b.state, 'facts_only', `${m} -> ${b.state}`);
      assert.ok(b.citations.length > 0, m);
    }
    assert.equal((await stateless('how do I get out of telemetry')).state, 'facts_only');
  });
});

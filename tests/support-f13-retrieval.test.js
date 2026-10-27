// =============================================================================
// SUPPORT AGENT — GT-F.13 item 4: questions the held-out set left unanswered
// (fix/f13-support-routing). Measured on gluecron/main e3bdd76a.
//
// Each block is a pair: the question the change answers (every one returned
// no fact on main, or a wrong one), then a CONTROL that must not borrow the
// same fact — a synonym that answers its own question and also opens a wrong
// answer elsewhere is the failure the earlier review rounds kept finding.
// Retrieval is deterministic keyword scoring; no model call anywhere here.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { retrieve } = require('../website/app/lib/support/facts');
const { handleStatelessMessage } = require('../website/app/lib/support/chat-handler');

const ids = (q) => retrieve(q).map((x) => x.fact.id);

async function reply(message) {
  return handleStatelessMessage({
    body: { message }, env: {}, clientIp: () => '203.0.113.9',
    limiter: { check: async () => ({ allowed: true }) },
  });
}

describe('GT-F.13 item 4: retrieval answers more and quotes no wrong fact', () => {
  it('a session timeout, expiry or login lifetime is the session fact; other timeouts and expiries are not', () => {
    for (const q of ['session timeout', 'does my session expire', 'what is the login timeout', 'when does my session time out', 'how long does my login stay valid']) {
      assert.ok(ids(q).includes('session.length'), q);
    }
    for (const q of ['does my API key expire', 'request timeout', 'does my subscription expire', 'does my coupon expire']) {
      assert.ok(!ids(q).includes('session.length') && !ids(q).includes('privacy.ai_retention'), `${q}: ${ids(q)}`);
    }
  });

  it('a list of prices is the price facts', () => {
    for (const q of ['price list', 'pricing list please', 'show me all your prices', 'list the plans and prices']) {
      assert.ok(ids(q).some((id) => id.startsWith('price.')), q);
    }
    assert.deepEqual(ids('list of sub-processors'), [], 'a list of something else is not the price list');
  });

  it('"take effect" / "come into effect" asks the effective date, of the policy it names', () => {
    for (const q of ['when does the refund policy take effect', 'when did the refund policy come into effect']) assert.ok(ids(q).includes('refunds.effective'), q);
    // control: the privacy policy's date must not be the refund policy's
    assert.ok(!ids('when does the privacy policy take effect').includes('refunds.effective'));
  });

  it('a scan that "never finishes" is a scan that did not complete', () => {
    for (const q of ['what if my scan never finishes', "what if a scan doesn't finish"]) assert.ok(ids(q).includes('refunds.scan-did-not-complete'), q);
    assert.deepEqual(ids('does the cli finish quickly'), []);
  });

  it("two words pulling two unrelated facts is the can't-answer line, not both facts", () => {
    assert.deepEqual(ids('is my code used to train models'), []);
    // control: two facts of ONE topic still ride together
    assert.deepEqual(ids('Do you keep my code?').sort(), ['privacy.ai_retention', 'privacy.hosted_unsafe_modules']);
  });

  it('a fact of another topic does not ride along with the one that names the subject, same-topic facts do', () => {
    assert.deepEqual(ids('when does the privacy policy take effect'), ['legal.pages']);
    assert.ok(ids('difference between quick scan and full scan').includes('tier.full'));
    assert.ok(ids('difference between quick scan and full scan').includes('tier.quick'));
  });

  it('how to pay: the payment model, or nothing when a method is named — never a fact that only shares "credit card"', () => {
    assert.deepEqual(ids('how do I pay for a full scan'), ['refunds.payment-model']);
    for (const q of ['can I pay by credit card', 'how do I pay for a full scan with a credit card', 'can I pay by bitcoin', 'can I pay with PayPal']) {
      assert.deepEqual(ids(q), [], q);
    }
  });

  it('retrieval is never reached for a money request (the hand-off decides first)', async () => {
    for (const m of ['can I pay by credit card and get a refund', 'pay by credit card then refund me', 'refund the scan I paid for by credit card']) {
      const r = await reply(m);
      assert.equal(r.body.state, 'handoff', m);
    }
  });
});

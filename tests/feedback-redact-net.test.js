/**
 * feedback-redact: the review of a668d44e. Main's card pass was missing from the safety net, a
 * bracket that only starts with `[redacted` counted as a marker, and the net's five-character
 * match had no pin. Every number here is a published test card or synthetic.
 */
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { redactFeedbackText: r, keepMainRedactions } = require('../website/app/lib/feedback-redact');

const CARD = ['4111', '1111', '1111', '1111'];
function gone(input, ...secrets) {
  const out = r(input) || '';
  for (const secret of secrets) assert.ok(!out.includes(secret), `kept ${secret} in: ${out}`);
}

describe('B1: a card number after a key goes whole, as main\'s card pass takes it', () => {
  for (const sep of [' ', '-', '.', '  ']) {
    const card = CARD.join(sep);
    for (const input of [`password: ${card}`, `pin ${card}`, `password is ${card}`, `--password ${card}`, `token=${card}`, `"secret": "${card}"`]) {
      it(`FIRES: ${JSON.stringify(input)}`, () => {
        gone(input, '4111', '1111');
        assert.ok(r(input).includes('[redacted-card]'), r(input));
      });
    }
  }
  for (const input of ['token 4111-1111-1111-1111 exp 12/28', 'password: 4111 1111 1111 1111 expires 12/28', 'card 4111111111111111 cvv 123 token=x']) {
    it(`FIRES with its expiry or CVV: ${input}`, () => gone(input, '1111', '12/28', 'cvv 123'));
  }
  it('CONTROL: a number that fails Luhn after a key is a value, not a card', () => {
    assert.strictEqual(r('order 1234 5678 9012 3456 shipped'), 'order 1234 5678 9012 3456 shipped');
  });
});

describe('B2: only the three markers the passes write are markers', () => {
  for (const [input, secret] of [
    ['password=[redactedHunter2Qx7]', 'Hunter2Qx7'], ['password=[redacted:Zq9xKp7mW2]', 'Zq9xKp7mW2'], ['password="[redacted-Zq9xKp7mW2]"', 'Zq9xKp7mW2'],
    ['token: [redacted-card-Zq9xKp7mW2]', 'Zq9xKp7mW2'], ['secret=[redacted_hunterhunter]', 'hunterhunter'], ["api_key='[redacted Zq9xKp7mW2]'", 'Zq9xKp7mW2'],
  ]) it(`FIRES: ${input}`, () => gone(input, secret));
  it('CONTROL: the real markers stay as they are', () => {
    for (const t of ['password=[redacted]', 'card: [redacted-card]', 'mail [redacted-email] please', 'token: "[redacted]".']) assert.strictEqual(r(t), t);
  });
});

describe('N3: the net replaces a word sharing five characters in a row with what main removed, not four', () => {
  const original = 'password=Zq9xKp2mT7';
  for (const word of ['xZq9xKy', 'Kp2mT', 'aaKp2mTbb', 'Zq9xKp2mT7', 'p2mT7']) {
    it(`replaces ${word} (five or more shared)`, () => assert.strictEqual(keepMainRedactions(original, `password: ${word}`), 'password: [redacted]'));
  }
  for (const word of ['xZq9xQ', 'Kp2mQ', 'aZq9a']) {
    it(`CONTROL: keeps ${word} (four shared)`, () => assert.strictEqual(keepMainRedactions(original, `password: ${word}`), `password: ${word}`));
  }
  it('replaces a whole run shorter than five that main removed', () => {
    assert.strictEqual(keepMainRedactions('token=Ab9-Qx7-Zz2', 'token: Ab9 Qx7'), 'token: [redacted] [redacted]');
  });
});

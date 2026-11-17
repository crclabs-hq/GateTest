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

// Review of ac426e75: each of these leaks a value main removes when the net is switched off (the
// finer passes take the vendor token and leave the user name), so the net is exercised through
// redactFeedbackText itself, not only on its own.
describe('the net, through the redactor: what only the net removes', () => {
  const GHP = 'gh' + 'p_' + 'abcdefghijklmnopqrstuvwx1234';
  const LIVE = 'sk' + '_live_' + 'abcdefgh12345';
  for (const [input, secret] of [
    ['https://Qx7Kp9vW2m:' + GHP + '@github.com/a', 'Qx7Kp9vW2m'], ['https://deploybot:' + GHP + '@github.com/a', 'deploybot'],
    ['see https://Qx7Kp9vW2m:' + LIVE + '@h/x', 'Qx7Kp9vW2m'], ['https://hunteruser:' + 'sk-' + 'abcdefghijklmnop1234@h', 'hunteruser'],
    ['redis://Qx7Kp9vW2mUser:process.env.' + LIVE + '@db:5432', 'Qx7Kp9vW2mUser'],
  ]) it(`FIRES: ${input.replace(/[A-Za-z0-9_]{20,}/g, '...')}`, () => gone(input, secret));
});

describe('pins: the net has no git-id exemption, and the value window is 256 characters', () => {
  const HEX = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b';
  for (const t of [`commit ${HEX} landed`, `${HEX}`, `the sha ${HEX.repeat(2).slice(0, 64)} was reverted`]) {
    it(`the net alone removes a git id: ${t.slice(0, 30)}`, () => assert.ok(!keepMainRedactions(t, t).includes('9f86d0818'), keepMainRedactions(t, t)));
  }
  const path = (k) => 'config.' + 'name.'.repeat(k) + 'name';
  it('a readable path that fits the window stays (251 characters)', () => {
    assert.strictEqual(path(48).length, 251);
    assert.strictEqual(r(`password = ${path(48)}`), `password = ${path(48)}`);
  });
  it('one past the window is read as a value and goes (261 characters)', () => {
    assert.strictEqual(r(`password = ${path(50)}`), 'password = [redacted]');
  });
});

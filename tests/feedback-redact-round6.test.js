/**
 * feedback-redact: the review of 4c7aa598. The safety net counted only ASCII letter-digit runs as
 * what main removed, so a value in another script, of symbols only, or made of words that are also
 * key names passed through; `privatekey` and `accesskey` were not key names to the finer passes;
 * URL userinfo after `-`, `.` or `+`, or longer than a cap main does not have, was kept. Each
 * finer-pass case is held twice: by the redactor and by its passes alone (`redactBeforeNet`), so
 * neither the net nor the passes can hide the other's gap. Every value here is synthetic.
 */
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { redactFeedbackText: r, redactBeforeNet, keepMainRedactions } = require('../website/app/lib/feedback-redact');
const main = require('./fixtures/feedback-redact/main-466c9255');

function gone(fn, input, ...secrets) {
  const out = fn(input) || '';
  for (const secret of secrets) assert.ok(!out.includes(secret), `kept ${secret} in: ${out}`);
}
const both = (input, ...secrets) => { gone(r, input, ...secrets); gone(redactBeforeNet, input, ...secrets); };

// Main's key words, read from main's own keyed pattern and expanded (`api[_-]?key` is three).
const MAIN_SOURCE = fs.readFileSync(path.join(__dirname, 'fixtures/feedback-redact/main-466c9255.js'), 'utf8');
const MAIN_KEYS = /const IDENTIFIER_KEYED_RE =\s*\/\\b\(([^)]+)\)/.exec(MAIN_SOURCE)[1].split('|')
  .flatMap((word) => (word.includes('[_-]?') ? ['', '_', '-'].map((sep) => word.replace('[_-]?', sep)) : [word]));

describe('B1: every key word main\'s keyed pattern names is a key to the finer passes', () => {
  it('the list is read from main (16 words, privatekey and accesskey among them)', () => {
    assert.strictEqual(MAIN_KEYS.length, 16);
    for (const word of ['privatekey', 'accesskey', 'private_key', 'api-key', 'authorization']) assert.ok(MAIN_KEYS.includes(word), word);
  });
  for (const input of ['privatekey: пароль密码секрет', 'accesskey=пароль密码', 'privatekey: AdminPassword', 'ACCESSKEY: "AdminPassword"', 'privatekey: !#$%^&*()+']) {
    const value = input.replace(/^\w+[:=]\s*"?/, '').replace(/"$/, '');
    it(`FIRES (the review's repro): ${input}`, () => both(input, value, value.slice(0, 5)));
  }
  for (const key of MAIN_KEYS) {
    for (const k of [key, key.toUpperCase()]) {
      for (const value of ['пароль密码секрет', 'AdminPassword', '!#$%^&*()+']) {
        it(`FIRES: ${k}: ${value}`, () => {
          assert.notStrictEqual(main.redactFeedbackText(`${k}: ${value}`), `${k}: ${value}`, 'main removes it');
          both(`${k}: ${value}`, value, value.slice(0, 5));
        });
      }
    }
  }
});

describe('B2: URL userinfo, as far as main reaches', () => {
  const PW = 'Qx7pw9Zt';
  for (const lead of ['-', '.', '+', 'x-', 'a.b+']) {
    it(`FIRES after ${JSON.stringify(lead)}: ${lead}https://deploybot:${PW}@host`, () => both(`${lead}https://deploybot:${PW}@host/x`, 'deploybot', PW));
  }
  it('FIRES: a 201-character password in another script', () => both(`https://user:${'密'.repeat(201)}@host`, '密'));
  it('FIRES: a 300-character password', () => both(`https://user:${'Qx7pw9'.repeat(50)}@host`, 'Qx7pw'));
  it('FIRES: a 200-character user name', () => both(`https://${'deploy'.repeat(34)}:${PW}@host`, 'deploy', PW));
  it('FIRES: a database URL past its 200-character window', () => both(`postgres://app:${'Qx7pw9'.repeat(40)}@db:5432/x`, 'Qx7pw'));
  it('CONTROL: a URL with no userinfo stays', () => assert.strictEqual(r('-https://example.com/a:b'), '-https://example.com/a:b'));
});

describe('the net counts what main removes whatever its characters', () => {
  for (const [original, out, secret] of [
    ['password=пароль密码секрет', 'password: пароль密码секрет', '密码'],
    ['password=!#$%^&*()+', 'password: !#$%^&*()+', '%^&*('],
    ['password=AdminPassword', 'password: AdminPassword', 'AdminPassword'],
    ['token=Ωщ秘码xy', 'token: Ωщ秘码xy', 'Ωщ秘码'],
    ['token=秘码ΩЖЯλ', 'it was 秘码ΩЖЯλ', '秘码ΩЖ'],
  ]) {
    it(`replaces ${JSON.stringify(secret)}`, () => assert.ok(!keepMainRedactions(original, out).includes(secret), keepMainRedactions(original, out)));
  }
  it('replaces the whole word around the material, not only the shared stretch', () => {
    assert.strictEqual(keepMainRedactions('password=Zq9xKp2mT7', 'password: aaKp2mTbb'), 'password: [redacted]');
  });
  it('replaces a short run in another script that stands on its own', () => {
    assert.strictEqual(keepMainRedactions('token=秘码Ж-Qx7p', 'token: 秘码Ж'), 'token: [redacted]');
  });
  it('replaces material the card pass returned NFKC-normalised', () => {
    assert.strictEqual(keepMainRedactions('password=ｑｘ７ｐｗ９ｚ', 'password: qx7pw9z'), 'password: [redacted]');
  });
  it('CONTROL: an auth scheme name main\'s keyed pattern stops at is not material', () => {
    assert.strictEqual(keepMainRedactions('Authorization: Bearer $TOKEN', 'Authorization: Bearer $TOKEN'), 'Authorization: Bearer $TOKEN');
  });
});

describe('N2: the value window is exactly 256 characters', () => {
  const value = (last) => 'config.' + 'name.'.repeat(49) + last;
  it('255 characters is read whole, and a readable path stays', () => {
    assert.strictEqual(value('key').length, 255);
    assert.strictEqual(r(`password = ${value('key')}`), `password = ${value('key')}`);
  });
  for (const last of ['name', 'token']) {
    it(`${value(last).length} characters fills the window and goes`, () => {
      assert.strictEqual(redactBeforeNet(`password = ${value(last)}`), 'password = [redacted]');
    });
  }
});

describe('N3: the finer passes hold on their own, without the net', () => {
  for (const input of ['ci-security:token:src/a.js:12', 'secrets:password:app/x.js', 'auth-bypass:secret:app/routes/a.js']) {
    it(`a rule path after a rule named for a main key word goes: ${input}`, () => {
      assert.match(redactBeforeNet(input), /:\[redacted\]$/);
    });
  }
  for (const input of ['commit 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b landed', 'sha 0123456789abcdef0123456789abcdef01234567']) {
    it(`a 40-hex run goes: ${input.slice(0, 20)}`, () => assert.ok(!redactBeforeNet(input).includes('9abcdef0') && !redactBeforeNet(input).includes('9f86d0818')));
  }
  for (const [input, expected] of [
    ['secret="Ωщ秘码 and token=x', 'secret=[redacted]'],
    ['- api_key  =\n "Ωщ秘码 and token=x , pwd: hunter2x', '- api_key = [redacted] , pwd: [redacted]'],
  ]) {
    it(`the passes run again after the net: ${JSON.stringify(input)}`, () => {
      assert.strictEqual(r(input), expected);
      assert.strictEqual(r(expected), expected);
    });
  }
});

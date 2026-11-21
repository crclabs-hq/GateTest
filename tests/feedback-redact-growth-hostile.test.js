/**
 * feedback-redact: hostile text up to 1 MB costs no more than reading it (review of a668d44e).
 *
 * These were 500 ms wall-clock bounds; a growth bound measures the code, not the runner. The
 * redactor cuts its input to 4000 characters before any pattern runs, so from 64 KB to 1 MB of
 * the same hostile unit the work must grow no faster than about linearly (it is near flat), and
 * the result is still capped at 1000 characters.
 */
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { assertNotSuperlinear } = require('./helpers/bounded-work');
const { redactFeedbackText: r } = require('../website/app/lib/feedback-redact');

const MB = 1 << 20;
// maxEscalation 1: the inputs are already MB strings; the cut makes larger ones cost the same.
const OPTS = { sizes: [MB / 16, MB], maxEscalation: 1 };
const fill = (unit) => (n) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
const B64 = 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo0NTY3ODkwKy8=';
const ATTACKS = {
  'a=': fill('a='), eyJ: fill('eyJ'), 'eyJ.': fill('eyJ.'), 'a.': fill('a.'), 'password spaces': (n) => 'password' + ' '.repeat(n - 9) + 'x',
  'BEGIN no end': fill('-----BEGIN X-----'), 'a:/': fill('a:/'), userinfo: (n) => 'http://' + 'a:'.repeat((n - 7) >> 1), 'k="': fill('k="'),
  'long base64 lines': fill('A'.repeat(99) + '\n'), '=': fill('='), ':': fill(':'), '-': fill('-'), "'": fill("'"), '"': fill('"'), '`': fill('`'),
  base64: fill(B64), 'Bearer ': fill('Bearer '), '://': fill('://'), 'a://b:': fill('a://b:'), 'redis://:': fill('redis://:'),
  'password is ': fill('password is '), '--password ': fill('--password '), 'mysql -p ': fill('mysql -p '), 'curl -u a:': fill('curl -u a:'),
  'x@': fill('x@'), '?token=': fill('?token='), 'sk-': fill('sk-'), 'xsk_live_': fill('xsk_live_'), 'key=\\n': fill('key=\n'), 'Cookie: ': fill('Cookie: '),
};

describe('feedback redaction: hostile text up to 1 MB', () => {
  for (const [name, make] of Object.entries(ATTACKS)) {
    it(`${name}: linear work, output capped`, async () => {
      await assertNotSuperlinear(assert, name, (n) => { const text = make(n); return () => r(text); }, OPTS);
      const out = r(make(MB));
      assert.ok(out === null || out.length <= 1000);
    });
  }
});

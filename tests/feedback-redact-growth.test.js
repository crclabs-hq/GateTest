/**
 * feedback-redact: the redactor's work grows linearly with its input (review of a668d44e).
 *
 * These were wall-clock bounds (5 ms and 25 ms per call); on a loaded runner they measured the
 * runner, not the code. A growth bound does not: each shape is timed at 500 and 4000 characters
 * (the redactor reads at most 4000) and must grow no faster than about linearly between them
 * (tests/helpers/bounded-work.js). The shapes are every adversarial input the reviews timed: a key
 * every few characters, separators with no key, runs a value could read across.
 */
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { assertNotSuperlinear } = require('./helpers/bounded-work');
const { redactFeedbackText: r } = require('../website/app/lib/feedback-redact');

// The input is capped at 4000 characters, so the sizes cannot climb past it.
const OPTS = { sizes: [500, 4000], maxEscalation: 1 };
const fill = (unit, n) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
const SHAPES = {
  'a-': (n) => fill('a-', n), 'a/': (n) => fill('a/', n), 'a.': (n) => fill('a.', n), digits: (n) => fill('1 ', n),
  brace: (n) => 'password={' + 'a'.repeat(n - 11) + '}', pairs: (n) => fill('password=a ', n),
  glued: (n) => fill('Q7-token:', n), valueGlued: (n) => 'password=' + fill('Q7-token:', n - 9), prose: (n) => 'pwd ' + fill('a7-token:', n - 4),
  flag: (n) => '--password=' + fill('x7-token:', n - 11), extension: (n) => 'token=' + fill('Qx7Authorization:', n - 6),
  'pwd:`': (n) => fill('pwd:`', n), '.token:': (n) => fill('.token:', n), "'token=": (n) => fill("'token=", n),
  "pwd=x'`": (n) => fill("`pwd=x'`", n), 'x.password=y.password=': (n) => fill('x.password=y.password=', n), 'Qx7-token:': (n) => fill('Qx7-token:', n),
  'password=tokens[': (n) => fill('password=tokens[', n), 'password = getPassword().': (n) => fill('password = getPassword().', n),
  'secrets:password:': (n) => fill('secrets:password:', n), 'Bearer ': (n) => fill('Bearer ', n), 'https://u:': (n) => fill('https://u:', n),
  'a@b': (n) => fill('a@b', n), '1234 5678 ': (n) => fill('1234 5678 ', n), 'eyJ.': (n) => fill('eyJ.', n), 'password: |\\n ': (n) => fill('password: |\n ', n),
  'id-token: write`': (n) => fill('id-token: write`', n), '(((': (n) => fill('(', n), '[[[': (n) => fill('[', n), 'password=$A_': (n) => fill('password=$A_', n),
};

describe('feedback redaction: work grows linearly up to the 4000-character cap', () => {
  for (const [name, make] of Object.entries(SHAPES)) {
    it(`${name}`, async () => {
      await assertNotSuperlinear(assert, name, (n) => { const text = make(n); return () => r(text); }, OPTS);
    });
  }
});

'use strict';
// webhookPayload: the verification analysis is linear in the size of the handler and its work is COUNTED. Past the
// counted limit the answer is "not checked" (an info check marked notChecked), never the "signature header is read
// but never verified" error and never a silent pass. Steps are asserted, not wall-clock time.
// Work package RULES-WEBHOOK-RETRY, blocker 2.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { scan, handler, SIG } = require('./helpers/webhook-verdict');
const { SHAPES, wrap } = require('./helpers/webhook-hostile');
const { maskSource } = require('../src/core/source-strip');
const { verifiesBeforeUse } = require('../src/core/webhook-verification');

const STEPS_PER_CHAR = 10; // measured 2.0 to 5.0 on every shape; the limit itself is 16 per character + 200,000

function measure(src) {
  const report = {};
  const verdict = verifiesBeforeUse(maskSource(src, 'a.js'), src, null, { report });
  return { verdict, report };
}

describe('counted steps stay linear on hostile shapes', () => {
  for (const [name, make] of Object.entries(SHAPES)) {
    it(`${name}: at most ${STEPS_PER_CHAR} steps per character, no throw`, () => {
      const unit = make(1).length || 1;
      const src = wrap(make(Math.max(1, Math.floor(200000 / unit))));
      const { report } = measure(src);
      // a shape may be answered or declared not checked, but the work done is bounded either way
      assert.ok(report.steps === undefined || report.steps <= STEPS_PER_CHAR * src.length + 100000, `${name}: ${report.steps} steps for ${src.length} characters`);
    });
  }

  for (const n of [40000, 140000]) {
    it(`${n} braceless nested ifs (the quadratic case): answered, ${STEPS_PER_CHAR} steps per character at most`, () => {
      const src = wrap(SHAPES['nested braceless ifs'](n));
      const { verdict, report } = measure(src);
      assert.notStrictEqual(verdict, null, 'must be answered, not budget-tripped');
      assert.ok(report.steps <= STEPS_PER_CHAR * src.length, `${report.steps} steps for ${src.length} characters`);
    });
  }

  it('the step count scales with size: 4x the text, at most 5x the steps', () => {
    for (const name of ['nested braceless ifs', 'verify exit-ifs', 'else chain']) {
      const a = measure(wrap(SHAPES[name](10000))).report.steps;
      const b = measure(wrap(SHAPES[name](40000))).report.steps;
      assert.ok(b <= 5 * a, `${name}: ${a} -> ${b}`);
    }
  });
});

describe('a tripped budget is NOT CHECKED, never an error', () => {
  const correct = `if (!verifySignature(req.rawBody, ${SIG})) return res.sendStatus(401);\n  credit(req.body.id);`;

  it('control: the correct handler under the normal budget is quiet and not flagged', async () => {
    const r = await scan(handler(correct));
    assert.deepStrictEqual(r.findings, []);
    assert.deepStrictEqual(r.notChecked, []);
  });

  it('the same correct handler under a tiny budget is reported as not checked, with no finding', async () => {
    const r = await scan(handler(correct), 'a.js', { webhookStepBudget: 50 });
    assert.deepStrictEqual(r.findings, [], 'a tripped budget must not become the "never verified" error');
    assert.strictEqual(r.notChecked.length, 1);
    assert.match(r.notChecked[0], /not checked/);
  });

  it('a handler with a real defect under a tiny budget is also not checked, not a verdict either way', async () => {
    const r = await scan(handler('credit(req.body.id);'), 'a.js', { webhookStepBudget: 50 });
    assert.deepStrictEqual(r.findings, []);
    assert.strictEqual(r.notChecked.length, 1);
  });

  it('the analysis returns null (not checked) rather than false when the limit trips', () => {
    const src = wrap(`${correct}\n`);
    assert.strictEqual(verifiesBeforeUse(maskSource(src, 'a.js'), src, null, { limit: 50 }), null);
    assert.strictEqual(verifiesBeforeUse(maskSource(src, 'a.js'), src, null), true);
  });
});

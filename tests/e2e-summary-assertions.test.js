'use strict';
// scripts/ops/e2e-summary.js prints WHY each nightly test failed, not only its
// name: landing-scan-box:215 (nightly run 39) failed four times and its log
// named the line but never the assertion, so the cause could not be read.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { summarize, render, errorDetail } = require('../scripts/ops/e2e-summary');

const attemptWith = (message) => ({ status: 'failed', error: { message: `\u001b[31mError: \u001b[39m${message}` }, errors: [{ message }] });

/** One spec, two projects, in the JSON reporter's shape (Playwright 1.60). */
function failing(results, status = 'unexpected') {
  const tests = ['white-1440', 'black-1440'].map((projectName) => ({ projectName, status, results }));
  const bad = status === 'unexpected' ? 2 : 0;
  return {
    config: {},
    suites: [{ title: 'landing.spec.ts', file: 'landing.spec.ts', suites: [], specs: [{ title: 'one primary action', file: 'landing.spec.ts', line: 92, column: 3, ok: !bad, tests }] }],
    errors: [],
    stats: { duration: 1, expected: 2 - bad, skipped: 0, unexpected: bad, flaky: 0 },
  };
}

describe('scripts/ops/e2e-summary.js: the failing assertion', () => {
  it('prints each distinct failing assertion once: Expected/Received, the throwing line, every project', () => {
    const r = failing([attemptWith('first attempt, not the last'), { error: {
      message: '\u001b[31mError: \u001b[39mone primary\n\nexpect(locator).toHaveCount(expected)\n\nExpected: \u001b[32m1\u001b[39m\nReceived: 2',
      stack: 'STACK', snippet: 'SNIPPET', location: { file: '/x/e2e/landing.spec.ts', line: 97, column: 3 },
    } }]);
    const text = render(summarize(r));
    assert.match(text, /failing assertions \(1 distinct\):\n {2}\* landing\.spec\.ts:92 \[black-1440, white-1440\] one primary action\n {6}\| Error: one primary\n {6}\| expect\(locator\)\.toHaveCount\(expected\)\n {6}\| Expected: 1\n {6}\| Received: 2\n {6}\| at landing\.spec\.ts:97/);
    assert.ok(!/first attempt|STACK|SNIPPET/.test(text) && !text.includes('\u001b'), text);
    const s = summarize(r);
    s.failingTests[0].detail = ['another reason'];
    assert.match(render(s), /failing assertions \(2 distinct\)/, 'two reasons are two assertions');
    // Control: nothing failed prints nothing; nothing recorded is said, never guessed.
    assert.doesNotMatch(render(summarize(failing([], 'expected'))), /failing assertions/);
    assert.deepEqual(errorDetail({ results: [{ status: 'failed' }] }), []);
    assert.match(render(summarize(failing([]))), /\| no error was recorded by any attempt/);
    const viaResult = errorDetail({ results: [{ errors: [{ message: 'late' }], errorLocation: { file: '/x/e2e/a.spec.ts', line: 7 } }] });
    assert.deepEqual(viaResult, ['late', 'at a.spec.ts:7']);
    const long = errorDetail({ results: [attemptWith(Array.from({ length: 40 }, (_, i) => `${i} ${'x'.repeat(400)}`).join('\n'))] });
    assert.equal(long.length, 13);
    assert.match(long[12], /28 more line\(s\)/);
    assert.ok(long.every((l) => l.length <= 201));
  });

  it('caps at 40 distinct assertions and says how many it did not print', () => {
    const s = summarize(failing([attemptWith('x')]));
    const many = (n) => render({ ...s, failingTests: Array.from({ length: n }, (_, i) => ({ ...s.failingTests[0], detail: [`reason ${i}`] })) });
    assert.match(many(41), /failing assertions \(41 distinct\)/);
    assert.equal(many(41).match(/\| reason /g).length, 40);
    assert.match(many(41), /… and 1 more distinct failing assertion\(s\) in results\.json/);
    assert.equal(many(40).match(/\| reason /g).length, 40, 'control: 40 are all printed');
    assert.doesNotMatch(many(40), /more distinct/);
  });

  it('prints no carriage return, OSC, cursor or other control code from a message or a title', () => {
    const report = failing([attemptWith('real reason\rforged\u001b]8;;http://x\u0007link\u001b]8;;\u001b\\ \u001b[2K\u001b[1Aup \u001b(B\u009b31m\u0008end\r\nExpected: 1')]);
    report.suites[0].specs[0].title = 'title\r\u001b]0;evil\u0007 here';
    const text = render(summarize(report));
    assert.ok(/^[^\u0000-\u0009\u000b-\u001f\u007f-\u009f]*$/.test(text), JSON.stringify(text));
    assert.match(text, /\| Error: real reason\n {6}\| forgedlink up end\n {6}\| Expected: 1/);
    assert.match(text, /title here/);
  });
});

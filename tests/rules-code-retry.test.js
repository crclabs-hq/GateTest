'use strict';
// Item 5: a retry loop with no pause between attempts is flagged when unbounded or large.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const RetryHygiene = require('../src/modules/retry-hygiene');

async function rules(code) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rcr-retry-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/a.js'), code);
    const names = [];
    await new RetryHygiene().run({ addCheck: (n, p) => { if (p === false) names.push(n.split(':')[1]); } }, { projectRoot: root });
    return names.filter((n) => n === 'no-delay-loop'); // the other retry rules have their own tests
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const loop = (head, inner = '') => `async function f() {
  ${head} {
    try {
      await doWork();
      return;
    } catch (e) {
      ${inner}
      continue;
    }
  }
}
`;

describe('retryHygiene no-delay-loop (item 5)', () => {
  it('flags a large or unbounded catch-continue loop with no delay', async () => {
    assert.deepStrictEqual(await rules(loop('for (let i = 0; i < 100000; i++)')), ['no-delay-loop']);
    assert.deepStrictEqual(await rules(loop('while (true)')), ['no-delay-loop']);
    assert.deepStrictEqual(await rules(`const MAX = 1000;\n${loop('for (let i = 0; i < MAX; i++)')}`), ['no-delay-loop']);
  });

  it('stays quiet with a delay, a small bound, or no retry shape', async () => {
    assert.deepStrictEqual(await rules(loop('for (let i = 0; i < 100000; i++)', 'await sleep(100 * 2 ** i);')), []);
    assert.deepStrictEqual(await rules(loop('while (true)', 'await new Promise((r) => setTimeout(r, 50));')), []);
    assert.deepStrictEqual(await rules(loop('for (let i = 0; i < 3; i++)')), []);
    assert.deepStrictEqual(await rules(loop('for (let i = 0; i < 5; i++)')), []);
    assert.deepStrictEqual(await rules(loop('for (let i = 0; i < items.length; i++)')), []);
    // an ancestor-directory walk: a swallowed stat failure that moves on is not a retry
    assert.deepStrictEqual(await rules('function up(d) {\n  for (;;) {\n    try { if (fs.statSync(d).isFile()) return d; } catch { /* not here */ }\n    d = path.dirname(d);\n  }\n}\n'), []);
    assert.deepStrictEqual(await rules('async function f(xs) {\n  for (let i = 0; i < 100000; i++) {\n    total += xs[i];\n  }\n}\n'), []);
  });
});

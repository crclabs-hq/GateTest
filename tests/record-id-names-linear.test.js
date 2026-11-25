'use strict';
/**
 * src/core/record-id-names.js runs on every `JSON.stringify(` argument of every
 * scanned line, including a minified bundle's one 1 MB line. An unbounded
 * whitespace run before a lookahead backtracked quadratically (review of
 * 97ea536e: 88 s at 1 MB, through the module 25.9 s at 200 KB against 6-12 ms on
 * main). Growth is asserted, not milliseconds (tests/helpers/bounded-work.js).
 */
const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const { assertNotSuperlinear, cpuClock } = require('./helpers/bounded-work');
const { withoutRowIds, namesCredential } = require('../src/core/record-id-names');
const DataIntegrity = require('../src/modules/data-integrity');

const SHAPES = {
  'pair + whitespace run + non-delimiter': (n) => `tokenId: row.id${' '.repeat(n)}x`,
  'pair + tab/newline-like runs': (n) => `tokenId: row.id${'\t\n\r\f\v '.repeat(Math.ceil(n / 6))}x`,
  'pairs, one per item': (n) => `{ ${'tokenId: row.id, '.repeat(Math.ceil(n / 17))}}`,
  'deep brace nesting': (n) => '{'.repeat(n),
  'long identifier chain': (n) => `row${'.id'.repeat(Math.ceil(n / 3))}`,
  'long colon run': (n) => 'tokenId:'.repeat(Math.ceil(n / 8)),
  'long comma run': (n) => `a${', b'.repeat(Math.ceil(n / 3))}`,
  'whitespace around dots': (n) => `row${' . id'.repeat(Math.ceil(n / 5))}x`,
  'unterminated string': (n) => `tokenId: "${'a'.repeat(n)}`,
};

describe('record-id-names: linear in the argument length', () => {
  for (const [label, make] of Object.entries(SHAPES)) {
    it(label, async () => {
      await assertNotSuperlinear(assert, label, (n) => { const s = make(n); return () => namesCredential(s); }, { sizes: [10000, 80000] });
    });
  }

  it('the module is linear and bounded at 1 MB on one line (the reviewer shape)', async () => {
    // Every scratch repo is removed when the suite ends: the runner's private TMPDIR must be left empty (nine gt-ridlin-* dirs leaked).
    const roots = [];
    after(() => { for (const r of roots) removeTempDir(r); });
    const run = (line) => {
      const root = makeTempDir('gt-ridlin-');
      roots.push(root);
      fs.mkdirSync(path.join(root, 'src'), { recursive: true });
      fs.writeFileSync(path.join(root, 'src', 'a.ts'), `${line}\n`);
      const result = { checks: [], addCheck() {} };
      return () => new DataIntegrity().run(result, { projectRoot: root });
    };
    const line = (n) => `JSON.stringify({ tokenId: row.id${' '.repeat(n)}x })`;
    await assertNotSuperlinear(assert, 'module, pair + spaces', (n) => run(line(n)), { sizes: [25000, 200000] });
    const thunk = run(line(1000000));
    const t0 = cpuClock();
    await thunk();
    // A hang guard, not a ceiling (the growth check above is the judge): 1 MB must come back at all.
    assert.ok(cpuClock() - t0 < 10000, `1 MB line took ${cpuClock() - t0} ms of CPU`);
  });

  it('CONTROL: the old regex tails (pair lookahead, shorthand lookbehind) are caught by this measurement', async () => {
    // Both are the exact tails of 97ea536e; the shorthand lookbehind `(?<=[{,]\\s*)` is the quadratic one.
    const OLD_SHORTHAND = /(?<=[{,]\s*)([A-Za-z_$][\w$]*)(?=\s*[,}])/g;
    const OLD_PAIR = /(["'`]?)([A-Za-z_$][\w$]*)\1\s*:\s*([A-Za-z_$][\w$]*(?:\s*\??\.\s*[A-Za-z_$][\w$]*)*)(?=\s*[,})\]]|\s*$)/g;
    await assert.rejects(
      assertNotSuperlinear(assert, 'old regexes', (n) => { const s = SHAPES['pair + whitespace run + non-delimiter'](n); return () => s.replace(OLD_PAIR, ' ').replace(OLD_SHORTHAND, ' '); }, { sizes: [3000, 24000] }),
      /super-linear growth/,
    );
  });

  it('judges the same as before on a spot check', () => {
    assert.strictEqual(withoutRowIds('{ tokenId: row.id, via: "pat" }').includes('tokenId'), false);
    assert.strictEqual(namesCredential('{ tokenId: row.id }'), false);
    assert.strictEqual(namesCredential('{ tokenId: rawToken }'), true);
  });
});

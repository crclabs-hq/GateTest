'use strict';
/**
 * Shared by tests/no-slop-banned-word-perf-a.test.js and -b.test.js (two files so each finishes in well under the
 * merge gate's 60 s per-file limit): the hostile lines and the linearity check of the whole added-line pass.
 */

const fs = require('fs');
const path = require('path');
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { makeTempDir } = require('./tmp-dir');
const { git } = require('./no-slop-scan');
const { assertNotSuperlinear } = require('./bounded-work');
const NoSlopModule = require('../../src/modules/no-slop');
const { GateTestConfig } = require('../../src/core/config');
const Diff = require('../../src/modules/no-slop-diff');

const HOSTILE = {
  quotedMarkers: (n) => `x = ${'"a" TODO '.repeat(n / 10)};\n`,
  commentMarkers: (n) => `// ${'TODO '.repeat(n / 5)}\n`,
  xxxArray: (n) => `export const a = [${'"xxx",'.repeat(n / 6)}];\n`,
  placeholders: (n) => `const a = "${'placeholder '.repeat(n / 12)}";\n`,
  commentPlaceholders: (n) => `// ${'a placeholder b '.repeat(n / 16)}\n`,
  commentGrammar: (n) => `// ${'the placeholder is shown until load '.repeat(n / 36)}\n`,
};

/** A repo whose only change is one hostile line of about `n` bytes; returns the thunk that judges it. */
function makeWork(make, n) {
  const root = makeTempDir('gt-noslop-perf-');
  git(root, 'init', '-q', '-b', 'trunk');
  fs.writeFileSync(path.join(root, 'seed.txt'), 'seed\n');
  git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'base'); git(root, 'tag', 'base');
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src/h.js'), make(n));
  git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'change');
  const config = Object.assign(new GateTestConfig(root), { _runnerOptions: { against: 'base' } });
  const result = { checks: [], addCheck(nm, p, d = {}) { this.checks.push({ name: nm, passed: p, ...d }); } };
  const mod = new NoSlopModule();
  return () => { Diff.checkBannedLines(mod, { root, config, result, marker: /no-slop-ok/, exts: ['.js'] }); };
}

/** Register one linearity test per named hostile line. */
function registerPerfTests(names) {
  describe('noSlop:banned-line - the whole added-line pass stays linear on hostile long lines', () => {
  for (const name of names) {
    const make = HOSTILE[name];
    it(`${name}: 480 KB costs about 8x of 60 KB, not 64x`, async () => {
      await assertNotSuperlinear(assert, `banned-line ${name}`, (n) => makeWork(make, n), { sizes: [60000, 480000], maxRounds: 3, samplingBudgetMs: 100, targetMs: 20, runs: 3 });
    });
  }
  });
}

module.exports = { registerPerfTests, HOSTILE };

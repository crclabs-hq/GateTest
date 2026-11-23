'use strict';
/**
 * noSlop:banned-line - the whole added-line pass is linear in the line, on hostile long lines (part b).
 * The pass is checkBannedLines (everything noSlop:banned-line does). Time is the thread CPU clock of
 * tests/helpers/bounded-work.js, compared at two sizes (cost of 480 KB against cost of 60 KB must grow about 8x;
 * a quadratic pass grows 64x), so the load of the machine cannot fail it. The module's other rule `todo-marker`
 * (no-slop-code.js) is quadratic on a line of many markers and is a separate fix; it is not timed here.
 */

const { registerPerfTests } = require('./helpers/no-slop-perf');

registerPerfTests(['placeholders', 'commentPlaceholders', 'commentGrammar']);

// The grammar matcher (matchesUiGrammar) is reached only by a comment line that is short enough to be judged
// whole (a line over about 320 characters never gets there), so it is timed over MANY SHORT comment lines:
// the cost of 32,000 lines must be about 8x the cost of 4,000.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { assertNotSuperlinear } = require('./helpers/bounded-work');
const { placeholderStubs } = require('../src/modules/no-slop-banned-words');

const LINES = [
  '// the placeholder is shown until load',
  '// shows a placeholder when the list is empty',
  '// Calculate placeholder height from the font size',
  '// shows the placeholder in lieu of the chart',
  '// the placeholder is shown as a stopgap',
  '// card remounted by a reorder would hide its placeholder.',
];
describe('noSlop:banned-line - the grammar matcher stays linear in the number of comment lines', () => {
  it('32,000 short comment lines cost about 8x of 4,000', async () => {
    await assertNotSuperlinear(assert, 'comment grammar', (n) => {
      const lines = Array.from({ length: n }, (_, i) => LINES[i % LINES.length]);
      return () => { let fired = 0; for (const l of lines) fired += placeholderStubs(l, () => 'comment', true).length; return fired; };
    }, { sizes: [4000, 32000], maxRounds: 3, samplingBudgetMs: 100, targetMs: 20, runs: 3 });
  });
});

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
